import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath, resolveCommandPaths } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { parseSshConfigOutput } from "./command.ts";

// ssh adds descriptor-transfer diagnostics after the actual connection error.
export function socketFailureMessage(stderr: string): string {
  return stderr.match(/^(?:connect to host |Could not resolve hostname ).+$/mu)?.[0] ?? stderr;
}

// OpenSSH expands percent tokens and passes ProxyCommand to a shell. Only
// interpolate plain arguments, including when the app is installed under a path with spaces.
export function socketCommand(config: string, helper: string): string | undefined {
  const values = parseSshConfigOutput(config);
  const host = values.get("hostname") ?? "";
  const port = values.get("port") ?? "";
  const family = values.get("addressfamily") ?? "";
  const qos = values.get("ipqos")?.split(" ")[0] ?? "";
  const off = (key: string) => ["no", "false"].includes(values.get(key) ?? "");
  if (
    !/^\/[a-zA-Z0-9._+() /-]+$/u.test(helper) ||
    !/^[a-zA-Z0-9:][a-zA-Z0-9:._-]*$/u.test(host) ||
    !/^[1-9]\d{0,4}$/u.test(port) ||
    Number(port) > 65535 ||
    !["any", "inet", "inet6"].includes(family) ||
    !["none", "cs0", "af21", "ef"].includes(qos) ||
    !["true", "yes"].includes(values.get("controlmaster") ?? "") ||
    values.get("connectionattempts") !== "1" ||
    values.get("tcpkeepalive") !== "yes" ||
    ["proxycommand", "proxyjump", "bindaddress", "bindinterface"].some((key) => values.has(key)) ||
    !off("canonicalizehostname") ||
    !off("checkhostip") ||
    !off("nohostauthenticationforlocalhost") ||
    !off("permitlocalcommand") ||
    ["nohostauthenticationforproxycommand", "gssapitrustdns"].some(
      (key) => values.has(key) && !off(key),
    ) ||
    !off("hostbasedauthentication") ||
    !off("verifyhostkeydns") ||
    config.includes("${SHELL}") ||
    /^sendenv (?:SHELL|S?H?E?L?L?[?*])/mu.test(config)
  )
    return undefined;
  return `"${helper}" ${host} ${port} ${family} ${qos}`;
}

export function onlyProxyChanged(before: string, after: string, command: string): boolean {
  const values = parseSshConfigOutput(after);
  const rest = (config: string) =>
    config
      .split("\n")
      .filter((line) => !/^proxy(?:command|usefdpass) /u.test(line))
      .join("\n");
  return (
    values.get("proxycommand") === command &&
    ["true", "yes"].includes(values.get("proxyusefdpass") ?? "") &&
    rest(before) === rest(after)
  );
}

const configuration = Effect.fn("ssh/connect.configuration")(function* (
  args: ReadonlyArray<string>,
  shell: string,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make("/usr/bin/ssh", ["-G", ...args], {
      env: { SHELL: shell },
      extendEnv: true,
      stdin: "ignore",
      stderr: "ignore",
    }),
  );
  const [config, code] = yield* Effect.all(
    [child.stdout.pipe(Stream.decodeText(), Stream.mkString), child.exitCode],
    { concurrency: "unbounded" },
  );
  return code === 0 ? config : "";
}, Effect.scoped);

// Match rules can depend on the exact command and user. Inspect the final
// master invocation, not the initial alias lookup. Disable Match exec in
// both probes, just as syq does, and decline if the options differ.
export const socketProxy = Effect.fn("ssh/connect.socketProxy")(
  function* (helper: string, args: ReadonlyArray<string>) {
    const env = yield* HostProcess.Environment;
    if (env.LD_PRELOAD || env.DYLD_INSERT_LIBRARIES) return undefined;
    const [ssh] = yield* resolveCommandPaths("ssh", { until: () => true });
    if (ssh !== "/usr/bin/ssh" || !(yield* resolveCommandPath(helper))) return undefined;

    const before = yield* configuration(args, "/dev/null");
    const command = socketCommand(before, helper);
    if (!command) return undefined;
    const proxy = ["-o", "ProxyUseFdpass=yes", "-o", `ProxyCommand=${command}`];
    const after = yield* configuration([...proxy, ...args], "/dev/null/none");
    return onlyProxyChanged(before, after, command) ? proxy : undefined;
  },
  Effect.timeout("500 millis"),
  Effect.orElseSucceed(() => undefined),
);
