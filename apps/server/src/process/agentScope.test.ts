// @effect-diagnostics nodeBuiltinImport:off -- fake systemd binaries live in a temp dir.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import { makeCodexAppServerSpawnCommand } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProviderProcesses from "./providerProcesses.ts";
import { classifyScope, make, ownedAgentSlice, type ScopeState } from "./agentScope.ts";

const GiB = 1024 ** 3;
const memory = vi.hoisted(() => ({ total: 16 * 1024 ** 3, swapKb: 2 * 1024 ** 2 }));
vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:os")>()),
  totalmem: () => memory.total,
}));

const running: ScopeState = {
  loadState: "loaded",
  activeState: "active",
  result: "success",
  oomKills: 0,
  populated: true,
};

describe("classifyScope", () => {
  it("reports an OOM kill only once systemd records it", () => {
    expect(classifyScope({ ...running, activeState: "failed", result: "oom-kill" })).toBe(
      "oom-killed",
    );
    expect(classifyScope({ ...running, oomKills: 1 })).toBe("stopping");
    expect(classifyScope({ ...running, populated: false })).toBe("stopping");
    expect(classifyScope({ ...running, activeState: "deactivating" })).toBe("stopping");
  });
});

interface FakeUnit {
  activeState: string;
  result: string;
  controlGroup?: string;
}

const withFakeSystemd = <A, E>(
  body: (input: {
    readonly scope: Effect.Success<typeof make>;
    readonly units: Map<string, FakeUnit>;
    readonly calls: ReadonlyArray<ReadonlyArray<string>>;
    readonly failingVerbs: Set<string>;
    readonly stateDir: string;
    readonly cgroupRoot: string;
  }) => Effect.Effect<A, E>,
  // A user manager older than systemd 253 rejects OOMPolicy on scopes.
  {
    oomPolicy = true,
    stopFails = false,
    leftovers = false,
    liveOwner = false,
    noBinSh = false,
    noScopes = false,
    relativePath = false,
  }: {
    readonly oomPolicy?: boolean;
    readonly stopFails?: boolean;
    readonly leftovers?: boolean;
    readonly liveOwner?: boolean;
    readonly noBinSh?: boolean;
    readonly noScopes?: boolean;
    readonly relativePath?: boolean;
  } = {},
) =>
  Effect.gen(function* () {
    const bin = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-agent-scope-"));
    for (const name of ["systemd-run", "systemctl", "agent", "sh"]) {
      NodeFS.writeFileSync(NodePath.join(bin, name), "", { mode: 0o755 });
    }
    const cgroupRoot = NodePath.join(bin, "cgroup");
    const searchPath = relativePath ? NodePath.relative(process.cwd(), bin) : bin;
    const units = new Map<string, FakeUnit>();
    const calls: Array<ReadonlyArray<string>> = [];
    const failingVerbs = new Set<string>();
    const output = (stdout: string, code = 0): ProcessRunner.ProcessRunOutput => ({
      stdout,
      stderr: "",
      code: ChildProcessSpawner.ExitCode(code),
      timedOut: false,
      stdoutTruncated: false,
      stderrTruncated: false,
      stdoutInvalidUtf8: false,
      stderrInvalidUtf8: false,
    });
    const runner = ProcessRunner.ProcessRunner.of({
      run: ({ args }) =>
        Effect.sync(() => {
          calls.push(args);
          if (!oomPolicy && args.some((arg) => arg.startsWith("--property=OOMPolicy="))) {
            return output("", 1);
          }
          const [, verb, unit = ""] = args;
          if (failingVerbs.has(verb!)) return output("", 1);
          if (stopFails && verb === "stop") {
            return {
              ...output(""),
              stderr: `Failed to stop ${args.at(-1)}: Unit not loaded.`,
              code: ChildProcessSpawner.ExitCode(5),
            };
          }
          if (verb === "reset-failed") units.delete(unit);
          if (verb !== "show") return output("");
          const state = units.get(unit);
          return output(
            state === undefined
              ? "LoadState=not-found\nActiveState=inactive\nResult=success\n"
              : `LoadState=loaded\nActiveState=${state.activeState}\nResult=${state.result}\n` +
                  `ControlGroup=${state.controlGroup ?? ""}\n`,
          );
        }),
    });
    const fileSystem = yield* FileSystem.FileSystem;
    const { stateDir } = yield* ServerConfig.ServerConfig;
    if (leftovers) {
      units.set(ownedAgentSlice(stateDir), { activeState: "active", result: "success" });
    }
    const scope = yield* make.pipe(
      Effect.provideService(ProviderProcesses.ProviderProcesses, { hasOtherLiveOwner: liveOwner }),
      Effect.provideService(ProcessRunner.ProcessRunner, runner),
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(
        HostProcess.Environment,
        noScopes ? { PATH: searchPath } : { PATH: searchPath, XDG_RUNTIME_DIR: "/run/user/1" },
      ),
      Effect.provideService(FileSystem.FileSystem, {
        ...fileSystem,
        exists: (path) =>
          noBinSh && path === "/bin/sh"
            ? Effect.succeed(false)
            : fileSystem.exists(path.replace("/sys/fs/cgroup", cgroupRoot)),
        readFileString: (path, encoding) =>
          path === "/proc/meminfo"
            ? Effect.sync(() => `MemTotal:       16384 kB\nSwapTotal:      ${memory.swapKb} kB\n`)
            : fileSystem.readFileString(path.replace("/sys/fs/cgroup", cgroupRoot), encoding),
        readDirectory: (path, options) =>
          fileSystem.readDirectory(path.replace("/sys/fs/cgroup", cgroupRoot), options),
        writeFileString: (path, data, options) =>
          fileSystem.writeFileString(path.replace("/sys/fs/cgroup", cgroupRoot), data, options),
      }),
    );
    return yield* body({ scope, units, calls, failingVerbs, stateDir, cgroupRoot }).pipe(
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(bin, { recursive: true, force: true }))),
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-agent-scope-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  );

