// @effect-diagnostics nodeBuiltinImport:off globalTimers:off -- Runs in the standalone host helper, without the CLI runtime.
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeTimersPromises from "node:timers/promises";

import { CLAUDE_GROUP_WATCH_SCRIPT } from "./claudeGroupWatch.ts";

export interface StdioCommand {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd?: string | undefined;
  readonly env: NodeJS.ProcessEnv;
}

// One tag character, then the raw line. Claude's lines can exceed the control protocol's frame limit.
export const BRIDGE = { attach: "a", detach: "d", exit: "x", line: "l", stderr: "e", end: "z" };

/** Scans only new data: one line can span many reads. */
export function readLines(stream: NodeJS.ReadableStream, receive: (line: string) => void) {
  let parts: string[] = [];
  stream.setEncoding("utf8");
  stream.on("data", (chunk: string) => {
    let start = 0;
    for (let end = chunk.indexOf("\n"); end !== -1; end = chunk.indexOf("\n", start)) {
      parts.push(chunk.slice(start, end));
      const line = parts.join("");
      parts = [];
      start = end + 1;
      receive(line);
    }
    if (start < chunk.length) parts.push(chunk.slice(start));
  });
}

export interface ControlFrame {
  readonly type: "control_request" | "control_response" | "control_cancel_request";
  readonly request_id?: string;
  readonly request?: { readonly subtype?: string; readonly [key: string]: unknown };
  readonly response?: { readonly request_id?: string };
}

/** A control frame, or undefined for conversation output, which can quote one. */
export function controlFrame(line: string): ControlFrame | undefined {
  if (!line.includes('"control_')) return;
  try {
    const frame = JSON.parse(line) as { readonly type?: unknown } | null;
    return typeof frame?.type === "string" && frame.type.startsWith("control_")
      ? (frame as ControlFrame)
      : undefined;
  } catch {
    return;
  }
}

// Claude lists its open permission and dialog requests again for the next server, and settles hooks itself.
const REPEATED_REQUESTS = new Set(["can_use_tool", "request_user_dialog", "hook_callback"]);

export function repeatsRequest(frame: ControlFrame) {
  return REPEATED_REQUESTS.has(frame.request?.subtype ?? "");
}

/** The part of a host's systemd scope that holds Claude and everything it starts. */
export interface ControlGroup {
  readonly add: (pid: number) => void;
  /** The kernel kills every member at once, so none can be missed or mistaken for another process. */
  readonly kill: () => void;
  readonly isEmpty: () => boolean;
}

/**
 * This process's control group, if it is the scope `unit` that AgentScope created for this launch
 * alone. A name that only looks right belongs to whoever started this host, such as an agent
 * running its own T3 server.
 */
export function ownScope(cgroup: string, unit: string | undefined): string | undefined {
  const group = /^0::(\/.+)\n?$/.exec(cgroup)?.[1];
  return unit && group?.endsWith(`/${unit}`) ? group : undefined;
}

/** Undefined without a scope of this host's own, or on a kernel without cgroup.kill (Linux 5.14). */
export function claimControlGroup(unit: string | undefined): ControlGroup | undefined {
  try {
    const scope = ownScope(NodeFS.readFileSync("/proc/self/cgroup", "utf8"), unit);
    if (!scope) return;
    const directory = `/sys/fs/cgroup${scope}/claude`;
    NodeFS.mkdirSync(directory);
    NodeFS.accessSync(`${directory}/cgroup.kill`, NodeFS.constants.W_OK);
    return {
      add: (pid) => NodeFS.writeFileSync(`${directory}/cgroup.procs`, String(pid)),
      kill: () => NodeFS.writeFileSync(`${directory}/cgroup.kill`, "1"),
      isEmpty: () =>
        /^populated 0$/m.test(NodeFS.readFileSync(`${directory}/cgroup.events`, "utf8")),
    };
  } catch {
    return;
  }
}

/** False if members outlast the wait, such as one stuck in a hung mount. */
async function emptyGroup(group: ControlGroup, waitMs: number) {
  group.kill();
  const deadline = AbortSignal.timeout(waitMs);
  for (let delay = 5; !group.isEmpty(); delay = Math.min(200, delay * 2)) {
    if (deadline.aborted) return false;
    await NodeTimersPromises.setTimeout(delay);
  }
  return true;
}

// A timer that lost its race must not keep the finished host running.
const pause = (ms: number) => NodeTimersPromises.setTimeout(ms, undefined, { ref: false });

const KEPT_LIMIT = 64 * 1024 * 1024;
const KEPT_STDERR_LIMIT = 16 * 1024;

/**
 * Runs Claude in `group` and serves its stdio on the host's native socket, so another server can
 * take over reading it.
 */
