// @effect-diagnostics nodeBuiltinImport:off -- Thousands of tiny /proc reads, each far cheaper than a thread hop.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

// These can start the agent as a child of their own instead of becoming it.
const LAUNCHER = /^(?:sh|dash|bash|zsh|node|bun|deno|volta-shim)$/;
const AGENT = /^(?:codex|claude|agy|antigravity|cursor-agent|muse|opencode|pi)$/;
const MAX_NAMES = 5;

interface Process {
  readonly parent: string;
  readonly name: string;
  readonly args: readonly string[];
  readonly isT3: boolean;
  /** Where stdin and stdout lead, if both can be told. */
  readonly ends: readonly [string, string] | undefined;
}

/** Claude's executable is named after its version. */
const nameOf = (executable: string) =>
  /\/claude\/versions\/[^/]+$/.test(executable)
    ? "claude"
    : NodePath.basename(executable.replace(/ \(deleted\)$/, ""));

/**
 * Names of a few processes that the agent started as commands. It gives only a helper, such as an MCP
 * server, a pipe of its own to each of stdin and stdout. A helper can pass both on, as `npx` does,
 * but what it starts itself counts. So does any doubt: the opposite mistake would lose a job.
 */
export function findPrograms(
  scope: ReadonlySet<string>,
  isT3Executable: (executable: string) => boolean,
  proc = "/proc",
): string[] {
  /** Undefined once the process is gone. Null if it runs but can't be looked at, as under sudo. */
  const inspect = (pid: string, read: (directory: string) => string) => {
    try {
      return read(`${proc}/${pid}`);
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      return code === "ENOENT" || code === "ESRCH" ? undefined : null;
    }
  };
  const link = (pid: string, name: string) =>
    inspect(pid, (directory) => NodeFS.readlinkSync(`${directory}/${name}`));
  const text = (pid: string, name: string) =>
    inspect(pid, (directory) => NodeFS.readFileSync(`${directory}/${name}`, "utf8"));
  const read = (pid: string): Process | undefined => {
    const status = text(pid, "stat");
    const command = text(pid, "cmdline");
    const executable = link(pid, "exe");
    if (status === undefined || command === undefined || executable === undefined) return undefined;
    const [input, output] = [link(pid, "fd/0"), link(pid, "fd/1")];
    const hidden = status === null || command === null || executable === null;
    const args = command?.split("\0") ?? [];
    return {
      // One that can't be looked at has no parent here, so nothing excuses it.
      parent: hidden ? "" : (status.slice(status.lastIndexOf(") ") + 2).split(" ")[1] ?? ""),
      name: executable ? nameOf(executable) : (/\((.*)\)/s.exec(status ?? "")?.[1] ?? "unknown"),
      args,
      // An agent can run T3's own executable too, so only its host is taken for T3 in here.
      isT3:
        !hidden && isT3Executable(executable) && (!scope.has(pid) || args.includes("__codex-host")),
      ends: input && output ? [input, output] : undefined,
    };
  };
  const known = new Map<string, Process | undefined>();
  const find = (pid: string) => {
    if (!known.has(pid)) known.set(pid, read(pid));
    return known.get(pid);
  };

  /** How a process got its stdin and stdout: its parent's, a pipe of its own to each, or otherwise. */
  const linkOf = ({ ends, parent }: Process) => {
    const above = find(parent)?.ends;
    if (!ends) return undefined;
    if (ends[0] === above?.[0] && ends[1] === above[1]) return "passed on";
    const piped = ends.every((end, at) => /^(?:pipe|socket):/.test(end) && end !== above?.[at]);
    return piped ? "own pipes" : undefined;
  };

  // Whatever T3 started is the agent or its launcher.
  const agents = new Set<string>();
  for (const pid of scope) if (find(find(pid)?.parent ?? "")?.isT3) agents.add(pid);
  for (const pid of scope) {
    if (!AGENT.test(find(pid)?.name ?? "")) continue;
    const chain: string[] = [];
    let at = pid;
    for (
      let process = find(at);
      process && linkOf(process) === "passed on" && !agents.has(at);
      process = find(at)
    ) {
      chain.push(at);
      at = process.parent;
      if (!LAUNCHER.test(find(at)?.name ?? "")) break;
      if (agents.has(at)) for (const each of chain) agents.add(each);
    }
  }

  const isHelper = (pid: string): boolean => {
    const process = find(pid);
    if (!process || agents.has(pid)) return false;
    if (!agents.has(process.parent))
      return linkOf(process) === "passed on" && isHelper(process.parent);
    // The second is the shell that ends a Claude whose server is gone.
    return linkOf(process) === "own pipes" || process.args.includes("t3-claude");
  };
  const names = [...scope].flatMap((pid) => {
    const process = find(pid);
    return process && !process.isT3 && !agents.has(pid) && !isHelper(pid) ? [process.name] : [];
  });
  return [...new Set(names)].slice(0, MAX_NAMES);
}
