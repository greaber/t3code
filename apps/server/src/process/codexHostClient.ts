// @effect-diagnostics nodeBuiltinImport:off globalTimers:off -- The same private protocol runs in the standalone Node helper.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeSea from "node:sea";
import * as NodeTimers from "node:timers";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeURL from "node:url";
import * as NodeZlib from "node:zlib";

import type { StdioCommand } from "./claudeBridge.ts";

// request_secret can wait an hour. Use the same budget while a tool is held across a restart.
export const T3_MCP_TOOL_TIMEOUT_SECONDS = 65 * 60;

interface Launch {
  binaryPath: string;
  args: readonly string[];
  env: NodeJS.ProcessEnv;
}

interface HostInput extends Launch {
  /** Hosts Claude, whose command comes with `start`. The other launch fields only identify it. */
  claude?: true;
  stateDir: string;
  sessionId: string;
  instanceId: string;
  adopt: boolean;
  wrap: (
    command: string,
    args: readonly string[],
  ) => Promise<{ command: string; args: readonly string[]; unit?: string | undefined }>;
}

interface Credential {
  endpoint: string;
  authorizationHeader: string;
}

export interface CodexHostConnection {
  /** Absent on older hosts. Used only to identify the running program. */
  readonly launcherPid?: number;
  readonly socketPath: string;
  readonly metadata: unknown;
  register(input: Credential & { threadId: string }): Promise<Credential>;
  unregister(threadId: string): Promise<void>;
  /**
   * Holds new T3 tool calls until the reservation is cancelled or the session is parked. A running
   * call refuses it, or gets `waitMs` to finish. A host from before that option refuses at once.
   */
  reserveRestart(waitMs?: number): Promise<boolean>;
  cancelRestart(): Promise<void>;
  park(metadata: unknown): Promise<boolean>;
  close(): Promise<void>;
}

export interface HostConnection extends CodexHostConnection {
  /**
   * Whether requests that Claude makes while nobody reads it still reach this server afterwards.
   * Hosts from 0.1.13-grant.36 drop them.
   */
  readonly keepsRequests: boolean;
  /** Holds new T3 tool calls and waits for running ones. Parking or a timeout ends the hold. */
  drainTools(timeoutMs: number): Promise<boolean>;
  /** The host has released this session, or is gone. */
  readonly closed: Promise<void>;
}

/** What a new host prints: it listens, or it has no systemd scope of its own to run Claude in. */
export const HOST_BOOT = { ready: "1", noScope: "0" };

export interface HostBootstrap extends Launch {
  claude?: true | undefined;
  /** The systemd scope created for this host alone. */
  scope?: string | undefined;
  key: string;
  identity: string;
  nonce: string;
}

export type HostRequest =
  | { type: "status" }
  | { type: "retire" }
  | { type: "start"; nonce: string; stdio?: StdioCommand | undefined }
  | { type: "adopt"; identity: string }
  | { type: "register"; input: Credential & { threadId: string } }
  | { type: "unregister"; threadId: string }
  | { type: "reserveRestart"; controllerPid: number; waitMs?: number | undefined }
  | { type: "cancelRestart" }
  | { type: "drainTools"; timeoutMs: number }
  | { type: "park"; metadata: unknown }
  | { type: "close" };

const digest = (data: unknown) =>
  NodeCrypto.createHash("sha256").update(JSON.stringify(data)).digest("hex");

export async function hostKey(stateDir: string, sessionId: string) {
  return digest([await NodeFS.promises.realpath(stateDir), sessionId]);
}

// Linux sockaddr_un has just 108 bytes, and the environment's state directory can exceed that.
function socketPaths(key: string) {
  const uid = process.geteuid?.();
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Shared with the standalone Node helper.
  if (process.platform !== "linux" || uid === undefined || !/^[a-f0-9]{64}$/.test(key)) {
    throw new Error("Invalid Codex host key or platform.");
  }
  const directory = `/tmp/t3-codex-${uid}-${key.slice(0, 40)}`;
  return { directory, control: `${directory}/control.sock`, native: `${directory}/codex.sock` };
}

