import { assert, describe, it, vi } from "@effect/vitest";
import { ProviderSessionId, ThreadId } from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

import { ServerConfig } from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as EventSink from "./EventSink.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { handoffTurn, idleHandoffRun } from "./ProviderHandoff.ts";
import * as Recovery from "./ProviderRuntimeRecoveryService.ts";
import { ProviderSessionManagerV2 } from "./ProviderSessionManager.ts";
import { ProviderTurnStartServiceV2 } from "./ProviderTurnStartService.ts";

function running(id: string, overrides: Record<string, unknown> = {}) {
  const threadId = ThreadId.make(id);
  const providerThreadId = "provider-thread-" + id;
  const providerSessionId = "shared-session";
  const providerInstanceId = "codex";
  const nativeThreadId = "native-thread-" + id;
  const turn = "turn-" + id;
  const runId = "run-" + id;
  const attempt = "attempt-" + id;
  const nodeId = "node-" + id;
  return {
    thread: {
      id: threadId,
      projectId: "project",
      lineage: { relationshipToParent: null },
      archivedAt: null,
      deletedAt: null,
    },
    runs: [
      {
        id: runId,
        activeAttemptId: attempt,
        rootNodeId: nodeId,
        status: "running",
        providerThreadId,
        providerInstanceId,
      },
    ],
    attempts: [{ id: attempt, runId, nativeThreadId, providerTurnId: null, status: "running" }],
    providerThreads: [
      {
        id: providerThreadId,
        appThreadId: threadId,
        providerSessionId,
        providerInstanceId,
        driver: "codex",
        nativeThreadRef: { driver: "codex", nativeId: nativeThreadId },
      },
    ],
    providerSessions: [
      { id: providerSessionId, status: "running", driver: "codex", providerInstanceId },
    ],
    providerTurns: [
      {
        id: turn,
        runAttemptId: attempt,
        nodeId,
        providerThreadId,
        status: "running",
        nativeTurnRef: { driver: "codex", nativeId: "native-turn-" + id },
      },
    ],
    runtimeRequests: [
      {
        id: "request-" + id,
        status: "pending",
        kind: "user_input",
        providerTurnId: turn,
        nativeRequestRef: { driver: "codex", nativeId: "question-" + id },
        responseCapability: { type: "live", providerSessionId },
      },
    ],
    nodes: [],
    turnItems: [],
    subagents: [],
    messages: [],
    ...overrides,
  } as unknown as ProjectionStore.ProjectionRuntimeRecoveryState;
}

