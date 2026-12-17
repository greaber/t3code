/**
 * With `autoUseResetCredits` on, redeems a banked Codex reset credit through a CLIProxyAPI hub
 * for a login whose long window is nearly spent. Direct sign-ins stay on the Use reset button:
 * their token ticks restamp a reading without refreshing every window.
 */
import {
  IsoDateTime,
  ProviderDriverKind,
  TrimmedNonEmptyString,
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
import { codexResetCreditRefills } from "../provider/codexUsageLimits.ts";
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
/** Reset times this close name one window: providers recompute them on every read. */
const GENERATION_TOLERANCE_MS = 5 * MINUTE_MS;
const MAX_READING_AGE_MS = 15 * MINUTE_MS;
const COOLDOWN_MS = 15 * MINUTE_MS;
const REREAD_EVERY_MS = 5 * MINUTE_MS;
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
const sameOrOlder = (resetMs: number, generation: number) =>
  resetMs <= generation + GENERATION_TOLERANCE_MS;

const WindowGuard = Schema.Struct({
  /** No reading of a window generation (its reset time) at or before this spends again. */
  spentThrough: Schema.optional(Schema.Number),
  spentAtMs: Schema.optional(Schema.Number),
  /** A refusal of one generation, settled until the window recovers or is replaced. */
  answer: Schema.optional(
    Schema.Struct({
      outcome: Schema.Literals(["nothingToReset", "noCredit"]),
      generation: Schema.Number,
      stage: Schema.Literals(["near", "limit"]),
      credits: Schema.String,
      atMs: Schema.Number,
    }),
  ),
});
type WindowGuard = typeof WindowGuard.Type;

export interface AutoResetGuard {
  readonly windows: ReadonlyMap<string, WindowGuard>;
  /** When the last attempt finished; only readings taken after it count. */
  readonly lastAttemptAtMs?: number | undefined;
  readonly failures: number;
  readonly retryAtMs: number;
  readonly rereadAtMs: number;
}

const emptyGuard: AutoResetGuard = { windows: new Map(), failures: 0, retryAtMs: 0, rereadAtMs: 0 };

export interface AutoResetPlan {
  readonly reading: Reading;
  readonly windowId: string;
  readonly creditId: string;
  readonly credits: string;
  /** When the reading that qualified the window was taken. */
  readonly readAtMs: number;
  readonly settles: ReadonlyArray<{
    readonly windowId: string;
    readonly generation: number;
    readonly stage: Stage;
  }>;
}

export interface AutoResetDecision {
  readonly guard: AutoResetGuard;
  readonly plan: AutoResetPlan | null;
  /** The freshest hub reading is too old to spend on, so the hubs should be read again. */
  readonly reread: boolean;
  readonly wakeAtMs: number;
}

const creditsSignature = (credits: ServerProviderResetCredits) =>
  `${credits.availableCount}|${credits.nextCreditId ?? ""}`;

function creditFor(reading: Reading, windowId: string, nowMs: number) {
  const credits = reading.limits.resetCredits;
  if (!credits?.nextCreditId || credits.availableCount <= 0) return null;
  if (!codexResetCreditRefills(windowId)) return null;
  const expiresAtMs = credits.nextExpiresAt ? Date.parse(credits.nextExpiresAt) : Infinity;
  if (expiresAtMs <= nowMs) return null;
  return { creditId: credits.nextCreditId, expiresAtMs, signature: creditsSignature(credits) };
}

function pruneWindows(guard: AutoResetGuard, usable: ReadonlyArray<Reading>, nowMs: number) {
  const windows = new Map<string, WindowGuard>();
  for (const [windowId, entry] of guard.windows) {
    const shown = (readings: ReadonlyArray<Reading>) =>
      readings.flatMap((reading) => reading.limits.windows.filter(({ id }) => id === windowId));
    let answer = entry.answer;
    if (answer) {
      const { atMs, generation } = answer;
      const later = shown(usable.filter((reading) => checkedMsOf(reading) > atMs));
      const replaced = later.some((window) => !sameOrOlder(resetMsOf(window), generation));
      // Cleared only when no current reading still shows the window spent.
      const recovered =
        later.length > 0 &&
        shown(usable).every((window) => window.usedPercent < AUTO_RESET_USED_PERCENT);
      if (generation + GENERATION_TOLERANCE_MS <= nowMs || replaced || recovered) {
        answer = undefined;
      }
    }
    const spent =
      entry.spentThrough !== undefined && entry.spentThrough + GENERATION_TOLERANCE_MS > nowMs;
    if (spent || answer) {
      windows.set(windowId, {
        ...(spent ? { spentThrough: entry.spentThrough, spentAtMs: entry.spentAtMs } : {}),
        ...(answer ? { answer } : {}),
      });
    }
  }
  return windows;
}

/**
 * At most one redemption per login and sweep, through a hub. The login's freshest hub reading
 * decides: a window qualifies once it is spent and its own reset is more than 12 hours away (an
 * unknown reset never qualifies), and no earlier answer settles that generation of the window.
 * Spending also needs that reading under 15 minutes old and newer than the last attempt.
 */
export function planAutoReset(
  readings: ReadonlyArray<Reading>,
  previous: AutoResetGuard | undefined,
  nowMs: number,
): AutoResetDecision {
  const guard = previous ?? emptyGuard;
  const usable = readings.filter(
    (reading) =>
      reading.canRedeem &&
      "sourceId" in reading.target &&
      reading.driver === CodexDriver.driverKind &&
      reading.limits.unavailable === undefined &&
      Number.isFinite(checkedMsOf(reading)),
  );
  const windows = pruneWindows(guard, usable, nowMs);
  const cooldowns = [...windows.values()].map((entry) => (entry.spentAtMs ?? 0) + COOLDOWN_MS);
  const wakeAtMs = Math.min(...[guard.retryAtMs, ...cooldowns].filter((at) => at > nowMs));
  const none = (reread = false, rereadAtMs = guard.rereadAtMs): AutoResetDecision => ({
    guard: { ...guard, windows, rereadAtMs },
    plan: null,
    reread,
    wakeAtMs: Math.min(wakeAtMs, rereadAtMs > nowMs ? rereadAtMs : Infinity),
  });
  if (guard.retryAtMs > nowMs) return none();
  const freshest = usable.reduce<Reading | undefined>(
    (best, reading) =>
      best === undefined || checkedMsOf(reading) > checkedMsOf(best) ? reading : best,
    undefined,
  );
  if (!freshest) return none();

  const spent = freshest.limits.windows.filter(
    (window) => window.usedPercent >= AUTO_RESET_USED_PERCENT,
  );
  const qualifying = spent.filter((window) => {
    const resetMs = resetMsOf(window);
    if (!Number.isFinite(resetMs) || resetMs - nowMs <= AUTO_RESET_MIN_RESET_LEAD_MS) return false;
    const entry = windows.get(window.id);
    if (entry?.spentThrough !== undefined && sameOrOlder(resetMs, entry.spentThrough)) return false;
    return entry?.spentAtMs === undefined || nowMs >= entry.spentAtMs + COOLDOWN_MS;
  });
  if (qualifying.length === 0) return none();

  const isFresh = (reading: Reading) =>
    checkedMsOf(reading) > (guard.lastAttemptAtMs ?? Number.NEGATIVE_INFINITY) &&
    nowMs - checkedMsOf(reading) <= MAX_READING_AGE_MS;
  if (!isFresh(freshest)) {
    return guard.rereadAtMs > nowMs ? none() : none(true, nowMs + REREAD_EVERY_MS);
  }
  const eligible = qualifying.flatMap((window) => {
    const resetMs = resetMsOf(window);
    const options = usable
      .filter(isFresh)
      .flatMap((reading) => {
        const credit = creditFor(reading, window.id, nowMs);
        return credit ? [{ reading, credit }] : [];
      })
      .toSorted((left, right) => left.credit.expiresAtMs - right.credit.expiresAtMs);
    const [best] = options;
    if (!best) return [];
    const answer = windows.get(window.id)?.answer;
    if (answer && sameOrOlder(resetMs, answer.generation)) {
      const atLimit =
        answer.outcome === "nothingToReset" &&
        answer.stage === "near" &&
        stageOf(window.usedPercent) === "limit";
      const newCredit = answer.outcome === "noCredit" && best.credit.signature !== answer.credits;
      if (!atLimit && !newCredit) return [];
    }
    return [{ window, ...best }];
  });
  // Across every window that qualifies, the credit that would lapse first.
  const [chosen] = eligible.toSorted(
    (left, right) => left.credit.expiresAtMs - right.credit.expiresAtMs,
  );
  if (!chosen) return none();
  const settles = spent.flatMap((window) => {
    const credit = creditFor(chosen.reading, window.id, nowMs);
    const generation = resetMsOf(window);
    return credit !== null &&
      credit.creditId === chosen.credit.creditId &&
      Number.isFinite(generation)
      ? [{ windowId: window.id, generation, stage: stageOf(window.usedPercent) }]
      : [];
  });
  return {
    guard: { ...guard, windows },
    plan: {
      reading: chosen.reading,
      windowId: chosen.window.id,
      creditId: chosen.credit.creditId,
      credits: chosen.credit.signature,
      readAtMs: checkedMsOf(freshest),
      settles,
    },
    reread: false,
    wakeAtMs,
  };
}

/**
 * `outcome` is null when the attempt failed, which backs off. A reset settles every window its
 * credit refills through that generation. `alreadyRedeemed` means the credit data was stale, so
 * the hub is read again instead. A refusal settles the generation until it recovers, reaches 100%
 * after "nothing to reset", or a new credit appears.
 */
export function afterAutoReset(
  previous: AutoResetGuard | undefined,
  plan: AutoResetPlan,
  outcome: ProviderConsumeResetCreditOutcome | null,
  finishedAtMs: number,
): AutoResetGuard {
  const guard = previous ?? emptyGuard;
  if (outcome === null) {
    const failures = guard.failures + 1;
    return {
      ...guard,
      lastAttemptAtMs: finishedAtMs,
      failures,
      retryAtMs: finishedAtMs + Math.min(FIRST_RETRY_MS * 2 ** (failures - 1), MAX_RETRY_MS),
    };
  }
  const windows = new Map(guard.windows);
  if (outcome !== "alreadyRedeemed") {
    for (const settled of plan.settles) {
      const entry = windows.get(settled.windowId) ?? {};
      windows.set(
        settled.windowId,
        outcome === "reset"
          ? {
              spentThrough: Math.max(
                entry.spentThrough ?? Number.NEGATIVE_INFINITY,
                settled.generation,
              ),
              spentAtMs: finishedAtMs,
            }
          : {
              ...entry,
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
  }
  return { ...guard, windows, lastAttemptAtMs: finishedAtMs, failures: 0, retryAtMs: 0 };
}

const StateJson = Schema.fromJsonString(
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
    /** What each login has already spent or been refused, so a restart cannot repeat it. */
    guards: Schema.optional(
      Schema.Record(
        Schema.String,
        Schema.Struct({
          lastAttemptAtMs: Schema.optional(Schema.Number),
          windows: Schema.Record(Schema.String, WindowGuard),
        }),
      ),
    ),
  }),
);
const decodeState = Schema.decodeEffect(StateJson);
const encodeState = Schema.encodeEffect(StateJson);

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
  const statePath = path.join(config.stateDir, "auto-reset-credits.json");
  const due = DueHint.make();

  // A missing or unreadable file starts empty; it never stops the server.
  const saved = yield* fileSystem.readFileString(statePath).pipe(
    Effect.flatMap(decodeState),
    Effect.catchTags({
      PlatformError: (error) =>
        error.reason._tag === "NotFound" ? Effect.undefined : Effect.fail(error),
    }),
    Effect.catchCauseIf(
      (cause) => !Cause.hasInterruptsOnly(cause),
      (cause) =>
        Effect.logWarning("usage.auto-reset-credit.state-unreadable", { cause }).pipe(
          Effect.as(undefined),
        ),
    ),
  );
  let records: ReadonlyArray<AutoResetRecord> = recentRecords(
    saved?.resets ?? [],
    DateTime.toEpochMillis(yield* DateTime.now),
  );
  const guards = new Map<string, AutoResetGuard>(
    Object.entries(saved?.guards ?? {}).map(([account, entry]) => [
      account,
      {
        ...emptyGuard,
        lastAttemptAtMs: entry.lastAttemptAtMs,
        windows: new Map(Object.entries(entry.windows)),
      },
    ]),
  );

  const showRecords = Effect.suspend(() =>
    Effect.all([sources.setAutoResetRecords(records), providers.setAutoResetRecords(records)], {
      discard: true,
    }),
  );
  const save = Effect.gen(function* () {
    const contents = yield* encodeState({
      version: 1,
      resets: records,
      guards: Object.fromEntries(
        [...guards]
          .filter(([, guard]) => guard.windows.size > 0 || guard.lastAttemptAtMs !== undefined)
          .map(([account, guard]) => [
            account,
            {
              ...(guard.lastAttemptAtMs === undefined
                ? {}
                : { lastAttemptAtMs: guard.lastAttemptAtMs }),
              windows: Object.fromEntries(guard.windows),
            },
          ]),
      ),
    });
    yield* writeFileStringAtomically({ filePath: statePath, contents }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("usage.auto-reset-credit.save-failed", { cause }),
    ),
  );
  yield* showRecords;

  yield* forkParked(Stream.runForEach(settings.streamChanges, () => due.invalidate));
  yield* forkParked(Stream.runForEach(sources.streamChanges, () => due.invalidate));

  // Asked under the hub's lock, right before the redemption reaches it.
  const stillWanted = (
    account: string,
    plan: AutoResetPlan,
    accept: (validated: AutoResetPlan) => void,
  ) =>
    Effect.fn("AutoResetCredits.stillWanted")(
      function* (settledAtMs: number | undefined) {
        if (!(yield* settings.getSettings).autoUseResetCredits) return false;
        const readings = (yield* resetCredits.readings).filter(
          (reading) => reading.account === account,
        );
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        const validated = planAutoReset(readings, guards.get(account), nowMs).plan;
        if (
          validated === null ||
          validated.windowId !== plan.windowId ||
          validated.creditId !== plan.creditId ||
          !ResetCredits.sameTarget(validated.reading.target, plan.reading.target) ||
          // The login spent a credit after this reading was taken.
          (settledAtMs !== undefined && validated.readAtMs <= settledAtMs)
        ) {
          return false;
        }
        accept(validated);
        return true;
      },
      Effect.orElseSucceed(() => false),
    );

  const redeem = Effect.fn("AutoResetCredits.redeem")(function* (
    account: string,
    plan: AutoResetPlan,
  ) {
    const { reading } = plan;
    if (!("sourceId" in reading.target)) return;
    yield* Effect.annotateCurrentSpan({ driver: reading.driver, windowId: plan.windowId });
    const details = { account: reading.label, driver: reading.driver, windowId: plan.windowId };
    let validated = plan;
    const result = yield* resetCredits
      .consumeIf(
        { ...reading.target, creditId: plan.creditId },
        stillWanted(account, plan, (current) => {
          validated = current;
        }),
      )
      .pipe(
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
    const finishedAt = yield* DateTime.now;
    if (result === "skipped") {
      // Whatever made the plan stale, the next one waits for a reading taken after now.
      const guard = guards.get(account);
      if (guard)
        guards.set(account, { ...guard, lastAttemptAtMs: DateTime.toEpochMillis(finishedAt) });
      return;
    }
    guards.set(
      account,
      afterAutoReset(
        guards.get(account),
        validated,
        result?.outcome ?? null,
        DateTime.toEpochMillis(finishedAt),
      ),
    );
    if (result !== null && result.outcome === "reset" && reading.email !== undefined) {
      // Only a verified login can carry the notice; an unnamed one could land on another account.
      records = recentRecords(
        [
          ...records,
          {
            driver: reading.driver,
            email: reading.email,
            ...(reading.workspaceId ? { workspaceId: reading.workspaceId } : {}),
            at: DateTime.formatIso(finishedAt),
            ...(result.warning ? { warning: result.warning } : {}),
          },
        ],
        DateTime.toEpochMillis(finishedAt),
      );
    }
    yield* save;
    if (result === null) return;
    const answered = { ...details, ...(result.warning ? { warning: result.warning } : {}) };
    if (result.outcome !== "reset") {
      return yield* Effect.logInfo("usage.auto-reset-credit.not-redeemed", {
        ...answered,
        outcome: result.outcome,
      });
    }
    yield* showRecords;
    yield* Effect.logInfo("usage.auto-reset-credit.redeemed", answered);
  });

  return Effect.fn("AutoResetCredits.sweep", { attributes: routineSpan })(function* () {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    if (yield* due.isIdle(nowMs)) return;
    const readVersion = yield* due.version;
    // Notices leave clients when they expire, armed or not.
    const kept = recentRecords(records, nowMs);
    if (kept.length !== records.length) {
      records = kept;
      yield* save;
      yield* showRecords;
    }
    const nextExpiryMs = Math.min(
      ...records.map((record) => Date.parse(record.at) + AUTO_RESET_NOTICE_MS),
    );
    if (!(yield* settings.getSettings).autoUseResetCredits) {
      return yield* due.record(readVersion, nextExpiryMs, nowMs);
    }
    const byAccount = new Map<string, Array<Reading>>();
    for (const reading of yield* resetCredits.readings) {
      byAccount.set(reading.account, [...(byAccount.get(reading.account) ?? []), reading]);
    }
    let acted = false;
    let reread = false;
    let wakeAtMs = nextExpiryMs;
    for (const [account, readings] of byAccount) {
      const decision = planAutoReset(readings, guards.get(account), nowMs);
      guards.set(account, decision.guard);
      wakeAtMs = Math.min(wakeAtMs, decision.wakeAtMs);
      reread ||= decision.reread;
      if (decision.plan === null) continue;
      acted = true;
      yield* redeem(account, decision.plan);
    }
    // One read of the hubs covers every login that needed one.
    if (reread) {
      acted = true;
      yield* sources.refreshHubs.pipe(Effect.timeout("30 seconds"), Effect.ignore);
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
