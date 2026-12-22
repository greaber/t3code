import type { ProviderInstanceId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Duration from "effect/Duration";
import * as Option from "effect/Option";
import * as Deferred from "effect/Deferred";
import * as Scope from "effect/Scope";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";

interface DrainOptions<A, E, R> {
  readonly drainTimeout: Duration.Input;
  readonly onTimeout: Effect.Effect<A, E, R>;
}

interface RunningSession {
  readonly scope: Scope.Scope;
  readonly requestIdleRelease: SubscriptionRef.SubscriptionRef<symbol | undefined>;
  readonly closed: Deferred.Deferred<void>;
}

// Executions share `room` and an update drains it. A Semaphore lets a smaller request overtake a
// waiting larger one, so an update first holds `turnstile` and new executions queue behind it.
interface InstanceGate {
  readonly turnstile: Semaphore.Semaphore;
  readonly room: Semaphore.Semaphore;
  readonly sessions: Set<RunningSession>;
}

const ROOM_PERMITS = Number.MAX_SAFE_INTEGER;

export class ProviderInstallationGate extends Context.Service<
  ProviderInstallationGate,
  {
    /** Runs provider work once no update of the instance's installation is running or waiting. */
    readonly execute: <A, E, R>(
      instanceId: ProviderInstanceId,
      effect: Effect.Effect<A, E, R>,
      session?: RunningSession,
    ) => Effect.Effect<A, E, R>;
    /** Runs an installation update after the instances' in-flight work, excluding new work. */
    readonly update: <A, E, R>(
      instanceIds: ReadonlyArray<ProviderInstanceId>,
      effect: Effect.Effect<A, E, R>,
      options?: DrainOptions<A, E, R>,
    ) => Effect.Effect<A, E, R>;
  }
>()("t3/provider/ProviderInstallationGate") {}

export const layer = Layer.sync(ProviderInstallationGate, () => {
  // Instances are few and configured, so their gates are kept for the server's lifetime.
  const gates = new Map<ProviderInstanceId, InstanceGate>();
  const gateFor = (instanceId: ProviderInstanceId) =>
    Effect.sync(() => {
      const existing = gates.get(instanceId);
      if (existing) return existing;
      const gate = {
        turnstile: Semaphore.makeUnsafe(1),
        room: Semaphore.makeUnsafe(ROOM_PERMITS),
        sessions: new Set<RunningSession>(),
      };
      gates.set(instanceId, gate);
      return gate;
    });

  const execute = Effect.fn("ProviderInstallationGate.execute")(function* <A, E, R>(
    instanceId: ProviderInstanceId,
    effect: Effect.Effect<A, E, R>,
    session?: RunningSession,
  ) {
    const gate = yield* gateFor(instanceId);
    yield* gate.turnstile.withPermits(1)(Effect.void);
    return yield* gate.room.withPermit(
      session === undefined
        ? effect
        : Effect.gen(function* () {
            yield* Effect.acquireRelease(
              Effect.sync(() => gate.sessions.add(session)),
              () => Effect.sync(() => gate.sessions.delete(session)),
            ).pipe(Effect.provideService(Scope.Scope, session.scope));
            return yield* effect;
          }),
    );
  });

  const update = Effect.fn("ProviderInstallationGate.update")(function* <A, E, R>(
    instanceIds: ReadonlyArray<ProviderInstanceId>,
    effect: Effect.Effect<A, E, R>,
    options?: DrainOptions<A, E, R>,
  ) {
    // A stable order keeps two updates that share instances from deadlocking.
    const instanceGates = yield* Effect.forEach(Array.from(new Set(instanceIds)).sort(), gateFor);
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const drain = Effect.gen(function* () {
          for (const gate of instanceGates) yield* gate.turnstile.takeScoped(1);
          for (const gate of instanceGates) yield* gate.room.takeScoped(ROOM_PERMITS);
          // No launch can register now. Wake idle siblings together and withdraw the
          // request on timeout so a busy session keeps its normal idle policy.
          const sessions = instanceGates.flatMap((gate) => [...gate.sessions]);
          for (const session of sessions) {
            yield* Effect.acquireRelease(
              SubscriptionRef.set(session.requestIdleRelease, Symbol()),
              () => SubscriptionRef.set(session.requestIdleRelease, undefined),
            );
          }
          for (const session of sessions) yield* Deferred.await(session.closed);
        });
        if (options === undefined) yield* drain;
        else if (Option.isNone(yield* drain.pipe(Effect.timeoutOption(options.drainTimeout)))) {
          return yield* options.onTimeout;
        }
        // Once the installer starts, a timeout could leave a partially replaced CLI.
        return yield* effect;
      }),
    );
  });

  return ProviderInstallationGate.of({ execute, update });
});