describe("planned provider handoff", () => {
  it("uses the turn bound to the attempt and keeps pending question identities", () => {
    const projection = running("a");
    const turn = handoffTurn(projection);
    assert.deepEqual(turn?.requests, projection.runtimeRequests);
    assert.equal(turn?.providerTurn.id, "turn-a");
  });
  it("matches foreground commands only to their own running native turn", () => {
    const command = {
      type: "command_execution",
      status: "running",
      runId: "run-a",
      threadId: "a",
      providerThreadId: "provider-thread-a",
      providerTurnId: "turn-a",
      nativeItemRef: { driver: "codex", nativeId: "command-a" },
    };
    const identify = (turnItems: unknown[]) =>
      handoffTurn(running("a", { turnItems }))?.runningCommandIds;
    assert.deepEqual(identify([command]), ["command-a"]);
    for (const override of [
      { status: "waiting" },
      { runId: "run-b" },
      { threadId: "b" },
      { providerThreadId: "provider-thread-b" },
      { providerTurnId: "turn-b" },
      { nativeItemRef: null },
      { nativeItemRef: { driver: "other", nativeId: "command-a" } },
    ])
      assert.isUndefined(identify([{ ...command, ...override }]));
    assert.isUndefined(identify([command, command]));
  });

  it("rejects ambiguous turns, wrong owners, unsupported requests and stopped work", () => {
    const a = running("a");
    const b = running("b");
    for (const change of [
      { providerTurns: [...a.providerTurns, ...b.providerTurns] },
      { providerTurns: b.providerTurns },
      { providerThreads: b.providerThreads },
      { runtimeRequests: b.runtimeRequests },
      { runtimeRequests: [{ ...a.runtimeRequests[0], kind: "auth_refresh" }] },
      { turnItems: [{ type: "run_interrupt_request", runId: "run-a" }] },
      { thread: { ...a.thread, settledAt: "now" } },
      { subagents: [{ status: "running", origin: "provider_native" }] },
    ])
      assert.isUndefined(handoffTurn(running("a", change)));
  });

  function setup(pendingControl = false) {
    const projections = [running("a"), running("b")];
    const parkForRestart = vi.fn((turns: readonly ProviderAdapter.RunningProviderTurn[]) =>
      Effect.succeed(turns.length > 0),
    );
    const rejoin = vi.fn(
      (_target: ProviderAdapter.RunningProviderTurn, _activated: Effect.Effect<boolean>) =>
        Effect.succeed(true),
    );
    const service = Recovery.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ServerSettings.layerTest(),
          IdAllocator.layer,
          Layer.succeed(HostProcess.Platform, "linux"),
          Layer.succeed(HostProcess.Environment, { T3CODE_DURABLE_CODEX: "1" }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getRecoveryThreadIds: () => Effect.succeed(projections.map((p) => p.thread.id)),
            getRuntimeRecoveryProjection: (id) =>
              Effect.succeed(id === "a" ? running("a") : running("b")),
            getThreadRecords: <K extends ProjectionStore.ProjectionRecordField>() =>
              Effect.succeed({ turnItems: [] } as unknown as ProjectionStore.ProjectionRecords<K>),
          }),
          Layer.mock(EventSink.EventSinkV2)({}),
          Layer.mock(EffectOutbox.EffectOutboxV2)({
            hasPendingProviderControl: (id) => Effect.succeed(pendingControl && id === "b"),
            reconcileAfterProcessLoss: Effect.succeed({ requeued: 0, cancelled: 0 }),
          }),
          Layer.mock(ProviderSessionManagerV2)({
            get: () =>
              Effect.succeedSome({
                parkForRestart,
              } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime),
            hasParkedSession: () => Effect.succeed(true),
          }),
          Layer.mock(ProviderTurnStartServiceV2)({ rejoin }),
        ),
      ),
    );
    return { service, parkForRestart, rejoin };
  }
  it.effect("parks an entire shared session once and skips shutdown continuation", () => {
    const { service, parkForRestart } = setup();
    return Effect.gen(function* () {
      const recovery = yield* Recovery.ProviderRuntimeRecoveryService;
      assert.isDefined(recovery.parkForUpdate);
      yield* recovery.parkForUpdate;
      yield* recovery.prepareForShutdown;
      assert.equal(parkForRestart.mock.calls.length, 1);
      assert.equal(parkForRestart.mock.calls[0]?.[0]?.length, 2);
    }).pipe(Effect.provide(service));
  });
  it.effect("declines the entire session if another thread has a pending provider control", () => {
    const { service, parkForRestart } = setup(true);
    return Effect.gen(function* () {
      const recovery = yield* Recovery.ProviderRuntimeRecoveryService;
      assert.isDefined(recovery.parkForUpdate);
      yield* recovery.parkForUpdate;
      assert.equal(parkForRestart.mock.calls.length, 0);
    }).pipe(Effect.provide(service));
  });
  it.effect("reserves before recovery and only reattaches after launcher commit", () => {
    const { service, rejoin } = setup();
    return Effect.gen(function* () {
      const recovery = yield* Recovery.ProviderRuntimeRecoveryService;
      const summary = yield* recovery.recover;
      assert.equal(summary.terminalizedRuns, 0);
      assert.equal(rejoin.mock.calls.length, 0);
      yield* recovery.activateHandoffs;
      yield* recovery.activateHandoffs;
      assert.equal(rejoin.mock.calls.length, 2);
      for (const [, activated] of rejoin.mock.calls) assert.isTrue(yield* activated);
    }).pipe(Effect.provide(service));
  });
});

