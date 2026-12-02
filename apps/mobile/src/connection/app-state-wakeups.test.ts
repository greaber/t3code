import { describe, expect, it } from "@effect/vitest";

import { mobileApplicationActiveWakeup } from "./app-state-wakeups";

describe("mobileApplicationActiveWakeup", () => {
  it.each([
    ["inactive without background (iOS default)", null, 5_000, undefined, null],
    [
      "inactive without background (Android)",
      null,
      5_000,
      { ignoreWithoutBackground: false },
      "application-active-probe",
    ],
    ["background just under 10 s", 0, 9_999, undefined, "application-active-probe"],
    ["background of 10 s or more", 0, 10_000, undefined, "application-active-long"],
  ] as const)("%s", (_case, backgroundedAtMs, activeAtMs, options, expected) => {
    expect(mobileApplicationActiveWakeup(backgroundedAtMs, activeAtMs, options)).toBe(expected);
  });
});
