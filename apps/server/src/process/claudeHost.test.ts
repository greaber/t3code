// @effect-diagnostics nodeBuiltinImport:off -- Exercise the actual helper boundary with disposable Linux processes.
import * as NodeEvents from "node:events";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { vi } from "vite-plus/test";

import { leftoverProcesses, ownControlGroup, type ProcessRow, readLines } from "./claudeBridge.ts";
import { HostedClaude } from "./claudeHostClient.ts";
import { hasParkedCodexHost, openCodexHost, retireParkedCodexHost } from "./codexHostClient.ts";

// Prints what each stdin line asks for, so a test decides exactly what Claude says and when.
const cli = `
  const { spawn } = require("node:child_process");
  require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
    const { type, print = [], job, exit, request } = JSON.parse(line);
    if (type === "control_request") console.log(JSON.stringify({ type: "setup", request }));
    for (const item of print) console.log(JSON.stringify(item));
    if (job) {
      const child = spawn("sleep", ["600"], { detached: true, stdio: "ignore" });
      console.log(JSON.stringify({ type: "job", pid: child.pid }));
    }
    if (exit !== undefined) process.exit(exit);
  });
`;

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function fixture() {
  const stateDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-claude-host-"));
  const input = {
    stateDir,
    instanceId: "claudeAgent",
    sessionId: "session",
    binaryPath: "claude",
    args: [],
    env: { ACCOUNT: "one" },
    wrap: async (command: string, args: readonly string[]) => ({ command, args }),
  };
  const opened: HostedClaude[] = [];
  const errors: string[] = [];
  const connect = (
    host: ReturnType<typeof openCodexHost>,
    setup?: ConstructorParameters<typeof HostedClaude>[1]["setup"],
  ) => {
    const claude = new HostedClaude(host, {
      onStderr: (text) => errors.push(text),
      ...(setup === undefined ? {} : { setup }),
    });
    opened.push(claude);
    const lines: Array<{ type: string; [key: string]: unknown }> = [];
    readLines(claude.stdout, (line) => {
      const message = JSON.parse(line) as (typeof lines)[number];
      if (!claude.readsDetachMarker(message)) lines.push(message);
    });
    return {
      claude,
      lines,
      say: (message: object) => claude.stdin.write(JSON.stringify(message) + "\n"),
      line: (type: string) =>
        vi.waitFor(() => {
          const found = lines.find((message) => message.type === type);
          if (!found) throw new Error(`No ${type} yet`);
          return found;
        }),
    };
  };
  return {
    input,
    errors,
    start: (script = cli) =>
      connect(
        openCodexHost({
          ...input,
          adopt: false,
          stdio: {
            command: process.execPath,
            args: ["-e", script],
            cwd: stateDir,
            env: process.env,
          },
        }),
      ),
    async adopt() {
      const host = await openCodexHost({ ...input, adopt: true });
      const { setup } = host.metadata as { setup: HostedClaude["setup"] };
      return connect(Promise.resolve(host), setup);
    },
    parked: () => hasParkedCodexHost(stateDir, input.sessionId),
    async [Symbol.asyncDispose]() {
      for (const claude of opened) {
        if (claude.exitCode !== null || claude.signalCode !== null) continue;
        const exited = NodeEvents.EventEmitter.once(claude, "exit");
        claude.kill();
        await exited;
      }
      await retireParkedCodexHost(stateDir, input.sessionId);
      await NodeFSP.rm(stateDir, { recursive: true, force: true });
    },
  };
}

describe("what a Claude host may stop", () => {
  const agents = "0::/user.slice/app.slice/app-t3code-agents.slice";
  const own = "t3code-claude-0123abcd.scope";
  const row = (pid: number, ppid: number, group: number, started = String(pid)): ProcessRow => ({
    pid,
    ppid,
    group,
    started,
  });
  // An agent (100) runs this host (200) in its own scope, next to its shell (101).
  const agent = [row(100, 1, 100), row(101, 100, 101), row(200, 101, 200)];
  const pids = (input: Partial<Parameters<typeof leftoverProcesses>[0]>) =>
    leftoverProcesses({ table: agent, self: 200, claude: 300, tracked: [], scoped: [], ...input })
      .map(({ pid }) => pid)
      .sort((a, b) => a - b);

  it("empties only the exact scope created for it, never another agent's", () => {
    expect(ownControlGroup(`${agents}/${own}\n`, own)).toBe(`${agents.slice(3)}/${own}`);
    for (const [cgroup, unit] of [
      [`${agents}/t3code-claude-d7c2ecd2.scope\n`, own],
      [`${agents}/t3code-claude-d7c2ecd2.scope\n`, undefined],
      [`${agents}/t3code-claude-d7c2ecd2.scope\n`, ""],
      [`${agents}/x${own}\n`, own],
      [`${agents}/${own}/nested\n`, own],
      ["", own],
    ] as const)
      expect(ownControlGroup(cgroup, unit)).toBeUndefined();
    expect(pids({})).toEqual([]);
  });

  it("stops nothing if Claude never started", () => {
    const table = [...agent, row(400, 1, 0)];
    for (const claude of [undefined, 0, 1])
      expect(pids({ claude, table, tracked: [row(101, 100, 101)], scoped: [101] })).toEqual([]);
  });

  it("follows Claude's group, jobs and scope but not a pid or group that was reused", () => {
    const job = row(302, 300, 302);
    const table = [
      ...agent,
      row(301, 1, 300),
      row(302, 1, 302),
      row(303, 302, 302),
      row(304, 1, 304),
    ];
    expect(pids({ table, tracked: [job], scoped: [200, 304] })).toEqual([301, 302, 303, 304]);
    expect(pids({ table, tracked: [{ ...job, started: "earlier" }] })).toEqual([301]);
    expect(pids({ table: [...table, row(300, 1, 300)] })).toEqual([]);
  });
});