const unitOf = (launch: Pick<ChildProcess.StandardCommand, "args">) =>
  launch.args
    .map(String)
    .find((arg) => arg.startsWith("--unit="))
    ?.slice("--unit=".length) ?? "";

const sliceOf = (launch: { readonly args: ReadonlyArray<string> }) =>
  launch.args.find((arg) => arg.startsWith("--slice="))?.slice("--slice=".length) ?? "";

/** An active scope as systemd and the kernel report it, with the agent itself gone. */
const exitedAgent = (
  units: Map<string, FakeUnit>,
  cgroupRoot: string,
  unit: string,
  { populated, oomKills }: { readonly populated: boolean; readonly oomKills: number | undefined },
) => {
  const controlGroup = `/${unit}`;
  NodeFS.mkdirSync(NodePath.join(cgroupRoot, controlGroup), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(cgroupRoot, controlGroup, "cgroup.events"),
    `populated ${populated ? 1 : 0}\nfrozen 0\n`,
  );
  // An undefined count leaves memory.events unreadable.
  if (oomKills !== undefined) {
    NodeFS.writeFileSync(
      NodePath.join(cgroupRoot, controlGroup, "memory.events"),
      `low 0\nhigh 0\nmax 0\noom ${oomKills}\noom_kill ${oomKills}\noom_group_kill 0\n`,
    );
  }
  units.set(unit, { activeState: "active", result: "success", controlGroup });
};

const stopsOf = (calls: ReadonlyArray<ReadonlyArray<string>>) =>
  calls.filter(([, verb]) => verb === "stop");
const launchCodex = (
  scope: Effect.Success<typeof make>,
  threadId: string,
  env?: NodeJS.ProcessEnv,
) =>
  makeCodexAppServerSpawnCommand({ command: "agent", args: ["app-server"], threadId, env }).pipe(
    Effect.provideService(AgentScope, scope),
    Effect.provideService(HostProcess.Platform, "linux"),
    Effect.map((command) => {
      assert(ChildProcess.isStandardCommand(command));
      return command;
    }),
  );

