import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import { makeRestartAdmission, reserveAll, type RestartParticipant } from "./RestartAdmission.ts";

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