function checkSocketRoot() {
  const tmp = NodeFS.lstatSync("/tmp");
  if (!tmp.isDirectory() || tmp.uid !== 0 || !(tmp.mode & 0o1000)) {
    throw new Error(failure.control);
  }
}

export function hostPaths(key: string) {
  checkSocketRoot();
  return socketPaths(key);
}

function privateDirectory(path: string) {
  const dir = NodeFS.lstatSync(path, { throwIfNoEntry: false });
  if (dir && (!dir.isDirectory() || dir.uid !== process.geteuid?.() || (dir.mode & 0o077) !== 0)) {
    throw new Error(failure.control);
  }
  return dir;
}

function inspectSocket(path: string) {
  const uid = process.geteuid?.();
  const entry = NodeFS.lstatSync(path, { throwIfNoEntry: false });
  if (!entry || entry.uid !== uid) return;
  let stat: NodeFS.Stats | undefined = entry;
  if (entry.isSymbolicLink() && path.endsWith("/codex.sock")) {
    // Codex 0.178 puts the actual socket in its own per-user daemon directory.
    const directory = `/tmp/codex-daemon-${uid}`;
    const target = NodeFS.readlinkSync(path);
    const parent = NodeFS.lstatSync(directory, { throwIfNoEntry: false });
    if (
      (parent && (!parent.isDirectory() || parent.uid !== uid || (parent.mode & 0o077) !== 0)) ||
      !target.startsWith(directory + "/") ||
      !/^[a-f0-9]{64}$/.test(target.slice(directory.length + 1))
    )
      return;
    stat = parent ? NodeFS.lstatSync(target, { throwIfNoEntry: false }) : undefined;
  }
  if (stat && (!stat.isSocket() || stat.uid !== uid)) return;
  return { entry, stat };
}

export function ownedSocket(path: string) {
  return inspectSocket(path)?.stat;
}

type HostPaths = ReturnType<typeof hostPaths>;

// Linux abstract addresses disappear with their last descriptor, including on SIGKILL.
// Only the owner touches the directory, from before mkdir through final cleanup.
export function lockHost(paths: HostPaths) {
  const lock = NodeNet.createServer((socket) => socket.destroy());
  return new Promise<NodeNet.Server | undefined>((resolve, reject) => {
    lock.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "EADDRINUSE") resolve(undefined);
      else reject(error);
    });
    lock.listen({ path: "\0" + paths.directory, exclusive: true }, () => resolve(lock));
  });
}

function socketIsLive(path: string) {
  return new Promise<boolean>((resolve, reject) => {
    const probe = NodeNet.createConnection(path);
    probe.setTimeout(5_000, () => probe.destroy(new Error("Codex host probe timed out.")));
    probe.once("error", (error: NodeJS.ErrnoException) => {
      // A listener may have removed its socket after the inode check.
      if (error.code === "ECONNREFUSED" || error.code === "ENOENT") resolve(false);
      // A listener exiting mid-connect can reset the probe. Only its owner may retry cleanup.
      else if (error.code === "ECONNRESET") resolve(true);
      else reject(error);
    });
    probe.once("connect", () => {
      probe.destroy();
      resolve(true);
    });
  });
}

