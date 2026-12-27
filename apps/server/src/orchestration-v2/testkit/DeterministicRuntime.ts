import * as Clock from "effect/Clock";
import * as Latch from "effect/Latch";
import * as Effect from "effect/Effect";
import * as Random from "effect/Random";
import { TestClock } from "effect/testing";

export function provideDeterministicTestRuntime<A, E, R>(
  effect: Effect.Effect<A, E, R>,
  options: { readonly randomSeed?: number } = {},
) {
  return effect.pipe(
    Effect.provide(TestClock.layer()),
    Random.withSeed(options.randomSeed ?? 0x1234_5678),
  );
}

// Timers due while the laptop sleeps all resume together on wake.
export function makeSleepingHost() {
  const awake = Latch.makeUnsafe(true);
  return {
    provide: Effect.provideServiceEffect(
      Clock.Clock,
      TestClock.testClockWith((clock) =>
        Effect.succeed({
          ...clock,
          sleep: (duration) => clock.sleep(duration).pipe(Effect.andThen(awake.await)),
        } satisfies Clock.Clock),
      ),
    ),
    sleep: awake.close.pipe(
      Effect.andThen(TestClock.adjust("17 minutes")),
      Effect.andThen(awake.open),
    ),
  };
}
