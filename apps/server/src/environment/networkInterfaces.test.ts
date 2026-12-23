// @effect-diagnostics nodeBuiltinImport:off - compares with what Node lists itself.
import * as NodeOS from "node:os";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import { readNetworkInterfaces } from "./networkInterfaces.ts";

/** Helpers that print this. `ran` counts the started ones, and `alive` those not ended yet. */
const helpers = (stdout: Stream.Stream<Uint8Array>, platform: NodeJS.Platform = "linux") => {
  const seen = { ran: 0, alive: 0 };
  const spawner = ChildProcessSpawner.make(() =>
    Effect.acquireRelease(
      Effect.sync(() => {
        seen.ran++;
        seen.alive++;
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          stdout,
          stderr: Stream.empty,
          all: Stream.empty,
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          stdin: Sink.drain,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          unref: Effect.succeed(Effect.void),
        });
      }),
      () => Effect.sync(() => void seen.alive--),
    ),
  );
  const read = readNetworkInterfaces.pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Effect.provideService(HostProcess.Platform, platform),
  );
  return { seen, read };
};
const settle = Effect.forEach([1, 2, 3, 4, 5], () => Effect.yieldNow, { discard: true });

it.effect("reads the interfaces of this machine", () =>
  Effect.gen(function* () {
    const listed = Option.getOrThrow(yield* readNetworkInterfaces);
    assert.sameMembers(Object.keys(listed), Object.keys(NodeOS.networkInterfaces()));
    assert.isTrue(
      Object.values(listed).some((entries) => entries?.some(({ internal }) => internal)),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("starts one helper for everyone who waits, and ends it with the last", () =>
  Effect.gen(function* () {
    const { read, seen } = helpers(Stream.never);
    const [one, two] = [yield* Effect.forkChild(read), yield* Effect.forkChild(read)];
    yield* settle;
    assert.deepEqual(seen, { ran: 1, alive: 1 });
    yield* Fiber.interrupt(one);
    yield* settle;
    assert.deepEqual(seen, { ran: 1, alive: 1 });
    // A stuck list is unknown, not empty.
    yield* TestClock.adjust("3 seconds");
    assert.isTrue(Option.isNone(yield* Fiber.join(two)));
    yield* settle;
    assert.deepEqual(seen, { ran: 1, alive: 0 });
  }),
);

it.effect.each([
  ["nothing", Stream.empty],
  ["no list", Stream.make(new TextEncoder().encode("Killed"))],
] as const)("can't tell the interfaces from a helper that prints %s", ([, stdout]) =>
  Effect.gen(function* () {
    const { read, seen } = helpers(stdout);
    assert.isTrue(Option.isNone(yield* read));
    // The next reader asks again.
    assert.isTrue(Option.isNone(yield* read));
    assert.strictEqual(seen.ran, 2);
  }),
);

it.effect("needs no helper elsewhere", () =>
  Effect.gen(function* () {
    const { read, seen } = helpers(Stream.never, "darwin");
    assert.deepEqual(Option.getOrThrow(yield* read), NodeOS.networkInterfaces());
    assert.strictEqual(seen.ran, 0);
  }),
);
