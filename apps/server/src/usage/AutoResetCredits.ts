/**
 * With `autoUseResetCredits` on, redeems a banked reset credit for a login whose long window is
 * nearly spent, through `ResetCredits` like the Use reset button.
 */
import {
  IsoDateTime,
  ProviderDriverKind,
  TrimmedNonEmptyString,
  type ProviderConsumeResetCreditInput,
  type ProviderConsumeResetCreditOutcome,
  type ServerProviderResetCredits,
  type ServerProviderUsageWindow,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { routineSpan } from "@t3tools/shared/observability";
import { AUTO_RESET_NOTICE_MS, type AutoResetRecord } from "@t3tools/shared/usageLimits";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import { claudeResetCreditRefilling } from "../provider/claudeResetCredits.ts";
import { codexResetCreditRefills } from "../provider/codexUsageLimits.ts";
import { ClaudeDriver } from "../provider/Drivers/ClaudeDriver.ts";
import { CodexDriver } from "../provider/Drivers/CodexDriver.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ResetCredits from "./ResetCredits.ts";
import * as UsageLimitSources from "./UsageLimitSources.ts";

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
/** Readings lag a running agent, so a window this full is treated as spent. */
const AUTO_RESET_USED_PERCENT = 97;
/** A window this close to its own reset refills soon enough without spending a credit. */
const AUTO_RESET_MIN_RESET_LEAD_MS = 12 * HOUR_MS;
const MAX_READING_AGE_MS = 15 * MINUTE_MS;
const COOLDOWN_MS = 15 * MINUTE_MS;
const REFRESH_EVERY_MS = 5 * MINUTE_MS;
const FIRST_RETRY_MS = 15 * MINUTE_MS;
const MAX_RETRY_MS = 6 * HOUR_MS;
const MAX_RECORDS = 50;

type Reading = ResetCredits.ResetCreditReading;
/** `limit` is a window at 100%; providers may refuse a reset until then. */
type Stage = "near" | "limit";
const stageOf = (usedPercent: number): Stage => (usedPercent >= 100 ? "limit" : "near");
const resetMsOf = (window: ServerProviderUsageWindow) =>
  window.resetsAt === undefined ? Number.NaN : Date.parse(window.resetsAt);
const checkedMsOf = (reading: Reading) => Date.parse(reading.limits.checkedAt);

interface WindowMemo {
  /** No reading of a window generation (its reset time) at or before this spends again. */
  readonly spentThrough: number;
  readonly spentAtMs: number;
  /** A refusal of one generation, settled until the window recovers or is replaced. */
  readonly answer?: {
    readonly outcome: "nothingToReset" | "noCredit";
    readonly generation: number;
    readonly stage: Stage;
    readonly credits: string;
    readonly atMs: number;
  };
}

export interface AutoResetAccountMemo {
  readonly windows: ReadonlyMap<string, WindowMemo>;
  /** When the last attempt finished; only readings taken after it count. */
  readonly lastAttemptAtMs: number;
  readonly failures: number;
  readonly retryAtMs: number;
  readonly refreshAtMs: number;
}

const emptyMemo: AutoResetAccountMemo = {
  windows: new Map(),
  lastAttemptAtMs: Number.NEGATIVE_INFINITY,
  failures: 0,
  retryAtMs: 0,
  refreshAtMs: 0,
};

export interface AutoResetPlan {
  readonly reading: Reading;
  readonly windowId: string;
  readonly creditId: string | undefined;
  readonly credits: string;
  readonly settles: ReadonlyArray<{
    readonly windowId: string;
    readonly generation: number;
    readonly stage: Stage;
  }>;
}

export interface AutoResetDecision {
  readonly memo: AutoResetAccountMemo;
  readonly plan: AutoResetPlan | null;
  /** Readings to take again before spending, because the freshest one is too old. */
  readonly refresh: ReadonlyArray<Reading>;
  readonly wakeAtMs: number;
}

const creditsSignature = (credits: ServerProviderResetCredits) =>
  [
    credits.availableCount,
    credits.nextCreditId ?? "",
    ...(credits.options ?? []).map((option) => `${option.creditId}:${option.availableCount}`),
  ].join("|");

function creditFor(reading: Reading, windowId: string) {
  const credits = reading.limits.resetCredits;
  if (!reading.canRedeem || !credits || credits.availableCount <= 0) return null;
  const signature = creditsSignature(credits);
  if (reading.driver === CodexDriver.driverKind) {
    if (!codexResetCreditRefills(windowId)) return null;
    // A hub redeems the credit it lists; Codex picks its own when it names none.
    if ("sourceId" in reading.target && !credits.nextCreditId) return null;
    const expiresAtMs = credits.nextExpiresAt ? Date.parse(credits.nextExpiresAt) : Infinity;
    return { creditId: credits.nextCreditId, expiresAtMs, signature };
  }
  if (reading.driver === ClaudeDriver.driverKind) {
    const option = claudeResetCreditRefilling(credits, windowId);
    if (!option) return null;
    const expiresAtMs = option.expiresAt ? Date.parse(option.expiresAt) : Infinity;
    return { creditId: option.creditId, expiresAtMs, signature };
  }
  return null;
}

function pruneWindows(
  memo: AutoResetAccountMemo,
  usable: ReadonlyArray<Reading>,
  nowMs: number,
): ReadonlyMap<string, WindowMemo> {
  const windows = new Map<string, WindowMemo>();
  for (const [windowId, entry] of memo.windows) {
    const shown = (readings: ReadonlyArray<Reading>) =>
      readings.flatMap((reading) => reading.limits.windows.filter(({ id }) => id === windowId));
    let answer = entry.answer;
    if (answer) {
      const settledAt = answer.atMs;
      const later = shown(usable.filter((reading) => checkedMsOf(reading) > settledAt));
      const replaced = later.some((window) => resetMsOf(window) > answer!.generation);
      // Cleared only when no current reading still shows the window spent.
      const recovered =
        later.length > 0 &&
        shown(usable).every((window) => window.usedPercent < AUTO_RESET_USED_PERCENT);
      if (answer.generation <= nowMs || replaced || recovered) answer = undefined;
    }
    if (entry.spentThrough > nowMs || answer) {
      windows.set(windowId, {
        spentThrough: entry.spentThrough,
        spentAtMs: entry.spentAtMs,
        ...(answer ? { answer } : {}),
      });
    }
  }
  return windows;
}

/**
 * At most one redemption per login and sweep. Only the login's freshest reading decides: a window
 * qualifies once it is spent and its own reset is more than 12 hours away (an unknown reset never
 * qualifies), and no earlier answer settles that generation of the window. Spending also needs
 * that reading to be under 15 minutes old and newer than the last attempt; otherwise it is re-read.
 */
export function planAutoReset(
  readings: ReadonlyArray<Reading>,
  previous: AutoResetAccountMemo | undefined,
  nowMs: number,
): AutoResetDecision {
  const memo = previous ?? emptyMemo;
  const usable = readings.filter(
    (reading) => reading.limits.unavailable === undefined && Number.isFinite(checkedMsOf(reading)),
  );
  const windows = pruneWindows(memo, usable, nowMs);
  const cooldowns = [...windows.values()].map((entry) => entry.spentAtMs + COOLDOWN_MS);
  const wakeAtMs = Math.min(...[memo.retryAtMs, ...cooldowns].filter((at) => at > nowMs));
  const none = (refresh: ReadonlyArray<Reading> = [], refreshAtMs = memo.refreshAtMs) => ({
    memo: { ...memo, windows, refreshAtMs },
    plan: null,
    refresh,
    wakeAtMs: Math.min(wakeAtMs, refreshAtMs > nowMs ? refreshAtMs : Infinity),
  });
  if (memo.retryAtMs > nowMs) return none();
  const freshest = usable.reduce<Reading | undefined>(
    (best, reading) =>
      best === undefined || checkedMsOf(reading) > checkedMsOf(best) ? reading : best,
    undefined,
  );
  if (!freshest) return none();

  const spent = freshest.limits.windows.filter(
    (window) => window.usedPercent >= AUTO_RESET_USED_PERCENT,
  );
  const eligible = spent.flatMap((window) => {
    const resetMs = resetMsOf(window);
    if (!Number.isFinite(resetMs) || resetMs - nowMs <= AUTO_RESET_MIN_RESET_LEAD_MS) return [];
    const entry = windows.get(window.id);
    if (entry && (resetMs <= entry.spentThrough || nowMs < entry.spentAtMs + COOLDOWN_MS)) {
      return [];
    }
    const redeemer = readings
      .map((reading) => ({ reading, credit: creditFor(reading, window.id) }))
      .find(({ credit }) => credit !== null);
    if (!redeemer?.credit) return [];
    const answer = entry?.answer;
    if (answer && resetMs <= answer.generation) {
      const atLimit =
        answer.outcome === "nothingToReset" &&
        answer.stage === "near" &&
        stageOf(window.usedPercent) === "limit";
      const newCredit =
        answer.outcome === "noCredit" && redeemer.credit.signature !== answer.credits;
      if (!atLimit && !newCredit) return [];
    }
    return [{ window, reading: redeemer.reading, credit: redeemer.credit }];
  });
  // Across every window that qualifies, the credit that would lapse first.
  const [chosen] = eligible.toSorted(
    (left, right) => left.credit.expiresAtMs - right.credit.expiresAtMs,
  );
  if (!chosen) return none();

  const freshMs = checkedMsOf(freshest);
  if (freshMs <= memo.lastAttemptAtMs || nowMs - freshMs > MAX_READING_AGE_MS) {
    return memo.refreshAtMs > nowMs ? none() : none(readings, nowMs + REFRESH_EVERY_MS);
  }
  const settles = spent.flatMap((window) => {
    const credit = creditFor(chosen.reading, window.id);
    const generation = resetMsOf(window);
    return credit !== null &&
      credit.creditId === chosen.credit.creditId &&
      Number.isFinite(generation)
      ? [{ windowId: window.id, generation, stage: stageOf(window.usedPercent) }]
      : [];
  });
  return {
    memo: { ...memo, windows },
    plan: {
      reading: chosen.reading,
      windowId: chosen.window.id,
      creditId: chosen.credit.creditId,
      credits: chosen.credit.signature,
      settles,
    },
    refresh: [],
    wakeAtMs,
  };
}

/**
 * `outcome` is null when the attempt failed, which backs off. A spent credit (`reset` or
 * `alreadyRedeemed`) settles every window it refills through that generation. A refusal settles
 * the generation until it recovers, reaches 100% after "nothing to reset", or a new credit appears.
 */
export function afterAutoReset(
  previous: AutoResetAccountMemo | undefined,
  plan: AutoResetPlan,
  outcome: ProviderConsumeResetCreditOutcome | null,
  finishedAtMs: number,
): AutoResetAccountMemo {
  const memo = previous ?? emptyMemo;
  if (outcome === null) {
    const failures = memo.failures + 1;
    return {
      ...memo,
      lastAttemptAtMs: finishedAtMs,
      failures,
      retryAtMs: finishedAtMs + Math.min(FIRST_RETRY_MS * 2 ** (failures - 1), MAX_RETRY_MS),
    };
  }
  const windows = new Map(memo.windows);
  for (const settled of plan.settles) {
    const entry = windows.get(settled.windowId);
    const spentThrough = entry?.spentThrough ?? Number.NEGATIVE_INFINITY;
    const spentAtMs = entry?.spentAtMs ?? Number.NEGATIVE_INFINITY;
    windows.set(
      settled.windowId,
      outcome === "reset" || outcome === "alreadyRedeemed"
        ? { spentThrough: Math.max(spentThrough, settled.generation), spentAtMs: finishedAtMs }
        : {
            spentThrough,
            spentAtMs,
            answer: {
              outcome,
              generation: settled.generation,
              stage: settled.stage,
              credits: plan.credits,
              atMs: finishedAtMs,
            },
          },
    );
  }
  return { ...memo, windows, lastAttemptAtMs: finishedAtMs, failures: 0, retryAtMs: 0 };
}

const RecordsJson = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(1),
    resets: Schema.Array(
      Schema.Struct({
        driver: ProviderDriverKind,
        email: TrimmedNonEmptyString,
        workspaceId: Schema.optional(TrimmedNonEmptyString),
        at: IsoDateTime,
        warning: Schema.optional(TrimmedNonEmptyString),
      }),
    ),
  }),
);

