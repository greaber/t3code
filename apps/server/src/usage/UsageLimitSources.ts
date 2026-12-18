import {
  DEFAULT_PROVIDER_HEALTH_REFRESH_INTERVAL,
  HttpQuotaResponse,
  UsageLimitSourceError,
  type UsageLimitSourceConsumeResetCreditInput,
  type ProviderConsumeResetCreditResult,
  type ProviderDriverKind,
  type ServerSettings,
  UsageLimitSourceConfig,
  settingsSecretLiteral,
  type UsageLimitSourceId,
  type UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
import { resolveServerBackgroundActivitySettings } from "@t3tools/shared/backgroundActivitySettings";
import { hubRoutes } from "@t3tools/shared/usageLimits";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as HttpClientError from "effect/http/HttpClientError";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as SecretResolverLayer from "../secrets/SecretResolver.ts";
import { resolveSettingsSecrets } from "../secrets/settingsSecretValue.ts";
import * as Settings from "../serverSettings.ts";
import { windowLimitsModel } from "../provider/claudeUsageLimits.ts";
import { makeCliproxyApi } from "./cliproxyApi.ts";

const decodeHttpQuotaJson = Schema.decodeUnknownEffect(Schema.fromJsonString(HttpQuotaResponse));
const decodeHttpQuotaResponse = Effect.fn("UsageLimitSources.decodeHttpQuotaResponse")(function* (
  response: HttpClientResponse.HttpClientResponse,
) {
  let bytes = 0;
  const text = yield* response.stream.pipe(
    Stream.mapEffect((chunk) => {
      bytes += chunk.byteLength;
      return bytes > 1024 * 1024
        ? Effect.fail(
            new HttpClientError.DecodeError({
              request: response.request,
              response,
              description: "HTTP quota response exceeds 1 MiB.",
            }),
          )
        : Effect.succeed(chunk);
    }),
    Stream.decodeText(),
    Stream.runFold(
      () => "",
      (text, chunk) => text + chunk,
    ),
  );
  return yield* decodeHttpQuotaJson(text);
});

export class UsageLimitSources extends Context.Service<
  UsageLimitSources,
  {
    readonly current: Effect.Effect<ReadonlyArray<UsageLimitSourceSnapshot>>;
    readonly streamChanges: Stream.Stream<ReadonlyArray<UsageLimitSourceSnapshot>>;
    readonly refresh: Effect.Effect<void>;
    /** Re-reads only the Codex accounts on CLIProxyAPI hubs, keeping the others' last readings. */
    readonly refreshCodexHubs: Effect.Effect<void>;
    /** Without `guard`, never `undefined`. */
    readonly consumeResetCredit: (
      input: UsageLimitSourceConsumeResetCreditInput,
      guard?: HubRedemptionGuard,
    ) => Effect.Effect<ProviderConsumeResetCreditResult | undefined, UsageLimitSourceError>;
    /** A run stopped at a usage limit: with auto-use armed, re-read Codex hub accounts now. */
    readonly limitReached: Effect.Effect<void>;
    readonly setAutoResetNotices: (notices: AutoResetNotices) => Effect.Effect<void>;
  }
>()("t3/usage/UsageLimitSources") {}

/** Auto-use's hold on a hub redemption; both run inside the lock every hub read and redemption take. */
export interface HubRedemptionGuard {
  /** Asked after the account lookup, right before the hub spends the credit. */
  readonly stillWanted: Effect.Effect<boolean>;
  /** Told the hub's answer once the account has been read again. */
  readonly settled: (result: ProviderConsumeResetCreditResult) => Effect.Effect<void>;
}

/** The latest automatic reset per hub account, or that auto-use is paused on every Codex account. */
export interface AutoResetNotices {
  readonly resets: ReadonlyArray<{
    readonly sourceId: UsageLimitSourceId;
    readonly accountId: string;
    readonly workspaceId?: string | undefined;
    readonly at: string;
    readonly warning?: string | undefined;
  }>;
  readonly paused?: { readonly at: string; readonly warning: string } | undefined;
}

type ReadScope = "all" | "hubs" | "codex";
const widerRead = (left: ReadScope, right: ReadScope): ReadScope =>
  left === "all" || right === "all"
    ? "all"
    : left === "hubs" || right === "hubs"
      ? "hubs"
      : "codex";
const ARMED_POLL_FLOOR_MS = 5 * 60 * 1000;

function sourceLabel(id: string, config: UsageLimitSourceConfig): string {
  if (config.label) return config.label;
  const fallback = id.trim() || "Usage limit source";
  try {
    return new URL(config.url).host || fallback;
  } catch {
    return fallback;
  }
}

/**
 * A refused read of one account keeps its last good reading, as provider probes keep their bars
 * (see ServerProviderUsageLimits); a reading with none to keep stays listed as unreadable.
 */
function keepLastGoodReadings(
  previous: ReadonlyArray<UsageLimitSourceSnapshot>,
  next: ReadonlyArray<UsageLimitSourceSnapshot>,
): ReadonlyArray<UsageLimitSourceSnapshot> {
  return next.map((source) => {
    // Auth file names can be reused, so only the same hub and login may lend a reading.
    const before = previous.find(
      (candidate) => candidate.id === source.id && candidate.endpoint === source.endpoint,
    );
    if (!before) return source;
    return {
      ...source,
      accounts: source.accounts.map((account) => {
        if (account.usageLimits.unavailable?.reason !== "probeFailed") return account;
        // Without a listed login, a reused auth file name cannot be told apart from the old one.
        if (account.email === undefined && account.workspaceId === undefined) return account;
        const last = before.accounts.find(
          (candidate) =>
            candidate.id === account.id &&
            candidate.driver === account.driver &&
            // Fingerprinted Antigravity readings omit the listed identity, so they are never lent.
            candidate.usageLimits.credentialFingerprint === undefined &&
            candidate.email === account.email &&
            candidate.workspaceId === account.workspaceId,
        );
        if (!last || last.usageLimits.unavailable) return account;
        // Only the reading is lent; an unread model list stays unknown.
        return { ...last, models: account.models };
      }),
    };
  });
}

function missingManagementKey(config: UsageLimitSourceConfig): string {
  return typeof config.managementKey === "string"
    ? "No management key configured."
    : "Could not read the management key from its secret provider.";
}

/** @public */
export const make = Effect.gen(function* () {
  const api = yield* makeCliproxyApi;
  const http = yield* HttpClient.HttpClient;
  const settingsService = yield* Settings.ServerSettingsService;
  const secrets = yield* SecretResolver.SecretResolver;
  const backgroundPolicy = yield* BackgroundPolicy.BackgroundPolicy;
  const readManagementKey = Effect.fn("UsageLimitSources.readManagementKey")(function* (
    config: UsageLimitSourceConfig,
  ) {
    const resolved = yield* resolveSettingsSecrets(secrets, UsageLimitSourceConfig, config);
    return settingsSecretLiteral(resolved.managementKey);
  });
  const stateRef = yield* Ref.make<ReadonlyArray<UsageLimitSourceSnapshot>>([]);
  const changes = yield* Effect.acquireRelease(
    PubSub.unbounded<ReadonlyArray<UsageLimitSourceSnapshot>>(),
    PubSub.shutdown,
  );

  const readSource = Effect.fn("UsageLimitSources.readSource")(function* (
    id: UsageLimitSourceId,
    config: UsageLimitSourceConfig,
    codexOnly = false,
  ) {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    const url = URL.parse(config.url);
    const base = {
      id,
      kind: config.kind,
      label: sourceLabel(id, config),
      ...(config.kind === "cliproxy" && url && /^https?:$/.test(url.protocol)
        ? {
            origin: url.origin,
            endpoint: `${url.origin}${url.pathname.replace(/(\/management\.html)?\/*$/i, "")}`,
          }
        : {}),
      checkedAt,
    } as const;
    const managementKey = yield* readManagementKey(config);
    if (config.kind === "http") {
      if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password) {
        return { ...base, accounts: [], error: "Invalid HTTP quota source URL." };
      }
      if (typeof config.managementKey !== "string" && !managementKey) {
        return { ...base, accounts: [], error: "Could not resolve the quota source token." };
      }
      const request = HttpClientRequest.get(url).pipe(
        HttpClientRequest.setHeader("Accept", "application/json"),
      );
      const result = yield* http
        .execute(
          managementKey
            ? request.pipe(HttpClientRequest.setHeader("Authorization", `Bearer ${managementKey}`))
            : request,
        )
        .pipe(
          Effect.flatMap(HttpClientResponse.filterStatusOk),
          Effect.flatMap(decodeHttpQuotaResponse),
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
          Effect.timeout("10 seconds"),
          Effect.result,
        );
      return result._tag === "Success"
        ? { ...base, accounts: [], quotaAccounts: result.success.accounts }
        : { ...base, accounts: [], error: "Could not read the HTTP quota source." };
    }
    if (managementKey.length === 0) {
      return { ...base, accounts: [], error: missingManagementKey(config) };
    }
    const accounts = yield* api
      .readAccounts({ url: config.url, managementKey }, { codexOnly })
      .pipe(Effect.result);
    if (accounts._tag === "Failure") {
      yield* Effect.logDebug("usage limit source read failed", { id, cause: accounts.failure });
      return { ...base, accounts: [], error: accounts.failure.detail };
    }
    const { unreadProviders } = accounts.success;
    return {
      ...base,
      accounts: accounts.success.accounts,
      ...(unreadProviders.length > 0 ? { unreadProviders } : {}),
    };
  });

  // Read inside each state update, so a notice and the reading it decorates change together.
  let autoResets: AutoResetNotices = { resets: [] };
  const withAutoResets = (
    snapshots: ReadonlyArray<UsageLimitSourceSnapshot>,
  ): ReadonlyArray<UsageLimitSourceSnapshot> =>
    snapshots.map((source) => ({
      ...source,
      accounts: source.accounts.map((account) => {
        const { autoResetCredit: _shown, ...usageLimits } = account.usageLimits;
        // An auth file can be reused for another login, so a known workspace must match too.
        const reset = autoResets.resets.find(
          (notice) =>
            notice.sourceId === source.id &&
            notice.accountId === account.id &&
            (notice.workspaceId === undefined ||
              account.workspaceId === undefined ||
              notice.workspaceId === account.workspaceId),
        );
        const notice =
          autoResets.paused && account.driver === "codex"
            ? { ...autoResets.paused, paused: true as const }
            : reset && { at: reset.at, ...(reset.warning ? { warning: reset.warning } : {}) };
        return {
          ...account,
          usageLimits: notice ? { ...usageLimits, autoResetCredit: notice } : usageLimits,
        };
      }),
    }));
  const publishWith = Effect.fn("UsageLimitSources.publish")(function* (
    update: (
      previous: ReadonlyArray<UsageLimitSourceSnapshot>,
    ) => ReadonlyArray<UsageLimitSourceSnapshot>,
  ) {
    const published = yield* Ref.modify(stateRef, (previous) => {
      const next = withAutoResets(update(previous));
      return Equal.equals(previous, next) ? ([null, previous] as const) : ([next, next] as const);
    });
    if (published) yield* PubSub.publish(changes, published);
  });
  const publish = (next: ReadonlyArray<UsageLimitSourceSnapshot>) => publishWith(() => next);
  const setAutoResetNotices = (notices: AutoResetNotices) =>
    Effect.suspend(() => {
      autoResets = notices;
      return publishWith((previous) => previous);
    });

  // Serialize refreshes so slow old-settings reads cannot resurrect removed sources after newer refreshes.
  const refreshLock = yield* Semaphore.make(1);
  const lastReadAtRef = yield* Ref.make(Number.NEGATIVE_INFINITY);
  const readSources = Effect.fn("UsageLimitSources.readSources")(
    function* (scope: ReadScope) {
      yield* Ref.set(lastReadAtRef, DateTime.toEpochMillis(yield* DateTime.now));
      const settings = yield* settingsService.getSettings.pipe(
        Effect.orElseSucceed((): ServerSettings | null => null),
      );
      const previous = yield* Ref.get(stateRef);
      const entries = Object.entries(settings?.usageLimitSources ?? {}).filter(
        ([, config]) => config.enabled,
      );
      const snapshots = yield* Effect.forEach(
        entries,
        ([id, config]) => {
          const before = previous.find((source) => source.id === id);
          if (scope !== "all" && config.kind !== "cliproxy") return Effect.succeed(before);
          if (scope !== "codex") return readSource(id as UsageLimitSourceId, config);
          // An unattended read leaves every other account at its last reading.
          return Effect.map(readSource(id as UsageLimitSourceId, config, true), (next) =>
            before && !("error" in next && next.error)
              ? {
                  ...next,
                  accounts: [
                    ...next.accounts,
                    ...before.accounts.filter((account) => account.driver !== "codex"),
                  ],
                }
              : next,
          );
        },
        { concurrency: "unbounded" },
      );
      yield* publish(
        keepLastGoodReadings(
          previous,
          snapshots.filter((source) => source !== undefined),
        ),
      );
    },
    refreshLock.withPermits(1),
    Effect.ignoreCause({ log: true }),
  );

  // Reads run one at a time in this service's scope, so a caller that stops waiting never cuts
  // one short; requests made while one runs share a single read after it.
  const serviceScope = yield* Effect.scope;
  interface Reads {
    readonly running: boolean;
    readonly next: { readonly scope: ReadScope; readonly done: Deferred.Deferred<void> } | null;
  }
  const readsRef = yield* Ref.make<Reads>({ running: false, next: null });
  const runReads = (scope: ReadScope, done: Deferred.Deferred<void>): Effect.Effect<void> =>
    readSources(scope).pipe(
      Effect.andThen(Deferred.succeed(done, undefined)),
      Effect.andThen(
        Ref.modify(readsRef, (reads) => [reads.next, { running: reads.next !== null, next: null }]),
      ),
      Effect.flatMap((next) => (next ? runReads(next.scope, next.done) : Effect.void)),
    );
  const read = Effect.fn("UsageLimitSources.read")(function* (scope: ReadScope) {
    const done = yield* Deferred.make<void>();
    const [start, waitFor] = yield* Ref.modify(
      readsRef,
      (reads): readonly [readonly [boolean, Deferred.Deferred<void>], Reads] => {
        if (!reads.running) return [[true, done], { running: true, next: null }];
        const next = reads.next
          ? { scope: widerRead(reads.next.scope, scope), done: reads.next.done }
          : { scope, done };
        return [[false, next.done], { running: true, next }];
      },
    );
    if (start) yield* Effect.forkIn(runReads(scope, done), serviceScope);
    yield* Deferred.await(waitFor);
  });
  const refresh = read("all");
  const refreshCodexHubs = read("codex");

  // Shares the refresh lock so a stale in-flight read cannot overwrite a redemption.
  const consumeResetCredit = Effect.fn("UsageLimitSources.consumeResetCredit")(function* (
    input: UsageLimitSourceConsumeResetCreditInput,
    guard?: HubRedemptionGuard,
  ) {
    const settings = yield* settingsService.getSettings.pipe(
      Effect.mapError(() => new UsageLimitSourceError({ detail: "Could not read hub settings." })),
    );
    const config = settings.usageLimitSources[input.sourceId];
    if (!config?.enabled || config.kind !== "cliproxy") {
      return yield* new UsageLimitSourceError({
        detail: "The usage limit source is missing or disabled.",
      });
    }
    const managementKey = yield* readManagementKey(config);
    if (managementKey.length === 0) {
      return yield* new UsageLimitSourceError({ detail: missingManagementKey(config) });
    }
    // A hub whose settings changed since this redemption began is not the one it was planned for.
    const configIsCurrent = settingsService.getSettings.pipe(
      Effect.map((current) => Equal.equals(current.usageLimitSources[input.sourceId], config)),
      Effect.orElseSucceed(() => false),
    );
    const result = yield* api.consume(
      { url: config.url, managementKey },
      input.accountId,
      input.creditId,
      guard &&
        Effect.flatMap(configIsCurrent, (current) =>
          current ? guard.stillWanted : Effect.succeed(false),
        ),
    );
    if (result === undefined) return undefined;
    // A redemption changes the reading, so a refused re-read must not bring back the one before it.
    const snapshot = yield* readSource(input.sourceId, config);
    const previous = yield* Ref.get(stateRef);
    yield* publish(previous.map((source) => (source.id === input.sourceId ? snapshot : source)));
    if (guard) yield* guard.settled(result);
    return result;
  }, refreshLock.withPermits(1));

  yield* settingsService.streamChanges.pipe(
    Stream.map((settings) => settings.usageLimitSources),
    Stream.changes,
    Stream.runForEach(() => refresh),
    Effect.forkScoped,
  );

  const interval = settingsService.getSettings.pipe(
    Effect.map(
      (settings) => resolveServerBackgroundActivitySettings(settings).providerHealthRefreshInterval,
    ),
    Effect.orElseSucceed(() => DEFAULT_PROVIDER_HEALTH_REFRESH_INTERVAL),
  );
  const armed = settingsService.getSettings.pipe(
    Effect.map((settings) => settings.autoUseResetCredits),
    Effect.orElseSucceed(() => false),
  );
  // Armed auto-use reads Codex hub accounts unattended, through a locked screen and with no
  // client, every 5 minutes at most; only power and heat pauses stop it.
  const armedPollDue = Effect.gen(function* () {
    const settings = yield* settingsService.getSettings;
    if (!settings.autoUseResetCredits) return false;
    const { hostPower } = yield* backgroundPolicy.snapshot;
    if (
      BackgroundPolicy.pausesArmedWork(hostPower, resolveServerBackgroundActivitySettings(settings))
    ) {
      return false;
    }
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    return nowMs - (yield* Ref.get(lastReadAtRef)) >= ARMED_POLL_FLOOR_MS;
  }).pipe(Effect.orElseSucceed(() => false));
  yield* Effect.forever(
    Effect.gen(function* () {
      const wait = yield* interval;
      yield* Effect.sleep(Duration.isPositive(wait) ? wait : "60 seconds");
      const current = yield* interval;
      if (
        Duration.isPositive(current) &&
        (yield* backgroundPolicy.shouldRunScopeWork({ type: "provider-status" }))
      ) {
        return yield* refresh;
      }
      if (yield* armedPollDue) yield* refreshCodexHubs;
    }).pipe(Effect.ignoreCause({ log: true })),
  ).pipe(Effect.forkScoped);

  yield* refresh.pipe(Effect.forkScoped);

  const limitReached = Effect.flatMap(armed, (on) =>
    on ? Effect.forkIn(refreshCodexHubs, serviceScope).pipe(Effect.asVoid) : Effect.void,
  );

  return {
    current: Ref.get(stateRef),
    consumeResetCredit,
    refresh,
    refreshCodexHubs,
    limitReached,
    setAutoResetNotices,
    get streamChanges() {
      return Stream.unwrap(
        Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(changes);
          const snapshot = yield* Ref.get(stateRef);
          return Stream.concat(Stream.make(snapshot), Stream.fromSubscription(subscription)).pipe(
            Stream.changes,
          );
        }),
      );
    },
  } satisfies UsageLimitSources["Service"];
});

