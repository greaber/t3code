import {
  ClientServerSettingsPatch,
  type DeviceConfigureInput,
  DisabledSkillsProjectOverride,
  TrimmedNonEmptyString,
  WorktreeSubmodules,
  SshDeviceHostConfigs,
  OrchestratorMcpFailure,
  ProjectSettingsOverrides,
  ProviderInstanceMutation,
  ServerRemoveKeybindingInput,
  ServerSettings,
  ServerSettingsError,
  ServerUpsertKeybindingInput,
} from "@t3tools/contracts";
import { compileResolvedKeybindingRule } from "@t3tools/shared/keybindings";
import { resolveWorktreeCleanup } from "@t3tools/shared/projectSettings";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import * as DeviceService from "../../../device/DeviceService.ts";
import { remoteSshDeviceHosts } from "../../../device/localSshDeviceHost.ts";
import * as Keybindings from "../../../keybindings.ts";
import * as Settings from "../../../serverSettings.ts";
import { unavailable } from "../../threadAccess.ts";
import type { EnvironmentToolkit } from "./tools.ts";

type Input = typeof EnvironmentToolkit.tools.t3_settings.parametersSchema.Type;

// Use the client patch codecs, but address a single project, provider or MCP server
// through its own operation so a stale read cannot overwrite its siblings.
const Preferences = Schema.Struct({
  ...Struct.omit(ClientServerSettingsPatch.fields, [
    "projectSettingsOverrides",
    "projectScriptOverrides",
    "projectAutoPullOverrides",
    "projectAgentBrowserAccessOverrides",
    "mcpServers",
    "providerInstances",
    "migrateModelPreferences",
    "setModelFavorites",
    "setModelsHidden",
    "setProviderModelOrder",
  ]),
  disabledSkills: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
});
const Overrides = Schema.Struct({
  ...Struct.omit(ProjectSettingsOverrides.fields, ["mcpServers"]),
  disabledSkills: Schema.optionalKey(DisabledSkillsProjectOverride),
  worktreeSubmodules: Schema.optionalKey(WorktreeSubmodules),
  sourceControlWritingStyle: Preferences.fields.sourceControlWritingStyle,
  worktreeCleanup: Preferences.fields.worktreeCleanup,
});
const Binding = Schema.Union([
  Schema.Struct({ upsert: ServerUpsertKeybindingInput }),
  Schema.Struct({ remove: ServerRemoveKeybindingInput }),
]);
const environmentFields = {
  ...Preferences.fields,
  providerInstances: ProviderInstanceMutation,
  keybindings: Binding,
};

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });
const badValue = () => invalid("Invalid setting value. Omit value to inspect the input schema.");
function jsonDecoder<S extends Schema.Top & { readonly DecodingServices: never }>(schema: S) {
  const codec = Schema.toCodecJson(schema);
  const parse = Schema.decodeUnknownEffect(codec, { onExcessProperty: "error" });
  return (raw: unknown) => parse(raw).pipe(Effect.mapError(badValue));
}
const decodeHosts = jsonDecoder(SshDeviceHostConfigs);
const decodeOverride = jsonDecoder(Overrides);
const decodePreference = jsonDecoder(Preferences);
const decodeBinding = jsonDecoder(Binding);
const decodeProvider = jsonDecoder(ProviderInstanceMutation);
const encodeSettings = Schema.encodeSync(ServerSettings);
const encodeBindings = Schema.encodeEffect(
  Schema.toCodecJson(Schema.Array(Keybindings.ResolvedKeybindingFromConfig)),
);

// Tolerant storage codecs can leave nested undefined fields. Omit those as the settings file does.
function asValue(value: unknown) {
  return value === undefined
    ? { unset: true }
    : { value: JSON.parse(JSON.stringify(value)) as unknown };
}
function hasKey<T extends object>(fields: T, key: string): key is keyof T & string {
  return Object.hasOwn(fields, key);
}

function describe(name: string, schema: Schema.Top) {
  const { schema: input, definitions } = Schema.toJsonSchemaDocument(schema, {
    onExcessProperty: "error",
  });
  return {
    name,
    inputSchema: Object.keys(definitions).length ? { ...input, $defs: definitions } : input,
  };
}

