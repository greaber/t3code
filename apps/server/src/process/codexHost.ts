// @effect-diagnostics nodeBuiltinImport:off globalTimers:off -- This helper must run without loading the CLI runtime.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeStreamConsumers from "node:stream/consumers";
import * as NodeTimers from "node:timers";

import { signalProcessGroup } from "@t3tools/provider-core/server/processGroup";

import {
  HOST_BOOT,
  hostPaths,
  lockHost,
  ownedSocket,
  readFrames,
  removeHostDirectory,
  type HostBootstrap,
  type HostRequest,
} from "./codexHostClient.ts";
import { createCodexMcpRelay } from "./codexMcpRelay.ts";
import { claimControlGroup, startClaudeBridge } from "./claudeBridge.ts";

async function prepareHost(paths: ReturnType<typeof hostPaths>) {
  const lock = await lockHost(paths);
  if (!lock) throw new Error("Codex host already running.");
  try {
    await removeHostDirectory(paths);
    NodeFS.mkdirSync(paths.directory, { mode: 0o700 });
    return { lock, relay: await createCodexMcpRelay() };
  } catch (error) {
    lock.close();
    throw error;
  }
}

function spawnCodex(config: HostBootstrap, path: string) {
  const args = [...config.args, "--listen", `unix://${path}`];
  // Launchers need not forward signals to their listener. Own a separate session for both.
  const options = { env: config.env, stdio: "ignore" as const, detached: true };
  const setpriv = "/usr/bin/setpriv";
  if (!NodeFS.existsSync(setpriv)) return NodeChildProcess.spawn(config.binaryPath, args, options);
  // Check the parent after setting the death signal to cover a crash between fork and prctl.
  return NodeChildProcess.spawn(
    setpriv,
    [
      "--pdeathsig=KILL",
      "--",
      "/bin/sh",
      "-c",
      '[ "$PPID" = "$0" ] && exec "$@"',
      String(process.pid),
      config.binaryPath,
      ...args,
    ],
    options,
  );
}

