// @effect-diagnostics nodeBuiltinImport:off globalTimers:off -- This helper must run without loading the CLI runtime.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeStreamConsumers from "node:stream/consumers";
import * as NodeTimers from "node:timers";

import {
  hostPaths,
  ownedSocket,
  readFrames,
  type HostBootstrap,
  type HostRequest,
} from "./codexHostClient.ts";
import { createCodexMcpRelay } from "./codexMcpRelay.ts";

export async function runCodexHost(parkMs = 120_000) {
  const config = JSON.parse(await NodeStreamConsumers.text(process.stdin)) as HostBootstrap;
  const paths = hostPaths(config.key);
  const relay = await createCodexMcpRelay();
  // Exclusive creation is the session lock. Never unlink another host's socket, even
  // if it refuses connections while starting or shutting down.
  try {
    NodeFS.mkdirSync(paths.directory, { mode: 0o700 });
  } catch (error) {
    relay.close();
    throw error;
  }
  let child: NodeChildProcess.ChildProcess | undefined;
  let controller: NodeNet.Socket | undefined;
  let parked: { metadata: unknown } | undefined;
  let nativeInode: number | undefined;
  let stopping = false;
  let deadline = NodeTimers.setTimeout(stop, 10_000);
  const server = NodeNet.createServer((socket) => {
    socket.unref();
    socket.setTimeout(5_000, () => socket.destroy());
    socket.on("close", () => {
      if (controller !== socket) return;
      controller = undefined;
      if (!parked) stop();
    });
    readFrames(socket, (frame) => handle(socket, frame as HostRequest));
  });

  function stop() {
    if (stopping) return;
    stopping = true;
    NodeTimers.clearTimeout(deadline);
    relay.close();
    const finish = () => {
      server.close();
      NodeFS.rmSync(paths.native, { force: true });
      NodeFS.rmdirSync(paths.directory);
      controller?.end("false\n");
    };
    if (!child) return finish();
    child.once("close", finish);
    child.kill("SIGTERM");
    NodeTimers.setTimeout(() => child?.kill("SIGKILL"), 2_000).unref();
  }

  const ownsNativeSocket = () =>
    nativeInode !== undefined && ownedSocket(paths.native)?.ino === nativeInode;

  function ready(socket: NodeNet.Socket) {
    if (stopping || socket.destroyed || nativeInode !== undefined) return;
    const native = ownedSocket(paths.native);
    if (!native) {
      NodeTimers.setTimeout(() => ready(socket), 25).unref();
      return;
    }
    const probe = NodeNet.createConnection(paths.native);
    probe.once("error", () => NodeTimers.setTimeout(() => ready(socket), 25).unref());
    probe.once("connect", () => {
      probe.destroy();
      if (stopping) return;
      nativeInode = native.ino;
      NodeTimers.clearTimeout(deadline);
      socket.write('{"metadata":null}\n');
    });
  }

  function handle(socket: NodeNet.Socket, command: HostRequest) {
    if (stopping || socket.writableEnded) return socket.destroy();
    if (command.type === "status") {
      return socket.end(JSON.stringify(!controller && !!parked && ownsNativeSocket()) + "\n");
    }
    if (command.type === "start" && !controller && !child && command.nonce === config.nonce) {
      controller = socket.setTimeout(0);
      child = NodeChildProcess.spawn(
        config.binaryPath,
        [...config.args, "--listen", `unix://${paths.native}`],
        {
          env: config.env,
          stdio: "ignore",
        },
      );
      child.on("error", stop);
      child.once("close", () => {
        child = undefined;
        stop();
      });
      ready(socket);
      return;
    }
    if (command.type === "adopt" && !controller && parked) {
      controller = socket.setTimeout(0);
      if (command.identity !== config.identity || !ownsNativeSocket()) return stop();
      NodeTimers.clearTimeout(deadline);
      socket.write(JSON.stringify(parked) + "\n");
      parked = undefined;
      return;
    }
    if (controller !== socket || nativeInode === undefined) return socket.end("false\n");
    if (command.type === "close") {
      if (!parked) return stop();
      controller = undefined;
      return socket.end("true\n");
    }
    if (parked) return socket.write("false\n");
    switch (command.type) {
      case "register":
        try {
          return socket.write(JSON.stringify(relay.register(command.input)) + "\n");
        } catch {
          return socket.write("false\n");
        }
      case "unregister":
        relay.unregister(command.threadId);
        return socket.write("true\n");
      case "park":
        if (!("metadata" in command) || !ownsNativeSocket() || !relay.park()) return stop();
        parked = { metadata: command.metadata };
        deadline = NodeTimers.setTimeout(stop, parkMs);
        return socket.write("true\n");
      default:
        return socket.destroy();
    }
  }

  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, stop);
  process.on("exit", () => child?.kill("SIGKILL"));
  server.on("error", stop);
  server.listen(paths.control, () => process.stdout.write("1"));
}
