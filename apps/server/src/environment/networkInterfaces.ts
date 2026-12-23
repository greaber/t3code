import * as NodeWorkerThreads from "node:worker_threads";
import type * as NodeOS from "node:os";
import * as Effect from "effect/Effect";

export type NetworkInterfaces = ReturnType<typeof NodeOS.networkInterfaces>;

/**
 * Linux lists interfaces under a machine-wide lock. While others create or remove network
 * namespaces, that can take half a minute, so a worker waits instead of the whole server.
 */
export const readNetworkInterfaces = Effect.callback<NetworkInterfaces>((resume) => {
  const worker = new NodeWorkerThreads.Worker(
    `require("node:worker_threads").parentPort.postMessage(require("node:os").networkInterfaces())`,
    { eval: true },
  );
  worker.once("message", (interfaces: NetworkInterfaces) => resume(Effect.succeed(interfaces)));
  worker.once("error", (cause) => resume(Effect.die(cause)));
  worker.unref();
  return Effect.sync(() => void worker.terminate());
});
