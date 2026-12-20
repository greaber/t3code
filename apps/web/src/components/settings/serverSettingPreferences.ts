import { msg } from "gt-react";
import { m } from "~/i18n/messages";
import {
  type EnvironmentId,
  globalIdleCompaction,
  idleCompactionPatch,
  isManagedSettingPath,
  type ManagedPolicySummary,
  readsIdleCompactionModes,
  resolveProjectProviderInstanceEnabled,
  type ServerProvider,
  type ServerSettings,
  ServerSettingPreferences,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS, type ClientSettings } from "@t3tools/contracts/settings";
import { resolveModelPreferences } from "@t3tools/shared/serverSettings";
import * as Equal from "effect/Equal";

import { readInstanceCustomModels, readInstanceModelPreferences } from "../../modelSelection";
import {
  deriveProviderInstanceEntries,
  isProviderInstancePickerReady,
} from "../../providerInstances";
import type { ResolvedSettingsScope } from "./settingsScope";

export type ServerSettingPreferenceKey = keyof typeof ServerSettingPreferences.fields;

const PREFERENCE_KEYS = Object.keys(
  ServerSettingPreferences.fields,
) as ServerSettingPreferenceKey[];
const PREFERENCE_KEY_SET = new Set<string>(PREFERENCE_KEYS);

export function isServerSettingPreferenceKey(key: string): key is ServerSettingPreferenceKey {
  return PREFERENCE_KEY_SET.has(key);
}

/** The preference a server settings field belongs to; older servers keep idle compaction in `compactIdleThreads`. */
function preferenceKeyOf(field: string): ServerSettingPreferenceKey | null {
  if (field === "compactIdleThreads") return "idleCompaction";
  return isServerSettingPreferenceKey(field) ? field : null;
}

export function isCoveredSettingKey(field: string): boolean {
  return preferenceKeyOf(field) !== null;
}

/** The value a server uses, from whichever field its version stores it in. */
function serverValue(settings: ServerSettings, key: ServerSettingPreferenceKey): unknown {
  return key === "idleCompaction" ? globalIdleCompaction(settings) : settings[key];
}

function preferredValue(preferences: ServerSettingPreferences, key: ServerSettingPreferenceKey) {
  if (key !== "defaultModelSelection") return preferences[key];
  const model = preferences.defaultModelSelection;
  return model == null ? model : model.selection;
}

export function acceptsDefaultModel(
  preference: ServerSettingPreferences["defaultModelSelection"],
  settings: ServerSettings,
  providers: readonly ServerProvider[] | undefined,
  client: ClientSettings = DEFAULT_CLIENT_SETTINGS,
): boolean {
  if (preference === null) return true;
  if (preference === undefined) return false;
  const { driver, selection } = preference;
  const { instanceId, model, options } = selection;
  const provider = providers?.find(
    (item) => item.instanceId === instanceId && item.driver === driver,
  );
  const configured = settings.providerInstances[instanceId];
  if (
    !provider ||
    (configured !== undefined && configured.driver !== driver) ||
    !resolveProjectProviderInstanceEnabled(settings, null, instanceId) ||
    !isProviderInstancePickerReady(deriveProviderInstanceEntries([provider])[0]!)
  )
    return false;
  const advertised = provider.models.find((item) => item.slug === model);
  if (!advertised) return false;
  const visibility = readInstanceModelPreferences(
    { ...client, ...resolveModelPreferences(settings, client) },
    instanceId,
    driver,
  );
  if (!advertised.isCustom && visibility.hiddenModels.includes(model)) return false;
  // A provider snapshot can still list custom models removed from the current settings.
  if (
    advertised.isCustom &&
    !readInstanceCustomModels(settings, instanceId, driver).some((item) => item.slug === model)
  )
    return false;
  if (
    advertised.subProvider &&
    provider.subProviders?.some(
      (part) => part.name === advertised.subProvider && part.unavailableReason !== undefined,
    )
  )
    return false;
  return (options ?? []).every(({ id, value }) => {
    const descriptor = advertised.capabilities?.optionDescriptors?.find((item) => item.id === id);
    return descriptor?.type === "boolean"
      ? typeof value === "boolean"
      : descriptor?.options.some((option) => option.id === value) === true;
  });
}

function isPreferenceLocked(
  policy: ManagedPolicySummary | undefined,
  key: ServerSettingPreferenceKey,
): boolean {
  const paths = key === "idleCompaction" ? ["idleCompaction", "compactIdleThreads"] : [key];
  return paths.some((path) => isManagedSettingPath(policy, path));
}

/**
 * A change made for all environments becomes this client's preference for its keys. With
 * `onlyExisting`, as for Restore defaults, only preferences already set are updated.
 */
