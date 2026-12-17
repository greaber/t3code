import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  ProviderInstanceId,
  UsageLimitSourceId,
  type ProviderConsumeResetCreditOutcome,
  type ServerProvider,
  type ServerProviderResetCredits,
  type ServerProviderUsageLimits,
  type ServerProviderUsageWindow,
  type UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import type { AutoResetRecord } from "@t3tools/shared/usageLimits";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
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
const hubId = UsageLimitSourceId.make("hub");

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
const weekly = (usedPercent: number, resetsAtMs: number | null = nowMs + 3 * DAY_MS) =>
  window("secondary", usedPercent, resetsAtMs);

const limits = (
  windows: ReadonlyArray<ServerProviderUsageWindow>,
  checkedAtMs = nowMs,
  resetCredits: ServerProviderResetCredits = { availableCount: 1, nextCreditId: "credit-1" },
): ServerProviderUsageLimits => ({ checkedAt: iso(checkedAtMs), windows, resetCredits });

const hubReading = (
  usage: ServerProviderUsageLimits,
  overrides: Partial<ResetCreditReading> = {},
): ResetCreditReading => ({
  account: "codex:me@example.com:ws-1",
  driver: codex,
  email: "me@example.com",
  workspaceId: "ws-1",
  label: "Hub (codex)",
  target: { sourceId: hubId, accountId: "codex-me.json" },
  canRedeem: true,
  limits: usage,
  ...overrides,
});

const plan = (
  readings: ReadonlyArray<ResetCreditReading>,
  at = nowMs,
  guard?: AutoResetCredits.AutoResetGuard,
) => planAutoReset(readings, guard, at);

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
    const decision = plan([hubReading(limits([weekly(usedPercent, resetsAtMs)]))]);
    assert.equal(decision.plan?.windowId ?? null, expected);
  });

  it("needs a credit that is banked, named and unexpired, on a reading that loaded", () => {
    const spent = [weekly(100)];
    for (const credits of [
      { availableCount: 0, nextCreditId: "credit-1" },
      // A positive count without a credit id is left to the Use reset button.
      { availableCount: 2 },
      { availableCount: 1, nextCreditId: "credit-1", nextExpiresAt: iso(nowMs) },
    ]) {
      assert.isNull(plan([hubReading(limits(spent, nowMs, credits))]).plan);
    }
    assert.isNull(
      plan([hubReading({ ...limits(spent), unavailable: { reason: "probeFailed" } })]).plan,
    );
  });

  it("leaves direct sign-ins to the Use reset button", () => {
    for (const [driver, target] of [
      [codex, { instanceId: ProviderInstanceId.make("codex") }],
      [ClaudeDriver.driverKind, { instanceId: ProviderInstanceId.make("claudeAgent") }],
    ] as const) {
      const decision = plan([
        hubReading(limits([weekly(100)], nowMs - HOUR_MS), { driver, target }),
      ]);
      assert.isNull(decision.plan);
      assert.isFalse(decision.reread);
    }
  });

  it("re-reads hubs when their reading is over 15 minutes old, at most every 5 minutes", () => {
    const stale = [hubReading(limits([weekly(100)], nowMs - 15 * MINUTE_MS - 1))];
    const first = plan(stale);
    assert.isNull(first.plan);
    assert.isTrue(first.reread);
    const again = plan(stale, nowMs + MINUTE_MS, first.guard);
    assert.isFalse(again.reread);
    assert.equal(again.wakeAtMs, nowMs + 5 * MINUTE_MS);
    assert.isTrue(plan(stale, nowMs + 5 * MINUTE_MS, first.guard).reread);
  });
});