export const layer = Layer.effect(UsageLimitSources, make).pipe(
  Layer.provide(SecretResolverLayer.layer),
);

/** A hub returns a usage limit only when every account it routes the model to is spent. */
export function hubPoolResetAt(
  sources: ReadonlyArray<UsageLimitSourceSnapshot>,
  driver: ProviderDriverKind,
  model: string | null,
  now: number,
): string | null {
  let earliest: number | null = null;
  const routes = hubRoutes(sources, driver, model);
  for (const account of sources.flatMap((source) => source.accounts).filter(routes)) {
    // An unread account may be the one still blocked, so its refill is unknown.
    if (account.usageLimits.unavailable) return null;
    const spent = account.usageLimits.windows.filter(
      (window) => window.usedPercent >= 100 && windowLimitsModel(window, model),
    );
    if (spent.length === 0) return null;
    const resets = spent.map((window) => Date.parse(window.resetsAt ?? ""));
    if (resets.some((reset) => !Number.isFinite(reset))) return null;
    const recoversAt = Math.max(...resets);
    if (recoversAt <= now) return null;
    earliest = earliest === null ? recoversAt : Math.min(earliest, recoversAt);
  }
  return earliest === null ? null : DateTime.formatIso(DateTime.makeUnsafe(earliest));
}

