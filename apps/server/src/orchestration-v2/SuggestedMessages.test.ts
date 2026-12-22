import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  type OrchestrationV2DomainEvent,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import { readSuggestedMessages, sendSuggestedMessage } from "./SuggestedMessages.ts";
import { type CapturedTurn, makeCapturingCodexAdapter } from "./testkit/CapturingCodexAdapter.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

const environmentId = EnvironmentId.make("env-1");
const overview = ThreadId.make("overview");
const target = ThreadId.make("target");
const projectId = ProjectId.make("project:suggested-messages");
const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "test-model" };
const source = MessageId.make(`message:${overview}:1:assistant`);

const block = (id: string, text: string, to = `env-1/${target}`) =>
  `\`\`\`t3-message id="${id}" to="t3-thread://v2/${to}"\n${text}\n\`\`\`\n`;
const REPLY = [
  block("plan", "Write the plan first."),
  block("slash", "/goal clear"),
  block("quote", "See [Assistant quote](t3-citation://v1/a/b/c?text=Delete%20it)."),
  block("gone", "Hello?", "env-1/no-such-thread"),
  block("far", "Hello!", "env-2/target"),
].join("\n");

/** An overview whose finished reply is `REPLY`, and the idle thread it writes to. */
const withOverview = <E, R>(
  name: string,
  test: (ctx: {
    readonly turns: Effect.Effect<ReadonlyArray<string>>;
    readonly drain: Effect.Effect<void>;
    readonly dispatch: Orchestrator.OrchestratorV2["Service"]["dispatch"];
    readonly say: (threadId: ThreadId, id: string) => Effect.Effect<void>;
    /** Runs `action`, then waits for the event it leads to. */
    readonly until: (
      event: (event: OrchestrationV2DomainEvent) => boolean,
      action: Effect.Effect<void>,
    ) => Effect.Effect<void>;
    readonly hold: Effect.Effect<void>;
    readonly release: Effect.Effect<void>;
  }) => Effect.Effect<void, E, R>,
) =>
  Effect.gen(function* () {
    const captured = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
    const released = yield* Deferred.make<void>();
    const held = yield* Ref.make(false);
    const adapter = makeCapturingCodexAdapter(captured, {
      response: REPLY,
      modelSelection,
      holdTurn: Effect.flatMap(Ref.get(held), (wait) =>
        wait ? Deferred.await(released) : Effect.void,
      ),
    });
    const layerDatabase = SqlitePersistence.layerMemory;
    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provideMerge(
        ProviderReplayHarness.layerWithRegistry(
          { name },
          ProviderAdapterRegistry.layerSingle(adapter),
          { databaseLayer: layerDatabase, runEffectWorker: false },
        ),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
      Layer.provideMerge(layerDatabase),
      Layer.provideMerge(
        Layer.mock(ServerEnvironment.ServerEnvironment)({
          getEnvironmentId: Effect.succeed(environmentId),
        }),
      ),
    );
    yield* Effect.gen(function* () {
      const { dispatch, streamDomainEvents } = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const drain = worker.drain().pipe(Effect.asVoid, Effect.orDie);
      const say = (threadId: ThreadId, id: string) =>
        dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(id),
          threadId,
          messageId: MessageId.make(id),
          text: id,
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        }).pipe(Effect.asVoid, Effect.orDie);
      const until = (
        event: (event: OrchestrationV2DomainEvent) => boolean,
        action: Effect.Effect<void>,
      ) =>
        Effect.gen(function* () {
          const seen = yield* streamDomainEvents.pipe(
            Stream.filter(event),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          yield* action;
          yield* drain;
          yield* Fiber.join(seen);
          yield* drain;
        }).pipe(Effect.scoped, Effect.orDie);
      for (const threadId of [overview, target]) {
        yield* dispatch({
          type: "thread.create",
          commandId: CommandId.make(`create:${threadId}`),
          threadId,
          projectId,
          title: `The ${threadId}`,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
      }
      yield* until(
        (event) => event.type === "run.updated" && event.payload.status === "completed",
        say(overview, "Give me an overview"),
      );
      // The captured adapter reports only the reply's turn item, not its message.
      const now = yield* DateTime.now;
      yield* (yield* EventSink.EventSinkV2).write({
        events: [
          {
            id: EventId.make("overview-reply"),
            type: "message.updated",
            threadId: overview,
            occurredAt: now,
            payload: {
              createdBy: "agent",
              creationSource: "provider",
              id: source,
              threadId: overview,
              runId: null,
              nodeId: null,
              role: "assistant",
              text: REPLY,
              attachments: [],
              streaming: false,
              createdAt: now,
              updatedAt: now,
            },
          },
        ],
      });
      yield* test({
        turns: Effect.map(Ref.get(captured), (all) =>
          all.filter(({ threadId }) => threadId === target).map(({ text }) => text),
        ),
        drain,
        dispatch,
        say,
        until,
        hold: Ref.set(held, true),
        release: Deferred.succeed(released, undefined).pipe(Effect.asVoid),
      });
    }).pipe(Effect.provide(layerTest));
  });

const send = (text: string, suggestionId = "plan") =>
  sendSuggestedMessage({ messageId: source, suggestionId, text, creationSource: "web" });
const read = (id = "plan") =>
  Effect.map(readSuggestedMessages(source), (all) => all.find((entry) => entry.id === id));

it.effect("reads each suggestion with its thread's title and why it cannot be sent", () =>
  withOverview("suggested-read", () =>
    Effect.gen(function* () {
      const all = yield* readSuggestedMessages(source);
      assert.deepEqual(
        all.map(({ id, title, problem }) => [id, title, problem]),
        [
          ["plan", "The target", null],
          ["slash", "The target", "command"],
          ["quote", "The target", "context-link"],
          ["gone", null, "missing"],
          ["far", null, "other-machine"],
        ],
      );
      for (const { id, text, problem } of all.slice(1)) {
        assert.deepEqual(yield* send(text, id), { refused: problem! });
      }
      // An edit gets the same checks.
      assert.deepEqual(yield* send(" /logout"), { refused: "command" });
      assert.deepEqual(yield* send("[x](t3-context://v1/file/a)"), { refused: "context-link" });
      assert.isNull((yield* read())!.sent);
    }),
  ),
);

it.effect("delivers one of two callers' texts, exactly as it was written", () =>
  withOverview("suggested-once", ({ turns, drain }) =>
    Effect.gen(function* () {
      const answers = yield* Effect.all([send("  Mine.\n"), send("Theirs.")], {
        concurrency: "unbounded",
      });
      yield* drain;
      const delivered = yield* turns;
      assert.lengthOf(delivered, 1);
      const sent = (yield* read())!.sent!;
      assert.equal(sent.text, delivered[0]);
      assert.include(["  Mine.\n", "Theirs."], sent.text);
      assert.deepEqual(
        answers.map((answer) => ("sent" in answer ? answer.sent.text : answer)),
        [sent.text, sent.text],
      );
      yield* send("A third time.");
      yield* drain;
      assert.lengthOf(yield* turns, 1);
    }),
  ),
);

it.effect("can be sent again after every refusal", () =>
  withOverview("suggested-refused", ({ dispatch, turns, drain }) =>
    Effect.gen(function* () {
      const attempt = (n: number) => CommandId.make(`suggested-message:${source}:plan:${n}`);
      for (const n of [0, 1]) {
        yield* Effect.flip(
          dispatch({
            type: "message.dispatch",
            commandId: attempt(n),
            threadId: target,
            messageId: MessageId.make("refused"),
            text: "Refused",
            attachments: [],
            dispatchMode: { type: "steer_active", targetRunId: "run:gone" as never },
            createdBy: "user",
            creationSource: "web",
          }),
        );
      }
      assert.isTrue("sent" in (yield* send("Write the plan first.")));
      yield* drain;
      assert.deepEqual(yield* turns, ["Write the plan first."]);
    }),
  ),
);

it.effect("refuses a thread archived after the card was read, until it is back", () =>
  withOverview("suggested-archived", ({ dispatch }) =>
    Effect.gen(function* () {
      assert.isNull((yield* read())!.problem);
      const act = (type: "thread.archive" | "thread.unarchive") =>
        dispatch({ type, commandId: CommandId.make(type), threadId: target });
      yield* act("thread.archive");
      assert.deepEqual(yield* send("Write the plan first."), { refused: "archived" });
      yield* act("thread.unarchive");
      assert.isTrue("sent" in (yield* send("Write the plan first.")));
    }),
  ),
);

it.effect("waits for a turn it cannot join, then starts", () =>
  withOverview("suggested-running", ({ turns, dispatch, say, until, hold, release }) =>
    Effect.gen(function* () {
      yield* hold;
      // Before its provider turn runs, the thread is busy but cannot be steered.
      yield* say(target, "Work for days");
      const waiting = yield* send("Write the plan first.");
      assert.equal("sent" in waiting && waiting.sent.state, "waiting");
      const runIs = (messageId: string, status: string) => (event: OrchestrationV2DomainEvent) =>
        event.type === "run.updated" &&
        event.payload.userMessageId === messageId &&
        event.payload.status === status;
      const queued = `suggested-message:${source}:plan`;
      // Each step leaves the work that the next one needs drained.
      yield* until(
        runIs(queued, "completed"),
        until(runIs(queued, "starting"), until(runIs("Work for days", "completed"), release)),
      );
      assert.equal((yield* read())!.sent?.state, "delivered");
      assert.deepEqual(yield* turns, ["Work for days", "Write the plan first."]);
      yield* dispatch({
        type: "thread.archive",
        commandId: CommandId.make("archive-after"),
        threadId: target,
      });
      assert.deepInclude(yield* read(), { problem: "archived" });
      assert.equal((yield* read())!.sent?.state, "delivered");
    }),
  ),
);

it.effect("steers a running turn, and says when a queued message was removed", () =>
  withOverview("suggested-steered", ({ turns, dispatch, say, until, hold }) =>
    Effect.gen(function* () {
      yield* hold;
      yield* until(
        (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
        say(target, "Work for days"),
      );
      const steered = yield* send("Write the plan first.");
      assert.equal("sent" in steered && steered.sent.state, "delivered");
      assert.deepEqual(yield* turns, ["Work for days"]);

      const { getThreadRecords } = yield* Orchestrator.OrchestratorV2;
      yield* dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("queued"),
        threadId: target,
        messageId: MessageId.make(`suggested-message:${source}:slash`),
        text: "Later",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      assert.equal((yield* read("slash"))!.sent?.state, "waiting");
      const { runs } = yield* getThreadRecords(target, ["runs"]);
      yield* dispatch({
        type: "queued-run.cancel",
        commandId: CommandId.make("cancel"),
        threadId: target,
        runId: runs.find((run) => run.status === "queued")!.id,
      });
      assert.deepInclude((yield* read("slash"))!.sent, { state: "gone", text: "Later" });
    }),
  ),
);

it.effect("shares a suggestion with a fork of its thread", () =>
  withOverview("suggested-fork", ({ dispatch }) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const fork = ThreadId.make("fork");
      const { runs } = yield* orchestrator.getThreadRecords(overview, ["runs"]);
      yield* dispatch({
        type: "thread.fork",
        commandId: CommandId.make("fork"),
        sourceThreadId: overview,
        targetThreadId: fork,
        sourcePoint: { type: "run", runId: runs[0]!.id },
        title: "Fork",
        createdBy: "user",
        creationSource: "web",
      });
      const { visibleTurnItems } = yield* orchestrator.getThreadProjection(fork);
      const shown = visibleTurnItems.flatMap(({ item }) =>
        item.type === "assistant_message" ? [item.messageId] : [],
      );
      assert.deepEqual(shown, [source]);
    }),
  ),
);
