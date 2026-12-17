import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  ProviderInstanceId,
  UsageLimitSourceId,
  type ServerProvider,
  type ServerProviderResetCredits,
  type ServerProviderUsageLimits,
  type ServerProviderUsageWindow,
  type UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
import type { AutoResetRecord } from "@t3tools/shared/usageLimits";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import { ClaudeDriver } from "../provider/Drivers/ClaudeDriver.ts";
import { CodexDriver } from "../provider/Drivers/CodexDriver.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AutoResetCredits from "./AutoResetCredits.ts";
import { afterAutoReset, planAutoReset } from "./AutoResetCredits.ts";
import * as ResetCredits from "./ResetCredits.ts";
import { resetCreditReadings, type ResetCreditReading } from "./ResetCredits.ts";
import * as UsageLimitSources from "./UsageLimitSources.ts";

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const nowMs = Date.parse("2026-12-17T12:00:00.000Z");
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const codex = CodexDriver.driverKind;
const claude = ClaudeDriver.driverKind;

const window = (
  id: string,
  usedPercent: number,
  resetsAtMs: number | null,
): ServerProviderUsageWindow => ({
  id,
  kind: "weekly",
  label: id,
  usedPercent,
  ...(resetsAtMs === null ? {} : { resetsAt: iso(resetsAtMs) }),
});

const limits = (
  windows: ReadonlyArray<ServerProviderUsageWindow>,
  checkedAtMs = nowMs,
  resetCredits: ServerProviderResetCredits = { availableCount: 1, nextCreditId: "credit-1" },
): ServerProviderUsageLimits => ({ checkedAt: iso(checkedAtMs), windows, resetCredits });

const reading = (
  usage: ServerProviderUsageLimits,
  overrides: Partial<ResetCreditReading> = {},
): ResetCreditReading => ({
  account: "codex:me@example.com",
  driver: codex,
  email: "me@example.com",
  workspaceId: undefined,
  label: "Codex",
  target: { instanceId: ProviderInstanceId.make("codex-main") },
  canRedeem: true,
  limits: usage,
  ...overrides,
});

const weekly = (usedPercent: number, resetsAtMs: number | null = nowMs + 3 * DAY_MS) =>
  window("secondary", usedPercent, resetsAtMs);

const plan = (
  readings: ReadonlyArray<ResetCreditReading>,
  at = nowMs,
  memo?: AutoResetCredits.AutoResetAccountMemo,
) => planAutoReset(readings, memo, at);

describe("planAutoReset trigger", () => {
  it.each([
    [96.9, nowMs + 3 * DAY_MS, null],
    [97, nowMs + 3 * DAY_MS, "secondary"],
    [100, nowMs + 3 * DAY_MS, "secondary"],
    // A window this close to its own reset refills for free.
    [100, nowMs + 12 * HOUR_MS, null],
    [100, nowMs + 12 * HOUR_MS + 1, "secondary"],
    // An unknown reset time never qualifies.
    [100, null, null],
  ] as const)("%s%% used, resetting at %s -> %s", (usedPercent, resetsAtMs, expected) => {
    assert.equal(
      plan([reading(limits([weekly(usedPercent, resetsAtMs)]))]).plan?.windowId ?? null,
      expected,
    );
  });

  it("needs a banked credit and a reading that loaded", () => {
    assert.isNull(plan([reading(limits([weekly(100)], nowMs, { availableCount: 0 }))]).plan);
    assert.isNull(
      plan([reading({ ...limits([weekly(100)]), unavailable: { reason: "probeFailed" } })]).plan,
    );
  });

  it("re-reads a reading older than 15 minutes before spending, at most every 5 minutes", () => {
    const stale = [reading(limits([weekly(100)], nowMs - 15 * MINUTE_MS - 1))];
    const first = plan(stale);
    assert.isNull(first.plan);
    assert.equal(first.refresh.length, 1);
    const again = plan(stale, nowMs + MINUTE_MS, first.memo);
    assert.deepEqual(again.refresh, []);
    assert.equal(again.wakeAtMs, nowMs + 5 * MINUTE_MS);
    assert.equal(plan(stale, nowMs + 5 * MINUTE_MS, first.memo).refresh.length, 1);
    assert.equal(
      plan([reading(limits([weekly(100)], nowMs - 15 * MINUTE_MS))]).plan?.windowId,
      "secondary",
    );
  });
});

