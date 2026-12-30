import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  ProjectId,
  ProviderInstanceId,
  ScheduledTaskUpsertInput,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as GateRunner from "./gateRunner.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";

const decodeUpsertInput = Schema.decodeUnknownEffect(ScheduledTaskUpsertInput);

const baseInput = {
  title: "Nightly CI check",
  prompt: "Investigate and fix any failed nightly CI workflow.",
  enabled: true,
  schedule: { type: "interval" as const, everyMs: 60_000 },
  projectId: ProjectId.make("project:syq"),
  workspaceStrategy: { type: "root" as const },
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.3-astra" },
  runtimeMode: "full-access" as const,
  interactionMode: "default" as const,
  createdBy: "user" as const,
  creationSource: "web" as const,
};

const makeDeps = (options: {
  readonly gateResult: GateRunner.GateRunResult;
  readonly sent?: Ref.Ref<ReadonlyArray<{ readonly threadId: ThreadId; readonly text: string }>>;
  readonly launched?: Ref.Ref<ReadonlyArray<{ readonly text: string }>>;
  readonly onScheduledTick?: (tick: Effect.Effect<void, never, never>) => void;
  readonly managedPolicy?: ReturnType<typeof ManagedPolicy.layerTest>;
}) =>
  Layer.mergeAll(
    NodeCrypto.layer,
    options.managedPolicy ?? ManagedPolicy.layerTest(),
    Layer.mock(Scheduler.Scheduler)({
      register: <E, R>(name: string, effect: Effect.Effect<void, E, R>) =>
        Effect.gen(function* () {
          const context = yield* Effect.context<R>();
          if (name === "scheduled-tasks") {
            options.onScheduledTick?.(effect.pipe(Effect.provideContext(context), Effect.ignore));
          }
        }),
    }),
    Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
      namedProjectsRoot: "/projects",
      isScratchProject: () => Effect.succeed(false),
    }),
    Layer.mock(SecretRequests.SecretRequests)({}),
    Layer.mock(ThreadLaunchService.ThreadLaunchService)({
      isNonGitProject: () => Effect.succeed(false),
      launch: (input) =>
        Effect.gen(function* () {
          if (options.launched !== undefined && input.initialMessage !== undefined) {
            yield* Ref.update(options.launched, (items) => [
              ...items,
              { text: input.initialMessage!.text },
            ]);
          }
          return { threadId: ThreadId.make("thread:launched-1") } as never;
        }),
    }),
    Layer.mock(ThreadManagementService.ThreadManagementService)({
      getThreadShell: (threadId) =>
        Effect.succeed({
          id: threadId,
          projectId: baseInput.projectId,
          archivedAt: null,
          deletedAt: null,
        } as never),
      getThreadRecords: () => Effect.succeed({ runs: [], messages: [] } as never),
      getProjectThreadRecords: () =>
        Effect.succeed({ runs: [], messages: [], turnItems: [] } as never),
      sendToThread: (input) =>
        Effect.gen(function* () {
          if (options.sent !== undefined) {
            yield* Ref.update(options.sent, (items) => [
              ...items,
              { threadId: input.threadId, text: input.text },
            ]);
          }
          return {} as never;
        }),
    }),
    Layer.succeed(GateRunner.ScheduledTaskGateRunner, {
      run: () => Effect.succeed(options.gateResult),
    }),
  );

