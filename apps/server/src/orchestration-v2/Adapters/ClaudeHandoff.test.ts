import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  ClaudeSettings,
  MessageId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
  type OrchestrationV2ProviderThread,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type { ProviderContinuationRequest } from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import * as CodexHost from "../../process/codexHostClient.ts";
import * as ClaudeAdapterV2 from "./ClaudeAdapterV2.ts";
import { CLAUDE_HANDOFF_FORMAT, loadGraph, makeLatestUpdates, saveGraph } from "./ClaudeHandoff.ts";

vi.mock("../../process/codexHostClient.ts", { spy: true });

type Update = ProviderAdapter.ProviderAdapterV2Event;

function save(value: unknown, isProcessBound?: (value: object) => boolean) {
  const saved = saveGraph(value, isProcessBound);
  if ("unsupported" in saved) throw new Error(`Cannot save ${saved.unsupported}`);
  return saved;
}
const reload = (value: unknown, isProcessBound?: (value: object) => boolean) =>
  loadGraph(JSON.parse(JSON.stringify(save(value, isProcessBound))));

describe("saved Claude state", () => {
  it("keeps shared references, cycles and every value the adapter holds", () => {
    const task = { id: "task", startedAt: DateTime.makeUnsafe(5), result: undefined };
    const live: Record<string, unknown> = { task, run: () => {}, query: { close: () => {} } };
    live.self = live;
    const symbol = Symbol("latch");
    const copy = reload(
      { live, tasks: new Map([["task", task]]), ids: new Set(["a"]), latches: [symbol, symbol] },
      (value) => value === live.query,
    ) as {
      live: typeof live;
      tasks: Map<string, typeof task>;
      ids: Set<string>;
      latches: symbol[];
    };
    assert.strictEqual(copy.live.task, copy.tasks.get("task"));
    assert.strictEqual(copy.live.self, copy.live);
    assert.deepEqual(Object.keys(copy.live).sort(), ["self", "task"]);
    assert.deepEqual(copy.tasks.get("task"), task);
    assert.isTrue(DateTime.isDateTime(copy.tasks.get("task")?.startedAt));
    assert.isTrue(copy.ids.has("a"));
    assert.strictEqual(copy.latches[0], copy.latches[1]);
  });

  it("reports what it cannot save instead of dropping it", () => {
    assert.deepEqual(saveGraph({ turn: { at: new URL("http://a") } }), { unsupported: ".turn.at" });
    assert.deepEqual(saveGraph({ waiting: [() => {}] }), { unsupported: ".waiting[0]" });
    assert.deepEqual(saveGraph(new Map([["a", 1n]])), { unsupported: "{}" });
  });

  it("repeats open and recent updates once each, but nothing that would act twice", () => {
    const item = (id: string, status: string) =>
      ({ type: "turn_item.updated", turnItem: { id, status } }) as unknown as Update;
    const latest = makeLatestUpdates();
    latest.record(item("open", "pending"), 0);
    latest.record(item("old", "completed"), 0);
    latest.record(item("open", "running"), 1);
    latest.record({ type: "background_work.lost" } as unknown as Update, 90_000);
    latest.record(item("recent", "completed"), 90_000);
    const list = () => latest.list(100_000, (id) => id === "asked", "active");
    assert.deepEqual(list(), [item("open", "running"), item("recent", "completed")]);

    // An answer closes its card without another update. Repeating it would ask again.
    const card = (requestId: string) =>
      ({
        type: "turn_item.updated",
        turnItem: { id: requestId, status: "waiting", type: "approval_request", requestId },
      }) as unknown as Update;
    latest.record(card("asked"), 99_000);
    latest.record(card("answered"), 99_000);
    assert.deepEqual(list().slice(2), [card("asked")]);
  });

  it("names an ended run's subagent last, and the active run's before its work", () => {
    const update = (id: string, runId: string) =>
      ({ type: "subagent.updated", subagent: { id, runId, status: "completed" } }) as Update;
    const work = { type: "message.updated", message: { id: "work", streaming: false } } as Update;
    const latest = makeLatestUpdates();
    for (const event of [update("old", "ended"), update("new", "active"), work])
      latest.record(event, 0);
    const listed = latest.list(0, () => true, "active");
    assert.deepEqual(listed, [update("new", "active"), work, update("old", "ended")]);
  });

  it("ends a failed turn only after everything its subagents did", () => {
    const failed = { type: "turn.terminal", providerTurnId: "turn", status: "failed" } as Update;
    const child = { id: "child", runId: "run", status: "completed" };
    const ended = { type: "subagent.updated", subagent: child } as Update;
    const work = { type: "message.updated", message: { id: "work", streaming: false } } as Update;
    const latest = makeLatestUpdates();
    for (const event of [failed, ended, work]) latest.record(event, 0);
    assert.deepEqual(
      latest.list(0, () => true, undefined),
      [work, ended, failed],
    );
  });
});

const defaultSettings = Schema.decodeSync(ClaudeSettings)({});
const NATIVE = "11111111-1111-4111-8111-111111111111";
const threadId = ThreadId.make("thread");
const providerSessionId = ProviderSessionId.make("session");
const instanceId = ProviderInstanceId.make("claudeAgent");
const modelSelection = { instanceId, model: "claude-opus-5-6" };
const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: "/workspace",
});
let frames = 0;
// Only the fields the adapter reads. The live test covers what Claude really sends.
const frame = (value: Record<string, unknown>) =>
  ({
    uuid: `00000000-0000-4000-8000-${String(++frames).padStart(12, "0")}`,
    session_id: NATIVE,
    parent_tool_use_id: null,
    ...value,
  }) as unknown as SDKMessage;
const toolUse = (id: string, name: string, input: object) =>
  frame({
    type: "assistant",
    message: {
      id: `msg_${id}`,
      role: "assistant",
      model: "claude-opus-5-6",
      content: [{ type: "tool_use", id, name, input }],
      usage: { input_tokens: 1, output_tokens: 1 },
    },
  });
const result = (text: string) =>
  frame({
    type: "result",
    subtype: "success",
    is_error: false,
    num_turns: 1,
    result: text,
    usage: { input_tokens: 1, output_tokens: 1 },
    modelUsage: {},
  });
const background = (subtype: string, extra: object) =>
  frame({ type: "system", subtype, task_id: "build", tool_use_id: "build-call", ...extra });

const agent = (subtype: string, id: string, extra: object) =>
  frame({
    type: "system",
    subtype,
    task_id: id,
    tool_use_id: `${id}-call`,
    task_type: "local_agent",
    subagent_type: "general-purpose",
    description: id,
    prompt: id,
    ...extra,
  });
