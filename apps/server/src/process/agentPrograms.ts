// @effect-diagnostics nodeBuiltinImport:off -- Thousands of tiny /proc reads, each far cheaper than a thread hop.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

// These can start the agent as a child of their own instead of becoming it.
const LAUNCHER = /^(?:sh|dash|bash|zsh|node|bun|deno|volta-shim)$/;
const MAX_NAMES = 5;

interface Process {
  readonly parent: string;
  readonly name: string;
  readonly args: readonly string[];
  readonly isT3: boolean;
  /** Where stdin and stdout lead, if both can be told. */
  readonly stdio: string | undefined;
}

/**
 * Names of a scope's processes that the agent there started as commands, a few of them. A child it
 * talks to over stdin and stdout, such as an MCP server, is its helper instead, with everything below
 * it. Agents give no command a pipe on both. A command that detached itself has lost its parent and
 * counts.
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
    const ends = [link(pid, "fd/0"), link(pid, "fd/1")];
    const hidden = status === null || command === null || executable === null;
    const args = command?.split("\0") ?? [];
    return {
      // One that can't be looked at has no parent here, so nothing excuses it.
      parent: hidden ? "" : (status.slice(status.lastIndexOf(") ") + 2).split(" ")[1] ?? ""),
      name: executable
        ? NodePath.basename(executable.replace(/ \(deleted\)$/, ""))
        : (/\((.*)\)/s.exec(status ?? "")?.[1] ?? "unknown"),
      args,
      // An agent can run T3's own executable too, so only its host is taken for T3 in here.
      isT3:
        !hidden && isT3Executable(executable) && (!scope.has(pid) || args.includes("__codex-host")),
      stdio: ends.every((end) => typeof end === "string") ? ends.join() : undefined,
    };
  };
  const known = new Map<string, Process | undefined>();
  const find = (pid: string) => {
    if (!known.has(pid)) known.set(pid, read(pid));
    return known.get(pid);
  };

  const agents = new Set<string>();
  for (const pid of scope) if (find(find(pid)?.parent ?? "")?.isT3) agents.add(pid);
  // A launcher that stays passes its stdin and stdout on to the agent it is named after. Anything
  // else that shares them could be a command, and then hiding what is below it would lose a job.
  for (const pid of scope) {
    const process = find(pid);
    if (!process?.stdio || LAUNCHER.test(process.name)) continue;
    const passed = [pid];
    let named = false;
    let at = process.parent;
    for (;;) {
      const launcher = find(at);
      if (launcher?.stdio !== process.stdio || !LAUNCHER.test(launcher.name)) break;
      named ||= launcher.args.slice(0, 2).some((arg) => NodePath.parse(arg).name === process.name);
      if (agents.has(at)) {
        if (named) for (const each of passed) agents.add(each);
        break;
      }
      passed.push(at);
      at = launcher.parent;
    }
  }

  const helpers = new Map<string, boolean>();
  const isHelper = (pid: string): boolean => {
    const known = helpers.get(pid);
    if (known !== undefined) return known;
    const process = find(pid);
    const over = process?.parent ?? "";
    const talks = /^(?:pipe|socket):.*,(?:pipe|socket):/.test(process?.stdio ?? "");
    const helper =
      !agents.has(pid) &&
      (agents.has(over)
        ? // The second is the shell that ends a Claude whose server is gone.
          (talks && process?.stdio !== find(over)?.stdio) || !!process?.args.includes("t3-claude")
        : scope.has(over) && isHelper(over));
    helpers.set(pid, helper);
    return helper;
  };
  const names = [...scope].flatMap((pid) => {
    const process = find(pid);
    return process && !process.isT3 && !agents.has(pid) && !isHelper(pid) ? [process.name] : [];
  });
  return [...new Set(names)].slice(0, MAX_NAMES);
}
