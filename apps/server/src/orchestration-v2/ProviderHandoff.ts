import {
  isOrchestrationV2WorkActive,
  isProviderNativeSubagentThread,
  type ProviderSessionId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type { ProjectionRuntimeRecoveryState } from "./ProjectionStore.ts";

export interface HandoffTurn extends ProviderAdapter.RunningProviderTurn {
  readonly sessionId: ProviderSessionId;
  readonly session: ProjectionRuntimeRecoveryState["providerSessions"][number];
  readonly run: ProjectionRuntimeRecoveryState["runs"][number];
}

/** A session may serve several threads. Every running root must have a unique, accepted native turn. */
export function handoffTurn(projection: ProjectionRuntimeRecoveryState): HandoffTurn | undefined {
  const { thread } = projection;
  if (
    thread.deletedAt !== null ||
    thread.archivedAt !== null ||
    thread.snoozedUntil != null ||
    thread.settledAt != null ||
    isProviderNativeSubagentThread(thread) ||
    projection.runtimeRequests.some(
      (request) =>
        request.status === "pending" &&
        request.kind !== "user_input" &&
        request.kind !== "command" &&
        request.kind !== "file-change" &&
        request.kind !== "permission",
    ) ||
    projection.subagents.some(
      (task) => isOrchestrationV2WorkActive(task.status) && task.origin !== "app_owned",
    )
  )
    return;
  const active = projection.runs.filter(
    (run) =>
      run.status === "running" ||
      run.status === "waiting" ||
      run.status === "starting" ||
      run.status === "preparing",
  );
  const [run] = active;
  if (
    !run ||
    active.length !== 1 ||
    run.status !== "running" ||
    run.activeAttemptId === null ||
    projection.turnItems.some(
      (item) => item.runId === run.id && item.type === "run_interrupt_request",
    )
  )
    return;
  const attempt = projection.attempts.find(
    (candidate) => candidate.id === run.activeAttemptId && candidate.runId === run.id,
  );
  const providerThread = projection.providerThreads.find(
    (candidate) => candidate.id === run.providerThreadId,
  );
  const session = projection.providerSessions.find(
    (candidate) => candidate.id === providerThread?.providerSessionId,
  );
  if (
    !attempt ||
    attempt.status !== "running" ||
    !providerThread ||
    providerThread.appThreadId !== thread.id ||
    !providerThread.providerSessionId ||
    providerThread.providerInstanceId !== run.providerInstanceId ||
    !providerThread.nativeThreadRef?.nativeId ||
    providerThread.nativeThreadRef.driver !== providerThread.driver ||
    attempt.nativeThreadId !== providerThread.nativeThreadRef.nativeId ||
    !session ||
    session.providerInstanceId !== run.providerInstanceId ||
    session.driver !== providerThread.driver ||
    session.status === "stopped" ||
    session.status === "error"
  )
    return;
  const turns = projection.providerTurns.filter((turn) => turn.status === "running");
  const [providerTurn] = turns;
  if (
    !providerTurn ||
    turns.length !== 1 ||
    providerTurn.providerThreadId !== providerThread.id ||
    providerTurn.runAttemptId !== attempt.id ||
    providerTurn.nodeId !== run.rootNodeId ||
    !providerTurn.nativeTurnRef?.nativeId ||
    providerTurn.nativeTurnRef.driver !== providerThread.driver
  )
    return;
  const commands = new Set<string>();
  for (const item of projection.turnItems) {
    if (item.type !== "command_execution" || !isOrchestrationV2WorkActive(item.status)) continue;
    const native = item.nativeItemRef;
    if (
      item.status !== "running" ||
      item.threadId !== thread.id ||
      item.runId !== run.id ||
      item.providerThreadId !== providerThread.id ||
      item.providerTurnId !== providerTurn.id ||
      !native?.nativeId ||
      native.driver !== providerThread.driver ||
      commands.has(native.nativeId)
    )
      return;
    commands.add(native.nativeId);
  }
  const requests = projection.runtimeRequests.filter(
    (request) => request.status === "pending" && request.responseCapability.type === "live",
  );
  if (
    requests.some(
      (request) =>
        request.providerTurnId !== providerTurn.id ||
        !request.nativeRequestRef?.nativeId ||
        request.nativeRequestRef.driver !== providerThread.driver ||
        request.responseCapability.type !== "live" ||
        request.responseCapability.providerSessionId !== providerThread.providerSessionId,
    )
  )
    return;
  return {
    runningCommandIds: [...commands].sort(),
    requests,
    run,
    threadId: thread.id,
    runId: run.id,
    providerThread,
    providerTurn,
    session,
    sessionId: session.id,
  };
}
