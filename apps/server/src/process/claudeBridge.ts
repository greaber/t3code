// @effect-diagnostics nodeBuiltinImport:off globalTimers:off -- Runs in the standalone host helper, without the CLI runtime.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeTimers from "node:timers";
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

const KEPT_LIMIT = 64 * 1024 * 1024;

export interface ProcessRow {
  readonly pid: number;
  readonly ppid: number;
  readonly group: number;
  /** With the pid, identifies one process. The kernel hands a pid out again after it exits. */
  readonly started: string;
}

function processRow(pid: number): ProcessRow | undefined {
  try {
    const stat = NodeFS.readFileSync(`/proc/${pid}/stat`, "utf8");
    // The command can hold spaces and parentheses.
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    if (fields[0] === "Z" || fields[0] === "X") return;
    return { pid, ppid: Number(fields[1]), group: Number(fields[2]), started: fields[19] ?? "" };
  } catch {
    return;
  }
}

const processTable = () =>
  NodeFS.readdirSync("/proc").flatMap((name) =>
    /^\d+$/.test(name) ? (processRow(Number(name)) ?? []) : [],
  );

/** Jobs Claude starts lead their own sessions, so its process group alone misses them. */
function descendants(root: number, table: readonly ProcessRow[]) {
  const children = Map.groupBy(table, (row) => row.ppid);
  const found: ProcessRow[] = [];
  const queue = [root];
  for (let pid = queue.pop(); pid !== undefined; pid = queue.pop()) {
    for (const row of children.get(pid) ?? []) {
      found.push(row);
      queue.push(row.pid);
    }
  }
  return found;
}

function cgroupPids(directory: string): number[] {
  try {
    const pids = NodeFS.readFileSync(`${directory}/cgroup.procs`, "utf8")
      .split("\n")
      .filter(Boolean);
    const nested = NodeFS.readdirSync(directory, { withFileTypes: true }).filter((entry) =>
      entry.isDirectory(),
    );
    return [
      ...pids.map(Number),
      ...nested.flatMap((entry) => cgroupPids(`${directory}/${entry.name}`)),
    ];
  } catch {
    return [];
  }
}

/**
 * The control group this host may empty, from /proc/self/cgroup. `unit` is the scope AgentScope
 * created for this launch alone. Any other scope belongs to whoever started this host, such as an
 * agent running its own T3 server, however its name looks.
 */
export function ownControlGroup(cgroup: string, unit: string | undefined): string | undefined {
  const group = /^0::(\/.+)\n?$/.exec(cgroup)?.[1];
  return unit && group?.endsWith(`/${unit}`) ? group : undefined;
}

/** What an exited Claude left running. Nothing else may be signalled. */
export function leftoverProcesses(input: {
  readonly table: readonly ProcessRow[];
  /** This host. */
  readonly self: number;
  /** Undefined if Claude never started. */
  readonly claude: number | undefined;
  /** Claude's descendants while it still ran. */
  readonly tracked: readonly ProcessRow[];
  /** Members of the control group from `ownControlGroup`. */
  readonly scoped: readonly number[];
}): readonly ProcessRow[] {
  const { table, self, claude, tracked, scoped } = input;
  if (claude === undefined || claude <= 1) return [];
  const started = new Map(tracked.map((row) => [row.pid, row.started]));
  // Its leader has exited, so a live process with that pid means another group took the number.
  const groupReused = table.some((row) => row.pid === claude);
  const members = new Set(scoped);
  const own = table.filter(
    (row) =>
      started.get(row.pid) === row.started ||
      (row.group === claude && !groupReused) ||
      members.has(row.pid),
  );
  // A job can have started more since it was tracked.
  const found = new Set([...own, ...own.flatMap((row) => descendants(row.pid, table))]);
  return [...found].filter((row) => row.pid > 1 && row.pid !== self);
}