export async function removeHostDirectory(paths: HostPaths, stoppingInode?: number) {
  const dir = privateDirectory(paths.directory);
  if (!dir) return;
  // The wrapper can exit first. Give only our own listener time to stop and
  // possibly unlink its socket before checking all remaining entries.
  if (stoppingInode !== undefined) {
    for (let delay = 15; delay <= 1_000; delay *= 2) {
      const native = ownedSocket(paths.native);
      if (!native) break;
      if (native.ino !== stoppingInode) throw new Error("Codex host socket changed.");
      if (!(await socketIsLive(paths.native))) break;
      await NodeTimersPromises.setTimeout(delay);
      if (privateDirectory(paths.directory)?.ino !== dir.ino)
        throw new Error("Codex host directory changed.");
    }
  }
  const stale = [];
  for (const name of NodeFS.readdirSync(paths.directory)) {
    const path = `${paths.directory}/${name}`;
    const file = (path === paths.control || path === paths.native) && inspectSocket(path);
    if (!file) throw new Error("Unexpected Codex host directory entry.");
    if (file.stat && (await socketIsLive(path)))
      throw new Error("Codex host socket is still live.");
    stale.push({ path, entry: file.entry });
  }
  if (privateDirectory(paths.directory)?.ino !== dir.ino)
    throw new Error("Codex host directory changed.");
  for (const { path, entry } of stale) {
    if (NodeFS.lstatSync(path).ino !== entry.ino) throw new Error("Codex host socket changed.");
    NodeFS.unlinkSync(path);
  }
  NodeFS.rmdirSync(paths.directory);
}

const frameLimit = 16 * 1024 * 1024;
const expandedLimit = 128 * 1024 * 1024;

// Hosts carry opaque JSON in both directions. Keep small and legacy snapshots
// unchanged, and leave room for both the park and the adoption envelopes.
function packSnapshot(metadata: unknown): unknown {
  const json = JSON.stringify(metadata);
  const bytes = Buffer.byteLength(json);
  if (bytes < 1024 * 1024) return metadata;
  if (bytes > expandedLimit) throw new Error("Codex snapshot exceeds expansion limit.");
  const compressed = NodeZlib.deflateRawSync(json, { level: 1 }).toString("base64");
  if (compressed.length > frameLimit - 1024) throw new Error("Codex snapshot exceeds frame limit.");
  return { codexSnapshotDeflate: compressed };
}

export function canParkCodexSnapshot(metadata: unknown) {
  try {
    packSnapshot(metadata);
    return true;
  } catch {
    return false;
  }
}

function unpackSnapshot(metadata: unknown): unknown {
  if (
    typeof metadata !== "object" ||
    metadata === null ||
    !("codexSnapshotDeflate" in metadata) ||
    typeof metadata.codexSnapshotDeflate !== "string"
  )
    return metadata;
  const bytes = NodeZlib.inflateRawSync(Buffer.from(metadata.codexSnapshotDeflate, "base64"), {
    maxOutputLength: expandedLimit,
  });
  return JSON.parse(bytes.toString("utf8"));
}

export function readFrames(socket: NodeNet.Socket, receive: (frame: unknown) => void) {
  let buffer = "";
  socket.setEncoding("utf8").on("data", (chunk: string) => {
    try {
      // Scan new data only. Searching the accumulated multi-day snapshot on
      // every read can consume the launcher's entire shutdown grace period.
      let start = 0;
      for (let end = chunk.indexOf("\n"); end !== -1; end = chunk.indexOf("\n", start)) {
        if (buffer.length + end - start > frameLimit) return socket.destroy();
        const frame: unknown = JSON.parse(buffer + chunk.slice(start, end));
        start = end + 1;
        buffer = "";
        receive(frame);
      }
      buffer += chunk.slice(start);
      if (buffer.length > frameLimit) return socket.destroy();
    } catch {
      socket.destroy();
    }
  });
  socket.on("error", () => socket.destroy());
}