export class UsageLimitResetFallback extends Context.Reference<{
  readonly resetAt: (
    driver: ProviderDriverKind,
    endpoint: string | null,
    model: string | null,
  ) => Effect.Effect<string | null>;
  /** A run stopped at a usage limit; with auto-use armed, Codex hub accounts are re-read now. */
  readonly limitReached: Effect.Effect<void>;
}>("t3/usage/UsageLimitResetFallback", {
  defaultValue: () => ({ resetAt: () => Effect.succeed(null), limitReached: Effect.void }),
}) {}

function matchingHubSources(
  sources: ReadonlyArray<UsageLimitSourceSnapshot>,
  driver: ProviderDriverKind,
  endpoint: string | null,
): ReadonlyArray<UsageLimitSourceSnapshot> {
  if (endpoint !== null) {
    return sources.filter((source) => source.origin === endpoint);
  }
  // Wrapper scripts (e.g. claude-proxy) inject ANTHROPIC_BASE_URL at exec time. Fall back only
  // when a single enabled cliproxy hub exists, so a failed second hub cannot look absent.
  const cliproxy = sources.filter((source) => source.kind === "cliproxy");
  return cliproxy.length === 1 && cliproxy[0]!.accounts.some((account) => account.driver === driver)
    ? cliproxy
    : [];
}

export const layerResetFallback = Layer.effect(
  UsageLimitResetFallback,
  Effect.gen(function* () {
    const sources = yield* UsageLimitSources;
    return {
      // Only a hint: a failed re-read never holds up the failed run being recorded.
      limitReached: Effect.suspend(() => sources.limitReached).pipe(
        Effect.ignoreCause({ log: true }),
      ),
      resetAt: Effect.fn("UsageLimitResetFallback.resetAt")(function* (driver, endpoint, model) {
        // Only the hub serving this instance counts; hubPoolResetAt still requires every routed account spent.
        const matched = Effect.map(sources.current, (current) =>
          matchingHubSources(current, driver, endpoint),
        );
        if ((yield* matched).length === 0) return null;
        // The pool usually ran out after the last poll, so the cached accounts still show room.
        yield* sources.refresh.pipe(Effect.timeout("5 seconds"), Effect.ignore);
        return hubPoolResetAt(
          yield* matched,
          driver,
          model,
          DateTime.toEpochMillis(yield* DateTime.now),
        );
      }),
    };
  }),
);