export async function runCodexHost(
  // Time to repair a server that doesn't come back. One that does claims or retires every host.
  parkMs = 600_000,
  readCgroup = (path: string) => NodeFS.readFileSync(path, "utf8"),
) {
  const config = JSON.parse(await NodeStreamConsumers.text(process.stdin)) as HostBootstrap;
  const claudeGroup = config.claude ? claimControlGroup(config.scope) : undefined;
  if (config.claude && !claudeGroup) return void process.stdout.write(HOST_BOOT.noScope);
  const paths = hostPaths(config.key);
  const { lock, relay } = await prepareHost(paths);
  let child: NodeChildProcess.ChildProcess | undefined;
  let bridge: ReturnType<typeof startClaudeBridge> | undefined;
  let controller: NodeNet.Socket | undefined;
  let parked: { metadata: unknown } | undefined;
  let nativeInode: number | undefined;
  let stopping = false;
  let stopReply: boolean | "identity-changed" | "socket-changed" = false;
  let deadline = NodeTimers.setTimeout(stop, 10_000);
  const server = NodeNet.createServer((socket) => {
    socket.unref();
    socket.setTimeout(5_000, () => socket.destroy());
    socket.on("close", () => {
      if (controller !== socket) return;
      controller = undefined;
      if (!parked) stop();
    });
    readFrames(socket, (frame) => receive(socket, frame as HostRequest));
  });

  function signalChild(signal: NodeJS.Signals) {
    if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
    try {
      signalProcessGroup(child.pid, signal);
    } catch {
      child.kill(signal);
    }
  }

  const killChild = () => (bridge ? bridge.kill() : signalChild("SIGKILL"));

  function stop() {
    if (stopping) return;
    stopping = true;
    NodeTimers.clearTimeout(deadline);
    relay.close();
    const finish = () => {
      server.close();
      void removeHostDirectory(paths, nativeInode)
        .finally(() => lock.close())
        .then(
          () => controller?.end(JSON.stringify(stopReply) + "\n"),
          () => {
            // A replacement socket prevents cleanup. Still report why adoption was refused.
            if (typeof stopReply === "string") controller?.end(JSON.stringify(stopReply) + "\n");
            else controller?.destroy();
          },
        );
    };
    if (!child) return finish();
    // Claude's jobs can outlive it, and the session is free only once they are gone.
    if (bridge) void bridge.stopped.then(finish);
    else child.once("close", finish);
    signalChild("SIGTERM");
    NodeTimers.setTimeout(killChild, 2_000).unref();
  }

  const ownsNativeSocket = () =>
    nativeInode !== undefined && ownedSocket(paths.native)?.ino === nativeInode;

  function survivesRestart(controllerPid: number) {
    if (!Number.isSafeInteger(controllerPid) || controllerPid <= 0) return false;
    try {
      const group = (pid: number | "self") =>
        /^0::((?:\/[\w@:-][\w.@:-]*)+)\n?$/.exec(readCgroup(`/proc/${pid}/cgroup`))?.[1];
      const service = group(controllerPid);
      const host = group("self");
      // AgentScope sweeps per-server slices on boot. Only the durable scope survives.
      if (
        !service?.endsWith(".service") ||
        !host ||
        host.startsWith(service + "/") ||
        !/\/app-t3code-agents\.slice\/t3code-(?:codex|claude)-[0-9a-f]{8}\.scope$/.test(host)
      )
        return false;
      return ownsNativeSocket();
    } catch {
      return false;
    }
  }

  const handshake = (metadata: unknown) =>
    JSON.stringify({
      metadata,
      restartReservation: true,
      keepsRequests: true,
      launcherPid: config.claude ? undefined : child?.pid,
    }) + "\n";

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
      socket.write(handshake(null));
    });
  }

  // Replies carry no id, so nothing may overtake the one a drain still owes.
  const waiting: Array<() => void> = [];
  let draining = false;
  function receive(socket: NodeNet.Socket, command: HostRequest) {
    if (!draining) return handle(socket, command);
    // Ends the wait, so the reply it owes comes at once.
    if (command.type === "cancelRestart") relay.cancelRestart();
    waiting.push(() => receive(socket, command));
  }
  async function drainTools(socket: NodeNet.Socket, timeoutMs: number) {
    draining = true;
    const drained = await relay.drain(timeoutMs);
    draining = false;
    if (!stopping && !socket.writableEnded) socket.write(JSON.stringify(drained) + "\n");
    for (const next of waiting.splice(0)) next();
  }

  function handle(socket: NodeNet.Socket, command: HostRequest) {
    if (stopping || socket.writableEnded) return socket.destroy();
    if (command.type === "status") {
      return socket.end(JSON.stringify(!controller && !!parked && ownsNativeSocket()) + "\n");
    }
    if (command.type === "retire" && !controller && parked) {
      controller = socket.setTimeout(0);
      stopReply = true;
      return stop();
    }
    if (command.type === "start" && !controller && !child && command.nonce === config.nonce) {
      controller = socket.setTimeout(0);
      // Codex serves its own socket. Claude only has stdio, so the host serves one for it.
      if (claudeGroup) {
        if (!command.stdio) return stop();
        bridge = startClaudeBridge(command.stdio, paths.native, claudeGroup);
      }
      child = bridge?.child ?? spawnCodex(config, paths.native);
      child.on("error", stop);
      const ended = () => {
        child = undefined;
        stop();
      };
      if (bridge) void bridge.stopped.then(ended);
      else child.once("close", ended);
      ready(socket);
      return;
    }
    if (command.type === "adopt" && !controller && parked) {
      controller = socket.setTimeout(0);
      if (command.identity !== config.identity || !ownsNativeSocket()) {
        stopReply = command.identity !== config.identity ? "identity-changed" : "socket-changed";
        return stop();
      }
      NodeTimers.clearTimeout(deadline);
      socket.write(handshake(parked.metadata));
      parked = undefined;
      return;
    }
    if (controller !== socket || nativeInode === undefined) return socket.end("false\n");
    if (command.type === "close") {
      if (!parked) return stop();
      controller = undefined;
      return socket.end("true\n");
    }
    if (command.type === "cancelRestart") {
      relay.cancelRestart();
      return socket.write("true\n");
    }
    if (parked) return socket.write("false\n");
    switch (command.type) {
      case "reserveRestart": {
        const survives = survivesRestart(command.controllerPid);
        if (survives && command.waitMs) return void drainTools(socket, command.waitMs);
        return socket.write(JSON.stringify(survives && relay.reserveRestart()) + "\n");
      }
      case "register":
        try {
          return socket.write(JSON.stringify(relay.register(command.input)) + "\n");
        } catch {
          return socket.write("false\n");
        }
      case "unregister":
        relay.unregister(command.threadId);
        return socket.write("true\n");
      case "drainTools":
        return void drainTools(socket, command.timeoutMs);
      case "park":
        // The server still needs the controller while it prepares ordinary shutdown recovery.
        if (!("metadata" in command) || !ownsNativeSocket() || !relay.park())
          return socket.write("false\n");
        parked = { metadata: command.metadata };
        deadline = NodeTimers.setTimeout(stop, parkMs);
        return socket.write("true\n");
      default:
        return socket.destroy();
    }
  }

  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, stop);
  process.on("exit", () => {
    if (child) killChild();
  });
  server.on("error", stop);
  server.listen(paths.control, () => process.stdout.write(HOST_BOOT.ready));
}
