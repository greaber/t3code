import { assert, describe, it, vi } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

import * as ServerSettings from "../serverSettings.ts";
import * as EventSink from "./EventSink.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { handoffTurn } from "./ProviderHandoff.ts";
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
