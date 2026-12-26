import {
  isDeliveredProviderTurn,
  latestProviderTurnForAttempt,
  type NodeId,
  type RunId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2RestartCancelledBackgroundWork,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import { subagentHoldsCompletion } from "@t3tools/provider-core/server/subagentProjection";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";
import type { ProjectionRuntimeRecoveryState } from "./ProjectionStore.ts";
import { latestRootProviderFailure, runRanAfter } from "@t3tools/shared/orchestrationV2ThreadError";

type Work = OrchestrationV2RestartCancelledBackgroundWork;
type Attempt = Pick<OrchestrationV2RunAttempt, "id" | "runId">;

const MAX_LABEL_LENGTH = 160;

function compactLabel(value: unknown, maxLength = MAX_LABEL_LENGTH): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.replaceAll(/\s+/g, " ").trim();
  if (text.length === 0) return undefined;
  if (text.length <= maxLength) return text;
  // Half an emoji serializes to a lone surrogate escape, which provider JSON parsers reject.
  const last = text.charCodeAt(maxLength - 2);
  const end = last >= 0xd800 && last <= 0xdbff ? maxLength - 2 : maxLength - 1;
  return `${text.slice(0, end)}…`;
}

/** A bounded label that keeps its id suffix whole whenever it fits. */
function labelWithId(name: unknown, fallback: string, suffix: string): string {
  const budget = MAX_LABEL_LENGTH - suffix.length;
  if (budget < 2) return compactLabel(`${fallback}${suffix}`) ?? fallback;
  return `${compactLabel(name, budget) ?? compactLabel(fallback, budget)}${suffix}`;
}

/** resumeId overrides the item id for native resume, such as Codex's child provider-thread id. */
export function cancelledTurnItemWork(
  item: OrchestrationV2TurnItem,
  resumeId?: string,
): Work | undefined {
  const owner = item.runId === null ? {} : { runId: item.runId };
  switch (item.type) {
    case "subagent": {
      const nativeId =
        item.origin === "provider_native" ? (resumeId ?? item.nativeItemRef?.nativeId) : undefined;
      return {
        kind: "subagent",
        label: labelWithId(
          compactLabel(item.title) === undefined ? item.prompt : item.title,
          "subagent",
          nativeId == null
            ? ""
            : item.nativeItemRef?.driver === "claudeAgent"
              ? ` (id ${nativeId}; resume it with SendMessage to '${nativeId}')`
              : ` (id ${nativeId})`,
        ),
        id: item.id,
        ...owner,
      };
    }
    case "command_execution":
      return {
        kind: item.monitor === true ? "monitor" : "shell",
        label: compactLabel(item.input) ?? compactLabel(item.title) ?? "background command",
        id: item.id,
        ...(item.completionWake === "always" ? { awaited: true as const } : {}),
        ...owner,
      };
    case "dynamic_tool": {
      const monitor =
        item.input !== null &&
        typeof item.input === "object" &&
        Reflect.get(item.input, "persistent") === true;
      return {
        kind: monitor ? "monitor" : "task",
        label: compactLabel(item.title) ?? compactLabel(item.toolName) ?? "background tool",
        id: item.id,
        ...owner,
      };
    }
    default:
      return undefined;
  }
}

/** Returns the awaiting provider thread; native subagents can run on children while their launching turn awaits them. */
export function awaitingProviderThreadId(
  item: OrchestrationV2TurnItem,
  runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "providerThreadId">>,
): OrchestrationV2Run["providerThreadId"] | undefined {
  const runProviderThreadId = runs.find((run) => run.id === item.runId)?.providerThreadId;
  return item.type === "subagent" && item.origin === "provider_native"
    ? (runProviderThreadId ?? item.providerThreadId)
    : (item.providerThreadId ?? runProviderThreadId);
}

