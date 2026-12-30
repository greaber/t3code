import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProviderAdapters from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as Launch from "../orchestration-v2/ThreadLaunchService.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as Projects from "../project/ProjectService.ts";
import * as Providers from "../provider/ProviderRegistry.ts";
import * as Schedules from "../scheduledTasks/ScheduledTaskService.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as Secrets from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Git from "../vcs/GitVcsDriver.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import * as Mcp from "./OrchestratorMcpService.ts";

const dependencies = Layer.mergeAll(
  NodeCrypto.layer,
  NodeServices.layer,
  Sqlite.layerMemory,
  ServerSettings.layerTest(),
  ManagedPolicy.layerTest(),
  Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
    namedProjectsRoot: "/projects",
    isScratchProject: () => Effect.succeed(false),
  }),
  Layer.mock(Projects.ProjectService)({
    getById: (id) =>
      Effect.succeedSome({
        id,
        title: "Project",
        workspaceRoot: "/projects/project",
        defaultModelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
        scripts: [],
      } as never),
  }),
  Layer.mock(Providers.ProviderRegistry)({}),
  Layer.mock(ProviderAdapters.ProviderAdapterRegistryV2)({}),
  Layer.mock(Threads.ThreadManagementService)({}),
  Layer.mock(Launch.ThreadLaunchService)({
    isNonGitProject: () => Effect.succeed(true),
  }),
  Layer.mock(Git.GitVcsDriver)({
    resolvePrimaryRemoteName: () => Effect.succeed("origin"),
    resolveDefaultBranchName: () => Effect.succeed("main"),
    resolveCommit: () => Effect.succeed({ sha: "abc123", subject: "init" } as never),
  }),
  Layer.mock(Secrets.SecretRequests)({}),
  Layer.mock(RemoteDelegation.RemoteDelegation)({}),
  Layer.mock(Scheduler.Scheduler)({ register: () => Effect.void }),
);