/** Returns the systemd scope the host runs in, if it has one of its own. */
async function launch(input: HostInput, config: HostBootstrap) {
  const entry = import.meta.url.endsWith(".ts") ? "../bin.ts" : "./bin.mjs";
  const args = NodeSea.isSea() ? [] : [NodeURL.fileURLToPath(new URL(entry, import.meta.url))];
  const wrapped = await input.wrap(process.execPath, [...args, "__codex-host"]);
  if (config.claude && !wrapped.unit) throw new Error(failure.scope);
  const child = NodeChildProcess.spawn(wrapped.command, wrapped.args, {
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: "1",
      NODE_OPTIONS: undefined,
      WATCH_REPORT_DEPENDENCIES: undefined,
    },
    detached: true,
    stdio: ["pipe", "pipe", "ignore"],
  });
  // Only the helper we just spawned gets launch arguments and credentials. A pre-existing
  // socket (including a still-running old helper) can never satisfy this handshake.
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const failed = (reason?: unknown) => {
      if (settled) return;
      settled = true;
      NodeTimers.clearTimeout(timer);
      child.stdin.destroy();
      child.stdout.destroy();
      child.kill();
      child.unref();
      reject(new Error(reason === failure.scope ? failure.scope : failure.start));
    };
    const timer = NodeTimers.setTimeout(failed, 10_000);
    child.once("error", failed);
    child.once("exit", failed);
    child.stdin.on("error", failed);
    child.stdout.on("error", failed);
    child.stdout.once("data", (data: Buffer) => {
      if (settled) return;
      if (data.toString() === HOST_BOOT.noScope) return failed(failure.scope);
      if (data.toString() !== HOST_BOOT.ready) return failed();
      settled = true;
      NodeTimers.clearTimeout(timer);
      child.stdout.destroy();
      child.off("exit", failed);
      child.unref();
      resolve();
    });
    child.stdin.end(JSON.stringify({ ...config, scope: wrapped.unit }));
  });
  return wrapped.unit;
}

// The Claude SDK sets its version on its first query, often between Codex startup and
// adoption, and turning on Claude's own handoff must not change what identifies Codex.
// Strip both before applying explicit provider settings, never from the identity alone.
export function inheritedCodexEnvironment(host: NodeJS.ProcessEnv) {
  const { CLAUDE_AGENT_SDK_VERSION: _sdk, T3CODE_DURABLE_CLAUDE: _claude, ...environment } = host;
  return environment;
}

// Only fixed diagnostics can cross the adapter log boundary. Never relay arbitrary
// helper frames, launch arguments, paths or environment values.
const failure = {
  start: "Codex host failed to start or is already running",
  scope: "Codex host has no systemd scope of its own",
  control: "Codex host control socket missing or unsafe",
  disconnect: "Codex host disconnected",
  timeout: "Codex host timed out",
  identity: "Codex host launch settings changed",
  native: "Codex native socket changed or unavailable",
  refused: "Codex host refused the handshake",
  snapshot: "Codex host snapshot could not be decoded",
};

/** Claude can't be hosted here. Nothing was started. */
export const lacksHostScope = (cause: unknown) =>
  cause instanceof Error && cause.message === failure.scope;

export function describeConnectionFailure(cause: unknown) {
  const message = cause instanceof Error ? cause.message : undefined;
  return (
    Object.values(failure).find((reason) => reason === message) ??
    "Could not connect to the private Codex host"
  );
}

function connect(paths: HostPaths) {
  if (!privateDirectory(paths.directory) || !ownedSocket(paths.control)) {
    throw new Error(failure.control);
  }
  const socket = NodeNet.createConnection(paths.control);
  const pending: Array<{
    probe: boolean;
    resolve(value: unknown): void;
    reject(reason: Error): void;
  }> = [];
  let disconnected = new Error(failure.disconnect);
  socket.on("close", () => {
    for (const waiter of pending.splice(0)) waiter.reject(disconnected);
  });
  readFrames(socket, (frame) => {
    const waiter = pending.shift();
    if (!waiter) return socket.destroy();
    if (!waiter.probe && !pending.some((item) => !item.probe)) socket.setTimeout(0);
    waiter.resolve(frame);
  });
  socket.on("timeout", () => {
    disconnected = new Error(failure.timeout);
    socket.destroy();
  });
  const request = (command: HostRequest) =>
    new Promise<unknown>((resolve, reject) => {
      if (socket.destroyed) return reject(disconnected);
      const data = JSON.stringify(command);
      const probe = command.type === "reserveRestart" || command.type === "cancelRestart";
      pending.push({ probe, resolve, reject });
      if (!probe) socket.setTimeout(15_000);
      socket.write(data + "\n");
    });
  return {
    request,
    closed: new Promise<void>((resolve) => socket.once("close", () => resolve())),
    disconnect() {
      socket.destroy();
    },
  };
}