describe("planAutoReset accounts", () => {
  const hubSource = (account: Partial<UsageLimitSourceSnapshot["accounts"][number]>) =>
    ({
      id: UsageLimitSourceId.make("hub"),
      kind: "cliproxy",
      label: "Hub",
      checkedAt: iso(nowMs),
      accounts: [
        {
          id: "codex-me.json",
          driver: codex,
          email: "Me@example.com",
          workspaceId: "ws-1",
          usageLimits: limits([weekly(100)], nowMs, {
            availableCount: 2,
            nextCreditId: "hub-credit",
          }),
          ...account,
        },
      ],
    }) satisfies UsageLimitSourceSnapshot;
  const instance = (driver: ServerProvider["driver"], usage: ServerProviderUsageLimits) =>
    ({
      instanceId: ProviderInstanceId.make(`${driver}-main`),
      driver,
      enabled: true,
      auth: { status: "authenticated", email: "me@example.com" },
      usageLimits: usage,
    }) as unknown as ServerProvider;

  it("joins a login read directly and through a hub, whichever reading is fresher", () => {
    // The direct reading names no workspace; it joins the login's only known one.
    for (const [hubAt, directAt, expected] of [
      [nowMs, nowMs - MINUTE_MS, "hub-credit"],
      [nowMs - MINUTE_MS, nowMs, null],
    ] as const) {
      const readings = resetCreditReadings(
        [
          instance(
            codex,
            limits([weekly(5)], directAt, { availableCount: 2, nextCreditId: "direct-credit" }),
          ),
        ],
        [
          hubSource({
            usageLimits: limits([weekly(100)], hubAt, {
              availableCount: 2,
              nextCreditId: "hub-credit",
            }),
          }),
        ],
      );
      assert.deepEqual(
        readings.map((entry) => entry.account),
        ["codex:me@example.com:ws-1", "codex:me@example.com:ws-1"],
      );
      // Only the freshest reading decides, and a hub redeems first when it can.
      assert.equal(plan(readings).plan?.creditId ?? null, expected);
    }
  });

  it("redeems Claude logins through their own driver and never through a hub", () => {
    const options = [
      { creditId: "weekly", label: "Weekly reset", description: "x", availableCount: 1 },
    ];
    const readings = resetCreditReadings(
      [
        instance(
          claude,
          limits([window("seven_day", 100, nowMs + 3 * DAY_MS)], nowMs, {
            availableCount: 1,
            nextCreditId: "weekly",
            options,
          }),
        ),
      ],
      [
        hubSource({
          id: "claude-me.json",
          driver: claude,
          workspaceId: undefined,
          usageLimits: limits([window("seven_day", 100, nowMs + 3 * DAY_MS)], nowMs + 1, {
            availableCount: 1,
            nextCreditId: "weekly",
            options,
          }),
        }),
      ],
    );
    assert.deepEqual(
      readings.map((entry) => [entry.driver, entry.canRedeem]),
      [
        [claude, false],
        [claude, true],
      ],
    );
    const chosen = plan(readings).plan;
    assert.equal(chosen?.creditId, "weekly");
    assert.deepEqual(chosen?.reading.target, {
      instanceId: ProviderInstanceId.make("claudeAgent-main"),
    });
  });
});

describe("planAutoReset credit choice", () => {
  const claudeOptions = (
    options: ReadonlyArray<{ creditId: string; label: string; expiresInMs?: number }>,
  ): ServerProviderResetCredits => ({
    availableCount: options.length,
    ...(options[0] ? { nextCreditId: options[0].creditId } : {}),
    options: options.map(({ creditId, label, expiresInMs }) => ({
      creditId,
      label,
      description: label,
      availableCount: 1,
      ...(expiresInMs === undefined ? {} : { expiresAt: iso(nowMs + expiresInMs) }),
    })),
  });

  it("uses Codex credits on the plan's windows only, and settles both of them", () => {
    assert.isNull(plan([reading(limits([window("individual", 100, nowMs + 20 * DAY_MS)]))]).plan);
    const chosen = plan([
      reading(
        limits([
          window("primary", 99, nowMs + 2 * HOUR_MS),
          weekly(98),
          window("individual", 100, nowMs + 20 * DAY_MS),
        ]),
      ),
    ]).plan;
    assert.equal(chosen?.windowId, "secondary");
    assert.equal(chosen?.creditId, "credit-1");
    // The workspace credit limit is not refilled, so the answer leaves it alone.
    assert.deepEqual(
      chosen?.settles.map((settled) => settled.windowId),
      ["primary", "secondary"],
    );
  });

  it.each([
    [
      "the soonest-expiring reset across every spent window",
      [
        window("seven_day", 100, nowMs + 3 * DAY_MS),
        window("seven_day_fable", 100, nowMs + 3 * DAY_MS),
      ],
      [
        { creditId: "weekly", label: "Weekly reset", expiresInMs: 9 * DAY_MS },
        { creditId: "full", label: "Full reset", expiresInMs: 4 * DAY_MS },
        { creditId: "fable", label: "Fable reset", expiresInMs: 1 * DAY_MS },
      ],
      "fable",
    ],
    [
      "a Fable reset for the Fable allowance only",
      [window("seven_day", 100, nowMs + 3 * DAY_MS)],
      [{ creditId: "fable", label: "Fable reset" }],
      undefined,
    ],
    [
      "nothing for another model's allowance",
      [window("seven_day_orbit", 100, nowMs + 3 * DAY_MS)],
      [
        { creditId: "weekly", label: "Weekly reset" },
        { creditId: "full", label: "Full reset" },
      ],
      undefined,
    ],
  ] as const)("Claude: %s", (_name, windows, options, expected) => {
    const chosen = plan([
      reading(limits(windows, nowMs, claudeOptions(options)), {
        driver: claude,
        account: "claude",
      }),
    ]).plan;
    assert.equal(chosen?.creditId, expected);
  });
});