describe("planAutoReset logins", () => {
  const source = (id: string, usage: ServerProviderUsageLimits): UsageLimitSourceSnapshot => ({
    id: UsageLimitSourceId.make(id),
    kind: "cliproxy",
    label: id,
    checkedAt: usage.checkedAt,
    accounts: [
      {
        id: "codex-me.json",
        driver: codex,
        email: "Me@example.com",
        workspaceId: "ws-1",
        usageLimits: usage,
      },
    ],
  });
  const direct = {
    instanceId: ProviderInstanceId.make("codex"),
    driver: codex,
    enabled: true,
    auth: { status: "authenticated", email: "me@example.com" },
    // A fresher direct reading never decides: its token ticks restamp old windows.
    usageLimits: limits([weekly(5)], nowMs + MINUTE_MS),
  } as unknown as ServerProvider;

  it("judges a login by its freshest hub reading and spends its soonest credit", () => {
    const credit = (id: string, expiresInMs: number) => ({
      availableCount: 1,
      nextCreditId: id,
      nextExpiresAt: iso(nowMs + expiresInMs),
    });
    const readings = resetCreditReadings(
      [direct],
      [
        source("a", limits([weekly(100)], nowMs - MINUTE_MS, credit("later", 9 * DAY_MS))),
        source("b", limits([weekly(98)], nowMs, credit("sooner", DAY_MS))),
      ],
    );
    // One login: the direct reading names no workspace and joins the only one known.
    assert.deepEqual(
      new Set(readings.map((entry) => entry.account)),
      new Set(["codex:me@example.com:ws-1"]),
    );
    assert.deepEqual(new Set(readings.map((entry) => entry.workspaceId)), new Set(["ws-1"]));
    assert.equal(plan(readings).plan?.creditId, "sooner");
    const recovered = resetCreditReadings(
      [direct],
      [
        source("a", limits([weekly(100)], nowMs - MINUTE_MS)),
        source("b", limits([weekly(5)], nowMs)),
      ],
    );
    assert.isNull(plan(recovered).plan);
  });

  it("uses a credit on the plan's windows only, and settles each window it refills", () => {
    assert.isNull(
      plan([hubReading(limits([window("individual", 100, nowMs + 20 * DAY_MS)]))]).plan,
    );
    const chosen = plan([
      hubReading(
        limits([
          window("primary", 99, nowMs + 2 * HOUR_MS),
          weekly(98),
          window("individual", 100, nowMs + 20 * DAY_MS),
        ]),
      ),
    ]).plan;
    assert.equal(chosen?.windowId, "secondary");
    assert.deepEqual(
      chosen?.settles.map((settled) => settled.windowId),
      ["primary", "secondary"],
    );
  });
});

describe("planAutoReset after an attempt", () => {
  const at = (usedPercent: number, checkedAtMs: number, resetsAtMs = nowMs + 3 * DAY_MS) => [
    hubReading(limits([weekly(usedPercent, resetsAtMs)], checkedAtMs)),
  ];
  const first = plan(at(98, nowMs)).plan!;

  it("never spends twice on one window generation, even when its reset time jitters", () => {
    const guard = afterAutoReset(undefined, first, "reset", nowMs + 1);
    const later = nowMs + HOUR_MS;
    const jittered = nowMs + 3 * DAY_MS + 412;
    assert.isNull(plan(at(100, later - MINUTE_MS, jittered), later, guard).plan);
    const recovered = plan(at(3, later - 2 * MINUTE_MS, jittered), later, guard).guard;
    assert.isNull(plan(at(100, later - MINUTE_MS, jittered), later, recovered).plan);
    // A Codex reset restarts the window; spending on the new one waits out the cooldown.
    const replaced = at(99, nowMs + 3, nowMs + 8 * DAY_MS);
    assert.isNull(plan(replaced, nowMs + 15 * MINUTE_MS, guard).plan);
    assert.equal(plan(replaced, nowMs + 15 * MINUTE_MS + 1, guard).plan?.windowId, "secondary");
  });

  it("retries a refused early reset once the window is at its limit, then waits for recovery", () => {
    const refused = afterAutoReset(undefined, first, "nothingToReset", nowMs + 1);
    const soon = nowMs + MINUTE_MS;
    assert.isNull(plan(at(99, nowMs + 2), soon, refused).plan);
    const atLimit = plan(at(100, nowMs + 2), soon, refused);
    assert.equal(atLimit.plan?.windowId, "secondary");
    const again = afterAutoReset(atLimit.guard, atLimit.plan!, "nothingToReset", soon);
    assert.isNull(plan(at(100, soon + 1, nowMs + 3 * DAY_MS + 412), soon + MINUTE_MS, again).plan);
    // Recovery, in a reading after the answer, clears the refusal.
    const recovered = plan(at(40, soon + 2), soon + MINUTE_MS, again).guard;
    assert.equal(plan(at(98, soon + 3), soon + MINUTE_MS, recovered).plan?.windowId, "secondary");
  });

  it("reconsiders after no credit once a new credit appears", () => {
    const guard = afterAutoReset(undefined, first, "noCredit", nowMs + 1);
    assert.isNull(plan(at(100, nowMs + 2), nowMs + MINUTE_MS, guard).plan);
    const granted = [
      hubReading(limits([weekly(100)], nowMs + 2, { availableCount: 2, nextCreditId: "credit-2" })),
    ];
    assert.equal(plan(granted, nowMs + MINUTE_MS, guard).plan?.creditId, "credit-2");
  });

  it("reads the hub again after alreadyRedeemed instead of settling on stale credits", () => {
    const guard = afterAutoReset(undefined, first, "alreadyRedeemed", nowMs + 1);
    assert.equal(guard.windows.size, 0);
    assert.isTrue(plan(at(98, nowMs), nowMs + MINUTE_MS, guard).reread);
    assert.equal(plan(at(98, nowMs + 2), nowMs + MINUTE_MS, guard).plan?.windowId, "secondary");
  });

  it("backs off after failures, doubling up to six hours", () => {
    let guard = afterAutoReset(undefined, first, null, nowMs);
    assert.equal(guard.retryAtMs, nowMs + 15 * MINUTE_MS);
    assert.isNull(plan(at(98, nowMs + 1), nowMs + 15 * MINUTE_MS - 1, guard).plan);
    assert.isNotNull(plan(at(98, nowMs + 14 * MINUTE_MS), nowMs + 15 * MINUTE_MS, guard).plan);
    for (let failure = 2; failure <= 7; failure++)
      guard = afterAutoReset(guard, first, null, nowMs);
    assert.equal(guard.retryAtMs, nowMs + 6 * HOUR_MS);
  });
});

