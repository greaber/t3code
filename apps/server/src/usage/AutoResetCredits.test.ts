import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  UsageLimitSourceId,
  type ProviderConsumeResetCreditOutcome,
  type ServerProviderResetCredits,
  type ServerProviderUsageWindow,
  type UsageLimitSourceAccount,
  type UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AutoResetCredits from "./AutoResetCredits.ts";
import { planHubReset } from "./AutoResetCredits.ts";
import * as UsageLimitSources from "./UsageLimitSources.ts";

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const nowMs = Date.parse("2026-12-17T12:00:00.000Z");
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const hubId = UsageLimitSourceId.make("hub");
const weekOne = nowMs + 3 * DAY_MS;

const account = (
  usedPercent: number,
  checkedAtMs = nowMs,
  options: {
    readonly resetsAtMs?: number | null;
    readonly credits?: ServerProviderResetCredits;
    readonly workspaceId?: string;
  } = {},
): UsageLimitSourceAccount => {
  const resetsAtMs = options.resetsAtMs === undefined ? weekOne : options.resetsAtMs;
  const window: ServerProviderUsageWindow = {
    id: "secondary",
    kind: "weekly",
    label: "Weekly",
    usedPercent,
    ...(resetsAtMs === null ? {} : { resetsAt: iso(resetsAtMs) }),
  };
  return {
    id: "codex.json",
    driver: ProviderDriverKind.make("codex"),
    email: "me@example.com",
    ...(options.workspaceId ? { workspaceId: options.workspaceId } : {}),
    usageLimits: {
      checkedAt: iso(checkedAtMs),
      windows: [window],
      resetCredits: options.credits ?? { availableCount: 2, nextCreditId: "credit-1" },
    },
  };
};

type Intent = Parameters<typeof planHubReset>[2][number];
const intent = (overrides: Partial<Intent>): Intent => ({
  sourceId: hubId,
  accountId: "codex.json",
  windowId: "secondary",
  generation: weekOne,
  creditId: "credit-1",
  state: "spent",
  stage: "near",
  at: iso(nowMs),
  ...overrides,
});
const plan = (target: UsageLimitSourceAccount, intents: ReadonlyArray<Intent> = [], at = nowMs) =>
  planHubReset(hubId, target, intents, at);

describe("planHubReset", () => {
  it.each([
    [96.9, weekOne, "wait"],
    [97, weekOne, "redeem"],
    [100, weekOne, "redeem"],
    // A window this close to its own reset refills for free.
    [100, nowMs + 12 * HOUR_MS, "wait"],
    [100, nowMs + 12 * HOUR_MS + 1, "redeem"],
    // An unknown reset time never qualifies.
    [100, null, "wait"],
  ] as const)("%s%% used, resetting at %s -> %s", (usedPercent, resetsAtMs, expected) => {
    assert.equal(plan(account(usedPercent, nowMs, { resetsAtMs })).kind, expected);
  });

  it("needs a named, unexpired credit and a reading under 15 minutes old", () => {
    for (const credits of [
      { availableCount: 0, nextCreditId: "credit-1" },
      { availableCount: 2 },
      { availableCount: 1, nextCreditId: "credit-1", nextExpiresAt: iso(nowMs) },
    ]) {
      assert.equal(plan(account(100, nowMs, { credits })).kind, "wait");
    }
    assert.equal(plan(account(100, nowMs - 15 * MINUTE_MS - 1)).kind, "reread");
  });

  it("spends once per window generation, even when its reset time jitters", () => {
    const spent = [intent({ at: iso(nowMs - HOUR_MS) })];
    const jittered = { resetsAtMs: weekOne + 412 };
    // Still spent after its credit: said once, never spent again.
    assert.deepEqual(plan(account(100, nowMs, jittered), spent), {
      kind: "stillLimited",
      windowId: "secondary",
    });
    assert.equal(
      plan(account(100, nowMs, jittered), [{ ...spent[0]!, stillLimited: true }]).kind,
      "wait",
    );
    // A Codex reset starts a new window, which can be spent on again.
    assert.equal(
      plan(account(99, nowMs, { resetsAtMs: nowMs + 7 * DAY_MS }), spent).kind,
      "redeem",
    );
  });

  it("retries a refusal only at the limit or with another credit", () => {
    const refused = [intent({ state: "refused" })];
    assert.equal(plan(account(99), refused).kind, "wait");
    assert.equal(plan(account(100), refused).kind, "redeem");
    const other = { credits: { availableCount: 1, nextCreditId: "credit-2" } };
    assert.equal(plan(account(99, nowMs, other), refused).kind, "redeem");
  });

  it("settles a pending credit from a later reading, re-sending it only while it is still listed", () => {
    const pending = [intent({ state: "pending", at: iso(nowMs - MINUTE_MS) })];
    assert.equal(plan(account(100, nowMs - 2 * MINUTE_MS), pending).kind, "reread");
    assert.equal(plan(account(3), pending).kind, "settle");
    assert.equal(
      plan(account(100, nowMs, { resetsAtMs: nowMs + 7 * DAY_MS }), pending).kind,
      "settle",
    );
    assert.deepEqual(plan(account(100), pending), {
      kind: "redeem",
      creditId: "credit-1",
      resend: true,
      windows: pending,
    });
    // Never a different credit for the generation it asked about.
    const other = { credits: { availableCount: 1, nextCreditId: "credit-2" } };
    assert.equal(plan(account(100, nowMs, other), pending).kind, "wait");
  });
});

