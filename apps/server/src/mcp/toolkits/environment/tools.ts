import {
  BackgroundActivityProfile,
  BackgroundActivityProfileSelection,
  ExecutionEnvironmentDescriptor,
  HostPressureLevel,
  McpServerName,
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
  ProjectId,
  ServerSettings,
  SecretRef,
  ServerSettingsPatch,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { ChildProcessSpawner } from "effect/process";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";
import * as DeviceService from "../../../device/DeviceService.ts";
import * as Keybindings from "../../../keybindings.ts";
import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as HostResources from "../../../resourceTelemetry/HostResources.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as Settings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const PreferenceFields = {
  defaultThreadEnvMode: ServerSettings.fields.defaultThreadEnvMode,
  newWorktreesStartFromOrigin: ServerSettings.fields.newWorktreesStartFromOrigin,
  enableProviderUpdateChecks: ServerSettings.fields.enableProviderUpdateChecks,
  backgroundActivity: Schema.Struct({ profile: BackgroundActivityProfileSelection }),
  sourceControlWritingStyle: Schema.Struct({
    mode: Schema.String,
    followChangeRequestTemplates: Schema.Boolean,
    customInstructions: Schema.String,
    truncated: Schema.Boolean,
  }),
};
const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ServerEnvironment.ServerEnvironment,
    Settings.ServerSettingsService,
    ThreadCommandExecutor.ThreadCommandExecutor,
    HostResources.HostResources,
  ],
};
const Machine = Schema.Struct({
  pressure: Schema.Struct({
    memory: HostPressureLevel,
    cpu: HostPressureLevel,
    io: HostPressureLevel,
    disk: HostPressureLevel,
  }).annotate({
    description:
      "Whether work here is stalling, by cause. `none` is fine even when busy; `elevated` slows agents; `severe` stalls or fails them.",
  }),
  cpuCount: Schema.Number,
  cpuUsedPercent: Schema.NullOr(Schema.Number),
  memoryAvailableGb: Schema.Number,
  memoryTotalGb: Schema.Number,
  diskFreeGb: Schema.NullOr(Schema.Number),
});
const EnvironmentReadTool = Tool.make("t3_environment_read", {
  ...shared,
  description:
    "Read identity, preferences and load. Compare `machine` across linked hosts. Models: orchestrator_capabilities.",
  parameters: Schema.Struct({ environmentId: OrchestratorMcpEnvironmentTarget }),
  success: Schema.Struct({
    environmentId: ExecutionEnvironmentDescriptor.fields.environmentId,
    label: Schema.String,
    serverVersion: Schema.String,
    platform: ExecutionEnvironmentDescriptor.fields.platform,
    preferences: Schema.Struct(PreferenceFields),
    /** Absent from older servers. */
    machine: Schema.optionalKey(Machine),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);
const EnvironmentPreferencesTool = Tool.make("t3_environment_preferences_update", {
  ...shared,
  description:
    "Patch server preferences. Full-access/default only. Clear customInstructions with ''.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    defaultThreadEnvMode: ServerSettingsPatch.fields.defaultThreadEnvMode,
    newWorktreesStartFromOrigin: ServerSettingsPatch.fields.newWorktreesStartFromOrigin,
    enableProviderUpdateChecks: ServerSettingsPatch.fields.enableProviderUpdateChecks,
    backgroundActivity: Schema.optionalKey(Schema.Struct({ profile: BackgroundActivityProfile })),
    sourceControlWritingStyle: ServerSettingsPatch.fields.sourceControlWritingStyle,
  }),
  success: Schema.Struct(PreferenceFields),
}).annotate(Tool.Destructive, true);
const SettingsTool = Tool.make("t3_settings", {
  ...shared,
  description:
    "Local full-access thread. Omit name to list preferences, providers and keybindings (shortcuts). Give name for value and schema, add value to save. Use devices = enableDeviceSupport (off clears enableAgentDeviceAccess). projectId for overrides, inherit:true resets. Use secret refs. Themes: t3_theme_set. MCP: t3_mcp_server_update.",
  parameters: Schema.Struct({
    name: Schema.optionalKey(TrimmedNonEmptyString),
    value: Schema.optionalKey(Schema.Json),
    projectId: Schema.optionalKey(ProjectId),
    inherit: Schema.optionalKey(Schema.Boolean),
  }).annotate({ parseOptions: { onExcessProperty: "error" } }),
  success: Schema.Struct({
    names: Schema.optionalKey(Schema.Array(Schema.String)),
    name: Schema.optionalKey(Schema.String),
    value: Schema.optionalKey(Schema.Unknown),
    inputSchema: Schema.optionalKey(Schema.Unknown),
    inherited: Schema.optionalKey(Schema.Boolean),
    unset: Schema.optionalKey(Schema.Boolean),
  }),
  dependencies: [
    ...shared.dependencies,
    Project.ProjectService,
    DeviceService.DeviceService,
    Keybindings.Keybindings,
    FileSystem.FileSystem,
    Path.Path,
    ChildProcessSpawner.ChildProcessSpawner,
  ],
})
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);
// A secret is never a plain value: settings.json holds plain values as written.
const McpValueRead = Schema.Union([Schema.String, Schema.Struct({ stored: Schema.Boolean })]);
const McpValueWrite = Schema.Union([
  Schema.String,
  Schema.Struct({ secretRef: SecretRef, prefix: Schema.optionalKey(Schema.String) }),
  Schema.Struct({ stored: Schema.Literal(true) }),
]);
const mcpServerFields = <Value extends Schema.Top>(value: Value) =>
  Schema.Struct({
    enabled: Schema.optionalKey(Schema.Boolean),
    command: Schema.optionalKey(TrimmedNonEmptyString),
    args: Schema.optionalKey(Schema.Array(Schema.String)),
    env: Schema.optionalKey(Schema.Record(TrimmedNonEmptyString, value)),
    url: Schema.optionalKey(TrimmedNonEmptyString),
    headers: Schema.optionalKey(Schema.Record(TrimmedNonEmptyString, value)),
    oauth: Schema.optionalKey(
      Schema.Struct({
        clientId: TrimmedNonEmptyString,
        clientSecret: Schema.optionalKey(value),
      }),
    ),
  });
