import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  type OrchestrationV2Command,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import { type CapturedTurn, makeCapturingCodexAdapter } from "./testkit/CapturingCodexAdapter.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import { setThreadInboxStatus, type ThreadInboxStatusInput } from "./ThreadInboxStatus.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

const threadId = ThreadId.make("thread");
const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "test-model" };
type Message = Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>;

const withThread = <E, R>(
  test: (ctx: {
    readonly set: (
      input: Partial<ThreadInboxStatusInput>,
    ) => Effect.Effect<
      void,
      Effect.Error<ReturnType<typeof setThreadInboxStatus>>,
      ThreadManagementService.ThreadManagementService
    >;
    readonly send: (id: string, fields?: Partial<Message>) => Effect.Effect<void>;
    readonly shell: Effect.Effect<
      NonNullable<
        Effect.Success<
          ReturnType<ThreadManagementService.ThreadManagementService["Service"]["getThreadShell"]>
        >
      >
    >;
  }) => Effect.Effect<void, E, R>,
) =>
  Effect.gen(function* () {
    const captured = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
    const adapter = makeCapturingCodexAdapter(captured, { response: "Done.", modelSelection });
    const layerDatabase = SqlitePersistence.layerMemory;
    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provideMerge(
        ProviderReplayHarness.layerWithRegistry(
          { name: "thread-inbox-status" },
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
      const threads = yield* ThreadManagementService.ThreadManagementService;
      yield* threads.dispatch({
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
      yield* test({
        set: (input) =>
          setThreadInboxStatus(threadId, {
            asks: [],
            waitingFor: [],
            followUps: [],
            ...input,
          }).pipe(Effect.provide(NodeCrypto.layer)),
        send: (id, fields = {}) =>
          threads
            .dispatch({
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
            })
            .pipe(Effect.asVoid, Effect.orDie),
        shell: threads
          .getThreadShell(threadId)
          .pipe(Effect.flatMap(Effect.fromNullishOr), Effect.orDie),
      });
    }).pipe(Effect.scoped, Effect.provide(layerTest));
  });

it.effect("records what the agent passes, with deadlines from the server's clock", () =>
  withThread(({ set, shell }) =>
    Effect.gen(function* () {
      const before = yield* shell;
      yield* TestClock.adjust("1 hour");
      yield* set({
        asks: ["  Which\norder? "],
        waitingFor: [{ what: "the fix", hours: 1.5 }],
        followUps: ["Tidy up"],
      });
      const after = yield* shell;
      assert.deepEqual(after.inboxStatus, {
        asks: ["Which order?"],
        waitingFor: [{ what: "the fix", until: "1970-01-01T02:30:00.000Z" }],
        followUps: ["Tidy up"],
        askedAt: "1970-01-01T01:00:00.000Z",
      });
      assert.deepEqual(after.updatedAt, before.updatedAt);

      // Repeating an ask keeps its age, so the longest wait stays first in Needs you.
      yield* TestClock.adjust("1 hour");
      yield* set({ asks: ["Which order?", "And when?"] });
      assert.equal((yield* shell).inboxStatus?.askedAt, "1970-01-01T01:00:00.000Z");
      yield* set({});
      assert.isNull((yield* shell).inboxStatus?.askedAt);
    }),
  ),
);

it.effect("only a message from the user answers the asks", () =>
  withThread(({ set, send, shell }) =>
    Effect.gen(function* () {
      yield* set({ asks: ["Which order?"], followUps: ["Tidy up"] });
      yield* send("from-an-agent", { createdBy: "agent", creationSource: "mcp" });
      assert.deepEqual((yield* shell).inboxStatus?.asks, ["Which order?"]);
      yield* send("from-the-user");
      assert.deepEqual((yield* shell).inboxStatus, {
        asks: [],
        waitingFor: [],
        followUps: ["Tidy up"],
        askedAt: null,
      });
    }),
  ),
);

it.effect("compacting the conversation answers nothing", () =>
  withThread(({ set, send, shell }) =>
    Effect.gen(function* () {
      yield* set({ asks: ["Which order?"] });
      yield* send("compact", { text: "/compact" });
      assert.deepEqual((yield* shell).inboxStatus?.asks, ["Which order?"]);
    }),
  ),
);

it.effect("settling a thread drops its asks, so a later wake doesn't ask again", () =>
  withThread(({ set, shell }) =>
    Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const settle = (id: string) =>
        threads.dispatch({ type: "thread.settle", commandId: CommandId.make(id), threadId });
      yield* set({ asks: ["Which order?"], followUps: ["Tidy up"] });
      yield* settle("settle-1");
      const { inboxStatus } = yield* shell;
      assert.deepEqual([inboxStatus?.asks, inboxStatus?.followUps], [[], ["Tidy up"]]);
      assert.isNull(inboxStatus?.askedAt);
      // What needs no answer stays as the agent left it.
      yield* set({});
      yield* settle("settle-2");
      assert.isDefined((yield* shell).inboxStatus);
    }),
  ),
);

it.effect("a thread is no longer ready to settle once the user writes in it", () =>
  withThread(({ set, send, shell }) =>
    Effect.gen(function* () {
      yield* set({});
      assert.isDefined((yield* shell).inboxStatus);
      yield* send("one-more-thing");
      assert.isUndefined((yield* shell).inboxStatus);
    }),
  ),
);

it.effect("refuses a thread that has no row of its own", () =>
  withThread(({ set }) =>
    Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      yield* threads.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("archive"),
        threadId,
      });
      const error = yield* Effect.flip(set({ asks: ["Which order?"] }));
      assert.include(String((error as { cause?: unknown }).cause), "no row in the inbox");
    }),
  ),
);
