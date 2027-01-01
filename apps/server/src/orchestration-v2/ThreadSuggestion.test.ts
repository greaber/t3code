import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2Command,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2ThreadSuggestionInput,
  ProjectId,
  ProviderInstanceId,
  RuntimeRequestId,
  ThreadId,
  threadSuggestionMessageId,
  TurnItemId,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import { threadShellFromProjection } from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import { type CapturedTurn, makeCapturingCodexAdapter } from "./testkit/CapturingCodexAdapter.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import { checkThreadSuggestion, setThreadSuggestion } from "./ThreadSuggestion.ts";

const threadId = ThreadId.make("thread");
const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "test-model" };
const suggestion: OrchestrationV2ThreadSuggestionInput = {
  headline: "Merge it?",
  reason: "Checks passed an hour ago.",
  drafts: [
    { label: "Merge", text: "Merge it." },
    { label: "Wait", text: "Wait for the second review." },
  ],
  order: 2,
};

type Dispatch = Orchestrator.OrchestratorV2["Service"]["dispatch"];
type Message = Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>;

const message = (id: string, fields: Partial<Message> = {}): Message => ({
  type: "message.dispatch",
  commandId: CommandId.make(`send:${id}`),
  threadId,
  messageId: MessageId.make(id),
  text: id,
  attachments: [],
  dispatchMode: { type: "start_immediately" },
  createdBy: "user",
  creationSource: "web",
  ...fields,
});