function restartWorkKind(task: OrchestrationV2PendingBackgroundTask): Work["kind"] {
  switch (task.kind) {
    case "command":
      return "shell";
    case "subagent":
      return "subagent";
    case "monitor":
      return "monitor";
    case "background_task":
      return "task";
    default:
      task satisfies never;
      return "task";
  }
}

export function cancelledRosterTaskWork(task: OrchestrationV2PendingBackgroundTask): Work {
  const owner = task.runId === undefined ? {} : { runId: task.runId };
  if (task.parentTaskId !== undefined) {
    return {
      kind: "subagent",
      label: labelWithId(task.description, "background task", ` (subagent ${task.parentTaskId})`),
      id: task.parentTaskId,
      ...owner,
    };
  }
  const kind = restartWorkKind(task);
  const description = compactLabel(task.description);
  return {
    kind,
    label:
      compactLabel(
        description === undefined ? task.taskId : `${description} (id ${task.taskId})`,
      ) ?? "background task",
    id: task.taskId,
    ...(task.awaited === true ? { awaited: true as const } : {}),
    ...owner,
  };
}

const MAX_NOTE_ENTRIES = 10;

/** Why background work stopped: a T3 server restart, or the provider process exiting under a live server. */
export type BackgroundWorkLossCause = "server_restart" | "provider_exit";

/** Bounds entries and labels to protect the context budget. */
export function restartCancelledBackgroundWorkNote(
  work: ReadonlyArray<Work>,
  cause: BackgroundWorkLossCause = "server_restart",
): string {
  const omitted = work.length - MAX_NOTE_ENTRIES;
  const fate = work.some((entry) => entry.mayHaveFinished)
    ? "a report about this background work was lost. Each of these may have finished. None will report back on its own, so check for its result before you resume or restart it"
    : "this background work was cancelled before it finished. It will not report back on its own, so resume or restart what you still need and wait for its result";
  return [
    `Note: ${cause === "provider_exit" ? "the agent runtime process exited" : "the T3 server restarted"}, and ${fate}:`,
    ...work.slice(0, MAX_NOTE_ENTRIES).map((entry) => `- ${entry.kind}: ${entry.label}`),
    ...(omitted > 0 ? [`- and ${omitted} more`] : []),
  ].join("\n");
}

/** The run's delegated tasks may include ones a Stop interrupted. */
export function cohortWasStopped(run: Pick<OrchestrationV2Run, "delegatedCompletion">): boolean {
  return (
    run.delegatedCompletion?.disposition === "stopped" ||
    run.delegatedCompletion?.reopenedAfterStop === true
  );
}

/**
 * Delegated tasks a Stop on this provider thread interrupted, until a turn requested after they
 * ended completes. A run's turn start reads tasks after its request, but can record startedAt
 * later. A fresh context starts a new provider thread, so it never inherits the note.
 */
export function pendingStoppedDelegatedTasks(input: {
  readonly providerThreadId: OrchestrationV2Run["providerThreadId"];
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly providerTurns: ReadonlyArray<Pick<ProviderTurnState, "runAttemptId" | "status">>;
  readonly attempts: ReadonlyArray<Attempt>;
  readonly subagents: ReadonlyArray<OrchestrationV2Subagent>;
  readonly compactionMessageIds: ReadonlySet<string>;
}): ReadonlyArray<OrchestrationV2Subagent> {
  const stoppedRunIds = new Set(
    input.runs
      .filter((run) => run.providerThreadId === input.providerThreadId && cohortWasStopped(run))
      .map((run) => run.id),
  );
  if (stoppedRunIds.size === 0) return [];
  const completedAttemptIds = new Set(
    input.providerTurns
      .filter((turn) => turn.status === "completed")
      .map((turn) => turn.runAttemptId),
  );
  const completedRunIds = new Set<OrchestrationV2Run["id"]>();
  for (const attempt of input.attempts) {
    if (completedAttemptIds.has(attempt.id)) completedRunIds.add(attempt.runId);
  }
  let lastToldRequest = Number.NEGATIVE_INFINITY;
  for (const run of input.runs) {
    if (
      run.providerThreadId === input.providerThreadId &&
      !input.compactionMessageIds.has(run.userMessageId) &&
      completedRunIds.has(run.id)
    ) {
      lastToldRequest = Math.max(lastToldRequest, DateTime.toEpochMillis(run.requestedAt));
    }
  }
  return input.subagents.filter(
    (task) =>
      task.origin === "app_owned" &&
      task.runId !== null &&
      stoppedRunIds.has(task.runId) &&
      task.status === "interrupted" &&
      task.cancelledRunId === undefined &&
      task.completionDelivery?.state === "disposed" &&
      task.completedAt !== null &&
      lastToldRequest <= DateTime.toEpochMillis(task.completedAt),
  );
}

