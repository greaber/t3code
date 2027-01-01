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
      ReadonlyArray<string>,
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

it.effect("a snooze hides the asks it was set on, not one that joins them later", () =>
  withThread(({ set, shell }) =>
    Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      yield* set({ asks: ["Which order?"] });
      yield* TestClock.adjust("1 hour");
      yield* threads.dispatch({
        type: "thread.snooze",
        commandId: CommandId.make("snooze"),
        threadId,
        snoozedUntil: "1970-01-02T00:00:00.000Z",
      });
      yield* TestClock.adjust("1 hour");
      yield* set({ asks: ["Which order?"] });
      assert.equal((yield* shell).inboxStatus?.askedAt, "1970-01-01T00:00:00.000Z");
      yield* set({ asks: ["Which order?", "And when?"] });
      assert.equal((yield* shell).inboxStatus?.askedAt, "1970-01-01T02:00:00.000Z");
      // That one woke the thread, so the age of its asks counts again.
      yield* TestClock.adjust("1 hour");
      yield* set({ asks: ["Which order?", "And when?", "And where?"] });
      assert.equal((yield* shell).inboxStatus?.askedAt, "1970-01-01T02:00:00.000Z");
      // Nor does one that ran out hide them.
      yield* threads.dispatch({
        type: "thread.snooze",
        commandId: CommandId.make("snooze-again"),
        threadId,
        snoozedUntil: "1970-01-01T04:00:00.000Z",
      });
      yield* TestClock.adjust("2 hours");
      yield* set({ asks: ["Which order?", "And why?"] });
      assert.equal((yield* shell).inboxStatus?.askedAt, "1970-01-01T02:00:00.000Z");
    }),
  ),
);

it.effect("undoing a settle or archive brings the asks back, but a wake doesn't", () =>
  withThread(({ set, send, shell }) =>
    Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const act = (type: "settle" | "unsettle" | "archive" | "unarchive", id: string = type) => {
        const command = { commandId: CommandId.make(id), threadId };
        return threads.dispatch(
          type === "unsettle"
            ? { type: "thread.unsettle", reason: "user", ...command }
            : { type: `thread.${type}`, ...command },
        );
      };
      yield* set({ asks: ["Which order?"], followUps: ["Tidy up"] });
      const { inboxStatus } = yield* shell;
      for (const [away, back] of [
        ["settle", "unsettle"],
        ["archive", "unarchive"],
      ] as const) {
        yield* act(away);
        yield* act(back);
        assert.deepEqual((yield* shell).inboxStatus, inboxStatus);
      }
      yield* act("settle", "settle-again");
      yield* send("a-wake", { createdBy: "agent", creationSource: "provider" });
      const woken = yield* shell;
      assert.isNull(woken.settledOverride);
      assert.deepEqual(woken.inboxStatus, {
        asks: [],
        waitingFor: [],
        followUps: ["Tidy up"],
        askedAt: null,
      });
    }),
  ),
);

const line = (kind: "ask" | "follow-up", text: string) => ({ kind, text });

it.effect("the user takes lines off the card and brings them back", () =>
  withThread(({ set, shell }) =>
    Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      let count = 0;
      const act = (type: "dismiss" | "restore", ...target: Parameters<typeof line>) =>
        threads
          .dispatch({
            type: `thread.inbox-line.${type}`,
            commandId: CommandId.make(`line:${count++}`),
            threadId,
            line: line(...target),
          })
          .pipe(Effect.andThen(shell));
      yield* set({ asks: ["Which order?", "And when?"], followUps: ["Tidy up"] });
      const before = yield* shell;
      yield* TestClock.adjust("1 hour");

      assert.deepEqual((yield* act("dismiss", "ask", "Which order?")).inboxStatus, {
        asks: ["And when?"],
        waitingFor: [],
        followUps: ["Tidy up"],
        askedAt: before.inboxStatus?.askedAt ?? null,
      });
      // With its asks gone, the thread no longer needs the user. An unknown line changes nothing.
      const offer = { asks: [], waitingFor: [], followUps: ["Tidy up"], askedAt: null };
      assert.deepEqual((yield* act("dismiss", "ask", "And when?")).inboxStatus, offer);
      const unknown = yield* act("dismiss", "follow-up", "And when?");
      assert.deepEqual(unknown.inboxStatus, offer);
      // Nothing is left, but the work it asked about isn't done, so it isn't ready to settle either.
      assert.isUndefined((yield* act("dismiss", "follow-up", "Tidy up")).inboxStatus);

      // The last one dismissed comes back first, so each returns to its place.
      yield* act("restore", "follow-up", "Tidy up");
      yield* act("restore", "ask", "And when?");
      const after = yield* act("restore", "ask", "Which order?");
      assert.deepEqual(after.inboxStatus, before.inboxStatus);
      assert.deepEqual(after.updatedAt, before.updatedAt);

      // Finished work whose last follow-up goes is ready to settle.
      yield* set({ followUps: ["Tidy up"] });
      const ready = { asks: [], waitingFor: [], followUps: [], askedAt: null };
      assert.deepEqual((yield* act("dismiss", "follow-up", "Tidy up")).inboxStatus, ready);
    }),
  ),
);