export function recordServerSettingPreferences(
  current: ServerSettingPreferences,
  scope: Pick<ResolvedSettingsScope, "kind">,
  patch: ServerSettingsPatch,
  options?: {
    readonly onlyExisting?: boolean;
    readonly sourceProviders?: readonly ServerProvider[] | undefined;
    readonly sourceSettings?: ServerSettings | undefined;
    readonly clientSettings?: ClientSettings;
  },
): ServerSettingPreferences | null {
  if (scope.kind !== "all") return null;
  const next: Record<string, unknown> = { ...current };
  let recorded = false;
  for (const key of PREFERENCE_KEYS) {
    if (patch[key] === undefined) continue;
    if (options?.onlyExisting && current[key] === undefined) continue;
    if (key === "defaultModelSelection" && patch[key] != null) {
      const selection = patch[key];
      const source = options?.sourceProviders?.find(
        (item) => item.instanceId === selection.instanceId,
      );
      if (!source || !options?.sourceSettings) continue;
      const preference = { driver: source.driver, selection };
      if (
        !acceptsDefaultModel(
          preference,
          options.sourceSettings,
          options.sourceProviders,
          options.clientSettings,
        )
      )
        continue;
      next[key] = preference;
    } else {
      next[key] = patch[key];
    }
    recorded = true;
  }
  return recorded ? (next as ServerSettingPreferences) : null;
}

export function forgetServerSettingPreferences(
  current: ServerSettingPreferences,
  keys: readonly ServerSettingPreferenceKey[],
): ServerSettingPreferences {
  const next: Record<string, unknown> = { ...current };
  for (const key of keys) delete next[key];
  return next as ServerSettingPreferences;
}

/** Drops fields whose preference is set, which one environment must not change on its own. */
export function withoutPreferredFields<P extends object>(
  patch: P,
  preferences: ServerSettingPreferences,
): P {
  return Object.fromEntries(
    Object.entries(patch).filter(([field]) => {
      const key = preferenceKeyOf(field);
      return key === null || preferences[key] === undefined;
    }),
  ) as P;
}

/**
 * Under All environments, a covered setting is still saved where it can be: fields an
 * environment's policy locks are dropped, and an environment this connection cannot change
 * settings on is skipped when the write holds only covered fields.
 */
export function skipBlockedPreferenceWrites<
  W extends { readonly environmentId: EnvironmentId; readonly patch: ServerSettingsPatch },
>(
  writes: readonly W[],
  environment: {
    readonly acceptsModel?: (environmentId: EnvironmentId) => boolean;
    readonly policyOf: (environmentId: EnvironmentId) => ManagedPolicySummary | undefined;
    readonly canWrite: (environmentId: EnvironmentId, patch: ServerSettingsPatch) => boolean;
  },
): W[] {
  return writes.flatMap((write) => {
    const policy = environment.policyOf(write.environmentId);
    const fields = Object.keys(write.patch);
    const kept = fields.filter((field) => {
      const key = preferenceKeyOf(field);
      if (
        key === "defaultModelSelection" &&
        write.patch.defaultModelSelection !== null &&
        !environment.acceptsModel?.(write.environmentId)
      )
        return false;
      return key === null || !isPreferenceLocked(policy, key);
    });
    if (kept.length === 0) return [];
    const patch = Object.fromEntries(
      kept.map((field) => [field, write.patch[field as keyof ServerSettingsPatch]]),
    ) as ServerSettingsPatch;
    if (kept.every(isCoveredSettingKey) && !environment.canWrite(write.environmentId, patch)) {
      return [];
    }
    return [kept.length === fields.length ? write : { ...write, patch }];
  });
}

/**
 * The patch that brings one server in line with the preferences, in the form its version
 * reads. Keys its administrator locks are left alone.
 */
export function planServerSettingPreferencesPatch(
  preferences: ServerSettingPreferences,
  settings: ServerSettings,
  policy: ManagedPolicySummary | undefined,
  providers?: readonly ServerProvider[],
  client?: ClientSettings,
): ServerSettingsPatch {
  const patch: ServerSettingsPatch = {};
  for (const key of PREFERENCE_KEYS) {
    const value = preferredValue(preferences, key);
    if (value === undefined || isPreferenceLocked(policy, key)) continue;
    if (Equal.equals(serverValue(settings, key), value)) continue;
    if (
      key === "defaultModelSelection" &&
      !acceptsDefaultModel(preferences.defaultModelSelection, settings, providers, client)
    )
      continue;
    const write: ServerSettingsPatch =
      key === "idleCompaction"
        ? idleCompactionPatch(settings, preferences.idleCompaction!)
        : { [key]: value };
    // A server from before idle compaction modes stores "Never" as the switch it already has off.
    const unchanged = Object.entries(write).every(([field, next]) =>
      Equal.equals(settings[field as keyof ServerSettings], next),
    );
    if (!unchanged) Object.assign(patch, write);
  }
  return patch;
}