const directProvider = (usedPercent: number, checkedAtMs: number) =>
  ({
    instanceId: ProviderInstanceId.make("codex"),
    driver: codex,
    enabled: true,
    auth: { status: "authenticated", email: "me@example.com", workspaceId: "ws-1" },
    usageLimits: limits([weekly(usedPercent)], checkedAtMs),
  }) as unknown as ServerProvider;

it.effect("answers a confirmation from before the login's last redemption without spending", () =>
  Effect.gen(function* () {
    const spent = yield* Ref.make(0);
    const layer = ResetCredits.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          // The registry has not taken in the snapshot the redemption refreshed.
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed([directProvider(99, nowMs)]),
          }),
          Layer.mock(UsageLimitSources.UsageLimitSources)({ current: Effect.succeed([]) }),
          Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
            getInstance: () =>
              Effect.succeed({
                enabled: true,
                consumeResetCredit: () =>
                  Ref.update(spent, (count) => count + 1).pipe(
                    Effect.as({ outcome: "reset" as const }),
                  ),
              } as never),
          }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      yield* TestClock.setTime(nowMs + MINUTE_MS);
      const resetCredits = yield* ResetCredits.ResetCredits;
      const input = { instanceId: ProviderInstanceId.make("codex"), creditId: "credit-1" };
      assert.deepEqual(yield* resetCredits.consume(input), { outcome: "reset" });
      assert.deepEqual(yield* resetCredits.consume(input), { outcome: "alreadyRedeemed" });
      assert.equal(yield* Ref.get(spent), 1);
    }).pipe(Effect.provide(layer));
  }),
);

