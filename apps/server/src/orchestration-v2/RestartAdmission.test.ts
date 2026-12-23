import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import {
  makeRestartAdmission,
  prepareShutdown,
  reserveAll,
  RestartAdmission,
  type RestartParticipant,
} from "./RestartAdmission.ts";

it.effect("declines while dispatch is in flight and releases its slot even on interruption", () =>
  Effect.gen(function* () {
    const gate = makeRestartAdmission();
    const entered = yield* Deferred.make<void>();
    const fiber = yield* gate
      .track(
        Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
        Effect.die("unexpected refusal"),
      )
      .pipe(Effect.forkChild);
    yield* Deferred.await(entered);
    assert.isFalse(yield* gate.pause);
    yield* Fiber.interrupt(fiber);
    assert.isTrue(yield* gate.pause);
    assert.isFalse(yield* gate.pause);
    assert.isFalse(yield* gate.track(Effect.succeed(true), Effect.succeed(false)));
    yield* gate.resume;
    assert.isTrue(yield* gate.track(Effect.succeed(true), Effect.succeed(false)));
  }),
);

it.effect.each(["inspect", "empty", "reserve", "confirm", "outbox", "accepted"] as const)(
  "reserves all sessions or releases every attempted reservation (%s)",
  (stage) =>
    Effect.gen(function* () {
      const gate = makeRestartAdmission();
      const cancelled: string[] = [];
      const participant = (name: string): RestartParticipant => ({
        reserve: Effect.succeed(name !== "second" || stage !== "reserve"),
        confirm: Effect.succeed(name !== "second" || stage !== "confirm"),
        cancel: Effect.sync(() => {
          cancelled.push(name);
        }),
      });
      const candidates =
        stage === "inspect"
          ? Effect.fail("unavailable" as const)
          : Effect.succeed(stage === "empty" ? [] : [participant("first"), participant("second")]);
      let quiet = stage !== "outbox";
      const hold = yield* reserveAll(
        gate,
        candidates,
        Effect.sync(() => quiet),
      );
      if (stage === "accepted") {
        assert.isDefined(hold);
        assert.isFalse(yield* gate.pause);
        assert.deepEqual(cancelled, []);
        quiet = false;
        assert.isFalse(yield* hold.confirm);
        yield* hold.cancel;
      } else {
        assert.isUndefined(hold);
      }
      assert.deepEqual(
        cancelled.sort(),
        stage === "inspect" || stage === "empty" ? [] : ["first", "second"],
      );
      assert.isTrue(yield* gate.pause);
    }),
);

it.effect.each(["held", "not complete yet"])(
  "gives up no reservation once the server shuts down (%s)",
  (stage) =>
    Effect.gen(function* () {
      const gate = makeRestartAdmission();
      let cancelled = false;
      const participant: RestartParticipant = {
        reserve: Effect.as(gate.shutDown, stage === "held"),
        confirm: Effect.succeed(true),
        cancel: Effect.sync(() => void (cancelled = true)),
      };
      const hold = yield* reserveAll(gate, Effect.succeed([participant]), Effect.succeed(true));
      assert.strictEqual(hold !== undefined, stage === "held");
      yield* hold?.cancel ?? Effect.void;
      assert.isFalse(cancelled);
      assert.isFalse(yield* gate.track(Effect.succeed(true), Effect.succeed(false)));
    }),
);

const participate = (cancel: Effect.Effect<void>) =>
  Effect.succeed([
    { reserve: Effect.succeed(true), confirm: Effect.succeed(true), cancel },
  ] satisfies RestartParticipant[]);

it.effect("keeps a reservation whose client hangs up while the server prepares to stop", () =>
  Effect.gen(function* () {
    const gate = makeRestartAdmission();
    let cancelled = false;
    const cancel = Effect.sync(() => void (cancelled = true));
    const hold = yield* reserveAll(gate, participate(cancel), Effect.succeed(true));
    const draining = yield* Deferred.make<void>();
    const drained = yield* Deferred.make<void>();
    const server = yield* Scope.make();
    yield* prepareShutdown(
      Effect.andThen(Deferred.succeed(draining, undefined), Deferred.await(drained)),
    ).pipe(Scope.provide(server), Effect.provideService(RestartAdmission, gate));
    const stopping = yield* Effect.forkChild(Scope.close(server, Exit.void));
    yield* Deferred.await(draining);
    yield* hold!.cancel;
    assert.isFalse(cancelled);
    assert.isFalse(yield* gate.track(Effect.succeed(true), Effect.succeed(false)));
    yield* Deferred.succeed(drained, undefined);
    yield* Fiber.join(stopping);
  }),
);

it.effect.each(["ends", "hangs"])(
  "prepares to stop only after a cancel that began just before, which %s",
  (host) =>
    Effect.gen(function* () {
      const gate = makeRestartAdmission();
      const events: string[] = [];
      const cancelling = yield* Deferred.make<void>();
      const answered = yield* Deferred.make<void>();
      const cancel = Effect.gen(function* () {
        yield* Deferred.succeed(cancelling, undefined);
        yield* Deferred.await(answered);
        events.push("cancelled");
      });
      const hold = yield* reserveAll(gate, participate(cancel), Effect.succeed(true));
      const server = yield* Scope.make();
      yield* prepareShutdown(Effect.sync(() => void events.push("prepared"))).pipe(
        Scope.provide(server),
        Effect.provideService(RestartAdmission, gate),
      );
      const giveUp = yield* Effect.forkChild(hold!.cancel);
      yield* Deferred.await(cancelling);
      const stopping = yield* Effect.forkChild(Scope.close(server, Exit.void), {
        startImmediately: true,
      });
      yield* TestClock.adjust("999 millis");
      assert.deepEqual(events, []);
      if (host === "ends") yield* Deferred.succeed(answered, undefined);
      else yield* TestClock.adjust("1 millis");
      yield* Fiber.join(stopping);
      assert.deepEqual(events, host === "ends" ? ["cancelled", "prepared"] : ["prepared"]);
      yield* Deferred.succeed(answered, undefined);
      yield* Fiber.join(giveUp);
      assert.isFalse(yield* gate.pause);
    }),
);

it.effect(
  "lets held tool calls dispatch before releasing the first helper while excluding a new reservation",
  () =>
    Effect.gen(function* () {
      const gate = makeRestartAdmission();
      const results: boolean[] = [];
      const hold = yield* reserveAll(
        gate,
        Effect.succeed([
          {
            reserve: Effect.succeed(true),
            confirm: Effect.succeed(true),
            cancel: Effect.gen(function* () {
              results.push(yield* gate.track(Effect.succeed(true), Effect.succeed(false)));
              results.push(yield* gate.pause);
            }),
          },
        ]),
        Effect.succeed(true),
      );
      assert.isDefined(hold);
      yield* hold.cancel;
      assert.deepEqual(results, [true, false]);
      assert.isTrue(yield* gate.pause);
    }),
);
