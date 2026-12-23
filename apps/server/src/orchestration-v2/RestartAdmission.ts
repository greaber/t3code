import type { ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Latch from "effect/Latch";
import * as Option from "effect/Option";

export const RestartAdmission = Context.Reference<
  ReturnType<typeof makeRestartAdmission> | undefined
>("t3/RestartAdmission", { defaultValue: () => undefined });

// Never wait for a dispatch that could itself be waiting for a provider response.
// A restart loses to any operation already admitted.
export function makeRestartAdmission() {
  const accepting = Latch.makeUnsafe(true);
  // Closed while a reservation is being given up.
  const settled = Latch.makeUnsafe(true);
  let shuttingDown = false;
  let active = 0;
  const owedReports = new Set<ThreadId>();
  const enter = Effect.sync(() => {
    if (!accepting.isOpen()) return false;
    active++;
    return true;
  });
  const leave = (entered: boolean) =>
    Effect.sync(() => {
      if (entered) active--;
    });
  return {
    track<A, E, R, E2>(work: Effect.Effect<A, E, R>, refused: Effect.Effect<A, E2>) {
      return Effect.acquireUseRelease(
        enter,
        (ok): Effect.Effect<A, E | E2, R> => (ok ? work : refused),
        leave,
      );
    },
    pause: Effect.sync(
      () => !shuttingDown && settled.isOpen() && active === 0 && accepting.closeUnsafe(),
    ),
    whenOpen: accepting.await,
    /** Threads whose finished background work could not report because of a reservation. */
    owedReports: owedReports as ReadonlySet<ThreadId>,
    whenOpenForReport: (threadId: ThreadId) =>
      Effect.acquireUseRelease(
        Effect.sync(() => owedReports.add(threadId)),
        () => accepting.await,
        () => Effect.sync(() => owedReports.delete(threadId)),
      ),
    /**
     * From now on nothing is reserved or given up. Sessions are parked as they are, or closed.
     * Reading them again or releasing their tool calls would come after T3's tool endpoint has
     * closed. A cancel already under way ends first, unless a host doesn't answer it.
     */
    shutDown: Effect.sync(() => {
      shuttingDown = true;
    }).pipe(Effect.andThen(settled.await), Effect.timeoutOption("1 second"), Effect.asVoid),
    /** False once the server shuts down. A held MCP mutation can arrive as soon as a helper resumes. */
    beginCancellation: Effect.sync(() => {
      if (shuttingDown) return false;
      settled.closeUnsafe();
      accepting.openUnsafe();
      return true;
    }),
    resume: Effect.sync(() => {
      settled.openUnsafe();
      accepting.openUnsafe();
    }),
  };
}

/** A client can hang up while the server prepares to stop, so its reservation is settled before. */
export const prepareShutdown = Effect.fnUntraced(function* <R>(
  prepare: Effect.Effect<void, never, R>,
) {
  const admission = yield* RestartAdmission;
  yield* Effect.addFinalizer(() => Effect.andThen(admission?.shutDown ?? Effect.void, prepare));
});

/**
 * Makes work wait for the end of a reservation, and a reservation fail while the work is under way.
 * Untraced: every keystroke in a terminal comes through here.
 */
export const trackWhenOpen = (admission: ReturnType<typeof makeRestartAdmission> | undefined) =>
  Effect.fnUntraced(function* <A, E, R>(work: Effect.Effect<A, E, R>) {
    if (admission === undefined) return yield* work;
    while (true) {
      const done = yield* admission.track(Effect.asSome(work), Effect.succeedNone);
      if (Option.isSome(done)) return done.value;
      yield* admission.whenOpen;
    }
  });

export interface RestartHold {
  readonly confirm: Effect.Effect<boolean>;
  readonly cancel: Effect.Effect<void>;
}

export interface RestartParticipant extends RestartHold {
  readonly reserve: Effect.Effect<boolean>;
}

export const reserveAll = Effect.fn("RestartAdmission.reserveAll")(function* <E, E2>(
  admission: ReturnType<typeof makeRestartAdmission>,
  inspect: "idle" | Effect.Effect<readonly RestartParticipant[] | undefined, E>,
  recheck: Effect.Effect<boolean, E2>,
) {
  if (!(yield* admission.pause)) return;
  const attempted: RestartParticipant[] = [];
  const cancel = admission.beginCancellation.pipe(
    Effect.flatMap((begun) =>
      begun
        ? Effect.forEach(attempted, (item) => item.cancel.pipe(Effect.ignoreCause({ log: true })), {
            concurrency: "unbounded",
            discard: true,
          }).pipe(Effect.ensuring(admission.resume))
        : Effect.void,
    ),
    Effect.uninterruptible,
  );
  let held = false;
  return yield* Effect.gen(function* () {
    if (inspect !== "idle") {
      const candidates = yield* Effect.interruptible(inspect);
      if (!candidates?.length) return;
      attempted.push(...candidates);
      const reserved = yield* Effect.interruptible(
        Effect.forEach(candidates, (item) => item.reserve, { concurrency: "unbounded" }),
      );
      if (reserved.includes(false)) return;
    }
    const confirm = Effect.gen(function* () {
      if (!(yield* recheck)) return false;
      const confirmed = yield* Effect.forEach(attempted, (item) => item.confirm, {
        concurrency: "unbounded",
      });
      return !confirmed.includes(false);
    }).pipe(Effect.catchCause(() => Effect.succeed(false)));
    if (!(yield* Effect.interruptible(confirm))) return;
    held = true;
    return { confirm, cancel } satisfies RestartHold;
  }).pipe(
    Effect.ensuring(Effect.suspend(() => (held ? Effect.void : cancel))),
    Effect.catchCause(() => Effect.undefined),
  );
}, Effect.uninterruptible);
