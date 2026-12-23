// @effect-diagnostics nodeBuiltinImport:off -- Lays out process trees as /proc shows them.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";

import { findPrograms } from "./agentPrograms.ts";

const none = "/dev/null";
const T3 = "/home/me/.t3/runtime/versions/1.2.3/t3";
/** pid, parent, executable, stdin, stdout and what else is on its command line. */
type Row =
  | readonly [number, number, string | undefined, string, string, string?]
  | readonly [number];
const host: Row = [2, 1, T3, "socket:[0]", none, "__codex-host"];

function programsOf(rows: readonly Row[]) {
  const proc = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-proc-"));
  try {
    for (const [pid, parent, executable, stdin = "", stdout = "", argument = ""] of rows) {
      // It ended after the scope was listed.
      if (parent === undefined) continue;
      const directory = NodePath.join(proc, String(pid));
      NodeFS.mkdirSync(NodePath.join(directory, "fd"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(directory, "stat"), `${pid} (a (b) c) S ${parent} 1 1`);
      NodeFS.writeFileSync(NodePath.join(directory, "cmdline"), `program\0${argument}\0`);
      const exe = NodePath.join(directory, "exe");
      // Reading a link that isn't one fails, as it does for another user's process.
      if (executable === undefined) NodeFS.writeFileSync(exe, "");
      else NodeFS.symlinkSync(executable, exe);
      // A closed descriptor has no link at all.
      if (stdin) NodeFS.symlinkSync(stdin, NodePath.join(directory, "fd/0"));
      if (stdout) NodeFS.symlinkSync(stdout, NodePath.join(directory, "fd/1"));
    }
    // The server itself is not in the scope.
    const scope = new Set(rows.flatMap(([pid]) => (pid === 1 ? [] : [String(pid)])));
    return findPrograms(scope, (executable) => executable === T3, proc);
  } finally {
    NodeFS.rmSync(proc, { recursive: true });
  }
}

const T3Server: Row = [1, 0, T3, none, none];

it.runIf(HostProcess.Platform.defaultValue() === "linux").each([
  {
    name: "an agent alone, an MCP server behind npx, and one that ended meanwhile",
    rows: [
      T3Server,
      // It moves its own stdout to a log.
      [10, 1, "/bin/antigravity", "socket:[1]", "/logs/acp.log"],
      [11, 10, "/usr/bin/node", "pipe:[3]", "pipe:[4]", "/bin/npx"],
      [12, 11, "/usr/bin/dash", "pipe:[3]", "pipe:[4]"],
      [13, 12, "/usr/bin/node", "pipe:[3]", "pipe:[4]", "/lib/server.js"],
      [14],
    ],
    programs: [],
  },
  {
    name: "a Claude, whose executable is named after its version, behind a script",
    rows: [
      T3Server,
      [10, 1, "/usr/bin/dash", "pipe:[1]", "pipe:[2]", "/home/me/bin/my-claude"],
      [11, 10, "/home/me/.local/share/claude/versions/2.1.354", "pipe:[1]", "pipe:[2]"],
      [12, 11, "/usr/bin/dash", none, none, "t3-claude"],
      [13, 11, "/bin/mcp", "pipe:[3]", "pipe:[4]"],
    ],
    programs: [],
  },
  {
    name: "a benchmark that an MCP server started, with pipes of its own or one inherited",
    rows: [
      T3Server,
      [10, 1, "/lib/codex", "pipe:[1]", "pipe:[2]"],
      [11, 10, "/usr/bin/node", "pipe:[3]", "pipe:[4]", "/lib/server.js"],
      [12, 11, "/usr/bin/dash", "pipe:[5]", "pipe:[6]"],
      [13, 12, "/work/bench", "pipe:[5]", "pipe:[6]"],
      [14, 11, "/work/other", "pipe:[3]", "pipe:[7]"],
      [15, 11, "/work/quiet", none, none],
    ],
    programs: ["dash", "bench", "other", "quiet"],
  },
  {
    name: "a benchmark under an agent whose launcher relays its input and output",
    rows: [
      T3Server,
      [10, 1, "/usr/bin/node", "pipe:[1]", "pipe:[2]", "/bin/relay.js"],
      [11, 10, "/usr/bin/node", "pipe:[3]", "pipe:[4]", "/lib/agent.js"],
      [12, 11, "/usr/bin/bash", none, "pipe:[5]"],
      [13, 12, "/work/bench (deleted)", none, "pipe:[5]"],
    ],
    programs: ["bash", "bench"],
  },
  {
    name: "a benchmark that runs in a script named like its executable",
    rows: [
      host,
      [10, 2, "/usr/bin/node", none, none, "/lib/bench.js"],
      [11, 10, "/work/bench", none, none],
      [12, 11, "/work/load", none, none],
    ],
    programs: ["bench", "load"],
  },
  {
    name: "a Codex that an agent runs as a command",
    rows: [
      T3Server,
      [10, 1, "/usr/bin/node", "pipe:[1]", "pipe:[2]", "/lib/agent.js"],
      [11, 10, "/usr/bin/bash", none, "pipe:[5]"],
      [12, 11, "/lib/codex", none, "pipe:[5]"],
    ],
    programs: ["bash", "codex"],
  },
  {
    name: "a Codex that a tool runs for a launched agent, which is no launcher itself",
    rows: [
      host,
      [10, 2, "/usr/bin/node", none, none],
      [11, 10, "/bin/tool", none, none],
      [12, 11, "/lib/codex", none, none],
    ],
    programs: ["tool", "codex"],
  },
  {
    name: "a Codex that an MCP server runs for an agent on Node",
    rows: [
      T3Server,
      [10, 1, "/usr/bin/node", "pipe:[1]", "pipe:[2]", "/lib/agent.js"],
      [11, 10, "/usr/bin/node", "pipe:[3]", "pipe:[4]", "/lib/server.js"],
      [12, 11, "/lib/codex", "pipe:[5]", "pipe:[6]"],
      [13, 12, "/work/bench", none, "pipe:[7]"],
    ],
    programs: ["codex", "bench"],
  },
  ...["/usr/bin/node", "/usr/bin/bun", "/usr/bin/dash", "/opt/volta/bin/volta-shim"].map(
    (launcher) => ({
      name: `an idle hosted Codex behind ${NodePath.basename(launcher)}`,
      rows: [
        host,
        [10, 2, launcher, none, none],
        [11, 10, "/lib/codex", none, none],
        [12, 11, "/lib/codex-code-mode-host", "pipe:[3]", "pipe:[4]"],
      ] satisfies Row[],
      programs: [],
    }),
  ),
  {
    name: "an idle Codex behind two launchers",
    rows: [
      host,
      [10, 2, "/opt/volta/bin/volta-shim", none, none],
      [11, 10, "/usr/bin/node", none, none],
      [12, 11, "/lib/codex", none, none],
    ],
    programs: [],
  },
  {
    name: "commands whose stdin and stdout are closed, like the agent's",
    rows: [host, [10, 2, "/usr/bin/node", "", ""], [11, 10, "/lib/codex", "", ""]],
    programs: ["codex"],
  },
  {
    name: "many commands, by a few names",
    rows: [
      host,
      [10, 2, "/lib/codex", none, none],
      ...[11, 12, 13, 14, 15, 16, 17, 18].map(
        (pid) => [pid, 10, `/work/job${pid >> 1}`, none, "pipe:[5]"] satisfies Row,
      ),
      [19, 10, "/work/sixth", none, none],
      [20, 10, "/work/seventh", none, none],
    ],
    programs: ["job5", "job6", "job7", "job8", "job9"],
  },
  {
    name: "a command that talks to nobody, and one that detached itself",
    rows: [
      host,
      [10, 2, "/lib/codex", none, none],
      [11, 10, "/work/quiet", none, none],
      // Whoever its parent is now, it isn't the agent.
      [12, 99, "/work/detached", "pipe:[3]", "pipe:[4]"],
    ],
    programs: ["quiet", "detached"],
  },
  {
    name: "another user's command, by the only name it shows",
    rows: [host, [10, 2, "/lib/codex", none, none], [11, 10, undefined, none, none]],
    programs: ["a (b) c"],
  },
  {
    name: "T3's own command line run by an agent",
    rows: [host, [10, 2, "/lib/codex", none, none], [11, 10, T3, none, "pipe:[5]"]],
    programs: ["t3"],
  },
] satisfies ReadonlyArray<{ name: string; rows: Row[]; programs: string[] }>)(
  "finds the programs of $name",
  ({ rows, programs }) => {
    expect(programsOf(rows)).toEqual(programs);
  },
);
