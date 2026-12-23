import {
  isOrchestrationV2WorkActive,
  isProviderNativeSubagentThread,
  type ProviderSessionId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type { ProjectionRecords, ProjectionRuntimeRecoveryState } from "./ProjectionStore.ts";

export interface HandoffTurn extends ProviderAdapter.RunningProviderTurn {
  readonly sessionId: ProviderSessionId;
  readonly session: ProjectionRuntimeRecoveryState["providerSessions"][number];
  readonly run: ProjectionRuntimeRecoveryState["runs"][number];
}

const isActiveRun = ({ status }: { readonly status: string }) =>
  status === "running" || status === "waiting" || status === "starting" || status === "preparing";
const isLiveSession = (session: { readonly status: string }) =>
  session.status !== "stopped" && session.status !== "error";

const isNativeWork = (task: ProjectionRuntimeRecoveryState["subagents"][number]) =>
  task.origin === "provider_native" && isOrchestrationV2WorkActive(task.status);

/**
 * The last run of an idle session that still has work, or undefined if the thread is busy or more
 * than one session has work.
 */
export function idleHandoffRun(projection: ProjectionRuntimeRecoveryState) {
  const { thread, runs, providerThreads, subagents } = projection;
  if (
    thread.deletedAt !== null ||
    thread.archivedAt !== null ||
    isProviderNativeSubagentThread(thread) ||
    runs.some(isActiveRun)
  )
    return;
  // Claude's task list can leave out a subagent whose own thread still shows it running.
  const launchers = new Set(subagents.filter(isNativeWork).map((task) => task.runId));
  const launchedOn = new Set(
    runs.filter((run) => launchers.has(run.id)).map((run) => run.providerThreadId),
  );
  const [providerThread, ...others] = providerThreads.filter(
    (candidate) =>
      candidate.appThreadId === thread.id &&
      candidate.ownerNodeId === null &&
      ((candidate.pendingBackgroundTasks?.length ?? 0) > 0 || launchedOn.has(candidate.id)),
  );
  if (!providerThread || others.length > 0) return;
  return runs
    .filter(
      (candidate) =>
        candidate.status !== "queued" &&
        candidate.startedAt !== null &&
        candidate.providerThreadId === providerThread.id,
    )
    .reduce<(typeof runs)[number] | undefined>(
      (latest, candidate) => (latest && latest.ordinal > candidate.ordinal ? latest : candidate),
      undefined,
    );
}

/** An ended run on its live session, with the turn it ran. */
export function endedHandoff(
  { providerThreads, providerSessions }: ProjectionRuntimeRecoveryState,
  run: ProjectionRuntimeRecoveryState["runs"][number],
  { attempts, providerTurns }: ProjectionRecords<"attempts" | "providerTurns">,
): HandoffTurn | undefined {
  const providerThread = providerThreads.find((candidate) => candidate.id === run.providerThreadId);
  const session = providerSessions.find(
    (candidate) => candidate.id === providerThread?.providerSessionId,
  );
  const attempt = attempts.find((candidate) => candidate.id === run.activeAttemptId);
  const providerTurn = providerTurns.find((turn) => turn.runAttemptId === attempt?.id);
  if (!providerThread || !session || !isLiveSession(session) || !attempt || !providerTurn) return;
  return {
    settled: true,
    requests: [],
    run,
    threadId: run.threadId,
    runId: run.id,
    providerThread,
    providerTurn,
    session,
    sessionId: session.id,
  };
}

/**
 * A session may serve several threads. Every running root must have a unique, accepted native turn.
 * `preserving` sessions account for their own subagents and background commands.
 */
export function handoffTurn(
  projection: ProjectionRuntimeRecoveryState,
  preserving: ReadonlySet<ProviderSessionId> = new Set(),
): HandoffTurn | undefined {
  const { thread } = projection;
  if (
    thread.deletedAt !== null ||
    thread.archivedAt !== null ||
    thread.settledAt != null ||
    isProviderNativeSubagentThread(thread) ||
    projection.runtimeRequests.some(
      (request) =>
        request.status === "pending" &&
        request.kind !== "user_input" &&
        request.kind !== "command" &&
        request.kind !== "file-change" &&
        request.kind !== "permission",
    )
  )
    return;
  const active = projection.runs.filter(isActiveRun);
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
  const preserved = session !== undefined && preserving.has(session.id);
  // Recovery never continues a snoozed thread, so its turn moves wherever the session allows it.
  if (!preserved && thread.snoozedUntil != null) return;
  if (
    !attempt ||
    attempt.status !== "running" ||
    !providerThread ||
    providerThread.appThreadId !== thread.id ||
    !providerThread.providerSessionId ||
    providerThread.providerInstanceId !== run.providerInstanceId ||
    !providerThread.nativeThreadRef?.nativeId ||
    providerThread.nativeThreadRef.driver !== providerThread.driver ||
    // Claude can report a new session for a turn that is already running, as after a /clear.
    (!preserved && attempt.nativeThreadId !== providerThread.nativeThreadRef.nativeId) ||
    !session ||
    session.providerInstanceId !== run.providerInstanceId ||
    session.driver !== providerThread.driver ||
    !isLiveSession(session)
  )
    return;
  if (
    preserved
      ? // Recovery leaves the whole thread alone, so another session's lost work would stay open.
        projection.providerThreads.some(
          (candidate) =>
            candidate.providerSessionId !== session.id &&
            (candidate.pendingBackgroundTasks?.length ?? 0) > 0,
        )
      : projection.subagents.some(
          (task) => isOrchestrationV2WorkActive(task.status) && task.origin !== "app_owned",
        )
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
  for (const item of preserved ? [] : projection.turnItems) {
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
