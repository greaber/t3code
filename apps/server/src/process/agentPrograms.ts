// @effect-diagnostics nodeBuiltinImport:off -- Thousands of tiny /proc reads, each far cheaper than a thread hop.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

// These can start the agent as a child of their own instead of becoming it.
const LAUNCHER = /^(?:sh|dash|bash|zsh|node|bun|deno|volta-shim)$/;

/**
 * Names of a scope's processes that the agent there started as commands. A child it talks to over
 * stdin and stdout, such as an MCP server, is its helper instead, with everything below it. Agents
 * give no command a pipe on both. A command that detached itself has lost its parent and counts.
 */
export function findPrograms(
  scope: ReadonlySet<string>,
  isT3Executable: (executable: string) => boolean,
  proc = "/proc",
): string[] {
  type Kind = "t3" | "agent" | "helper" | "program" | "gone";
  interface Process {
    readonly kind: Kind;
    readonly name: string;
    readonly stdio: string | undefined;
  }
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
  const known = new Map<string, Process>();
  const classify = (pid: string): Process => {
    const status = inspect(pid, (directory) => NodeFS.readFileSync(`${directory}/stat`, "utf8"));
    const executable = link(pid, "exe");
    const command = inspect(pid, (directory) =>
      NodeFS.readFileSync(`${directory}/cmdline`, "utf8"),
    );
    const path = executable?.replace(/ \(deleted\)$/, "");
    const name =
      path === undefined
        ? (/\((.*)\)/s.exec(status ?? "")?.[1] ?? "unknown")
        : NodePath.basename(path);
    const ends = [link(pid, "fd/0"), link(pid, "fd/1")];
    const stdio = ends.join();
    const as = (kind: Kind): Process => ({ kind, name, stdio });
    if (executable === undefined || status === undefined || command === undefined)
      return as("gone");
    if (executable === null || status === null || command === null) return as("program");
    const args = command.split("\0");
    // An agent can run T3's own executable too, so only its host is taken for T3 in here.
    if (isT3Executable(executable) && (!scope.has(pid) || args.includes("__codex-host")))
      return as("t3");
    const above = find(status.slice(status.lastIndexOf(") ") + 2).split(" ")[1] ?? "0");
    if (above.kind === "t3") return as("agent");
    if (above.kind !== "agent") return as(above.kind === "helper" ? "helper" : "program");
    // The shell that ends a Claude whose server is gone.
    if (args.includes("t3-claude")) return as("helper");
    const talks = ends.every((end) => /^(?:pipe|socket):/.test(end ?? ""));
    // What a launcher passes its own stdin and stdout on to is the agent.
    if (stdio === above.stdio && (talks || LAUNCHER.test(above.name))) return as("agent");
    return as(talks ? "helper" : "program");
  };
  const find = (pid: string): Process => {
    const process = known.get(pid) ?? classify(pid);
    known.set(pid, process);
    return process;
  };
  return [...scope].map(find).flatMap(({ kind, name }) => (kind === "program" ? [name] : []));
}