// Disconnecting the owner would stop Codex. Time out only the caller and leave the
// request in the FIFO so its late reply cannot satisfy a different command.
function restartProbe(reply: Promise<unknown>, waitMs = 0) {
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), 1_000 + waitMs);
    const finish = (value: unknown) => {
      clearTimeout(timer);
      resolve(value === true);
    };
    void reply.then(finish, () => finish(false));
  });
}

export async function hasParkedCodexHost(stateDir: string, sessionId: string): Promise<boolean> {
  try {
    const channel = connect(hostPaths(await hostKey(stateDir, sessionId)));
    try {
      return (await channel.request({ type: "status" })) === true;
    } finally {
      channel.disconnect();
    }
  } catch {
    return false;
  }
}

export async function retireParkedCodexHost(stateDir: string, sessionId: string): Promise<void> {
  const paths = socketPaths(await hostKey(stateDir, sessionId));
  const lock = await lockHost(paths);
  if (lock) {
    try {
      // Opted-out installations can have a nonstandard /tmp. No host ever needs to be
      // contacted or cleaned up when both the lock and the private directory are absent.
      if (!NodeFS.lstatSync(paths.directory, { throwIfNoEntry: false })) return;
      checkSocketRoot();
      await removeHostDirectory(paths);
    } finally {
      lock.close();
    }
    return;
  }
  checkSocketRoot();
  const channel = connect(paths);
  try {
    if ((await channel.request({ type: "retire" })) !== true) {
      throw new Error("Codex host is still controlled or unavailable.");
    }
  } finally {
    channel.disconnect();
  }
}

/** Session ids that have a host, live or stale. Reads two listings instead of probing every id. */
export async function hostedSessions(stateDir: string, sessionIds: readonly string[]) {
  const prefix = `t3-codex-${process.geteuid?.()}-`;
  const [directories, sockets, state] = await Promise.all([
    NodeFS.promises.readdir("/tmp"),
    // A lock outlives its directory if something cleans /tmp.
    NodeFS.promises.readFile("/proc/net/unix", "utf8"),
    NodeFS.promises.realpath(stateDir),
  ]);
  const hosts = new Set(directories.filter((name) => name.startsWith(prefix)));
  for (const [, name] of sockets.matchAll(/ @\/tmp\/(t3-codex-\d+-[a-f0-9]{40})$/gm))
    hosts.add(name!);
  if (hosts.size === 0) return [];
  return sessionIds.filter((id) => hosts.has(prefix + digest([state, id]).slice(0, 40)));
}

/** Connects to the parked host, or launches one and starts it at once. */
export async function openCodexHost(input: HostInput): Promise<HostConnection> {
  return (await prepareCodexHost(input)).start();
}

/** Launches a host, unless adopting one. It gives up by itself if `start` doesn't follow. */
export async function prepareCodexHost(input: HostInput): Promise<{
  readonly scope: string | undefined;
  readonly start: (stdio?: StdioCommand) => Promise<HostConnection>;
}> {
  const key = await hostKey(input.stateDir, input.sessionId);
  const paths = hostPaths(key);
  // These describe this invocation of systemd or the T3 launcher and change on restart.
  const {
    T3_SERVICE_LAUNCHER_CONTEXT: _context,
    SYSTEMD_EXEC_PID: _pid,
    INVOCATION_ID: _invocation,
    JOURNAL_STREAM: _journal,
    ...env
  } = input.env;
  const { binaryPath, args } = input;
  // fnm creates a fresh symlink on each shell probe. Only treat matching targets as
  // equivalent. All other provider variables still participate in the identity.
  const fnm = env.FNM_MULTISHELL_PATH;
  const target = fnm?.startsWith("/")
    ? await NodeFS.promises.realpath(fnm).catch(() => undefined)
    : undefined;
  const matchingEnvironment =
    fnm && target
      ? {
          ...env,
          FNM_MULTISHELL_PATH: target,
          PATH: env.PATH?.split(":")
            .map((part) =>
              part === fnm || part.startsWith(fnm + "/") ? target + part.slice(fnm.length) : part,
            )
            .join(":"),
        }
      : env;
  const identity = digest([
    key,
    input.instanceId,
    binaryPath,
    args,
    Object.keys(matchingEnvironment)
      .sort()
      .map((name) => [name, matchingEnvironment[name]]),
  ]);
  const nonce = NodeCrypto.randomUUID();
  const { claude } = input;
  const scope = input.adopt
    ? undefined
    : await launch(input, { key, identity, nonce, binaryPath, args, env, claude });
  return {
    scope,
    start: (stdio) =>
      connectHost(
        paths,
        input.adopt ? { type: "adopt", identity } : { type: "start", nonce, stdio },
      ),
  };
}

