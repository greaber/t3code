// @effect-diagnostics nodeBuiltinImport:off globalTimers:off -- The same private protocol runs in the standalone Node helper.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeSea from "node:sea";
import * as NodeTimers from "node:timers";
import * as NodeURL from "node:url";

interface Launch {
  binaryPath: string;
  args: readonly string[];
  env: NodeJS.ProcessEnv;
}

interface HostInput extends Launch {
  stateDir: string;
  sessionId: string;
  instanceId: string;
  adopt: boolean;
  wrap: (
    command: string,
    args: readonly string[],
  ) => Promise<{ command: string; args: readonly string[] }>;
}

interface Credential {
  endpoint: string;
  authorizationHeader: string;
}

export interface CodexHostConnection {
  readonly socketPath: string;
  readonly metadata: unknown;
  register(input: Credential & { threadId: string }): Promise<Credential>;
  unregister(threadId: string): Promise<void>;
  park(metadata: unknown): Promise<boolean>;
  close(): Promise<void>;
}

export interface HostBootstrap extends Launch {
  key: string;
  identity: string;
  nonce: string;
}

export type HostRequest =
  | { type: "status" }
  | { type: "start"; nonce: string }
  | { type: "adopt"; identity: string }
  | { type: "register"; input: Credential & { threadId: string } }
  | { type: "unregister"; threadId: string }
  | { type: "park"; metadata: unknown }
  | { type: "close" };

const digest = (data: unknown) =>
  NodeCrypto.createHash("sha256").update(JSON.stringify(data)).digest("hex");

async function hostKey(stateDir: string, sessionId: string) {
  return digest([await NodeFS.promises.realpath(stateDir), sessionId]);
}

// Linux sockaddr_un has just 108 bytes, and the environment's state directory can exceed that.
export function hostPaths(key: string) {
  const uid = process.geteuid?.();
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Shared with the standalone Node helper.
  if (process.platform !== "linux" || uid === undefined || !/^[a-f0-9]{64}$/.test(key)) {
    throw new Error("Invalid Codex host key or platform.");
  }
  const tmp = NodeFS.lstatSync("/tmp");
  if (!tmp.isDirectory() || tmp.uid !== 0 || !(tmp.mode & 0o1000)) {
    throw new Error("Unsafe Codex host socket root.");
  }
  const directory = `/tmp/t3-codex-${uid}-${key.slice(0, 40)}`;
  return { directory, control: `${directory}/control.sock`, native: `${directory}/codex.sock` };
}

export function ownedSocket(path: string) {
  const uid = process.geteuid?.();
  let stat = NodeFS.lstatSync(path, { throwIfNoEntry: false });
  if (stat?.isSymbolicLink() && stat.uid === uid && path.endsWith("/codex.sock")) {
    // Codex 0.178 puts the actual socket in its own per-user daemon directory.
    const directory = `/tmp/codex-daemon-${uid}`;
    const target = NodeFS.readlinkSync(path);
    const parent = NodeFS.lstatSync(directory, { throwIfNoEntry: false });
    if (
      !parent?.isDirectory() ||
      parent.uid !== uid ||
      (parent.mode & 0o077) !== 0 ||
      !target.startsWith(directory + "/") ||
      !/^[a-f0-9]{64}$/.test(target.slice(directory.length + 1))
    )
      return;
    stat = NodeFS.lstatSync(target, { throwIfNoEntry: false });
  }
  return stat?.isSocket() && stat.uid === uid ? stat : undefined;
}