const agentEnded = (id: string) =>
  agent("task_notification", id, { status: "completed", summary: `${id} done`, output_file: "" });

const setup = Effect.fnUntraced(function* (
  environment: NodeJS.ProcessEnv = {},
  settings = defaultSettings,
) {
  const woken = yield* Deferred.make<void>();
  const makeAdapter = ClaudeAdapterV2.makeClaudeAdapterV2({
    instanceId,
    settings,
    environment,
    attachmentsDir: "/attachments",
    fileSystem: yield* FileSystem.FileSystem,
    path: yield* Path.Path,
    random: yield* SecureRandom.SecureRandom,
    idAllocator: yield* IdAllocator.IdAllocatorV2,
    hostStateDir: "/state",
    // A rejoin that waited for the model check would hang here, as it did in the research.
    routeModelCatalog: (catalog) => (rejoining ? Effect.never : Effect.succeed(catalog)),
    continuationRequests: {
      offer: (request) =>
        Effect.andThen(
          Effect.sync(() => offered.push(request)),
          Deferred.succeed(woken, undefined),
        ).pipe(Effect.asVoid),
    },
    queryRunner: {
      allocateSessionId: Effect.succeed(NATIVE),
      open: (input) =>
        Effect.gen(function* () {
          const messages = yield* Queue.unbounded<SDKMessage>();
          process = { messages, input };
          if (input.adopt) yield* whileAdopting(input.options);
          return {
            hosted: {
              movable: () => true,
              setup: () => ({ subtype: "initialize", ...extraSetup }),
              scope: "t3code-claude-0123abcd.scope",
              drainTools: () => drain,
              holdTools: (waitMs) => Effect.sync(() => (holds.push(waitMs), (held = true))),
              releaseTools: Effect.sync(() => void (held = false)),
              routeTools: (servers) => Effect.succeed(servers),
              settled: () => settled,
              canPause: () => canPause,
              paused: () => detached > 0,
              // Like any promise, it goes on when nobody waits for it any more.
              detach: Effect.promise(() => detaching.then(() => (detaches++, ++detached > 0))),
              reattach: Effect.sync(() => void --detached),
              park: (metadata) => Effect.sync(() => ((parked = metadata), true)),
            },
            messages: Stream.fromQueue(messages),
            offer: (message, onQueued) =>
              Effect.sync(() => {
                onQueued?.();
                Queue.offerUnsafe(
                  messages,
                  frame({ type: "user", message: message.message, uuid: message.uuid }),
                );
              }),
            setModel: () => Effect.void,
            applyFlagSettings: () => applyFlags,
            setPermissionMode: () => Effect.void,
            renameSession: () => Effect.void,
            backgroundTasks: () => Effect.succeed(false),
            mcpServerStatus: Effect.succeed([]),
            readMcpResource: () => Effect.die("unused"),
            callMcpTool: () => Effect.die("unused"),
            mcpAuthenticate: () => Effect.die("unused"),
            mcpSubmitOAuthCallbackUrl: () => Effect.die("unused"),
            reconnectMcpServer: () => Effect.die("unused"),
            listPermissionRules: Effect.die("unused"),
            stopTask: () => Effect.void,
            interrupt: Effect.void,
            close: Queue.shutdown(messages),
          } satisfies ClaudeAdapterV2.ClaudeAgentSdkQuerySession;
        }),
      forkSession: () => Effect.die("unused"),
      subagentLaunchToolUseId: () => Effect.succeed(null),
      subagentModel: () => Effect.succeed(null),
      assertComplete: Effect.void,
    },
  });
  let process:
    | { messages: Queue.Queue<SDKMessage>; input: ClaudeAdapterV2.ClaudeAgentSdkQueryOpenInput }
    | undefined;
  let parked: unknown;
  let detached = 0;
  let detaches = 0;
  let drain = Effect.succeed(true);
  let applyFlags = Effect.void;
  let held = false;
  let settled = true;
  let canPause = true;
  let detaching = Promise.resolve();
  const offered: ProviderContinuationRequest[] = [];
  let extraSetup = {};
  const holds: Array<number | undefined> = [];
  let rejoining = false;
  let whileAdopting = (_: ClaudeAdapterV2.ClaudeAgentSdkQueryOptions) => Effect.void;

  const open = Effect.fnUntraced(function* (adopt: boolean) {
    rejoining = adopt;
    vi.mocked(CodexHost.openCodexHost).mockResolvedValue({
      metadata: JSON.parse(JSON.stringify(parked ?? null)),
      close: async () => {},
    } as unknown as CodexHost.HostConnection);
    // Every server has its own.
    const adapter = yield* makeAdapter;
    const runtime = yield* adapter.openSession({
      threadId,
      providerSessionId,
      modelSelection,
      runtimePolicy,
      ...(adopt ? { adopt: true as const } : {}),
    });
    const until = Effect.fnUntraced(function* (matches: (event: Update) => boolean) {
      const seen: Update[] = [];
      yield* runtime.events.pipe(
        Stream.tap((event) => Effect.sync(() => seen.push(event))),
        Stream.takeUntil(matches),
        Stream.runDrain,
      );
      return seen;
    });
    /** What a planned restart does with this session. */
    const park = (turns: readonly ProviderAdapter.RunningProviderTurn[]) =>
      runtime.prepareRestart!(10).pipe(Effect.andThen(runtime.parkForRestart!(turns)));
    return {
      runtime,
      until,
      park,
      emit: (message: SDKMessage) => Queue.offer(process!.messages, message),
    };
  });
  return {
    open,
    woken,
    get options() {
      return process!.input.options;
    },
    get parked() {
      return parked as { format: number; session: Parameters<typeof loadGraph>[0] };
    },
    get saved() {
      const { session } = parked as { session: Parameters<typeof loadGraph>[0] };
      return loadGraph(JSON.parse(JSON.stringify(session))) as {
        readonly arrivals: ReadonlyArray<{ message: SDKMessage; at: DateTime.Utc | undefined }>;
        readonly contextWindows: ReadonlyMap<string, number>;
      };
    },
    emit: (message: SDKMessage) => Queue.offer(process!.messages, message).pipe(Effect.asVoid),
    /** The model check answers again once every session was taken over. */
    finishHandoffs: () => {
      rejoining = false;
    },
    get detaches() {
      return detaches;
    },
    holds,
    get held() {
      return held;
    },
    get detached() {
      return detached;
    },
    settleWith: (next: boolean) => {
      settled = next;
    },
    offered,
    detachAfter: (gate: Promise<void>) => {
      detaching = gate;
    },
    hostFromBefore: () => {
      canPause = false;
    },
    setupWith: (next: object) => {
      extraSetup = next;
    },
    drainWith: (next: typeof drain) => {
      drain = next;
    },
    applyFlagsWith: (next: typeof applyFlags) => {
      applyFlags = next;
    },
    /** Claude repeats its open requests here, while it answers the new server's first one. */
    whileAdopting: (run: typeof whileAdopting) => {
      whileAdopting = run;
    },
    adoptedQuery: () => process?.input.adopt,
    identity: () => vi.mocked(CodexHost.openCodexHost).mock.calls.at(-1)?.[0].args ?? [],
  };
});

