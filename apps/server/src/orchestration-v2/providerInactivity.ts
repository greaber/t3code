import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

export const PROVIDER_INACTIVITY_SLICE_MS = 60_000;

// On wake, timers may fire together or resume with a jump in wall time. As with ACP
// prompt inactivity, give the provider a fresh window when a short timer ran very late.
// Each Claude request starts and usually interrupts this timer. Avoid a span per request.
export const waitForProviderInactivity = Effect.fnUntraced(function* (timeoutMs: number) {
  let remaining = timeoutMs;
  while (remaining > 0) {
    const slice = Math.min(remaining, PROVIDER_INACTIVITY_SLICE_MS);
    const start = yield* Clock.currentTimeMillis;
    yield* Effect.sleep(slice);
    const elapsed = (yield* Clock.currentTimeMillis) - start;
    remaining = elapsed > slice + 10_000 ? timeoutMs : remaining - slice;
  }
});
