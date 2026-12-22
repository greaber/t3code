import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  type OrchestrationV2Command,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import { type CapturedTurn, makeCapturingCodexAdapter } from "./testkit/CapturingCodexAdapter.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

const threadId = ThreadId.make("thread:target");
const messageId = MessageId.make("suggested-message:card");
const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "test-model" };

type SuggestedMessage = Effect.Success<
  ReturnType<ThreadManagementService.ThreadManagementService["Service"]["getSuggestedMessage"]>
>;

const withTarget = <E>(
  name: string,
  test: (target: {
    readonly turns: Ref.Ref<ReadonlyArray<CapturedTurn>>;
    readonly drain: Effect.Effect<void>;
    readonly orchestrator: Orchestrator.OrchestratorV2["Service"];
    readonly read: (id?: MessageId) => Effect.Effect<SuggestedMessage>;
    readonly send: (
      text: string,
      commandId: CommandId,
      mode?: "steer" | "queue",
      id?: MessageId,
    ) => ReturnType<Orchestrator.OrchestratorV2["Service"]["dispatch"]>;
    /** Starts a turn that stays running until the test ends. */
    readonly startTurn: Effect.Effect<void, Orchestrator.OrchestratorV2Error>;
  }) => Effect.Effect<void, E>,
) =>
  Effect.gen(function* () {
    const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
    const holdTurn = yield* Deferred.make<void>();
    const adapter = makeCapturingCodexAdapter(turns, {
      response: "ok",
      modelSelection,
      holdTurn: Deferred.await(holdTurn),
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
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create"),
        threadId,
        projectId: ProjectId.make("project:suggested-message"),
        title: "Fix the flaky build",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      const send = (
        text: string,
        commandId: CommandId,
        mode: "steer" | "queue" = "steer",
        id: MessageId = messageId,
      ) =>
        orchestrator.dispatch({
          type: "message.dispatch",
          commandId,
          threadId,
          messageId: id,
          text,
          attachments: [],
          createdBy: "user",
          creationSource: "web",
          ...(mode === "steer"
            ? { dispatchMode: { type: "start_immediately" }, deliveryIntent: "steer" }
            : { dispatchMode: { type: "queue_after_active" } }),
        });
      yield* test({
        turns,
        orchestrator,
        drain: worker.drain().pipe(Effect.asVoid, Effect.orDie),
        read: (id = messageId) =>
          threads.getSuggestedMessage({ threadId, messageId: id }).pipe(Effect.orDie),
        send,
        startTurn: Effect.gen(function* () {
          const running = yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                event.type === "provider-turn.updated" && event.payload.status === "running",
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
          yield* send(
            "Work for days",
            CommandId.make("work"),
            "steer",
            MessageId.make("message:work"),
          );
          yield* worker.drain().pipe(Effect.orDie);
          yield* Fiber.join(running);
        }).pipe(Effect.scoped),
      });
    }).pipe(Effect.provide(layerTest));
  });

it.effect("delivers a suggestion once, however often and with whatever text it is sent", () =>
  withTarget("suggested-once", ({ turns, drain, read, send }) =>
    Effect.gen(function* () {
      const before = yield* read();
      assert.deepInclude(before, {
        title: "Fix the flaky build",
        blocked: null,
        delivery: "start",
        sent: null,
      });
      yield* send("Use the retry helper.", before!.commandId);
      yield* drain;
      // Another device still shows the unsent card, with an edit of its own.
      yield* send("Something else.", before!.commandId);
      yield* drain;
      const after = yield* read();
      assert.deepInclude(after!.sent, { text: "Use the retry helper.", state: "started" });
      assert.equal(after!.commandId, before!.commandId);
      assert.lengthOf(yield* Ref.get(turns), 1);
    }),
  ),
);

it.effect("joins a running turn, and reports a message that waits for it", () =>
  withTarget("suggested-running", ({ turns, orchestrator, drain, read, send, startTurn }) =>
    Effect.gen(function* () {
      yield* startTurn;
      const before = yield* read();
      assert.equal(before!.delivery, "steer");
      yield* send("Stop chasing timing.", before!.commandId);
      yield* drain;
      assert.equal((yield* read())!.sent?.state, "steered");
      assert.lengthOf(yield* Ref.get(turns), 1);

      const waiting = MessageId.make("suggested-message:waiting");
      yield* send("Later.", (yield* read(waiting))!.commandId, "queue", waiting);
      assert.equal((yield* read(waiting))!.sent?.state, "queued");
      const { runs } = yield* orchestrator.getThreadRecords(threadId, ["runs"]);
      yield* orchestrator.dispatch({
        type: "queued-run.cancel",
        commandId: CommandId.make("cancel"),
        threadId,
        runId: runs.find((run) => run.status === "queued")!.id,
      });
      assert.deepInclude((yield* read(waiting))!.sent, { text: null, state: "removed" });

      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("stop"),
        threadId,
      });
      // The server refuses a steer after Stop, so the card must send this one to the queue.
      assert.equal((yield* read())!.delivery, "queue");
    }),
  ),
);

it.effect("offers a new command id after a refusal, which its receipt would repeat", () =>
  withTarget("suggested-refused", ({ orchestrator, read, send }) =>
    Effect.gen(function* () {
      const first = (yield* read())!.commandId;
      const refused = {
        type: "message.dispatch",
        commandId: first,
        threadId,
        messageId,
        text: "Hello",
        attachments: [],
        dispatchMode: { type: "steer_active", targetRunId: "run:gone" as never },
        createdBy: "user",
        creationSource: "web",
      } satisfies OrchestrationV2Command;
      assert.isTrue(Exit.isFailure(yield* Effect.exit(orchestrator.dispatch(refused))));
      const next = yield* read();
      assert.isNull(next!.sent);
      assert.notEqual(next!.commandId, first);
      yield* send("Hello", next!.commandId);
      assert.equal((yield* read())!.sent?.text, "Hello");
    }),
  ),
);

it.effect("says why a thread takes no message", () =>
  withTarget("suggested-blocked", ({ orchestrator, read }) =>
    Effect.gen(function* () {
      yield* orchestrator.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("archive"),
        threadId,
      });
      assert.equal((yield* read())?.blocked, "archived");
      yield* orchestrator.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("delete"),
        threadId,
      });
      assert.isNull(yield* read());
    }),
  ),
);
