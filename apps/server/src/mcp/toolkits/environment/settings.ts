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
  ServerUpsertKeybindingInput,
} from "@t3tools/contracts";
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

function isDeviceSetting(name: string) {
  return (
    name === "enableDeviceSupport" ||
    name === "enableAgentDeviceAccess" ||
    name === "deviceOnboardingCompleted"
  );
}

function deviceConfiguration(patch: typeof Preferences.Type): DeviceConfigureInput | undefined {
  if (patch.enableDeviceSupport === true) return { enabled: true, onboardingCompleted: true };
  if (patch.enableDeviceSupport === false) return { enabled: false, agentAccessEnabled: false };
  if (patch.enableAgentDeviceAccess !== undefined)
    return { agentAccessEnabled: patch.enableAgentDeviceAccess };
  if (patch.deviceOnboardingCompleted !== undefined)
    return { onboardingCompleted: patch.deviceOnboardingCompleted };
  return undefined;
}

// SSH config and DNS resolution can take seconds. Do them before locking and rechecking the caller.
export const prepareSetting = Effect.fn("EnvironmentToolkit.prepareSetting")(function* (
  input: Input,
) {
  if (
    input.name === "deviceHosts" &&
    input.value !== undefined &&
    input.projectId === undefined &&
    !input.inherit
  ) {
    const hosts = yield* decodeHosts(input.value);
    const deviceHosts = yield* remoteSshDeviceHosts(hosts);
    return manageSetting(input, deviceHosts);
  }
  return manageSetting(input);
});

const manageSetting = Effect.fn("EnvironmentToolkit.manageSetting")(function* (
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
        : settings.updateProjectOverrides(projectId, (entry, current) => {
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
            if (worktreeCleanup !== undefined) return { ...others, worktreeCleanup };
            return { ...others, ...rest };
          })
    ).pipe(Effect.mapError(unavailable));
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
    const current = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
    return { ...field, ...asValue(forAgent(current)[name]) };
  }
  if (name === "providerInstances") {
    const mutation = yield* decodeProvider(value);
    const saved = yield* settings
      .updateProviderInstance(mutation)
      .pipe(Effect.mapError(unavailable));
    return { ...field, ...asValue(forAgent(saved)[name]) };
  }
  const patch = deviceHosts ? { deviceHosts } : yield* decodePreference({ [name]: value });
  if (patch[name] === undefined) return yield* badValue();
  if (isDeviceSetting(name)) {
    const configuration = deviceConfiguration(patch);
    if (!configuration) return yield* badValue();
    const devices = yield* DeviceService.DeviceService;
    const state = yield* devices.configure(configuration).pipe(
      Effect.catch(() =>
        Effect.gen(function* () {
          const saved = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
          return yield* new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: `Device configuration failed. The saved setting ${name} is ${saved[name]}.`,
          });
        }),
      ),
    );
    const flags = {
      enableDeviceSupport: state.hostStatus !== "disabled",
      enableAgentDeviceAccess: state.agentAccessEnabled,
      deviceOnboardingCompleted: state.onboardingCompleted,
    };
    return { ...field, value: flags[name] };
  }
  const saved = yield* (
    patch.storageCleanup
      ? settings.updateStorageCleanup(patch.storageCleanup)
      : settings.updateSettings(patch)
  ).pipe(Effect.mapError(unavailable));
  return { ...field, ...asValue(forAgent(saved)[name]) };
});
