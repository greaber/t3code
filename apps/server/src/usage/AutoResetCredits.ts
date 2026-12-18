/**
 * With `autoUseResetCredits` on, redeems a Codex reset credit through a CLIProxyAPI hub when an
 * account's long window is nearly spent: one automatic credit per window generation, recorded
 * before the hub is asked, so neither a crash nor a lagging reading can spend a second.
 */
import {
  IsoDateTime,
  TrimmedNonEmptyString,
  UsageLimitSourceId,
  type ProviderConsumeResetCreditResult,
  type ServerProviderUsageWindow,
  type UsageLimitSourceAccount,
  type UsageLimitSourceConsumeResetCreditInput,
  type UsageLimitSourceError,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { routineSpan } from "@t3tools/shared/observability";
import { AUTO_RESET_NOTICE_MS } from "@t3tools/shared/usageLimits";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as UsageLimitSources from "./UsageLimitSources.ts";

const MINUTE_MS = 60 * 1000;
const SPENT_PERCENT = 97;
/** A window this close to its own reset refills soon enough without spending a credit. */
const MIN_RESET_LEAD_MS = 12 * 60 * MINUTE_MS;
/** Reset times this close name one window: the hub recomputes them on every read. */
const GENERATION_TOLERANCE_MS = 5 * MINUTE_MS;
const MAX_READING_AGE_MS = 15 * MINUTE_MS;
const REREAD_EVERY_MS = 5 * MINUTE_MS;
const STILL_LIMITED = "Still limited after this reset; no second credit is used on this window.";
/** A Codex reset refills the plan's windows, not a workspace's monthly credit limit. */
const refills = (windowId: string) => windowId === "primary" || windowId === "secondary";
const ALREADY_REDEEMED =
  "The hub says this credit was already redeemed; no other credit is used on this window.";
const PAUSED =
  "Automatic reset credits are paused: T3 Code could not read or save auto-reset-credits.json.";

/** One credit asked for, or spent by hand, on one hub account's window generation. */
const Intent = Schema.Struct({
  sourceId: UsageLimitSourceId,
  /** The hub's auth file, which names the account however its login is later identified. */
  accountId: TrimmedNonEmptyString,
  workspaceId: Schema.optional(TrimmedNonEmptyString),
  windowId: TrimmedNonEmptyString,
  /** The window's reset time when the credit was asked for. */
  generation: Schema.Number,
  creditId: TrimmedNonEmptyString,
  state: Schema.Literals(["pending", "spent", "refused"]),
  stage: Schema.Literals(["near", "limit"]),
  manual: Schema.optional(Schema.Literal(true)),
  at: IsoDateTime,
  warning: Schema.optional(TrimmedNonEmptyString),
  stillLimited: Schema.optional(Schema.Literal(true)),
});
type Intent = typeof Intent.Type;
const StateJson = Schema.fromJsonString(
  Schema.Struct({ version: Schema.Literal(1), intents: Schema.Array(Intent) }),
);
const decodeState = Schema.decodeEffect(StateJson);
const encodeState = Schema.encodeEffect(StateJson);

type Stage = Intent["stage"];
const stageOf = (window: ServerProviderUsageWindow): Stage =>
  window.usedPercent >= 100 ? "limit" : "near";
const resetMsOf = (window: ServerProviderUsageWindow | undefined) =>
  window?.resetsAt === undefined ? Number.NaN : Date.parse(window.resetsAt);
/** False for a missing reset time, which never names a newer window. */
const isNewer = (resetMs: number, generation: number) =>
  resetMs > generation + GENERATION_TOLERANCE_MS;
const sameAccount = (intent: Intent, sourceId: string, accountId: string) =>
  intent.sourceId === sourceId && intent.accountId === accountId;

export type HubResetAction =
  | { readonly kind: "wait" }
  | { readonly kind: "reread" }
  /** A pending credit the hub's later reading shows was spent. */
  | { readonly kind: "settle" }
  /** A window still spent after its generation's credit: say so once, never spend again. */
  | { readonly kind: "stillLimited"; readonly windowId: string }
  | {
      readonly kind: "redeem";
      readonly creditId: string;
      /** True when re-sending a pending credit, which the hub keys to the same request. */
      readonly resend: boolean;
      readonly windows: ReadonlyArray<Pick<Intent, "windowId" | "generation" | "stage">>;
    };

/**
 * What auto-use should do for one Codex account on a hub. A window qualifies once it is at least
 * 97% spent and its own reset is more than 12 hours away; an unknown reset never qualifies.
 */
export function planHubReset(
  sourceId: string,
  account: UsageLimitSourceAccount,
  intents: ReadonlyArray<Intent>,
  nowMs: number,
): HubResetAction {
  const limits = account.usageLimits;
  const checkedMs = Date.parse(limits.checkedAt);
  if (account.driver !== "codex" || limits.unavailable || !Number.isFinite(checkedMs)) {
    return { kind: "wait" };
  }
  const mine = intents.filter((intent) => sameAccount(intent, sourceId, account.id));
  const windowOf = (windowId: string) => limits.windows.find(({ id }) => id === windowId);
  const credits = limits.resetCredits;

  const pending = mine.filter((intent) => intent.state === "pending");
  const [asked] = pending;
  if (asked) {
    // Only a reading taken after the request shows what the hub did with it.
    if (pending.some((intent) => checkedMs <= Date.parse(intent.at))) return { kind: "reread" };
    const settled = pending.some((intent) => {
      const window = windowOf(intent.windowId);
      return (
        !window ||
        window.usedPercent < SPENT_PERCENT ||
        isNewer(resetMsOf(window), intent.generation)
      );
    });
    if (settled) return { kind: "settle" };
    return credits?.nextCreditId === asked.creditId
      ? { kind: "redeem", creditId: asked.creditId, resend: true, windows: pending }
      : { kind: "wait" };
  }

  const refillable = limits.windows.filter(
    (window) =>
      refills(window.id) &&
      window.usedPercent >= SPENT_PERCENT &&
      Number.isFinite(resetMsOf(window)),
  );
  const creditId = credits?.nextCreditId;
  const creditUsable =
    creditId !== undefined &&
    credits !== undefined &&
    credits.availableCount > 0 &&
    (credits.nextExpiresAt === undefined || Date.parse(credits.nextExpiresAt) > nowMs);
  for (const window of refillable) {
    if (resetMsOf(window) - nowMs <= MIN_RESET_LEAD_MS) continue;
    const sameGeneration = mine.filter(
      (intent) => intent.windowId === window.id && !isNewer(resetMsOf(window), intent.generation),
    );
    const spent = sameGeneration.find((intent) => intent.state === "spent");
    if (spent) {
      if (!spent.manual && !spent.stillLimited && checkedMs > Date.parse(spent.at)) {
        return { kind: "stillLimited", windowId: window.id };
      }
      continue;
    }
    const refused = sameGeneration.find((intent) => intent.state === "refused");
    // A refusal holds until the window reaches its limit or another credit is offered.
    if (
      refused &&
      refused.creditId === creditId &&
      !(refused.stage === "near" && stageOf(window) === "limit")
    ) {
      continue;
    }
    if (!creditUsable) continue;
    if (nowMs - checkedMs > MAX_READING_AGE_MS) return { kind: "reread" };
    return {
      kind: "redeem",
      creditId,
      resend: false,
      windows: refillable.map((spentWindow) => ({
        windowId: spentWindow.id,
        generation: resetMsOf(spentWindow),
        stage: stageOf(spentWindow),
      })),
    };
  }
  return { kind: "wait" };
}

/** Pending intents stay until settled; the rest go once their window has reset on its own. */
const keepIntent = (intent: Intent, nowMs: number) =>
  intent.state === "pending" ||
  intent.generation + GENERATION_TOLERANCE_MS > nowMs ||
  (!intent.manual &&
    intent.state === "spent" &&
    nowMs - Date.parse(intent.at) < AUTO_RESET_NOTICE_MS);

export class AutoResetCredits extends Context.Service<
  AutoResetCredits,
  {
    /** Use reset on a hub account. A reset also settles the account's current windows for auto-use. */
    readonly redeemByHand: (
      input: UsageLimitSourceConsumeResetCreditInput,
    ) => Effect.Effect<ProviderConsumeResetCreditResult, UsageLimitSourceError>;
  }
>()("t3/usage/AutoResetCredits") {}

const make = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const sources = yield* UsageLimitSources.UsageLimitSources;
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const statePath = path.join(config.stateDir, "auto-reset-credits.json");
  const due = DueHint.make();
  let pausedAt: string | null = null;
  let lastRereadMs = Number.NEGATIVE_INFINITY;

  // Keeps interruption, so a stopping server is never mistaken for an unreadable record.
  const pauseOn = <A>(fallback: A) =>
    Effect.fn("AutoResetCredits.pause")(function* (cause: Cause.Cause<unknown>) {
      if (Cause.hasInterruptsOnly(cause)) return yield* Effect.interrupt;
      pausedAt ??= DateTime.formatIso(yield* DateTime.now);
      yield* Effect.logWarning("usage.auto-reset-credit.paused", { cause });
      return fallback;
    });
  let intents: ReadonlyArray<Intent> = yield* fileSystem.readFileString(statePath).pipe(
    Effect.flatMap(decodeState),
    Effect.map((state) => state.intents),
    Effect.catchTags({
      PlatformError: (error) =>
        error.reason._tag === "NotFound" ? Effect.succeed([]) : Effect.fail(error),
    }),
    // An unreadable record could hide a credit already asked for, so auto-use stops instead.
    Effect.catchCause(pauseOn<ReadonlyArray<Intent>>([])),
  );

  /** Writes before anyone relies on it; a paused record is never overwritten. */
  const save = Effect.fn("AutoResetCredits.save")(
    function* (next: ReadonlyArray<Intent>) {
      if (pausedAt !== null) return false;
      const contents = yield* encodeState({ version: 1, intents: next });
      yield* writeFileStringAtomically({ filePath: statePath, contents }).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      );
      intents = next;
      return true;
    },
    Effect.catchCause(pauseOn(false)),
  );

  const showNotices = Effect.gen(function* () {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const latest = new Map<string, Intent>();
    for (const intent of intents) {
      if (intent.manual || intent.state !== "spent") continue;
      if (nowMs - Date.parse(intent.at) >= AUTO_RESET_NOTICE_MS) continue;
      const key = `${intent.sourceId}\u0000${intent.accountId}`;
      const shown = latest.get(key);
      if (!shown || Date.parse(intent.at) > Date.parse(shown.at)) latest.set(key, intent);
    }
    yield* sources.setAutoResetNotices({
      resets: [...latest.values()].map((intent) => {
        const warning = [intent.warning, intent.stillLimited ? STILL_LIMITED : undefined]
          .filter(Boolean)
          .join(" ");
        return {
          sourceId: intent.sourceId,
          accountId: intent.accountId,
          workspaceId: intent.workspaceId,
          at: intent.at,
          ...(warning ? { warning } : {}),
        };
      }),
      paused: pausedAt === null ? undefined : { at: pausedAt, warning: PAUSED },
    });
  });

  const update = (change: (intent: Intent) => Intent) =>
    Effect.andThen(
      Effect.suspend(() => save(intents.map(change))),
      showNotices,
    );

  const autoRedeem = Effect.fn("AutoResetCredits.redeem")(function* (
    sourceId: UsageLimitSourceId,
    account: UsageLimitSourceAccount,
    action: Extract<HubResetAction, { kind: "redeem" }>,
  ) {
    yield* Effect.annotateCurrentSpan({ windowId: action.windows[0]?.windowId });
    const ours = (intent: Intent) =>
      sameAccount(intent, sourceId, account.id) &&
      intent.state === "pending" &&
      intent.creditId === action.creditId;
    // Asked inside the hub's lock, after the account lookup, right before the credit is spent.
    const stillWanted = Effect.gen(function* () {
      if (pausedAt !== null || !(yield* settings.getSettings).autoUseResetCredits) return false;
      const current = (yield* sources.current)
        .find((source) => source.id === sourceId)
        ?.accounts.find(({ id }) => id === account.id);
      if (!current) return false;
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      const again = planHubReset(sourceId, current, intents, nowMs);
      if (again.kind !== "redeem" || again.creditId !== action.creditId) return false;
      if (again.resend) return true;
      const at = DateTime.formatIso(yield* DateTime.now);
      return yield* save([
        ...intents,
        ...again.windows.map((window): Intent => ({
          sourceId,
          accountId: account.id,
          ...(current.workspaceId ? { workspaceId: current.workspaceId } : {}),
          ...window,
          creditId: action.creditId,
          state: "pending",
          at,
        })),
      ]);
    }).pipe(Effect.orElseSucceed(() => false));
    const settled = Effect.fn("AutoResetCredits.settled")(function* (
      result: ProviderConsumeResetCreditResult,
    ) {
      const at = DateTime.formatIso(yield* DateTime.now);
      const spent = result.outcome === "reset" || result.outcome === "alreadyRedeemed";
      // An already redeemed credit may be our own earlier request, so it counts as spent.
      const warning =
        result.outcome === "alreadyRedeemed" ? ALREADY_REDEEMED : (result.warning ?? undefined);
      yield* update((intent) =>
        ours(intent)
          ? {
              ...intent,
              state: spent ? "spent" : "refused",
              at,
              ...(warning ? { warning } : {}),
            }
          : intent,
      );
      yield* Effect.logInfo(
        spent ? "usage.auto-reset-credit.redeemed" : "usage.auto-reset-credit.not-redeemed",
        { source: sourceId, outcome: result.outcome, ...(warning ? { warning } : {}) },
      );
    });
    yield* sources
      .consumeResetCredit(
        { sourceId, accountId: account.id, creditId: action.creditId },
        {
          stillWanted,
          settled,
        },
      )
      .pipe(
        // A pending credit stays pending; the next reading of the hub decides what happened.
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) =>
            Effect.logWarning("usage.auto-reset-credit.failed", { source: sourceId, cause }),
        ),
      );
  });

  const sweep = Effect.fn("AutoResetCredits.sweep", { attributes: routineSpan })(function* () {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    if (yield* due.isIdle(nowMs)) return;
    const readVersion = yield* due.version;
    if (pausedAt === null && intents.some((intent) => !keepIntent(intent, nowMs))) {
      yield* save(intents.filter((intent) => keepIntent(intent, nowMs)));
    }
    // Notices leave clients when they expire, armed or not.
    yield* showNotices;
    const expiries = intents.flatMap((intent) => [
      intent.generation + GENERATION_TOLERANCE_MS,
      Date.parse(intent.at) + AUTO_RESET_NOTICE_MS,
    ]);
    let wakeAtMs = Math.min(...expiries.filter((at) => at > nowMs));
    if (pausedAt !== null || !(yield* settings.getSettings).autoUseResetCredits) {
      return yield* due.record(readVersion, wakeAtMs, nowMs);
    }
    let acted = false;
    let reread = false;
    for (const source of yield* sources.current) {
      if (source.kind !== "cliproxy" || source.error) continue;
      for (const account of source.accounts) {
        const action = planHubReset(source.id, account, intents, nowMs);
        if (action.kind === "reread") reread = true;
        if (action.kind === "settle") {
          acted = true;
          yield* update((intent) =>
            sameAccount(intent, source.id, account.id) && intent.state === "pending"
              ? { ...intent, state: "spent" }
              : intent,
          );
        }
        if (action.kind === "stillLimited") {
          acted = true;
          yield* Effect.logWarning("usage.auto-reset-credit.still-limited", { source: source.id });
          yield* update((intent) =>
            sameAccount(intent, source.id, account.id) &&
            intent.windowId === action.windowId &&
            intent.state === "spent"
              ? { ...intent, stillLimited: true }
              : intent,
          );
        }
        if (action.kind === "redeem") {
          acted = true;
          yield* autoRedeem(source.id, account, action);
        }
      }
    }
    if (reread) {
      if (nowMs - lastRereadMs >= REREAD_EVERY_MS) {
        lastRereadMs = nowMs;
        acted = true;
        yield* sources.refreshCodexHubs.pipe(Effect.timeout("30 seconds"), Effect.ignore);
      } else {
        wakeAtMs = Math.min(wakeAtMs, lastRereadMs + REREAD_EVERY_MS);
      }
    }
    // A sweep that acted checks again on the next tick, against what it changed.
    if (acted) return;
    yield* due.record(readVersion, wakeAtMs, nowMs);
  });

  const redeemByHand = Effect.fn("AutoResetCredits.redeemByHand")(function* (
    input: UsageLimitSourceConsumeResetCreditInput,
  ) {
    let before: UsageLimitSourceAccount | undefined;
    const result = yield* sources.consumeResetCredit(input, {
      stillWanted: Effect.map(sources.current, (current) => {
        before = current
          .find((source) => source.id === input.sourceId)
          ?.accounts.find(({ id }) => id === input.accountId);
        return true;
      }),
      settled: Effect.fn("AutoResetCredits.settledByHand")(function* (answer) {
        if (!before || (answer.outcome !== "reset" && answer.outcome !== "alreadyRedeemed")) {
          return;
        }
        const at = DateTime.formatIso(yield* DateTime.now);
        const account = before;
        // The windows this credit refilled, at the generation they had, are spent for auto-use.
        yield* save([
          ...intents,
          ...account.usageLimits.windows.flatMap((window): ReadonlyArray<Intent> =>
            refills(window.id) && Number.isFinite(resetMsOf(window))
              ? [
                  {
                    sourceId: input.sourceId,
                    accountId: input.accountId,
                    ...(account.workspaceId ? { workspaceId: account.workspaceId } : {}),
                    windowId: window.id,
                    generation: resetMsOf(window),
                    stage: stageOf(window),
                    creditId: input.creditId,
                    state: "spent",
                    manual: true,
                    at,
                  },
                ]
              : [],
          ),
        ]);
      }),
    });
    if (result === undefined) {
      return yield* Effect.die(new Error("A redemption by hand was skipped."));
    }
    return result;
  });

  yield* showNotices;
  yield* forkParked(Stream.runForEach(settings.streamChanges, () => due.invalidate));
  yield* forkParked(Stream.runForEach(sources.streamChanges, () => due.invalidate));
  yield* (yield* Scheduler.Scheduler).register("auto-reset-credits", sweep());
  return AutoResetCredits.of({ redeemByHand });
});

export const layer = Layer.effect(AutoResetCredits, make);
