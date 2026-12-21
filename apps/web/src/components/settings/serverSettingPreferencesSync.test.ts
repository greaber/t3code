import { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, AtomRegistry } from "effect/reactivity";
import { expect, it } from "vite-plus/test";

import { environmentCatalog } from "~/connection/catalog";
import { environmentPresentations } from "~/state/presentation";
import { serverEnvironment } from "~/state/server";
import { environmentSession } from "~/state/session";
import { preferenceProvidersAtom } from "./serverSettingPreferencesSync";

it("keeps a previous connection's providers out of shared model edits until the new snapshot", () => {
  const id = EnvironmentId.make("server");
  const config = {
    environment: { serverVersion: "same" },
    settings: {},
    providers: [{ instanceId: "codex" }],
  };
  const registry = AtomRegistry.make({
    initialValues: [
      [environmentCatalog.catalogValueAtom, { isReady: true, entries: new Map([[id, {}]]) }],
      [
        environmentCatalog.stateAtom(id),
        AsyncResult.success({ phase: "connected", generation: 2 }),
      ],
      [environmentSession.sessionStateAtom(id), AsyncResult.success({})],
      [environmentSession.transportSessionAtom(id), AsyncResult.success(Option.some({}))],
      [serverEnvironment.configValueAtom(id), config],
      [
        serverEnvironment.configProjection({ environmentId: id, input: {} }),
        AsyncResult.success({ source: "live", sessionId: Symbol("previous"), config }),
      ],
    ],
  });
  try {
    expect(registry.get(environmentPresentations.providersByEnvironmentAtom).get(id)).toEqual(
      config.providers,
    );
    expect(registry.get(preferenceProvidersAtom).has(id)).toBe(false);
  } finally {
    registry.dispose();
  }
});