/** One thread that has finished a turn, so it has a provider session and can hold requests. */
const withThread = <E, R>(
  test: (ctx: {
    readonly dispatch: Dispatch;
    readonly drain: Effect.Effect<void>;
    /** The runs a message started or queued: a repeat can wait in the queue unseen by the agent. */
    readonly runsOf: (messageId: MessageId) => Effect.Effect<number>;
    readonly current: Effect.Effect<{
      readonly id: string;
      readonly headline: string;
    } | null>;
    readonly set: (
      input?: OrchestrationV2ThreadSuggestionInput | null,
    ) => Effect.Effect<void, never, SecureRandom.SecureRandom>;
    /** A question is answered by message unless `live`, when its provider waits for the answer. */
    readonly ask: (
      kind: OrchestrationV2RuntimeRequest["kind"],
      live?: boolean,
    ) => Effect.Effect<RuntimeRequestId>;
  }) => Effect.Effect<void, E, R>,
) =>
  Effect.gen(function* () {
    const captured = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
    const adapter = makeCapturingCodexAdapter(captured, { response: "Done.", modelSelection });
    const layerDatabase = SqlitePersistence.layerMemory;
    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provideMerge(
        ProviderReplayHarness.layerWithRegistry(
          { name: "thread-suggestion" },
          ProviderAdapterRegistry.layerSingle(adapter),
          { databaseLayer: layerDatabase, runEffectWorker: false },
        ),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
      Layer.provideMerge(layerDatabase),
      Layer.provideMerge(NodeCrypto.layer),
    );
    yield* Effect.gen(function* () {
      const { dispatch, streamDomainEvents } = yield* Orchestrator.OrchestratorV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const sink = yield* EventSink.EventSinkV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const drain = worker.drain().pipe(Effect.asVoid, Effect.orDie);
      yield* dispatch({
        type: "thread.create",
        commandId: CommandId.make("create"),
        threadId,
        projectId: ProjectId.make("project"),
        title: "Thread",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      const finished = yield* streamDomainEvents.pipe(
        Stream.filter(
          (event: OrchestrationV2DomainEvent) =>
            event.type === "run.updated" && event.payload.status === "completed",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped,
      );
      yield* dispatch(message("first"));
      yield* drain;
      yield* Fiber.join(finished);
      yield* drain;

      const ask = (kind: OrchestrationV2RuntimeRequest["kind"], live = kind !== "user_input") =>
        Effect.gen(function* () {
          const { providerSessions } = yield* threads.getThreadRecords(threadId, [
            "providerSessions",
          ]);
          const now = yield* DateTime.now;
          const requestId = RuntimeRequestId.make(`request:${kind}`);
          const nodeId = NodeId.make(`node:${kind}`);
          yield* sink.write({
            events: [
              {
                id: EventId.make(`event:${kind}`),
                type: "runtime-request.updated",
                threadId,
                nodeId,
                occurredAt: now,
                payload: {
                  id: requestId,
                  nodeId,
                  providerTurnId: null,
                  nativeRequestRef: null,
                  kind,
                  status: "pending",
                  responseCapability: live
                    ? { type: "live", providerSessionId: providerSessions[0]!.id }
                    : { type: "message" },
                  createdAt: now,
                  resolvedAt: null,
                },
              },
              ...(kind === "user_input"
                ? [
                    {
                      id: EventId.make(`item-event:${kind}`),
                      type: "turn-item.updated" as const,
                      threadId,
                      nodeId,
                      occurredAt: now,
                      payload: {
                        id: TurnItemId.make(`item:${kind}`),
                        type: "user_input_request" as const,
                        threadId,
                        runId: null,
                        nodeId,
                        providerThreadId: null,
                        providerTurnId: null,
                        nativeItemRef: null,
                        parentItemId: null,
                        ordinal: 99,
                        status: "waiting" as const,
                        title: null,
                        startedAt: now,
                        completedAt: null,
                        updatedAt: now,
                        requestId,
                        questions: [
                          { id: "color", header: "Color", question: "Which color?", options: [] },
                        ],
                      },
                    },
                  ]
                : []),
            ],
          });
          return requestId;
        }).pipe(Effect.orDie);

      yield* test({
        dispatch,
        drain,
        ask,
        runsOf: (messageId) =>
          threads.getThreadRecords(threadId, ["runs"]).pipe(
            Effect.map(({ runs }) => runs.filter((run) => run.userMessageId === messageId).length),
            Effect.orDie,
          ),
        // Read from the shell, which is where clients take it from.
        current: threads.getThreadShell(threadId).pipe(
          Effect.map((shell) => shell?.suggestion ?? null),
          Effect.orDie,
        ),
        set: (input = suggestion) =>
          setThreadSuggestion(threadId, input).pipe(
            Effect.provideService(ThreadManagementService.ThreadManagementService, threads),
            Effect.orDie,
          ),
      });
    }).pipe(Effect.scoped, Effect.provide(layerTest));
  });

it.effect("a new suggestion replaces the old one, and neither counts as activity", () =>
  withThread(({ current, set }) =>
    Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const before = yield* threads.getThreadShell(threadId);
      yield* TestClock.adjust("1 second");
      yield* set();
      const first = yield* current;
      yield* TestClock.adjust("1 second");
      yield* set({ ...suggestion, headline: "Release it?" });
      const second = yield* current;
      assert.equal(second?.headline, "Release it?");
      assert.notEqual(second?.id, first?.id);
      const after = yield* threads.getThreadShell(threadId);
      assert.deepEqual(after?.updatedAt, before?.updatedAt);
      yield* set(null);
      assert.isNull(yield* current);
      const { turnItems } = yield* threads.getThreadRecords(threadId, ["turnItems"]);
      assert.isFalse(
        turnItems.some((item) => item.type === "system_notice" && item.suggestionHistory),
      );
    }),
  ),
);

it.effect.each(["native", "v1_import"])(
  "dismissing a suggestion neither bumps activity nor adds a card to an existing fork (%s)",
  (origin) =>
    withThread(({ current, set, dispatch }) =>
      Effect.gen(function* () {
        const threads = yield* ThreadManagementService.ThreadManagementService;
        if (origin === "v1_import") {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`UPDATE orchestration_v2_projection_threads
            SET payload_json = json_set(payload_json, '$.historyOrigin', 'v1_import')
            WHERE thread_id = ${threadId}`;
        }
        const targetThreadId = ThreadId.make("fork");
        const { runs } = yield* threads.getThreadRecords(threadId, ["runs"]);
        yield* dispatch({
          type: "thread.fork",
          commandId: CommandId.make("fork-before-card"),
          sourceThreadId: threadId,
          targetThreadId,
          sourcePoint: { type: "run", runId: runs[0]!.id },
          createdBy: "user",
          creationSource: "web",
        });
        const before = yield* threads.getThreadShell(threadId);
        const forkBefore = yield* threads.getThreadShell(targetThreadId);
        const page = threads.getTimelinePage(targetThreadId, { view: "activity", limit: 20 });
        const beforePage = yield* page;
        yield* TestClock.adjust("1 second");
        yield* set();
        yield* TestClock.adjust("1 second");
        yield* dispatch({
          type: "thread.suggestion.dismiss",
          commandId: CommandId.make("dismiss-after-fork"),
          threadId,
          suggestionId: (yield* current)!.id,
        });
        const after = yield* threads.getThreadShell(threadId);
        assert.deepEqual(after?.updatedAt, before?.updatedAt);
        assert.equal(after?.itemCount, before!.itemCount + 1);
        assert.equal((yield* page).totalItems, beforePage.totalItems);
        const fork = yield* threads.getThreadSnapshot(targetThreadId);
        const window = yield* threads.getThreadSnapshotWindow(targetThreadId, { rowLimit: 20 });
        assert.deepEqual(
          window.projection.visibleTurnItems.map((row) => row.item.id),
          fork.projection.visibleTurnItems.map((row) => row.item.id),
        );
        assert.isFalse(
          fork.projection.visibleTurnItems.some(
            ({ item }) => item.type === "system_notice" && item.suggestionHistory,
          ),
        );
        assert.equal(
          (yield* threads.getThreadShell(targetThreadId))?.itemCount,
          forkBefore?.itemCount,
        );
      }),
    ),
);

it.effect("a watcher discussion needs a different, existing thread", () =>
  withThread(({ current }) =>
    Effect.gen(function* () {
      for (const watcherThreadId of [threadId, ThreadId.make("unknown")]) {
        const error = yield* Effect.flip(
          setThreadSuggestion(threadId, { ...suggestion, watcherThreadId }),
        );
        assert.equal(error._tag, "ThreadSuggestionRefusedError");
        assert.isNull(yield* current);
      }
    }),
  ),
);

it.effect("a personal reply keeps the watcher's card just before it, outside agent messages", () =>
  withThread(({ dispatch, set, drain }) =>
    Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const watcherThreadId = ThreadId.make("overview");
      yield* dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-watcher"),
        threadId: watcherThreadId,
        projectId: ProjectId.make("project"),
        title: "Overview",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* set({ ...suggestion, watcherThreadId, recommendation: "Give it more time." });
      yield* dispatch(message("Why stop now?"));
      yield* drain;
      const { turnItems, messages } = yield* threads.getThreadRecords(threadId, [
        "turnItems",
        "messages",
      ]);
      const card = turnItems.find(
        (item) => item.type === "system_notice" && item.suggestionHistory,
      );
      assert(card?.type === "system_notice");
      assert.deepInclude(card.suggestionHistory?.suggestion, {
        ...suggestion,
        watcherThreadId,
        recommendation: "Give it more time.",
      });
      const reply = turnItems.find(
        (item) => item.type === "user_message" && item.text === "Why stop now?",
      );
      assert.equal(turnItems.at(turnItems.indexOf(card) + 1), reply);
      assert.isAbove(turnItems.indexOf(card), 0);
      assert.deepEqual(
        messages.filter((entry) => entry.role === "user").map((entry) => entry.text),
        ["first", "Why stop now?"],
      );
    }),
  ),
);

