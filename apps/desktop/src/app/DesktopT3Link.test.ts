import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  parseLocalHttpBindUrl,
  resolveT3LinkClusterHubUrl,
  resolveT3LinkLaunch,
} from "./DesktopT3Link.ts";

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

describe("DesktopT3Link.resolveT3LinkClusterHubUrl", () => {
  it("parses only top-level loopback local_http_bind entries", () => {
    expect(
      parseLocalHttpBindUrl(`
node_id = "macbook"
local_http_bind = "127.0.0.1:4480" # gateway
[local_key]
local_http_bind = "127.0.0.1:9999"
`),
    ).toBe("http://127.0.0.1:4480");
    expect(parseLocalHttpBindUrl('local_http_bind = "[::1]:4480"')).toBe("http://[::1]:4480");
    expect(parseLocalHttpBindUrl('local_http_bind = "0.0.0.0:4480"')).toBeNull();
    expect(parseLocalHttpBindUrl('local_http_bind = "127.0.0.1:0"')).toBeNull();
    expect(parseLocalHttpBindUrl('[local_key]\nlocal_http_bind = "127.0.0.1:4480"')).toBeNull();
  });

  it.effect("prefers explicit T3CODE_CLUSTER_HUB_URL over node.toml", () =>
    Effect.gen(function* () {
      const result = yield* resolveT3LinkClusterHubUrl({
        env: { T3CODE_CLUSTER_HUB_URL: "http://127.0.0.1:5555" },
        homeDir: "/Users/grant",
        readFileString: () => Effect.succeed('local_http_bind = "127.0.0.1:4480"'),
      });
      expect(result).toBe("http://127.0.0.1:5555");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("derives loopback URL from ~/.t3-link/node.toml when env is unset", () =>
    Effect.gen(function* () {
      const result = yield* resolveT3LinkClusterHubUrl({
        env: {},
        homeDir: "/Users/grant",
        readFileString: (p) =>
          Effect.succeed(
            p === "/Users/grant/.t3-link/node.toml" ? 'local_http_bind = "127.0.0.1:4480"\n' : null,
          ),
      });
      expect(result).toBe("http://127.0.0.1:4480");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("returns null when node.toml does not exist", () =>
    Effect.gen(function* () {
      const result = yield* resolveT3LinkClusterHubUrl({
        env: {},
        homeDir: "/Users/grant",
        readFileString: () => Effect.succeed(null),
      });
      expect(result).toBeNull();
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