describe("sessions that keep their own work", () => {
  const session = ProviderSessionId.make("shared-session");
  const child = ThreadId.make("child");
  const subagent = {
    status: "running",
    origin: "provider_native",
    runId: "run-a",
    childThreadId: child,
    providerThreadId: "child-provider-thread",
  };
  function idle(overrides: Record<string, unknown> = {}) {
    const a = running("a");
    return running("a", {
      runs: [
        { ...a.runs[0], threadId: a.thread.id, ordinal: 1, startedAt: "then", status: "completed" },
      ],
      providerThreads: [
        {
          ...a.providerThreads[0],
          ownerNodeId: null,
          pendingBackgroundTasks: [{ taskId: "build" }],
        },
      ],
      attempts: [],
      providerTurns: [],
      runtimeRequests: [],
      subagents: [subagent],
      ...overrides,
    });
  }

  it("moves a running turn with native subagents only for a session that keeps them", () => {
    const busy = running("a", { subagents: [subagent] });
    assert.isUndefined(handoffTurn(busy));
    assert.equal(handoffTurn(busy, new Set([session]))?.runId, "run-a");
    const other = { providerSessionId: "other", pendingBackgroundTasks: [{ taskId: "build" }] };
    const split = { providerThreads: [...busy.providerThreads, other] };
    assert.isUndefined(handoffTurn(running("a", split), new Set([session])));
  });

  it.each([
    // Recovery never continues a snoozed thread. Its turn has to move or it is lost.
    { name: "a snoozed thread", change: { thread: { snoozedUntil: "later" } } },
    // Claude reports the session a /clear started, or a start-up retry's, during the next turn.
    { name: "a turn whose session id changed", change: { attempts: { nativeThreadId: "old" } } },
  ])("moves $name only for a session that keeps its work", ({ change }) => {
    const a = running("a");
    const changed = running("a", {
      thread: { ...a.thread, ...change.thread },
      attempts: [{ ...a.attempts[0], ...change.attempts }],
    });
    assert.isUndefined(handoffTurn(changed));
    assert.equal(handoffTurn(changed, new Set([session]))?.runId, "run-a");
  });

  it("finds an idle session by its last run, and only while exactly one has work", () => {
    const a = idle();
    assert.equal(idleHandoffRun(a)?.id, "run-a");
    // Snoozing hides a thread. Its benchmark keeps running.
    assert.isDefined(idleHandoffRun(idle({ thread: { ...a.thread, snoozedUntil: "later" } })));
    for (const change of [
      { runs: [{ ...a.runs[0], status: "waiting" }] },
      { runs: [{ ...a.runs[0], startedAt: null }] },
      { thread: { ...a.thread, archivedAt: "now" } },
      { providerThreads: [{ ...a.providerThreads[0], pendingBackgroundTasks: [] }], subagents: [] },
      { providerThreads: [...a.providerThreads, ...a.providerThreads] },
    ])
      assert.isUndefined(idleHandoffRun(idle(change)));
    // Claude's own task list can leave a running subagent out.
    const onlySubagent = {
      providerThreads: [{ ...a.providerThreads[0], pendingBackgroundTasks: [] }],
      subagents: [subagent],
    };
    assert.equal(idleHandoffRun(idle(onlySubagent))?.id, "run-a");
  });

  function recoveryLayer(options: {
    readonly threads: readonly ThreadId[];
    readonly projection: (id: ThreadId) => ProjectionStore.ProjectionRuntimeRecoveryState;
    readonly parkForRestart: (
      turns: readonly ProviderAdapter.RunningProviderTurn[],
    ) => Effect.Effect<boolean>;
    readonly rejoin: (turn: ProviderAdapter.RunningProviderTurn) => Effect.Effect<boolean>;
    readonly onReconcile: (threadId: string) => void;
    readonly onStop?: (step: string) => void;
  }) {
    const { parkForRestart } = options;
    const records = (attempt: string) => ({
      attempts: [{ id: attempt, status: "completed" }],
      providerTurns: [{ id: `turn-of-${attempt}`, runAttemptId: attempt, status: "completed" }],
    });
    return Recovery.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ServerSettings.layerTest(),
          IdAllocator.layer,
          Layer.succeed(HostProcess.Platform, "linux"),
          Layer.succeed(HostProcess.Environment, { T3CODE_DURABLE_CLAUDE: "1" }),
          Layer.succeed(ServerConfig, { stateDir: "/state" } as never),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getRecoveryThreadIds: () => Effect.succeed([...options.threads]),
            getHostedSessionIds: () => Effect.succeed([session]),
            getRuntimeRecoveryProjection: (id) => Effect.succeed(options.projection(id)),
            getThreadRecords: <K extends ProjectionStore.ProjectionRecordField>(
              _id: ThreadId,
              _fields: ReadonlyArray<K>,
              filter?: ProjectionStore.ProjectionRecordFilter,
            ) =>
              Effect.succeed({
                turnItems: [],
                ...records(filter?.attemptIds?.[0] ?? "none"),
              } as unknown as ProjectionStore.ProjectionRecords<K>),
          }),
          Layer.mock(EventSink.EventSinkV2)({
            withProviderBatch: (effect) => effect as never,
            commitCommand: (input) =>
              Effect.sync(() => {
                options.onReconcile(input.threadId);
                return { cancelledEffectCount: 0 } as never;
              }),
          }),
          Layer.mock(EffectOutbox.EffectOutboxV2)({
            get: () => Effect.succeedNone,
            hasPendingProviderControl: () => Effect.succeed(false),
            cancelUnsettled: () => Effect.succeed([]),
            listByCommandId: () => Effect.succeed([]),
            reconcileAfterProcessLoss: Effect.succeed({ requeued: 0, cancelled: 0 }),
          }),
          Layer.mock(ProviderSessionManagerV2)({
            get: () =>
              Effect.succeedSome({
                parkForRestart,
              } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime),
            hasParkedSession: () => Effect.succeed(true),
            preservesSession: () => Effect.succeed(true),
            release: () => Effect.sync(() => options.onStop?.("close")),
            retireHost: () => Effect.sync(() => options.onStop?.("confirm stopped")),
          }),
          Layer.mock(ProviderTurnStartServiceV2)({ rejoin: options.rejoin }),
        ),
      ),
    );
  }

  function setupIdle(
    rejoins: boolean,
    change = (projection: ProjectionStore.ProjectionRuntimeRecoveryState) => projection,
  ) {
    const reconciled: string[] = [];
    const steps: string[] = [];
    const parkForRestart = vi.fn((_turns: readonly ProviderAdapter.RunningProviderTurn[]) =>
      Effect.succeed(true),
    );
    const rejoin = vi.fn((_turn: ProviderAdapter.RunningProviderTurn) => Effect.succeed(rejoins));
    const layer = recoveryLayer({
      threads: [ThreadId.make("a"), child],
      projection: (id) =>
        id === child
          ? running("child", { runs: [], attempts: [], providerTurns: [], runtimeRequests: [] })
          : change(idle()),
      parkForRestart,
      rejoin,
      onReconcile: (threadId) => {
        reconciled.push(threadId);
        steps.push("reconcile");
      },
      onStop: (step) => steps.push(step),
    });
    return { layer, parkForRestart, rejoin, reconciled, steps };
  }

  it.effect("parks an idle session with its subagents and leaves both threads alone", () => {
    const { layer, parkForRestart, reconciled } = setupIdle(true);
    return Effect.gen(function* () {
      const recovery = yield* Recovery.ProviderRuntimeRecoveryService;
      yield* recovery.parkForUpdate ?? Effect.die("Handoff is off");
      yield* recovery.reconcile("shutdown");
      const [turn] = parkForRestart.mock.calls[0]?.[0] ?? [];
      assert.isTrue(turn?.settled);
      assert.equal(turn?.providerTurn.id as string, "turn-of-attempt-a");
      assert.deepEqual(
        turn?.children?.map((entry) => entry.threadId),
        [child],
      );
      assert.deepEqual(reconciled, []);
    }).pipe(Effect.provide(layer));
  });

  it.effect.each(["running", "completed"])(
    "lets an earlier run listen for its subagent when the later one is %s",
    (status) => {
      const { layer, parkForRestart, rejoin } = setupIdle(true, (projection) => {
        const [first] = projection.runs;
        const [providerThread] = projection.providerThreads;
        const later = running("a", { subagents: [{ ...subagent, runId: "run-old" }] });
        const run = { ...later.runs[0], threadId: "a", ordinal: 2, startedAt: "then", status };
        return {
          ...later,
          runs: [{ ...first, id: "run-old", activeAttemptId: "attempt-old" }, run],
          providerThreads: [{ ...providerThread, pendingBackgroundTasks: [] }],
          ...(status === "running" ? {} : { attempts: [], providerTurns: [], runtimeRequests: [] }),
        } as unknown as ProjectionStore.ProjectionRuntimeRecoveryState;
      });
      return Effect.gen(function* () {
        const recovery = yield* Recovery.ProviderRuntimeRecoveryService;
        yield* recovery.parkForUpdate ?? Effect.die("Handoff is off");
        const summary = parkForRestart.mock.calls[0]?.[0].map((turn) => [
          turn.runId,
          turn.listensOnly === true,
          turn.settled === true,
          turn.children?.map((entry) => entry.threadId),
        ]);
        assert.deepEqual(summary as unknown[], [
          ["run-old", true, true, [child]],
          ["run-a", false, status !== "running", []],
        ]);
        // Both runs subscribe before the later one repeats the session's open updates.
        yield* recovery.activateHandoffs;
        assert.deepEqual(rejoin.mock.calls.map(([turn]) => turn.runId) as unknown[], [
          "run-old",
          "run-a",
        ]);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("parks and rejoins sessions side by side, so a hung one costs only itself", () =>
    Effect.gen(function* () {
      const names = ["a", "b", "c", "d"];
      // Each step waits for the others, which would never come one after the other.
      const parked = yield* Latch.make(false);
      const rejoined = yield* Latch.make(false);
      let parking = 0;
      let rejoining = 0;
      const reconciled: string[] = [];
      const projection = (name: string) => {
        const base = running(name, { runtimeRequests: [] });
        const id = `session-${name}`;
        return {
          ...base,
          providerThreads: [{ ...base.providerThreads[0], providerSessionId: id }],
          providerSessions: [{ ...base.providerSessions[0], id }],
        } as unknown as ProjectionStore.ProjectionRuntimeRecoveryState;
      };
      const layer = recoveryLayer({
        threads: names.map((name) => ThreadId.make(name)),
        projection: (id) => projection(id),
        parkForRestart: () =>
          Effect.suspend(() => (++parking === names.length ? parked.open : parked.await)).pipe(
            Effect.as(true),
          ),
        rejoin: ({ threadId }) =>
          threadId === "a"
            ? Effect.never
            : Effect.suspend(() =>
                ++rejoining === names.length - 1 ? rejoined.open : rejoined.await,
              ).pipe(Effect.as(true)),
        onReconcile: (threadId) => reconciled.push(threadId),
      });
      yield* Effect.gen(function* () {
        const recovery = yield* Recovery.ProviderRuntimeRecoveryService;
        yield* recovery.parkForUpdate ?? Effect.die("Handoff is off");
        const activating = yield* Effect.forkChild(recovery.activateHandoffs);
        yield* rejoined.await;
        assert.deepEqual(reconciled, []);
        yield* TestClock.adjust("25 seconds");
        yield* Fiber.join(activating);
        assert.deepEqual(reconciled, ["a"]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("confirms the old agent stopped before it reconciles a failed rejoin", () => {
    const { layer, reconciled, steps } = setupIdle(false);
    return Effect.gen(function* () {
      const recovery = yield* Recovery.ProviderRuntimeRecoveryService;
      yield* recovery.recover;
      assert.deepEqual(reconciled, []);
      yield* recovery.activateHandoffs;
      assert.deepEqual(reconciled, ["a", "child"]);
      assert.deepEqual(steps, ["close", "confirm stopped", "reconcile", "reconcile"]);
    }).pipe(Effect.provide(layer));
  });
});