it.effect("tells the agent once what the user dismissed, and leaves it out until then", () =>
  withThread(({ set, shell }) =>
    Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const dismiss = (id: string, ...target: Parameters<typeof line>) =>
        threads.dispatch({
          type: "thread.inbox-line.dismiss",
          commandId: CommandId.make(id),
          threadId,
          line: line(...target),
        });
      const restore = (id: string, followUp: string) =>
        threads.dispatch({
          type: "thread.inbox-line.restore",
          commandId: CommandId.make(id),
          threadId,
          line: line("follow-up", followUp),
        });
      assert.deepEqual(yield* set({ asks: ["Which order?"], followUps: ["Tidy up"] }), []);
      yield* dismiss("one", "ask", "Which order?");
      yield* dismiss("two", "follow-up", "Tidy up");
      const again = { asks: ["Which order?"], followUps: ["Tidy up", "Measure"] };
      assert.deepEqual(yield* set(again), ["Which order?", "Tidy up"]);
      const { inboxStatus } = yield* shell;
      assert.deepEqual([inboxStatus?.asks, inboxStatus?.followUps], [[], ["Measure"]]);
      // It knows now, so listing one again is its choice, and there is nothing left to undo.
      assert.deepEqual(yield* set(again), []);
      assert.deepEqual((yield* shell).inboxStatus?.asks, ["Which order?"]);
      yield* dismiss("three", "ask", "Which order?");
      yield* dismiss("four", "follow-up", "Tidy up");
      yield* set({ asks: ["Which order?"] });
      assert.isUndefined((yield* shell).inboxStatus);
      // An undo that comes after the agent was told still brings the line back.
      yield* restore("late-undo", "Tidy up");
      assert.deepEqual((yield* shell).inboxStatus?.followUps, ["Tidy up"]);
      // The agent repeats a dismissed ask, and the user dismisses the follow-up beside it.
      yield* set({ asks: ["Which order?"] });
      yield* dismiss("again", "ask", "Which order?");
      yield* set({ asks: ["Which order?"], followUps: ["Tidy up"] });
      yield* dismiss("last", "follow-up", "Tidy up");
      assert.isUndefined((yield* shell).inboxStatus);
      // A line that was dismissed twice comes back for good.
      yield* set({ followUps: ["Tidy up"] });
      yield* set({ followUps: ["Tidy up"] });
      yield* dismiss("once", "follow-up", "Tidy up");
      yield* set({});
      yield* restore("first-undo", "Tidy up");
      yield* dismiss("twice", "follow-up", "Tidy up");
      yield* restore("second-undo", "Tidy up");
      assert.deepEqual(yield* set({ followUps: ["Tidy up"] }), []);
      assert.deepEqual((yield* shell).inboxStatus?.followUps, ["Tidy up"]);
      // Calling a dismissed ask optional doesn't bring it back either.
      yield* set({ asks: ["Install the update"] });
      yield* dismiss("five", "ask", "Install the update");
      assert.deepEqual(yield* set({ followUps: ["Install the update"] }), ["Install the update"]);
      assert.deepEqual((yield* shell).inboxStatus?.followUps, []);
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