export function stoppedDelegatedTasksNote(tasks: ReadonlyArray<OrchestrationV2Subagent>): string {
  const omitted = tasks.length - MAX_NOTE_ENTRIES;
  return [
    "Note: Stop on this thread also stopped these delegated tasks before they finished. They will not report back on their own, so check them with task_status and start again what you still need:",
    ...tasks
      .slice(0, MAX_NOTE_ENTRIES)
      .map(
        (task) =>
          `- ${labelWithId(
            compactLabel(task.title) === undefined ? task.prompt : task.title,
            "delegated task",
            ` (task ${task.id})`,
          )}`,
      ),
    ...(omitted > 0 ? [`- and ${omitted} more`] : []),
  ].join("\n");
}

type ProviderTurnState = Pick<
  OrchestrationV2ProviderTurn,
  "runAttemptId" | "providerThreadId" | "status" | "promptDropped"
>;

export function restartContinuationBlocked(
  projection: Pick<
    ProjectionRuntimeRecoveryState,
    "thread" | "runtimeRequests" | "providerTurns" | "turnItems"
  >,
  source: OrchestrationV2Run,
  now: DateTime.Utc,
  settled: boolean,
): boolean {
  const { thread } = projection;
  if (
    thread.archivedAt !== null ||
    thread.deletedAt !== null ||
    (thread.snoozedUntil != null && DateTime.isGreaterThan(thread.snoozedUntil, now))
  )
    return true;
  const turn = latestProviderTurnForAttempt(projection.providerTurns, source.activeAttemptId);
  if (
    !settled &&
    turn !== undefined &&
    isDeliveredProviderTurn(turn) &&
    (turn.status === "completed" || turn.status === "failed" || turn.status === "interrupted")
  )
    return true;
  const waitingRequest = projection.runtimeRequests.some(
    (request) =>
      request.kind !== "dynamic_tool_call" &&
      request.kind !== "auth_refresh" &&
      request.responseCapability.type !== "message" &&
      (request.status === "pending" ||
        ((request.status === "expired" || request.status === "cancelled") &&
          request.responseCapability.type === "not_resumable" &&
          turn !== undefined &&
          turn.id === request.providerTurnId)),
  );
  if (waitingRequest) return true;
  return projection.turnItems.some(
    (item) =>
      item.type === "secret_request" &&
      item.runId === source.id &&
      (item.secretStatus === "pending" ||
        (item.secretStatus === "cancelled" &&
          item.completedAt !== null &&
          source.completedAt !== null &&
          DateTime.Equivalence(item.completedAt, source.completedAt))),
  );
}

export function isRestartNoteSource(
  source: Pick<OrchestrationV2Run, "status" | "activeAttemptId" | "restartCancelledBackgroundWork">,
  providerTurns: ReadonlyArray<Pick<ProviderTurnState, "runAttemptId" | "status">>,
): boolean {
  return isNoteSource(source, (status) =>
    providerTurns.some(
      (turn) => turn.runAttemptId === source.activeAttemptId && turn.status === status,
    ),
  );
}

