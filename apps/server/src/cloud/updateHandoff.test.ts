import { DESKTOP_UPDATE_RESTART_MARKER_FILE } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";

import { ServerConfig } from "../config.ts";
import { desktopUpdateRestartPending, plannedRestart } from "./updateHandoff.ts";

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