it.effect(
  "skips the agent turn on exit 0 while recording lastGateCheck and advancing nextRunAt",
  () =>
    Effect.gen(function* () {
      const start = DateTime.makeUnsafe("2026-12-30T06:00:00.000Z");
      yield* TestClock.setTime(DateTime.toEpochMillis(start));
      const sent = yield* Ref.make<
        ReadonlyArray<{ readonly threadId: ThreadId; readonly text: string }>
      >([]);
      const launched = yield* Ref.make<ReadonlyArray<{ readonly text: string }>>([]);
      let tick: Effect.Effect<void> = Effect.void;

      const deps = makeDeps({
        gateResult: {
          outcome: "passed",
          exitCode: 0,
          durationMs: 142,
          stdout: "All 3 workflows passed.\n",
          stderr: "",
          stdoutTruncated: false,
          stderrTruncated: false,
          errorMessage: null,
          summary: "All 3 workflows passed.",
        },
        sent,
        launched,
        onScheduledTick: (effect) => {
          tick = effect;
        },
      });

      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const input = yield* decodeUpsertInput({
          ...baseInput,
          threadId: ThreadId.make("thread:bound-ci"),
          threadMode: "fresh_session",
          gate: { command: "check-ci.sh", timeoutSeconds: 45 },
        });
        const { task: created } = yield* service.upsert(input);
        expect(created.gate).toEqual({ command: "check-ci.sh", timeoutSeconds: 45 });
        expect(created.lastGateCheck).toBeUndefined();

        yield* TestClock.adjust("60 seconds");
        yield* tick;

        const listed = (yield* service.list()).tasks[0]!;
        expect(yield* Ref.get(sent)).toEqual([]);
        expect(yield* Ref.get(launched)).toEqual([]);
        expect(listed.lastRunStatus).toBe("succeeded");
        expect(listed.lastRunError).toBeNull();
        expect(listed.runCount).toBe(1);
        expect(listed.lastRunAt).toBe("2026-12-30T06:01:00.000Z");
        expect(listed.nextRunAt).toBe("2026-12-30T06:02:00.000Z");
        expect(listed.lastGateCheck).toEqual({
          checkedAt: "2026-12-30T06:01:00.000Z",
          outcome: "passed",
          exitCode: 0,
          durationMs: 142,
          summary: "All 3 workflows passed.",
        });

        // Manual runNow also respects the gate and returns threadId: null when green.
        const manual = yield* service.runNow({ id: created.id });
        expect(manual.threadId).toBeNull();
        expect(manual.task.runCount).toBe(2);
        expect(yield* Ref.get(sent)).toEqual([]);
      }).pipe(Effect.provide(ScheduledTaskService.layer.pipe(Layer.provide(deps))));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("wakes the agent turn with injected gate output when the gate fails or times out", () =>
  Effect.gen(function* () {
    const start = DateTime.makeUnsafe("2026-12-30T06:00:00.000Z");
    yield* TestClock.setTime(DateTime.toEpochMillis(start));
    const sent = yield* Ref.make<
      ReadonlyArray<{ readonly threadId: ThreadId; readonly text: string }>
    >([]);
    let tick: Effect.Effect<void> = Effect.void;

    const deps = makeDeps({
      gateResult: {
        outcome: "failed",
        exitCode: 1,
        durationMs: 850,
        stdout:
          "macos.yml: conclusion=failure url=https://github.com/greaber/syq/actions/runs/99\n",
        stderr: "1 workflow failed\n",
        stdoutTruncated: false,
        stderrTruncated: false,
        errorMessage: null,
        summary: "Exit 1: 1 workflow failed",
      },
      sent,
      onScheduledTick: (effect) => {
        tick = effect;
      },
    });

    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const input = yield* decodeUpsertInput({
        ...baseInput,
        threadId: ThreadId.make("thread:bound-ci"),
        threadMode: "fresh_session",
        gate: { command: "check-ci.sh" },
      });
      yield* service.upsert(input);

      yield* TestClock.adjust("60 seconds");
      yield* tick;

      const messages = yield* Ref.get(sent);
      expect(messages).toHaveLength(1);
      expect(messages[0]!.threadId).toBe("thread:bound-ci");
      expect(messages[0]!.text).toContain("[Scheduled task pre-check failed (exit code 1, 850ms)]");
      expect(messages[0]!.text).toContain("macos.yml: conclusion=failure");
      expect(messages[0]!.text).toContain("1 workflow failed");
      expect(messages[0]!.text).toContain(baseInput.prompt);

      const listed = (yield* service.list()).tasks[0]!;
      expect(listed.lastRunStatus).toBe("succeeded");
      expect(listed.lastGateCheck).toEqual({
        checkedAt: "2026-12-30T06:01:00.000Z",
        outcome: "failed",
        exitCode: 1,
        durationMs: 850,
        summary: "Exit 1: 1 workflow failed",
      });
    }).pipe(Effect.provide(ScheduledTaskService.layer.pipe(Layer.provide(deps))));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "preserves, updates, clears, validates, and cleans up gates across edits and deletes",
  () =>
    Effect.gen(function* () {
      const deps = makeDeps({
        gateResult: {
          outcome: "passed",
          exitCode: 0,
          durationMs: 10,
          stdout: "ok",
          stderr: "",
          stdoutTruncated: false,
          stderrTruncated: false,
          errorMessage: null,
          summary: "ok",
        },
      });
      const sql = yield* SqlClient.SqlClient;

      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const created = yield* service.upsert(
          yield* decodeUpsertInput({
            ...baseInput,
            gate: { command: "check.sh", timeoutSeconds: 30 },
          }),
        );
        yield* service.runNow({ id: created.task.id });
        expect((yield* service.list()).tasks[0]!.lastGateCheck?.outcome).toBe("passed");

        // Omitting `gate` (older client save) keeps both the gate config and lastGateCheck.
        const kept = yield* service.upsert(
          yield* decodeUpsertInput({
            ...baseInput,
            id: created.task.id,
            title: "Renamed",
          }),
        );
        expect(kept.task.gate).toEqual({ command: "check.sh", timeoutSeconds: 30 });
        expect(kept.task.lastGateCheck?.outcome).toBe("passed");

        // Changing the gate command clears stale lastGateCheck.
        const changed = yield* service.upsert(
          yield* decodeUpsertInput({
            ...baseInput,
            id: created.task.id,
            gate: { command: "check-v2.sh", timeoutSeconds: 60 },
          }),
        );
        expect(changed.task.gate).toEqual({ command: "check-v2.sh", timeoutSeconds: 60 });
        expect(changed.task.lastGateCheck).toBeUndefined();

        // Rejects gate on webhook tasks.
        const webhookErr = yield* service
          .upsert(
            yield* decodeUpsertInput({
              ...baseInput,
              schedule: { type: "webhook" },
              gate: { command: "echo no" },
            }),
          )
          .pipe(Effect.flip);
        expect(webhookErr.message).toContain("Webhook tasks cannot use a shell pre-check gate");

        // Explicit null clears the gate.
        const cleared = yield* service.upsert(
          yield* decodeUpsertInput({
            ...baseInput,
            id: created.task.id,
            gate: null,
          }),
        );
        expect(cleared.task.gate).toBeUndefined();

        // Re-add gate and verify delete removes the sidecar row.
        yield* service.upsert(
          yield* decodeUpsertInput({
            ...baseInput,
            id: created.task.id,
            gate: { command: "check-v2.sh" },
          }),
        );
        yield* service.delete({ id: created.task.id });
        const remaining = yield* sql`SELECT task_id FROM scheduled_task_gates`;
        expect(remaining).toEqual([]);
      }).pipe(Effect.provide(ScheduledTaskService.layer.pipe(Layer.provide(deps))));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "refuses enabling a gated task when managed policy caps runtime mode below full-access",
  () =>
    Effect.gen(function* () {
      const deps = makeDeps({
        gateResult: {
          outcome: "passed",
          exitCode: 0,
          durationMs: 10,
          stdout: "",
          stderr: "",
          stdoutTruncated: false,
          stderrTruncated: false,
          errorMessage: null,
          summary: null,
        },
        managedPolicy: ManagedPolicy.layerTest({
          schemaVersion: 1,
          organization: "Acme",
          limits: { maxRuntimeMode: "auto-accept-edits" },
        }),
      });

      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const enabledErr = yield* service
          .upsert(
            yield* decodeUpsertInput({
              ...baseInput,
              runtimeMode: "auto-accept-edits",
              gate: { command: "echo hi" },
            }),
          )
          .pipe(Effect.flip);
        expect(enabledErr.message).toContain("Auto-accept edits");

        const disabled = yield* service.upsert(
          yield* decodeUpsertInput({
            ...baseInput,
            enabled: false,
            runtimeMode: "auto-accept-edits",
            gate: { command: "echo hi" },
          }),
        );
        const enableErr = yield* service
          .setEnabled({ id: disabled.task.id, enabled: true })
          .pipe(Effect.flip);
        expect(enableErr.message).toContain("Auto-accept edits");
      }).pipe(Effect.provide(ScheduledTaskService.layer.pipe(Layer.provide(deps))));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
