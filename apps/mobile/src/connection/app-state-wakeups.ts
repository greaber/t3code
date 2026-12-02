import type { Wakeups } from "@t3tools/client-runtime/connection";

const MOBILE_LONG_BACKGROUND_AFTER_MS = 10_000;

export type MobileApplicationActiveWakeup = Extract<
  Wakeups.ConnectionWakeup,
  "application-active-probe" | "application-active-long"
>;

export function mobileApplicationActiveWakeup(
  backgroundedAtMs: number | null,
  activeAtMs: number,
  options?: { readonly ignoreWithoutBackground?: boolean },
): MobileApplicationActiveWakeup | null {
  // iOS goes inactive without suspending for Control Center, alerts, and the app switcher.
  // Android can transition to active after lock screen, Doze, or overlays without a background event.
  if (backgroundedAtMs === null) {
    return options?.ignoreWithoutBackground === false ? "application-active-probe" : null;
  }
  return activeAtMs - backgroundedAtMs >= MOBILE_LONG_BACKGROUND_AFTER_MS
    ? "application-active-long"
    : "application-active-probe";
}