const makeWorld = Effect.fn("test.makeWorld")(function* (
  stateDir: string,
  // Without the disk, saving after a redemption cannot outlast the test clock's ticks.
  files: "disk" | "none" = "disk",
) {
  const hubAccountsRef = yield* Ref.make<ReadonlyArray<ServerProviderUsageLimits>>([]);
  const hubChanges = yield* Queue.unbounded<void>();
  const armedRef = yield* Ref.make(false);
  const settingsChanges = yield* Queue.unbounded<void>();
  const redemptions = yield* Queue.unbounded<readonly [string, number]>();
  const shown = yield* Queue.unbounded<ReadonlyArray<AutoResetRecord>>();
  const rereads = yield* Queue.unbounded<number>();
  const queued = yield* Queue.unbounded<void>();
  const gateRef = yield* Ref.make<Deferred.Deferred<void> | null>(null);
  const outcomeRef = yield* Ref.make<ProviderConsumeResetCreditOutcome>("reset");
  const providersRef = yield* Ref.make<ReadonlyArray<ServerProvider>>([]);
  const elapsed = Effect.map(Clock.currentTimeMillis, (at) => at - nowMs);
  const publish = (accounts: ReadonlyArray<ServerProviderUsageLimits>) =>
    Ref.set(hubAccountsRef, accounts).pipe(Effect.andThen(Queue.offer(hubChanges, undefined)));
  const current = Effect.map(Ref.get(hubAccountsRef), (accounts): UsageLimitSourceSnapshot[] => [
    {
      id: hubId,
      kind: "cliproxy",
      label: "Hub",
      checkedAt: iso(nowMs),
      accounts: accounts.map((usageLimits, index) => ({
        id: `codex-${index}.json`,
        driver: codex,
        email: index === 0 ? "me@example.com" : `login-${index}@example.com`,
        workspaceId: "ws-1",
        usageLimits,
      })),
    },
  ]);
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
      setAutoResetRecords: (records) => Queue.offer(shown, records).pipe(Effect.asVoid),
    }),
    Layer.mock(UsageLimitSources.UsageLimitSources)({
      current,
      streamChanges: Stream.fromQueue(hubChanges).pipe(Stream.as([])),
      setAutoResetRecords: () => Effect.void,
      refreshHubs: Effect.flatMap(elapsed, (at) => Queue.offer(rereads, at)).pipe(Effect.asVoid),
      // Like the hub, the switch and plan are checked under its lock right before the call.
      consumeResetCreditIf: (input, stillWanted) =>
        Effect.gen(function* () {
          yield* Queue.offer(queued, undefined);
          const gate = yield* Ref.get(gateRef);
          if (gate) yield* Deferred.await(gate);
          if (!(yield* stillWanted)) return undefined;
          yield* Queue.offer(redemptions, [input.accountId, yield* elapsed]);
          return { outcome: yield* Ref.get(outcomeRef) };
        }),
    }),
    Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
      getInstance: () =>
        Effect.succeed({
          enabled: true,
          consumeResetCredit: () => Effect.succeed({ outcome: "reset" as const }),
        } as never),
    }),
  );
  const layer = AutoResetCredits.layer.pipe(
    Layer.provide(
      files === "disk" ? NodeServices.layer : Layer.merge(FileSystem.layerNoop({}), Path.layer),
    ),
    Layer.provideMerge(ResetCredits.layer),
    Layer.provideMerge(services),
    Layer.provide(NodeServices.layer),
  );
  const setArmed = (on: boolean) =>
    Ref.set(armedRef, on).pipe(Effect.andThen(Queue.offer(settingsChanges, undefined)));
  return {
    layer,
    publish,
    setArmed,
    redemptions,
    shown,
    rereads,
    queued,
    gateRef,
    outcomeRef,
    providersRef,
  };
});

const tempDir = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.makeTempDirectoryScoped({ prefix: "t3-auto-reset-" });
});

