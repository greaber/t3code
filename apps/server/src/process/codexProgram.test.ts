import * as Path from "effect/Path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { ChildProcessSpawner } from "effect/process";

import { watchCodexProgram } from "./codexProgram.ts";

it.effect("recognizes replacement of the native file behind a Codex launcher", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const dir = yield* fs.makeTempDirectoryScoped();
    const path = yield* Path.Path;
    const file = path.join(dir, "codex");
    const replacement = path.join(dir, "next");
    yield* fs.writeFileString(file, "first");
    let target = "/opt/tools/codex";
    const watch = watchCodexProgram(
      123,
      {
        ...fs,
        readFileString: () => Effect.succeed("456 "),
        readLink: (path) => Effect.succeed(path === "/proc/456/exe" ? target : "/usr/bin/node"),
        realPath: (path) => Effect.succeed(path === "/opt/tools/codex" ? file : path),
      },
      spawner,
    );
    const changed = yield* watch;
    assert.isFalse(yield* changed);
    yield* fs.writeFileString(replacement, "second");
    yield* fs.rename(replacement, file);
    assert.isTrue(yield* changed);
    // Adoption can first see the old running inode after the install already finished.
    target += " (deleted)";
    assert.isTrue(yield* yield* watch);
    target = "/unmounted/codex";
    assert.isFalse(yield* yield* watch);
  }).pipe(Effect.provideService(HostProcess.Platform, "linux"), Effect.provide(NodeServices.layer)),
);