export interface PreferenceSyncTarget {
  readonly environmentId: EnvironmentId;
  readonly generation: number;
  readonly settings: ServerSettings;
  readonly providers?: readonly ServerProvider[] | undefined;
  readonly managedPolicy: ManagedPolicySummary | undefined;
  /** False until the auth session has loaded; a failed load also waits for a retry. */
  readonly sessionReady: boolean;
}

/** Patches already sent to each connected environment during its current connection. */
export type PreferenceSyncAttempts = Map<
  EnvironmentId,
  { readonly generation: number; readonly patches: Set<string> }
>;

/**
 * The writes to send now: each distinct patch at most once per connection, so failed writes
 * aren't repeated and two clients can't fight. A value changed elsewhere is set back now if
 * this connection hasn't sent that patch yet, otherwise on the next connection.
 * `connected` lists every environment connected right now; the rest are forgotten.
 */
export function nextPreferenceWrites(
  attempts: PreferenceSyncAttempts,
  connected: readonly PreferenceSyncTarget[],
  preferences: ServerSettingPreferences,
  canWrite: (environmentId: EnvironmentId, patch: ServerSettingsPatch) => boolean,
  client?: ClientSettings,
) {
  const connectedIds = new Set(connected.map((target) => target.environmentId));
  for (const environmentId of attempts.keys()) {
    if (!connectedIds.has(environmentId)) attempts.delete(environmentId);
  }
  return connected.flatMap((target) => {
    if (!target.sessionReady) return [];
    const patch = planServerSettingPreferencesPatch(
      preferences,
      target.settings,
      target.managedPolicy,
      target.providers,
      client,
    );
    if (Object.keys(patch).length === 0 || !canWrite(target.environmentId, patch)) return [];
    const key = JSON.stringify(patch);
    let entry = attempts.get(target.environmentId);
    if (entry?.generation !== target.generation) {
      entry = { generation: target.generation, patches: new Set() };
      attempts.set(target.environmentId, entry);
    }
    if (entry.patches.has(key)) return [];
    entry.patches.add(key);
    return [{ environmentId: target.environmentId, patch, patchKey: key }];
  });
}

export interface ServerSettingPreferenceTarget {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly settings: ServerSettings;
  readonly providers?: readonly ServerProvider[] | undefined;
  readonly managedPolicy: ManagedPolicySummary | undefined;
  readonly canWrite: boolean;
  /** Why this app's last write of the preferences failed there, if it did. */
  readonly failure: string | undefined;
}

/** Why an environment's value differs from the preference. */
function differenceReason(
  target: ServerSettingPreferenceTarget,
  preferences: ServerSettingPreferences,
  differing: readonly ServerSettingPreferenceKey[],
  modelUnavailable: boolean,
): string {
  if (differing.some((key) => isPreferenceLocked(target.managedPolicy, key))) {
    return m(msg("managed there"));
  }
  if (!target.canWrite) return m(msg("no permission to change settings"));
  if (
    differing.includes("idleCompaction") &&
    preferences.idleCompaction === "off" &&
    !readsIdleCompactionModes(target.settings)
  ) {
    return m(msg("can't store Never, update T3 Code there"));
  }
  if (modelUnavailable) return m(msg("model or options unavailable"));
  return target.failure === undefined
    ? m(msg("not applied yet"))
    : m(msg("not saved: {reason}", { reason: target.failure }));
}

/** Connected environments whose value for any of `keys` differs from the preference, and why. */
export function serverSettingPreferenceDifferences(
  preferences: ServerSettingPreferences,
  keys: readonly string[],
  targets: readonly ServerSettingPreferenceTarget[],
  client?: ClientSettings,
) {
  const followed = keys.filter(isServerSettingPreferenceKey);
  return targets.flatMap((target) => {
    const modelUnavailable =
      followed.includes("defaultModelSelection") &&
      preferences.defaultModelSelection != null &&
      !acceptsDefaultModel(
        preferences.defaultModelSelection,
        target.settings,
        target.providers,
        client,
      );
    const differing = followed.filter(
      (key) =>
        preferences[key] !== undefined &&
        ((key === "defaultModelSelection" && modelUnavailable) ||
          !Equal.equals(serverValue(target.settings, key), preferredValue(preferences, key))),
    );
    return differing.length === 0
      ? []
      : [
          {
            environmentId: target.environmentId,
            label: target.label,
            reason: differenceReason(target, preferences, differing, modelUnavailable),
          },
        ];
  });
}