const turnInput = (
  providerThread: OrchestrationV2ProviderThread,
  now: DateTime.Utc,
): ProviderAdapter.ProviderAdapterV2TurnInput => ({
  appThread: {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId: ProjectId.make("project"),
    title: "Title",
    providerInstanceId: instanceId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: providerThread.id,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  },
  threadId,
  runId: RunId.make("run"),
  runOrdinal: 1,
  providerTurnOrdinal: 1,
  attemptId: RunAttemptId.make("attempt"),
  rootNodeId: NodeId.make("root"),
  providerThread,
  message: {
    createdBy: "user",
    creationSource: "web",
    messageId: MessageId.make("message"),
    text: "Build it",
    attachments: [],
  },
  modelSelection,
  runtimePolicy,
});

const askTool = (
  options: ClaudeAdapterV2.ClaudeAgentSdkQueryOptions,
  name: string,
  input: Record<string, unknown>,
  id: string,
  decisionReason?: string,
) =>
  options.canUseTool?.(name, input, {
    ...(decisionReason === undefined ? {} : { decisionReason }),
    signal: new AbortController().signal,
    toolUseID: id,
    requestId: id,
  });
function askQuestion(options: ClaudeAdapterV2.ClaudeAgentSdkQueryOptions, id: string) {
  const questions = [{ question: "Which?", header: "H", options: [{ label: "A" }] }];
  void askTool(options, "AskUserQuestion", { questions }, id);
}

const isItem = (status: string, type: string) => (event: Update) =>
  event.type === "turn_item.updated" &&
  event.turnItem.status === status &&
  event.turnItem.type === type;
const itemIds = (events: readonly Update[], type: string) =>
  new Set(
    events.flatMap((event) =>
      event.type === "turn_item.updated" && event.turnItem.type === type ? [event.turnItem.id] : [],
    ),
  );

const layerTest = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  IdAllocator.layer,
  McpProviderSessions.layer,
).pipe(Layer.provideMerge(NodeCrypto.layer));