async function connectHost(paths: HostPaths, handshake: HostRequest): Promise<HostConnection> {
  const { request, disconnect, closed } = connect(paths);
  try {
    const response = await request(handshake);
    if (response === "identity-changed") throw new Error(failure.identity);
    if (response === "socket-changed") throw new Error(failure.native);
    if (typeof response !== "object" || response === null || !("metadata" in response))
      throw new Error(failure.refused);
    if (!ownedSocket(paths.native)) throw new Error(failure.native);
    let metadata: unknown;
    try {
      metadata = unpackSnapshot(response.metadata);
    } catch {
      throw new Error(failure.snapshot);
    }
    // Older helpers destroy the controller socket on an unknown command.
    const canReserve = "restartReservation" in response && response.restartReservation === true;
    const keepsRequests = "keepsRequests" in response && response.keepsRequests === true;
    let closing: Promise<void> | undefined;
    const close = () => (closing ??= request({ type: "close" }).then(disconnect, disconnect));
    let reserving: Promise<boolean> | undefined;
    let cancelling: Promise<boolean> | undefined;
    return {
      socketPath: paths.native,
      ...("launcherPid" in response &&
      typeof response.launcherPid === "number" &&
      Number.isSafeInteger(response.launcherPid) &&
      response.launcherPid > 0
        ? { launcherPid: response.launcherPid }
        : {}),
      metadata,
      keepsRequests,
      async register(input) {
        const result = await request({ type: "register", input });
        if (
          typeof result !== "object" ||
          result === null ||
          !("endpoint" in result) ||
          typeof result.endpoint !== "string" ||
          !("authorizationHeader" in result) ||
          typeof result.authorizationHeader !== "string"
        ) {
          throw new Error("Codex MCP registration failed.");
        }
        return { endpoint: result.endpoint, authorizationHeader: result.authorizationHeader };
      },
      async unregister(threadId) {
        if ((await request({ type: "unregister", threadId })) !== true)
          throw new Error("Codex MCP unregistration failed.");
      },
      async reserveRestart(waitMs) {
        if (!canReserve || closing || reserving || cancelling) return false;
        const command = { type: "reserveRestart", controllerPid: process.pid, waitMs } as const;
        const probe = restartProbe(request(command), waitMs);
        reserving = probe;
        if (!(await probe) || reserving !== probe || closing) return false;
        reserving = undefined;
        return true;
      },
      async cancelRestart() {
        if (!canReserve || closing) return;
        // Admission reopens before the coordinator cancels every attempted reserve.
        // Send even after a timeout, in order, and block new probes until acknowledged.
        reserving = undefined;
        if (!cancelling) {
          const reply = request({ type: "cancelRestart" }).then((result) => {
            if (result === true) cancelling = undefined;
            return result;
          });
          cancelling = restartProbe(reply);
        }
        if (!(await cancelling)) throw new Error("Codex restart cancellation failed.");
      },
      closed,
      async drainTools(timeoutMs) {
        return (await request({ type: "drainTools", timeoutMs })) === true;
      },
      async park(metadata) {
        try {
          return (await request({ type: "park", metadata: packSnapshot(metadata) })) === true;
        } catch {
          await close();
          return false;
        }
      },
      close,
    };
  } catch (error) {
    disconnect();
    throw error;
  }
}