it.effect.each([
  { rule: "a message from the user", clears: true, act: () => Effect.succeed(message("mine")) },
  {
    rule: "a message from an agent",
    clears: false,
    act: () => Effect.succeed(message("theirs", { createdBy: "agent", creationSource: "mcp" })),
  },
  {
    rule: "a message the server sends again",
    clears: false,
    act: () =>
      Effect.succeed(
        message("first", { commandId: CommandId.make("command:steer-follow-up:effect") }),
      ),
  },
  {
    rule: "an answer to a question",
    clears: false,
    act: ({ ask }) =>
      Effect.map(ask("user_input"), (requestId) => ({
        type: "runtime-request.respond",
        commandId: CommandId.make("answer"),
        threadId,
        requestId,
        answers: { color: "Blue" },
      })),
  },
  {
    rule: "an answer to an approval",
    clears: false,
    act: ({ ask }) =>
      Effect.map(ask("command"), (requestId) => ({
        type: "runtime-request.respond",
        commandId: CommandId.make("approve"),
        threadId,
        requestId,
        decision: "decline",
      })),
  },
  {
    rule: "dismissing it",
    clears: true,
    act: ({ id }) =>
      Effect.succeed({
        type: "thread.suggestion.dismiss",
        commandId: CommandId.make("dismiss"),
        threadId,
        suggestionId: id,
      }),
  },
  {
    rule: "dismissing the one it replaced",
    clears: false,
    act: () =>
      Effect.succeed({
        type: "thread.suggestion.dismiss",
        commandId: CommandId.make("dismiss-old"),
        threadId,
        suggestionId: "an-older-one",
      }),
  },
  {
    rule: "settling",
    clears: true,
    act: () =>
      Effect.succeed({ type: "thread.settle", commandId: CommandId.make("settle"), threadId }),
  },
  {
    rule: "snoozing",
    clears: true,
    act: () =>
      Effect.succeed({
        type: "thread.snooze",
        commandId: CommandId.make("snooze"),
        threadId,
        snoozedUntil: "2099-01-01T00:00:00.000Z",
      }),
  },
  {
    rule: "archiving",
    clears: true,
    act: () =>
      Effect.succeed({ type: "thread.archive", commandId: CommandId.make("archive"), threadId }),
  },
  {
    rule: "opening the thread",
    clears: false,
    act: () =>
      Effect.succeed({
        type: "thread.visit",
        commandId: CommandId.make("visit"),
        threadId,
        visitedAt: "2099-01-01T00:00:00.000Z",
        opened: true,
      }),
  },
] satisfies ReadonlyArray<{
  readonly rule: string;
  readonly clears: boolean;
  readonly act: (ctx: {
    readonly id: string;
    readonly ask: (kind: OrchestrationV2RuntimeRequest["kind"]) => Effect.Effect<RuntimeRequestId>;
  }) => Effect.Effect<OrchestrationV2Command>;
}>)("$rule clears it: $clears", ({ act, clears }) =>
  withThread(({ ask, current, dispatch, drain, set }) =>
    Effect.gen(function* () {
      yield* set();
      const id = (yield* current)!.id;
      const command = yield* act({ id, ask });
      yield* dispatch(command);
      yield* drain;
      assert.equal((yield* current)?.id, clears ? undefined : id);
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const { turnItems } = yield* threads.getThreadRecords(threadId, ["turnItems"]);
      const history = turnItems.flatMap((item) =>
        item.type === "system_notice" && item.suggestionHistory
          ? [item.suggestionHistory.suggestion.id]
          : [],
      );
      const keepsHistory =
        clears &&
        (command.type === "message.dispatch" || command.type === "thread.suggestion.dismiss");
      assert.deepEqual(history, keepsHistory ? [id] : []);
    }),
  ),
);