function forAgent(settings: ServerSettings) {
  return encodeSettings(
    Settings.redactServerSettingsForClient(
      {
        ...settings,
        storageCleanup: { ...settings.storageCleanup, ...resolveWorktreeCleanup(settings, null) },
      },
      {
        secretReferences: true,
        httpUsageLimitSources: true,
      },
    ),
  );
}

const isServerSettingsError = Schema.is(ServerSettingsError);

const settingsError = (error: ServerSettingsError) => {
  switch (error.operation) {
    case "write-managed-setting":
    case "use-disallowed-provider":
      return new OrchestratorMcpFailure({ code: "capability_denied", message: error.message });
    case "create-provider-instance":
      return invalid("That provider instance already exists.");
    case "write-secret-provider":
      return invalid("Invalid secret provider configuration.");
    default:
      return unavailable();
  }
};

type Guard<R> = <A, E, R2>(
  operation: Effect.Effect<A, E, R2>,
) => Effect.Effect<A, E | OrchestratorMcpFailure, R | R2>;

const deviceFields = {
  enableDeviceSupport: (enabled: boolean) =>
    enabled ? { enabled, onboardingCompleted: true } : { enabled, agentAccessEnabled: false },
  enableAgentDeviceAccess: (agentAccessEnabled: boolean) => ({ agentAccessEnabled }),
  deviceOnboardingCompleted: (onboardingCompleted: boolean) => ({ onboardingCompleted }),
} satisfies Record<string, (value: boolean) => DeviceConfigureInput>;

export const manageSetting = Effect.fn("EnvironmentToolkit.manageSetting")(function* <R>(
  input: Input,
  guard: Guard<R>,
) {
  const { name, value } = input;
  if (
    name !== undefined &&
    value !== undefined &&
    input.projectId === undefined &&
    !input.inherit
  ) {
    if (name === "deviceHosts") {
      // SSH config and DNS resolution can take seconds. Recheck the caller after resolution.
      const hosts = yield* decodeHosts(value);
      const deviceHosts = yield* remoteSshDeviceHosts(hosts);
      return yield* guard(managePreference(input, deviceHosts));
    }
    if (hasKey(deviceFields, name)) {
      if (typeof value !== "boolean") return yield* badValue();
      const devices = yield* DeviceService.DeviceService;
      const settings = yield* Settings.ServerSettingsService;
      const configured = yield* devices
        .configure(deviceFields[name](value), guard)
        .pipe(Effect.result);
      if (configured._tag === "Failure") {
        const error = configured.failure;
        if (error._tag === "OrchestratorMcpFailure") return yield* error;
        if (
          error._tag === "DeviceOperationError" &&
          error.reason === "settings_failed" &&
          isServerSettingsError(error.cause) &&
          error.cause.operation === "write-managed-setting"
        )
          return yield* settingsError(error.cause);
      }
      if (
        configured._tag === "Failure" ||
        (value &&
          name !== "deviceOnboardingCompleted" &&
          configured.success.hostStatus === "failed")
      ) {
        const saved = yield* guard(settings.getSettings.pipe(Effect.mapError(settingsError)));
        const reason =
          configured._tag === "Failure"
            ? "Device configuration failed."
            : "The local device hub failed to start or discover devices.";
        return yield* new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: `${reason} The saved setting ${name} is ${saved[name]}.`,
        });
      }
      const state = configured.success;
      const flags = {
        enableDeviceSupport: state.hostStatus !== "disabled",
        enableAgentDeviceAccess: state.agentAccessEnabled,
        deviceOnboardingCompleted: state.onboardingCompleted,
      };
      return { ...describe(name, environmentFields[name]), value: flags[name] };
    }
  }
  return yield* guard(managePreference(input));
});