function isNoteSource(
  source: Pick<OrchestrationV2Run, "status" | "activeAttemptId" | "restartCancelledBackgroundWork">,
  hasTurn: (status: "completed" | "cancelled") => boolean,
): boolean {
  return (
    (source.restartCancelledBackgroundWork?.length ?? 0) > 0 &&
    // A restart can cancel a waiting run or cut a new prompt before its first provider turn.
    (source.status === "completed" ||
      source.status === "waiting" ||
      (source.status === "cancelled" && source.activeAttemptId !== null && hasTurn("completed"))) &&
    !hasTurn("cancelled")
  );
}

/**
 * Matches the Working-section hold: a shell or monitor wakes it only when the agent said it
 * waits on it. Most are dev servers and their watchdogs, so their note waits for the next
 * user message.
 */
export function isAwaitedWork(work: Pick<Work, "kind" | "awaited">): boolean {
  return work.awaited === true || (work.kind !== "shell" && work.kind !== "monitor");
}

/**
 * Lost work is recorded on the latest run, whose continuation restarts it. This tells whether that
 * continuation restarts awaited work of the given runs, so their wait stays open for it.
 */
export function carriesAwaitedWorkOf(
  source: Pick<OrchestrationV2Run, "restartCancelledBackgroundWork">,
  owns: (runId: RunId) => boolean,
): boolean {
  return (source.restartCancelledBackgroundWork ?? []).some(
    (work) => work.runId !== undefined && isAwaitedWork(work) && owns(work.runId),
  );
}

export function runOutcome(
  run: Pick<OrchestrationV2Run, "status" | "restartCancelledBackgroundWork"> & {
    readonly id?: RunId;
  },
  owns = (id: RunId) => run.id === undefined || run.id === id,
): OrchestrationV2Run["status"] {
  // A completed run can carry a restart note solely on behalf of another request.
  return (run.status === "completed" || run.status === "cancelled") &&
    (run.restartCancelledBackgroundWork ?? []).some(
      (work) =>
        isAwaitedWork(work) &&
        (run.status === "cancelled" || work.runId === undefined || owns(work.runId)),
    )
    ? "interrupted"
    : run.status;
}

/** The run whose continuation carries a provider thread's lost background work. */
export function latestStartedRun(
  runs: ReadonlyArray<OrchestrationV2Run>,
  providerThreadId: OrchestrationV2Run["providerThreadId"],
): OrchestrationV2Run | undefined {
  return runs.reduce<OrchestrationV2Run | undefined>(
    (latest, run) =>
      run.providerThreadId === providerThreadId &&
      run.status !== "queued" &&
      run.status !== "rolled_back" &&
      !neverStarted(run) &&
      (latest === undefined || runRanAfter(run, latest))
        ? run
        : latest,
    undefined,
  );
}

/** Unstarted runs have no lost work to continue, except prepared continuations carrying a source run. */
export function neverStarted(
  run: Pick<OrchestrationV2Run, "startedAt" | "restartContinuationOfRunId">,
): boolean {
  return run.startedAt === null && run.restartContinuationOfRunId === undefined;
}

/** Restart-cancelled unstarted runs supersede nothing; user-stopped unstarted runs do. */
export function cancelledBeforeStart(
  run: Pick<OrchestrationV2Run, "status" | "startedAt" | "restartContinuationOfRunId">,
): boolean {
  return run.status === "cancelled" && neverStarted(run);
}

/** A follow-up task's runs: those tagged with it, and the untagged wakes for subagents they started. */
export function delegatedTaskRuns(
  projection: {
    readonly runs: ReadonlyArray<OrchestrationV2Run>;
    readonly messages: ReadonlyArray<
      Pick<OrchestrationV2ConversationMessage, "runId" | "delegatedCompletion">
    >;
  },
  taskId: NodeId,
): ReadonlyArray<OrchestrationV2Run> {
  const owned = new Set(
    projection.runs.filter((run) => run.delegatedTaskId === taskId).map((run) => run.id),
  );
  const untagged = new Set(
    projection.runs.filter((run) => run.delegatedTaskId === undefined).map((run) => run.id),
  );
  for (let grew = owned.size > 0; grew;) {
    grew = false;
    for (const { runId, delegatedCompletion } of projection.messages) {
      if (
        runId === null ||
        !untagged.has(runId) ||
        owned.has(runId) ||
        delegatedCompletion === undefined ||
        !owned.has(delegatedCompletion.parentRunId)
      )
        continue;
      owned.add(runId);
      grew = true;
    }
  }
  return projection.runs.filter((run) => owned.has(run.id));
}