it.effect("two devices sending the same draft deliver it once", () =>
  withThread(({ current, dispatch, drain, runsOf, set }) =>
    Effect.gen(function* () {
      yield* set();
      const messageId = threadSuggestionMessageId((yield* current)!.id, 0);
      const send = (device: string) => dispatch(message(device, { messageId, text: "Merge it." }));
      yield* Effect.all([send("phone"), send("laptop")], { concurrency: "unbounded" });
      yield* drain;
      yield* send("phone-again");
      yield* drain;
      assert.equal(yield* runsOf(messageId), 1);
      assert.isNull(yield* current);
      // A newer suggestion is not the business of a late copy of an older draft.
      yield* set({ ...suggestion, headline: "Release it?" });
      yield* send("tablet");
      yield* drain;
      assert.equal((yield* current)?.headline, "Release it?");
      assert.equal(yield* runsOf(messageId), 1);
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const { turnItems } = yield* threads.getThreadRecords(threadId, ["turnItems"]);
      assert.lengthOf(
        turnItems.filter((item) => item.type === "system_notice" && item.suggestionHistory),
        1,
      );
    }),
  ),
);

it.effect.each<{
  readonly meanwhile: string;
  readonly draft?: number;
  readonly commandId?: string;
  readonly act: ReadonlyArray<(id: string) => OrchestrationV2Command> | "replace";
}>([
  {
    meanwhile: "another device sent the other draft",
    act: [(id) => message("laptop", { messageId: threadSuggestionMessageId(id, 1) })],
  },
  {
    meanwhile: "it was dismissed",
    act: [
      (id) => ({
        type: "thread.suggestion.dismiss",
        commandId: CommandId.make("dismiss"),
        threadId,
        suggestionId: id,
      }),
    ],
  },
  { meanwhile: "a newer suggestion replaced it", act: "replace" },
  {
    meanwhile: "the thread was snoozed",
    act: [
      () => ({
        type: "thread.snooze",
        commandId: CommandId.make("snooze"),
        threadId,
        snoozedUntil: "2099-01-01T00:00:00.000Z",
      }),
    ],
  },
  {
    meanwhile: "the thread was settled",
    act: [() => ({ type: "thread.settle", commandId: CommandId.make("settle"), threadId })],
  },
  { meanwhile: "nothing, but it names a draft that does not exist", draft: 2, act: [] },
  {
    meanwhile: "it was replaced, and the sender poses as the server",
    commandId: "command:unread-steer:run:message",
    act: "replace",
  },
])("refuses a late draft and changes nothing when $meanwhile", ({ act, draft = 0, commandId }) =>
  withThread(({ current, dispatch, drain, runsOf, set }) =>
    Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      yield* set();
      const { id } = (yield* current)!;
      if (act === "replace") yield* set({ ...suggestion, headline: "Release it?" });
      else for (const command of act) yield* dispatch(command(id));
      yield* drain;
      const before = yield* threads.getThreadShell(threadId);
      const messageId = threadSuggestionMessageId(id, draft);
      const refused = yield* dispatch(
        message("phone", {
          messageId,
          ...(commandId === undefined ? {} : { commandId: CommandId.make(commandId) }),
        }),
      ).pipe(Effect.flip);
      yield* drain;
      assert.include(String(refused.cause), "This suggestion is no longer current.");
      assert.equal(yield* runsOf(messageId), 0);
      assert.deepEqual(yield* threads.getThreadShell(threadId), before);
    }),
  ),
);

