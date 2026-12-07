import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { resolveT3LinkLaunch } from "./DesktopT3Link.ts";

describe("DesktopT3Link.resolveT3LinkLaunch", () => {
  it.effect("returns null when no config exists", () =>
    Effect.gen(function* () {
      const result = yield* resolveT3LinkLaunch({
        env: {},
        homeDir: "/Users/grant",
        exists: () => Effect.succeed(false),
      });
      expect(result).toBeNull();
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("prefers bundled resources binary when default config exists", () =>
    Effect.gen(function* () {
      const existing = new Set([
        "/Users/grant/.t3-link/node.toml",
        "/Applications/T3.app/Contents/Resources/t3-link",
        "/Users/grant/.local/bin/t3-link",
      ]);
      const result = yield* resolveT3LinkLaunch({
        env: {},
        homeDir: "/Users/grant",
        resourcesPath: "/Applications/T3.app/Contents/Resources",
        exists: (candidate) => Effect.succeed(existing.has(candidate)),
      });
      expect(result).toEqual({
        bin: "/Applications/T3.app/Contents/Resources/t3-link",
        configPath: "/Users/grant/.t3-link/node.toml",
      });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("honors explicit T3CODE_LINK_CONFIG and T3CODE_LINK_BIN", () =>
    Effect.gen(function* () {
      const existing = new Set(["/custom/mac.toml", "/opt/bin/t3-link"]);
      const result = yield* resolveT3LinkLaunch({
        env: {
          T3CODE_LINK_CONFIG: "/custom/mac.toml",
          T3CODE_LINK_BIN: "/opt/bin/t3-link",
        },
        homeDir: "/Users/grant",
        exists: (candidate) => Effect.succeed(existing.has(candidate)),
      });
      expect(result).toEqual({
        bin: "/opt/bin/t3-link",
        configPath: "/custom/mac.toml",
      });
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