describe.runIf(HostProcess.Platform.defaultValue() === "linux")("Claude in a host", () => {
  it("hands every line to exactly one server and repeats the original setup", async () => {
    await using test = await fixture();
    const first = test.start();
    const setup = { subtype: "initialize", systemPrompt: "original", hooks: { Stop: ["first"] } };
    first.say({ type: "control_request", request_id: "1", request: setup });
    await first.line("setup");
    first.say({ type: "control_response", response: { request_id: "1" } });
    first.say({
      type: "user",
      print: [{ type: "control_response", response: { request_id: "1" } }, { type: "before" }],
    });
    await first.line("before");
    expect(await first.claude.detach(1)).toBe(true);
    const seen = first.lines.length;
    first.say({
      type: "user",
      print: [
        { type: "kept", text: 'a quoted "control_response"' },
        { type: "control_response", response: { request_id: "old" } },
        { type: "control_request", request_id: "2", request: { subtype: "can_use_tool" } },
        { type: "control_request", request_id: "3", request: { subtype: "elicitation" } },
      ],
    });
    expect(await first.claude.park({ setup: first.claude.setup })).toBe(true);
    // The old server's own shutdown must not reach the surviving process.
    const exited = NodeEvents.EventEmitter.once(first.claude, "exit");
    first.claude.kill();
    await exited;
    expect(first.lines).toHaveLength(seen);
    expect(await test.parked()).toBe(true);

    const second = await test.adopt();
    second.say({
      type: "control_request",
      request_id: "4",
      request: { subtype: "initialize", systemPrompt: "changed", hooks: { Stop: ["second"] } },
    });
    await second.line("setup");
    // Claude repeats its open permission requests itself. An answer belongs to the server that asked.
    expect(second.lines).toEqual([
      { type: "kept", text: 'a quoted "control_response"' },
      { type: "control_request", request_id: "3", request: { subtype: "elicitation" } },
      { type: "setup", request: { ...setup, hooks: { Stop: ["second"] } } },
    ]);
  });

  it("keeps reading when a request is unanswered or the handoff is abandoned", async () => {
    await using test = await fixture();
    const { claude, say, line } = test.start();
    const ask = { type: "control_request", request_id: "ask", request: { subtype: "elicitation" } };
    say({ type: "user", print: [ask] });
    await line("control_request");
    expect(await claude.detach(1)).toBe(false);
    say({ type: "control_response", response: { request_id: "ask" } });
    expect(await claude.detach(1)).toBe(true);
    say({ type: "user", print: [{ type: "later" }] });
    claude.reattach();
    await line("later");
    // A prompt still on its way to Claude would be lost.
    expect(await claude.detach(3)).toBe(false);
  });

  it("reports the exit only after jobs that left Claude's process group are gone", async () => {
    await using test = await fixture();
    const { claude, say, line } = test.start();
    say({ type: "user", job: true });
    const { pid } = (await line("job")) as { pid?: number };
    const exited = NodeEvents.EventEmitter.once(claude, "exit");
    claude.kill();
    await exited;
    expect(isAlive(pid ?? 0)).toBe(false);
    // The session is free again at once.
    const next = test.start();
    const ended = NodeEvents.EventEmitter.once(next.claude, "exit");
    next.say({ type: "user", print: [{ type: "last" }], exit: 3 });
    expect(await ended).toEqual([3, null]);
    expect(next.lines).toEqual([{ type: "last" }]);
  });

  it("delivers why Claude failed at once, even before the server attached", async () => {
    await using test = await fixture();
    const { claude } = test.start('process.stderr.write("cannot start"); process.exitCode = 7;');
    expect(await NodeEvents.EventEmitter.once(claude, "exit")).toEqual([7, null]);
    expect(test.errors.join("")).toContain("cannot start");
  });
});