/**
 * A follow-up task's runs still owe a subagent they started its result, or still await
 * background work they started, as the original task waits on both.
 */
export function delegatedTaskAwaitsWork(
  runs: ReadonlyArray<OrchestrationV2Run>,
  child: {
    readonly subagents: ReadonlyArray<
      Pick<OrchestrationV2Subagent, "runId" | "status" | "completionDelivery">
    >;
    readonly providerThreads: ReadonlyArray<
      Pick<OrchestrationV2ProviderThread, "pendingBackgroundTasks">
    >;
  },
): boolean {
  const runIds = new Set<string | null>(runs.map((run) => run.id));
  return (
    child.subagents.some((task) => runIds.has(task.runId) && subagentHoldsCompletion(task)) ||
    child.providerThreads.some((thread) =>
      backgroundWorkHoldsCompletion(
        (thread.pendingBackgroundTasks ?? []).filter(
          (task) => task.runId !== undefined && runIds.has(task.runId),
        ),
      ),
    )
  );
}

/**
 * A follow-up task's latest run, passing over queued work it no longer waits on, as the original
 * task does. A held answer to its question is still its next work; a cancelled task passes no
 * messages, as it waits for none.
 */
export function delegatedTaskResultRun(
  runs: ReadonlyArray<OrchestrationV2Run>,
  messages: ReadonlyArray<Pick<OrchestrationV2ConversationMessage, "id" | "runId">>,
): OrchestrationV2Run | undefined {
  const answerRunIds = new Set(
    messages.flatMap((message) => (message.id.startsWith("async-answer:") ? [message.runId] : [])),
  );
  const taskRuns = runs.toSorted((a, b) => b.ordinal - a.ordinal);
  const awaited = taskRuns.filter(
    (run) =>
      !cancelledBeforeStart(run) &&
      !(run.status === "queued" && run.queueHeld === true && !answerRunIds.has(run.id)),
  );
  // Executing work reports the task's state; a reordered queue can finish a newer run before an older one.
  const executing = awaited.find((run) =>
    ["preparing", "starting", "running", "waiting"].includes(run.status),
  );
  return executing ?? awaited.find((run) => run.status === "queued") ?? awaited[0] ?? taskRuns[0];
}

// One restart turn can recover several follow-ups. Its own task receives the answer.
// Older owners still wait through recovery, then need a report of their own.
export function followUpOutcome(
  child: Pick<
    OrchestrationV2ThreadProjection,
    "runs" | "messages" | "subagents" | "providerThreads"
  >,
  runs: ReadonlyArray<OrchestrationV2Run>,
  result: OrchestrationV2Run,
): OrchestrationV2Run["status"] {
  if (runs.length === 0) return runOutcome(result, () => true);
  const ids = new Set(runs.map((run) => run.id));
  const status = runOutcome(result, (id) => ids.has(id));
  if (status !== "completed") return status;
  let lost = false;
  for (const source of child.runs) {
    if (!carriesAwaitedWorkOf(source, (id) => ids.has(id)) || !runRanAfter(source, result))
      continue;
    lost = true;
    const recovery = restartContinuations(child.runs, source).at(-1);
    if (recovery === undefined) continue;
    const group =
      recovery.delegatedTaskId === undefined
        ? [recovery]
        : delegatedTaskRuns(child, recovery.delegatedTaskId);
    const latest = delegatedTaskResultRun(group, child.messages) ?? recovery;
    if (
      delegatedTaskTerminalStatus(latest.status) === null ||
      delegatedTaskAwaitsWork(group, child)
    )
      return "waiting";
  }
  return lost ? "interrupted" : status;
}

