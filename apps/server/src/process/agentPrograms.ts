// @effect-diagnostics nodeBuiltinImport:off -- Thousands of tiny /proc reads, each far cheaper than a thread hop.
import * as NodeFS from "node:fs";

/** Undefined once the process is gone. Null if it runs but can't be looked at, as under sudo. */
function inspect(pid: string, read: (directory: string) => string) {
  try {
    return read(`/proc/${pid}`);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    return code === "ENOENT" || code === "ESRCH" ? undefined : null;
  }
}

/**
 * How many of a scope's processes the agent there started as commands. A child it talks to over
 * stdin and stdout, such as an MCP server, is its helper instead, with everything below it. Agents
 * give no command a pipe on both. A command that detached itself has lost its parent and counts.
 */
export function countPrograms(
  scope: ReadonlySet<string>,
  isT3Executable: (executable: string) => boolean,
): number {
  type Kind = "t3" | "agent" | "helper" | "program" | "gone";
  const kinds = new Map<string, Kind>();
  const link = (pid: string, name: string) =>
    inspect(pid, (directory) => NodeFS.readlinkSync(`${directory}/${name}`));
  const classify = (pid: string): Kind => {
    const executable = link(pid, "exe");
    const status = inspect(pid, (directory) => NodeFS.readFileSync(`${directory}/stat`, "utf8"));
    const command = inspect(pid, (directory) =>
      NodeFS.readFileSync(`${directory}/cmdline`, "utf8"),
    );
    if (executable === undefined || status === undefined || command === undefined) return "gone";
    if (executable === null || status === null || command === null) return "program";
    const args = command.split("\0");
    // An agent can run T3's own executable too, so only its host is taken for T3 in here.
    if (isT3Executable(executable) && (!scope.has(pid) || args.includes("__codex-host")))
      return "t3";
    const above = kindOf(status.slice(status.lastIndexOf(") ") + 2).split(" ")[1] ?? "0");
    if (above === "t3") return "agent";
    if (above !== "agent") return above === "helper" ? "helper" : "program";
    const talks = ["fd/0", "fd/1"].every((name) => /^(?:pipe|socket):/.test(link(pid, name) ?? ""));
    // The second is the shell that ends a Claude whose server is gone.
    return talks || args.includes("t3-claude") ? "helper" : "program";
  };
  const kindOf = (pid: string): Kind => {
    const known = kinds.get(pid) ?? classify(pid);
    kinds.set(pid, known);
    return known;
  };
  let count = 0;
  for (const pid of scope) if (kindOf(pid) === "program") count++;
  return count;
}
