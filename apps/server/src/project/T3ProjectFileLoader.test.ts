import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it, describe, expect } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as T3ProjectFileLoader from "./T3ProjectFileLoader.ts";

const layerTest = Layer.empty.pipe(
  Layer.provideMerge(T3ProjectFileLoader.layer),
  Layer.provideMerge(NodeServices.layer),
);

const makeTempDir = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.makeTempDirectoryScoped({
    prefix: "t3code-project-file-",
  });
});

const writeProjectFile = Effect.fn("writeProjectFile")(function* (cwd: string, contents: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fileSystem.writeFileString(path.join(cwd, "t3.json"), contents).pipe(Effect.orDie);
});

it.layer(layerTest)("T3ProjectFileLoader", (it) => {
  describe("load", () => {
    it.effect("a timed out project file keeps its slot until the OS releases the read", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const finished = yield* Deferred.make<void>();
        let reads = 0;
        const loader = yield* T3ProjectFileLoader.make.pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            readFileString: () =>
              Effect.gen(function* () {
                reads++;
                yield* Deferred.succeed(started, undefined);
                yield* Deferred.await(release);
                yield* Deferred.succeed(finished, undefined);
                return "{}";
              }),
          }),
        );
        const blocked = yield* Effect.forkChild(Effect.flip(loader.load("/blocked")));
        yield* Deferred.await(started);
        const waiting = yield* Effect.forkChild(Effect.flip(loader.load("/other")));
        yield* TestClock.adjust("11 seconds");
        yield* Deferred.succeed(release, undefined);
        yield* Deferred.await(finished);
        assert.equal(reads, 1);
        assert.equal((yield* Fiber.join(blocked)).operation, "read");
        assert.equal((yield* Fiber.join(waiting)).operation, "read");
        assert.isTrue(Option.isSome(yield* loader.load("/other")));
      }),
    );

    it.effect("returns none for malformed JSON without failing", () =>
      Effect.gen(function* () {
        const loader = yield* T3ProjectFileLoader.T3ProjectFileLoader;
        const cwd = yield* makeTempDir;
        yield* writeProjectFile(cwd, "{ not json");

        const loaded = yield* loader.load(cwd);

        expect(Option.isNone(loaded)).toBe(true);
      }),
    );
  });
});
