import { assert, describe, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  UsageLimitSourceId,
  type ServerProvider,
  type ServerProviderResetCredits,
  type ServerProviderUsageLimits,
  type ServerProviderUsageWindow,
  type UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AutoResetCredits from "./AutoResetCredits.ts";
import {
  afterAutoReset,
  autoResetCandidates,
  planAutoReset,
  type AutoResetCandidate,
} from "./AutoResetCredits.ts";
import * as UsageLimitSources from "./UsageLimitSources.ts";

const HOUR_MS = 60 * 60 * 1000;
const nowMs = Date.parse("2026-12-17T12:00:00.000Z");
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const codex = ProviderDriverKind.make("codex");
const claude = ProviderDriverKind.make("claude");

const window = (
  id: string,
  usedPercent: number,
  resetInMs: number | null,
): ServerProviderUsageWindow => ({
  id,
  kind: "weekly",
  label: id,
  usedPercent,
  ...(resetInMs === null ? {} : { resetsAt: iso(nowMs + resetInMs) }),
});

const limits = (
  windows: ReadonlyArray<ServerProviderUsageWindow>,
  resetCredits: ServerProviderResetCredits = { availableCount: 1 },
  checkedAtMs = nowMs,
): ServerProviderUsageLimits => ({ checkedAt: iso(checkedAtMs), windows, resetCredits });

const direct = (
  driver: ProviderDriverKind,
  usage: ServerProviderUsageLimits,
): AutoResetCandidate => ({
  account: "login",
  driver,
  target: { instanceId: ProviderInstanceId.make(`${driver}-main`) },
  limits: usage,
});

const claudeCredits = (
  options: ReadonlyArray<{ creditId: string; label: string; expiresInMs?: number }>,
): ServerProviderResetCredits => ({
  availableCount: options.length,
  nextCreditId: options[0]?.creditId,
  options: options.map(({ creditId, label, expiresInMs }) => ({
    creditId,
    label,
    description: label,
    availableCount: 1,
    ...(expiresInMs === undefined ? {} : { expiresAt: iso(nowMs + expiresInMs) }),
  })),
});

const plannedWindow = (candidate: AutoResetCandidate) =>
  planAutoReset([candidate], undefined, nowMs).plan?.windowId ?? null;

describe("planAutoReset trigger", () => {
  it.each([
    [96.9, 3 * 24 * HOUR_MS, null],
    [97, 3 * 24 * HOUR_MS, "secondary"],
    [100, 3 * 24 * HOUR_MS, "secondary"],
    // A window this close to its own reset refills for free.
    [100, 12 * HOUR_MS, null],
    [100, 12 * HOUR_MS + 1, "secondary"],
    // An unknown reset time is treated as soon.
    [100, null, null],
  ] as const)("%s%% used, reset in %sms -> %s", (usedPercent, resetInMs, expected) => {
    assert.equal(
      plannedWindow(direct(codex, limits([window("secondary", usedPercent, resetInMs)]))),
      expected,
    );
  });

  it("needs a banked credit and a reading that loaded", () => {
    const spent = [window("secondary", 100, 3 * 24 * HOUR_MS)];
    assert.isNull(plannedWindow(direct(codex, limits(spent, { availableCount: 0 }))));
    assert.isNull(
      plannedWindow(
        direct(codex, {
          ...limits(spent),
          unavailable: { reason: "probeFailed" },
        }),
      ),
    );
  });
});

describe("planAutoReset credit choice", () => {
  it("uses Codex credits only on the plan's rate-limit windows", () => {
    assert.isNull(
      plannedWindow(direct(codex, limits([window("individual", 100, 20 * 24 * HOUR_MS)]))),
    );
    const plan = planAutoReset(
      [
        direct(
          codex,
          limits([window("primary", 99, 2 * HOUR_MS), window("secondary", 98, 3 * 24 * HOUR_MS)]),
        ),
      ],
      undefined,
      nowMs,
    ).plan;
    assert.equal(plan?.windowId, "secondary");
    assert.isUndefined(plan?.creditId);
    // One Codex credit refills both windows, so its answer settles both.
    assert.deepEqual(
      [...(plan?.settles ?? [])],
      [
        ["primary", "near"],
        ["secondary", "near"],
      ],
    );
  });

  it("redeems the hub's soonest-expiring Codex credit", () => {
    const [candidate] = autoResetCandidates(
      [],
      [
        {
          id: UsageLimitSourceId.make("hub"),
          kind: "cliproxy",
          label: "Hub",
          checkedAt: iso(nowMs),
          accounts: [
            {
              id: "codex-a.json",
              driver: codex,
              email: "A@example.com",
              usageLimits: limits([window("secondary", 100, 3 * 24 * HOUR_MS)], {
                availableCount: 2,
                nextCreditId: "credit-soonest",
              }),
            },
            {
              id: "claude-a.json",
              driver: claude,
              usageLimits: limits([window("seven_day", 100, 3 * 24 * HOUR_MS)]),
            },
          ],
        } satisfies UsageLimitSourceSnapshot,
      ],
    );
    assert.equal(candidate?.account, "codex:a@example.com");
    assert.equal(planAutoReset([candidate!], undefined, nowMs).plan?.creditId, "credit-soonest");
  });

  it.each([
    [
      "the soonest-expiring reset that refills the week",
      "seven_day",
      [
        { creditId: "weekly", label: "Weekly reset", expiresInMs: 9 * 24 * HOUR_MS },
        { creditId: "full", label: "Full reset", expiresInMs: 4 * 24 * HOUR_MS },
        { creditId: "fable", label: "Fable reset", expiresInMs: 1 * 24 * HOUR_MS },
      ],
      "full",
    ],
    [
      "a Fable reset for the Fable allowance",
      "seven_day_fable",
      [
        { creditId: "weekly", label: "Weekly reset" },
        { creditId: "fable", label: "Fable reset" },
      ],
      "fable",
    ],
    [
      "no Fable reset for the whole week",
      "seven_day",
      [{ creditId: "fable", label: "Fable reset" }],
      undefined,
    ],
    [
      "nothing for another model's allowance",
      "seven_day_orbit",
      [
        { creditId: "weekly", label: "Weekly reset" },
        { creditId: "full", label: "Full reset" },
      ],
      undefined,
    ],
  ] as const)("Claude: %s", (_name, windowId, options, expected) => {
    const plan = planAutoReset(
      [
        direct(
          claude,
          limits([window(windowId, 100, 3 * 24 * HOUR_MS)], claudeCredits([...options])),
        ),
      ],
      undefined,
      nowMs,
    ).plan;
    assert.equal(plan?.creditId, expected);
  });
});

describe("planAutoReset after an attempt", () => {
  const candidate = (usedPercent: number, checkedAtMs: number) =>
    direct(
      codex,
      limits([window("secondary", usedPercent, 3 * 24 * HOUR_MS)], undefined, checkedAtMs),
    );
  const first = planAutoReset([candidate(98, nowMs)], undefined, nowMs).plan!;

  it("waits for a later reading, then never redeems the same exhaustion twice", () => {
    const state = afterAutoReset(undefined, first, "reset", nowMs);
    // The reading from before the redemption, and a later one that still lags.
    assert.isNull(planAutoReset([candidate(98, nowMs)], state, nowMs + 60_000).plan);
    assert.isNull(planAutoReset([candidate(100, nowMs + 1)], state, nowMs + 60_000).plan);
    // Once a reading shows the window refilled, the next exhaustion counts again.
    const recovered = planAutoReset([candidate(5, nowMs + 2)], state, nowMs + 60_000).state;
    assert.equal(
      planAutoReset([candidate(99, nowMs + 3)], recovered, nowMs + 60_000).plan?.windowId,
      "secondary",
    );
  });

  it("retries a refused early reset once the window is at its limit", () => {
    const state = afterAutoReset(undefined, first, "nothingToReset", nowMs);
    assert.isNull(planAutoReset([candidate(99, nowMs + 1)], state, nowMs + 60_000).plan);
    const atLimit = planAutoReset([candidate(100, nowMs + 1)], state, nowMs + 60_000);
    assert.equal(atLimit.plan?.windowId, "secondary");
    const refused = afterAutoReset(atLimit.state, atLimit.plan!, "nothingToReset", nowMs + 60_000);
    assert.isNull(planAutoReset([candidate(100, nowMs + 60_001)], refused, nowMs + HOUR_MS).plan);
  });

  it.each(["noCredit", "alreadyRedeemed"] as const)("treats %s as settled", (outcome) => {
    const state = afterAutoReset(undefined, first, outcome, nowMs);
    assert.isNull(planAutoReset([candidate(100, nowMs + 1)], state, nowMs + HOUR_MS).plan);
  });

  it("backs off after failures, doubling up to six hours", () => {
    let state = afterAutoReset(undefined, first, null, nowMs);
    assert.equal(state.retryAtMs, nowMs + 15 * 60_000);
    assert.isNull(planAutoReset([candidate(98, nowMs + 1)], state, nowMs + 15 * 60_000 - 1).plan);
    assert.isNotNull(planAutoReset([candidate(98, nowMs + 1)], state, nowMs + 15 * 60_000).plan);
    for (let failure = 2; failure <= 7; failure++) {
      state = afterAutoReset(state, first, null, nowMs);
    }
    assert.equal(state.retryAtMs, nowMs + 6 * HOUR_MS);
  });
});

it.effect("redeems only while armed, once per exhaustion, and shows it on the account", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(nowMs);
    const instanceId = ProviderInstanceId.make("codex-main");
    const reading = (usedPercent: number, checkedAtMs: number) =>
      ({
        instanceId,
        driver: codex,
        enabled: true,
        auth: { status: "authenticated", email: "me@example.com" },
        usageLimits: limits(
          [window("secondary", usedPercent, 3 * 24 * HOUR_MS)],
          undefined,
          checkedAtMs,
        ),
      }) as unknown as ServerProvider;
    const providersRef = yield* Ref.make([reading(99, nowMs)]);
    const providerChanges = yield* Queue.unbounded<ReadonlyArray<ServerProvider>>();
    const armedRef = yield* Ref.make(false);
    const settingsChanges = yield* Queue.unbounded<void>();
    const redemptions = yield* Queue.unbounded<number>();
    const records = yield* Queue.unbounded<string>();
    const publish = (next: ServerProvider) =>
      Ref.set(providersRef, [next]).pipe(Effect.andThen(Queue.offer(providerChanges, [next])));

    const layer = AutoResetCredits.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Scheduler.layer,
          Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Ref.get(armedRef).pipe(
              Effect.map((autoUseResetCredits) => ({ autoUseResetCredits }) as never),
            ),
            streamChanges: Stream.fromQueue(settingsChanges).pipe(Stream.as({} as never)),
          }),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Ref.get(providersRef),
            streamChanges: Stream.fromQueue(providerChanges),
            recordAutoResetCredit: (input) =>
              Queue.offer(records, `${input.instanceId}@${input.at}`).pipe(Effect.asVoid),
          }),
          Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
            getInstance: () =>
              Effect.succeed({
                enabled: true,
                // The provider's own refresh would follow; leaving the reading stale tests the guard.
                consumeResetCredit: () =>
                  Clock.currentTimeMillis.pipe(
                    Effect.flatMap((at) => Queue.offer(redemptions, at - nowMs)),
                    Effect.as("reset" as const),
                  ),
              } as never),
          }),
          Layer.mock(UsageLimitSources.UsageLimitSources)({
            current: Effect.succeed([]),
            streamChanges: Stream.never,
          }),
        ),
      ),
    );

    yield* Effect.gen(function* () {
      yield* TestClock.adjust("10 seconds");
      yield* Ref.set(armedRef, true);
      yield* Queue.offer(settingsChanges, undefined);
      yield* TestClock.adjust("5 seconds");
      // Nothing was redeemed in the 15 seconds the switch was off.
      assert.equal(yield* Queue.take(redemptions), 15_000);
      assert.equal(yield* Queue.take(records), `${instanceId}@${iso(nowMs + 15_000)}`);

      yield* TestClock.adjust("5 seconds");
      yield* publish(reading(100, nowMs + 20_000));
      yield* TestClock.adjust("5 seconds");
      yield* publish(reading(4, nowMs + 25_000));
      yield* TestClock.adjust("5 seconds");
      yield* publish(reading(98, nowMs + 30_000));
      yield* TestClock.adjust("5 seconds");
      // The stale and lagging readings did not redeem again; the second exhaustion did.
      assert.equal(yield* Queue.take(redemptions), 35_000);
    }).pipe(Effect.provide(layer));
  }),
);