export function delegatedTaskTerminalStatus(
  status: OrchestrationV2Run["status"],
): OrchestrationV2Subagent["status"] | null {
  switch (status) {
    case "completed":
    case "failed":
    case "cancelled":
    case "interrupted":
      return status;
    case "rolled_back":
      return "cancelled";
    case "preparing":
    case "queued":
    case "starting":
    case "running":
    case "waiting":
      return null;
  }
}

/** The provider never accepted this continuation's prompt, so starting it again repeats nothing. */
export function continuationFailedBeforePrompt(
  run: Pick<OrchestrationV2Run, "status" | "activeAttemptId" | "restartContinuationOfRunId">,
  providerTurns: ReadonlyArray<Pick<ProviderTurnState, "runAttemptId" | "promptDropped">>,
): boolean {
  return (
    run.status === "failed" &&
    run.restartContinuationOfRunId !== undefined &&
    !providerTurns.some(
      (turn) => turn.runAttemptId === run.activeAttemptId && isDeliveredProviderTurn(turn),
    )
  );
}

const CONTINUATION_START_RETRY_DELAYS_MS = [60_000, 180_000];

/** Backoff before restarting a continuation that failed to start, or undefined to let it fail. */
export function continuationStartRetryDelayMs(
  run: OrchestrationV2Run,
  projection: {
    readonly runs: ReadonlyArray<OrchestrationV2Run>;
    readonly providerTurns: ReadonlyArray<
      Pick<ProviderTurnState, "runAttemptId" | "promptDropped">
    >;
    readonly turnItems: Parameters<typeof latestRootProviderFailure>[1];
  },
): number | undefined {
  if (!continuationFailedBeforePrompt(run, projection.providerTurns)) return;
  // These fail the same way however often they start.
  const failureClass = latestRootProviderFailure(run, projection.turnItems)?.class;
  if (
    failureClass === "usage_limit" ||
    failureClass === "permission_error" ||
    failureClass === "validation_error"
  )
    return;
  let failedStarts = 0;
  for (
    let current: OrchestrationV2Run | undefined = run;
    current !== undefined && continuationFailedBeforePrompt(current, projection.providerTurns);
    current = projection.runs.find(
      (candidate) => candidate.id === current?.restartContinuationOfRunId,
    )
  )
    failedStarts += 1;
  return CONTINUATION_START_RETRY_DELAYS_MS[failedStarts - 1];
}

/** When a later, unrelated run carries the note, report for the latest owner of the
 * lost work. A prompt cut mid-turn or awaiting its own work retains the report. */
export function otherRestartReportOwners(
  source: OrchestrationV2Run,
  providerTurns: ReadonlyArray<Pick<ProviderTurnState, "runAttemptId" | "status">>,
) {
  if (!isRestartNoteSource(source, providerTurns)) return [];
  const ids = (source.restartCancelledBackgroundWork ?? [])
    .filter(isAwaitedWork)
    .map((work) => work.runId ?? source.id);
  return ids.includes(source.id) ? [] : ids;
}

export function restartContinuations(
  runs: ReadonlyArray<OrchestrationV2Run>,
  run: OrchestrationV2Run,
  ownerOf: (source: RunId) => RunId = (id) => id,
): OrchestrationV2Run[] {
  const continuations: OrchestrationV2Run[] = [];
  let current = run;
  for (let hops = 0; hops < runs.length; hops++) {
    const next = runs.find((candidate) => {
      const source = candidate.restartContinuationOfRunId;
      return source !== undefined && ownerOf(source) === current.id;
    });
    if (next === undefined) break;
    continuations.push(next);
    current = next;
  }
  return continuations;
}

