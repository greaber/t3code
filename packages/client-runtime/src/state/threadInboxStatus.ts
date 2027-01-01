import type { OrchestrationV2InboxStatus } from "@t3tools/contracts";
import {
  backgroundWorkHoldsCompletion,
  isPullRequestWatchTask,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";

import { threadRuntimeIsActive, type EnvironmentThreadShell } from "./models.ts";

/** One line on a thread's card, in the order the card lists them. */
export type ThreadInboxFact =
  | { readonly kind: "ask" | "waiting" | "overdue" | "follow-up"; readonly text: string }
  | { readonly kind: "waiting-for-work"; readonly agents: number; readonly pullRequests: number }
  | { readonly kind: "waiting-for-tasks"; readonly count: number }
  | { readonly kind: "ready" };

const MAX_NAMED_TASKS = 3;

export const hasOpenWait = (
  status: OrchestrationV2InboxStatus | null | undefined,
  nowMs: number,
): boolean => status?.waitingFor.some(({ until }) => Date.parse(until) > nowMs) ?? false;

type InboxFactsInput = Pick<
  EnvironmentThreadShell,
  | "hasPendingApprovals"
  | "hasPendingUserInput"
  | "inboxStatus"
  | "latestRun"
  | "pendingBackgroundTasks"
  | "pendingQuestions"
  | "remoteWorking"
  | "runtime"
>;

/** What the thread wants from the user and waits for: the agent's own words, plus the work T3 Code can see. */
export function threadInboxFacts(
  thread: InboxFactsInput,
  nowMs: number,
): ReadonlyArray<ThreadInboxFact> {
  const status = thread.inboxStatus;
  const facts: ThreadInboxFact[] = [
    ...(thread.pendingQuestions ?? []),
    ...(status?.asks ?? []),
  ].map((text) => ({ kind: "ask", text }));
  const active = threadRuntimeIsActive(thread.runtime) || thread.remoteWorking === true;
  if (!active) {
    const held = thread.pendingBackgroundTasks.filter((task) =>
      backgroundWorkHoldsCompletion([task]),
    );
    const agents = held.filter((task) => task.kind === "subagent").length;
    const pullRequests = held.filter(isPullRequestWatchTask).length;
    const tasks = held.filter((task) => task.kind !== "subagent" && !isPullRequestWatchTask(task));
    if (agents + pullRequests > 0) facts.push({ kind: "waiting-for-work", agents, pullRequests });
    if (tasks.length > MAX_NAMED_TASKS || tasks.some((task) => !task.description?.trim())) {
      facts.push({ kind: "waiting-for-tasks", count: tasks.length });
    } else {
      for (const task of tasks) facts.push({ kind: "waiting", text: task.description!.trim() });
    }
    for (const { what, until } of status?.waitingFor ?? []) {
      facts.push({ kind: Date.parse(until) > nowMs ? "waiting" : "overdue", text: what });
    }
  }
  for (const text of status?.followUps ?? []) facts.push({ kind: "follow-up", text });
  const finished =
    !active &&
    thread.runtime?.status !== "idle" &&
    thread.latestRun?.status === "completed" &&
    !thread.hasPendingApprovals &&
    !thread.hasPendingUserInput;
  return status != null && finished && facts.length === 0 ? [{ kind: "ready" }] : facts;
}

/** Epoch ms when the user last had the thread open; null if never, undefined if its server doesn't record it. */
export function threadLastOpenedAt(
  thread: Pick<EnvironmentThreadShell, "createdAt" | "lastVisitedAt" | "opens">,
): number | null | undefined {
  if (thread.lastVisitedAt === undefined) return undefined;
  const visitedMs = thread.lastVisitedAt === null ? Number.NaN : Date.parse(thread.lastVisitedAt);
  // An agent's new thread starts with a visit just before its creation, which nobody made.
  const visited = visitedMs > Date.parse(thread.createdAt) ? visitedMs : null;
  const opened = thread.opens?.openedAt ?? null;
  // Staying on a thread moves only the visit.
  return opened === null ? visited : Math.max(opened, visited ?? opened);
}