describe("a Claude session that changes servers", () => {
  const begin = Effect.fnUntraced(function* (...options: Parameters<typeof setup>) {
    const lab = yield* setup(...options);
    const first = yield* lab.open(false);
    const providerThread = yield* first.runtime.ensureThread({
      threadId,
      modelSelection,
      runtimePolicy,
    });
    const input = turnInput(providerThread, yield* DateTime.now);
    yield* first.runtime.startTurn(input);
    yield* first.emit(
      background("task_started", {
        task_type: "local_bash",
        is_backgrounded: true,
        description: "build",
      }),
    );
    const started = yield* first.until((event) => event.type === "provider_turn.updated");
    const providerTurn = started.flatMap((event) =>
      event.type === "provider_turn.updated" ? [event.providerTurn] : [],
    )[0]!;
    const target = {
      requests: [],
      completedItems: new Set<string>(),
      threadId,
      runId: input.runId,
      providerThread,
      providerTurn,
    };
    return { lab, first, input, target };
  });

  it.effect("continues the turn, its command and its question where they were", () =>
    Effect.gen(function* () {
      const { lab, first, input, target } = yield* begin();
      yield* first.emit(toolUse("command", "Bash", { command: "make" }));
      const running = yield* first.until(isItem("running", "command_execution"));
      askQuestion(lab.options, "ask");
      const asked = yield* first.until(isItem("waiting", "user_input_request"));
      askQuestion(lab.options, "answered");
      const answered = (yield* first.until(isItem("waiting", "user_input_request"))).flatMap(
        (event) => (event.type === "runtime_request.updated" ? [event.runtimeRequest.id] : []),
      )[0]!;
      yield* first.runtime.respondToRuntimeRequest({ requestId: answered, answers: {} });

      // An earlier run only listens. This session holds the last one.
      assert.isTrue(
        yield* first.park([{ ...target, runId: RunId.make("old"), listensOnly: true }, target]),
      );
      lab.whileAdopting((options) => Effect.sync(() => askQuestion(options, "ask")));
      const second = yield* lab.open(true);
      yield* second.runtime.rejoinTurn!(input, target);
      assert.strictEqual(lab.options.resume ?? lab.options.sessionId, NATIVE);
      yield* second.emit(
        frame({
          type: "user",
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "command", content: "ok" }],
          },
        }),
      );
      const after = yield* second.until(isItem("completed", "command_execution"));
      assert.deepEqual(itemIds(after, "command_execution"), itemIds(running, "command_execution"));
      const questions = itemIds(asked, "user_input_request");
      assert.lengthOf([...questions], 1);
      assert.deepEqual(itemIds(after, "user_input_request"), questions);
      yield* second.emit(result("Built"));
      const ended = yield* second.until((event) => event.type === "turn.terminal");
      const terminal = ended.at(-1);
      assert.isTrue(
        terminal?.type === "turn.terminal" &&
          terminal.status === "completed" &&
          terminal.providerTurnId === target.providerTurn.id,
      );
      assert.isTrue(yield* second.runtime.hasPendingBackgroundWork!);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("wakes an idle thread when work from before the restart finishes", () =>
    Effect.gen(function* () {
      const { lab, first, input, target } = yield* begin();
      yield* first.emit(result("Started the build"));
      yield* first.until((event) => event.type === "turn.terminal");
      const idle = { ...target, settled: true as const };
      assert.isTrue(yield* first.park([idle]));
      const second = yield* lab.open(true);
      yield* second.runtime.rejoinTurn!(input, idle);
      assert.isTrue(yield* second.runtime.hasPendingBackgroundWork!);
      yield* second.emit(
        background("task_notification", { status: "completed", summary: "built" }),
      );
      yield* second.emit(frame({ type: "system", subtype: "init" }));
      yield* second.emit(toolUse("report", "Read", { file_path: "/log" }));
      yield* second.emit(result("The build finished"));
      yield* Deferred.await(lab.woken);
      const [wake] = lab.offered;
      const dispatch = wake!.dispatchIfCurrent!(Effect.succeed("dispatched"));
      assert.deepEqual(yield* dispatch, Option.some("dispatched"));
      // Its report was dropped, for example because the thread was archived meanwhile.
      yield* wake!.clearIfCurrent!();
      assert.deepEqual(yield* dispatch, Option.none());
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("stays with its server when a tool call was cut or the turn is another one", () =>
    Effect.gen(function* () {
      const { lab, first, target } = yield* begin();
      const other = { ...target.providerTurn, id: "other" as typeof target.providerTurn.id };
      assert.isFalse(yield* first.park([{ ...target, providerTurn: other }]));
      assert.isFalse(yield* first.park([{ ...target, settled: true }]));
      // Each refusal went back to reading.
      assert.strictEqual(lab.detached, 0);
      lab.drainWith(Effect.succeed(false));
      assert.isFalse(yield* first.park([target]));
      assert.isUndefined(lab.parked);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("parks only after the server prepared this restart", () =>
    Effect.gen(function* () {
      const { lab, first, target } = yield* begin();
      // The server skips it when an older release comes next, which would start a second Claude.
      assert.isFalse(yield* first.runtime.parkForRestart!([target]));
      assert.isUndefined(lab.parked);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("gives up on a host that never answers, so the others can still move", () =>
    Effect.gen(function* () {
      const { lab, first, target } = yield* begin();
      lab.drainWith(Effect.never);
      const parking = yield* Effect.forkChild(first.park([target]));
      yield* TestClock.adjust("1 second");
      assert.isFalse(yield* Fiber.join(parking));
      assert.isUndefined(lab.parked);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("rejoins only under the permissions the turn started with", () =>
    Effect.gen(function* () {
      const { lab, first, input, target } = yield* begin();
      assert.isTrue(yield* first.park([target]));
      const second = yield* lab.open(true);
      // The host compares this, so changed launch arguments cannot take over either.
      assert.include(lab.identity()[0]!, '"launchArgs":""');
      const tightened = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        ...runtimePolicy,
        runtimeMode: "approval-required",
      });
      const error = yield* Effect.flip(
        second.runtime.rejoinTurn!({ ...input, runtimePolicy: tightened }, target),
      );
      assert.include(String(error.cause), "permissions changed");
      assert.isUndefined(lab.adoptedQuery());
      // The same session still rejoins when nothing changed.
      yield* second.runtime.rejoinTurn!(input, target);
      assert.isDefined(lab.adoptedQuery());
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("judges a repeated request by the permission mode Claude is in now", () =>
    Effect.gen(function* () {
      const { lab, first, input, target } = yield* begin();
      yield* first.emit(frame({ type: "system", subtype: "status", permissionMode: "plan" }));
      yield* first.emit(toolUse("command", "Bash", { command: "rm -rf build" }));
      yield* first.until(isItem("running", "command_execution"));
      assert.isTrue(yield* first.park([target]));
      // The turn started without permission checks, where this removal is denied unasked.
      lab.whileAdopting((options) =>
        Effect.sync(() => {
          void askTool(options, "Bash", { command: "rm -rf build" }, "command", "Dangerous rm");
        }),
      );
      const second = yield* lab.open(true);
      yield* second.runtime.rejoinTurn!(input, target);
      yield* second.until(isItem("waiting", "approval_request"));
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("keeps the session a /clear moved to across two restarts", () =>
    Effect.gen(function* () {
      const { lab, first, input, target } = yield* begin();
      const cleared = "22222222-2222-4222-8222-222222222222";
      yield* first.emit(frame({ type: "system", subtype: "init", session_id: cleared }));
      yield* first.emit(toolUse("command", "Bash", { command: "make" }));
      yield* first.until(isItem("running", "command_execution"));
      const nativeThreadRef = { ...input.providerThread.nativeThreadRef!, nativeId: cleared };
      const providerThread = { ...input.providerThread, nativeThreadRef };
      const moved = { ...target, providerThread };
      assert.isTrue(yield* first.park([moved]));
      const second = yield* lab.open(true);
      yield* second.runtime.rejoinTurn!({ ...input, providerThread }, moved);
      assert.isTrue(yield* second.park([moved]));
      const third = yield* lab.open(true);
      yield* third.runtime.rejoinTurn!({ ...input, providerThread }, moved);
      yield* third.emit(result("Built"));
      const ended = yield* third.until((event) => event.type === "turn.terminal");
      const ids = ended.flatMap((event) =>
        event.type === "provider_thread.updated"
          ? [event.providerThread.nativeThreadRef?.nativeId]
          : [],
      );
      assert.equal(ids.at(-1), cleared);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  // The file reads are real, so time has to move while they run.
  const whileTimePasses = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.raceFirst(
      effect,
      TestClock.adjust("100 millis").pipe(
        Effect.andThen(TestClock.withLive(Effect.sleep("5 millis"))),
        Effect.forever,
      ),
    );
  const isEnded = (event: Update) => event.type === "turn.terminal";
  const laterTurn =
    (input: ProviderAdapter.ProviderAdapterV2TurnInput) =>
    (id: string, ordinal: number, createdBy: "user" | "agent") => ({
      ...input,
      runId: RunId.make(id),
      attemptId: RunAttemptId.make(id),
      providerTurnOrdinal: ordinal,
      message: {
        ...input.message,
        messageId: MessageId.make(id),
        createdBy,
        creationSource: createdBy === "agent" ? ("provider" as const) : ("web" as const),
      },
    });

  const reportBehindTurn = Effect.fnUntraced(function* (restarts: number) {
    frames = 0;
    yield* TestClock.setTime(0);
    const { lab, first, input, target } = yield* begin();
    // Claude reports what the whole session has used so far.
    const spent = (text: string, inputTokens: number, contextWindow: number) =>
      ({
        ...result(text),
        modelUsage: {
          "claude-opus-5-6": { inputTokens, outputTokens: inputTokens, contextWindow },
        },
      }) as unknown as SDKMessage;
    yield* first.emit(spent("Started the build", 1_000, 200_000));
    yield* first.until(isEnded);
    yield* first.emit(background("task_notification", { status: "completed", summary: "built" }));
    yield* first.emit(frame({ type: "system", subtype: "init" }));
    yield* first.emit(toolUse("report", "Read", { file_path: "/log" }));
    yield* first.emit(spent("The build finished", 1_777, 500_000));
    yield* Deferred.await(lab.woken);
    yield* TestClock.adjust("1 minute");

    // The user was faster, so the report's own run is queued behind this one.
    const turn = laterTurn(input);
    const user = turn("user", 2, "user");
    yield* first.runtime.startTurn(user);
    const started = yield* first.until((event) => event.type === "provider_turn.updated");
    const [providerTurn] = started.flatMap((event) =>
      event.type === "provider_turn.updated" ? [event.providerTurn] : [],
    );
    const running = { ...target, runId: user.runId, providerTurn: providerTurn! };
    assert.isUndefined(yield* first.runtime.restartReservation!.check([running]));

    let server = first;
    for (let restart = 1; restart <= restarts; restart++) {
      assert.isTrue(yield* server.park([running]));
      server = yield* lab.open(true);
      yield* server.runtime.rejoinTurn!(user, running);
      // T3 starts a run only once for the same message, and watches it again.
      assert.lengthOf(lab.offered, restart + 1);
      const asked = lab.offered.map(({ messageId, detail, notification }) =>
        JSON.stringify({ messageId, detail, notification }),
      );
      assert.strictEqual(new Set(asked).size, 1);
      assert.include(asked[0], '"messageId":"message:');
      const arrived = lab.saved.arrivals.find(({ message }) => message.type === "result")?.at;
      assert.strictEqual(arrived && DateTime.toEpochMillis(arrived), 0);
      assert.deepEqual([...lab.saved.contextWindows], [["claude-opus-5-6", 500_000]]);
    }
    lab.finishHandoffs();
    const wake = lab.offered.at(-1)!;
    const dispatch = wake.dispatchIfCurrent!(Effect.succeed("dispatched"));
    assert.deepEqual(yield* dispatch, Option.some("dispatched"));

    const isReport = (event: Update) =>
      event.type === "turn_item.updated" && event.turnItem.nativeItemRef?.nativeId === "report";
    yield* server.emit(result("Still on it"));
    const before = yield* server.until(
      (event) => event.type === "turn.terminal" && event.providerTurnId === providerTurn!.id,
    );
    assert.isFalse(before.some(isReport));
    yield* TestClock.adjust("1 minute");
    yield* server.runtime.startTurn(turn("wake", 3, "agent"));
    const reported = yield* server.until(isEnded);
    assert.isTrue(reported.some(isReport));
    assert.deepEqual(yield* dispatch, Option.none());
    assert.isFalse(yield* server.runtime.hasPendingBackgroundWork!);
    // The attachment budget is saved with the thread, which this test never does.
    const text = JSON.stringify(reported).replaceAll(/"bytesUsed":\d+/g, '"bytesUsed":0');
    return JSON.parse(text) as unknown[];
  });

  it.effect("hands over a finished job's report that waits behind a running turn", () =>
    Effect.gen(function* () {
      const stayed = yield* reportBehindTurn(0);
      const text = JSON.stringify(stayed);
      assert.include(text, '"otherUsage":{"inputTokens":776,"outputTokens":776}');
      assert.include(text, '"maxTokens":500000');
      // The report looks the same, with what it cost.
      assert.deepEqual(yield* reportBehindTurn(2), stayed);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  const job = (subtype: string, id: string, extra: object = {}) =>
    background(subtype, { task_id: id, tool_use_id: `${id}-call`, ...extra });
  const jobStarted = (id: string) =>
    job("task_started", id, { task_type: "local_bash", is_backgrounded: true, description: id });
  const jobEnded = (id: string) =>
    job("task_notification", id, { status: "completed", summary: `${id} ended` });
  const wakeStarts = () => frame({ type: "system", subtype: "init" });

  it.effect("still knows a Monitor's wake behind a report it hands over", () =>
    Effect.gen(function* () {
      const { lab, first, input, target } = yield* begin();
      yield* first.emit(toolUse("watch-call", "Monitor", { description: "watch", command: "w" }));
      yield* first.emit(jobStarted("watch"));
      yield* first.emit(result("Watching"));
      yield* first.until(isEnded);
      for (const message of [jobEnded("build"), wakeStarts(), result("Built")])
        yield* first.emit(message);
      yield* first.emit(wakeStarts());
      yield* first.emit(toolUse("look", "Read", { file_path: "/log" }));
      yield* Deferred.await(lab.woken);

      const moved = { ...target, settled: true as const };
      // Messages are handled in order, so everything before this job is buffered once it shows.
      yield* first.emit(jobStarted("last"));
      yield* first.until((event) => JSON.stringify(event).includes('"last"'));
      assert.isTrue(yield* first.park([moved]));
      const second = yield* lab.open(true);
      yield* second.runtime.rejoinTurn!(input, moved);
      assert.lengthOf(lab.offered, 2);
      // T3 cancels the report's run, so the Monitor's wake is next.
      yield* lab.offered[1]!.onRunEndedWithoutStarting!();
      assert.strictEqual(lab.offered[2]?.notification?.source.kind, "monitor");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("asks once for a report that arrives while the next server takes over", () =>
    Effect.gen(function* () {
      const { lab, first, input, target } = yield* begin();
      yield* first.emit(result("Started the build"));
      yield* first.until(isEnded);
      const moved = { ...target, settled: true as const };
      assert.isTrue(yield* first.park([moved]));
      lab.whileAdopting(() =>
        Effect.forEach([jobEnded("build"), wakeStarts(), result("Built")], lab.emit),
      );
      const second = yield* lab.open(true);
      yield* second.runtime.rejoinTurn!(input, moved);
      yield* Deferred.await(lab.woken);
      yield* TestClock.adjust("10 seconds");
      assert.lengthOf(lab.offered, 1);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("keeps a later job's report when a cancelled one is cancelled again", () =>
    Effect.gen(function* () {
      const { lab, first } = yield* begin();
      yield* first.emit(jobStarted("docs"));
      yield* first.emit(result("Started both"));
      yield* first.until(isEnded);
      yield* first.emit(jobEnded("build"));
      yield* first.emit(wakeStarts());
      yield* Deferred.await(lab.woken);
      const [report] = lab.offered;
      yield* report!.onRunEndedWithoutStarting!();
      yield* first.emit(jobEnded("docs"));
      yield* TestClock.adjust("1 second");
      yield* report!.clearIfCurrent!();
      yield* first.emit(result("Built"));
      yield* first.emit(wakeStarts());
      yield* TestClock.adjust("1 second");
      assert.deepEqual(
        lab.offered.map(({ detail }) => detail),
        ["build ended", "docs ended"],
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each(
    (["rate limit notice", "nested subagent", "nested subagent's end"] as const).flatMap((held) =>
      (["idle", "running"] as const).map((state) => ({ held, state })),
    ),
  )("moves a session that got a $held while idle, with its thread $state", ({ held, state }) =>
    Effect.gen(function* () {
      const { lab, first, input, target } = yield* begin();
      yield* first.emit(agent("task_started", "outer", { spawn_depth: 1, is_backgrounded: true }));
      const nested = agent("task_started", "nested", { spawn_depth: 2, is_backgrounded: false });
      if (held === "nested subagent's end") yield* first.emit(nested);
      yield* first.emit(result("Auditing"));
      yield* first.until(isEnded);
      // None of these asks for a wake, so they wait in the adapter for the next one.
      yield* first.emit(
        held === "nested subagent"
          ? nested
          : held === "nested subagent's end"
            ? agentEnded("nested")
            : frame({
                type: "rate_limit_event",
                rate_limit_info: { status: "allowed_warning", rateLimitType: "five_hour" },
              }),
      );
      const isText = (text: string) => (event: Update) =>
        event.type === "message.updated" && event.message.text === text;
      const says = (parent: string, text: string) =>
        frame({
          type: "assistant",
          parent_tool_use_id: `${parent}-call`,
          message: { id: `msg_${text}`, role: "assistant", content: [{ type: "text", text }] },
        });
      yield* first.emit(says("outer", "working"));
      yield* first.until(isText("working"));

      const turn = laterTurn(input);
      let moved = { input, target: { ...target, settled: true as true | undefined } };
      if (state === "running") {
        const next = turn("later", 2, "user");
        yield* first.runtime.startTurn(next);
        const [started] = (yield* first.until(
          (event) => event.type === "provider_turn.updated",
        )).flatMap((event) => (event.type === "provider_turn.updated" ? [event.providerTurn] : []));
        moved = {
          input: next,
          target: { ...target, runId: next.runId, providerTurn: started!, settled: undefined },
        };
      }
      const { settled, ...rest } = moved.target;
      const handed = settled ? { ...rest, settled } : rest;
      assert.isTrue(yield* first.park([handed]));
      const second = yield* lab.open(true);
      yield* second.runtime.rejoinTurn!(moved.input, handed);
      lab.finishHandoffs();
      const after: Update[] = [];
      if (state === "running") {
        yield* second.emit(result("Still on it"));
        const ended = second.until(
          (event) =>
            event.type === "turn.terminal" && event.providerTurnId === handed.providerTurn.id,
        );
        after.push(...(yield* ended));
      }
      if (held === "nested subagent") {
        yield* second.emit(says("nested", "checked"));
        yield* second.emit(agentEnded("nested"));
      }
      yield* second.emit(agentEnded("outer"));
      yield* Deferred.await(lab.woken);
      yield* second.emit(result("The audit finished"));
      yield* second.runtime.startTurn(turn("wake", 3, "agent"));
      after.push(...(yield* second.until(isEnded)));
      const statuses = (id: string) =>
        after.flatMap((event) =>
          event.type === "subagent.updated" && event.subagent.nativeTaskRef?.nativeId === id
            ? [event.subagent.status]
            : [],
        );
      assert.equal(statuses("outer").at(-1), "completed");
      if (held === "nested subagent") {
        assert.equal(statuses("nested").at(-1), "completed");
        assert.isTrue(after.some(isText("checked")));
      }
      // Its card already showed this, so only the restart repeats it.
      if (held === "nested subagent's end") assert.deepEqual(statuses("nested"), ["completed"]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("shows a forked skill's report when it ends after the restart", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const configDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-fork-" });
      const directory = `${configDir}/projects/-workspace/${NATIVE}/subagents`;
      yield* fileSystem.makeDirectory(directory, { recursive: true });
      const says = (id: string, content: object, stop_reason: string) =>
        frame({
          type: "assistant",
          parent_tool_use_id: "forked-command-fork-probe",
          message: { id, type: "message", role: "assistant", content: [content], stop_reason },
        });
      const input = { command: "cat hello.txt" };
      const command = says(
        "msg_command",
        { type: "tool_use", id: "fork-call", name: "Bash", input },
        "tool_use",
      );
      const report = says("msg_report", { type: "text", text: "FORK-REPORT" }, "end_turn");
      const write = (...lines: readonly SDKMessage[]) =>
        fileSystem.writeFileString(
          `${directory}/agent-fork.jsonl`,
          lines.map((line) => JSON.stringify(line) + "\n").join(""),
        );
      yield* write(command);
      const { lab, first, input: turn, target } = yield* begin({ CLAUDE_CONFIG_DIR: configDir });
      const fork = { tool_use_id: undefined, description: "/fork-probe" };
      yield* first.emit(agent("task_started", "fork", fork));
      const before = yield* whileTimePasses(first.until(isItem("running", "command_execution")));
      assert.isTrue(yield* first.park([target]));

      // Claude writes the report only here, just before it says the skill has ended.
      yield* write(command, report);
      const second = yield* lab.open(true);
      yield* second.runtime.rejoinTurn!(turn, target);
      yield* second.emit(
        agent("task_notification", "fork", {
          ...fork,
          status: "completed",
          summary: "/fork-probe",
          output_file: "",
        }),
      );
      // The stream repeats what the transcript already showed.
      yield* second.emit(command);
      yield* second.emit(result("Done"));
      const after = yield* whileTimePasses(second.until(isEnded));
      assert.deepEqual(
        itemIds([...before, ...after], "command_execution"),
        itemIds(before, "command_execution"),
      );
      const skill = after.findLast((event) => event.type === "subagent.updated")?.subagent;
      assert.deepEqual([skill?.status, skill?.result], ["completed", "FORK-REPORT"]);
      const reports = after.flatMap((event) =>
        event.type === "message.updated" && event.message.text === "FORK-REPORT"
          ? [event.message.id]
          : [],
      );
      assert.equal(new Set(reports).size, 1);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("ends a command's live output when it finishes while its session is taken over", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-tail-" });
      const directory = `${root}/claude-${process.getuid?.()}/-workspace/${NATIVE}/tasks`;
      yield* fileSystem.makeDirectory(directory, { recursive: true });
      const write = (text: string) => fileSystem.writeFileString(`${directory}/make.output`, text);
      yield* write("early\n");
      const { lab, first, input, target } = yield* begin({ TMPDIR: root });
      yield* first.emit(toolUse("command", "Bash", { command: "make" }));
      yield* first.emit(
        background("task_started", {
          task_id: "make",
          tool_use_id: "command",
          task_type: "local_bash",
          description: "make",
        }),
      );
      yield* whileTimePasses(first.until((event) => event.type === "command_output.delta"));
      assert.isTrue(yield* first.park([target]));
      const message = {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "command", content: "early" }],
      };
      lab.whileAdopting(() => lab.emit(frame({ type: "user", message })));
      const second = yield* lab.open(true);
      yield* second.runtime.rejoinTurn!(input, target);
      yield* whileTimePasses(second.until(isItem("completed", "command_execution")));
      yield* write("early\nsomeone else's\n");
      yield* TestClock.adjust("1 second");
      yield* TestClock.withLive(Effect.sleep("50 millis"));
      yield* second.emit(result("Built"));
      const after = yield* second.until(isEnded);
      assert.isFalse(after.some((event) => event.type === "command_output.delta"));
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("waits for a model change before it hands Claude over", () =>
    Effect.gen(function* () {
      const { lab, first, target } = yield* begin();
      const applied = yield* Deferred.make<void>();
      lab.applyFlagsWith(Deferred.await(applied));
      const change = yield* Effect.forkChild(
        first.runtime.applyModelSelection!({
          providerThread: target.providerThread,
          modelSelection: { ...modelSelection, options: [{ id: "effort", value: "low" }] },
        }),
      );
      yield* Effect.yieldNow;
      const parking = yield* Effect.forkChild(first.park([target]));
      yield* TestClock.adjust("1 second");
      assert.isFalse(yield* Fiber.join(parking));
      // It never stopped reading Claude for this.
      assert.strictEqual(lab.detaches, 0);
      const next = yield* Effect.forkChild(first.park([target]));
      yield* Deferred.succeed(applied, undefined);
      yield* Fiber.join(change);
      assert.isTrue(yield* Fiber.join(next));
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("stops reading Claude for a reservation, and parks from there or reads on", () =>
    Effect.gen(function* () {
      const { lab, first, input, target } = yield* begin();
      const reservation = first.runtime.restartReservation!;
      assert.isUndefined(yield* reservation.check([target]));
      assert.isFalse(lab.held);
      assert.strictEqual(lab.detaches, 0);
      assert.isTrue(yield* reservation.holdTools(1_500));
      // The agent's last updates can arrive late, so this is tried again.
      assert.isTrue(yield* reservation.reserve([target]));
      assert.isTrue(yield* reservation.reserve([target]));
      assert.strictEqual(lab.detached, 1);
      const prepared = {
        ...target,
        runtimePolicy,
        modelSelection,
        isItemCompleted: () => Effect.succeed(true),
      };
      assert.isTrue(yield* reservation.confirm([prepared], 0));
      // The next server would refuse the session if its permissions changed meanwhile.
      const tightened = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        ...runtimePolicy,
        runtimeMode: "approval-required",
      });
      assert.isFalse(yield* reservation.confirm([{ ...prepared, runtimePolicy: tightened }], 0));
      assert.isTrue(lab.held);
      yield* reservation.cancel;
      assert.isFalse(lab.held);
      assert.deepEqual(lab.holds, [1_500, undefined]);
      assert.deepEqual([lab.detaches, lab.detached], [1, 0]);

      const other = { ...target.providerTurn, id: "other" as typeof target.providerTurn.id };
      assert.equal(yield* reservation.check([{ ...target, providerTurn: other }]), "another turn");
      assert.isFalse(yield* reservation.reserve([{ ...target, providerTurn: other }]));
      yield* first.runtime.interruptTurn({
        providerThread: input.providerThread,
        providerTurnId: target.providerTurn.id,
      });
      assert.equal(yield* reservation.check([target]), "no matching live process");
      assert.isFalse(yield* reservation.holdTools(1_500));
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("parks what the commit was allowed for, without reading Claude in between", () =>
    Effect.gen(function* () {
      const { lab, first, target } = yield* begin();
      assert.isTrue(yield* first.runtime.restartReservation!.reserve([target]));
      assert.isTrue(yield* first.park([target]));
      assert.strictEqual(lab.detaches, 1);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each(["interrupted", "too slow"])(
    "gives Claude back if its reservation is %s while it stops reading",
    (reason) =>
      Effect.gen(function* () {
        const { lab, first, target } = yield* begin();
        const { cancel, reserve } = first.runtime.restartReservation!;
        const gate = Promise.withResolvers<void>();
        lab.detachAfter(gate.promise);
        const reserving = yield* Effect.forkChild(
          reserve([target]).pipe(
            Effect.timeoutOrElse({ duration: "4 seconds", orElse: () => Effect.succeed(false) }),
            Effect.ensuring(cancel),
          ),
          { startImmediately: true },
        );
        const ending = yield* Effect.forkChild(
          reason === "interrupted" ? Fiber.interrupt(reserving) : TestClock.adjust("5 seconds"),
          { startImmediately: true },
        );
        yield* Effect.yieldNow;
        gate.resolve();
        yield* Effect.promise(() => gate.promise);
        yield* Fiber.join(ending);
        yield* Fiber.await(reserving);
        assert.deepEqual([lab.detaches, lab.detached], [1, 0]);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("reserves no Claude whose host would lose its requests, but still parks it", () =>
    Effect.gen(function* () {
      const { lab, first, target } = yield* begin();
      lab.hostFromBefore();
      const { check, reserve } = first.runtime.restartReservation!;
      assert.equal(yield* check([target]), "its host is from an older release");
      assert.isFalse(yield* reserve([target]));
      assert.strictEqual(lab.detaches, 0);
      assert.isTrue(yield* first.park([target]));
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("refuses the commit once Claude's own settings forbid what this turn may do", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-home-" });
      const { first, target } = yield* begin({ CLAUDE_CONFIG_DIR: home });
      const prepared = {
        ...target,
        runtimePolicy,
        modelSelection,
        isItemCompleted: () => Effect.succeed(true),
      };
      const { confirm, reserve } = first.runtime.restartReservation!;
      assert.isTrue(yield* reserve([target]));
      assert.isTrue(yield* confirm([prepared], 0));
      yield* fileSystem.writeFileString(
        `${home}/settings.json`,
        JSON.stringify({ permissions: { disableBypassPermissionsMode: "disable" } }),
      );
      assert.isFalse(yield* confirm([prepared], 0));
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each(["edited", "removed"])(
    "keeps Claude once a file its launch arguments name was %s",
    (change) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-launch-" });
        const file = `${home}/prompt.md`;
        yield* fileSystem.writeFileString(file, "Be brief.");
        const launchArgs = `--append-system-prompt-file ${file}`;
        const { lab, first, input, target } = yield* begin({}, { ...defaultSettings, launchArgs });
        const prepared = {
          ...target,
          runtimePolicy,
          modelSelection,
          isItemCompleted: () => Effect.succeed(true),
        };
        const { check, confirm, reserve } = first.runtime.restartReservation!;
        assert.isTrue(yield* reserve([target]));
        assert.isTrue(yield* confirm([prepared], 0));
        // The next server would look for a host with the new text, and end this one.
        yield* change === "edited"
          ? fileSystem.writeFileString(file, "Be thorough.")
          : fileSystem.remove(file);
        assert.isFalse(yield* confirm([prepared], 0));
        const reason = "a file its launch arguments name has changed";
        assert.equal(yield* check([target]), reason);
        assert.isFalse(yield* first.park([target]));
        assert.isUndefined(lab.parked);

        yield* fileSystem.writeFileString(file, "Be brief.");
        assert.isTrue(yield* first.park([target]));
        const second = yield* lab.open(true);
        yield* second.runtime.rejoinTurn!(input, target);
        assert.isUndefined(yield* second.runtime.restartReservation!.check([target]));
        yield* fileSystem.writeFileString(file, "Be thorough.");
        assert.isFalse(yield* second.park([target]));
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("reserves nothing it could not park", () =>
    Effect.gen(function* () {
      const { lab, first, target } = yield* begin();
      const { check, confirm, reserve } = first.runtime.restartReservation!;
      const prepared = {
        ...target,
        runtimePolicy,
        modelSelection,
        isItemCompleted: () => Effect.succeed(true),
      };
      const answers = Effect.fnUntraced(function* () {
        const checks = Effect.all([check([target]), reserve([target]), confirm([prepared], 0)]);
        const answering = yield* Effect.forkChild(checks);
        yield* TestClock.adjust("5 seconds");
        return yield* Fiber.join(answering);
      });
      assert.deepEqual(yield* answers(), [undefined, true, true]);

      // A hook's answer or a prompt is still between Claude and this server.
      lab.settleWith(false);
      assert.deepEqual(yield* answers(), ["a request to Claude is unanswered", false, false]);
      lab.settleWith(true);

      const applied = yield* Deferred.make<void>();
      lab.applyFlagsWith(Deferred.await(applied));
      const change = yield* Effect.forkChild(
        first.runtime.applyModelSelection!({
          providerThread: target.providerThread,
          modelSelection: { ...modelSelection, options: [{ id: "effort", value: "low" }] },
        }),
      );
      yield* Effect.yieldNow;
      assert.deepEqual(yield* answers(), ["a model change on its way", false, false]);
      yield* Deferred.succeed(applied, undefined);
      yield* Fiber.join(change);

      // More than a host takes would end the session instead of moving it.
      lab.setupWith({ prompt: "x".repeat(129 * 1024 * 1024) });
      assert.deepEqual(yield* answers(), ["it has too much state to hand over", false, false]);
      assert.isFalse(yield* first.park([target]));
      lab.setupWith({});
      assert.isTrue(yield* first.park([target]));
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("keeps a pending steer on the query handed to the next server", () =>
    Effect.gen(function* () {
      const { lab, first, input, target } = yield* begin();
      yield* first.runtime.steerTurn({
        threadId,
        runId: input.runId,
        providerThread: target.providerThread,
        providerTurnId: target.providerTurn.id,
        message: {
          createdBy: "user",
          creationSource: "web",
          messageId: MessageId.make("pending-steer"),
          text: "Also check the answer",
          attachments: [],
        },
      });
      assert.isTrue(yield* first.park([target]));
      const { live, turn } = loadGraph(lab.parked.session) as {
        live: object;
        turn: { pendingSteers: Map<string, { liveQuery: object }> };
      };
      assert.equal(turn.pendingSteers.size, 1);
      const [steer] = turn.pendingSteers.values();
      assert.isTrue(steer?.liveQuery === live);
      assert.notProperty(live, "streamEnded");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("refuses another format, and the saved fields match this one", () =>
    Effect.gen(function* () {
      const { lab, first, target } = yield* begin();
      assert.isTrue(yield* first.park([target]));
      const saved = loadGraph(lab.parked.session) as Record<string, Record<string, unknown>>;
      // A change here is a new format: bump CLAUDE_HANDOFF_FORMAT, then update the list.
      assert.deepEqual(
        {
          format: CLAUDE_HANDOFF_FORMAT,
          ...Object.fromEntries(
            ["refs", "collections", "turn", "live"].map((part) => [
              part,
              Object.keys(saved[part]!).sort().join(" "),
            ]),
          ),
        },
        {
          format: 1,
          refs: "absorbedWakes assistantText awaitedBackgroundTasksByNativeThread backgroundedSubagentTaskIds claudeMonitors lastKnownOpaqueTasks lastProviderThreadByNativeThread lastTurnRouteByNativeThread latestPlanByKind mcpElicitationSessionGrants nestedSubagentTaskIds opaqueBackgroundTaskReplayTombstonesByNativeThread openedNativeThreads pendingBackgroundTasksByNativeThread providerRetries reasoningText requestedContinuations sessionSubagentTaskIdsByToolUseId sessionSubagentsByTaskId steeredTurns taskListsByNativeThread toolUseIdsByTaskId wakeBuffers wakeEligibleBackgroundTasksByNativeThread wakeReportsByNativeThread workflowMemberStates",
          collections:
            "appliedSessionTitles clearedNativeSessions deliveredAppContext forkedSkillToolUseIdsByTaskId forkedSkillTranscripts goalCheckedTurns goalsByNativeThread heldForkedSkillNotifications heldProposedPlansByToolUseId heldTurnNotificationsByNativeThread missingNativeThreads pendingSubagentFrames pendingSubagentLaunchesByToolUseId possibleEarlyWakeNativeThreads scheduleWakeupCalls scheduledWakeupsByNativeThread settledTurnByNativeThread subagentToolCalls tailedTasks workflowStopRequestedAt",
          turn: "announcedUsageLimits assistant authenticationFailureMessage autoCompactWindow compaction compactionFailure compactionTokens executedModel gatedFramesBeforeEcho heldResult heldRootFrames ignoredTaskIds input itemOrdinals latestAssistantRateLimit nativeMessageCursor nativeSessionTitle nativeThreadId nativeTurnId nativeWakeStarted pendingSteers planIds promptEcho promptStarted promptUuid providerTurnId providerTurnOrdinal queryPolicy rateLimitResetTimes reasoning rejectedRateLimitTypes rootModels startedAt steerUuids steeredLedgerUsage steeredSegmentUsage steersClosed streamUsage subagentsByTaskId subagentsByToolUseId toolCalls",
          live: "capabilities checkMcpSignIns claudeCodeVersion emittedMessageUuids exitCause handedOffSubagents lastTurn launchArgSettings modelLedger nativeThreadId openedPermissionMode pendingSelection permissionMode program promptCacheTtl promptEchoMode queryPolicy queryPolicyKey receivedInit requestedPermissionMode selection settingsCwd startedWithApiModelId stopping subagentsFromEarlierProcesses taskOutputRoot transcriptPath",
        },
      );
      lab.parked.format++;
      const error = yield* Effect.flip(lab.open(true));
      assert.include(String(error.cause), "ProviderAdapterProtocolError");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
});