export function isRestartContinuationSource(
  source: Pick<OrchestrationV2Run, "status" | "activeAttemptId" | "restartCancelledBackgroundWork">,
  providerTurns: ReadonlyArray<Pick<ProviderTurnState, "runAttemptId" | "status">>,
): boolean {
  return isRestartNoteSource(source, providerTurns)
    ? (source.restartCancelledBackgroundWork ?? []).some(isAwaitedWork)
    : source.status === "cancelled";
}

/** Built once per call so long threads are read a bounded number of times, not once per run. */
function continuationLookup(
  runs: ReadonlyArray<OrchestrationV2Run>,
  providerTurns: ReadonlyArray<Pick<ProviderTurnState, "runAttemptId" | "status">>,
  attempts: ReadonlyArray<Attempt>,
) {
  const runsById = new Map<string, OrchestrationV2Run>();
  for (const run of runs) if (!runsById.has(run.id)) runsById.set(run.id, run);
  const completedAttempts = new Set<string | null>();
  const cancelledAttempts = new Set<string | null>();
  for (const turn of providerTurns) {
    if (turn.status === "completed") completedAttempts.add(turn.runAttemptId);
    else if (turn.status === "cancelled") cancelledAttempts.add(turn.runAttemptId);
  }
  const completedRuns = new Set<string>();
  for (const attempt of attempts)
    if (completedAttempts.has(attempt.id)) completedRuns.add(attempt.runId);
  return { runsById, completedAttempts, cancelledAttempts, completedRuns };
}

type ContinuationLookup = ReturnType<typeof continuationLookup>;

/** Running does not prove prompt acceptance; carry continuation notes until a completed turn proves delivery. */
export function restartContinuationNote(
  source: OrchestrationV2Run,
  runs: ReadonlyArray<OrchestrationV2Run>,
  providerTurns: ReadonlyArray<Pick<ProviderTurnState, "runAttemptId" | "status">>,
  attempts: ReadonlyArray<Attempt>,
): { readonly work: ReadonlyArray<Work>; readonly settled: boolean } {
  return continuationNote(source, continuationLookup(runs, providerTurns, attempts));
}

function continuationNote(
  source: OrchestrationV2Run,
  { runsById, completedAttempts, cancelledAttempts, completedRuns }: ContinuationLookup,
): { readonly work: ReadonlyArray<Work>; readonly settled: boolean } {
  let current = source;
  let work = current.restartCancelledBackgroundWork ?? [];
  const visited = new Set([current.id]);
  while (
    current.restartContinuationOfRunId !== undefined &&
    !completedRuns.has(current.id) &&
    !(current.activeAttemptId !== null && completedAttempts.has(current.activeAttemptId))
  ) {
    const previous = runsById.get(current.restartContinuationOfRunId);
    if (previous === undefined || visited.has(previous.id)) break;
    visited.add(previous.id);
    current = previous;
    work = mergeRestartCancelledBackgroundWork(current.restartCancelledBackgroundWork ?? [], work);
  }
  return {
    work,
    settled: isNoteSource(current, (status) =>
      (status === "completed" ? completedAttempts : cancelledAttempts).has(current.activeAttemptId),
    ),
  };
}

export function isRestartNoteContinuation(
  run: Pick<OrchestrationV2Run, "restartContinuationOfRunId">,
  runs: ReadonlyArray<OrchestrationV2Run>,
  providerTurns: ReadonlyArray<Pick<ProviderTurnState, "runAttemptId" | "status">>,
  attempts: ReadonlyArray<Attempt>,
): boolean {
  return (
    run.restartContinuationOfRunId !== undefined &&
    isNoteContinuation(run, continuationLookup(runs, providerTurns, attempts))
  );
}

function isNoteContinuation(
  run: Pick<OrchestrationV2Run, "restartContinuationOfRunId">,
  lookup: ContinuationLookup,
): boolean {
  const source =
    run.restartContinuationOfRunId === undefined
      ? undefined
      : lookup.runsById.get(run.restartContinuationOfRunId);
  return source !== undefined && continuationNote(source, lookup).work.length > 0;
}