const mcpShared = {
  ...shared,
  dependencies: [...shared.dependencies, SecretRequests.SecretRequests, Project.ProjectService],
};
const McpServersReadTool = Tool.make("t3_mcp_servers_read", {
  ...mcpShared,
  description: "List MCP servers or one project's overrides. Secrets show as {stored}.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId: Schema.optional(ProjectId),
  }),
  success: Schema.Struct({
    servers: Schema.Record(McpServerName, mcpServerFields(McpValueRead)),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);
const McpServerUpdateTool = Tool.make("t3_mcp_server_update", {
  ...mcpShared,
  description:
    "Set or remove (server:null) an MCP server. Full-access/default only. Use command/args/env or url/headers/oauth for a registered client. Secrets: `${ENV_VAR}`, {secretRef,prefix?} from request_secret or {stored:true} to keep. projectId scopes the change and allows {enabled} alone for inherited servers.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId: Schema.optional(ProjectId),
    name: McpServerName,
    server: Schema.NullOr(mcpServerFields(McpValueWrite)),
  }),
  success: Schema.Struct({
    servers: Schema.Record(McpServerName, mcpServerFields(McpValueRead)),
  }),
}).annotate(Tool.Destructive, true);
const NodeExecTool = Tool.make("t3_node_exec", {
  ...shared,
  dependencies: [...shared.dependencies, PeerForwarding.PeerForwarding],
  description:
    "Run on a T3 Link node by ID, environmentId or tag (tag:gpu). Needs full-access/default, T3CODE_CLUSTER_HUB_URL and target exec_enabled. A hub sleep refusal registers a wake notice. No automatic replay.",
  parameters: Schema.Struct({
    target: TrimmedNonEmptyString,
    command: Schema.NonEmptyArray(Schema.String),
    cwd: Schema.optional(TrimmedNonEmptyString),
    timeoutSecs: Schema.optional(Schema.Number),
  }),
  success: Schema.Struct({
    nodeId: Schema.String,
    exitCode: Schema.Number,
    timedOut: Schema.Boolean,
    stdout: Schema.String,
    stderr: Schema.String,
  }),
}).annotate(Tool.Destructive, true);
export const EnvironmentToolkit = Toolkit.make(
  EnvironmentReadTool,
  EnvironmentPreferencesTool,
  SettingsTool,
  McpServersReadTool,
  McpServerUpdateTool,
  NodeExecTool,
);
