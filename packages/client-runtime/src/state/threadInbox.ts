// @effect-diagnostics globalTimers:off - Shelf placement timers run in web and native clients, outside an Effect runtime.
import { MAX_TIMEOUT_MS } from "../clock.ts";
import { threadRuntimeIsActive, type EnvironmentThreadShell } from "./models.ts";
import { overdueAt, wantsDecision } from "./threadInboxStatus.ts";
import { toSortableTimestamp } from "./threadSort.ts";
import { effectiveSnoozed } from "./threadSettled.ts";

type WorkingThreadInput = Pick<
  EnvironmentThreadShell,
  | "hasActionableProposedPlan"
  | "hasPendingApprovals"
  | "hasPendingUserInput"
  | "pendingSubagentRequest"
  | "interactionMode"
  | "latestRun"
  | "runtime"
  | "remoteWorking"
  | "inboxStatus"
  | "latestUserAuthoredMessageAt"
  | "latestUserAuthoredRunCompletedAt"
  | "lastVisitedAt"
  | "pendingGuestMessageCount"
>;

const clockMs = () => {
  // @effect-diagnostics-next-line globalDate:off - Waits and grace periods end on wall-clock time shared by web and native clients.
  return Date.now();
};

/** Whether the latest run answers the user, rather than a wake or another agent's message. */
function runAnswersUser(thread: WorkingThreadInput): boolean {
  if (thread.latestUserAuthoredMessageAt === undefined) return true;
  const sentAt = toSortableTimestamp(thread.latestUserAuthoredMessageAt ?? undefined);
  const requestedAt = toSortableTimestamp(thread.latestRun?.requestedAt ?? undefined);
  return sentAt !== null && (requestedAt === null || sentAt >= requestedAt);
}

const isOverdue = (thread: Pick<EnvironmentThreadShell, "inboxStatus">, nowMs: number) =>
  (overdueAt(thread.inboxStatus) ?? Infinity) <= nowMs;

/** Waits T3 Code can't see keep a thread in Working only while it has nothing for the user. */
const onlyWaits = (thread: WorkingThreadInput) =>
  (thread.inboxStatus?.waitingFor.length ?? 0) > 0 &&
  thread.latestRun?.status === "completed" &&
  !wantsDecision(thread);

/** A waiting thread answered the user, who hasn't read it. Its server says when only while it waits. */
function hasUnreadAnswer(thread: WorkingThreadInput): boolean {
  const answeredAt = toSortableTimestamp(thread.latestUserAuthoredRunCompletedAt ?? undefined);
  const visitedAt = toSortableTimestamp(thread.lastVisitedAt ?? undefined);
  return answeredAt !== null && visitedAt !== null && answeredAt > visitedAt;
}

/** Whether the thread has nothing for the user and carries on by itself. */
export function isThreadWorking(thread: WorkingThreadInput, nowMs = clockMs()): boolean {
  if (thread.hasPendingApprovals || thread.hasPendingUserInput) return false;
  if (thread.pendingSubagentRequest != null) return false;
  const active = thread.remoteWorking === true || threadRuntimeIsActive(thread.runtime);
  const status = thread.inboxStatus;
  if (status != null) {
    if (status.asks.length > 0) return false;
    // Background wakes must not move a thread with follow-ups in and out of the inbox, and work
    // on another machine is not this thread answering.
    const answering = threadRuntimeIsActive(thread.runtime) && runAnswersUser(thread);
    if (status.followUps.length > 0 && !answering) return false;
    if (hasUnreadAnswer(thread)) return false;
  }
  if (thread.remoteWorking) return true;
  if (!active && isOverdue(thread, nowMs)) return false;
  if (!active && thread.runtime?.status !== "idle") return onlyWaits(thread);
  const run = thread.latestRun;
  const runSettled =
    run !== null &&
    run.status !== "preparing" &&
    run.status !== "queued" &&
    run.status !== "starting" &&
    run.status !== "running" &&
    run.status !== "waiting" &&
    thread.runtime?.activeRunId !== run.runId;
  return !(thread.interactionMode === "plan" && thread.hasActionableProposedPlan && runSettled);
}

/**
 * A thread its own client is launching reads as preparing until its first run lands.
 * The server commits the thread before its run, so the list would otherwise place it twice.
 */
