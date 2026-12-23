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
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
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
    const list = () => latest.list(100_000, (id) => id === "asked");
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

const setup = Effect.fnUntraced(function* () {
  const woken = yield* Deferred.make<void>();
  const adapter = yield* ClaudeAdapterV2.makeClaudeAdapterV2({
    instanceId,
    settings: defaultSettings,
    environment: {},
    attachmentsDir: "/attachments",
    fileSystem: yield* FileSystem.FileSystem,
    path: yield* Path.Path,
    random: yield* SecureRandom.SecureRandom,
    idAllocator: yield* IdAllocator.IdAllocatorV2,
    hostStateDir: "/state",
    // A rejoin that waited for the model check would hang here, as it did in the research.
    routeModelCatalog: (catalog) => (rejoining ? Effect.never : Effect.succeed(catalog)),
    continuationRequests: { offer: () => Deferred.succeed(woken, undefined).pipe(Effect.asVoid) },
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
              setup: () => ({ subtype: "initialize" }),
              scope: "t3code-claude-0123abcd.scope",
              drainTools: () => drain,
              routeTools: (servers) => Effect.succeed(servers),
              detach: Effect.sync(() => ++detached > 0),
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
            applyFlagSettings: () => Effect.void,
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
  let drain = Effect.succeed(true);
  let rejoining = false;
  let whileAdopting = (_: ClaudeAdapterV2.ClaudeAgentSdkQueryOptions) => Effect.void;

  const open = Effect.fnUntraced(function* (adopt: boolean) {
    rejoining = adopt;
    vi.mocked(CodexHost.openCodexHost).mockResolvedValue({
      metadata: JSON.parse(JSON.stringify(parked ?? null)),
      close: async () => {},
    } as unknown as CodexHost.HostConnection);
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
    get detached() {
      return detached;
    },
    drainWith: (next: typeof drain) => {
      drain = next;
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
  const begin = Effect.fnUntraced(function* () {
    const lab = yield* setup();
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
          refs: "absorbedWakes assistantText awaitedBackgroundTasksByNativeThread backgroundedSubagentTaskIds claudeMonitors lastKnownOpaqueTasks lastProviderThreadByNativeThread lastTurnRouteByNativeThread latestPlanByKind mcpElicitationSessionGrants nestedSubagentTaskIds opaqueBackgroundTaskReplayTombstonesByNativeThread openedNativeThreads pendingBackgroundTasksByNativeThread providerRetries reasoningText requestedContinuations sessionSubagentTaskIdsByToolUseId sessionSubagentsByTaskId steeredTurns taskListsByNativeThread toolUseIdsByTaskId wakeEligibleBackgroundTasksByNativeThread wakeReportsByNativeThread workflowMemberStates",
          collections:
            "appliedSessionTitles clearedNativeSessions deliveredAppContext forkedSkillToolUseIdsByTaskId goalCheckedTurns goalsByNativeThread heldForkedSkillNotifications heldProposedPlansByToolUseId heldTurnNotificationsByNativeThread missingNativeThreads pendingSubagentFrames pendingSubagentLaunchesByToolUseId possibleEarlyWakeNativeThreads scheduleWakeupCalls scheduledWakeupsByNativeThread settledTurnByNativeThread subagentToolCalls tailedTasks workflowStopRequestedAt",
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