const managePreference = Effect.fn("EnvironmentToolkit.managePreference")(function* (
  { name, value, projectId, inherit }: Input,
  deviceHosts?: typeof SshDeviceHostConfigs.Type,
) {
  const settings = yield* Settings.ServerSettingsService;
  if (inherit && (projectId === undefined || value !== undefined)) {
    return yield* invalid("Use inherit with a projectId and no value.");
  }
  if (name === undefined) {
    if (value !== undefined || inherit) return yield* invalid("Give a setting name.");
    return {
      names: Object.keys(projectId === undefined ? environmentFields : Overrides.fields).sort(),
    };
  }
  if (name === "mcpServers")
    return yield* invalid("Use t3_mcp_servers_read and t3_mcp_server_update.");
  if (name === "defaultTheme" || name === "defaultAppearance")
    return yield* invalid("Use t3_theme_read and t3_theme_set.");
  if (projectId !== undefined) {
    if (!hasKey(Overrides.fields, name))
      return yield* invalid("Unknown project setting. Omit name to list settings.");
    const change = value === undefined ? {} : yield* decodeOverride({ [name]: value });
    if (value !== undefined && change[name] === undefined) return yield* badValue();
    const saved = yield* (
      value === undefined && !inherit
        ? settings.getSettings
        : settings.updateProjectOverrides(
            projectId,
            change.worktreeCleanup === null ? {} : change,
            (entry, current) => {
              const { [name]: _old, ...others } = entry;
              const { sourceControlWritingStyle, worktreeCleanup, ...rest } = change;
              if (sourceControlWritingStyle) {
                const base = entry.sourceControlWritingStyle ?? current.sourceControlWritingStyle;
                return {
                  ...others,
                  sourceControlWritingStyle: { ...base, ...sourceControlWritingStyle },
                };
              }
              if (worktreeCleanup?.mode === "custom") {
                const rules = {
                  ...resolveWorktreeCleanup(current, projectId),
                  ...worktreeCleanup.rules,
                };
                return { ...others, worktreeCleanup: { mode: "custom", rules } };
              }
              if (worktreeCleanup) return { ...others, worktreeCleanup };
              return { ...others, ...rest };
            },
          )
    ).pipe(Effect.mapError(settingsError));
    const override = forAgent(saved).projectSettingsOverrides?.[projectId]?.[name];
    return {
      ...describe(name, Overrides.fields[name]),
      ...(override === undefined
        ? { inherited: true }
        : { inherited: false, ...asValue(override) }),
    };
  }
  if (!hasKey(environmentFields, name))
    return yield* invalid("Unknown server setting. Omit name to list settings.");
  const field = describe(name, environmentFields[name]);
  if (name === "keybindings") {
    const keys = yield* Keybindings.Keybindings;
    const change = value === undefined ? undefined : yield* decodeBinding(value);
    if (change) {
      const rule = "upsert" in change ? change.upsert : change.remove;
      const target = "upsert" in change ? change.upsert.replace : undefined;
      if (
        !compileResolvedKeybindingRule(rule) ||
        (target && !compileResolvedKeybindingRule(target))
      )
        return yield* invalid("Invalid shortcut or when condition.");
    }
    const saved = yield* (
      change === undefined
        ? keys.getSnapshot
        : "upsert" in change
          ? keys.upsertKeybindingRule(change.upsert)
          : keys.removeKeybindingRule(change.remove)
    ).pipe(Effect.mapError(unavailable));
    const bindings = yield* encodeBindings(saved.keybindings).pipe(Effect.mapError(unavailable));
    return { ...field, value: bindings };
  }
  if (value === undefined) {
    const current = yield* settings.getSettings.pipe(Effect.mapError(settingsError));
    return { ...field, ...asValue(forAgent(current)[name]) };
  }
  if (name === "providerInstances") {
    const mutation = yield* decodeProvider(value);
    const saved = yield* settings
      .updateProviderInstance(mutation)
      .pipe(Effect.mapError(settingsError));
    return { ...field, ...asValue(forAgent(saved)[name]) };
  }
  const patch = deviceHosts ? { deviceHosts } : yield* decodePreference({ [name]: value });
  if (patch[name] === undefined) return yield* badValue();
  const saved = yield* (
    patch.storageCleanup || patch.worktreeCleanup?.mode === "custom"
      ? settings.updateStorageCleanup(patch)
      : settings.updateSettings(patch)
  ).pipe(Effect.mapError(settingsError));
  return { ...field, ...asValue(forAgent(saved)[name]) };
});
