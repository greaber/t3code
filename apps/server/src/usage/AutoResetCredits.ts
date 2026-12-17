/**
 * With `autoUseResetCredits` on, redeems a banked reset credit for an account whose long window is
 * nearly spent, through the same paths as the Use reset button.
 */
import type {
  ProviderConsumeResetCreditOutcome,
  ProviderDriverKind,
  ProviderInstanceId,
  ServerProvider,
  ServerProviderUsageLimits,
  UsageLimitSourceId,
  UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
import { routineSpan } from "@t3tools/shared/observability";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { claudeResetCreditRefilling } from "../provider/claudeResetCredits.ts";
import { codexResetCreditRefills } from "../provider/codexUsageLimits.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as UsageLimitSources from "./UsageLimitSources.ts";

const HOUR_MS = 60 * 60 * 1000;
/** Readings lag a running agent, so a window this full is treated as spent. */
const AUTO_RESET_USED_PERCENT = 97;
/** A window this close to its own reset refills soon enough without spending a credit. */
const AUTO_RESET_MIN_RESET_LEAD_MS = 12 * HOUR_MS;
const FIRST_RETRY_MS = 15 * 60 * 1000;
const MAX_RETRY_MS = 6 * HOUR_MS;

type AutoResetTarget =
  | { readonly instanceId: ProviderInstanceId }
  | { readonly sourceId: UsageLimitSourceId; readonly accountId: string };

export interface AutoResetCandidate {
  /** One login on this server; its instances and hub entries share it. */
  readonly account: string;
  readonly driver: ProviderDriverKind;
  readonly target: AutoResetTarget;
  readonly limits: ServerProviderUsageLimits;
}

/** `limit` is a window at 100%; providers may refuse a reset until then. */
type Stage = "near" | "limit";
const stageOf = (usedPercent: number): Stage => (usedPercent >= 100 ? "limit" : "near");

interface AutoResetAccountState {
  /** The furthest stage per window that got an answer, until a later reading shows it recovered. */
  readonly answered: ReadonlyMap<string, Stage>;
  readonly lastAttemptAtMs: number;
  readonly failures: number;
  readonly retryAtMs: number;
}

interface AutoResetPlan {
  readonly candidate: AutoResetCandidate;
  readonly windowId: string;
  readonly creditId: string | undefined;
  /** Every spent window the credit refills, the trigger included; the answer settles them all. */
  readonly settles: ReadonlyMap<string, Stage>;
}

function loginKey(
  driver: ProviderDriverKind,
  email: string | undefined,
  workspaceId: string | undefined,
): string | null {
  const normalized = email?.trim().toLowerCase();
  return normalized ? `${driver}:${normalized}${workspaceId ? `:${workspaceId}` : ""}` : null;
}

/** Accounts the Use reset button can redeem. Hub entries come first, since a hub redemption also clears its routing cooldown. */
export function autoResetCandidates(
  providers: ReadonlyArray<ServerProvider>,
  sources: ReadonlyArray<UsageLimitSourceSnapshot>,
): ReadonlyArray<AutoResetCandidate> {
  const hub = sources.flatMap((source) =>
    source.kind !== "cliproxy"
      ? []
      : source.accounts.flatMap((account) =>
          account.driver === "codex" && account.usageLimits.resetCredits
            ? [
                {
                  account:
                    loginKey(account.driver, account.email, account.workspaceId) ??
                    `hub:${source.id}:${account.id}`,
                  driver: account.driver,
                  target: { sourceId: source.id, accountId: account.id },
                  limits: account.usageLimits,
                },
              ]
            : [],
        ),
  );
  const direct = providers.flatMap((provider) =>
    provider.enabled &&
    (provider.driver === "codex" || provider.driver === "claude") &&
    provider.usageLimits?.resetCredits
      ? [
          {
            account:
              loginKey(provider.driver, provider.auth.email, provider.auth.workspaceId) ??
              `home:${provider.driver}:${provider.runtimePaths?.homePath ?? provider.instanceId}`,
            driver: provider.driver,
            target: { instanceId: provider.instanceId },
            limits: provider.usageLimits,
          },
        ]
      : [],
  );
  return [...hub, ...direct];
}

function creditFor(candidate: AutoResetCandidate, windowId: string) {
  const credits = candidate.limits.resetCredits;
  if (!credits || credits.availableCount <= 0) return null;
  if (candidate.driver === "codex") {
    if (!codexResetCreditRefills(windowId)) return null;
    // A hub redeems the credit it lists first, the soonest to expire; Codex picks its own.
    if (!("sourceId" in candidate.target)) return { creditId: undefined };
    return credits.nextCreditId ? { creditId: credits.nextCreditId } : null;
  }
  if (candidate.driver === "claude" && "instanceId" in candidate.target) {
    const creditId = claudeResetCreditRefilling(credits, windowId);
    return creditId ? { creditId } : null;
  }
  return null;
}

/**
 * One redemption at most per account and sweep. A window qualifies once it is spent and its own
 * reset is more than 12 hours away; an unknown reset never qualifies. After any attempt, only
 * readings taken later count, and a window's answered stage stays settled until it recovers.
 */
export function planAutoReset(
  candidates: ReadonlyArray<AutoResetCandidate>,
  state: AutoResetAccountState | undefined,
  nowMs: number,
): { readonly state: AutoResetAccountState | undefined; readonly plan: AutoResetPlan | null } {
  const fresh = candidates.filter(
    (candidate) =>
      candidate.limits.unavailable === undefined &&
      Date.parse(candidate.limits.checkedAt) > (state?.lastAttemptAtMs ?? -Infinity),
  );
  const recovered = new Set(
    fresh.flatMap((candidate) =>
      candidate.limits.windows
        .filter((window) => window.usedPercent < AUTO_RESET_USED_PERCENT)
        .map((window) => window.id),
    ),
  );
  const nextState =
    state && [...state.answered.keys()].some((windowId) => recovered.has(windowId))
      ? {
          ...state,
          answered: new Map([...state.answered].filter(([windowId]) => !recovered.has(windowId))),
        }
      : state;
  if (nextState && nextState.retryAtMs > nowMs) return { state: nextState, plan: null };
  for (const candidate of fresh) {
    const spent = candidate.limits.windows.filter(
      (window) => window.usedPercent >= AUTO_RESET_USED_PERCENT,
    );
    for (const window of spent) {
      const resetMs = Date.parse(window.resetsAt ?? "");
      if (!Number.isFinite(resetMs) || resetMs - nowMs <= AUTO_RESET_MIN_RESET_LEAD_MS) continue;
      const answered = nextState?.answered.get(window.id);
      if (answered === "limit" || answered === stageOf(window.usedPercent)) continue;
      const credit = creditFor(candidate, window.id);
      if (credit === null) continue;
      const settles = new Map(
        spent
          .filter((other) => creditFor(candidate, other.id)?.creditId === credit.creditId)
          .map((other) => [other.id, stageOf(other.usedPercent)] as const),
      );
      return {
        state: nextState,
        plan: { candidate, windowId: window.id, creditId: credit.creditId, settles },
      };
    }
  }
  return { state: nextState, plan: null };
}

/**
 * `outcome` is null when the attempt failed, which backs off. Only "nothing to reset" leaves a
 * window open to a retry when it reaches 100%; every other answer settles it until it recovers.
 */
export function afterAutoReset(
  state: AutoResetAccountState | undefined,
  plan: AutoResetPlan,
  outcome: ProviderConsumeResetCreditOutcome | null,
  startedAtMs: number,
): AutoResetAccountState {
  const answered = new Map(state?.answered);
  if (outcome === null) {
    const failures = (state?.failures ?? 0) + 1;
    return {
      answered,
      lastAttemptAtMs: startedAtMs,
      failures,
      retryAtMs: startedAtMs + Math.min(FIRST_RETRY_MS * 2 ** (failures - 1), MAX_RETRY_MS),
    };
  }
  for (const [windowId, stage] of plan.settles) {
    answered.set(windowId, outcome === "nothingToReset" ? stage : "limit");
  }
  return { answered, lastAttemptAtMs: startedAtMs, failures: 0, retryAtMs: 0 };
}

const makeSweep = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const sources = yield* UsageLimitSources.UsageLimitSources;
  const due = DueHint.make();
  const states = new Map<string, AutoResetAccountState>();
  yield* forkParked(Stream.runForEach(settings.streamChanges, () => due.invalidate));
  yield* forkParked(Stream.runForEach(providers.streamChanges, () => due.invalidate));
  yield* forkParked(Stream.runForEach(sources.streamChanges, () => due.invalidate));

  const redeem = Effect.fn("AutoResetCredits.redeem")(
    function* (plan: AutoResetPlan) {
      const { driver, target } = plan.candidate;
      yield* Effect.annotateCurrentSpan({ driver, windowId: plan.windowId });
      let outcome: ProviderConsumeResetCreditOutcome;
      if ("sourceId" in target) {
        if (plan.creditId === undefined) return null;
        outcome = (yield* sources.consumeResetCredit({ ...target, creditId: plan.creditId }))
          .outcome;
      } else {
        const instance = yield* instances.getInstance(target.instanceId);
        if (!instance?.enabled || !instance.consumeResetCredit) return null;
        outcome = yield* instance.consumeResetCredit(plan.creditId);
      }
      if (outcome === "reset") {
        const at = DateTime.formatIso(yield* DateTime.now);
        yield* "sourceId" in target
          ? sources.recordAutoResetCredit({ ...target, at })
          : providers.recordAutoResetCredit({ instanceId: target.instanceId, at });
      }
      yield* Effect.logInfo("usage.auto-reset-credit.redeemed", {
        driver,
        windowId: plan.windowId,
        outcome,
      });
      return outcome;
    },
    // A failure is retried with backoff, never on the next tick.
    Effect.catchCauseIf(
      (cause) => !Cause.hasInterruptsOnly(cause),
      (cause) =>
        Effect.logWarning("usage.auto-reset-credit.failed", { cause }).pipe(Effect.as(null)),
    ),
  );

  return Effect.fn("AutoResetCredits.sweep", { attributes: routineSpan })(function* () {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    if (yield* due.isIdle(nowMs)) return;
    const readVersion = yield* due.version;
    if (!(yield* settings.getSettings).autoUseResetCredits) {
      return yield* due.record(readVersion, Infinity, nowMs);
    }
    const byAccount = new Map<string, Array<AutoResetCandidate>>();
    for (const candidate of autoResetCandidates(
      yield* providers.getProviders,
      yield* sources.current,
    )) {
      byAccount.set(candidate.account, [...(byAccount.get(candidate.account) ?? []), candidate]);
    }
    let acted = false;
    for (const [account, candidates] of byAccount) {
      const { state, plan } = planAutoReset(candidates, states.get(account), nowMs);
      if (state) states.set(account, state);
      if (plan === null) continue;
      acted = true;
      const startedAtMs = DateTime.toEpochMillis(yield* DateTime.now);
      states.set(account, afterAutoReset(state, plan, yield* redeem(plan), startedAtMs));
    }
    // A sweep that redeemed re-checks on the next tick, against the readings that follow it.
    if (acted) return;
    const retryAt = Math.min(
      ...[...states.values()].map((state) => state.retryAtMs).filter((at) => at > nowMs),
    );
    yield* due.record(readVersion, retryAt, nowMs);
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("auto-reset-credits", sweep());
  }),
);