describe("planAutoReset after an attempt", () => {
  const at = (usedPercent: number, checkedAtMs: number, resetsAtMs = nowMs + 3 * DAY_MS) => [
    reading(limits([weekly(usedPercent, resetsAtMs)], checkedAtMs)),
  ];
  const first = plan(at(98, nowMs)).plan!;

  it("never spends twice on one window generation, even on a lagging token tick", () => {
    const memo = afterAutoReset(undefined, first, "reset", nowMs + 1);
    const later = nowMs + HOUR_MS;
    // Fresh readings after the cooldown that still show the generation the credit refilled.
    assert.isNull(plan(at(100, later - MINUTE_MS), later, memo).plan);
    const recovered = plan(at(3, later - 2 * MINUTE_MS), later, memo).memo;
    assert.isNull(plan(at(100, later - MINUTE_MS), later, recovered).plan);
    // A Codex reset restarts the window; spending on the new one waits out the cooldown.
    const replaced = at(99, nowMs + 3, nowMs + 8 * DAY_MS);
    assert.isNull(plan(replaced, nowMs + 15 * MINUTE_MS, memo).plan);
    assert.equal(plan(replaced, nowMs + 15 * MINUTE_MS + 1, memo).plan?.windowId, "secondary");
  });

  it("treats a reset whose new limits could not be confirmed as spent", () => {
    const memo = afterAutoReset(undefined, first, "reset", nowMs + 1);
    assert.isNull(plan(at(100, nowMs + 2), nowMs + DAY_MS, memo).plan);
  });

  it("retries a refused early reset once the window is at its limit, then waits for recovery", () => {
    const refused = afterAutoReset(undefined, first, "nothingToReset", nowMs + 1);
    const soon = nowMs + MINUTE_MS;
    assert.isNull(plan(at(99, nowMs + 2), soon, refused).plan);
    const atLimit = plan(at(100, nowMs + 2), soon, refused);
    assert.equal(atLimit.plan?.windowId, "secondary");
    const again = afterAutoReset(atLimit.memo, atLimit.plan!, "nothingToReset", soon);
    assert.isNull(plan(at(100, soon + 1), soon + MINUTE_MS, again).plan);
    // Recovery, in a reading after the answer, clears the refusal.
    const recovered = plan(at(40, soon + 2), soon + MINUTE_MS, again).memo;
    assert.equal(plan(at(98, soon + 3), soon + MINUTE_MS, recovered).plan?.windowId, "secondary");
  });

  it("reconsiders after no credit once a new grant appears", () => {
    const memo = afterAutoReset(undefined, first, "noCredit", nowMs + 1);
    assert.isNull(plan(at(100, nowMs + 2), nowMs + MINUTE_MS, memo).plan);
    const granted = [
      reading(limits([weekly(100)], nowMs + 2, { availableCount: 2, nextCreditId: "credit-2" })),
    ];
    assert.equal(plan(granted, nowMs + MINUTE_MS, memo).plan?.creditId, "credit-2");
  });

  it("backs off after failures, doubling up to six hours", () => {
    let memo = afterAutoReset(undefined, first, null, nowMs);
    assert.equal(memo.retryAtMs, nowMs + 15 * MINUTE_MS);
    assert.isNull(plan(at(98, nowMs + 1), nowMs + 15 * MINUTE_MS - 1, memo).plan);
    assert.isNotNull(plan(at(98, nowMs + 14 * MINUTE_MS), nowMs + 15 * MINUTE_MS, memo).plan);
    for (let failure = 2; failure <= 7; failure++) memo = afterAutoReset(memo, first, null, nowMs);
    assert.equal(memo.retryAtMs, nowMs + 6 * HOUR_MS);
  });
});