const decodeRecords = Schema.decodeEffect(RecordsJson);
const encodeRecords = Schema.encodeEffect(RecordsJson);

const recentRecords = (records: ReadonlyArray<AutoResetRecord>, nowMs: number) =>
  records
    .filter((record) => nowMs - Date.parse(record.at) < AUTO_RESET_NOTICE_MS)
    .slice(-MAX_RECORDS);

const makeSweep = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const sources = yield* UsageLimitSources.UsageLimitSources;
  const resetCredits = yield* ResetCredits.ResetCredits;
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const recordsPath = path.join(config.stateDir, "auto-reset-credits.json");
  const due = DueHint.make();
  const memos = new Map<string, AutoResetAccountMemo>();

  const unreadable = (cause: unknown) =>
    Effect.logWarning("usage.auto-reset-credit.records-unreadable", { cause }).pipe(Effect.as([]));
  let records = recentRecords(
    yield* fileSystem.readFileString(recordsPath).pipe(
      Effect.flatMap(decodeRecords),
      Effect.map((file): ReadonlyArray<AutoResetRecord> => file.resets),
      Effect.catchTags({
        PlatformError: (error) =>
          error.reason._tag === "NotFound" ? Effect.succeed([]) : unreadable(error),
        SchemaError: unreadable,
      }),
    ),
    DateTime.toEpochMillis(yield* DateTime.now),
  );
  const showRecords = Effect.all(
    [providers.setAutoResetRecords(records), sources.setAutoResetRecords(records)],
    { discard: true },
  );
  yield* showRecords;

  yield* forkParked(Stream.runForEach(settings.streamChanges, () => due.invalidate));
  yield* forkParked(Stream.runForEach(providers.streamChanges, () => due.invalidate));
  yield* forkParked(Stream.runForEach(sources.streamChanges, () => due.invalidate));

  const keep = Effect.fn("AutoResetCredits.keep")(function* (record: AutoResetRecord) {
    records = recentRecords([...records, record], DateTime.toEpochMillis(yield* DateTime.now));
    const contents = yield* encodeRecords({ version: 1, resets: records });
    yield* writeFileStringAtomically({ filePath: recordsPath, contents }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.ensuring(
        Effect.all([providers.setAutoResetRecords(records), sources.setAutoResetRecords(records)], {
          discard: true,
        }),
      ),
    );
  });

  // Asked under the login's redemption lock, right before spending.
  const stillWanted = Effect.fn("AutoResetCredits.stillWanted")(
    function* (account: string, plan: AutoResetPlan) {
      if (!(yield* settings.getSettings).autoUseResetCredits) return false;
      const readings = (yield* resetCredits.readings).filter(
        (reading) => reading.account === account,
      );
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      const current = planAutoReset(readings, memos.get(account), nowMs).plan;
      return (
        current !== null &&
        current.windowId === plan.windowId &&
        current.creditId === plan.creditId &&
        ResetCredits.sameTarget(current.reading.target, plan.reading.target)
      );
    },
    Effect.orElseSucceed(() => false),
  );

  const redeem = Effect.fn("AutoResetCredits.redeem")(function* (
    account: string,
    plan: AutoResetPlan,
  ) {
    const { reading } = plan;
    yield* Effect.annotateCurrentSpan({ driver: reading.driver, windowId: plan.windowId });
    const input: ProviderConsumeResetCreditInput =
      "sourceId" in reading.target
        ? { ...reading.target, creditId: plan.creditId ?? "" }
        : {
            ...reading.target,
            ...(plan.creditId === undefined ? {} : { creditId: plan.creditId }),
          };
    const details = { account: reading.label, driver: reading.driver, windowId: plan.windowId };
    const result = yield* resetCredits.consumeIf(input, stillWanted(account, plan)).pipe(
      Effect.map((answer) => answer ?? ("skipped" as const)),
      // A failure is retried with backoff, never on the next tick.
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        (cause) =>
          Effect.logWarning("usage.auto-reset-credit.failed", { ...details, cause }).pipe(
            Effect.as(null),
          ),
      ),
    );
    if (result === "skipped") return;
    const finishedAt = yield* DateTime.now;
    memos.set(
      account,
      afterAutoReset(
        memos.get(account),
        plan,
        result?.outcome ?? null,
        DateTime.toEpochMillis(finishedAt),
      ),
    );
    if (result === null) return;
    const answered = { ...details, ...(result.warning ? { warning: result.warning } : {}) };
    if (result.outcome !== "reset") {
      return yield* Effect.logInfo("usage.auto-reset-credit.not-redeemed", {
        ...answered,
        outcome: result.outcome,
      });
    }
    yield* Effect.logInfo("usage.auto-reset-credit.redeemed", answered);
    // Only a verified login can carry the notice; an unnamed one could land on another account.
    if (reading.email === undefined) return;
    yield* keep({
      driver: reading.driver,
      email: reading.email,
      ...(reading.workspaceId ? { workspaceId: reading.workspaceId } : {}),
      at: DateTime.formatIso(finishedAt),
      ...(result.warning ? { warning: result.warning } : {}),
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("usage.auto-reset-credit.record-failed", { cause }),
      ),
    );
  });

  const reread = Effect.fn("AutoResetCredits.reread")(function* (stale: ReadonlyArray<Reading>) {
    const instanceIds = new Set(
      stale.flatMap((reading) =>
        "instanceId" in reading.target ? [reading.target.instanceId] : [],
      ),
    );
    yield* Effect.all(
      [
        ...[...instanceIds].map((instanceId) => providers.refreshUsageLimits(instanceId)),
        ...(stale.some((reading) => "sourceId" in reading.target) ? [sources.refresh] : []),
      ],
      { concurrency: "unbounded", discard: true },
    ).pipe(Effect.timeout("30 seconds"), Effect.ignore);
  });

  return Effect.fn("AutoResetCredits.sweep", { attributes: routineSpan })(function* () {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    if (yield* due.isIdle(nowMs)) return;
    const readVersion = yield* due.version;
    if (!(yield* settings.getSettings).autoUseResetCredits) {
      return yield* due.record(readVersion, Infinity, nowMs);
    }
    const byAccount = new Map<string, Array<Reading>>();
    for (const reading of yield* resetCredits.readings) {
      byAccount.set(reading.account, [...(byAccount.get(reading.account) ?? []), reading]);
    }
    let acted = false;
    let wakeAtMs = Infinity;
    for (const [account, readings] of byAccount) {
      const decision = planAutoReset(readings, memos.get(account), nowMs);
      memos.set(account, decision.memo);
      wakeAtMs = Math.min(wakeAtMs, decision.wakeAtMs);
      if (decision.refresh.length > 0) {
        acted = true;
        yield* reread(decision.refresh);
      }
      if (decision.plan === null) continue;
      acted = true;
      yield* redeem(account, decision.plan);
    }
    // A sweep that redeemed or re-read checks again on the next tick, against the readings after it.
    if (acted) return;
    yield* due.record(readVersion, wakeAtMs, nowMs);
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("auto-reset-credits", sweep());
  }),
);