describe("AgentScope service", () => {
  it.effect("launches through sh from PATH when the host has no /bin/sh", () =>
    Effect.gen(function* () {
      const withScopes = yield* withFakeSystemd(({ scope }) =>
        scope.wrap({ command: "agent", args: [], name: "t" }),
      );
      expect(withScopes.command).toBe("/bin/sh");
      for (const noScopes of [false, true]) {
        for (const relativePath of [false, true]) {
          const launch = yield* withFakeSystemd(
            ({ scope }) => scope.wrap({ command: "agent", args: [], name: "t" }),
            { noBinSh: true, noScopes, relativePath },
          );
          expect(NodePath.basename(launch.command)).toBe("sh");
          expect(launch.command).not.toBe("/bin/sh");
          expect(NodePath.isAbsolute(launch.command)).toBe(true);
          expect(launch.shell).toBe(launch.command);
          expect(NodePath.basename(String(launch.args.at(-1)))).toBe("agent");
          if (noScopes) expect(launch.args).not.toContain("--scope");
        }
      }
    }),
  );

  it.effect("labels a thread from its newest scope until its next session clears it", () =>
    withFakeSystemd(({ scope, units }) =>
      Effect.gen(function* () {
        const first = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
        units.set(unitOf(first), { activeState: "failed", result: "oom-kill" });
        const second = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
        units.set(unitOf(second), { activeState: "active", result: "success" });
        expect(yield* scope.oomKilled("a")).toBe(false);

        units.set(unitOf(second), { activeState: "failed", result: "oom-kill" });
        expect(yield* scope.oomKilled("a")).toBe(true);
        units.delete(unitOf(second));
        expect(yield* scope.oomKilled("a")).toBe(true);

        yield* scope.clear("a");
        expect(yield* scope.oomKilled("a")).toBe(false);
      }),
    ),
  );

  it.effect(
    "keeps shared Codex scopes running without attributing their OOM to the launch thread",
    () =>
      withFakeSystemd(({ scope, units, calls }) =>
        Effect.gen(function* () {
          const agent = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
          expect(agent.args).toContain("--property=OOMPolicy=stop");
          units.set(unitOf(agent), { activeState: "failed", result: "oom-kill" });
          expect(yield* scope.oomKilled("a")).toBe(true);

          const executable = String(agent.args.at(-1));
          const codex = yield* launchCodex(scope, "a", {
            PATH: NodePath.relative(process.cwd(), NodePath.dirname(executable)),
          });
          // Anchored to the cwd for systemd-run, with its ".." kept; it names the same file.
          const anchored = String(codex.args.at(-2));
          expect(NodePath.isAbsolute(anchored)).toBe(true);
          expect(NodePath.resolve(anchored)).toBe(executable);
          expect(codex.args).toContain("--property=OOMPolicy=continue");
          expect(codex.args).not.toContain("--property=OOMPolicy=stop");
          expect(codex.args).toContain("--property=TimeoutStopSec=10s");
          expect(codex.args).toContain("--collect");
          units.set(unitOf(codex), { activeState: "active", result: "success" });
          expect(yield* scope.oomKilled("a")).toBe(false);
          units.set(unitOf(codex), { activeState: "failed", result: "oom-kill" });
          expect(yield* scope.oomKilled("a")).toBe(false);
          expect(
            calls.filter(([, verb, unit]) => verb === "show" && unit === unitOf(codex)),
          ).toEqual([]);
        }),
      ),
  );

  it.effect.skipIf(!symlinksSupported)(
    "keeps a symlinked parent in absolute and relative executable paths",
    () =>
      withFakeSystemd(({ scope }) =>
        Effect.gen(function* () {
          const plain = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "s" });
          const bin = NodePath.dirname(String(plain.args.at(-1)));
          NodeFS.mkdirSync(NodePath.join(bin, "real", "sub"), { recursive: true });
          NodeFS.writeFileSync(NodePath.join(bin, "real", "agent"), "", { mode: 0o755 });
          NodeFS.symlinkSync(NodePath.join(bin, "real", "sub"), NodePath.join(bin, "link"));
          // The kernel follows the link before "..", so this names real/agent, not bin/agent.
          const command = `${NodePath.join(bin, "link")}/../agent`;
          const wrapped = yield* scope.wrap({ command, args: [], name: "t", threadId: "s" });
          expect(wrapped.args.at(-1)).toBe(command);
          // A relative path is anchored to the cwd the same way, without collapsing "..".
          const relative = `${NodePath.relative(process.cwd(), NodePath.join(bin, "link"))}/../agent`;
          const anchored = yield* scope.wrap({
            command: relative,
            args: [],
            name: "t",
            threadId: "s",
          });
          expect(anchored.args.at(-1)).toBe(`${process.cwd()}${NodePath.sep}${relative}`);
        }),
      ),
  );

  it.effect.each([{ oomPolicy: true }, { oomPolicy: false }])(
    "Force stop kills a thread's own scope but never a shared Codex scope (OOM policy $oomPolicy)",
    ({ oomPolicy }) =>
      withFakeSystemd(
        ({ scope, units, calls, cgroupRoot }) =>
          Effect.gen(function* () {
            const agent = yield* scope.wrap({
              command: "agent",
              args: [],
              name: "t",
              threadId: "a",
            });
            exitedAgent(units, cgroupRoot, unitOf(agent), { populated: true, oomKills: 0 });
            const codex = yield* launchCodex(scope, "b");
            exitedAgent(units, cgroupRoot, unitOf(codex), { populated: true, oomKills: 0 });

            expect(yield* scope.kill("a")).toBe(true);
            expect(
              NodeFS.readFileSync(NodePath.join(cgroupRoot, unitOf(agent), "cgroup.kill"), "utf8"),
            ).toBe("1");
            expect(yield* scope.kill("b")).toBe(false);
            // A session taken over from an earlier server brings its scope along.
            const survivor = unitOf(yield* launchCodex(scope, "b"));
            exitedAgent(units, cgroupRoot, survivor, { populated: true, oomKills: 0 });
            yield* scope.adopt!("c", survivor);
            expect(yield* scope.kill("c")).toBe(true);
            expect(NodeFS.existsSync(NodePath.join(cgroupRoot, unitOf(codex), "cgroup.kill"))).toBe(
              false,
            );
            // A hosted Claude's group is killed alone, so its host keeps the session until it is gone.
            const claude = NodePath.join(cgroupRoot, survivor, "claude");
            const populate = (populated: number) =>
              NodeFS.writeFileSync(
                NodePath.join(claude, "cgroup.events"),
                `populated ${populated}\nfrozen 0\n`,
              );
            NodeFS.mkdirSync(claude);
            populate(1);
            NodeFS.rmSync(NodePath.join(cgroupRoot, survivor, "cgroup.kill"));
            expect(yield* scope.kill("c")).toBe(true);
            expect(
              NodeFS.readFileSync(
                NodePath.join(cgroupRoot, survivor, "claude", "cgroup.kill"),
                "utf8",
              ),
            ).toBe("1");
            // Killing the host instead would free the session with Claude still alive.
            NodeFS.rmSync(NodePath.join(claude, "cgroup.kill"));
            NodeFS.mkdirSync(NodePath.join(claude, "cgroup.kill"));
            expect(yield* scope.kill("c")).toBe(false);
            expect(NodeFS.existsSync(NodePath.join(cgroupRoot, survivor, "cgroup.kill"))).toBe(
              false,
            );
            // Claude is gone and its host still there, so the host hangs.
            populate(0);
            expect(yield* scope.kill("c")).toBe(true);
            expect(
              NodeFS.readFileSync(NodePath.join(cgroupRoot, survivor, "cgroup.kill"), "utf8"),
            ).toBe("1");
            expect(calls.filter(([, verb]) => verb === "kill")).toEqual([]);
          }),
        { oomPolicy },
      ),
  );

  it.effect("reports each live agent scope's cgroup with the thread that owns it", () =>
    withFakeSystemd(({ scope, units, cgroupRoot, stateDir }) =>
      Effect.gen(function* () {
        expect(yield* scope.controlGroups).toBeUndefined();
        units.set("app-t3code-agents.slice", {
          activeState: "active",
          result: "success",
          controlGroup: "/agents",
        });
        const agent = yield* scope.wrap({
          command: "agent",
          args: [],
          name: "claude",
          threadId: "a",
        });
        const codex = yield* launchCodex(scope, "b");
        const owned = NodePath.join("/agents", ownedAgentSlice(stateDir));
        for (const unit of [unitOf(agent), unitOf(codex)]) {
          NodeFS.mkdirSync(NodePath.join(cgroupRoot, owned, unit), { recursive: true });
        }

        const groups = yield* scope.controlGroups;
        expect(groups?.slice).toBe("/agents");
        expect(groups?.scopes.toSorted((a, b) => a.agent.localeCompare(b.agent))).toEqual([
          { path: NodePath.join(owned, unitOf(agent)), threadId: "a", agent: "claude" },
          { path: NodePath.join(owned, unitOf(codex)), threadId: undefined, agent: "codex" },
        ]);
      }),
    ),
  );

  it.effect.runIf(HostProcess.Platform.defaultValue() === "linux")(
    "looks for programs in every scope of this server, also one its thread has left",
    () =>
      withFakeSystemd(({ scope, units, cgroupRoot, stateDir }) =>
        Effect.gen(function* () {
          const root = NodePath.join(cgroupRoot, "agents");
          const owned = NodePath.join(root, ownedAgentSlice(stateDir));
          units.set("app-t3code-agents.slice", {
            activeState: "active",
            result: "success",
            controlGroup: "/agents",
          });
          const group = (directory: string, pids: ReadonlyArray<number>) => {
            NodeFS.mkdirSync(directory, { recursive: true });
            const list = pids.map((pid) => `${pid}\n`).join("");
            NodeFS.writeFileSync(NodePath.join(directory, "cgroup.procs"), list);
          };
          const start = Effect.fnUntraced(function* (threadId: string, survivesRestart = false) {
            const launch = { command: "agent", args: [], name: "acp", threadId, survivesRestart };
            const unit = unitOf(yield* scope.wrap(launch));
            return NodePath.join(survivesRestart ? root : owned, unit);
          });
          // This process stands in for T3 and the shell for its agent. Both end with stdin.
          const socket = "/tmp/t3-codex/codex.sock";
          const agent = NodeChildProcess.spawn(
            "/bin/sh",
            ["-c", "exec 3<&0; cat <&3 >/dev/null & echo $!; wait", "agent", `unix://${socket}`],
            { stdio: ["pipe", "pipe", "ignore"] },
          );
          yield* Effect.addFinalizer(() => Effect.sync(() => agent.stdin.end()));
          const command = yield* Effect.promise(
            () =>
              new Promise<number>((resolve) =>
                agent.stdout.once("data", (line) => resolve(Number(line))),
              ),
          );
          const programs = ["cat"];
          group(yield* start("alone"), [agent.pid!]);
          group(yield* start("busy"), [agent.pid!, command]);
          // Whatever nests its own groups is still found.
          const nested = yield* start("nested", true);
          group(nested, [agent.pid!]);
          group(NodePath.join(nested, "claude"), [command]);
          group(yield* start("left"), [command]);
          yield* scope.clear("left");
          // This one's host is not in the server's own slice, and its session can still be open.
          const hosted = yield* start("changed", true);
          group(hosted, [command]);
          yield* scope.clear("changed");
          group(yield* start("moving"), [command]);
          yield* start("ended");
          // An open preview page is no agent's program, and another server's agents are its own.
          group(NodePath.join(owned, "t3code-preview-browser-01234567.scope"), [command]);
          group(NodePath.join(root, "t3code-claude-01234567.scope"), [command]);
          const found = yield* scope.programs!(new Set(["moving"]));
          expect(found.toSorted((a, b) => `${a.threadId}`.localeCompare(`${b.threadId}`))).toEqual([
            { agent: "acp", threadId: "alone", programs: [] },
            { agent: "acp", threadId: "busy", programs },
            { agent: "acp", threadId: "nested", programs },
            { agent: "acp", threadId: undefined, programs },
            { agent: "acp", threadId: undefined, programs },
          ]);
          NodeFS.rmSync(hosted, { recursive: true });
          expect(yield* scope.programs!(new Set(["moving"]))).toHaveLength(4);
          // Forgotten once it was gone, whatever comes up there later.
          group(hosted, [command]);
          expect(yield* scope.programs!(new Set(["moving"]))).toHaveLength(4);

          // The shared Codex is found by its socket, also after an earlier server started it.
          expect(yield* scope.codexPrograms!(socket)).toBeUndefined();
          const codex = NodePath.join(root, "t3code-codex-0123abcd.scope");
          group(NodePath.join(root, "t3code-codex-00000000.scope"), [command]);
          group(codex, [agent.pid!]);
          expect(yield* scope.codexPrograms!(socket)).toEqual([]);
          group(codex, [agent.pid!, command]);
          expect(yield* scope.codexPrograms!(socket)).toEqual(programs);
        }).pipe(Effect.scoped),
      ),
  );

  it.effect("remembers a hosted scope from its launch until it is gone", () =>
    withFakeSystemd(({ scope, units, cgroupRoot }) =>
      Effect.gen(function* () {
        const slice = { activeState: "active", result: "success", controlGroup: "/agents" };
        units.set("app-t3code-agents.slice", slice);
        const start = Effect.fnUntraced(function* (threadId: string) {
          const launch = { command: "agent", args: [], name: "acp", threadId };
          return unitOf(yield* scope.wrap({ ...launch, survivesRestart: true }));
        });
        const directory = (unit: string) => NodePath.join(cgroupRoot, "agents", unit);
        const appear = (unit: string) => {
          NodeFS.mkdirSync(directory(unit), { recursive: true });
          NodeFS.writeFileSync(NodePath.join(directory(unit), "cgroup.procs"), "");
        };
        const threads = Effect.map(scope.programs!(new Set()), (found) =>
          found.map(({ threadId, programs }) => [threadId, ...programs]),
        );
        const slow = yield* start("slow");
        const failed = yield* start("failed");
        const adopted = "t3code-claude-0123abcd.scope";
        yield* scope.adopt!("adopted", adopted);
        expect(yield* threads).toEqual([]);
        // The adopted one ran already, so it is gone now. A launch gets its time.
        appear(adopted);
        yield* TestClock.adjust("59 seconds");
        expect(yield* threads).toEqual([]);
        appear(slow);
        yield* TestClock.adjust("1 second");
        expect(yield* threads).toEqual([["slow"]]);
        appear(failed);
        expect(yield* threads).toEqual([["slow"]]);

        // A group inside it can end during the search. It is no reason to forget the rest.
        const inner = NodePath.join(directory(slow), "command", "cgroup.procs");
        NodeFS.mkdirSync(NodePath.dirname(inner));
        NodeFS.symlinkSync("ended", inner);
        expect(yield* threads).toEqual([["slow", "unknown"]]);
        NodeFS.rmSync(NodePath.dirname(inner), { recursive: true });
        expect(yield* threads).toEqual([["slow"]]);
      }),
    ),
  );

  it.effect("leaves an agent that several threads share to its own search", () =>
    withFakeSystemd(
      ({ scope, units, cgroupRoot }) =>
        Effect.gen(function* () {
          const slice = { activeState: "active", result: "success", controlGroup: "/agents" };
          units.set("app-t3code-agents.slice", slice);
          const launch = { command: "agent", args: [], name: "codex", threadId: "one" };
          const unit = unitOf(
            yield* scope.wrap({ ...launch, survivesRestart: true, shared: true }),
          );
          NodeFS.mkdirSync(NodePath.join(cgroupRoot, "agents", unit), { recursive: true });
          expect(yield* scope.programs!(new Set())).toEqual([]);
        }),
      { oomPolicy: false },
    ),
  );

  it.effect("doesn't take an unanswered question to systemd for an empty slice", () =>
    withFakeSystemd(({ scope, units, failingVerbs }) =>
      Effect.gen(function* () {
        expect(yield* scope.programs!(new Set())).toEqual([]);
        failingVerbs.add("show");
        const unknown = [{ agent: "unknown", threadId: undefined, programs: ["unknown"] }];
        expect(yield* scope.programs!(new Set())).toEqual(unknown);
        failingVerbs.delete("show");
        const slice = { activeState: "active", result: "success", controlGroup: "/agents" };
        units.set("app-t3code-agents.slice", slice);
        expect(yield* scope.programs!(new Set())).toEqual([]);
      }),
    ),
  );

  it.effect("keeps a running scope while hundreds of other threads launch", () =>
    withFakeSystemd(({ scope, units }) =>
      Effect.gen(function* () {
        const live = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "live" });
        units.set(unitOf(live), { activeState: "active", result: "success" });
        for (let index = 0; index < 600; index++) {
          yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: `other-${index}` });
        }
        units.set(unitOf(live), { activeState: "failed", result: "oom-kill" });
        expect(yield* scope.oomKilled("live")).toBe(true);
      }),
    ),
  );

  it.effect("delegates every agent scope so rootless containers can manage their cgroups", () =>
    withFakeSystemd(({ scope }) =>
      Effect.gen(function* () {
        const agent = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
        const codex = yield* launchCodex(scope, "a");
        const terminal = yield* scope.wrap({
          command: "agent",
          args: [],
          name: "terminal",
          survivesRestart: true,
        });
        for (const launch of [agent, codex, terminal]) {
          expect(launch.args).toContain("--property=Delegate=yes");
        }
      }),
    ),
  );

  it.effect("caps agent memory and yields CPU, disk, and tasks to the server", () =>
    withFakeSystemd(({ scope, calls }) =>
      Effect.gen(function* () {
        yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
        const setProperties = calls.filter(([, verb]) => verb === "set-property");
        expect(setProperties).toEqual([
          [
            "--user",
            "set-property",
            "--runtime",
            "app-t3code-agents.slice",
            expect.stringMatching(/^MemoryHigh=\d+$/),
            expect.stringMatching(/^MemoryMax=\d+$/),
          ],
          [
            "--user",
            "set-property",
            "--runtime",
            "app-t3code.slice",
            "CPUWeight=10",
            "IOWeight=10",
            "TasksMax=25%",
          ],
        ]);
      }),
    ),
  );

  it.effect("follows a live memory or swap change at the next launch", () => {
    memory.total = 16 * GiB;
    memory.swapKb = 2 * 1024 ** 2;
    return withFakeSystemd(({ scope, calls, failingVerbs }) =>
      Effect.gen(function* () {
        const launch = scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
        const memoryLimits = () =>
          calls
            .filter(
              ([, verb, , slice]) => verb === "set-property" && slice === "app-t3code-agents.slice",
            )
            .map((args) => args.slice(4));
        yield* launch;
        yield* launch;
        expect(memoryLimits()).toEqual([[`MemoryHigh=${10 * GiB}`, `MemoryMax=${12 * GiB}`]]);

        // A VM balloon or `pct set --memory` grows RAM while the server keeps running.
        memory.total = 22 * GiB;
        failingVerbs.add("set-property");
        yield* launch;
        yield* launch;
        failingVerbs.delete("set-property");
        yield* launch;
        yield* launch;
        const grown = [`MemoryHigh=${16 * GiB}`, `MemoryMax=${18 * GiB}`];
        expect(memoryLimits()).toEqual([
          [`MemoryHigh=${10 * GiB}`, `MemoryMax=${12 * GiB}`],
          grown,
          grown,
          grown,
        ]);

        // Without swap, MemoryHigh only throttles; MemoryMax must OOM-kill the runaway.
        memory.swapKb = 0;
        yield* launch;
        expect(memoryLimits().at(-1)).toEqual(["MemoryHigh=infinity", `MemoryMax=${18 * GiB}`]);
        memory.swapKb = 2 * 1024 ** 2;
      }),
    );
  });

  it.effect("stops agents a killed server left before startup completes", () =>
    withFakeSystemd(
      ({ scope, calls, stateDir }) =>
        Effect.gen(function* () {
          expect(stopsOf(calls)).toEqual([["--user", "stop", ownedAgentSlice(stateDir)]]);
          const agent = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
          expect(sliceOf(agent)).toBe(ownedAgentSlice(stateDir));
          expect(agent.args).toContain("--property=TimeoutStopSec=10s");
          const terminal = yield* scope.wrap({
            command: "agent",
            args: [],
            name: "terminal",
            survivesRestart: true,
          });
          expect(sliceOf(terminal)).toBe("app-t3code-agents.slice");
          expect(stopsOf(calls)).toHaveLength(1);
        }),
      { leftovers: true },
    ),
  );

  it.effect("leaves the slice to another live server sharing this home", () =>
    withFakeSystemd(({ calls }) => Effect.sync(() => expect(stopsOf(calls)).toEqual([])), {
      leftovers: true,
      liveOwner: true,
    }),
  );

  it.effect("stops leftover processes only in an active agent scope", () =>
    withFakeSystemd(({ scope, units, calls, cgroupRoot }) =>
      Effect.gen(function* () {
        const agent = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
        const unit = unitOf(agent);
        expect(agent.unit).toBe(unit);

        yield* scope.stop("session-2.scope");
        expect(calls.some((args) => args.includes("session-2.scope"))).toBe(false);
        yield* scope.stop(unit);
        exitedAgent(units, cgroupRoot, unit, { populated: false, oomKills: 0 });
        yield* scope.stop(unit);
        exitedAgent(units, cgroupRoot, unit, { populated: true, oomKills: 0 });
        units.get(unit)!.activeState = "deactivating";
        yield* scope.stop(unit);
        expect(stopsOf(calls)).toEqual([]);

        units.get(unit)!.activeState = "active";
        yield* scope.stop(unit);
        expect(stopsOf(calls)).toEqual([["--user", "stop", "--no-block", unit]]);
        expect(yield* scope.oomKilled("a")).toBe(false);
      }),
    ),
  );

  it.effect.each([true, false])(
    "cleans up an OOM exit without losing its diagnosis (OOMPolicy=%s)",
    (oomPolicy) =>
      withFakeSystemd(
        ({ scope, units, calls, cgroupRoot }) =>
          Effect.gen(function* () {
            const agent = yield* scope.wrap({
              command: "agent",
              args: [],
              name: "t",
              threadId: "a",
            });
            const unit = unitOf(agent);
            exitedAgent(units, cgroupRoot, unit, { populated: true, oomKills: undefined });
            yield* scope.stop(unit);
            expect(stopsOf(calls)).toEqual(
              oomPolicy ? [] : [["--user", "stop", "--no-block", unit]],
            );

            // The kernel records the kill before systemd records the OOM result.
            exitedAgent(units, cgroupRoot, unit, { populated: true, oomKills: 1 });
            yield* scope.stop(unit);
            expect(stopsOf(calls)).toHaveLength(oomPolicy ? 0 : 2);

            if (oomPolicy) {
              units.set(unit, { activeState: "failed", result: "oom-kill" });
              expect(yield* scope.oomKilled("a")).toBe(true);
              units.delete(unit);
              expect(yield* scope.oomKilled("a")).toBe(true);
            }
          }),
        { oomPolicy },
      ),
  );

  it.effect("reports failed daemon cleanup without failing session teardown", () => {
    const warnings: Array<unknown> = [];
    const logger = Logger.make(({ message }) => {
      warnings.push(message);
    });
    return withFakeSystemd(
      ({ scope, units, cgroupRoot }) =>
        Effect.gen(function* () {
          const agent = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
          exitedAgent(units, cgroupRoot, unitOf(agent), { populated: true, oomKills: 0 });
          yield* scope.stop(unitOf(agent));
          expect(warnings.flat()).toContain("Could not stop an exited agent's scope");
        }).pipe(Effect.provide(Logger.layer([logger], { mergeWithExisting: false }))),
      { stopFails: true },
    );
  });

  it.effect("leaves a quiet slice alone", () =>
    withFakeSystemd(({ scope, calls }) =>
      Effect.gen(function* () {
        yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
        expect(calls.filter(([, verb]) => verb === "stop")).toEqual([]);
      }),
    ),
  );
});
