import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

export const PROVIDER_INACTIVITY_SLICE_MS = 60_000;

// On wake, timers may fire together or resume with a jump in wall time. As with ACP
// prompt inactivity, give the provider a fresh window when a short timer ran very late.
// Each Claude request starts and usually interrupts this timer. Avoid a span per request.
export const waitForProviderInactivity = Effect.fnUntraced(function* (
  timeoutMs: number,
  options?: { readonly sinceMs?: number; readonly onWake?: (nowMs: number) => void },
) {
  const elapsedMs =
    options?.sinceMs === undefined ? 0 : (yield* Clock.currentTimeMillis) - options.sinceMs;
  let remaining = timeoutMs - Math.max(0, elapsedMs);
  while (remaining > 0) {
    const slice = Math.min(remaining, PROVIDER_INACTIVITY_SLICE_MS);
    const start = yield* Clock.currentTimeMillis;
    yield* Effect.sleep(slice);
    const now = yield* Clock.currentTimeMillis;
    if (now - start > slice + 10_000) {
      options?.onWake?.(now);
      remaining = timeoutMs;
    } else {
      remaining -= slice;
    }
  }
});

// Only the wait is interruptible. The timeout handler that finalizes a turn runs separately.
export function clearProviderRetryWatch(context: {
  retryWatch?: Fiber.Fiber<unknown> | undefined;
}) {
  const watch = context.retryWatch;
  context.retryWatch = undefined;
  return watch === undefined ? Effect.void : Fiber.interrupt(watch);
}