const makeWorld = Effect.fn("test.makeWorld")(function* (stateDir: string) {
  const accountRef = yield* Ref.make(account(99));
  const changes = yield* Queue.unbounded<void>();
  const armedRef = yield* Ref.make(false);
  const settingsChanges = yield* Queue.unbounded<void>();
  const spends = yield* Queue.unbounded<readonly [string, number]>();
  const notices = yield* Queue.unbounded<UsageLimitSources.AutoResetNotices>();
  const outcomeRef = yield* Ref.make<ProviderConsumeResetCreditOutcome | "crash">("reset");
  let lastNotices = "";
  const publish = (next: UsageLimitSourceAccount) =>
    Ref.set(accountRef, next).pipe(Effect.andThen(Queue.offer(changes, undefined)));
  const snapshot = Effect.map(
    Ref.get(accountRef),
    (current): ReadonlyArray<UsageLimitSourceSnapshot> => [
      { id: hubId, kind: "cliproxy", label: "Hub", checkedAt: iso(nowMs), accounts: [current] },
    ],
  );
  const services = Layer.mergeAll(
    Scheduler.layer,
    ServerConfig.layerTest(process.cwd(), stateDir),
    Layer.mock(ServerSettings.ServerSettingsService)({
      getSettings: Ref.get(armedRef).pipe(
        Effect.map((autoUseResetCredits) => ({ autoUseResetCredits }) as never),
      ),
      streamChanges: Stream.fromQueue(settingsChanges).pipe(Stream.as({} as never)),
    }),
    // Like the hub: the guard's final check, then the credit, then its answer.
    Layer.mock(UsageLimitSources.UsageLimitSources)({
      current: snapshot,
      streamChanges: Stream.fromQueue(changes).pipe(Stream.as([])),
      refreshCodexHubs: Effect.void,
      // Like the hub's overlay, only a change reaches clients.
      setAutoResetNotices: (next) =>
        Effect.suspend(() => {
          if (JSON.stringify(next) === lastNotices) return Effect.void;
          lastNotices = JSON.stringify(next);
          return Queue.offer(notices, next).pipe(Effect.asVoid);
        }),
      consumeResetCredit: (input, guard) =>
        Effect.gen(function* () {
          if (guard && !(yield* guard.stillWanted)) return undefined;
          yield* Queue.offer(spends, [input.creditId, (yield* Clock.currentTimeMillis) - nowMs]);
          const outcome = yield* Ref.get(outcomeRef);
          if (outcome === "crash") return yield* Effect.die("server stopped");
          const result = { outcome };
          if (guard) yield* guard.settled(result);
          return result;
        }),
    }),
  );
  const layer = AutoResetCredits.layer.pipe(
    Layer.provideMerge(services),
    Layer.provide(NodeServices.layer),
  );
  const arm = Ref.set(armedRef, true).pipe(Effect.andThen(Queue.offer(settingsChanges, undefined)));
  return { layer, publish, arm, spends, notices, outcomeRef };
});