// A frame carries a single command or response, including the parked session snapshot.
export function readFrames(socket: NodeNet.Socket, receive: (frame: unknown) => void) {
  let buffer = "";
  socket.setEncoding("utf8").on("data", (chunk: string) => {
    try {
      buffer += chunk;
      if (buffer.length > 16 * 1024 * 1024) return socket.destroy();
      for (let end = buffer.indexOf("\n"); end !== -1; end = buffer.indexOf("\n")) {
        const frame: unknown = JSON.parse(buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
        receive(frame);
      }
    } catch {
      socket.destroy();
    }
  });
  socket.on("error", () => socket.destroy());
}

async function launch(input: HostInput, config: HostBootstrap) {
  const entry = import.meta.url.endsWith(".ts") ? "../bin.ts" : "./bin.mjs";
  const args = NodeSea.isSea() ? [] : [NodeURL.fileURLToPath(new URL(entry, import.meta.url))];
  const wrapped = await input.wrap(process.execPath, [...args, "__codex-host"]);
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
    const failed = () => {
      if (settled) return;
      settled = true;
      NodeTimers.clearTimeout(timer);
      child.stdin.destroy();
      child.stdout.destroy();
      child.kill();
      child.unref();
      reject(new Error("Codex host failed to start or is already running."));
    };
    const timer = NodeTimers.setTimeout(failed, 10_000);
    child.once("error", failed);
    child.once("exit", failed);
    child.stdin.on("error", failed);
    child.stdout.on("error", failed);
    child.stdout.once("data", (data: Buffer) => {
      if (settled || data.toString() !== "1") return failed();
      settled = true;
      NodeTimers.clearTimeout(timer);
      child.stdout.destroy();
      child.off("exit", failed);
      child.unref();
      resolve();
    });
    child.stdin.end(JSON.stringify(config));
  });
}

function connect(paths: ReturnType<typeof hostPaths>) {
  const dir = NodeFS.lstatSync(paths.directory);
  if (
    !dir.isDirectory() ||
    dir.uid !== process.geteuid?.() ||
    (dir.mode & 0o077) !== 0 ||
    !ownedSocket(paths.control)
  ) {
    throw new Error("Unsafe Codex host socket.");
  }
  const socket = NodeNet.createConnection(paths.control);
  const pending: Array<{ resolve(value: unknown): void; reject(reason: Error): void }> = [];
  const disconnected = new Error("Codex host disconnected.");
  socket.on("close", () => {
    for (const waiter of pending.splice(0)) waiter.reject(disconnected);
  });
  readFrames(socket, (frame) => {
    const waiter = pending.shift();
    if (!waiter) return socket.destroy();
    if (!pending.length) socket.setTimeout(0);
    waiter.resolve(frame);
  });
  socket.on("timeout", () => socket.destroy());
  const request = (command: HostRequest) =>
    new Promise<unknown>((resolve, reject) => {
      if (socket.destroyed) return reject(disconnected);
      const data = JSON.stringify(command);
      pending.push({ resolve, reject });
      socket.setTimeout(15_000);
      socket.write(data + "\n");
    });
  return {
    request,
    disconnect() {
      socket.destroy();
    },
  };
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

export async function openCodexHost(input: HostInput): Promise<CodexHostConnection> {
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
  const identity = digest([
    key,
    input.instanceId,
    binaryPath,
    args,
    Object.keys(env)
      .sort()
      .map((name) => [name, env[name]]),
  ]);
  const nonce = NodeCrypto.randomUUID();
  if (!input.adopt) await launch(input, { key, identity, nonce, binaryPath, args, env });
  const { request, disconnect } = connect(paths);
  try {
    const response = await request(
      input.adopt ? { type: "adopt", identity } : { type: "start", nonce },
    );
    if (
      typeof response !== "object" ||
      response === null ||
      !("metadata" in response) ||
      !ownedSocket(paths.native)
    ) {
      throw new Error("Codex host unavailable or incompatible.");
    }
    let closing: Promise<void> | undefined;
    const close = () => (closing ??= request({ type: "close" }).then(disconnect, disconnect));
    return {
      socketPath: paths.native,
      metadata: response.metadata,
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
      async park(metadata) {
        try {
          if ((await request({ type: "park", metadata })) === true) return true;
        } catch {
          // A failed handoff must release the current controller too.
        }
        await close();
        return false;
      },
      close,
    };
  } catch (error) {
    disconnect();
    throw error;
  }
}