it.effect.each([
  { kind: "user_input", mode: "start_immediately" },
  { kind: "user_input", mode: "queue_after_active" },
  { kind: "command", mode: "start_immediately" },
] as const)("a draft waits for an open $kind ($mode)", ({ kind, mode }) =>
  withThread(({ ask, current, dispatch, drain, runsOf, set }) =>
    Effect.gen(function* () {
      yield* set();
      const { id } = (yield* current)!;
      const messageId = threadSuggestionMessageId(id, 0);
      const send = (device: string) =>
        dispatch(message(device, { messageId, dispatchMode: { type: mode } }));
      const requestId = yield* ask(kind);
      const refused = yield* send("early").pipe(Effect.flip);
      yield* drain;
      assert.include(String(refused.cause), "Answer the open question or approval first.");
      assert.equal(yield* runsOf(messageId), 0);
      assert.equal((yield* current)?.id, id);

      yield* dispatch({
        type: "runtime-request.respond",
        commandId: CommandId.make("respond"),
        threadId,
        requestId,
        ...(kind === "user_input" ? { answers: { color: "Blue" } } : { decision: "decline" }),
      });
      yield* drain;
      yield* send("after");
      yield* drain;
      assert.equal(yield* runsOf(messageId), 1);
      assert.isNull(yield* current);
    }),
  ),
);

