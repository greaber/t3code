import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";

import {
  autoUseResetCreditsLock,
  filterSharedServerPatch,
  splitSharedServerPatch,
} from "./sharedSettings.ts";

describe("splitSharedServerPatch", () => {
  it("routes agentInstructions into the shared cross-environment patch", () => {
    expect(
      splitSharedServerPatch({
        agentInstructions: "Follow my global rules.",
        worktreesDirectory: "/tmp/wt",
        // Arming auto-use spends credits, so it stays on the server it was set on.
        autoUseResetCredits: true,
      }),
    ).toEqual({
      sharedPatch: { agentInstructions: "Follow my global rules." },
      localPatch: { worktreesDirectory: "/tmp/wt", autoUseResetCredits: true },
    });
  });
});

describe("autoUseResetCreditsLock", () => {
  const online = EnvironmentId.make("online");
  const offline = EnvironmentId.make("offline");

  it("changes one server at a time, counting offline ones, with provider access there", () => {
    // A server without provider access beside one with it, and one that is offline.
    expect(autoUseResetCreditsLock([online, offline], new Set([online]))).toBe("chooseOneServer");
    expect(autoUseResetCreditsLock([], new Set())).toBe("chooseOneServer");
    expect(autoUseResetCreditsLock([offline], new Set([online]))).toBe("needsProviderAccess");
    expect(autoUseResetCreditsLock([online], new Set([online]))).toBeNull();
  });
});

describe("filterSharedServerPatch", () => {
  it("holds the restart preference until the target's config loads", () => {
    const patch = { continueThreadsAfterServerUpdate: true, sidebarAutoSettleAfterDays: 7 };
    expect(filterSharedServerPatch(patch, undefined)).toEqual({ sidebarAutoSettleAfterDays: 7 });
    expect(filterSharedServerPatch(patch, DEFAULT_SERVER_SETTINGS)).toEqual(patch);
  });

  it.each([true, false])(
    "resets a disabled default provider only on the originating environment (%s)",
    (targetIsSource) => {
      const settings = {
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: {
          codex: { driver: ProviderDriverKind.make("codex"), enabled: false, config: {} },
          claudeAgent: {
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: true,
            config: {},
          },
        },
        textGenerationModelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus-4-6",
        },
      };
      const patch = {
        textGenerationModelSelection: DEFAULT_SERVER_SETTINGS.textGenerationModelSelection,
        continueThreadsAfterServerUpdate: true,
        sidebarAutoSettleAfterDays: 7,
      };
      expect(filterSharedServerPatch(patch, settings, settings, targetIsSource)).toEqual({
        ...(targetIsSource
          ? { textGenerationModelSelection: DEFAULT_SERVER_SETTINGS.textGenerationModelSelection }
          : {}),
        continueThreadsAfterServerUpdate: true,
        sidebarAutoSettleAfterDays: 7,
      });
    },
  );

  it.each(["missing", "disabled", "different-driver", "enabled"] as const)(
    "shares a custom model only when its target provider is enabled (%s)",
    (availability) => {
      const instanceId = ProviderInstanceId.make("codex_personal");
      const selection = {
        instanceId,
        model: "gpt-5.6-luna",
        options: [{ id: "reasoningEffort", value: "low" }],
      };
      const instance = {
        driver: ProviderDriverKind.make(
          availability === "different-driver" ? "claudeAgent" : "codex",
        ),
        enabled: availability !== "disabled",
        config: {},
      };
      const settings = {
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: availability === "missing" ? {} : { [instanceId]: instance },
      };
      const patch = { sidebarAutoSettleAfterDays: 7, textGenerationModelSelection: selection };
      const sourceSettings = {
        ...settings,
        providerInstances: {
          [instanceId]: { ...instance, driver: ProviderDriverKind.make("codex"), enabled: true },
        },
      };
      expect(filterSharedServerPatch(patch, settings, sourceSettings)).toEqual(
        availability === "enabled" ? patch : { sidebarAutoSettleAfterDays: 7 },
      );
    },
  );
});