it.effect("runs a manual redemption first and lets auto-use recheck before spending", () =>
  Effect.gen(function* () {
    const instanceId = ProviderInstanceId.make("codex-main");
    const gate = yield* Deferred.make<void>();
    const started = yield* Queue.unbounded<void>();
    const spent = yield* Ref.make(0);
    const recovered = yield* Ref.make(false);
    const layer = ResetCredits.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
          Layer.mock(UsageLimitSources.UsageLimitSources)({ current: Effect.succeed([]) }),
          Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
            getInstance: () =>
              Effect.succeed({
                enabled: true,
                consumeResetCredit: () =>
                  Queue.offer(started, undefined).pipe(
                    Effect.andThen(Deferred.await(gate)),
                    Effect.andThen(Ref.update(spent, (count) => count + 1)),
                    Effect.andThen(Ref.set(recovered, true)),
                    Effect.as({ outcome: "reset" as const }),
                  ),
              } as never),
          }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const resetCredits = yield* ResetCredits.ResetCredits;
      const manual = yield* Effect.forkChild(resetCredits.consume({ instanceId }));
      yield* Queue.take(started);
      const auto = yield* Effect.forkChild(
        resetCredits.consumeIf(
          { instanceId },
          Effect.map(Ref.get(recovered), (done) => !done),
        ),
      );
      yield* Deferred.succeed(gate, undefined);
      assert.deepEqual(yield* Fiber.join(manual), { outcome: "reset" });
      assert.isUndefined(yield* Fiber.join(auto));
      assert.equal(yield* Ref.get(spent), 1);
    }).pipe(Effect.provide(layer));
  }),
);

const makeWorld = Effect.fn("test.makeWorld")(function* (stateDir: string) {
  const providersRef = yield* Ref.make<ReadonlyArray<ServerProvider>>([]);
  const providerChanges = yield* Queue.unbounded<ReadonlyArray<ServerProvider>>();
  const armedRef = yield* Ref.make(false);
  const settingsChanges = yield* Queue.unbounded<void>();
  const redemptions = yield* Queue.unbounded<readonly [string, number]>();
  const shown = yield* Queue.unbounded<ReadonlyArray<AutoResetRecord>>();
  const disarmOnRedeem = yield* Ref.make(false);
  const publish = (next: ReadonlyArray<ServerProvider>) =>
    Ref.set(providersRef, next).pipe(Effect.andThen(Queue.offer(providerChanges, next)));
  const services = Layer.mergeAll(
    Scheduler.layer,
    ServerConfig.layerTest(process.cwd(), stateDir),
    Layer.mock(ServerSettings.ServerSettingsService)({
      getSettings: Ref.get(armedRef).pipe(
        Effect.map((autoUseResetCredits) => ({ autoUseResetCredits }) as never),
      ),
      streamChanges: Stream.fromQueue(settingsChanges).pipe(Stream.as({} as never)),
    }),
    Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: Ref.get(providersRef),
      streamChanges: Stream.fromQueue(providerChanges),
      setAutoResetRecords: (records) => Queue.offer(shown, records).pipe(Effect.asVoid),
      refreshUsageLimits: () => Effect.void,
    }),
    Layer.mock(UsageLimitSources.UsageLimitSources)({
      current: Effect.succeed([]),
      streamChanges: Stream.never,
      setAutoResetRecords: () => Effect.void,
    }),
  );
  const instances = Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
    getInstance: (instanceId) =>
      Effect.succeed({
        enabled: true,
        // A real driver re-reads its limits; these readings stay stale until the test publishes.
        consumeResetCredit: () =>
          Effect.gen(function* () {
            yield* Queue.offer(redemptions, [instanceId, (yield* Clock.currentTimeMillis) - nowMs]);
            if (yield* Ref.get(disarmOnRedeem)) yield* Ref.set(armedRef, false);
            return {
              outcome: "reset" as const,
              warning: "Credit redeemed, but the hub cooldown could not be cleared.",
            };
          }),
      } as never),
  });
  const layer = AutoResetCredits.layer.pipe(
    Layer.provideMerge(ResetCredits.layer.pipe(Layer.provide(instances))),
    Layer.provideMerge(services),
    Layer.provide(NodeServices.layer),
  );
  const arm = Ref.set(armedRef, true).pipe(Effect.andThen(Queue.offer(settingsChanges, undefined)));
  return { layer, publish, arm, redemptions, shown, disarmOnRedeem };
});