export function asLaunchingThread<T extends EnvironmentThreadShell>(thread: T): T {
  if (thread.latestRun !== null || thread.runtime !== null) return thread;
  return {
    ...thread,
    runtime: {
      status: "preparing",
      activeRunId: null,
      providerInstanceId: thread.providerInstanceId,
      providerName: null,
      lastError: null,
      updatedAt: thread.updatedAt,
    },
  };
}

type InboxThreadInput = Pick<
  EnvironmentThreadShell,
  "id" | "environmentId" | "createdAt" | "unsettledAt" | "latestRun" | "inboxStatus"
>;

export function sortInboxThreadsByReturn<T extends InboxThreadInput>(
  threads: readonly T[],
  observedReturnAt?: (thread: T) => number | undefined,
): T[] {
  const now = clockMs();
  const timestamps = new Map(
    threads.map((thread) => [
      thread,
      Math.max(
        toSortableTimestamp(thread.createdAt) ?? 0,
        toSortableTimestamp(thread.unsettledAt ?? undefined) ?? 0,
        toSortableTimestamp(thread.latestRun?.requestedAt ?? undefined) ?? 0,
        toSortableTimestamp(thread.latestRun?.completedAt ?? undefined) ?? 0,
        isOverdue(thread, now) ? overdueAt(thread.inboxStatus)! : 0,
        observedReturnAt?.(thread) ?? 0,
      ),
    ]),
  );
  return sortNewestFirst(threads, timestamps);
}

type WorkingSortInput = Pick<
  EnvironmentThreadShell,
  "id" | "environmentId" | "createdAt" | "latestRun" | "latestUserAuthoredMessageAt"
>;

export function sortWorkingThreadsBySend<T extends WorkingSortInput>(threads: readonly T[]): T[] {
  const timestamps = new Map(
    threads.map((thread) => [
      thread,
      Math.max(
        toSortableTimestamp(thread.createdAt) ?? 0,
        toSortableTimestamp(
          (thread.latestUserAuthoredMessageAt === undefined
            ? thread.latestRun?.requestedAt
            : thread.latestUserAuthoredMessageAt) ?? undefined,
        ) ?? 0,
      ),
    ]),
  );
  return sortNewestFirst(threads, timestamps);
}

function sortNewestFirst<T extends Pick<EnvironmentThreadShell, "id" | "environmentId">>(
  threads: readonly T[],
  timestamps: ReadonlyMap<T, number>,
): T[] {
  return [...threads].sort(
    (left, right) =>
      timestamps.get(right)! - timestamps.get(left)! ||
      left.id.localeCompare(right.id) ||
      left.environmentId.localeCompare(right.environmentId),
  );
}

type TrackedInboxThread = WorkingThreadInput &
  InboxThreadInput &
  Partial<
    Pick<
      EnvironmentThreadShell,
      | "archivedAt"
      | "deletedAt"
      | "pinnedAt"
      | "settledOverride"
      | "settledAt"
      | "snoozedAt"
      | "snoozedUntil"
      | "activeOrderKey"
      | "pendingGuestMessageCount"
    >
  >;

type ThreadKeyInput = Pick<EnvironmentThreadShell, "environmentId" | "id">;

/**
 * How long a thread that stopped working keeps reading as working. An orchestrator
 * run can end moments before its continuation starts, so clients wait this long
 * before treating the thread as done.
 */
const WORKING_EXIT_GRACE_MS = 2_000;

/**
 * A run that ended this long ago has no continuation about to start, so its thread gets no
 * grace. A client sees this for work that ended while it was closed or disconnected; the
 * margin is wide so a client clock that runs ahead of the server does not cancel the grace.
 */
const STALE_EXIT_MS = 60_000;

/**
 * Keep one at module scope so placement survives routes that unmount the list. Call
 * `observe` when the shells or the snapshot version change, or with null while the beta
 * is off. Its result stays fixed, so a list built from it can be cached.
 */
