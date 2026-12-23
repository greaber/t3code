import { assert, describe, it, vi } from "@effect/vitest";
import { ProviderSessionId, ThreadId } from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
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

  it("finds an idle session by its last run, and only while exactly one has work", () => {
    const a = idle();
    assert.equal(idleHandoffRun(a)?.run.id, "run-a");
    // Snoozing hides a thread. Its benchmark keeps running.
    assert.isDefined(idleHandoffRun(idle({ thread: { ...a.thread, snoozedUntil: "later" } })));
    for (const change of [
      { runs: [{ ...a.runs[0], status: "waiting" }] },
      { runs: [{ ...a.runs[0], startedAt: null }] },
      { thread: { ...a.thread, archivedAt: "now" } },
      { providerThreads: [{ ...a.providerThreads[0], pendingBackgroundTasks: [] }] },
      { providerThreads: [...a.providerThreads, ...a.providerThreads] },
      { providerSessions: [{ ...a.providerSessions[0], status: "stopped" }] },
    ])
      assert.isUndefined(idleHandoffRun(idle(change)));
  });

  function setupIdle(rejoins: boolean) {
    const reconciled: string[] = [];
    const steps: string[] = [];
    const parkForRestart = vi.fn((_turns: readonly ProviderAdapter.RunningProviderTurn[]) =>
      Effect.succeed(true),
    );
    const a = running("a");
    const layer = Recovery.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ServerSettings.layerTest(),
          IdAllocator.layer,
          Layer.succeed(HostProcess.Platform, "linux"),
          Layer.succeed(HostProcess.Environment, { T3CODE_DURABLE_CLAUDE: "1" }),
          Layer.succeed(ServerConfig, { stateDir: "/state" } as never),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getRecoveryThreadIds: () => Effect.succeed([a.thread.id, child]),
            getHostedSessionIds: () => Effect.succeed([session]),
            getRuntimeRecoveryProjection: (id) =>
              Effect.succeed(
                id === child
                  ? running("child", {
                      runs: [],
                      attempts: [],
                      providerTurns: [],
                      runtimeRequests: [],
                    })
                  : idle(),
              ),
            getThreadRecords: <K extends ProjectionStore.ProjectionRecordField>() =>
              Effect.succeed({
                turnItems: [],
                attempts: a.attempts,
                providerTurns: [{ ...a.providerTurns[0], status: "completed" }],
              } as unknown as ProjectionStore.ProjectionRecords<K>),
          }),
          Layer.mock(EventSink.EventSinkV2)({
            withProviderBatch: (effect) => effect as never,
            commitCommand: (input) =>
              Effect.sync(() => {
                reconciled.push(input.threadId);
                steps.push("reconcile");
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
            release: () => Effect.sync(() => void steps.push("close")),
            retireHost: () => Effect.sync(() => void steps.push("confirm stopped")),
          }),
          Layer.mock(ProviderTurnStartServiceV2)({ rejoin: () => Effect.succeed(rejoins) }),
        ),
      ),
    );
    return { layer, parkForRestart, reconciled, steps };
  }

  it.effect("parks an idle session with its subagents and leaves both threads alone", () => {
    const { layer, parkForRestart, reconciled } = setupIdle(true);
    return Effect.gen(function* () {
      const recovery = yield* Recovery.ProviderRuntimeRecoveryService;
      yield* recovery.parkForUpdate ?? Effect.die("Handoff is off");
      yield* recovery.reconcile("shutdown");
      const [turn] = parkForRestart.mock.calls[0]?.[0] ?? [];
      assert.isTrue(turn?.settled);
      assert.equal(turn?.providerTurn.id, "turn-a");
      assert.deepEqual(turn?.children, [
        { threadId: child, providerThreadId: "child-provider-thread" as never },
      ]);
      assert.deepEqual(reconciled, []);
    }).pipe(Effect.provide(layer));
  });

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