const provider = (
  email: string,
  usedPercent: number,
  checkedAtMs: number,
  resetsAtMs = nowMs + 3 * DAY_MS,
) =>
  ({
    instanceId: ProviderInstanceId.make(email.split("@")[0]!),
    driver: codex,
    enabled: true,
    auth: { status: "authenticated", email },
    usageLimits: limits([weekly(usedPercent, resetsAtMs)], checkedAtMs),
  }) as unknown as ServerProvider;

it.effect(
  "redeems only while armed, never twice per generation, and keeps the notice across restarts",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-auto-reset-" });
      yield* TestClock.setTime(nowMs);
      const world = yield* makeWorld(stateDir);
      yield* world.publish([provider("me@example.com", 99, nowMs)]);
      yield* Effect.gen(function* () {
        assert.deepEqual(yield* Queue.take(world.shown), []);
        yield* TestClock.adjust("10 seconds");
        yield* world.arm;
        yield* TestClock.adjust("5 seconds");
        // Nothing was redeemed in the 15 seconds the switch was off.
        assert.deepEqual(yield* Queue.take(world.redemptions), ["me", 15_000]);
        assert.deepEqual(yield* Queue.take(world.shown), [
          {
            driver: codex,
            email: "me@example.com",
            at: iso(nowMs + 15_000),
            warning: "Credit redeemed, but the hub cooldown could not be cleared.",
          },
        ]);
        // A lagging tick of the old window, then the restarted window filling up again early.
        yield* TestClock.adjust("5 seconds");
        yield* world.publish([provider("me@example.com", 100, nowMs + 20_000)]);
        yield* TestClock.adjust("5 seconds");
        yield* world.publish([provider("me@example.com", 99, nowMs + 25_000, nowMs + 8 * DAY_MS)]);
        yield* TestClock.adjust("15 minutes");
        // The new generation qualifies only once the 15-minute cooldown has passed.
        assert.deepEqual(yield* Queue.take(world.redemptions), ["me", 915_000]);
        assert.equal((yield* Queue.take(world.shown)).length, 2);
      }).pipe(Effect.provide(world.layer), Effect.scoped);

      // A restarted server shows the persisted notices before anything new happens.
      const restarted = yield* makeWorld(stateDir);
      yield* Effect.gen(function* () {
        const records = yield* Queue.take(restarted.shown);
        assert.deepEqual(
          records.map((record) => record.at),
          [iso(nowMs + 15_000), iso(nowMs + 915_000)],
        );
      }).pipe(Effect.provide(restarted.layer), Effect.scoped);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("stops spending as soon as the switch is turned off mid-sweep", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-auto-reset-" });
    yield* TestClock.setTime(nowMs);
    const world = yield* makeWorld(stateDir);
    yield* world.publish([
      provider("me@example.com", 99, nowMs),
      provider("you@example.com", 99, nowMs),
    ]);
    yield* Ref.set(world.disarmOnRedeem, true);
    yield* Effect.gen(function* () {
      assert.deepEqual(yield* Queue.take(world.shown), []);
      yield* TestClock.adjust("5 seconds");
      yield* world.arm;
      yield* TestClock.adjust("5 seconds");
      // Redeeming the first login turns the switch off before the second is reached.
      assert.deepEqual(yield* Queue.take(world.redemptions), ["me", 10_000]);
      assert.equal((yield* Queue.take(world.shown)).length, 1);
      yield* Ref.set(world.disarmOnRedeem, false);
      yield* TestClock.adjust("1 minute");
      yield* world.publish([
        provider("me@example.com", 2, nowMs + 70_000, nowMs + 8 * DAY_MS),
        provider("you@example.com", 99, nowMs + 70_000),
      ]);
      yield* world.arm;
      yield* TestClock.adjust("5 seconds");
      // The second login waited for the switch to come back on.
      assert.deepEqual(yield* Queue.take(world.redemptions), ["you", 75_000]);
    }).pipe(Effect.provide(world.layer), Effect.scoped);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);
