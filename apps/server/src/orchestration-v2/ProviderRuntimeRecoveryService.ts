import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import {
  CommandId,
  isDelegatedAppThread,
  isProviderNativeSubagentThread,
  type OrchestrationV2DomainEvent,
  type ProviderThreadId,
  type RunAttemptId,
  type OrchestrationV2RestartCancelledBackgroundWork,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  isOrchestrationV2WorkActive,
  ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { ServerConfig } from "../config.ts";
import { hostedSessions, retireParkedCodexHost } from "../process/codexHostClient.ts";
import { reserveAll, type RestartHold, type RestartParticipant } from "./RestartAdmission.ts";
import { AgentScope } from "@t3tools/shared/AgentScope";
import {
  answerRestart,
  canMove,
  type RestartAnswer,
  type RestartSession,
} from "./RestartAnswer.ts";
import {
  endedHandoff,
  handoffTurn,
  type HandoffTurn,
  idleHandoffRun,
  isNativeWork,
} from "./ProviderHandoff.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderTurnStartService from "./ProviderTurnStartService.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import { restartContinuationRun, restartStopRequested } from "./RestartContinuation.ts";
import { isBufferedProviderNotification } from "./NotificationMailbox.ts";
import { queuedRunsInDeliveryOrder } from "./QueuedRunOrder.ts";
import { ProviderContinuationRequests } from "@t3tools/provider-core/server/ProviderContinuationRequests";
import {
  endOrphanedNativeSubagent,
  endRunlessRootTurns,
} from "@t3tools/provider-core/server/subagentProjection";
import {
  awaitingProviderThreadId,
  cancelledRosterTaskWork,
  cancelledTurnItemWork,
  mergeRestartCancelledBackgroundWork,
  latestStartedRun,
  neverStarted,
  restartContinuationBlocked,
} from "./RestartBackgroundNote.ts";

export class ProviderRuntimeRecoveryError extends Schema.TaggedError<ProviderRuntimeRecoveryError>()(
  "ProviderRuntimeRecoveryError",
  {
    operation: Schema.Literals(["read-projections", "reconcile", "drain-outbox"]),
    threadId: Schema.optional(ThreadId),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Provider runtime recovery failed during ${this.operation}.`;
  }
}

const isProviderRuntimeRecoveryError = Schema.is(ProviderRuntimeRecoveryError);

const isProjectionReadError = Schema.is(
  Schema.Union([
    ProjectionStore.ProjectionStoreReadError,
    ProjectionStore.ProjectionStoreSetupError,
  ]),
);

function isUnreadableProjection(cause: unknown): boolean {
  while (isProjectionReadError(cause)) {
    cause = cause.cause;
  }
  return Schema.isSchemaError(cause);
}

const MAX_RESENDS = 3;

export interface RestartQuestion {
  /** Work this service doesn't know about, such as terminal programs. */
  readonly otherWork: Effect.Effect<readonly string[]>;
  /** Which agents the next version can take over. Read again at every check. */
  readonly nextAdopts: Effect.Effect<(driver: string) => boolean>;
}

export interface RestartReservation {
  readonly answer: RestartAnswer;
  readonly hold?: RestartHold & { readonly runIds: readonly string[] };
}

export interface ProviderRuntimeRecoverySummary {
  readonly terminalizedRuns: number;
  readonly stoppedSessions: number;
  readonly closedRequests: number;
  readonly retiredEffects: number;
  readonly requeuedEffects: number;
}

export interface ProviderRuntimeReconciliationSummary {
  readonly terminalizedRuns: number;
  readonly stoppedSessions: number;
  readonly closedRequests: number;
  readonly retiredEffects: number;
  readonly requeuedEffects: number;
}

export class ProviderRuntimeRecoveryService extends Context.Service<
  ProviderRuntimeRecoveryService,
  {
    readonly reconcile: (
      trigger: "startup" | "shutdown",
    ) => Effect.Effect<ProviderRuntimeReconciliationSummary, ProviderRuntimeRecoveryError>;
    readonly activateHandoffs: Effect.Effect<void, ProviderRuntimeRecoveryError>;
    readonly reserveRestart?: (runIds: readonly string[]) => Effect.Effect<RestartHold | undefined>;
    /** What a restart would move, wait for and cut. Pauses nothing. */
    readonly answerRestart?: (input: RestartQuestion) => Effect.Effect<RestartAnswer>;
    /** Reserves everything the answer moves, if the rule in effect allows the restart. */
    readonly reserveUpdate?: (input: RestartQuestion) => Effect.Effect<RestartReservation>;
    readonly parkForUpdate?: Effect.Effect<void>;
    readonly prepareForShutdown: Effect.Effect<void, ProviderRuntimeRecoveryError>;
    readonly recover: Effect.Effect<ProviderRuntimeRecoverySummary, ProviderRuntimeRecoveryError>;
  }
>()("t3/orchestration-v2/ProviderRuntimeRecoveryService") {}

function nonterminalRuns(projection: ProjectionStore.ProjectionRuntimeRecoveryState) {
  return projection.runs.filter((run) => {
    const status: string = run.status;
    return (
      status === "preparing" ||
      run.status === "starting" ||
      run.status === "running" ||
      run.status === "waiting"
    );
  });
}

function isBackgroundCapableTurnItemType(type: string): boolean {
  return type === "command_execution" || type === "dynamic_tool" || type === "subagent";
}

function isNonterminalTurnItemStatus(status: string): boolean {
  return status === "pending" || status === "running" || status === "waiting";
}

/**
 * A delegate_task child. Its own thread is reconciled and continued on its own
 * (here, or in the linked environment it runs in) and reports back through
 * the app, so it is not provider background work.
 */
function isAppOwnedDelegation(task: {
  readonly origin: OrchestrationV2Subagent["origin"];
  readonly childThreadId: ThreadId | null;
  readonly remoteChild?: OrchestrationV2Subagent["remoteChild"];
}): boolean {
  return (
    task.origin === "app_owned" && (task.childThreadId !== null || task.remoteChild !== undefined)
  );
}

function isAppOwnedDelegationItem(
  item: OrchestrationV2ThreadProjection["turnItems"][number],
): boolean {
  return item.type === "subagent" && isAppOwnedDelegation(item);
}

function providerThreadHasPendingBackgroundTasks(
  providerThread: OrchestrationV2ThreadProjection["providerThreads"][number],
): boolean {
  return (providerThread.pendingBackgroundTasks?.length ?? 0) > 0;
}

function resolveStaleBackgroundItemProviderInstanceId(
  item: OrchestrationV2ThreadProjection["turnItems"][number],
  projection: ProjectionStore.ProjectionRuntimeRecoveryState,
): OrchestrationV2ThreadProjection["thread"]["providerInstanceId"] {
  if (item.runId !== null) {
    const run = projection.runs.find((candidate) => candidate.id === item.runId);
    if (run !== undefined) {
      return run.providerInstanceId;
    }
  }
  if (item.type === "subagent") {
    return item.providerInstanceId;
  }
  if (item.providerThreadId !== null && item.providerThreadId !== undefined) {
    const providerThread = projection.providerThreads.find(
      (candidate) => candidate.id === item.providerThreadId,
    );
    if (providerThread !== undefined) {
      return providerThread.providerInstanceId;
    }
  }
  return projection.providerThreads[0]?.providerInstanceId ?? projection.thread.providerInstanceId;
}

const cancelledItem = (
  item: OrchestrationV2ThreadProjection["turnItems"][number],
  now: DateTime.Utc,
): OrchestrationV2ThreadProjection["turnItems"][number] =>
  item.type === "secret_request" && item.secretStatus === "pending"
    ? { ...item, status: "cancelled", secretStatus: "cancelled", completedAt: now, updatedAt: now }
    : {
        ...item,
        ...("streaming" in item ? { streaming: false } : {}),
        status: "cancelled",
        completedAt: now,
        updatedAt: now,
      };

const REJOIN_IDLE_NANOS = Duration.toNanosUnsafe("25 seconds");

// How long a reservation waits for running T3 tool calls. Most are shorter.
const TOOL_CALL_WAIT_MS = 1_500;
const isT3ToolCall = (item: OrchestrationV2ThreadProjection["turnItems"][number]) =>
  item.type === "dynamic_tool" &&
  /^(?:mcp__)?t3-code(?:-direct)?(?:__|\.)/.test(item.toolName ?? "");

/** Work that a cut turn would lose, not only repeat. Recovery repeats no `/compact` either. */
const hasRunningWork = (projection: ProjectionStore.ProjectionRuntimeRecoveryState) =>
  projection.providerThreads.some(providerThreadHasPendingBackgroundTasks) ||
  projection.subagents.some(isNativeWork) ||
  projection.turnItems.some(
    (item) =>
      isNonterminalTurnItemStatus(item.status) &&
      (item.type === "file_change" ||
        item.type === "compaction" ||
        isBackgroundCapableTurnItemType(item.type)) &&
      !isAppOwnedDelegationItem(item),
  );

type RecoveryState = ProjectionStore.ProjectionRuntimeRecoveryState;
const questionItemsOf = ({ turnItems }: RecoveryState) =>
  new Map(
    (turnItems ?? []).flatMap((item) =>
      item.type === "user_input_request" ? [[item.requestId, item] as const] : [],
    ),
  );
/**
 * Open questions that outlive their agent. The callback can't, but in threads that accept messages
 * the question stays, and its answer is sent as a new one.
 */
const answerableLater = (
  { thread, runtimeRequests }: RecoveryState,
  questionItems: ReturnType<typeof questionItemsOf>,
) =>
  runtimeRequests.filter((request) => {
    const item = questionItems.get(request.id);
    return (
      request.status === "pending" &&
      request.kind === "user_input" &&
      request.responseCapability.type === "live" &&
      item?.nodeId === request.nodeId &&
      item.questions.length > 0 &&
      item.questions.every((question) => question.question.trim().length > 0) &&
      !isProviderNativeSubagentThread(thread)
    );
  });

/** The only question of an Antigravity turn, if nothing else in its thread could start the next turn. */
const onlyQuestion = (projection: RecoveryState, driver: string) => {
  const { runs, runtimeRequests, thread } = projection;
  const [asked, ...others] = runtimeRequests.filter(({ status }) => status === "pending");
  if (
    asked === undefined ||
    others.length > 0 ||
    driver !== "antigravity" ||
    isDelegatedAppThread(thread) ||
    thread.workflowRun !== undefined ||
    nonterminalRuns(projection).length !== 1 ||
    runs.some(({ status }) => status === "queued")
  )
    return;
  const questionItems = questionItemsOf(projection);
  return answerableLater(projection, questionItems).length === 0
    ? undefined
    : questionItems.get(asked.id);
};

/** The turn without that question, which stays open after a cut. Recovery may continue what is left. */
const withoutQuestion = (
  projection: RecoveryState,
  question: NonNullable<ReturnType<typeof onlyQuestion>>,
): RecoveryState => ({
  ...projection,
  runtimeRequests: projection.runtimeRequests.filter(({ id }) => id !== question.requestId),
  turnItems: projection.turnItems.filter(
    (item) =>
      item !== question &&
      // The tool that asks is pending until the answer comes.
      !(
        item.type === "dynamic_tool" &&
        item.status === "pending" &&
        item.toolName?.endsWith("ask_question") &&
        item.providerTurnId === question.providerTurnId &&
        item.ordinal === question.ordinal - 1
      ),
  ),
});

const handedThreadIds = (turns: readonly HandoffTurn[]) => [
  ...new Set(
    turns.flatMap((turn) => [
      turn.threadId,
      ...(turn.children ?? []).map((child) => child.threadId),
    ]),
  ),
];

export const make = Effect.gen(function* () {
  const linux = (yield* HostProcess.Platform) === "linux";
  const config = Option.getOrUndefined(yield* Effect.serviceOption(ServerConfig));
  const environment = yield* HostProcess.Environment;
  const durable = linux && environment.T3CODE_DURABLE_CODEX === "1";
  const durableClaude = linux && environment.T3CODE_DURABLE_CLAUDE === "1";
  const manager = Option.getOrUndefined(
    yield* Effect.serviceOption(ProviderSessionManager.ProviderSessionManagerV2),
  );
  const starter = Option.getOrUndefined(
    yield* Effect.serviceOption(ProviderTurnStartService.ProviderTurnStartServiceV2),
  );
  const settings = yield* ServerSettings.ServerSettingsService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const agentScope = yield* AgentScope;
  const continuationRequests = yield* ProviderContinuationRequests;
  const preserved = new Map<HandoffTurn["sessionId"], HandoffTurn[]>();
  const kept = new Set<ThreadId>();
  const closeParkedHost = (id: HandoffTurn["sessionId"]) => {
    if (!linux || !config) return Effect.void;
    const stop = Effect.tryPromise({
      try: () => retireParkedCodexHost(config.stateDir, id),
      catch: (cause) =>
        new ProviderSessionManager.ProviderSessionCloseError({ providerSessionId: id, cause }),
    });
    return (manager?.retireHost?.(id, stop) ?? stop).pipe(
      Effect.mapError(
        (cause) => new ProviderRuntimeRecoveryError({ operation: "reconcile", cause }),
      ),
    );
  };
  const preservingSessions = Effect.fnUntraced(function* (
    projection: ProjectionStore.ProjectionRuntimeRecoveryState,
  ) {
    const found = new Set<HandoffTurn["sessionId"]>();
    for (const { id, providerInstanceId, status } of projection.providerSessions) {
      if (status === "stopped" || status === "error") continue;
      if (yield* manager?.preservesSession?.(providerInstanceId, id) ?? Effect.succeed(false))
        found.add(id);
    }
    return found;
  });
  type Child = NonNullable<HandoffTurn["children"]>[number];
  /**
   * Threads of running native subagents by the run that launched them. Each has its own thread row,
   * which recovery must leave alone too.
   */
  const runningChildren = Effect.fnUntraced(function* (
    projection: ProjectionStore.ProjectionRuntimeRecoveryState,
  ) {
    const children = new Map<Child["threadId"], Child & { readonly runId: string | null }>();
    const parents = [{ projection, launchedBy: undefined as string | null | undefined }];
    for (let next = parents.pop(); next !== undefined; next = parents.pop()) {
      for (const task of next.projection.subagents) {
        const threadId = task.childThreadId;
        if (
          threadId === null ||
          task.origin !== "provider_native" ||
          !isOrchestrationV2WorkActive(task.status) ||
          children.has(threadId)
        )
          continue;
        // A nested subagent has no run of its own.
        const runId = next.launchedBy === undefined ? task.runId : next.launchedBy;
        children.set(threadId, {
          subagentId: task.id,
          parentThreadId: task.threadId,
          threadId,
          providerThreadId: task.providerThreadId,
          runId,
        });
        const child = yield* Effect.option(projections.getRuntimeRecoveryProjection(threadId));
        if (Option.isSome(child)) parents.push({ projection: child.value, launchedBy: runId });
      }
    }
    return Map.groupBy(children.values(), (child) => child.runId);
  });
  const readEndedTurn = Effect.fnUntraced(function* (
    projection: ProjectionStore.ProjectionRuntimeRecoveryState,
    run: HandoffTurn["run"] | undefined,
  ) {
    if (!run?.activeAttemptId) return undefined;
    const attemptIds = [run.activeAttemptId];
    return endedHandoff(
      projection,
      run,
      yield* projections.getThreadRecords(projection.thread.id, ["attempts", "providerTurns"], {
        attemptIds,
        providerTurnAttemptIds: attemptIds,
      }),
    );
  });
  /**
   * The turn a session hands over, after the earlier ones whose subagents still run. Those listen
   * first, so every run is subscribed before the session repeats its open updates.
   */
  const preservedTurns = Effect.fnUntraced(function* (
    projection: ProjectionStore.ProjectionRuntimeRecoveryState,
    keeps: ReadonlySet<HandoffTurn["sessionId"]>,
  ) {
    const turn =
      handoffTurn(projection, keeps) ??
      (yield* readEndedTurn(projection, idleHandoffRun(projection)));
    if (!turn || !keeps.has(turn.sessionId)) return turn && [turn];
    const children = yield* runningChildren(projection);
    const turns: HandoffTurn[] = [];
    for (const [runId, launched] of children) {
      if (runId === turn.runId || runId === null) continue;
      const earlier = yield* readEndedTurn(
        projection,
        projection.runs.find((run) => run.id === runId),
      );
      // Without its run nothing would record what these subagents do.
      if (earlier?.sessionId !== turn.sessionId) return undefined;
      turns.push({ ...earlier, listensOnly: true, children: launched });
    }
    const own = [...(children.get(turn.runId) ?? []), ...(children.get(null) ?? [])];
    return [...turns, { ...turn, children: own }];
  });
  /** The turns a thread hands over, or why it can't. */
  const readThreadWork = Effect.fnUntraced(function* (id: ThreadId, preserving: boolean) {
    const projection = yield* projections.getRuntimeRecoveryProjection(id);
    const keeps = preserving ? yield* preservingSessions(projection) : undefined;
    const single = keeps?.size ? undefined : handoffTurn(projection);
    const turns = keeps?.size ? yield* preservedTurns(projection, keeps) : single && [single];
    const turn = turns?.at(-1);
    if (!turns || !turn)
      return {
        projection,
        stays:
          nonterminalRuns(projection).length === 0
            ? "its background work cannot be handed over"
            : projection.providerTurns.some((candidate) => candidate.status === "running")
              ? "its turn cannot be handed over"
              : "a turn is starting",
      };
    if (
      !resolveProjectSettings(yield* settings.getSettings, projection.thread.projectId).settings
        .continueThreadsAfterServerUpdate
    )
      return { projection, stays: "continuing after an update is off" };
    if (
      (yield* outbox.hasPendingProviderControl?.(id) ?? Effect.succeed(true)) ||
      (turn.settled !== true &&
        (yield* restartStopRequested(projections.getThreadRecords, projection.thread, turn.run)))
    )
      return { projection, stays: "a stop or change is on its way" };
    return { projection, turns, sessionId: turn.sessionId };
  });
  /** `preserving` also finds sessions that keep their own subagents and work between turns. */
  const findCandidates = Effect.fnUntraced(function* (
    preserving: boolean,
    phase?: "startup" | "shutdown",
  ) {
    if (!outbox.hasPendingProviderControl) return;
    const groups = new Map<HandoffTurn["sessionId"], HandoffTurn[]>();
    const blocked = new Set<HandoffTurn["sessionId"]>();
    for (const id of yield* projections.getRecoveryThreadIds("restart-continuations")) {
      const work = yield* readThreadWork(id, preserving).pipe(
        Effect.catchIf(
          (cause) => phase !== undefined && isUnreadableProjection(cause),
          () => Effect.undefined,
        ),
      );
      if (!work) {
        yield* Effect.logWarning("Skipped an unreadable thread during provider handoff", {
          threadId: id,
          phase,
        });
        // A shared host must move as a unit. Bindings are readable without decoding the thread.
        for (const session of yield* projections.getHostedSessionIds(id)) blocked.add(session);
        continue;
      }
      const { projection, turns, sessionId } = work;
      if (sessionId === undefined) {
        if (nonterminalRuns(projection).length > 0)
          for (const session of projection.providerSessions) blocked.add(session.id);
        continue;
      }
      groups.set(sessionId, [...(groups.get(sessionId) ?? []), ...turns]);
    }
    for (const id of blocked) groups.delete(id);
    return groups;
  });
  const candidates = findCandidates(false);
  const reserveRestart = Effect.fn("ProviderRuntimeRecoveryService.reserveRestart")(function* (
    runIds: readonly string[],
  ) {
    const { restartIdle, restartAdmission } = outbox;
    if (!durable || !restartIdle || !restartAdmission) return;
    if (runIds.length === 0) {
      // Check all providers under the same pause as live handoffs. An empty set
      // of recoverable Codex turns alone says nothing about other active work.
      return yield* reserveAll(restartAdmission, "idle", restartIdle("idle"));
    }
    const prepare = starter?.prepareReservation;
    if (
      !manager?.hasParkedSession ||
      !starter?.rejoin ||
      !prepare ||
      new Set(runIds).size !== runIds.length
    )
      return;
    const commands = new Map<string, readonly string[]>();
    const findParticipants = Effect.gen(function* () {
      if (!(yield* restartIdle("handoff"))) return;
      const groups = yield* candidates;
      if (!groups) return;
      const remaining = new Set(runIds);
      const participants: RestartParticipant[] = [];
      for (const [id, turns] of groups) {
        if (!turns.every((turn) => remaining.delete(turn.runId))) return;
        for (const turn of turns) commands.set(turn.runId, turn.runningCommandIds ?? []);
        const session = yield* manager.get(id);
        if (Option.isNone(session) || !session.value.parkForRestart) return;
        const reservation = session.value.restartReservation;
        if (!reservation) return;
        participants.push({
          reserve: reservation.reserve(turns),
          confirm: Effect.gen(function* () {
            const prepared = [];
            for (const turn of turns) {
              const next = yield* prepare(turn);
              if (!next) return false;
              prepared.push(next);
            }
            return yield* reservation.confirm(prepared);
          }),
          cancel: reservation.cancel,
        });
      }
      if (remaining.size !== 0) return;
      return participants;
    });
    const recheck = Effect.gen(function* () {
      if (!(yield* restartIdle("handoff"))) return false;
      const groups = yield* candidates;
      if (!groups) return false;
      const remaining = new Set(runIds);
      for (const group of groups.values()) {
        for (const turn of group) {
          const expected = commands.get(turn.runId);
          const running = turn.runningCommandIds ?? [];
          if (
            !remaining.delete(turn.runId) ||
            !expected ||
            expected.length !== running.length ||
            expected.some((id, i) => id !== running[i])
          )
            return false;
        }
      }
      return remaining.size === 0;
    });
    return yield* reserveAll(restartAdmission, findParticipants, recheck);
  });
  /** Whether a subagent still works, or has a result its parent has not seen. */
  const awaitsSubagents = (threadId: ThreadId) =>
    projections
      .getThreadRecords(threadId, ["subagents"], { omitSettledSubagents: true })
      .pipe(
        Effect.map(({ subagents }) =>
          subagents.some(
            ({ status, completionDelivery }) =>
              isOrchestrationV2WorkActive(status) ||
              completionDelivery?.state === "pending" ||
              completionDelivery?.state === "claimed",
          ),
        ),
      );
  /**
   * Everything a restart would move, wait for or cut. While T3 tool calls are `held`, one that
   * looks as if it runs is only waiting for the next server.
   */
  const surveyRestart = Effect.fn("ProviderRuntimeRecoveryService.surveyRestart")(function* (
    { otherWork, nextAdopts }: RestartQuestion,
    held: boolean,
  ) {
    const now = yield* DateTime.now;
    const adopts = yield* nextAdopts;
    type Session = { driver: string; turns: number; stays: string | undefined; continues: boolean };
    const found = new Map<string, Session>();
    const groups = new Map<HandoffTurn["sessionId"], HandoffTurn[]>();
    const moving = new Set<string>();
    const cuts = new Map<ThreadId, Session>();
    const serverWork: string[] = [];
    const threads = yield* Effect.forEach(
      yield* projections.getRecoveryThreadIds("restart-continuations"),
      (id) => readThreadWork(id, durableClaude),
      // Leaves readers for clients.
      { concurrency: 2 },
    );
    for (const work of threads) {
      const { projection } = work;
      const active = nonterminalRuns(projection);
      const running = hasRunningWork(projection);
      if (isProviderNativeSubagentThread(projection.thread) || (active.length === 0 && !running))
        continue;
      const launchers = new Set(
        projection.subagents.filter(isNativeWork).map(({ runId }) => runId),
      );
      const run = active[0] ?? projection.runs.find(({ id }) => launchers.has(id));
      const owner =
        projection.providerThreads.find((thread) => thread.id === run?.providerThreadId) ??
        projection.providerThreads.find(providerThreadHasPendingBackgroundTasks) ??
        projection.providerThreads[0];
      if (owner === undefined) {
        serverWork.push("work without an agent session");
        continue;
      }
      const key = owner.providerSessionId ?? projection.thread.id;
      const session: Session = found.get(key) ?? {
        driver: owner.driver,
        turns: 0,
        stays: undefined,
        continues: true,
      };
      found.set(key, session);
      session.turns += Math.max(1, active.length);
      session.stays ??=
        work.stays ??
        (adopts(owner.driver) ? undefined : "the next version cannot take it over") ??
        (!held &&
        projection.turnItems.some(
          (item) =>
            isT3ToolCall(item) &&
            item.startedAt !== null &&
            now.epochMilliseconds - item.startedAt.epochMilliseconds > TOOL_CALL_WAIT_MS,
        )
          ? "a T3 tool call is running"
          : undefined);
      const question = onlyQuestion(projection, owner.driver);
      const rest =
        question && !(yield* awaitsSubagents(projection.thread.id))
          ? withoutQuestion(projection, question)
          : projection;
      session.continues &&=
        work.turns !== undefined &&
        !hasRunningWork(rest) &&
        restartContinuationRun(rest, now) !== undefined;
      if (canMove(owner.driver)) moving.add(projection.thread.id);
      else cuts.set(projection.thread.id, session);
      if (canMove(owner.driver) && work.sessionId !== undefined)
        groups.set(work.sessionId, [...(groups.get(work.sessionId) ?? []), ...work.turns]);
    }
    yield* Effect.forEach(
      groups,
      Effect.fnUntraced(function* ([id, turns]) {
        const session = found.get(id);
        if (session === undefined || session.stays !== undefined) return;
        const reservation = (yield* findRuntime(id))?.restartReservation;
        session.stays = reservation ? yield* reservation.check(turns) : "it is not hosted";
      }),
      { concurrency: "unbounded", discard: true },
    );
    const scopes = yield* agentScope.programs?.(moving) ?? Effect.succeed([]);
    for (const [threadId, session] of cuts) {
      const own = scopes.find((scope) => scope.threadId === threadId);
      // Unknown without a scope of its own.
      session.continues &&= own?.programs.length === 0;
    }
    const left = scopes.filter(
      ({ threadId, programs }) =>
        programs.length > 0 && (threadId === undefined || !cuts.has(ThreadId.make(threadId))),
    );
    for (const id of yield* projections.getHostedSessionIds()) {
      if (groups.has(id)) continue;
      const beside = (yield* findRuntime(id))?.restartReservation?.programs;
      const programs = beside && ((yield* beside) ?? ["unknown"]);
      if (programs?.length) left.push({ agent: "codex", threadId: undefined, programs });
    }
    // Delegated results are stored, and a Claude session that moves saves what it offered.
    const carried = new Set(
      [...groups.values()].flatMap((turns) =>
        turns.flatMap(({ providerThread: { driver, id } }) =>
          driver === "claudeAgent" ? [id] : [],
        ),
      ),
    );
    const unsaved = [...(continuationRequests.open ?? [])].some(
      ({ delegatedCompletion, providerThreadId }) =>
        delegatedCompletion === undefined && !carried.has(providerThreadId),
    );
    if (unsaved) serverWork.push("a finished job's report is on its way");
    // Its agent ends with the server and takes the program along.
    if (left.length > 0) serverWork.push("an idle agent left a program running");
    return {
      groups,
      cuts: [...cuts.keys()].sort(),
      answer: {
        ...answerRestart([...found.values()] satisfies RestartSession[], [
          ...(yield* outbox.restartWork ?? Effect.succeed(["server work cannot be read"])),
          ...(yield* otherWork),
          ...serverWork,
        ]),
        ...(left.length > 0 ? { left } : {}),
      },
    };
  });
  // Looking must not keep an idle session open.
  const findRuntime = (id: HandoffTurn["sessionId"]) =>
    Effect.map(manager?.peek?.(id) ?? Effect.succeedNone, Option.getOrUndefined);
  const cannotAnswer = (reason: string) => answerRestart([], [reason]);
  const answer = (question: RestartQuestion) =>
    surveyRestart(question, false).pipe(
      Effect.map((survey) => survey.answer),
      Effect.catchCause(() => Effect.succeed(cannotAnswer("its work could not be read"))),
    );
  const reserveUpdate = Effect.fn("ProviderRuntimeRecoveryService.reserveUpdate")(
    function* (question: RestartQuestion) {
      const { restartAdmission } = outbox;
      const prepare = starter?.prepareReservation;
      const survey = yield* surveyRestart(question, false);
      if (!survey.answer.allowed) return { answer: survey.answer };
      if (!restartAdmission || !prepare) return { answer: cannotAnswer("reservations are off") };
      const { groups, cuts } = survey;
      let last = cannotAnswer("the server is handling a request");
      const runIdsOf = (found: ReadonlyMap<string, readonly HandoffTurn[]>) =>
        [...found.values()].flatMap((turns) => turns.map((turn) => turn.runId)).sort();
      const participants = Effect.gen(function* () {
        last = cannotAnswer("a session refused the reservation");
        const items: RestartParticipant[] = [];
        for (const [id, found] of groups) {
          const reservation = (yield* findRuntime(id))?.restartReservation;
          if (!reservation) return;
          const threadIds = new Set(found.map((turn) => turn.threadId));
          let turns: readonly HandoffTurn[] = found;
          items.push({
            reserve: Effect.gen(function* () {
              if (!(yield* reservation.holdTools(TOOL_CALL_WAIT_MS))) return false;
              // What the agent did last can still be on its way into the database.
              for (let attempt = 0; attempt < 10; attempt++) {
                const work = yield* Effect.forEach(threadIds, (threadId) =>
                  readThreadWork(threadId, durableClaude),
                );
                turns = work.flatMap((thread) => thread.turns ?? []);
                if (work.every((thread) => thread.turns) && (yield* reservation.reserve(turns)))
                  return true;
                yield* Effect.sleep("50 millis");
              }
              return false;
            }).pipe(
              // The whole reservation has ten seconds.
              Effect.timeoutOrElse({ duration: "4 seconds", orElse: () => Effect.succeed(false) }),
              Effect.catchCause(() => Effect.succeed(false)),
            ),
            confirm: Effect.gen(function* () {
              const prepared = [];
              for (const turn of turns) {
                const next = yield* prepare(turn);
                if (!next) return false;
                prepared.push(next);
              }
              return yield* reservation.confirm(prepared);
            }),
            cancel: reservation.cancel,
          });
        }
        return items;
      });
      const recheck = Effect.gen(function* () {
        const next = yield* surveyRestart(question, true);
        if (!next.answer.allowed) last = next.answer;
        return (
          next.answer.allowed &&
          runIdsOf(next.groups).join() === runIdsOf(groups).join() &&
          next.cuts.join() === cuts.join()
        );
      });
      const hold = yield* reserveAll(
        restartAdmission,
        groups.size === 0 ? "idle" : participants,
        recheck,
      );
      return hold === undefined
        ? { answer: last }
        : { answer: survey.answer, hold: { ...hold, runIds: runIdsOf(groups) } };
    },
    Effect.catchCause(() => Effect.succeed({ answer: cannotAnswer("its work could not be read") })),
  );
  const collectHandoffs = Effect.fn("ProviderRuntimeRecoveryService.collectHandoffs")(
    function* (phase: "startup" | "shutdown") {
      if (!(durable || durableClaude) || !manager?.hasParkedSession || !starter?.rejoin) return;
      const groups = yield* findCandidates(durableClaude, phase);
      if (!groups) return;
      const { hasParkedSession } = manager;
      const reserve = Effect.fnUntraced(function* (
        id: HandoffTurn["sessionId"],
        turns: readonly HandoffTurn[],
      ) {
        const first = turns[0];
        if (!first || preserved.has(id)) return;
        let ok = false;
        if (phase === "startup") {
          ok = yield* hasParkedSession(first.providerThread.providerInstanceId, id);
        } else {
          const session = yield* manager.get(id).pipe(Effect.orElseSucceed(() => Option.none()));
          if (Option.isSome(session) && session.value.parkForRestart)
            ok = yield* session.value.parkForRestart(turns);
        }
        if (!ok) return;
        preserved.set(id, [...turns]);
        for (const threadId of handedThreadIds(turns)) kept.add(threadId);
        yield* Effect.logInfo("Reserved running provider turns for restart", {
          phase,
          count: turns.length,
        });
      });
      yield* Effect.forEach(
        groups,
        ([id, turns]) =>
          reserve(id, turns).pipe(
            Effect.catchCause(() => Effect.logWarning("Could not reserve a running session")),
          ),
        { concurrency: "unbounded", discard: true },
      );
    },
    Effect.catchCause(() => Effect.logWarning("Could not reserve all running provider sessions")),
  );
  type RecoverySession = ProjectionStore.ProjectionRuntimeRecoveryState["providerSessions"][number];
  /** Shared sessions stop on their first recovered thread; later threads still decide wakes from pre-recovery liveness. */
  const sessionsLiveAtStart = (
    projection: ProjectionStore.ProjectionRuntimeRecoveryState,
    stoppedThisPass: ReadonlyMap<string, RecoverySession>,
  ) => {
    const sessions = new Map(projection.providerSessions.map((session) => [session.id, session]));
    for (const providerThread of projection.providerThreads) {
      const stopped =
        providerThread.providerSessionId === null
          ? undefined
          : stoppedThisPass.get(providerThread.providerSessionId);
      if (stopped !== undefined) sessions.set(stopped.id, stopped);
    }
    return [...sessions.values()];
  };

  /**
   * A run is marked running before its provider accepts the prompt, so only a provider turn of
   * one of its attempts proves the prompt arrived. Recovery treats the others as never started.
   */
  const rewindUnacceptedRuns = Effect.fn("ProviderRuntimeRecoveryService.rewindUnacceptedRuns")(
    function* (projection: ProjectionStore.ProjectionRuntimeRecoveryState) {
      const runIdByAttempt = new Map(
        projection.runs.flatMap((run) =>
          (run.status === "running" || (run.status === "starting" && run.startedAt !== null)) &&
          run.activeAttemptId !== null
            ? [[run.activeAttemptId, run.id] as const]
            : [],
        ),
      );
      if (runIdByAttempt.size === 0) return projection;
      const unaccepted = new Set(runIdByAttempt.values());
      const accept = (turns: ReadonlyArray<{ readonly runAttemptId: RunAttemptId | null }>) => {
        for (const turn of turns) {
          const runId =
            turn.runAttemptId === null ? undefined : runIdByAttempt.get(turn.runAttemptId);
          if (runId !== undefined) unaccepted.delete(runId);
        }
      };
      accept(projection.providerTurns);
      if (unaccepted.size === 0) return projection;
      for (const attempt of projection.attempts) {
        if (unaccepted.has(attempt.runId)) runIdByAttempt.set(attempt.id, attempt.runId);
      }
      // The recovery projection omits ended provider turns, such as one a steer replaced.
      accept(
        (yield* projections
          .getThreadRecords(projection.thread.id, ["providerTurns"], {
            providerTurnAttemptIds: [...runIdByAttempt].flatMap(([attemptId, runId]) =>
              unaccepted.has(runId) ? [attemptId] : [],
            ),
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new ProviderRuntimeRecoveryError({
                  operation: "read-projections",
                  threadId: projection.thread.id,
                  cause,
                }),
            ),
          )).providerTurns,
      );
      return {
        ...projection,
        runs: projection.runs.map((run) =>
          unaccepted.has(run.id) ? { ...run, status: "starting" as const, startedAt: null } : run,
        ),
      };
    },
  );

  const reconcileProjection = Effect.fn("ProviderRuntimeRecoveryService.reconcileProjection")(
    function* (
      stored: ProjectionStore.ProjectionRuntimeRecoveryState,
      trigger: "startup" | "shutdown",
      continueAfterRestart: boolean,
      stoppedThisPass: ReadonlyMap<string, RecoverySession> = new Map(),
    ) {
      const now = yield* DateTime.now;
      const projection = yield* rewindUnacceptedRuns(stored);
      let runs = [] as Array<OrchestrationV2ThreadProjection["runs"][number]>;
      for (const run of nonterminalRuns(projection)) {
        if (run.status === "waiting") {
          const checkpointEffects = yield* outbox
            .listByCommandId(CommandId.make(`command:effect:checkpoint.capture:${run.id}`))
            .pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderRuntimeRecoveryError({
                    operation: "reconcile",
                    threadId: projection.thread.id,
                    cause,
                  }),
              ),
            );
          const hasReplayableCheckpoint = checkpointEffects.some(
            (effect) =>
              effect.request.type === "checkpoint.capture" &&
              effect.request.runId === run.id &&
              (effect.status === "pending" || effect.status === "running"),
          );
          if (hasReplayableCheckpoint) continue;
        }
        runs.push(run);
      }
      const pendingRequests = projection.runtimeRequests.filter(
        (request) => request.status === "pending",
      );
      const questionItems = questionItemsOf(projection);
      const questions = answerableLater(projection, questionItems);
      const recoveredRequestIds = new Set(questions.map((request) => request.id));
      // An orphaned message-mode question has no card to answer or dismiss.
      const messageRequests = pendingRequests.filter(
        (request) =>
          recoveredRequestIds.has(request.id) ||
          (request.responseCapability.type === "message" &&
            (request.kind !== "user_input" ||
              questionItems.get(request.id)?.nodeId === request.nodeId)),
      );
      const messageRequestIds = new Set(messageRequests.map((request) => request.id));
      const messageRequestNodeIds = new Set(messageRequests.map((request) => request.nodeId));
      const requests = pendingRequests.filter((request) => !messageRequestIds.has(request.id));
      // Delegated task rows, items and nodes stay open: the child settles them.
      const delegatedTaskNodeIds = new Set<string>([
        ...(projection.subagents ?? []).filter(isAppOwnedDelegation).map((subagent) => subagent.id),
        ...(projection.turnItems ?? []).flatMap((item) =>
          item.type === "subagent" && isAppOwnedDelegation(item) ? [item.subagentId] : [],
        ),
      ]);
      const detail = `Cancelled because the server ${trigger === "startup" ? "restarted" : "shut down"} before the provider work completed.`;
      const commandId = CommandId.make(
        `command:runtime-reconcile:${trigger}:${projection.thread.id}:${DateTime.formatIso(now)}`,
      );
      const allocateEventId = () =>
        ids.allocate.event({ threadId: projection.thread.id, commandId }).pipe(
          Effect.mapError(
            (cause) =>
              new ProviderRuntimeRecoveryError({
                operation: "reconcile",
                threadId: projection.thread.id,
                cause,
              }),
          ),
        );
      const events: Array<OrchestrationV2DomainEvent> = [];
      const cancelledBackgroundWork = new Map<
        ProviderThreadId,
        Array<OrchestrationV2RestartCancelledBackgroundWork>
      >();
      const cancelledBackgroundNativeIds = new Set<string>();
      const recordCancelledBackgroundWork = (
        providerThreadId: ProviderThreadId | null | undefined,
        work: OrchestrationV2RestartCancelledBackgroundWork,
      ) => {
        if (providerThreadId == null) return;
        const existing = cancelledBackgroundWork.get(providerThreadId);
        if (existing === undefined) cancelledBackgroundWork.set(providerThreadId, [work]);
        else existing.push(work);
      };
      const recordCancelledBackgroundItem = (
        item: OrchestrationV2ThreadProjection["turnItems"][number],
      ) => {
        if (!isBackgroundCapableTurnItemType(item.type)) return;
        const awaitingId = awaitingProviderThreadId(item, projection.runs);
        const ownProviderThread =
          item.providerThreadId === awaitingId
            ? undefined
            : (projection.providerThreads ?? []).find(
                (candidate) => candidate.id === item.providerThreadId,
              );
        const work = cancelledTurnItemWork(
          item,
          ownProviderThread?.nativeThreadRef?.nativeId ?? undefined,
        );
        if (work === undefined) return;
        const nativeId = item.nativeItemRef?.nativeId;
        // The roster lists this shell too, by its own id or the item's: record it once, keeping its wait.
        const rosterTask =
          item.type === "command_execution" && nativeId != null
            ? projection.providerThreads
                ?.find((candidate) => candidate.id === awaitingId)
                ?.pendingBackgroundTasks?.find(
                  (task) => task.taskId === nativeId || task.nativeItemId === nativeId,
                )
            : undefined;
        recordCancelledBackgroundWork(
          awaitingId,
          rosterTask?.awaited === true ? { ...work, awaited: true } : work,
        );
        if (nativeId != null) {
          cancelledBackgroundNativeIds.add(nativeId);
        }
        if (rosterTask !== undefined) {
          cancelledBackgroundNativeIds.add(rosterTask.taskId);
        }
      };
      const unstartedRuns = runs.filter(
        (run) =>
          run.status === "starting" &&
          neverStarted(run) &&
          !projection.providerTurns.some((turn) => turn.runAttemptId === run.activeAttemptId) &&
          !projection.runtimeRequests.some(
            (request) =>
              request.status === "pending" &&
              projection.nodes.some((node) => node.id === request.nodeId && node.runId === run.id),
          ),
      );
      const queuedRuns = projection.runs.filter((run) => run.status === "queued");
      const pendingRuns = [...unstartedRuns, ...queuedRuns];
      const queuedMessages =
        pendingRuns.length === 0
          ? []
          : [
              ...(yield* projections
                .getMessagesById(
                  projection.thread.id,
                  pendingRuns.map((run) => run.userMessageId),
                )
                .pipe(
                  Effect.mapError(
                    (cause) =>
                      new ProviderRuntimeRecoveryError({
                        operation: "read-projections",
                        threadId: projection.thread.id,
                        cause,
                      }),
                  ),
                )).values(),
            ];
      const bufferedMessageIds = new Set(
        queuedMessages.filter(isBufferedProviderNotification).map((message) => message.id),
      );
      const retryableMessageIds = new Set(
        queuedMessages
          .filter(
            (message) =>
              message.createdBy === "user" &&
              message.scheduledTaskId === undefined &&
              message.notification === undefined &&
              message.delegatedCompletion === undefined,
          )
          .map((message) => message.id),
      );
      // A saved user message the provider never accepted stays available through the held queue.
      const retryableRuns = unstartedRuns.filter((run) =>
        retryableMessageIds.has(run.userMessageId),
      );
      // Nobody reviews a delegated, agent-sent or scheduled prompt, so it is sent again instead.
      const unattendedRuns = continueAfterRestart
        ? unstartedRuns.filter((run) =>
            queuedMessages.some(
              (message) =>
                message.id === run.userMessageId &&
                !retryableMessageIds.has(message.id) &&
                message.notification === undefined &&
                message.delegatedCompletion === undefined &&
                (message.scheduledTaskId !== undefined || message.creationSource === "mcp"),
            ),
          )
        : [];
      const resentRuns: Array<OrchestrationV2ThreadProjection["runs"][number]> = [];
      const resends: Array<EffectOutbox.PendingOrchestrationEffectV2> = [];
      for (const run of unattendedRuns) {
        if (
          restartContinuationBlocked(projection, run, now, false) ||
          (yield* restartStopRequested(projections.getThreadRecords, projection.thread, run).pipe(
            Effect.mapError(
              (cause) =>
                new ProviderRuntimeRecoveryError({
                  operation: "read-projections",
                  threadId: projection.thread.id,
                  cause,
                }),
            ),
          ))
        )
          continue;
        const resendCommandId = CommandId.make(`command:restart-resend:${run.id}`);
        const earlierResends = yield* outbox.listByCommandId(resendCommandId).pipe(
          Effect.mapError(
            (cause) =>
              new ProviderRuntimeRecoveryError({
                operation: "reconcile",
                threadId: projection.thread.id,
                cause,
              }),
          ),
        );
        // A prompt whose start keeps crashing the server would otherwise be sent forever.
        if (earlierResends.filter((effect) => effect.attemptCount > 0).length >= MAX_RESENDS) {
          yield* Effect.logWarning("Not resending a prompt that restarts cut too many times", {
            threadId: projection.thread.id,
            runId: run.id,
          });
          continue;
        }
        resentRuns.push(run);
        resends.push({
          id: `effect:restart-resend:${run.id}:${commandId}`,
          commandId: resendCommandId,
          threadId: projection.thread.id,
          request: { type: "provider-turn.start", runId: run.id },
        });
      }
      for (const run of resentRuns) {
        events.push({
          id: yield* allocateEventId(),
          type: "run.updated",
          threadId: projection.thread.id,
          runId: run.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: run,
        });
      }
      const keptRuns = [...retryableRuns, ...resentRuns];
      for (const run of keptRuns) {
        for (const attempt of projection.attempts.filter(
          (candidate) => candidate.id === run.activeAttemptId && candidate.status === "running",
        )) {
          events.push({
            id: yield* allocateEventId(),
            type: "run-attempt.updated",
            threadId: projection.thread.id,
            runId: run.id,
            nodeId: attempt.rootNodeId,
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: { ...attempt, status: "pending", startedAt: null },
          });
        }
        for (const node of projection.nodes.filter(
          (candidate) => candidate.id === run.rootNodeId && candidate.status === "running",
        )) {
          events.push({
            id: yield* allocateEventId(),
            type: "node.updated",
            threadId: projection.thread.id,
            runId: run.id,
            nodeId: node.id,
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: { ...node, status: "pending", startedAt: null },
          });
        }
      }
      const retryableItems =
        retryableRuns.length === 0
          ? []
          : (yield* projections
              .getThreadRecords(projection.thread.id, ["turnItems"], {
                turnItemTypes: ["user_message"],
                turnItemRunIds: retryableRuns.map((run) => run.id),
              })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderRuntimeRecoveryError({
                      operation: "read-projections",
                      threadId: projection.thread.id,
                      cause,
                    }),
                ),
              )).turnItems;
      for (const item of retryableItems) {
        if (item.type !== "user_message" || !retryableMessageIds.has(item.messageId)) continue;
        events.push({
          id: yield* allocateEventId(),
          type: "turn-item.updated",
          threadId: projection.thread.id,
          ...(item.runId === null ? {} : { runId: item.runId }),
          occurredAt: now,
          payload: {
            ...item,
            inputIntent: "queued_turn",
            status: "pending",
            startedAt: null,
            completedAt: null,
            updatedAt: now,
          },
        });
      }
      runs = runs.filter((run) => !keptRuns.some((kept) => kept.id === run.id));
      const heldRuns = [
        ...retryableRuns,
        ...queuedRunsInDeliveryOrder({ runs: queuedRuns, messages: queuedMessages }),
      ];
      for (const [index, run] of heldRuns.entries()) {
        if (bufferedMessageIds.has(run.userMessageId)) {
          runs.push(run);
          continue;
        }
        if (run.queueHeld === true && retryableRuns.length === 0) continue;
        events.push({
          id: yield* allocateEventId(),
          type: "run.updated",
          threadId: projection.thread.id,
          runId: run.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: {
            ...run,
            status: "queued",
            queueHeld: true,
            ...(retryableRuns.length === 0 ? {} : { queuePosition: index + 1 }),
          },
        });
      }
      const unsentResumeRunIds = runs.flatMap((run) =>
        run.startedAt === null && run.usageLimitContinuationOfRunId !== undefined ? [run.id] : [],
      );
      const limitRecovery = projection.thread.limitRecovery;
      // The unsent resume spent the worker's request id, so a fresh one lets it send again. An
      // untagged resume from an older server stays cancelled: its copy couldn't be hidden.
      if (limitRecovery?.autoResume === true && unsentResumeRunIds.length > 0) {
        events.push({
          id: yield* allocateEventId(),
          type: "thread.metadata-updated",
          threadId: projection.thread.id,
          occurredAt: now,
          payload: {
            ...projection.thread,
            limitRecovery: { ...limitRecovery, requestId: commandId },
            updatedAt: now,
          },
        });
      }
      // The worker sends the auto-resume again, so the unsent copy leaves the transcript the way
      // cancelled queued input does.
      const unsentResumePrompts =
        unsentResumeRunIds.length === 0
          ? []
          : (yield* projections
              .getThreadRecords(projection.thread.id, ["turnItems"], {
                turnItemTypes: ["user_message"],
                turnItemRunIds: unsentResumeRunIds,
              })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderRuntimeRecoveryError({
                      operation: "read-projections",
                      threadId: projection.thread.id,
                      cause,
                    }),
                ),
              )).turnItems;
      const unsentResumePromptIds = new Set(unsentResumePrompts.map((item) => item.id));
      for (const item of unsentResumePrompts) {
        if (item.type !== "user_message") continue;
        const active =
          item.status === "pending" || item.status === "running" || item.status === "waiting";
        events.push({
          id: yield* allocateEventId(),
          type: "turn-item.updated",
          threadId: projection.thread.id,
          ...(item.runId === null ? {} : { runId: item.runId }),
          occurredAt: now,
          payload: {
            ...item,
            ...(active ? { status: "cancelled", completedAt: now } : {}),
            inputIntent: "queued_turn",
            updatedAt: now,
          },
        });
      }
      for (const question of questions) {
        events.push({
          id: yield* allocateEventId(),
          type: "runtime-request.updated",
          threadId: projection.thread.id,
          nodeId: question.nodeId,
          occurredAt: now,
          payload: { ...question, responseCapability: { type: "message" } },
        });
      }
      for (const request of requests) {
        events.push({
          id: yield* allocateEventId(),
          type: "runtime-request.updated",
          threadId: projection.thread.id,
          nodeId: request.nodeId,
          occurredAt: now,
          payload: {
            ...request,
            status: trigger === "startup" ? "expired" : "cancelled",
            responseCapability: {
              type: "not_resumable",
              reason: `The server ${trigger === "startup" ? "restarted" : "shut down"} before this runtime request was resolved.`,
            },
            resolvedAt: now,
          },
        });
      }
      for (const run of runs) {
        events.push({
          id: yield* allocateEventId(),
          type: "run.updated",
          threadId: projection.thread.id,
          runId: run.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: { ...run, status: "cancelled", queuePosition: null, completedAt: now },
        });
        for (const attempt of projection.attempts.filter(
          (candidate) =>
            candidate.runId === run.id &&
            (candidate.status === "pending" || candidate.status === "running"),
        )) {
          events.push({
            id: yield* allocateEventId(),
            type: "run-attempt.updated",
            threadId: projection.thread.id,
            runId: run.id,
            nodeId: attempt.rootNodeId,
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: { ...attempt, status: "cancelled", completedAt: now },
          });
        }
        for (const node of projection.nodes.filter(
          (candidate) =>
            candidate.runId === run.id &&
            !messageRequestNodeIds.has(candidate.id) &&
            !delegatedTaskNodeIds.has(candidate.id) &&
            (candidate.status === "pending" ||
              candidate.status === "running" ||
              candidate.status === "waiting"),
        )) {
          events.push({
            id: yield* allocateEventId(),
            type: "node.updated",
            threadId: projection.thread.id,
            runId: run.id,
            nodeId: node.id,
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: { ...node, status: "cancelled", completedAt: now },
          });
        }
        for (const providerTurn of projection.providerTurns.filter(
          (candidate) =>
            candidate.runAttemptId !== null &&
            projection.attempts.some(
              (attempt) => attempt.id === candidate.runAttemptId && attempt.runId === run.id,
            ) &&
            (candidate.status === "pending" || candidate.status === "running"),
        )) {
          events.push({
            id: yield* allocateEventId(),
            type: "provider-turn.updated",
            threadId: projection.thread.id,
            runId: run.id,
            nodeId: providerTurn.nodeId,
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: { ...providerTurn, status: "cancelled", completedAt: now },
          });
        }
        for (const message of projection.messages.filter(
          (candidate) => candidate.runId === run.id && candidate.streaming,
        )) {
          events.push({
            id: yield* allocateEventId(),
            type: "message.updated",
            threadId: projection.thread.id,
            runId: run.id,
            ...(message.nodeId === null ? {} : { nodeId: message.nodeId }),
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: { ...message, streaming: false, updatedAt: now },
          });
        }
        for (const item of projection.turnItems.filter(
          (candidate) =>
            candidate.runId === run.id &&
            !unsentResumePromptIds.has(candidate.id) &&
            (candidate.nodeId === null || !messageRequestNodeIds.has(candidate.nodeId)) &&
            !isAppOwnedDelegationItem(candidate) &&
            // A link card waits on the user, not the run, and answers by message.
            candidate.type !== "link_request" &&
            // So does a feedback card, answered from what it recorded.
            candidate.type !== "feedback_request" &&
            candidate.type !== "handoff_request" &&
            // The orchestrator queues a steer the provider never reported reading.
            !(
              candidate.type === "user_message" &&
              candidate.status === "pending" &&
              (candidate.inputIntent === "steer" ||
                candidate.inputIntent === "promoted_queued_to_steer")
            ) &&
            (candidate.status === "pending" ||
              candidate.status === "running" ||
              candidate.status === "waiting"),
        )) {
          // Cut native subagents do not resume; record them for the continuation to restart.
          if (run.status === "waiting") recordCancelledBackgroundItem(item);
          else if (item.type === "subagent" && item.origin === "provider_native")
            recordCancelledBackgroundItem(item);
          events.push({
            id: yield* allocateEventId(),
            type: "turn-item.updated",
            threadId: projection.thread.id,
            runId: run.id,
            ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: cancelledItem(item, now),
          });
        }
        // Queued runs and unsent resumes leave no visible turn behind, so there is nothing to explain.
        if (run.status === "queued" || unsentResumeRunIds.includes(run.id)) continue;
        events.push({
          id: yield* allocateEventId(),
          type: "turn-item.updated",
          threadId: projection.thread.id,
          runId: run.id,
          ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: {
            id: ids.derive.runSignalTurnItem({ runId: run.id, signal: "server-recovery" }),
            threadId: projection.thread.id,
            runId: run.id,
            nodeId: run.rootNodeId,
            providerThreadId: run.providerThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            // EventSink allocates the real position, after the run's existing items.
            ordinal: 0,
            status: "completed",
            title: trigger === "startup" ? "Server restarted" : "Server shut down",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "system_notice",
            message: detail,
          },
        });
      }
      // Blocking waits die with their turn; let child results wake the parent continuation as async tasks.
      const cutRunIds = new Set(runs.map((run) => run.id));
      for (const task of projection.subagents ?? []) {
        if (
          task.origin !== "app_owned" ||
          task.runId === null ||
          !cutRunIds.has(task.runId) ||
          task.completionWake !== "settled_only" ||
          !isOrchestrationV2WorkActive(task.status)
        )
          continue;
        events.push({
          id: yield* allocateEventId(),
          type: "subagent.updated",
          threadId: projection.thread.id,
          runId: task.runId,
          nodeId: task.id,
          driver: task.driver,
          providerInstanceId: task.providerInstanceId,
          occurredAt: now,
          payload: { ...task, completionWake: "always", updatedAt: now },
        });
      }
      const recoveredNonterminalRunIds = new Set(runs.map((run) => run.id));
      const cancelledStaleNodeIds = new Set<string>();
      for (const item of projection.turnItems ?? []) {
        if (item.runId !== null && recoveredNonterminalRunIds.has(item.runId)) {
          continue;
        }
        if (!isBackgroundCapableTurnItemType(item.type)) {
          continue;
        }
        if (!isNonterminalTurnItemStatus(item.status) || isAppOwnedDelegationItem(item)) {
          continue;
        }
        const providerInstanceId = resolveStaleBackgroundItemProviderInstanceId(item, projection);
        recordCancelledBackgroundItem(item);
        events.push({
          id: yield* allocateEventId(),
          type: "turn-item.updated",
          threadId: projection.thread.id,
          ...(item.runId === null ? {} : { runId: item.runId }),
          ...(item.nodeId === null || item.nodeId === undefined ? {} : { nodeId: item.nodeId }),
          providerInstanceId,
          occurredAt: now,
          payload: cancelledItem(item, now),
        });
        if (item.nodeId !== null && item.nodeId !== undefined) {
          const staleItemNode = projection.nodes.find(
            (candidate) =>
              candidate.id === item.nodeId && isNonterminalTurnItemStatus(candidate.status),
          );
          if (staleItemNode !== undefined && !cancelledStaleNodeIds.has(staleItemNode.id)) {
            cancelledStaleNodeIds.add(staleItemNode.id);
            events.push({
              id: yield* allocateEventId(),
              type: "node.updated",
              threadId: projection.thread.id,
              ...(item.runId === null ? {} : { runId: item.runId }),
              nodeId: staleItemNode.id,
              providerInstanceId,
              occurredAt: now,
              payload: { ...staleItemNode, status: "cancelled", completedAt: now },
            });
          }
        }
      }
      // No provider process survives the server; open native subagents can never report completion.
      for (const subagent of projection.subagents ?? []) {
        events.push(
          ...(yield* endOrphanedNativeSubagent({
            projection,
            subagentId: subagent.id,
            status: "cancelled",
            now,
            emitted: events,
            allocateEventId,
          })),
        );
      }
      // Native subagent threads have no runs to settle their runless root turns.
      events.push(
        ...(yield* endRunlessRootTurns({
          threadId: projection.thread.id,
          providerInstanceId: projection.thread.providerInstanceId,
          projection,
          status: "cancelled",
          now,
          emitted: events,
          allocateEventId,
        })),
      );
      for (const providerThread of projection.providerThreads ?? []) {
        const needsIdle = providerThread.status === "active";
        const needsRosterClear = providerThreadHasPendingBackgroundTasks(providerThread);
        if (!needsIdle && !needsRosterClear) {
          continue;
        }
        if (providerThread.ownerNodeId === null) {
          for (const task of providerThread.pendingBackgroundTasks ?? []) {
            // A subagent already recorded covers the shells it started.
            if (
              cancelledBackgroundNativeIds.has(task.taskId) ||
              (task.parentTaskId !== undefined &&
                cancelledBackgroundNativeIds.has(task.parentTaskId))
            )
              continue;
            cancelledBackgroundNativeIds.add(task.taskId);
            recordCancelledBackgroundWork(providerThread.id, cancelledRosterTaskWork(task));
          }
        }
        events.push({
          id: yield* allocateEventId(),
          type: "provider-thread.updated",
          threadId: projection.thread.id,
          driver: providerThread.driver,
          providerInstanceId: providerThread.providerInstanceId,
          occurredAt: now,
          payload: {
            ...providerThread,
            status: needsIdle ? "idle" : providerThread.status,
            pendingBackgroundTasks: [],
            updatedAt: now,
          },
        });
      }
      for (const session of projection.providerSessions.filter(
        (candidate) =>
          (candidate.status !== "stopped" && candidate.status !== "error") ||
          (candidate.status === "error" && (candidate.extensionStatuses?.length ?? 0) > 0),
      )) {
        events.push({
          id: yield* allocateEventId(),
          type: "provider-session.updated",
          threadId: projection.thread.id,
          driver: session.driver,
          providerInstanceId: session.providerInstanceId,
          occurredAt: now,
          payload: {
            ...session,
            status: session.status === "error" ? "error" : "stopped",
            ...(session.extensionStatuses === undefined ? {} : { extensionStatuses: [] }),
            updatedAt: now,
            lastError: session.status === "error" ? session.lastError : null,
          },
        });
      }
      for (const [providerThreadId, work] of cancelledBackgroundWork) {
        const noteRun = latestStartedRun(projection.runs, providerThreadId);
        if (noteRun === undefined) continue;
        // Use a separate event; stale run snapshots can overwrite intervening lifecycle changes.
        events.push({
          id: yield* allocateEventId(),
          type: "run.background-work-cancelled",
          threadId: projection.thread.id,
          runId: noteRun.id,
          providerInstanceId: noteRun.providerInstanceId,
          occurredAt: now,
          payload: {
            runId: noteRun.id,
            restartCancelledBackgroundWork: mergeRestartCancelledBackgroundWork(
              noteRun.restartCancelledBackgroundWork ?? [],
              // A queued report is lost with its session, and doesn't say which work it is about.
              bufferedMessageIds.size === 0
                ? work
                : work.map((entry) => ({ ...entry, mayHaveFinished: true as const })),
            ),
          },
        });
      }
      const continuationRun =
        continueAfterRestart && trigger === "startup"
          ? restartContinuationRun(
              { ...projection, providerSessions: sessionsLiveAtStart(projection, stoppedThisPass) },
              now,
            )
          : undefined;
      let processLossCount = 1;
      // Normal upgrades must not exhaust an unfinished turn's crash allowance.
      if (
        continuationRun?.restartContinuationOfRunId !== undefined &&
        continuationRun.status !== "completed" &&
        continuationRun.status !== "waiting"
      ) {
        const previous = yield* outbox
          .get(`effect:restart-continuation:${continuationRun.restartContinuationOfRunId}`)
          .pipe(
            Effect.mapError(
              (cause) =>
                new ProviderRuntimeRecoveryError({
                  operation: "reconcile",
                  threadId: projection.thread.id,
                  cause,
                }),
            ),
          );
        if (Option.isSome(previous) && previous.value.request.type === "provider-runtime.continue")
          processLossCount += previous.value.request.processLossCount ?? 0;
      }
      const effects: Array<EffectOutbox.PendingOrchestrationEffectV2> = continuationRun
        ? [
            {
              id: `effect:restart-continuation:${continuationRun.id}`,
              commandId,
              threadId: projection.thread.id,
              request: {
                type: "provider-runtime.continue",
                sourceRunId: continuationRun.id,
                processLossCount,
              },
            },
          ]
        : [];
      const stoppedSessions = projection.providerSessions.filter(
        (candidate) => candidate.status !== "stopped" && candidate.status !== "error",
      ).length;
      let retiredEffects: number;
      let cancelledEffectIds: ReadonlyArray<string> = [];
      if (events.length === 0) {
        const retiredEffectIds = yield* outbox
          .cancelUnsettled({
            threadId: projection.thread.id,
            effectTypes: EffectOutbox.PROCESS_BOUND_EFFECT_TYPES,
            reason: detail,
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new ProviderRuntimeRecoveryError({
                  operation: "reconcile",
                  threadId: projection.thread.id,
                  cause: { detail, cause },
                }),
            ),
          );
        cancelledEffectIds = retiredEffectIds;
        retiredEffects = retiredEffectIds.length;
      } else {
        const result = yield* eventSink
          .commitCommand({
            commandId,
            threadId: projection.thread.id,
            commandType: "provider-runtime.reconcile",
            acceptedAt: now,
            events,
            effects,
            cancelUnsettledEffects: {
              effectTypes: EffectOutbox.PROCESS_BOUND_EFFECT_TYPES,
              reason: detail,
            },
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new ProviderRuntimeRecoveryError({
                  operation: "reconcile",
                  threadId: projection.thread.id,
                  cause,
                }),
            ),
          );
        retiredEffects = result.cancelledEffectCount;
      }
      return {
        terminalizedRuns: runs.length,
        stoppedSessions,
        closedRequests: requests.length,
        retiredEffects,
        cancelledEffectIds,
        resends,
      };
    },
  );

  const reconcile = Effect.fn("ProviderRuntimeRecoveryService.reconcile")(function* (
    trigger: "startup" | "shutdown",
    failedHandoff?: readonly HandoffTurn[],
  ) {
    const continueAfterRestart = yield* settings.getSettings.pipe(Effect.orElseSucceed(() => null));
    const candidates = failedHandoff
      ? handedThreadIds(failedHandoff)
      : yield* projections
          .getRecoveryThreadIds("runtime")
          .pipe(
            Effect.mapError(
              (cause) => new ProviderRuntimeRecoveryError({ operation: "read-projections", cause }),
            ),
          );
    let terminalizedRuns = 0;
    let stoppedSessions = 0;
    let closedRequests = 0;
    let retiredEffects = 0;
    const resends: Array<EffectOutbox.PendingOrchestrationEffectV2> = [];
    const stoppedThisPass = new Map<string, RecoverySession>(
      failedHandoff?.map((turn) => [turn.sessionId, turn.session] as const),
    );
    const threadIds = [...candidates];
    const scheduled = new Set(threadIds);
    const grouped = trigger === "shutdown" && threadIds.length > 1;
    const groupSize = grouped ? 32 : 1;
    for (let offset = 0; offset < threadIds.length;) {
      const group = threadIds.slice(offset, offset + groupSize);
      offset += group.length;
      const cancelledEffectIds: string[] = [];
      // Read and decide on the writer so shared sessions see earlier updates in this group.
      const reconcileGroup = Effect.gen(function* () {
        for (const threadId of group) {
          if (kept.has(threadId)) continue;
          const reconciled = yield* Effect.gen(function* () {
            const projection = yield* projections.getRuntimeRecoveryProjection(threadId).pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderRuntimeRecoveryError({
                    operation: "read-projections",
                    threadId,
                    cause,
                  }),
              ),
            );
            const enabled =
              !failedHandoff?.some(
                (turn) => turn.threadId === threadId && turn.requests.length > 0,
              ) &&
              continueAfterRestart !== null &&
              resolveProjectSettings(continueAfterRestart, projection.thread.projectId).settings
                .continueThreadsAfterServerUpdate;
            const result = yield* reconcileProjection(
              {
                ...projection,
                providerSessions: projection.providerSessions.filter(
                  (session) => !preserved.has(session.id),
                ),
              },
              trigger,
              enabled,
              stoppedThisPass,
            );
            return { projection, result };
          }).pipe(
            Effect.catchIf(
              (error) =>
                error.operation === "read-projections" && isUnreadableProjection(error.cause),
              () =>
                Effect.logWarning("Skipped an unreadable thread during runtime recovery", {
                  threadId,
                }).pipe(Effect.as(undefined)),
            ),
          );
          if (!reconciled) {
            if (failedHandoff) continue;
            const siblings = yield* projections.getNextRecoveryThreadIds(threadId).pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderRuntimeRecoveryError({
                    operation: "read-projections",
                    threadId,
                    cause,
                  }),
              ),
            );
            for (const sibling of siblings) {
              if (scheduled.has(sibling)) continue;
              scheduled.add(sibling);
              threadIds.push(sibling);
            }
            continue;
          }
          const { projection, result } = reconciled;
          for (const session of projection.providerSessions) {
            if (session.status !== "stopped" && session.status !== "error") {
              stoppedThisPass.set(session.id, session);
            }
          }
          cancelledEffectIds.push(...result.cancelledEffectIds);
          resends.push(...result.resends);
          terminalizedRuns += result.terminalizedRuns;
          stoppedSessions += result.stoppedSessions;
          closedRequests += result.closedRequests;
          retiredEffects += result.retiredEffects;
        }
      });
      yield* (grouped ? eventSink.withProviderBatch(reconcileGroup) : reconcileGroup).pipe(
        Effect.mapError((cause) =>
          isProviderRuntimeRecoveryError(cause)
            ? cause
            : new ProviderRuntimeRecoveryError({ operation: "reconcile", cause }),
        ),
      );
      // Eventless outbox cancellations also wait for the group's durable commit.
      if (cancelledEffectIds.length > 0) yield* outbox.signalCancellations(cancelledEffectIds);
    }
    // Activation can fail for one host after the global drain. Never drain a reattached sibling.
    const outboxReconciliation = failedHandoff
      ? { requeued: 0, cancelled: 0 }
      : yield* outbox.reconcileAfterProcessLoss.pipe(
          Effect.mapError(
            (cause) => new ProviderRuntimeRecoveryError({ operation: "drain-outbox", cause }),
          ),
        );
    // After the drain, which cancels every unsettled provider start. A crash before this write
    // leaves the run unstarted, so the next recovery sends it again.
    if (resends.length > 0) {
      yield* eventSink
        .writeWithEffects({ events: [], effects: resends })
        .pipe(
          Effect.mapError(
            (cause) => new ProviderRuntimeRecoveryError({ operation: "reconcile", cause }),
          ),
        );
    }
    return {
      terminalizedRuns,
      stoppedSessions,
      closedRequests,
      retiredEffects: retiredEffects + outboxReconciliation.cancelled,
      requeuedEffects: outboxReconciliation.requeued,
    } satisfies ProviderRuntimeReconciliationSummary;
  });

  const prepareForShutdown = Effect.gen(function* () {
    const enabled = yield* settings.getSettings.pipe(Effect.orElseSucceed(() => null));
    if (!enabled) return;
    const enabledProjects = Object.entries(enabled.projectSettingsOverrides)
      .filter(([, overrides]) => overrides.continueThreadsAfterServerUpdate === true)
      .map(([id]) => id);
    if (!enabled.continueThreadsAfterServerUpdate && enabledProjects.length === 0) return;
    const disabledProjects = Object.entries(enabled.projectSettingsOverrides)
      .filter(([, overrides]) => overrides.continueThreadsAfterServerUpdate === false)
      .map(([id]) => id);
    const threadIds = yield* projections.getRecoveryThreadIds(
      "restart-continuations",
      enabled.continueThreadsAfterServerUpdate
        ? { exclude: disabledProjects }
        : { include: enabledProjects },
    );
    yield* Effect.forEach(
      threadIds,
      (threadId) =>
        Effect.gen(function* () {
          if (kept.has(threadId)) return;
          const projection = yield* projections.getRuntimeRecoveryProjection(threadId);
          if (
            !resolveProjectSettings(enabled, projection.thread.projectId).settings
              .continueThreadsAfterServerUpdate
          )
            return;
          const run = restartContinuationRun(
            yield* rewindUnacceptedRuns(projection),
            yield* DateTime.now,
          );
          if (!run) return;
          const commandId = CommandId.make(`command:restart-prepare:${run.id}`);
          yield* eventSink.writeWithEffects({
            commandId,
            events: [],
            effects: [
              {
                id: `effect:restart-continuation:${run.id}`,
                commandId,
                threadId,
                request: {
                  type: "provider-runtime.continue",
                  sourceRunId: run.id,
                  processLossCount: 0,
                },
              },
            ],
          });
        }).pipe(
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterruptsOnly(cause),
            (cause) =>
              Effect.logWarning("Failed to prepare a restart continuation", { threadId, cause }),
          ),
        ),
      // Leave room in the four-reader pool for other shutdown reads.
      { concurrency: 2, discard: true },
    );
  }).pipe(
    Effect.withSpan("ProviderRuntimeRecoveryService.prepareForShutdown"),
    Effect.mapError((cause) => new ProviderRuntimeRecoveryError({ operation: "reconcile", cause })),
  );

  // Until launcher commit, the old host must remain claimable by a rolled-back server.
  const activateHandoffs = Effect.gen(function* () {
    // A replacement may have opted out or changed policy. Retire the last owner before
    // opening the worker gate, even if this server will only run ordinary continuations.
    if (linux && config) {
      const sessionIds = yield* projections
        .getHostedSessionIds()
        .pipe(
          Effect.mapError(
            (cause) => new ProviderRuntimeRecoveryError({ operation: "read-projections", cause }),
          ),
        );
      const hosted = new Set<string>(
        // Unreadable listings prove nothing, so check every session then.
        yield* Effect.promise(() =>
          hostedSessions(config.stateDir, sessionIds).catch(() => sessionIds),
        ),
      );
      yield* Effect.forEach(
        sessionIds.filter((id) => hosted.has(id) && !preserved.has(id)),
        closeParkedHost,
        { concurrency: 4, discard: true },
      );
    }
    const rejoin = starter?.rejoin;
    if (!manager || !rejoin) return;
    const activate = Effect.fnUntraced(function* (
      id: HandoffTurn["sessionId"],
      turns: readonly HandoffTurn[],
    ) {
      const activation = yield* Deferred.make<boolean>();
      const ok = yield* Effect.gen(function* () {
        for (const turn of turns) {
          // A single turn can take many pages to rejoin. Only time without progress
          // counts, and a turn waiting for its session's earlier turns hasn't started yet.
          const started = yield* Clock.monotonicTimeNanos;
          let deadline = started + REJOIN_IDLE_NANOS;
          const reportProgress = Clock.monotonicTimeNanos.pipe(
            Effect.map((now) => {
              deadline = now + REJOIN_IDLE_NANOS;
            }),
          );
          const stalled = Effect.gen(function* () {
            let nextLog = deadline;
            while (true) {
              const now = yield* Clock.monotonicTimeNanos;
              const remaining = deadline - now;
              if (remaining <= 0n) return false;
              if (now >= nextLog) {
                yield* Effect.logInfo("Still rejoining a provider turn during startup", {
                  threadId: turn.threadId,
                  seconds: Number((now - started) / 1_000_000_000n),
                });
                nextLog = now + REJOIN_IDLE_NANOS;
              }
              yield* Effect.sleep(Duration.nanos(remaining));
            }
          });
          const joined = yield* Effect.raceFirst(
            rejoin(turn, Deferred.await(activation), reportProgress),
            stalled,
          );
          if (!joined) return false;
        }
        return true;
      }).pipe(
        Effect.onExit((exit) => Deferred.succeed(activation, Exit.isSuccess(exit) && exit.value)),
      );
      for (const threadId of handedThreadIds(turns)) kept.delete(threadId);
      preserved.delete(id);
      if (!ok) {
        // Preserve live questions for reconciliation as answerable messages.
        yield* manager
          .release({ providerSessionId: id, reason: "server_shutdown" })
          .pipe(Effect.ignore);
        yield* closeParkedHost(id);
        // The worker withholds automatic continuation while this host may still be running.
        yield* reconcile("startup", turns);
      }
    });
    // Each parked host expires independently. Claim every live process now, even
    // when other processes have long histories. Turns on one host stay serial.
    yield* Effect.forEach([...preserved], ([id, turns]) => activate(id, turns), {
      concurrency: "unbounded",
      discard: true,
    });
  }).pipe(Effect.withSpan("ProviderRuntimeRecoveryService.activateHandoffs"));
  const recover = Effect.gen(function* () {
    yield* collectHandoffs("startup");
    return (yield* reconcile("startup")) satisfies ProviderRuntimeRecoverySummary;
  });

  return ProviderRuntimeRecoveryService.of({
    reconcile,
    prepareForShutdown,
    recover,
    activateHandoffs,
    ...(durable || durableClaude ? { parkForUpdate: collectHandoffs("shutdown") } : {}),
    ...(durable && environment.T3CODE_RESTART_READINESS === "1"
      ? { reserveRestart, answerRestart: answer, reserveUpdate }
      : {}),
  });
});

export const layer = Layer.effect(ProviderRuntimeRecoveryService, make);