/** Derive delivery from later completed turns on the same provider thread, excluding compactions, resumes, and rolled-back runs. */
export function pendingRestartCancelledBackgroundWork(input: {
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly providerTurns: ReadonlyArray<ProviderTurnState>;
  /** Called only when an earlier run on the provider thread carries restart-note work. */
  readonly compactionMessageIds: () => ReadonlySet<string>;
  readonly run: Pick<
    OrchestrationV2Run,
    | "id"
    | "ordinal"
    | "completedAt"
    | "userMessageId"
    | "providerThreadId"
    | "restartContinuationOfRunId"
    | "activeAttemptId"
  >;

  readonly attempts: ReadonlyArray<Attempt>;
}): ReadonlyArray<Work> {
  if (input.run.providerThreadId === null || input.run.restartContinuationOfRunId !== undefined)
    return [];
  const providerThreadId = input.run.providerThreadId;
  const sameThread = input.runs.filter((run) => run.providerThreadId === providerThreadId);
  const sources = sameThread.filter(
    (source) =>
      (source.restartCancelledBackgroundWork?.length ?? 0) > 0 && runRanAfter(input.run, source),
  );
  // Threads whose server never restarted carry no notes; skip every other lookup for them.
  if (sources.length === 0) return [];
  const compactionMessageIds = input.compactionMessageIds();
  const isCompaction = (run: typeof input.run) => compactionMessageIds.has(run.userMessageId);
  if (isCompaction(input.run)) return [];
  const deliveredAttemptIds = new Set(
    input.providerTurns
      .filter((turn) => turn.providerThreadId === providerThreadId && turn.status === "completed")
      .map((turn) => turn.runAttemptId),
  );
  // Earlier attempts may already have delivered the note; a steer's replacement attempt must not repeat it.
  const alreadyDelivered = input.attempts.some(
    (attempt) =>
      attempt.runId === input.run.id &&
      attempt.id !== input.run.activeAttemptId &&
      deliveredAttemptIds.has(attempt.id),
  );
  if (alreadyDelivered) return [];
  const deliveredRunIds = new Set<string>();
  for (const attempt of input.attempts)
    if (deliveredAttemptIds.has(attempt.id)) deliveredRunIds.add(attempt.runId);
  let lookup: ContinuationLookup | undefined;
  // runRanAfter is a total order, so a source precedes some prompted run iff it precedes the latest one.
  let latestPrompted: OrchestrationV2Run | undefined;
  for (const candidate of sameThread) {
    if (
      candidate.id !== input.run.id &&
      candidate.activeAttemptId !== null &&
      candidate.status !== "rolled_back" &&
      (deliveredAttemptIds.has(candidate.activeAttemptId) || deliveredRunIds.has(candidate.id)) &&
      !isCompaction(candidate) &&
      (candidate.restartContinuationOfRunId === undefined ||
        isNoteContinuation(
          candidate,
          (lookup ??= continuationLookup(input.runs, input.providerTurns, input.attempts)),
        )) &&
      (latestPrompted === undefined || runRanAfter(candidate, latestPrompted))
    )
      latestPrompted = candidate;
  }
  return sources
    .filter((source) => latestPrompted === undefined || !runRanAfter(latestPrompted, source))
    .reduce<ReadonlyArray<Work>>(
      (work, source) =>
        mergeRestartCancelledBackgroundWork(work, source.restartCancelledBackgroundWork ?? []),
      [],
    );
}

export function mergeRestartCancelledBackgroundWork(
  current: ReadonlyArray<Work>,
  added: ReadonlyArray<Work>,
): ReadonlyArray<Work> {
  const identity = (entry: Work) => entry.id ?? `${entry.kind}\u0000${entry.label}`;
  const seen = new Set(current.map(identity));
  const merged = [...current];
  for (const entry of added) {
    const key = identity(entry);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(entry);
  }
  return merged;
}