const client: McpInvocationScope = {
  environmentId: EnvironmentId.make("schedule-test"),
  requestNamespace: "client",
  thread: undefined,
  client: { sessionId: "client", label: "Test", access: "full-access" },
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

const fixture = Effect.gen(function* () {
  const schedules = yield* Schedules.ScheduledTaskService;
  const { task } = yield* schedules.upsert({
    title: "Scheduled review",
    prompt: "Review",
    projectId: ProjectId.make("project"),
    schedule: { type: "interval", everyMs: 60_000 },
    enabled: true,
    workspaceStrategy: { type: "root" },
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
    runtimeMode: "full-access",
    interactionMode: "default",
  });
  return { schedules, id: task.id };
});

const layer = Schedules.layer.pipe(Layer.provideMerge(dependencies));

it.effect("an MCP edit cannot recreate a concurrently deleted schedule", () =>
  Effect.gen(function* () {
    const { schedules, id } = yield* fixture;
    const editing = {
      ...schedules,
      list: () => schedules.list().pipe(Effect.tap(() => schedules.delete({ id }))),
    };
    const result = yield* Mcp.OrchestratorMcpService.pipe(
      Effect.flatMap((mcp) =>
        mcp.updateScheduledTask(client, { scheduledTaskId: id, enabled: false }),
      ),
      Effect.provide(Mcp.layer),
      Effect.provideService(Schedules.ScheduledTaskService, editing),
      Effect.result,
    );
    expect((yield* schedules.list()).tasks).toEqual([]);
    expect(result._tag).toBe("Failure");
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "schedule_task and list_scheduled_tasks round-trip and clear a gate, requiring full-access default mode",
  () =>
    Effect.gen(function* () {
      const mcp = yield* Mcp.OrchestratorMcpService;
      const schedules = yield* Schedules.ScheduledTaskService;
      const projectId = ProjectId.make("project");

      const emptyCreate = yield* mcp
        .scheduleTask(client, {
          projectId,
          prompt: "Check.",
          schedule: { type: "fixed_time", timeOfDay: "07:00" },
          gate: { command: "   " },
          bindToCurrentThread: false,
        })
        .pipe(Effect.flip);
      expect(emptyCreate.code).toBe("invalid_request");

      const created = yield* mcp.scheduleTask(client, {
        projectId,
        title: "Gated check",
        prompt: "Fix broken check.",
        schedule: { type: "fixed_time", timeOfDay: "07:00" },
        gate: { command: "check.sh", timeoutSeconds: 45 },
        bindToCurrentThread: false,
        clientRequestId: "gated-schedule-retry-key",
      });
      expect(created.gate).toEqual({ command: "check.sh", timeoutSeconds: 45 });

      // Retrying the same gated schedule_task call with the same clientRequestId succeeds idempotently.
      const replayed = yield* mcp.scheduleTask(client, {
        projectId,
        title: "Gated check",
        prompt: "Fix broken check.",
        schedule: { type: "fixed_time", timeOfDay: "07:00" },
        gate: { command: "check.sh", timeoutSeconds: 45 },
        bindToCurrentThread: false,
        clientRequestId: "gated-schedule-retry-key",
      });
      expect(replayed.scheduledTaskId).toBe(created.scheduledTaskId);
      expect(replayed.gate).toEqual({ command: "check.sh", timeoutSeconds: 45 });

      const listed = yield* mcp.listScheduledTasks(client, {
        projectId,
        scheduledTaskId: created.scheduledTaskId,
      });
      expect(listed.tasks).toHaveLength(1);
      expect(listed.tasks[0]!.gate).toEqual({ command: "check.sh", timeoutSeconds: 45 });

      // Non-full-access callers cannot create a gated task or edit an existing gated task,
      // even when the task's own agent runtimeMode is auto-accept-edits.
      const { task: autoAcceptGated } = yield* schedules.upsert({
        title: "Auto-accept gated",
        prompt: "Fix it.",
        projectId,
        schedule: { type: "fixed_time", timeOfDay: "07:00" },
        enabled: true,
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
        runtimeMode: "auto-accept-edits",
        interactionMode: "default",
        gate: { command: "check.sh" },
      });

      const narrowClient: McpInvocationScope = {
        ...client,
        client: { sessionId: "narrow", label: "Narrow", access: "auto-accept-edits" },
      };
      const createDenied = yield* mcp
        .scheduleTask(narrowClient, {
          projectId,
          prompt: "Check.",
          schedule: { type: "fixed_time", timeOfDay: "07:00" },
          gate: { command: "echo hi" },
          bindToCurrentThread: false,
        })
        .pipe(Effect.flip);
      expect(createDenied.code).toBe("runtime_mode_escalation_denied");

      const editDenied = yield* mcp
        .updateScheduledTask(narrowClient, {
          scheduledTaskId: autoAcceptGated.id,
          prompt: "Tampered",
        })
        .pipe(Effect.flip);
      expect(editDenied.code).toBe("runtime_mode_escalation_denied");

      // Plan-mode callers cannot create or edit gated tasks even at full-access runtimeMode.
      const planClient: McpInvocationScope = {
        ...client,
        client: {
          sessionId: "plan",
          label: "Plan",
          access: "full-access",
          narrowedTo: { runtimeMode: "full-access", interactionMode: "plan" },
        },
      };
      const planCreateDenied = yield* mcp
        .scheduleTask(planClient, {
          projectId,
          prompt: "Check.",
          schedule: { type: "fixed_time", timeOfDay: "07:00" },
          gate: { command: "echo hi" },
          bindToCurrentThread: false,
        })
        .pipe(Effect.flip);
      expect(planCreateDenied.code).toBe("interaction_mode_escalation_denied");

      const planEditDenied = yield* mcp
        .updateScheduledTask(planClient, {
          scheduledTaskId: autoAcceptGated.id,
          prompt: "Tampered",
        })
        .pipe(Effect.flip);
      expect(planEditDenied.code).toBe("interaction_mode_escalation_denied");

      // Full-access caller can update and clear the gate via empty command or null.
      const updated = yield* mcp.updateScheduledTask(client, {
        scheduledTaskId: created.scheduledTaskId,
        gate: { command: "check-v2.sh", timeoutSeconds: 90 },
      });
      expect(updated.gate).toEqual({ command: "check-v2.sh", timeoutSeconds: 90 });

      const clearedByEmpty = yield* mcp.updateScheduledTask(client, {
        scheduledTaskId: created.scheduledTaskId,
        gate: { command: "" },
      });
      expect(clearedByEmpty.gate).toBeUndefined();

      const restored = yield* mcp.updateScheduledTask(client, {
        scheduledTaskId: created.scheduledTaskId,
        gate: { command: "check-v3.sh" },
      });
      expect(restored.gate).toEqual({ command: "check-v3.sh" });

      const clearedByNull = yield* mcp.updateScheduledTask(client, {
        scheduledTaskId: created.scheduledTaskId,
        gate: null,
      });
      expect(clearedByNull.gate).toBeUndefined();
    }).pipe(Effect.provide(Mcp.layer.pipe(Layer.provideMerge(layer)))),
);