it.effect("redeems through a hub only while armed, and a restart remembers what was spent", () =>
  Effect.gen(function* () {
    const stateDir = yield* tempDir;
    yield* TestClock.setTime(nowMs);
    const world = yield* makeWorld(stateDir);
    yield* world.publish([limits([weekly(99)], nowMs)]);
    yield* Effect.gen(function* () {
      assert.deepEqual(yield* Queue.take(world.shown), []);
      yield* TestClock.adjust("10 seconds");
      yield* world.setArmed(true);
      yield* TestClock.adjust("5 seconds");
      // Nothing was redeemed in the 15 seconds the switch was off.
      assert.deepEqual(yield* Queue.take(world.redemptions), ["codex-0.json", 15_000]);
      assert.deepEqual(yield* Queue.take(world.shown), [
        { driver: codex, email: "me@example.com", workspaceId: "ws-1", at: iso(nowMs + 15_000) },
      ]);
    }).pipe(Effect.provide(world.layer), Effect.scoped);

    // A restarted server still holds that generation spent, even on a lagging reading.
    const restarted = yield* makeWorld(stateDir);
    yield* restarted.publish([limits([weekly(100, nowMs + 3 * DAY_MS + 412)], nowMs + 20_000)]);
    yield* restarted.setArmed(true);
    yield* Effect.gen(function* () {
      assert.equal((yield* Queue.take(restarted.shown)).length, 1);
      yield* TestClock.adjust("15 minutes");
      // The restarted window filling up again qualifies once the cooldown has passed.
      yield* restarted.publish([limits([weekly(99, nowMs + 8 * DAY_MS)], nowMs + 915_000)]);
      yield* TestClock.adjust("5 seconds");
      assert.deepEqual(yield* Queue.take(restarted.redemptions), ["codex-0.json", 920_000]);
    }).pipe(Effect.provide(restarted.layer), Effect.scoped);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("does not redeem when the switch goes off while the redemption waits for the hub", () =>
  Effect.gen(function* () {
    const stateDir = yield* tempDir;
    yield* TestClock.setTime(nowMs);
    const world = yield* makeWorld(stateDir);
    const gate = yield* Deferred.make<void>();
    yield* Ref.set(world.gateRef, gate);
    yield* world.publish([limits([weekly(99)], nowMs)]);
    yield* Effect.gen(function* () {
      assert.deepEqual(yield* Queue.take(world.shown), []);
      yield* TestClock.adjust("5 seconds");
      yield* world.setArmed(true);
      yield* TestClock.adjust("5 seconds");
      yield* Queue.take(world.queued);
      yield* world.setArmed(false);
      yield* Ref.set(world.gateRef, null);
      yield* Deferred.succeed(gate, undefined);
      yield* TestClock.adjust("1 minute");
      yield* world.publish([limits([weekly(99)], nowMs + 70_000)]);
      yield* world.setArmed(true);
      yield* TestClock.adjust("5 seconds");
      // The queued redemption was dropped; the next one waited for the switch.
      assert.deepEqual(yield* Queue.take(world.redemptions), ["codex-0.json", 75_000]);
    }).pipe(Effect.provide(world.layer), Effect.scoped);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("skips a hub reading taken before a Use reset of the same login", () =>
  Effect.gen(function* () {
    const stateDir = yield* tempDir;
    yield* TestClock.setTime(nowMs);
    const world = yield* makeWorld(stateDir);
    yield* Ref.set(world.providersRef, [directProvider(99, nowMs)]);
    yield* world.publish([limits([weekly(99)], nowMs)]);
    yield* Effect.gen(function* () {
      assert.deepEqual(yield* Queue.take(world.shown), []);
      yield* TestClock.adjust("5 seconds");
      const resetCredits = yield* ResetCredits.ResetCredits;
      // Redeemed by hand; neither the registry nor the hub has a newer reading yet.
      yield* resetCredits.consume({ instanceId: ProviderInstanceId.make("codex") });
      yield* world.setArmed(true);
      yield* TestClock.adjust("1 minute");
      yield* world.publish([limits([weekly(99)], nowMs + 65_000)]);
      yield* TestClock.adjust("5 seconds");
      assert.deepEqual(yield* Queue.take(world.redemptions), ["codex-0.json", 70_000]);
    }).pipe(Effect.provide(world.layer), Effect.scoped);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("reads the hubs again once, after the hub says the credit was already redeemed", () =>
  Effect.gen(function* () {
    const stateDir = yield* tempDir;
    yield* TestClock.setTime(nowMs);
    const world = yield* makeWorld(stateDir, "none");
    yield* Ref.set(world.outcomeRef, "alreadyRedeemed");
    yield* world.publish([limits([weekly(99)], nowMs), limits([weekly(99)], nowMs)]);
    yield* Effect.gen(function* () {
      assert.deepEqual(yield* Queue.take(world.shown), []);
      yield* TestClock.adjust("5 seconds");
      yield* world.setArmed(true);
      yield* TestClock.adjust("5 seconds");
      const accounts = [yield* Queue.take(world.redemptions), yield* Queue.take(world.redemptions)];
      assert.deepEqual(accounts.map(([account]) => account).toSorted(), [
        "codex-0.json",
        "codex-1.json",
      ]);
      yield* TestClock.adjust("1 minute");
      // Both logins asked for a read; one read of the hub served them.
      yield* Queue.take(world.rereads);
      assert.equal(yield* Queue.size(world.rereads), 0);
      yield* TestClock.adjust("3 minutes");
      assert.equal(yield* Queue.size(world.rereads), 0);
      assert.equal(yield* Queue.size(world.redemptions), 0);
    }).pipe(Effect.provide(world.layer), Effect.scoped);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("redeems end to end through a CLIProxyAPI hub and shows it on that login", () =>
  Effect.gen(function* () {
    const stateDir = yield* tempDir;
    yield* TestClock.setTime(nowMs);
    const consumed = yield* Queue.unbounded<string>();
    const shown = yield* Queue.unbounded<ReadonlyArray<AutoResetRecord>>();
    let usedPercent = 99;
    let resetAt = Math.floor((nowMs + 3 * DAY_MS) / 1000);
    const hub = HttpClient.make((request) =>
      Effect.gen(function* () {
        const path = new URL(request.url).pathname;
        const body =
          request.body._tag === "Uint8Array"
            ? (JSON.parse(new TextDecoder().decode(request.body.body)) as {
                url?: string;
                data?: string;
              })
            : undefined;
        const reply = (json: unknown) => HttpClientResponse.fromWeb(request, Response.json(json));
        if (path.endsWith("/auth-files")) {
          return reply({
            files: [
              {
                id: "codex-me.json",
                auth_index: "a",
                provider: "codex",
                email: "me@example.com",
                id_token: { chatgpt_account_id: "ws-1" },
              },
            ],
          });
        }
        if (path.endsWith("/reset-quota")) return reply({});
        const upstream = (value: unknown) =>
          reply({ status_code: 200, body: JSON.stringify(value) });
        if (body?.url?.endsWith("/consume")) {
          yield* Queue.offer(consumed, JSON.parse(body.data ?? "{}").credit_id);
          usedPercent = 0;
          resetAt = Math.floor((nowMs + 10 * DAY_MS) / 1000);
          return upstream({ code: "reset" });
        }
        if (body?.url?.endsWith("/rate-limit-reset-credits")) {
          return upstream({
            credits: [
              {
                id: "credit-1",
                expires_at: "2099-01-01T00:00:00Z",
                status: "available",
                reset_type: "codex_rate_limits",
              },
            ],
          });
        }
        return upstream({
          plan_type: "pro",
          rate_limit: {
            secondary_window: {
              used_percent: usedPercent,
              reset_at: resetAt,
              limit_window_seconds: 604800,
            },
          },
        });
      }),
    );
    const sources = Layer.effect(UsageLimitSources.UsageLimitSources, UsageLimitSources.make).pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(HttpClient.HttpClient, hub),
          Layer.mock(BackgroundPolicy.BackgroundPolicy)({
            shouldRunScopeWork: () => Effect.succeed(false),
            snapshot: Effect.succeed({ hostPower: { suspended: false, stale: false } } as never),
          }),
          Layer.succeed(SecretResolver.SecretResolver, {
            label: (provider) => Effect.succeed(provider),
            read: (references) => Effect.succeed(references.map(() => undefined)),
            invalidate: () => Effect.void,
          }),
          NodeCrypto.layer,
        ),
      ),
    );
    const layer = AutoResetCredits.layer.pipe(
      Layer.provideMerge(ResetCredits.layer),
      Layer.provideMerge(sources),
      Layer.provideMerge(
        Layer.mergeAll(
          Scheduler.layer,
          ServerConfig.layerTest(process.cwd(), stateDir),
          ServerSettings.layerTest({
            autoUseResetCredits: true,
            usageLimitSources: {
              [hubId]: {
                kind: "cliproxy",
                url: "http://hub.test:8317",
                managementKey: "management-secret",
                enabled: true,
              },
            },
          }),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed([]),
            setAutoResetRecords: (records) => Queue.offer(shown, records).pipe(Effect.asVoid),
          }),
          Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({}),
        ),
      ),
      Layer.provide(NodeServices.layer),
    );
    yield* Effect.gen(function* () {
      yield* TestClock.adjust("5 seconds");
      assert.equal(yield* Queue.take(consumed), "credit-1");
      assert.deepEqual(yield* Queue.take(shown), []);
      const [record] = yield* Queue.take(shown);
      assert.include(record, { email: "me@example.com", workspaceId: "ws-1" });
      const hubs = yield* UsageLimitSources.UsageLimitSources;
      const notices = yield* hubs.current;
      assert.deepEqual(notices[0]?.accounts[0]?.usageLimits.autoResetCredit, { at: record!.at });
      assert.equal(notices[0]?.accounts[0]?.usageLimits.windows[0]?.usedPercent, 0);
      yield* TestClock.adjust("20 minutes");
      assert.equal(yield* Queue.size(consumed), 0);
    }).pipe(Effect.provide(layer), Effect.scoped);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);