export function startClaudeBridge(
  config: StdioCommand,
  path: string,
  group: ControlGroup,
  jobsWaitMs = 10_000,
) {
  const cwd = config.cwd ?? ".";
  const child = NodeChildProcess.spawn(
    "/bin/sh",
    [
      "-c",
      CLAUDE_GROUP_WATCH_SCRIPT,
      "t3-claude",
      cwd.startsWith("/") ? cwd : `./${cwd}`,
      config.command,
      ...config.args,
    ],
    { env: config.env, stdio: ["pipe", "pipe", "pipe", "pipe", "pipe"], detached: true },
  );
  const [, , , , gate] = child.stdio;
  if (child.pid !== undefined && gate && "end" in gate) {
    gate.on("error", () => {});
    try {
      // Claude waits behind the gate, so nothing it starts can be outside the group.
      group.add(child.pid);
      gate.end("ready\n");
    } catch {
      child.kill("SIGKILL");
    }
  }

  let reader: NodeNet.Socket | undefined;
  let live = false;
  /** `only` is the server an entry is for, if another one must not get it. */
  const kept: Array<{ readonly frame: string; readonly only: NodeNet.Socket | undefined }> = [];
  let keptSize = 0;
  let keptStderr = "";
  const attached = Promise.withResolvers<void>();

  /** Only what was said while nobody read is kept. */
  const sendKept = () => {
    for (const { frame, only } of kept.splice(0)) if (!only || only === reader) send(frame);
    keptSize = 0;
  };
  const setFlow = (flow: "pause" | "resume") => {
    child.stdout[flow]();
    child.stderr[flow]();
  };
  const send = (frame: string) => {
    if (reader && !reader.write(frame + "\n")) setFlow("pause");
  };
  readLines(child.stdout, (line) => {
    if (live) return send(BRIDGE.line + line);
    const frame = controlFrame(line);
    // An answer belongs to the server that asked, and Claude repeats these requests to a new one.
    const own = frame !== undefined && (frame.type === "control_response" || repeatsRequest(frame));
    if (own && !reader) return;
    kept.push({ frame: BRIDGE.line + line, only: own ? reader : undefined });
    keptSize += line.length;
    if (keptSize > KEPT_LIMIT) child.stdout.pause();
  });
  child.stderr.setEncoding("utf8").on("data", (text: string) => {
    if (live) send(BRIDGE.stderr + JSON.stringify(text));
    else keptStderr = (keptStderr + text).slice(-KEPT_STDERR_LIMIT);
  });
  child.stdin.on("error", () => {});

  const server = NodeNet.createServer((socket) => {
    socket.on("error", () => socket.destroy());
    socket.on("drain", () => {
      if (reader === socket) setFlow("resume");
    });
    socket.on("close", () => {
      if (reader !== socket) return;
      reader = undefined;
      live = false;
      child.stderr.resume();
      if (keptSize <= KEPT_LIMIT) child.stdout.resume();
    });
    readLines(socket, (frame) => {
      const tag = frame[0];
      if (tag === BRIDGE.attach) {
        if (reader && reader !== socket) reader.destroy();
        reader = socket;
        live = true;
        attached.resolve();
        if (keptStderr) send(BRIDGE.stderr + JSON.stringify(keptStderr));
        keptStderr = "";
        sendKept();
        // Otherwise its own "drain" resumes Claude, once this server has read what was kept.
        if (!socket.writableNeedDrain) setFlow("resume");
        return;
      }
      if (tag === BRIDGE.line) return void child.stdin.write(frame.slice(1) + "\n");
      if (tag === BRIDGE.end) return void child.stdin.end();
      if (tag === BRIDGE.detach && reader === socket) {
        live = false;
        send(BRIDGE.detach);
      }
    });
  });
  server.on("error", () => child.kill("SIGKILL"));
  server.listen(path);

  // Claude is confirmed gone here. Its jobs, detached ones too, go with it.
  async function cleanUp(code: number | null, signal: NodeJS.Signals | null) {
    const emptied = await emptyGroup(group, jobsWaitMs).catch(() => false);
    // A job that outlasts the wait can hold the pipes open.
    const ended = [child.stdout, child.stderr].map((stream) =>
      stream.readableEnded ? undefined : NodeEvents.EventEmitter.once(stream, "end"),
    );
    await Promise.race([Promise.allSettled(ended), pause(500)]);
    // Claude can fail before its first server attaches, and its error says why.
    await Promise.race([attached.promise, pause(2_000)]);
    // Claude can end while a server has paused it, and its last words say how the turn went.
    sendKept();
    send(BRIDGE.exit + JSON.stringify({ code, signal, jobsLeft: !emptied }));
  }
  return {
    child,
    kill() {
      try {
        group.kill();
      } catch {
        child.kill("SIGKILL");
      }
    },
    /** Settles once Claude is gone and its jobs are too, or have outlasted the wait. */
    stopped: new Promise<void>((resolve) => {
      // Node also reports a failed kill this way, while Claude still runs.
      child.on("error", () => child.pid === undefined && resolve());
      child.once("exit", (code, signal) => {
        void cleanUp(code, signal)
          .catch(() => {})
          .then(resolve);
      });
    }).then(() => {
      reader?.end();
      server.close();
      for (const stream of child.stdio) stream?.destroy();
    }),
  };
}
