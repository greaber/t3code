// @effect-diagnostics nodeBuiltinImport:off -- Exercise the actual helper boundary with disposable Linux processes.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeEvents from "node:events";
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { vi } from "vite-plus/test";

import { type ControlGroup, ownScope, readLines, startClaudeBridge } from "./claudeBridge.ts";
import { HostedClaude } from "./claudeHostClient.ts";
import {
  hostedSessions,
  hostKey,
  hostPaths,
  type HostConnection,
  inheritedCodexEnvironment,
  lockHost,
  prepareCodexHost,
  retireParkedCodexHost,
} from "./codexHostClient.ts";

const linux = HostProcess.Platform.defaultValue() === "linux";

// Prints what each stdin line asks for, so a test decides exactly what Claude says and when.
const cli = `
  const { spawn } = require("node:child_process");
  require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
    const { type, print = [], error, job, exit, request } = JSON.parse(line);
    if (type === "control_request") console.log(JSON.stringify({ type: "setup", request }));
    for (const item of print) console.log(JSON.stringify(item));
    if (error) console.error(error);
    if (job) {
      const child = spawn("sleep", ["600"], { detached: true, stdio: "ignore" });
      console.log(JSON.stringify({ type: "job", pid: child.pid }));
    }
    if (exit !== undefined) process.exit(exit);
  }).on("close", () => process.exit(0));
`;

/** Stands in for the kernel's group: nothing here signals a process. */
function fakeGroup(onKill = () => {}) {
  const group = { members: 0, kills: 0, broken: false };
  return Object.assign(group, {
    add: () => void group.members++,
    kill: () => {
      group.kills++;
      onKill();
      if (group.broken) throw new Error("The control group cannot be written");
    },
    isEmpty: () => group.members === 0,
  }) satisfies ControlGroup;
}

async function fixture(group = fakeGroup(() => (group.members = 0)), script = cli, waitMs = 100) {
  const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-claude-bridge-"));
  const socketPath = NodePath.join(directory, "claude.sock");
  const bridge = startClaudeBridge(
    { command: process.execPath, args: ["-e", script], cwd: directory, env: process.env },
    socketPath,
    group,
    waitMs,
  );
  let parked: unknown;
  const errors: string[] = [];
  /** The control side of a host, without the host. */
  const connect = (setup?: HostedClaude["setup"]) => {
    const released = Promise.withResolvers<void>();
    void bridge.stopped.then(released.resolve);
    const claude = new HostedClaude(
      Promise.resolve({
        socketPath,
        keepsRequests: true,
        closed: released.promise,
        park: async (metadata: unknown) => ((parked = metadata), true),
        // The old server gives up a parked Claude, or ends its own.
        close: async () => released.resolve(),
      } as unknown as HostConnection),
      { onStderr: (text) => errors.push(text), ...(setup === undefined ? {} : { setup }) },
    );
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
    bridge,
    group,
    socketPath,
    errors,
    connect,
    adopt: () => connect((parked as { setup: HostedClaude["setup"] }).setup),
    async [Symbol.asyncDispose]() {
      // Ends the fixture's own script, which exits with its input.
      const { child } = bridge;
      child.stdin?.end();
      child.stdout?.resume();
      await bridge.stopped;
      await NodeFSP.rm(directory, { recursive: true, force: true });
    },
  };
}