it.effect("the thread list carries what a pending question asks", () =>
  withThread(({ ask }) =>
    Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      yield* ask("user_input");
      const shell = yield* threads.getThreadShell(threadId);
      assert.deepEqual(shell?.pendingRuntimeRequest?.questions, ["Which color?"]);
      const projection = yield* threads.getThreadProjection(threadId);
      assert.deepEqual(
        threadShellFromProjection(projection).pendingRuntimeRequest?.questions,
        ["Which color?"],
      );
      yield* ask("command");
      const approval = yield* threads.getThreadShell(threadId);
      assert.equal(approval?.pendingRuntimeRequest?.kind, "command");
      assert.isUndefined(approval?.pendingRuntimeRequest?.questions);
    }),
  ),
);

it.effect("answering a live question after its thread's snooze ran out keeps the suggestion", () =>
  withThread(({ ask, current, dispatch, drain, set }) =>
    Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const snoozedUntil = Effect.map(
        threads.getThreadShell(threadId),
        (shell) => shell?.snoozedUntil ?? null,
      );
      const requestId = yield* ask("user_input", true);
      yield* dispatch({
        type: "thread.snooze",
        commandId: CommandId.make("snooze"),
        threadId,
        snoozedUntil: DateTime.formatIso(DateTime.add(yield* DateTime.now, { minutes: 1 })),
      });
      // Short, or the idle provider session closes and takes its question with it.
      yield* TestClock.adjust("2 minutes");
      yield* set();
      const id = (yield* current)?.id;
      // The snooze ran out but is still recorded, so the answer is what clears it.
      assert.isNotNull(yield* snoozedUntil);
      yield* dispatch({
        type: "runtime-request.respond",
        commandId: CommandId.make("answer"),
        threadId,
        requestId,
        answers: { color: "Blue" },
      });
      yield* drain;
      assert.isNull(yield* snoozedUntil);
      assert.isDefined(id);
      assert.equal((yield* current)?.id, id);
    }),
  ),
);

it.effect("a sign-in refresh does not hold a draft back", () =>
  withThread(({ ask, current, dispatch, drain, runsOf, set }) =>
    Effect.gen(function* () {
      yield* set();
      const messageId = threadSuggestionMessageId((yield* current)!.id, 0);
      yield* ask("auth_refresh");
      yield* dispatch(message("phone", { messageId }));
      yield* drain;
      assert.equal(yield* runsOf(messageId), 1);
    }),
  ),
);

it.effect("a move to another environment clears it once the thread has left", () =>
  withThread(({ current, dispatch, set }) =>
    Effect.gen(function* () {
      yield* set();
      const destination = {
        handoffId: "move",
        environmentId: EnvironmentId.make("box"),
        label: "Box",
      };
      const move = { type: "thread.handoff.update" as const, threadId };
      yield* dispatch({
        ...move,
        commandId: CommandId.make("departing"),
        expected: null,
        handoff: { ...destination, state: "departing", projectId: ProjectId.make("project") },
      });
      // The move can still fail and leave the thread here.
      assert.isNotNull(yield* current);
      const target = ThreadId.make("working-thread");
      const card = { ...suggestion, watcherThreadId: threadId };
      assert.equal(
        (yield* Effect.flip(setThreadSuggestion(target, card)))._tag,
        "ThreadSuggestionRefusedError",
      );
      yield* dispatch({
        ...move,
        commandId: CommandId.make("departed"),
        expected: "departing",
        handoff: { ...destination, state: "departed", threadId: ThreadId.make("on-box") },
      });
      assert.isNull(yield* current);
      assert.equal(
        (yield* Effect.flip(setThreadSuggestion(target, card)))._tag,
        "ThreadSuggestionRefusedError",
      );
    }),
  ),
);

const withDraft = (text: string) => ({ ...suggestion, drafts: [{ label: "Send", text }] });

