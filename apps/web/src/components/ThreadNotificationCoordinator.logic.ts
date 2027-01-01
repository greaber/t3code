import {
  threadRuntimeIsActive,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import {
  threadInboxFacts,
  type ThreadInboxFact,
} from "@t3tools/client-runtime/state/thread-inbox-status";
import {
  effectiveSnoozed,
  type ThreadSnoozeShell,
} from "@t3tools/client-runtime/state/thread-settled";
import { monitorHoldsWakeCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";

import type { SidebarThreadStatus } from "./Sidebar.logic";

export type ThreadNotificationKind = "input" | "completion";

export function threadNeedsNotificationAttention(
  status: string,
  latestRunUsageLimitContinuation: boolean | undefined,
): boolean {
  if (status === "limited" && latestRunUsageLimitContinuation === true) return false;
  return (
    status === "input" ||
    status === "request" ||
    status === "approval" ||
    status === "failed" ||
    status === "limited"
  );
}

export interface ThreadNews {
  /** When the run ended or the last reported wait ran out, in epoch ms. */
  readonly at: number;
  readonly kind: "overdue" | "asks" | "completed";
  /** The lines of the thread's card that a notification repeats: not what it still waits for. */
  readonly facts: ReadonlyArray<ThreadInboxFact>;
  readonly askedAt: string | null;
  readonly ranOutAt: number | null;
  /** Background work goes on, so more runs can end with the same news. */
  readonly background: boolean;
}

/**
 * What a thread whose run ended has for the user. Null while it only waits or background work goes
 * on, as its card then says; a question or an overdue wait doesn't wait for that work to end.
 */
export function threadNews(
  thread: EnvironmentThreadShell,
  status: SidebarThreadStatus,
  nowMs: number,
): ThreadNews | null {
  const endedAt = Date.parse(thread.latestRun?.completedAt ?? "");
  if (
    thread.latestRun?.status !== "completed" ||
    threadRuntimeIsActive(thread.runtime) ||
    !Number.isFinite(endedAt)
  ) {
    return null;
  }
  const facts = threadInboxFacts(thread, nowMs).filter(({ kind }) => !kind.startsWith("waiting"));
  const asks = facts.some(({ kind }) => kind === "ask");
  const ranOut = (thread.inboxStatus?.waitingFor ?? [])
    .map(({ what, until }) => ({ what, at: Date.parse(until) }))
    // The card hides waits while a linked machine works for the thread.
    .filter(
      ({ what, at }) => at <= nowMs && facts.some((f) => f.kind === "overdue" && f.text === what),
    )
    .reduce<{ what: string; at: number } | null>(
      (last, next) => (last && last.at >= next.at ? last : next),
      null,
    );
  const background =
    status !== "ready" ||
    thread.remoteWorking === true ||
    monitorHoldsWakeCompletion(thread.source);
  const waits = isThreadWorking(thread, nowMs) && thread.source.suggestion == null;
  if (!asks && ranOut === null && (background || waits)) return null;
  // While background work goes on, a run that ended after the deadline completes nothing.
  const overdue = ranOut !== null && (ranOut.at > endedAt || (background && !asks)) ? ranOut : null;
  const isNewest = (fact: ThreadInboxFact) =>
    fact.kind === "overdue" && fact.text === overdue?.what;
  return {
    at: Math.max(endedAt, ranOut?.at ?? 0),
    kind: overdue ? "overdue" : asks ? "asks" : "completed",
    facts: [...facts.filter(isNewest), ...facts.filter((fact) => !isNewest(fact))],
    askedAt: thread.inboxStatus?.askedAt ?? null,
    ranOutAt: ranOut?.at ?? null,
    background,
  };
}

/**
 * Whether the user was asked something or a wait ran out since the last news, even in the same
 * words. A line that is gone is no news: the user may have taken it off the card.
 */
export function saysMore(news: ThreadNews, told: ThreadNews | undefined): boolean {
  return (
    told === undefined ||
    (news.askedAt !== null && news.askedAt !== told.askedAt) ||
    (news.ranOutAt !== null && news.ranOutAt !== told.ranOutAt) ||
    news.facts.some(
      (fact) => !told.facts.some((other) => JSON.stringify(other) === JSON.stringify(fact)),
    )
  );
}

export interface ThreadNotificationObservation {
  /** Status and request key, or status and run without a request, while the thread needs attention. */
  readonly attention: string | null;
  /** The pending request's id, when it has one; null whenever attention is. */
  readonly requestId: string | null;
  /** When the latest run failed or the thread last had news; null while neither needs the user. */
  readonly completedAt: number | null;
}

// A continuation can start shortly after a run ends, even without a background wake.
export const RELEASED_COMPLETION_GRACE_MS = 5_000;

/**
 * Whether completion notifications are suppressed by snooze. A completion that landed
 * during the snooze stays suppressed even when its update is processed after the wake.
 */
export function isSnoozedForNotification(
  thread: ThreadSnoozeShell,
  completedAt: number | null,
  now: number,
): boolean {
  if (effectiveSnoozed(thread, { now: new Date(now).toISOString() })) return true;
  if (completedAt === null) return false;
  if (thread.snoozedAt != null && completedAt < Date.parse(thread.snoozedAt)) return false;
  return effectiveSnoozed(thread, { now: new Date(completedAt).toISOString() });
}

export function createThreadNotificationGate<Key>(
  notify: (key: Key, kind: ThreadNotificationKind) => void,
) {
  // The newest completion already notified, or deliberately skipped.
  const handled = new Map<Key, number>();
  // Completion timers pause while the connection is stale.
  const releases = new Map<
    Key,
    { readonly at: number; readonly timer: ReturnType<typeof setTimeout> | undefined }
  >();
  const release = (key: Key, at: number) => {
    const timer = setTimeout(() => {
      releases.delete(key);
      handled.set(key, at);
      notify(key, "completion");
    }, RELEASED_COMPLETION_GRACE_MS);
    releases.set(key, { at, timer });
  };
  const skip = (key: Key, at: number | null) => {
    if (at !== null && at > (handled.get(key) ?? -Infinity)) handled.set(key, at);
  };
  const cancel = (key: Key) => {
    clearTimeout(releases.get(key)?.timer);
    releases.delete(key);
  };
  // Attention keys with a request id seen since the thread last stopped needing attention.
  const attended = new Map<Key, Set<string>>();
  const attend = (
    key: Key,
    prior: ThreadNotificationObservation | undefined,
    next: ThreadNotificationObservation,
  ): boolean => {
    if (next.attention === null) {
      attended.delete(key);
      return false;
    }
    if (next.requestId === null) return next.attention !== prior?.attention;
    const seen = attended.get(key);
    if (seen?.has(next.attention)) return false;
    if (seen) seen.add(next.attention);
    else attended.set(key, new Set([next.attention]));
    return true;
  };
  return {
    observe(
      key: Key,
      prior: ThreadNotificationObservation | undefined,
      next: ThreadNotificationObservation,
      options: { readonly archived: boolean; readonly quiet: boolean; readonly snoozed: boolean },
    ): void {
      // Unrelated updates must leave the original deadline intact.
      const pending = releases.get(key);
      const silenced = options.archived || options.quiet || options.snoozed;
      if (pending?.at === next.completedAt && !silenced) {
        if (pending.timer === undefined) release(key, pending.at);
        return;
      }
      cancel(key);
      // The first sighting, archived or snoozed threads, and stopped or silent runs never notify completion.
      if (!prior || silenced) skip(key, next.completedAt);
      const fresh = attend(key, prior, next);
      if (!prior || options.archived) return;
      if (fresh) {
        notify(key, "input");
        return;
      }
      const at = next.completedAt;
      if (at !== null && at > (handled.get(key) ?? -Infinity)) release(key, at);
    },
    /** Stops grace timers while the snapshot is stale; the next observation restarts or drops them. */
    pause(): void {
      for (const [key, { at, timer }] of releases) {
        clearTimeout(timer);
        releases.set(key, { at, timer: undefined });
      }
    },
    /** Forgets threads that left the snapshot. */
    retain(keys: ReadonlySet<Key>): void {
      for (const key of handled.keys()) if (!keys.has(key)) handled.delete(key);
      for (const key of releases.keys()) if (!keys.has(key)) cancel(key);
      for (const key of attended.keys()) if (!keys.has(key)) attended.delete(key);
    },
    clear(): void {
      for (const key of releases.keys()) cancel(key);
      handled.clear();
      attended.clear();
    },
  };
}
