/**
 * Redeems banked reset credits for provider instances and hub accounts. The Use reset button and
 * auto-use both come through here, one redemption at a time per login.
 */
import {
  ProviderSetupError,
  type ProviderConsumeResetCreditInput,
  type ProviderConsumeResetCreditResult,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUsageLimits,
  type UsageLimitSourceError,
  type UsageLimitSourceId,
  type UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
import { accountKeyResolver } from "@t3tools/shared/usageLimits";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";

import { ClaudeDriver } from "../provider/Drivers/ClaudeDriver.ts";
import { CodexDriver } from "../provider/Drivers/CodexDriver.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as UsageLimitSources from "./UsageLimitSources.ts";

/** One reading of a login whose provider banks reset credits. */
export interface ResetCreditReading {
  /** The login, shared by every instance and hub entry that reads it on this server. */
  readonly account: string;
  readonly driver: ProviderDriverKind;
  readonly email: string | undefined;
  readonly workspaceId: string | undefined;
  /** Names the reading in logs without an email or file name. */
  readonly label: string;
  readonly target: ResetCreditTarget;
  /** Hubs redeem Codex credits only; their Claude readings still show the login's state. */
  readonly canRedeem: boolean;
  readonly limits: ServerProviderUsageLimits;
}

export type ResetCreditTarget =
  | { readonly instanceId: ProviderInstanceId }
  | { readonly sourceId: UsageLimitSourceId; readonly accountId: string };

/** Hub readings come first: a hub redemption also clears that hub's routing cooldown. */
export function resetCreditReadings(
  providers: ReadonlyArray<ServerProvider>,
  sources: ReadonlyArray<UsageLimitSourceSnapshot>,
): ReadonlyArray<ResetCreditReading> {
  const banks = (driver: ProviderDriverKind) =>
    driver === CodexDriver.driverKind || driver === ClaudeDriver.driverKind;
  const enabled = providers.filter((provider) => provider.enabled);
  const hubSources = sources.filter((source) => source.kind === "cliproxy" && !source.error);
  const resolveKey = accountKeyResolver([
    ...enabled.map((provider) => ({
      driver: provider.driver,
      email: provider.auth.email,
      workspaceId: provider.auth.workspaceId,
      usageLimits: provider.usageLimits,
    })),
    ...hubSources.flatMap((source) => source.accounts),
  ]);
  const hub = hubSources.flatMap((source) =>
    source.accounts.flatMap((account): ReadonlyArray<ResetCreditReading> =>
      banks(account.driver)
        ? [
            {
              account: resolveKey(account) ?? `${account.driver}:hub:${source.id}:${account.id}`,
              driver: account.driver,
              email: account.email,
              workspaceId: account.workspaceId,
              label: `${source.label} (${account.driver})`,
              target: { sourceId: source.id, accountId: account.id },
              canRedeem: account.driver === CodexDriver.driverKind,
              limits: account.usageLimits,
            },
          ]
        : [],
    ),
  );
  const direct = enabled.flatMap((provider): ReadonlyArray<ResetCreditReading> => {
    if (!banks(provider.driver) || !provider.usageLimits) return [];
    const report = {
      driver: provider.driver,
      email: provider.auth.email,
      workspaceId: provider.auth.workspaceId,
      usageLimits: provider.usageLimits,
    };
    const home =
      provider.runtimePaths?.shadowHomePath ??
      provider.runtimePaths?.homePath ??
      provider.instanceId;
    return [
      {
        account: resolveKey(report) ?? `${provider.driver}:home:${home}`,
        driver: provider.driver,
        email: provider.auth.email,
        workspaceId: provider.auth.workspaceId,
        label: provider.displayName ?? provider.instanceId,
        target: { instanceId: provider.instanceId },
        canRedeem: true,
        limits: provider.usageLimits,
      },
    ];
  });
  return [...hub, ...direct];
}

export const sameTarget = (left: ResetCreditTarget, right: ResetCreditTarget) =>
  "sourceId" in left
    ? "sourceId" in right && left.sourceId === right.sourceId && left.accountId === right.accountId
    : "instanceId" in right && left.instanceId === right.instanceId;

type ResetCreditError = ProviderSetupError | UsageLimitSourceError;

export class ResetCredits extends Context.Service<
  ResetCredits,
  {
    readonly readings: Effect.Effect<ReadonlyArray<ResetCreditReading>>;
    readonly consume: (
      input: ProviderConsumeResetCreditInput,
    ) => Effect.Effect<ProviderConsumeResetCreditResult, ResetCreditError>;
    /** Redeems only if `stillWanted` holds once earlier redemptions for the login have finished. */
    readonly consumeIf: (
      input: ProviderConsumeResetCreditInput,
      stillWanted: Effect.Effect<boolean>,
    ) => Effect.Effect<ProviderConsumeResetCreditResult | undefined, ResetCreditError>;
  }
>()("t3/usage/ResetCredits") {}

const make = Effect.gen(function* () {
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const sources = yield* UsageLimitSources.UsageLimitSources;
  const locksRef = yield* Ref.make<ReadonlyMap<string, Semaphore.Semaphore>>(new Map());

  const readings = Effect.all([providers.getProviders, sources.current]).pipe(
    Effect.map(([current, hubs]) => resetCreditReadings(current, hubs)),
  );

  // Create login locks atomically so concurrent first redemptions cannot use separate locks.
  const lockFor = Effect.fn("ResetCredits.lockFor")(function* (
    input: ProviderConsumeResetCreditInput,
  ) {
    const account =
      (yield* readings).find((reading) => sameTarget(reading.target, input))?.account ??
      ("sourceId" in input ? `hub:${input.sourceId}:${input.accountId}` : input.instanceId);
    const candidate = yield* Semaphore.make(1);
    return yield* Ref.modify(locksRef, (locks) => {
      const current = locks.get(account);
      if (current) return [current, locks] as const;
      return [candidate, new Map(locks).set(account, candidate)] as const;
    });
  });

  const dispatch = Effect.fn("ResetCredits.dispatch")(function* (
    input: ProviderConsumeResetCreditInput,
  ) {
    if ("sourceId" in input) return yield* sources.consumeResetCredit(input);
    const instance = yield* instances.getInstance(input.instanceId);
    const unavailable = (detail: string) =>
      new ProviderSetupError({
        instanceId: input.instanceId,
        operation: "consume-reset-credit",
        detail,
      });
    if (instance === undefined || !instance.enabled) {
      return yield* unavailable(
        instance ? "This provider is disabled." : "Provider instance not found.",
      );
    }
    if (instance.consumeResetCredit === undefined) {
      return yield* unavailable("This provider does not bank reset credits.");
    }
    return yield* instance.consumeResetCredit(input.creditId).pipe(
      Effect.mapError(
        (error) =>
          new ProviderSetupError({
            instanceId: input.instanceId,
            operation: "consume-reset-credit",
            detail: error.detail,
            cause: error,
          }),
      ),
    );
  });

  const consume = Effect.fn("ResetCredits.consume")(function* (
    input: ProviderConsumeResetCreditInput,
  ) {
    const lock = yield* lockFor(input);
    return yield* lock.withPermits(1)(dispatch(input));
  });

  const consumeIf = Effect.fn("ResetCredits.consumeIf")(function* (
    input: ProviderConsumeResetCreditInput,
    stillWanted: Effect.Effect<boolean>,
  ) {
    const lock = yield* lockFor(input);
    return yield* lock.withPermits(1)(
      Effect.flatMap(stillWanted, (wanted) => (wanted ? dispatch(input) : Effect.undefined)),
    );
  });

  return ResetCredits.of({ readings, consume, consumeIf });
});

export const layer = Layer.effect(ResetCredits, make);