const tempDir = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.makeTempDirectoryScoped({ prefix: "t3-auto-reset-" });
});
const recordPath = Effect.fn("test.recordPath")(function* (stateDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig.pipe(
    Effect.provide(ServerConfig.layerTest(process.cwd(), stateDir)),
  );
  yield* fs.makeDirectory(config.stateDir, { recursive: true });
  return path.join(config.stateDir, "auto-reset-credits.json");
});
// Notices are shown after each save, so taking one waits out the disk.
const takeNotice = (world: { readonly notices: Queue.Queue<UsageLimitSources.AutoResetNotices> }) =>
  Queue.take(world.notices);

it.effect("spends once per window generation, only while armed, and a restart keeps that", () =>
  Effect.gen(function* () {
    const stateDir = yield* tempDir;
    yield* TestClock.setTime(nowMs);
    const world = yield* makeWorld(stateDir);
    yield* Effect.gen(function* () {
      yield* takeNotice(world);
      yield* TestClock.adjust("10 seconds");
      yield* world.arm;
      yield* TestClock.adjust("5 seconds");
      assert.deepEqual(yield* Queue.take(world.spends), ["credit-1", 15_000]);
      assert.deepEqual(
        (yield* takeNotice(world)).resets.map((notice) => notice.at),
        [iso(nowMs + 15_000)],
      );
    }).pipe(Effect.provide(world.layer), Effect.scoped);

    // After a restart the same window, now also naming its workspace, is still spent.
    const restarted = yield* makeWorld(stateDir);
    yield* restarted.publish(
      account(100, nowMs + 20_000, { resetsAtMs: weekOne + 412, workspaceId: "ws-1" }),
    );
    yield* restarted.arm;
    yield* Effect.gen(function* () {
      assert.equal((yield* takeNotice(restarted)).resets.length, 1);
      yield* TestClock.adjust("5 seconds");
      const flagged = yield* takeNotice(restarted);
      assert.match(flagged.resets[0]?.warning ?? "", /no second credit/);
      yield* TestClock.adjust("1 minute");
      // The restarted window filling up again qualifies.
      yield* restarted.publish(account(99, nowMs + 85_000, { resetsAtMs: nowMs + 8 * DAY_MS }));
      yield* TestClock.adjust("5 seconds");
      assert.deepEqual(yield* Queue.take(restarted.spends), ["credit-1", 85_000]);
    }).pipe(Effect.provide(restarted.layer), Effect.scoped);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a crash after the hub was asked never spends a second credit", () =>
  Effect.gen(function* () {
    const stateDir = yield* tempDir;
    const statePath = yield* recordPath(stateDir);
    yield* TestClock.setTime(nowMs);
    const world = yield* makeWorld(stateDir);
    yield* Ref.set(world.outcomeRef, "crash");
    yield* Effect.gen(function* () {
      yield* takeNotice(world);
      yield* world.arm;
      yield* TestClock.adjust("5 seconds");
      assert.deepEqual(yield* Queue.take(world.spends), ["credit-1", 5_000]);
    }).pipe(Effect.provide(world.layer), Effect.scoped);
    // Written before the hub was asked.
    const fs = yield* FileSystem.FileSystem;
    assert.include(yield* fs.readFileString(statePath), '"state":"pending"');

    // The hub spent credit-1 and now offers credit-2, but its reading still lags.
    const restarted = yield* makeWorld(stateDir);
    yield* restarted.publish(
      account(100, nowMs + 5_000, { credits: { availableCount: 1, nextCreditId: "credit-2" } }),
    );
    yield* restarted.arm;
    yield* Effect.gen(function* () {
      yield* takeNotice(restarted);
      yield* TestClock.adjust("1 minute");
      // The window resetting settles the pending credit as spent; the new window may spend again.
      yield* restarted.publish(account(2, nowMs + 65_000, { resetsAtMs: nowMs + 7 * DAY_MS }));
      yield* TestClock.adjust("5 seconds");
      yield* takeNotice(restarted);
      yield* restarted.publish(
        account(99, nowMs + 70_000, {
          resetsAtMs: nowMs + 7 * DAY_MS,
          credits: { availableCount: 1, nextCreditId: "credit-2" },
        }),
      );
      yield* TestClock.adjust("5 seconds");
      assert.deepEqual(yield* Queue.take(restarted.spends), ["credit-2", 75_000]);
    }).pipe(Effect.provide(restarted.layer), Effect.scoped);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a Use reset by hand settles the window generation for auto-use", () =>
  Effect.gen(function* () {
    const stateDir = yield* tempDir;
    yield* TestClock.setTime(nowMs);
    const world = yield* makeWorld(stateDir);
    yield* Effect.gen(function* () {
      yield* takeNotice(world);
      const autoReset = yield* AutoResetCredits.AutoResetCredits;
      yield* autoReset.redeemByHand({
        sourceId: hubId,
        accountId: "codex.json",
        creditId: "credit-1",
      });
      assert.deepEqual(yield* Queue.take(world.spends), ["credit-1", 0]);
      // The hub still reads the window spent; auto-use leaves it alone.
      yield* world.publish(account(99, nowMs + 5_000));
      yield* world.arm;
      yield* TestClock.adjust("1 minute");
      yield* world.publish(account(99, nowMs + 65_000, { resetsAtMs: nowMs + 7 * DAY_MS }));
      yield* TestClock.adjust("5 seconds");
      assert.deepEqual(yield* Queue.take(world.spends), ["credit-1", 65_000]);
    }).pipe(Effect.provide(world.layer), Effect.scoped);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("pauses auto-use when its record cannot be read, and never overwrites it", () =>
  Effect.gen(function* () {
    const stateDir = yield* tempDir;
    const fs = yield* FileSystem.FileSystem;
    const file = yield* recordPath(stateDir);
    yield* fs.writeFileString(file, "{not json");
    yield* TestClock.setTime(nowMs);
    const world = yield* makeWorld(stateDir);
    yield* world.arm;
    yield* Effect.gen(function* () {
      assert.isDefined((yield* takeNotice(world)).paused);
      yield* TestClock.adjust("1 minute");
      assert.equal(yield* Queue.size(world.spends), 0);
    }).pipe(Effect.provide(world.layer), Effect.scoped);
    assert.equal(yield* fs.readFileString(file), "{not json");
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("an alreadyRedeemed answer counts as spent and does not loop", () =>
  Effect.gen(function* () {
    const stateDir = yield* tempDir;
    yield* TestClock.setTime(nowMs);
    const world = yield* makeWorld(stateDir);
    yield* Ref.set(world.outcomeRef, "alreadyRedeemed");
    yield* Effect.gen(function* () {
      yield* takeNotice(world);
      yield* world.arm;
      yield* TestClock.adjust("5 seconds");
      yield* Queue.take(world.spends);
      yield* takeNotice(world);
      for (const at of [10_000, 20_000, 30_000]) {
        yield* world.publish(
          account(100, nowMs + at, { credits: { availableCount: 1, nextCreditId: "credit-2" } }),
        );
        yield* TestClock.adjust("10 seconds");
      }
      assert.equal(yield* Queue.size(world.spends), 0);
    }).pipe(Effect.provide(world.layer), Effect.scoped);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);
