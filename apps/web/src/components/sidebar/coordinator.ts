import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import { resolveActiveThreadRun } from "@t3tools/client-runtime/state/thread-workflows";
import { derivePendingThreadRequests } from "@t3tools/client-runtime/state/thread-requests";
import {
  resolveThreadConnectionStatus,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import type { OrchestrationV2ThreadProjection, RunId } from "@t3tools/contracts";

export function coordinatorStatus(thread: EnvironmentThreadShell) {
  if (thread.hasPendingApprovals || thread.pendingSubagentRequest === "approval") return "approval";
  if (thread.hasPendingUserInput || thread.pendingSubagentRequest === "user_input")
    return "question";
  if ((thread.pendingGuestMessageCount ?? 0) > 0) return "guest";
  const working = isThreadWorking(thread);
  if (thread.hasActionableProposedPlan && thread.interactionMode === "plan" && !working)
    return "plan";
  if (resolveThreadConnectionStatus(thread) === "offline") return "offline";
  if (working) return "working";
  switch (thread.latestRun?.status) {
    case "failed":
    case "interrupted":
    case "completed":
      return thread.latestRun.status;
    default:
      return null;
  }
}

export function coordinatorSection(status: ReturnType<typeof coordinatorStatus>) {
  switch (status) {
    case "approval":
    case "question":
    case "guest":
    case "plan":
      return "decisions";
    case "offline":
    case "failed":
    case "interrupted":
      return "blocked";
    case "working":
      return "working";
    case "completed":
      return "results";
    case null:
      return null;
  }
}

export function coordinatorReport(
  projection: OrchestrationV2ThreadProjection,
  latestRunId: RunId | null,
) {
  const runId = resolveActiveThreadRun(projection)?.id ?? latestRunId;
  const undelivered = new Set(
    projection.runs
      .filter(
        (run) => run.status === "queued" || (run.status === "cancelled" && run.startedAt === null),
      )
      .map((run) => run.userMessageId),
  );
  const requests = derivePendingThreadRequests(projection);
  const question = requests.userInputs[0]?.questions[0]?.question;
  const approval = requests.approvals[0];
  const ask = projection.messages.findLast(
    (message) =>
      message.role === "user" &&
      message.createdBy === "user" &&
      !undelivered.has(message.id) &&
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
    (item) => item.runId === runId && item.kind === "todo_list" && item.status !== "superseded",
  );
  const proposal = projection.plans.findLast(
    (item) => item.kind === "proposed_plan" && item.status === "active",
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
    proposedPlan: proposal?.kind === "proposed_plan" ? proposal.markdown : undefined,
    step: active?.text,
    completedSteps: steps.filter((step) => step.status === "completed").length,
    totalSteps: steps.length,
    completedTasks: tasks.filter((task) => task.status === "completed").length,
    failedTasks: tasks.filter((task) => task.status === "failed" || task.status === "interrupted")
      .length,
    totalTasks: tasks.length,
  };
}
