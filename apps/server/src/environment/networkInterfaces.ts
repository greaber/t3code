// @effect-diagnostics nodeBuiltinImport:off - Effect has no list of network interfaces.
import * as NodeOS from "node:os";

import * as HostProcess from "@t3tools/shared/HostProcess";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

/** What T3 needs of `os.networkInterfaces()`. */
export type NetworkInterfaces = Readonly<
  Record<
    string,
    | ReadonlyArray<Pick<NodeOS.NetworkInterfaceInfo, "address" | "family" | "internal" | "mac">>
    | undefined
  >
>;

const LIMIT = "3 seconds";

const decode = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Record(
      Schema.String,
      Schema.Array(
        Schema.Struct({
          address: Schema.String,
          family: Schema.Literals(["IPv4", "IPv6"]),
          internal: Schema.Boolean,
          mac: Schema.String,
        }),
      ),
    ),
  ),
);

const runHelper = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make(
      yield* HostProcess.ExecutablePath,
      // A single executable cannot run `-e`, so bin.ts has a hidden command for it.
      (yield* HostProcess.IsExecutable)
        ? ["__network-interfaces"]
        : ["-e", `process.stdout.write(JSON.stringify(require("node:os").networkInterfaces()))`],
      { env: { ELECTRON_RUN_AS_NODE: "1" }, extendEnv: true, stdin: "ignore", stderr: "ignore" },
    ),
  );
  return yield* child.stdout.pipe(Stream.decodeText, Stream.mkString, Effect.flatMap(decode));
}).pipe(
  Effect.scoped,
  Effect.option,
  Effect.catchDefect(() => Effect.succeedNone),
);

const startHelper = (context: Context.Context<ChildProcessSpawner.ChildProcessSpawner>) =>
  Effect.runForkWith(context)(runHelper);
let current: { readonly fiber: ReturnType<typeof startHelper>; readers: number } | undefined;

/**
 * None if they can't be told. Linux lists them under a lock of the whole machine, which others can
 * hold for half a minute. A process waits for it instead of the server, whose exit it can't delay.
 */
export const readNetworkInterfaces = Effect.gen(function* () {
  if ((yield* HostProcess.Platform) !== "linux")
    return Option.liftThrowable((): NetworkInterfaces => NodeOS.networkInterfaces())();
  const context = yield* Effect.context<ChildProcessSpawner.ChildProcessSpawner>();
  return yield* Effect.acquireUseRelease(
    Effect.sync(() => {
      const listing = (current ??= { fiber: startHelper(context), readers: 0 });
      listing.readers++;
      return listing;
    }),
    ({ fiber }) => Fiber.join(fiber),
    (listing) =>
      Effect.sync(() => {
        if (--listing.readers > 0) return;
        if (current === listing) current = undefined;
        // Not awaited: a stuck process ends only once it gets the lock.
        listing.fiber.interruptUnsafe();
      }),
  ).pipe(Effect.timeoutOption(LIMIT), Effect.map(Option.flatten));
});
