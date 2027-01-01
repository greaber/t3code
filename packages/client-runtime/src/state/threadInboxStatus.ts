import type { OrchestrationV2InboxLine, OrchestrationV2InboxStatus } from "@t3tools/contracts";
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

/** When the first thing a thread waits for is overdue; null when it reported no wait. */
export const overdueAt = (status: OrchestrationV2InboxStatus | null | undefined): number | null =>
  status == null || status.waitingFor.length === 0
    ? null
    : Math.min(...status.waitingFor.map(({ until }) => Date.parse(until)));

/** A plan to approve or a guest's message: things for the user that the agent doesn't report. */
export const wantsDecision = (
  thread: Pick<
    EnvironmentThreadShell,
    "hasActionableProposedPlan" | "interactionMode" | "pendingGuestMessageCount"
  >,
): boolean =>
  (thread.pendingGuestMessageCount ?? 0) > 0 ||
  (thread.interactionMode === "plan" && thread.hasActionableProposedPlan);

/** The line of the agent's own that a fact shows, for the user to take off the card. A prompt's question isn't one. */
export function dismissibleLine(
  thread: Pick<EnvironmentThreadShell, "pendingQuestions">,
  fact: ThreadInboxFact,
): OrchestrationV2InboxLine | null {
  return fact.kind === "follow-up" ||
    (fact.kind === "ask" && !thread.pendingQuestions?.includes(fact.text))
    ? { kind: fact.kind, text: fact.text }
    : null;
}

type InboxFactsInput = Pick<
  EnvironmentThreadShell,
  | "hasActionableProposedPlan"
  | "hasPendingApprovals"
  | "hasPendingUserInput"
  | "inboxStatus"
  | "interactionMode"
  | "latestRun"
  | "pendingBackgroundTasks"
  | "pendingGuestMessageCount"
  | "pendingQuestions"
  | "pendingSubagentRequest"
  | "remoteWorking"
  | "runtime"
  | "source"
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
    !thread.hasPendingUserInput &&
    thread.pendingSubagentRequest == null &&
    thread.source.suggestion == null &&
    !wantsDecision(thread);
  if (status != null && finished && facts.length === 0) return [{ kind: "ready" }];
  // An agent can record the question its prompt asks.
  return [...new Map(facts.map((fact) => [JSON.stringify(fact), fact])).values()];
}

/** Epoch ms when the user last had the thread open; null if never, undefined if its server doesn't record it. */
export function threadLastOpenedAt(
  thread: Pick<EnvironmentThreadShell, "lastVisitedAt" | "opens">,
): number | null | undefined {
  if (thread.lastVisitedAt === undefined) return undefined;
  // Without an open, the visit is only the mark that tells read from unread, which nobody made.
  if (thread.opens == null) return null;
  // Staying on a thread moves only the visit.
  const visitedAt = thread.lastVisitedAt === null ? 0 : Date.parse(thread.lastVisitedAt);
  return Math.max(thread.opens.openedAt, visitedAt || 0);
}