it.each([
  [{ ...suggestion, headline: "Merge\u200B it?" }, "headline has hidden characters"],
  [{ ...suggestion, headline: "Merge\nit?" }, "headline has a line break"],
  [{ ...suggestion, headline: "x".repeat(121) }, "headline is longer than 120 characters"],
  [{ ...suggestion, reason: "  " }, "reason is empty"],
  [{ ...suggestion, recommendation: "x".repeat(301) }, "recommendation is longer than 300"],
  [{ ...suggestion, recommendation: "Merge\u200B it." }, "recommendation has hidden characters"],
  [{ ...suggestion, recommendedDraft: "Later" }, "recommendedDraft is not the label of one of"],
  [
    { ...suggestion, drafts: suggestion.drafts.map((draft) => ({ ...draft, label: "Go" })) },
    "drafts have the same label",
  ],
  [{ ...suggestion, drafts: [{ label: "", text: "Hi" }] }, "draft 1 label is empty"],
  [withDraft("x".repeat(4_001)), "draft 1 text is longer than 4000 characters"],
  [withDraft("Merge\u{E0041} it."), "draft 1 text has hidden characters"],
  [withDraft(" /compact"), 'draft 1 text starts with "/"'],
  [withDraft("Run $deploy now"), "draft 1 text mentions a skill"],
  [
    { ...suggestion, watcherThreadId: ThreadId.make("overview"), reason: "Run $deploy now" },
    "discussion text mentions a skill",
  ],
  [withDraft("[x](t3-citation://v1/a/b/c)"), "draft 1 text has a citation or context link"],
  [withDraft("[x](t3-context://v1/file/a)"), "draft 1 text has a citation or context link"],
])("refuses a suggestion a client could not show and send as it is (%#)", (input, problem) => {
  const checked = checkThreadSuggestion(input);
  assert.isTrue(Result.isFailure(checked));
  assert.include(Result.isFailure(checked) ? checked.failure.message : "", problem);
});

it("allows a path as a quoted watcher headline", () => {
  const input = {
    ...suggestion,
    watcherThreadId: ThreadId.make("watcher"),
    headline: "/tmp is full",
  };
  assert.equal(Result.getOrThrow(checkThreadSuggestion(input)).headline, input.headline);
});

it("keeps text as written apart from line endings and outer space", () => {
  const checked = checkThreadSuggestion(withDraft("  It costs $100k.\r\n\r\nGo ahead 👩‍💻 @me/x\n"));
  assert.deepEqual(
    Result.getOrThrow(checked).drafts[0]?.text,
    "It costs $100k.\n\nGo ahead 👩‍💻 @me/x",
  );
});

it("puts the recommended draft first and keeps the order without one", () => {
  const labels = (input: OrchestrationV2ThreadSuggestionInput) =>
    Result.getOrThrow(checkThreadSuggestion(input)).drafts.map(({ label }) => label);
  assert.deepEqual(labels(suggestion), ["Merge", "Wait"]);
  assert.deepEqual(labels({ ...suggestion, recommendedDraft: " Wait " }), ["Wait", "Merge"]);
});

it.effect("refuses a thread that Needs you would not show, and one that does not exist", () =>
  withThread(({ dispatch }) =>
    Effect.gen(function* () {
      const refusal = (id: ThreadId) =>
        setThreadSuggestion(id, suggestion).pipe(
          Effect.flip,
          Effect.map((error) => error.message),
        );
      yield* dispatch({
        type: "thread.snooze",
        commandId: CommandId.make("snooze"),
        threadId,
        snoozedUntil: "2099-01-01T00:00:00.000Z",
      });
      assert.include(yield* refusal(threadId), "is snoozed");
      yield* dispatch({ type: "thread.settle", commandId: CommandId.make("settle"), threadId });
      assert.include(yield* refusal(threadId), "is settled");
      yield* dispatch({ type: "thread.archive", commandId: CommandId.make("archive"), threadId });
      assert.include(yield* refusal(threadId), "is archived");
      assert.include(yield* refusal(ThreadId.make("missing")), "was not found");
      const delegated = ThreadId.make("delegated");
      yield* dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-delegated"),
        threadId: delegated,
        projectId: ProjectId.make("project"),
        title: "Delegated",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        linkOrigin: { sessionId: "link", label: "Box" },
        delegatedFrom: {
          environmentId: EnvironmentId.make("box"),
          threadId: ThreadId.make("parent"),
          title: "Parent",
        },
        createdBy: "agent",
        creationSource: "mcp",
      });
      assert.include(yield* refusal(delegated), "was delegated from another environment");
      // Clearing a thread that holds none is not an error, so a script can always clear.
      yield* setThreadSuggestion(threadId, null);
    }),
  ),
);