export function createInboxReturnTracker() {
  const keyOf = (thread: ThreadKeyInput) => `${thread.environmentId}:${thread.id}`;
  const states = new Map<
    string,
    {
      working: boolean;
      deadline: number | null;
      /** When a wait the thread reported runs out, which no shell update announces. */
      overdueAt: number | null;
      placement: string | null;
      endedAt: number | null;
    }
  >();
  const returns = new Map<string, number>();
  const listeners = new Set<() => void>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let version = 0;
  const schedule = () => {
    clearTimeout(timer);
    timer = undefined;
    let next = Infinity;
    for (const state of states.values()) {
      if (state.deadline !== null) next = Math.min(next, state.deadline);
      if (state.working && state.overdueAt !== null) next = Math.min(next, state.overdueAt);
    }
    if (next === Infinity) return;
    timer = setTimeout(
      () => {
        const at = clockMs();
        for (const [key, state] of states) {
          if (state.deadline !== null && state.deadline <= at) {
            state.working = false;
            state.deadline = null;
            returns.set(key, at);
          }
          // Listeners observe again, and that decides where the thread goes.
          if (state.overdueAt !== null && state.overdueAt <= at) state.overdueAt = null;
        }
        schedule();
        version++;
        for (const listener of listeners) listener();
      },
      Math.min(Math.max(0, next - clockMs()), MAX_TIMEOUT_MS),
    );
  };
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => version,
    observe(threads: readonly TrackedInboxThread[] | null): {
      readonly isWorking: (thread: WorkingThreadInput & ThreadKeyInput) => boolean;
      readonly returnedAt: (thread: ThreadKeyInput) => number | undefined;
    } {
      if (threads === null) {
        clearTimeout(timer);
        timer = undefined;
        states.clear();
        returns.clear();
        return { isWorking: (thread) => isThreadWorking(thread), returnedAt: () => undefined };
      }
      const present = new Set<string>();
      const at = clockMs();
      // @effect-diagnostics-next-line globalDate:off - Snooze checks compare wall-clock ISO times.
      const observedAt = new Date(at).toISOString();
      for (const thread of threads) {
        const key = keyOf(thread);
        present.add(key);
        const previous = states.get(key);
        const actual = isThreadWorking(thread, at);
        const placement =
          actual || previous?.working
            ? JSON.stringify([
                thread.archivedAt,
                thread.deletedAt,
                thread.pinnedAt,
                thread.settledOverride,
                thread.settledAt,
                thread.snoozedAt,
                thread.snoozedUntil,
                thread.activeOrderKey,
              ])
            : null;
        const actionable =
          thread.hasPendingApprovals ||
          thread.hasPendingUserInput ||
          thread.pendingSubagentRequest != null ||
          (thread.pendingGuestMessageCount ?? 0) > 0 ||
          (thread.inboxStatus?.asks.length ?? 0) > 0 ||
          (thread.interactionMode === "plan" && thread.hasActionableProposedPlan) ||
          thread.runtime?.lastError != null ||
          thread.latestRun?.status === "failed";
        const moved = previous !== undefined && previous.placement !== placement;
        const excluded =
          thread.archivedAt != null ||
          thread.deletedAt != null ||
          thread.pinnedAt != null ||
          thread.settledOverride === "settled" ||
          effectiveSnoozed(thread, { now: observedAt });
        // Only shelf placement is held: execution state and attention requests stay authoritative.
        const endedAt = toSortableTimestamp(thread.latestRun?.completedAt ?? undefined);
        // A run end already seen while the thread kept working (background subagents) is not stale.
        const endedLongAgo =
          endedAt !== null && endedAt <= at - STALE_EXIT_MS && previous?.endedAt !== endedAt;
        const deadline =
          !actual && previous?.working && !actionable && !moved && !excluded && !endedLongAgo
            ? (previous.deadline ?? at + WORKING_EXIT_GRACE_MS)
            : null;
        const working = actual || (deadline !== null && deadline > at);
        if (previous?.working && !working) returns.set(key, at);
        const runsOutAt = overdueAt(thread.inboxStatus);
        states.set(key, {
          working,
          deadline: working ? deadline : null,
          overdueAt: runsOutAt !== null && runsOutAt > at ? runsOutAt : null,
          placement,
          endedAt,
        });
      }
      for (const key of states.keys()) {
        if (!present.has(key)) {
          states.delete(key);
          returns.delete(key);
        }
      }
      schedule();
      const observedWorking = new Map<string, boolean>();
      states.forEach((state, key) => observedWorking.set(key, state.working));
      const observedReturns = new Map(returns);
      return {
        isWorking: (thread) => observedWorking.get(keyOf(thread)) ?? isThreadWorking(thread),
        returnedAt: (thread) => observedReturns.get(keyOf(thread)),
      };
    },
    isWorking: (thread: WorkingThreadInput & ThreadKeyInput) =>
      states.get(keyOf(thread))?.working ?? isThreadWorking(thread),
    returnedAt: (thread: ThreadKeyInput) => returns.get(keyOf(thread)),
  };
}
