import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import { derivePendingThreadRequests } from "@t3tools/client-runtime/state/thread-requests";
import {
  resolveThreadConnectionStatus,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import type { OrchestrationV2ThreadProjection, RunId } from "@t3tools/contracts";

export function coordinatorSection(thread: EnvironmentThreadShell) {
  if (
    thread.hasPendingApprovals ||
    thread.hasPendingUserInput ||
    thread.pendingSubagentRequest != null ||
    (thread.pendingGuestMessageCount ?? 0) > 0 ||
    (thread.hasActionableProposedPlan &&
      thread.interactionMode === "plan" &&
      !isThreadWorking(thread))
  )
    return "decisions";
  if (resolveThreadConnectionStatus(thread) === "offline") return "blocked";
  if (isThreadWorking(thread)) return "working";
  switch (thread.latestRun?.status) {
    case "failed":
    case "interrupted":
      return "blocked";
    case "completed":
      return "results";
    default:
      return null;
  }
}

export function coordinatorReport(
  projection: OrchestrationV2ThreadProjection,
  runId: RunId | null,
) {
  const requests = derivePendingThreadRequests(projection);
  const question = requests.userInputs[0]?.questions[0]?.question;
  const approval = requests.approvals[0];
  const ask = projection.messages.findLast(
    (message) =>
      message.role === "user" &&
      message.createdBy === "user" &&
      !message.senderThreadId &&
      !message.linkedSender &&
      !message.notification &&
      !message.delegatedCompletion &&
      !message.workflowScript &&
      !message.idleCompaction &&
      !message.scheduledTaskId,
  );
  const latest = projection.turnItems.findLast(
    (item) =>
      item.runId === runId && item.type === "assistant_message" && item.text.trim().length > 0,
  );
  const plan = projection.plans.findLast(
    (item) => item.runId === runId && item.status !== "superseded",
  );
  const steps = plan?.kind === "todo_list" ? plan.steps : [];
  const active = steps.find((step) => step.status === "running");
  // A completion can start a new run while the worker still belongs to the one that delegated it.
  const taskRuns = new Set([runId]);
  for (const message of projection.messages) {
    if (message.runId === runId && message.delegatedCompletion) {
      taskRuns.add(message.delegatedCompletion.parentRunId);
    }
  }
  const tasks = projection.subagents.filter(
    (agent) =>
      taskRuns.has(agent.runId) ||
      agent.status === "pending" ||
      agent.status === "running" ||
      agent.status === "waiting",
  );
  return {
    question,
    approval: approval?.detail ?? approval?.reason,
    ask: ask?.text,
    update: latest?.type === "assistant_message" ? latest.text : undefined,
    proposedPlan: plan?.kind === "proposed_plan" ? plan.markdown : undefined,
    step: active?.text,
    completedSteps: steps.filter((step) => step.status === "completed").length,
    totalSteps: steps.length,
    completedTasks: tasks.filter((task) => task.status === "completed").length,
    failedTasks: tasks.filter((task) => task.status === "failed" || task.status === "interrupted")
      .length,
    totalTasks: tasks.length,
  };
}
