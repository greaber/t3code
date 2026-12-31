import { assert, describe, it, vi } from "@effect/vitest";
import { ProviderSessionId, ThreadId } from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { AgentScope } from "@t3tools/shared/AgentScope";

import { ServerConfig } from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as EventSink from "./EventSink.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { handoffTurn, idleHandoffRun } from "./ProviderHandoff.ts";
import {
  ProviderContinuationRequests,
  type ProviderContinuationRequest,
} from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as Recovery from "./ProviderRuntimeRecoveryService.ts";
import { makeRestartAdmission } from "./RestartAdmission.ts";
import { ProviderSessionManagerV2 } from "./ProviderSessionManager.ts";
import { ProviderTurnStartServiceV2 } from "./ProviderTurnStartService.ts";

const unreadableProjection = Schema.decodeUnknownEffect(Schema.Never)(null);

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

  function setup(pendingControl = false, unreadableSession?: string) {
    const projections = [running("a"), running("b")];
    const parkForRestart = vi.fn((turns: readonly ProviderAdapter.RunningProviderTurn[]) =>
      Effect.succeed(turns.length > 0),
    );
    const rejoin = vi.fn(
      (
        _target: ProviderAdapter.RunningProviderTurn,
        _activated: Effect.Effect<boolean>,
        _reportProgress: Effect.Effect<void>,
      ) => Effect.succeed(true),
    );
    const service = Recovery.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ServerSettings.layerTest(),
          IdAllocator.layer,
          Layer.succeed(HostProcess.Platform, "linux"),
          Layer.succeed(HostProcess.Environment, { T3CODE_DURABLE_CODEX: "1" }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getRecoveryThreadIds: () =>
              Effect.succeed([
                ...projections.map((p) => p.thread.id),
                ...(unreadableSession ? [ThreadId.make("unreadable")] : []),
              ]),
            getHostedSessionIds: (id) =>
              Effect.succeed(
                id === "unreadable" && unreadableSession
                  ? [ProviderSessionId.make(unreadableSession)]
                  : [],
              ),
            getRuntimeRecoveryProjection: (id) =>
              id === "unreadable"
                ? unreadableProjection.pipe(
                    Effect.mapError(
                      (cause) =>
                        new ProjectionStore.ProjectionStoreReadError({ threadId: id, cause }),
                    ),
                  )
                : Effect.succeed(id === "a" ? running("a") : running("b")),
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
  it.effect.each(["shared-session", "unrelated"])(
    "an unreadable thread only blocks its own session (%s)",
    (session) => {
      const { service, parkForRestart } = setup(false, session);
      return Effect.gen(function* () {
        const recovery = yield* Recovery.ProviderRuntimeRecoveryService;
        assert.isDefined(recovery.parkForUpdate);
        yield* recovery.parkForUpdate;
        assert.equal(parkForRestart.mock.calls.length, session === "shared-session" ? 0 : 1);
      }).pipe(Effect.provide(service));
    },
  );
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

  it.effect(
    "gives a queued turn its own time to rejoin after a long replay on the same host",
    () => {
      const { service, rejoin } = setup();
      rejoin
        .mockImplementationOnce((_target, _activated, progress) =>
          Effect.gen(function* () {
            yield* Effect.sleep("20 seconds");
            yield* progress;
            yield* Effect.sleep("20 seconds");
            return true;
          }),
        )
        .mockImplementationOnce(() => Effect.sleep("20 seconds").pipe(Effect.as(true)));
      return Effect.gen(function* () {
        const recovery = yield* Recovery.ProviderRuntimeRecoveryService;
        yield* recovery.recover;
        const activating = yield* Effect.forkChild(recovery.activateHandoffs);
        yield* TestClock.adjust("40 seconds");
        assert.equal(rejoin.mock.calls.length, 2);
        yield* TestClock.adjust("20 seconds");
        yield* Fiber.join(activating);
        for (const [, activated] of rejoin.mock.calls) assert.isTrue(yield* activated);
      }).pipe(Effect.provide(service));
    },
  );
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

  it("moves a snoozed thread, which recovery would never continue", () => {
    const a = running("a");
    const snoozed = running("a", { thread: { ...a.thread, snoozedUntil: "later" } });
    assert.equal(handoffTurn(snoozed)?.runId, "run-a");
    assert.equal(handoffTurn(snoozed, new Set([session]))?.runId, "run-a");
  });

  it("moves a turn whose session id changed only for a session that keeps its work", () => {
    const a = running("a");
    // Claude reports the session a /clear started, or a start-up retry's, during the next turn.
    const changed = running("a", { attempts: [{ ...a.attempts[0], nativeThreadId: "old" }] });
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
    readonly rejoin: NonNullable<ProviderTurnStartServiceV2["Service"]["rejoin"]>;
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
      const names = ["a", "b", "c", "d", "e", "f", "g"];
      // All seven must claim their hosts before any replay completes. A host left
      // parked behind six long scans would expire even with the new server running.
      const parked = yield* Latch.make(false);
      const rejoined = yield* Latch.make(false);
      const page = yield* Latch.make(false);
      const received = yield* Latch.make(false);
      const finish = yield* Latch.make(false);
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
        rejoin: ({ threadId }, _activated, reportProgress) =>
          Effect.gen(function* () {
            yield* ++rejoining === names.length ? rejoined.open : rejoined.await;
            if (threadId === "a") return yield* Effect.never;
            yield* page.await;
            yield* reportProgress;
            if (threadId === "c") return yield* Effect.never;
            if (threadId === "b") {
              yield* received.open;
              yield* finish.await;
            }
            return true;
          }),
        onReconcile: (threadId) => reconciled.push(threadId),
      });
      yield* Effect.gen(function* () {
        const recovery = yield* Recovery.ProviderRuntimeRecoveryService;
        yield* recovery.parkForUpdate ?? Effect.die("Handoff is off");
        const activating = yield* Effect.forkChild(recovery.activateHandoffs);
        yield* rejoined.await;
        assert.deepEqual(reconciled, []);
        yield* TestClock.adjust("20 seconds");
        yield* page.open;
        yield* received.await;
        yield* TestClock.adjust("5 seconds");
        assert.deepEqual(reconciled, ["a"]);
        yield* TestClock.adjust("15 seconds");
        yield* finish.open;
        assert.deepEqual(reconciled, ["a"]);
        yield* TestClock.adjust("5 seconds");
        yield* Fiber.join(activating);
        assert.deepEqual(reconciled, ["a", "c"]);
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

describe("a restart the server decides itself", () => {
  type Overrides = Record<string, unknown>;
  const now = DateTime.makeUnsafe("2026-12-23T00:00:00.000Z");
  /** A thread on its own process, or on the Codex process all Codex threads share. */
  function thread(name: string, driver: string, overrides: Overrides = {}) {
    const base = running(name, { runtimeRequests: [] });
    const sessionId = driver === "codex" ? "codex-session" : `session-${name}`;
    const ref = { ...base.providerThreads[0]!.nativeThreadRef, driver, strength: "strong" };
    return {
      ...base,
      runs: [{ ...base.runs[0], ordinal: 1, startedAt: now, providerInstanceId: driver }],
      providerThreads: [
        {
          ...base.providerThreads[0],
          driver,
          status: "active",
          ownerNodeId: null,
          providerInstanceId: driver,
          providerSessionId: sessionId,
          nativeThreadRef: ref,
        },
      ],
      providerSessions: [
        { ...base.providerSessions[0], driver, providerInstanceId: driver, id: sessionId },
      ],
      providerTurns: [
        { ...base.providerTurns[0], nativeTurnRef: { driver, nativeId: `native-${name}` } },
      ],
      thread: { ...base.thread, providerInstanceId: driver, deletedAt: null, snoozedUntil: null },
      ...overrides,
    } as unknown as ProjectionStore.ProjectionRuntimeRecoveryState;
  }
  const item = (type: string, extra: Overrides = {}) => ({
    type,
    status: "running",
    runId: "run-g",
    threadId: "g",
    startedAt: now,
    ...extra,
  });

  const named = (count: number) => Array.from({ length: count }, () => "bench");

  function setup(
    projections: Record<string, ProjectionStore.ProjectionRuntimeRecoveryState>,
    options: {
      readonly holds?: (session: string) => boolean;
      readonly check?: (session: string) => string | undefined;
      readonly work?: () => readonly string[];
      /** What runs in each thread's scope. Agents alone in theirs if not given. */
      readonly programs?: ReadonlyMap<string, number>;
      /** What runs beside the shared Codex process. No Codex is open if not given. */
      readonly codexPrograms?: () => number | undefined;
    } = {},
  ) {
    const admission = makeRestartAdmission();
    const calls: string[] = [];
    const open = new Set<ProviderContinuationRequest>();
    const reservation = (id: string) => ({
      check: () => Effect.succeed(options.check?.(id)),
      holdTools: (waitMs: number) =>
        Effect.sync(() => (calls.push(`hold ${id} ${waitMs}`), options.holds?.(id) ?? true)),
      reserve: (turns: readonly ProviderAdapter.RunningProviderTurn[]) =>
        Effect.sync(() => (calls.push(`reserve ${id} ${turns.length}`), true)),
      confirm: () => Effect.sync(() => (calls.push(`confirm ${id}`), true)),
      cancel: Effect.sync(() => void calls.push(`cancel ${id}`)),
      ...(id === "codex-session"
        ? {
            programs: Effect.sync(() => {
              const count = options.codexPrograms?.();
              return count === undefined ? undefined : named(count);
            }),
          }
        : {}),
    });
    const layer = Recovery.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ServerSettings.layerTest(),
          IdAllocator.layer,
          Layer.succeed(HostProcess.Platform, "linux"),
          Layer.succeed(HostProcess.Environment, {
            T3CODE_DURABLE_CODEX: "1",
            T3CODE_DURABLE_CLAUDE: "1",
            T3CODE_RESTART_READINESS: "1",
          }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getRecoveryThreadIds: () =>
              Effect.succeed(Object.keys(projections).map((id) => ThreadId.make(id))),
            getRuntimeRecoveryProjection: (id) => Effect.succeed(projections[id]!),
            getThreadRecords: <K extends ProjectionStore.ProjectionRecordField>(id: ThreadId) =>
              Effect.succeed({
                turnItems: [],
                attempts: [],
                providerTurns: [],
                subagents: projections[id]?.subagents ?? [],
              } as unknown as ProjectionStore.ProjectionRecords<K>),
            getHostedSessionIds: () =>
              Effect.succeed(
                options.codexPrograms ? [ProviderSessionId.make("codex-session")] : [],
              ),
          }),
          Layer.succeed(AgentScope, {
            ...AgentScope.defaultValue(),
            programs: (skip) =>
              Effect.sync(() => {
                const all =
                  options.programs ?? new Map(Object.keys(projections).map((id) => [id, 0]));
                return [...all]
                  .filter(([id]) => !skip.has(id))
                  .map(([threadId, count]) => ({ agent: "acp", threadId, programs: named(count) }));
              }),
          }),
          Layer.succeed(ProviderContinuationRequests, {
            offer: () => Effect.void,
            take: Effect.never,
            open,
          }),
          Layer.mock(EventSink.EventSinkV2)({}),
          Layer.mock(EffectOutbox.EffectOutboxV2)({
            restartAdmission: admission,
            restartWork: Effect.sync(() => options.work?.() ?? []),
            hasPendingProviderControl: () => Effect.succeed(false),
          }),
          Layer.mock(ProviderSessionManagerV2)({
            // `get` would keep idle sessions open, so nothing here may call it.
            peek: (id) =>
              Effect.succeedSome({
                restartReservation: reservation(id),
              } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime),
            preservesSession: (instanceId) => Effect.succeed(instanceId === "claudeAgent"),
          }),
          Layer.mock(ProviderTurnStartServiceV2)({
            rejoin: () => Effect.succeed(true),
            prepareReservation: (turn) =>
              Effect.succeed(turn as ProviderAdapter.ReservableProviderTurn),
          }),
        ),
      ),
    );
    const question = { otherWork: Effect.succeed([]), nextAdopts: Effect.succeed(() => true) };
    /** The server takes new work again. */
    const accepts = admission.track(Effect.succeed(true), Effect.succeed(false));
    return { layer, calls, question, accepts, projections, open };
  }

  const answerFor = (
    projections: Record<string, ProjectionStore.ProjectionRuntimeRecoveryState>,
    change: Partial<Recovery.RestartQuestion> = {},
    options = {},
  ) => {
    const { layer, question, calls } = setup(projections, options);
    return Effect.gen(function* () {
      yield* TestClock.setTime(now.epochMilliseconds + 5_000);
      const recovery = yield* Recovery.ProviderRuntimeRecoveryService;
      const answer = yield* recovery.answerRestart!({ ...question, ...change });
      // A question holds nothing.
      assert.deepEqual(calls, []);
      return answer;
    }).pipe(Effect.provide(layer));
  };

  it.effect("tells what moves, what it waits for and what it would cut", () =>
    Effect.gen(function* () {
      const answer = yield* answerFor({
        a: thread("a", "claudeAgent"),
        b: thread("b", "codex"),
        c: thread("c", "codex"),
        g: thread("g", "antigravity"),
      });
      assert.deepEqual(answer, {
        allowed: true,
        moves: { claudeAgent: 1, codex: 2 },
        waits: {},
        cuts: { antigravity: { running: 0, continued: 1 } },
      });
    }),
  );

  it.effect.each([
    ["a command", { turnItems: [item("command_execution")] }],
    ["a T3 tool call", { turnItems: [item("dynamic_tool", { toolName: "mcp__t3-code__x" })] }],
    ["a subagent", { turnItems: [item("subagent")] }],
    ["a compaction", { turnItems: [item("compaction")] }],
    // It outlasts the item that launched it.
    [
      "a subagent in the background",
      { subagents: [{ origin: "provider_native", status: "running" }] },
    ],
    // Recovery never continues it.
    [
      "a snooze",
      {
        thread: {
          ...thread("g", "antigravity").thread,
          snoozedUntil: DateTime.add(now, { days: 1 }),
        },
      },
    ],
  ] as const)("counts an Antigravity turn with %s as running work", ([, change]) =>
    Effect.gen(function* () {
      const answer = yield* answerFor({ g: thread("g", "antigravity", change) });
      assert.deepEqual(answer.cuts, { antigravity: { running: 1, continued: 0 } });
      assert.isFalse(answer.allowed);
    }),
  );

  const asks = (tool: Overrides = {}, question: Overrides = {}) => ({
    runtimeRequests: [
      {
        id: "ask",
        kind: "user_input",
        status: "pending",
        nodeId: "question",
        providerTurnId: "turn-g",
        nativeRequestRef: { driver: "antigravity", nativeId: "question-g" },
        responseCapability: { type: "live", providerSessionId: "session-g" },
      },
    ],
    turnItems: [
      item("dynamic_tool", {
        status: "pending",
        ordinal: 1,
        toolName: "Run ask_question",
        providerTurnId: "turn-g",
        ...tool,
      }),
      item("user_input_request", {
        status: "waiting",
        ordinal: 2,
        providerTurnId: "turn-g",
        requestId: "ask",
        nodeId: "question",
        questions: [{ id: "q1", question: "Which branch?" }],
        ...question,
      }),
    ],
  });
  const asked = asks();
  const other = (kind: string, type = "live") => ({
    ...asked.runtimeRequests[0],
    id: "other",
    kind,
    nodeId: "other",
    responseCapability: { type },
  });
  const inThread = (change: Overrides) => ({
    ...asked,
    thread: { ...thread("g", "antigravity").thread, ...change },
  });
  const beside = (field: "runtimeRequests" | "turnItems", entry: Overrides) => ({
    ...asked,
    [field]: [...asked[field], entry],
  });
  const alone = thread("g", "antigravity");

  it.effect.each([
    ["nothing else", asked, true],
    [
      "an older question that a restart kept",
      beside("runtimeRequests", other("user_input", "message")),
      false,
    ],
    [
      "another agent",
      {
        ...asked,
        runtimeRequests: asked.runtimeRequests.map((request) => ({
          ...request,
          nativeRequestRef: { driver: "cursor", nativeId: "question-g" },
        })),
      },
      false,
      "cursor",
    ],
    [
      "a conversation nobody can resume",
      {
        ...asked,
        providerThreads: [
          {
            ...alone.providerThreads[0],
            nativeThreadRef: { ...alone.providerThreads[0]?.nativeThreadRef, strength: "weak" },
          },
        ],
      },
      false,
    ],
    [
      "a queued message",
      { ...asked, runs: [...alone.runs, { ...alone.runs[0], id: "next", status: "queued" }] },
      false,
    ],
    [
      "a subagent of its own",
      { ...asked, subagents: [{ origin: "provider_native", status: "running" }] },
      false,
    ],
    [
      "a T3 subagent, whose report starts a turn",
      { ...asked, subagents: [{ origin: "app_owned", status: "running" }] },
      false,
    ],
    [
      "a T3 subagent's result that was not delivered",
      {
        ...asked,
        subagents: [
          { origin: "app_owned", status: "completed", completionDelivery: { state: "pending" } },
        ],
      },
      false,
    ],
    [
      "a T3 subagent's result that was delivered",
      {
        ...asked,
        subagents: [
          { origin: "app_owned", status: "completed", completionDelivery: { state: "delivered" } },
        ],
      },
      true,
    ],
    [
      "a parent that waits for it",
      inThread({
        lineage: { ...alone.thread.lineage, relationshipToParent: "subagent" },
      }),
      false,
    ],
    [
      "a parent on a linked machine",
      inThread({ delegatedFrom: { environmentId: "box", threadId: "parent" } }),
      false,
    ],
    ["a workflow that waits for it", inThread({ workflowRun: { runId: "flow" } }), false],
    ["a second question", beside("runtimeRequests", other("user_input")), false],
    ["an approval", beside("runtimeRequests", other("command")), false],
    ["another tool call", asks({ toolName: "Run view_file" }), false],
    ["a tool call before it", asks({ ordinal: 0 }), false],
    ["a tool of an earlier turn", asks({ providerTurnId: "turn-before" }), false],
    ["a tool that runs and asks", asks({ status: "running" }), false],
    ["a command", beside("turnItems", item("command_execution")), false],
    ["a question without text", asks({}, { questions: [{ id: "q1", question: " " }] }), false],
  ] as ReadonlyArray<readonly [string, Overrides, boolean, string?]>)(
    "cuts a turn that waits for an answer, with %s",
    ([, change, cut, driver = "antigravity"]) =>
      Effect.gen(function* () {
        const counts = (continued: boolean) => ({
          [driver]: { running: continued ? 0 : 1, continued: continued ? 1 : 0 },
        });
        const answer = yield* answerFor({ g: thread("g", driver, change) });
        assert.deepEqual(answer.cuts, counts(cut));
        // What it left running ends with it all the same.
        const programs = new Map([["g", 1]]);
        const busy = yield* answerFor({ g: thread("g", driver, change) }, {}, { programs });
        assert.deepEqual(busy.cuts, counts(false));
      }),
  );

  it.effect("cuts a turn that an update just before had cut too", () =>
    Effect.gen(function* () {
      const [run] = thread("g", "antigravity").runs;
      const runs = [{ ...run, requestedAt: now, restartContinuationOfRunId: "run-old" }];
      assert.isTrue((yield* answerFor({ g: thread("g", "antigravity", { runs }) })).allowed);
    }),
  );

  it.effect.each([
    ["a program T3 was not told about", new Map([["g", 1]])],
    ["no scope of its own to look into", new Map<string, number>()],
  ] as const)("counts an Antigravity turn with %s as running work", ([, programs]) =>
    Effect.gen(function* () {
      const answer = yield* answerFor({ g: thread("g", "antigravity") }, {}, { programs });
      assert.deepEqual(answer.cuts, { antigravity: { running: 1, continued: 0 } });
      assert.isFalse(answer.allowed);
    }),
  );

  it.effect("waits for a program an idle agent left behind, not for one that moves along", () =>
    Effect.gen(function* () {
      const programs = new Map([["a", 3]]);
      const threads = { a: thread("a", "claudeAgent") };
      assert.isTrue((yield* answerFor(threads, {}, { programs })).allowed);
      const idle = yield* answerFor({}, {}, { programs });
      assert.deepEqual(idle.waits, { "an idle agent left a program running": 1 });
      assert.deepEqual(idle.left, [
        { agent: "acp", threadId: "a", programs: ["bench", "bench", "bench"] },
      ]);
      assert.isFalse(idle.allowed);
    }),
  );

  it.effect("waits for a program beside a Codex that has no turn to move", () =>
    Effect.gen(function* () {
      const beside = (count: number | undefined) => ({ codexPrograms: () => count });
      const left = { "an idle agent left a program running": 1 };
      assert.deepEqual((yield* answerFor({}, {}, beside(1))).waits, left);
      assert.deepEqual((yield* answerFor({}, {}, beside(1))).left, [
        { agent: "codex", threadId: undefined, programs: ["bench"] },
      ]);
      // One that can't be looked at could be running anything.
      assert.deepEqual((yield* answerFor({}, {}, beside(undefined))).waits, left);
      assert.isTrue((yield* answerFor({}, {}, beside(0))).allowed);
      assert.isTrue((yield* answerFor({ b: thread("b", "codex") }, {}, beside(1))).allowed);
    }),
  );

  it.effect("waits for work that no agent session accounts for", () =>
    Effect.gen(function* () {
      const answer = yield* answerFor({ a: thread("a", "claudeAgent", { providerThreads: [] }) });
      assert.deepEqual(answer.waits, { "work without an agent session": 1 });
    }),
  );

  it.effect("counts an idle thread whose only work is a subagent", () =>
    Effect.gen(function* () {
      const base = thread("a", "claudeAgent");
      const idle = thread("a", "claudeAgent", {
        runs: [{ ...base.runs[0], status: "completed" }],
        providerTurns: [],
        subagents: [{ origin: "provider_native", status: "running", runId: base.runs[0]!.id }],
      });
      const answer = yield* answerFor({ a: idle });
      // This fixture keeps no record of the ended turn, so it can't move. It isn't missed.
      assert.deepEqual(answer.waits, {
        "claudeAgent: its background work cannot be handed over": 1,
      });
    }),
  );

  it.effect.each([
    [
      "a T3 tool call that outlasts the wait",
      {
        turnItems: [
          item("dynamic_tool", { runId: "run-a", threadId: "a", toolName: "mcp__t3-code__x" }),
        ],
      },
      "claudeAgent: a T3 tool call is running",
    ],
    [
      "one Codex makes outside Code Mode",
      {
        turnItems: [
          item("dynamic_tool", {
            runId: "run-a",
            threadId: "a",
            toolName: "t3-code-direct.delegate_task",
          }),
        ],
      },
      "claudeAgent: a T3 tool call is running",
    ],
    ["a turn that is starting", { providerTurns: [] }, "claudeAgent: a turn is starting"],
  ] as const)("waits for %s", ([, change, reason]) =>
    Effect.gen(function* () {
      const answer = yield* answerFor({ a: thread("a", "claudeAgent", change) });
      assert.deepEqual(answer.waits, { [reason]: 1 });
    }),
  );

  it.effect("waits for its own work, a busy adapter and a version that cannot take over", () =>
    Effect.gen(function* () {
      const threads = { a: thread("a", "claudeAgent"), b: thread("b", "codex") };
      const other = { otherWork: Effect.succeed(["a terminal program is running"]) };
      const busy = yield* answerFor(threads, other, {
        check: (id: string) => (id === "codex-session" ? "a web search is running" : undefined),
        work: () => ["server work is queued"],
      });
      assert.deepEqual(busy.waits, {
        "a terminal program is running": 1,
        "server work is queued": 1,
        "codex: a web search is running": 1,
      });
      const old = yield* answerFor(threads, {
        nextAdopts: Effect.succeed((driver) => driver === "codex"),
      });
      assert.deepEqual(old.waits, { "claudeAgent: the next version cannot take it over": 1 });
      assert.isFalse(old.allowed);
    }),
  );

  it.effect(
    "reserves each process once even when an active and a snoozed turn share one Codex process",
    () => {
      const test = setup({
        a: thread("a", "claudeAgent"),
        b: thread("b", "codex"),
        c: thread("c", "codex", { thread: { ...thread("c", "codex").thread, snoozedUntil: now } }),
        d: thread("d", "claudeAgent"),
      });
      return Effect.gen(function* () {
        const recovery = yield* Recovery.ProviderRuntimeRecoveryService;
        const { hold, answer } = yield* recovery.reserveUpdate!(test.question);
        assert.isTrue(answer.allowed);
        assert.deepEqual(hold?.runIds as unknown[], ["run-a", "run-b", "run-c", "run-d"]);
        assert.sameMembers(test.calls.splice(0), [
          ...["session-a", "codex-session", "session-d"].map((id) => `hold ${id} 1500`),
          "reserve session-a 1",
          "reserve codex-session 2",
          "reserve session-d 1",
          ...["session-a", "codex-session", "session-d"].map((id) => `confirm ${id}`),
        ]);
        assert.isFalse(yield* test.accepts);
        yield* hold!.cancel;
        assert.lengthOf(test.calls, 3);
        assert.isTrue(yield* test.accepts);
      }).pipe(Effect.provide(test.layer));
    },
  );

  it.effect("releases every session and admission when one refuses", () => {
    const test = setup(
      { a: thread("a", "claudeAgent"), b: thread("b", "claudeAgent") },
      { holds: (id) => id !== "session-b" },
    );
    return Effect.gen(function* () {
      const recovery = yield* Recovery.ProviderRuntimeRecoveryService;
      const { hold, answer } = yield* recovery.reserveUpdate!(test.question);
      assert.isUndefined(hold);
      assert.deepEqual(answer.waits, { "a session refused the reservation": 1 });
      assert.includeMembers(test.calls, ["cancel session-a", "cancel session-b"]);
      assert.isTrue(yield* test.accepts);
    }).pipe(Effect.provide(test.layer));
  });

  it.effect("refuses the commit when the second check finds a change", () => {
    const work: string[] = [];
    const test = setup({ a: thread("a", "claudeAgent") }, { work: () => work });
    return Effect.gen(function* () {
      const recovery = yield* Recovery.ProviderRuntimeRecoveryService;
      const { hold } = yield* recovery.reserveUpdate!(test.question);
      assert.isTrue(yield* hold!.confirm);
      work.push("server work is queued");
      assert.isFalse(yield* hold!.confirm);
      work.pop();
      test.projections.b = thread("b", "claudeAgent");
      assert.isFalse(yield* hold!.confirm);
      delete test.projections.b;
      // The answer the watcher got did not name this turn.
      test.projections.g = thread("g", "antigravity");
      assert.isFalse(yield* hold!.confirm);
      yield* hold!.cancel;
      assert.isTrue(yield* test.accepts);
    }).pipe(Effect.provide(test.layer));
  });

  it.effect("restarts only once every finished job's report is stored or saved", () => {
    const test = setup({
      a: thread("a", "claudeAgent"),
      b: thread("b", "codex"),
      g: thread("g", "antigravity"),
    });
    const offered = (providerThreadId: string, extra: object = {}) =>
      ({ providerThreadId, detail: null, ...extra }) as unknown as ProviderContinuationRequest;
    return Effect.gen(function* () {
      const recovery = yield* Recovery.ProviderRuntimeRecoveryService;
      const { hold } = yield* recovery.reserveUpdate!(test.question);
      for (const [request, ready] of [
        // It moves with its session.
        [offered("provider-thread-a"), true],
        // Stored with its task.
        [offered("idle", { delegatedCompletion: {} }), true],
        [offered("idle"), false],
        [offered("provider-thread-b"), false],
        [offered("provider-thread-g"), false],
        // The thread has gone on in another Claude session since.
        [offered("provider-thread-a-before", { threadId: "a", driver: "claudeAgent" }), false],
      ] as const) {
        test.open.add(request);
        assert.equal(yield* hold!.confirm, ready, JSON.stringify(request));
        test.open.delete(request);
      }
      assert.isTrue(yield* hold!.confirm);
      yield* hold!.cancel;
      test.open.add(offered("idle"));
      assert.deepEqual((yield* recovery.answerRestart!(test.question)).waits, {
        "a finished job's report is on its way": 1,
      });
    }).pipe(Effect.provide(test.layer));
  });

  it.effect("cuts an Antigravity turn only if it is still idle at the commit", () => {
    const programs = new Map([
      ["g", 0],
      ["h", 0],
    ]);
    const numbers = { current: true };
    const g = thread("g", "antigravity");
    const h = thread("h", "antigravity");
    const test = setup({ a: thread("a", "claudeAgent"), g, h }, { programs });
    return Effect.gen(function* () {
      const recovery = yield* Recovery.ProviderRuntimeRecoveryService;
      const { hold, answer } = yield* recovery.reserveUpdate!({
        ...test.question,
        nextAdopts: Effect.sync(() => () => numbers.current),
      });
      assert.deepEqual(answer.cuts, { antigravity: { running: 0, continued: 2 } });
      // Only turns that move are handed to the next server.
      assert.deepEqual(hold?.runIds as unknown[], ["run-a"]);
      // Threads come in the order they last changed, which means nothing here.
      delete test.projections.g;
      test.projections.g = g;
      assert.isTrue(yield* hold!.confirm);
      programs.set("g", 1);
      assert.isFalse(yield* hold!.confirm);
      programs.set("g", 0);
      test.projections.g = thread("g", "antigravity", { turnItems: [item("subagent")] });
      assert.isFalse(yield* hold!.confirm);
      test.projections.g = g;
      // Staged again meanwhile, with other numbers.
      numbers.current = false;
      assert.isFalse(yield* hold!.confirm);
      numbers.current = true;
      assert.isTrue(yield* hold!.confirm);
      yield* hold!.cancel;
      assert.isTrue(yield* test.accepts);
    }).pipe(Effect.provide(test.layer));
  });

  it.effect(
    "reserves nothing while an Antigravity turn runs a command, and an idle server at once",
    () =>
      Effect.gen(function* () {
        const busy = thread("g", "antigravity", { turnItems: [item("command_execution")] });
        for (const [projections, allowed] of [
          [{ a: thread("a", "claudeAgent"), g: busy }, false],
          [{}, true],
        ] as const) {
          const test = setup({ ...projections });
          yield* Effect.gen(function* () {
            const recovery = yield* Recovery.ProviderRuntimeRecoveryService;
            const { hold } = yield* recovery.reserveUpdate!(test.question);
            assert.equal(hold !== undefined, allowed);
            assert.deepEqual(test.calls, []);
            if (hold) yield* hold.cancel;
            assert.isTrue(yield* test.accepts);
          }).pipe(Effect.provide(test.layer));
        }
      }),
  );
});