async function stopLeftovers(
  claude: number | undefined,
  jobs: readonly ProcessRow[],
  unit: string | undefined,
) {
  const group = ownControlGroup(NodeFS.readFileSync("/proc/self/cgroup", "utf8"), unit);
  let tracked = jobs;
  for (let delay = 25; ; delay = Math.min(1_000, delay * 2)) {
    // Members first: one that exits before the table is read is then simply missing from it.
    const scoped = group ? cgroupPids(`/sys/fs/cgroup${group}`) : [];
    const left = leftoverProcesses({
      table: processTable(),
      self: process.pid,
      claude,
      tracked,
      scoped,
    });
    if (left.length === 0) return;
    // Killing a parent orphans its children, so remember them first.
    tracked = left;
    for (const row of left) {
      if (processRow(row.pid)?.started !== row.started) continue;
      try {
        process.kill(row.pid, "SIGKILL");
      } catch {}
    }
    await NodeTimersPromises.setTimeout(delay);
  }
}

/**
 * Runs Claude and serves its stdio on the host's native socket, so another server can take over
 * reading it. The child's "close" waits until every process Claude started is gone. `unit` is the
 * scope created for this host, if there is one.
 */
export function startClaudeBridge(config: StdioCommand, path: string, unit: string | undefined) {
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
  if (gate && "end" in gate) {
    gate.on("error", () => {});
    gate.end("ready\n");
  }

  let reader: NodeNet.Socket | undefined;
  let live = false;
  const kept: string[] = [];
  let keptSize = 0;
  const attached = Promise.withResolvers<void>();
  let tracked: ProcessRow[] = [];

  const send = (frame: string) => {
    if (reader && !reader.write(frame + "\n")) child.stdout.pause();
  };
  const deliver = (frame: string) => {
    if (live) return send(frame);
    kept.push(frame);
    keptSize += frame.length;
    if (keptSize > KEPT_LIMIT) child.stdout.pause();
  };
  readLines(child.stdout, (line) => {
    const frame = live ? undefined : controlFrame(line);
    // An answer belongs to the server that asked.
    if (frame?.type === "control_response" || (frame && repeatsRequest(frame))) return;
    deliver(BRIDGE.line + line);
  });
  child.stderr
    .setEncoding("utf8")
    .on("data", (text: string) => deliver(BRIDGE.stderr + JSON.stringify(text)));
  child.stdin.on("error", () => {});

  const server = NodeNet.createServer((socket) => {
    socket.on("error", () => socket.destroy());
    socket.on("drain", () => child.stdout.resume());
    socket.on("close", () => {
      if (reader !== socket) return;
      reader = undefined;
      live = false;
      child.stdout.resume();
    });
    readLines(socket, (frame) => {
      const tag = frame[0];
      if (tag === BRIDGE.attach) {
        if (reader && reader !== socket) reader.destroy();
        reader = socket;
        live = true;
        attached.resolve();
        for (const line of kept.splice(0)) send(line);
        keptSize = 0;
        return child.stdout.resume();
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

  child.once("error", () => server.close());
  child.once("exit", (code, signal) => {
    const drained = new Promise<void>((resolve) => {
      if (child.stdout.readableEnded) return resolve();
      child.stdout.once("end", resolve);
      // A process Claude left behind can hold the pipe open.
      NodeTimers.setTimeout(resolve, 500);
    });
    // Claude can fail before its first server attaches, and its error says why.
    const reported = Promise.race([attached.promise, NodeTimersPromises.setTimeout(2_000)]);
    void drained
      .then(() => stopLeftovers(child.pid, tracked, unit))
      .then(() => reported)
      .then(() => {
        send(BRIDGE.exit + JSON.stringify({ code, signal }));
        reader?.end();
        server.close();
        for (const stream of child.stdio) stream?.destroy();
      });
  });
  return {
    child,
    /** Call before signalling Claude. Its jobs lose their parent once it exits. */
    trackJobs() {
      if (child.pid && child.exitCode === null && child.signalCode === null)
        tracked = descendants(child.pid, processTable());
    },
  };
}