describe.runIf(linux)("Claude's stdio bridge", () => {
  it("hands every line to exactly one server and repeats the original setup", async () => {
    await using test = await fixture();
    const first = test.connect();
    const setup = { subtype: "initialize", systemPrompt: "original", hooks: { Stop: ["first"] } };
    first.say({ type: "control_request", request_id: "1", request: setup });
    await first.line("setup");
    first.say({
      type: "user",
      print: [{ type: "control_response", response: { request_id: "1" } }, { type: "before" }],
    });
    await first.line("before");
    expect(await first.claude.detach(1)).toBe(true);
    const seen = first.lines.length;
    // Whatever makes Claude speak now, it isn't the first server.
    const speak = {
      type: "user",
      print: [
        { type: "kept", text: 'a quoted "control_response"' },
        { type: "control_response", response: { request_id: "old" } },
        { type: "control_request", request_id: "2", request: { subtype: "can_use_tool" } },
        { type: "control_request", request_id: "3", request: { subtype: "elicitation" } },
      ],
    };
    test.bridge.child.stdin?.write(JSON.stringify(speak) + "\n");
    expect(await first.claude.park({ setup: first.claude.setup })).toBe(true);
    // The old server's own shutdown must not reach the surviving process.
    const exited = NodeEvents.EventEmitter.once(first.claude, "exit");
    first.claude.kill();
    await exited;
    expect(first.lines).toHaveLength(seen);
    expect(test.group.kills).toBe(0);

    const second = test.adopt();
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
    const { claude, say, line } = test.connect();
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

  it.each(["the same server", "the next one"])(
    "keeps what Claude asks while nobody reads it for %s",
    async (reader) => {
      await using test = await fixture();
      const first = test.connect();
      const { claude } = first;
      first.say({ type: "user", print: [{ type: "ready" }] });
      await first.line("ready");
      // Its last message is still on the way here, so nobody may take it for paused yet.
      claude.stdout.pause();
      const reservation = claude.detach(1);
      await vi.waitFor(() => expect(claude.stdout.readableLength).toBeGreaterThan(0));
      expect(claude.paused).toBe(false);
      const shutdown = claude.detach(1);
      claude.stdout.resume();
      expect([await reservation, await shutdown]).toEqual([true, true]);
      expect(claude.paused).toBe(true);
      const requests = ["can_use_tool", "hook_callback", "request_user_dialog"].map((subtype) => ({
        type: "control_request",
        request_id: subtype,
        request: { subtype },
      }));
      const { stdin, stdout } = test.bridge.child;
      const printed = new Promise<void>((resolve) =>
        stdout!.on("data", (text) => String(text).includes('"later"') && resolve()),
      );
      stdin?.write(
        JSON.stringify({ type: "user", print: [...requests, { type: "later" }] }) + "\n",
      );
      await printed;
      expect(first.lines).toEqual([{ type: "ready" }]);
      if (reader === "the same server") {
        // Claude would not ask a server it already knows again, and waits for the answers.
        claude.reattach();
        expect(await claude.park({ setup: {} })).toBe(false);
        await first.line("later");
        expect(first.lines).toEqual([{ type: "ready" }, ...requests, { type: "later" }]);

        expect(await claude.detach(1)).toBe(true);
        expect(claude.settled(1)).toBe(true);
        // The next server would never know that this one asked for another model.
        const request = { subtype: "set_model" };
        first.say({ type: "control_request", request_id: "model", request });
        await vi.waitFor(() => expect(claude.settled(1)).toBe(false));
      } else {
        expect(await claude.park({ setup: {} })).toBe(true);
        const second = test.adopt();
        await second.line("later");
        expect(second.lines).toEqual([{ type: "later" }]);
      }
    },
  );

  it("still tells a server that paused it what Claude said before it ended", async () => {
    await using test = await fixture();
    const first = test.connect();
    first.say({ type: "user", print: [{ type: "ready" }] });
    await first.line("ready");
    expect(await first.claude.detach(1)).toBe(true);
    const exited = NodeEvents.EventEmitter.once(first.claude, "exit");
    const last = { type: "user", print: [{ type: "result" }], error: "no space left", exit: 3 };
    test.bridge.child.stdin?.write(JSON.stringify(last) + "\n");
    expect(await exited).toEqual([3, null]);
    expect(first.lines).toEqual([{ type: "ready" }, { type: "result" }]);
    expect(test.errors).toEqual(["no space left\n"]);
  });

  it("holds what a server writes while it hands Claude over", async () => {
    await using test = await fixture();
    const first = test.connect();
    const says = (type: string) => ({ type: "user", print: [{ type }] });
    first.say(says("ready"));
    await first.line("ready");
    expect(await first.claude.detach(1)).toBe(true);
    // The saved session knows neither, so Claude has to stay for the first.
    first.say(says("late"));
    expect(await first.claude.park({})).toBe(false);
    first.claude.reattach();
    await first.line("late");
    expect(await first.claude.detach(2)).toBe(true);
    // Claude asks the next server again.
    first.say({
      type: "control_response",
      response: { request_id: "ask" },
      print: [{ type: "answered" }],
    });
    expect(await first.claude.park({ setup: {} })).toBe(true);
    const second = test.adopt();
    second.say(says("next"));
    await second.line("next");
    expect(second.lines).toEqual([{ type: "next" }]);
  });

  it.each(["stdout", "stderr"])("keeps a slow server's backlog of %s in its pipe", async (name) => {
    // Far more than a socket and a pipe hold.
    const flood = `const line = "x".repeat(1024);
      for (let i = 0; i < 20_000; i++) process.${name}.write(line + "\\n");
      process.stdin.resume().on("end", () => process.exit(0));`;
    await using test = await fixture(undefined, flood);
    const { stdout, stderr } = test.bridge.child;
    await vi.waitFor(() => expect(stdout?.readableFlowing).toBe(true));
    const slow = NodeNet.createConnection(test.socketPath);
    slow.pause().write("a\n");
    await vi.waitFor(() => expect([stdout?.isPaused(), stderr?.isPaused()]).toEqual([true, true]));
    // Attaching again must not start the flood either.
    slow.write("a\n");
    slow.write("l{}\n");
    await vi.waitFor(() => expect(test.bridge.child.stdin?.writableLength).toBe(0));
    expect([stdout?.isPaused(), stderr?.isPaused()]).toEqual([true, true]);
    slow.resume();
    await vi.waitFor(() =>
      expect([stdout?.isPaused(), stderr?.isPaused()]).toEqual([false, false]),
    );
    slow.destroy();
  });

  it("reports the exit once the jobs are gone, and still ends when they or the group resist", async () => {
    // Claude ends by itself and leaves a job behind.
    const ends = { type: "user", print: [{ type: "last" }], exit: 3 };
    {
      await using test = await fixture();
      const { claude, say, lines } = test.connect();
      const exited = NodeEvents.EventEmitter.once(claude, "exit");
      say(ends);
      expect(await exited).toEqual([3, null]);
      expect(lines).toEqual([{ type: "last" }]);
      expect([test.group.kills, claude.leftJobs]).toEqual([1, false]);
    }
    for (const stuck of [fakeGroup(), Object.assign(fakeGroup(), { broken: true })]) {
      await using test = await fixture(stuck);
      const { claude, say } = test.connect();
      const exited = NodeEvents.EventEmitter.once(claude, "exit");
      say(ends);
      expect(await exited).toEqual([3, null]);
      expect(claude.leftJobs).toBe(true);
    }
  });

  it("holds the session while Claude itself is not confirmed gone", async () => {
    await using test = await fixture();
    let stopped = false;
    void test.bridge.stopped.then(() => (stopped = true));
    // A kill that Claude survives, as one stuck in the kernel would.
    test.bridge.kill();
    test.bridge.child.emit("error", new Error("kill EPERM"));
    expect(test.group.isEmpty()).toBe(true);
    await NodeEvents.EventEmitter.once(NodeNet.createConnection(test.socketPath), "connect");
    expect(stopped).toBe(false);
  });

  it("delivers why Claude failed at once, but only the end of a long error", async () => {
    const fails = `process.stderr.write("x".repeat(100_000) + "cannot start", () => process.exit(7));`;
    await using test = await fixture(undefined, fails);
    await NodeEvents.EventEmitter.once(test.bridge.child, "exit");
    const { claude } = test.connect();
    expect(await NodeEvents.EventEmitter.once(claude, "exit")).toEqual([7, null]);
    const error = test.errors.join("");
    expect(error.endsWith("cannot start")).toBe(true);
    expect(error.length).toBeLessThan(20_000);
  });

  it("waits for the rest of an error that arrives after the exit", async () => {
    const fails = `process.stdin.once("data", () => {
      require("node:child_process").spawn("sh", ["-c", "sleep 0.2; echo too late >&2"], {
        stdio: ["ignore", "ignore", "inherit"],
      });
      process.exit(7);
    });`;
    await using test = await fixture(undefined, fails);
    const { claude, say } = test.connect();
    const exited = NodeEvents.EventEmitter.once(claude, "exit");
    say({ type: "user" });
    expect(await exited).toEqual([7, null]);
    expect(test.errors.join("")).toBe("too late\n");
  });
});

it("takes only the exact scope created for this launch, never another agent's", () => {
  const agents = "0::/user.slice/app.slice/app-t3code-agents.slice";
  const own = "t3code-claude-0123abcd.scope";
  expect(ownScope(`${agents}/${own}\n`, own)).toBe(`${agents.slice(3)}/${own}`);
  for (const [cgroup, unit] of [
    [`${agents}/t3code-claude-d7c2ecd2.scope\n`, own],
    [`${agents}/t3code-claude-d7c2ecd2.scope\n`, undefined],
    [`${agents}/t3code-claude-d7c2ecd2.scope\n`, ""],
    [`${agents}/x${own}\n`, own],
    [`${agents}/${own}/nested\n`, own],
    ["", own],
  ] as const)
    expect(ownScope(cgroup, unit)).toBeUndefined();
});

async function hostFixture(scoped: boolean, parkMs?: number) {
  const stateDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-claude-host-"));
  const unit = `t3-claude-host-test-${NodeCrypto.randomBytes(4).toString("hex")}.scope`;
  const input = {
    stateDir,
    instanceId: "claudeAgent",
    sessionId: "session",
    binaryPath: "claude",
    args: ["settings"],
    env: { ACCOUNT: "one" },
    claude: true as const,
    adopt: false,
    // Its own limited scope, whatever this test runs in.
    wrap: async (command: string, launch: readonly string[]) => {
      const helper = JSON.stringify(new URL("./codexHost.ts", import.meta.url).href);
      const args =
        parkMs === undefined
          ? launch
          : [
              "--input-type=module",
              "-e",
              `import { runCodexHost } from ${helper}; await runCodexHost(${parkMs});`,
            ];
      return scoped
        ? {
            command: "systemd-run",
            args: "--user --scope --quiet --collect -p Delegate=yes -p TasksMax=64 -p MemoryMax=1G -p RuntimeMaxSec=60"
              .split(" ")
              .concat(`--unit=${unit}`, "--", command, args),
            unit,
          }
        : { command, args };
    },
  };
  const stdio = { command: process.execPath, args: ["-e", cli], cwd: stateDir, env: process.env };
  return {
    input,
    stdio,
    async [Symbol.asyncDispose]() {
      await vi.waitFor(() => retireParkedCodexHost(stateDir, input.sessionId), { timeout: 5_000 });
      await NodeFSP.rm(stateDir, { recursive: true, force: true });
    },
  };
}

it("leaves Codex hosts as they are when Claude's own setting is switched", () => {
  const environment = { HOME: "/home", T3CODE_DURABLE_CODEX: "1" };
  for (const value of ["0", "1"])
    expect(inheritedCodexEnvironment({ ...environment, T3CODE_DURABLE_CLAUDE: value })).toEqual(
      inheritedCodexEnvironment(environment),
    );
});

describe.runIf(linux)("a Claude host", () => {
  it("starts nothing without a systemd scope of its own", async () => {
    await using test = await hostFixture(false);
    await expect(prepareCodexHost(test.input)).rejects.toThrow("no systemd scope");
  });

  it("finds sessions with a host by its directory or its lock, and no others", async () => {
    await using test = await hostFixture(false);
    const { stateDir } = test.input;
    const paths = hostPaths(await hostKey(stateDir, "locked"));
    const lock = await lockHost(paths);
    const stale = hostPaths(await hostKey(stateDir, "stale")).directory;
    await NodeFSP.mkdir(stale, { mode: 0o700 });
    try {
      expect(await hostedSessions(stateDir, ["none", "locked", "stale"])).toEqual([
        "locked",
        "stale",
      ]);
    } finally {
      lock?.close();
      await NodeFSP.rmdir(stale);
    }
  });
});

const hasUserScopes =
  linux &&
  NodeChildProcess.spawnSync("systemd-run", ["--user", "--scope", "--quiet", "--", "true"])
    .status === 0;

describe.runIf(hasUserScopes)("a Claude host in its own scope", () => {
  it("answers in order around a drain, and takes a detached job with it when it ends", async () => {
    await using test = await hostFixture(true);
    const host = await (await prepareCodexHost(test.input)).start(test.stdio);
    const claude = new HostedClaude(Promise.resolve(host), { onStderr: () => {} });
    const job = Promise.withResolvers<number>();
    readLines(claude.stdout, (line) => job.resolve((JSON.parse(line) as { pid: number }).pid));
    claude.stdin.write(JSON.stringify({ type: "user", job: true }) + "\n");
    const pid = await job.promise;
    const target = {
      threadId: "thread",
      endpoint: "http://127.0.0.1:1/mcp",
      authorizationHeader: "Bearer server",
    };
    // The hold refuses a new target. Swapped replies would fail the drain instead.
    const drained = host.drainTools(2_000);
    const registered = expect(host.register(target)).rejects.toThrow("registration failed");
    // A second session can't take the same host.
    await expect(prepareCodexHost(test.input)).rejects.toThrow("already running");
    expect(await drained).toBe(true);
    await registered;

    const exited = NodeEvents.EventEmitter.once(claude, "exit");
    claude.stdin.write(JSON.stringify({ type: "user", exit: 3 }) + "\n");
    expect(await exited).toEqual([3, null]);
    // A dead job keeps its pid until something reaps it, which a loaded machine does late.
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow("ESRCH"), 10_000);
    expect(claude.leftJobs).toBe(false);
  });

  it("outlives a force stop of Claude's group, to report it and free the session", async () => {
    await using test = await hostFixture(true);
    const host = await (await prepareCodexHost(test.input)).start(test.stdio);
    const claude = new HostedClaude(Promise.resolve(host), { onStderr: () => {} });
    const job = Promise.withResolvers<number>();
    readLines(claude.stdout, (line) => job.resolve((JSON.parse(line) as { pid: number }).pid));
    claude.stdin.write(JSON.stringify({ type: "user", job: true }) + "\n");
    const group = (await NodeFSP.readFile(`/proc/${await job.promise}/cgroup`, "utf8")).trim();
    expect(group).toMatch(/\.scope\/claude$/);
    const exited = NodeEvents.EventEmitter.once(claude, "exit");
    await NodeFSP.writeFile(`/sys/fs/cgroup${group.slice(3)}/cgroup.kill`, "1");
    expect(await exited).toEqual([null, "SIGKILL"]);
    expect(claude.leftJobs).toBe(false);
    expect(await hostedSessions(test.input.stateDir, ["session"])).toEqual([]);
  });

  it("ends a parked Claude and its jobs when no server ever comes back", async () => {
    await using test = await hostFixture(true, 300);
    const host = await (await prepareCodexHost(test.input)).start(test.stdio);
    const claude = new HostedClaude(Promise.resolve(host), { onStderr: () => {} });
    const job = Promise.withResolvers<number>();
    readLines(claude.stdout, (line) => {
      const message = JSON.parse(line) as { type: string; pid: number };
      if (!claude.readsDetachMarker(message)) job.resolve(message.pid);
    });
    claude.stdin.write(JSON.stringify({ type: "user", job: true }) + "\n");
    const pid = await job.promise;
    expect(await claude.detach(1)).toBe(true);
    expect(await claude.park({})).toBe(true);
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow("ESRCH"), 10_000);
    await vi.waitFor(
      async () => expect(await hostedSessions(test.input.stateDir, ["session"])).toEqual([]),
      10_000,
    );
  });

  it("refuses another launch setting and stops Claude before it answers", async () => {
    await using test = await hostFixture(true);
    const host = await (await prepareCodexHost(test.input)).start(test.stdio);
    expect(await host.park({})).toBe(true);
    await host.close();
    const changed = { ...test.input, adopt: true, args: ["other settings"] };
    await expect((await prepareCodexHost(changed)).start()).rejects.toThrow("settings changed");
    expect(await hostedSessions(test.input.stateDir, ["session"])).toEqual([]);
  });
});
