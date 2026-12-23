import { DESKTOP_UPDATE_RESTART_MARKER_FILE } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";

import { ServerConfig } from "../config.ts";
import { HANDOFF_FORMATS, readAdoptedAgents } from "./handoffFormats.ts";
import {
  desktopUpdateRestartPending,
  nextServerRejoinsClaude,
  plannedRestart,
} from "./updateHandoff.ts";

it.effect.each(["tunnel", "provider"])(
  "preserves restart intent when %s shuts down first",
  (first) =>
    Effect.gen(function* () {
      const config = yield* ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = path.join(config.baseDir, "runtime");
      const file = path.join(dir, DESKTOP_UPDATE_RESTART_MARKER_FILE);
      yield* fs.makeDirectory(dir, { recursive: true });
      yield* fs.writeFileString(file, "");
      const [a, b] =
        first === "tunnel"
          ? ([desktopUpdateRestartPending, plannedRestart] as const)
          : ([plannedRestart, desktopUpdateRestartPending] as const);
      assert.isTrue(yield* a);
      assert.isFalse(yield* fs.exists(file));
      assert.isTrue(yield* b);
      assert.isFalse(
        yield* plannedRestart.pipe(Effect.provideService(ServerConfig, { ...config })),
      );
    }).pipe(
      Effect.provide(
        ServerConfig.layerTest("/workspace", { prefix: "t3-restart-marker-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
);

it.effect("parks Claude only for a version that recorded the same handoff number", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const dir = (yield* Path.Path).join(config.baseDir, "runtime");
    yield* fs.makeDirectory(dir, { recursive: true });
    const running = "0.1.13-grant.40";
    const rejoins = (activeVersion: string, targetVersion?: string) =>
      Effect.gen(function* () {
        const update = {
          id: "update",
          fromVersion: activeVersion,
          targetVersion,
          dbPath: "/db",
          status: "pending",
        };
        const state = { protocol: 4, activeVersion, ...(targetVersion ? { update } : {}) };
        yield* fs.writeFileString(`${dir}/service-state.json`, JSON.stringify(state));
        return yield* nextServerRejoinsClaude(running);
      });
    // Without a launcher the same version comes back.
    assert.isTrue(yield* nextServerRejoinsClaude(running));
    assert.isTrue(yield* rejoins(running));
    const next = "0.1.13-grant.41";
    const record = (contents: string) =>
      fs
        .makeDirectory(`${dir}/versions/${next}`, { recursive: true })
        .pipe(Effect.andThen(fs.writeFileString(`${dir}/versions/${next}/handoff.json`, contents)));
    // Older releases record nothing.
    assert.isFalse(yield* rejoins(next));
    assert.isFalse(yield* rejoins(running, next));
    yield* record(JSON.stringify(HANDOFF_FORMATS));
    assert.isTrue(yield* rejoins(next));
    assert.isTrue(yield* rejoins(running, next));
    for (const other of [
      JSON.stringify({ ...HANDOFF_FORMATS, claudeHandoff: HANDOFF_FORMATS.claudeHandoff + 1 }),
      JSON.stringify({ codexHandoff: HANDOFF_FORMATS.codexHandoff }),
      "not json",
    ]) {
      yield* record(other);
      assert.isFalse(yield* rejoins(next), other);
    }
    // Each agent has its own number.
    yield* record(JSON.stringify({ codexHandoff: HANDOFF_FORMATS.codexHandoff }));
    const adopts = yield* readAdoptedAgents(next);
    assert.deepEqual(["codex", "claudeAgent", "antigravity"].map(adopts), [true, false, false]);
  }).pipe(
    Effect.provide(
      ServerConfig.layerTest("/workspace", { prefix: "t3-next-version-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  ),
);
