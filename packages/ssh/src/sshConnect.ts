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
    // This command inherits SHELL at login, even if its text is identical in ssh -G.
    values.has("knownhostscommand") ||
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

const guardShell = "/dev/null/t3-ssh-probe";

const configuration = Effect.fn("ssh/connect.configuration")(function* (
  args: ReadonlyArray<string>,
  env: NodeJS.ProcessEnv,
  guard = false,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make("/usr/bin/ssh", ["-G", ...(guard ? ["-vvv"] : []), ...args], {
      env,
      extendEnv: true,
      stdin: "ignore",
    }),
  );
  const [config, diagnostics, code] = yield* Effect.all(
    [
      child.stdout.pipe(Stream.decodeText(), Stream.mkString),
      child.stderr.pipe(Stream.decodeText(), Stream.mkString),
      child.exitCode,
    ],
    { concurrency: "unbounded" },
  );
  // An Include selected by SHELL could hide a Match exec from the guard.
  if (
    code !== 0 ||
    (guard && (diagnostics.includes(guardShell) || diagnostics.includes("${SHELL}")))
  )
    return "";
  return config;
}, Effect.scoped);

export const socketProxy = Effect.fn("ssh/connect.socketProxy")(
  function* (helper: string, args: ReadonlyArray<string>, childEnv: NodeJS.ProcessEnv) {
    const env = yield* HostProcess.Environment;
    if (env.LD_PRELOAD || env.DYLD_INSERT_LIBRARIES) return undefined;
    const [ssh] = yield* resolveCommandPaths("ssh", { until: () => true });
    if (ssh !== "/usr/bin/ssh" || !(yield* resolveCommandPath(helper))) return undefined;

    // First reject Match exec without running its commands. Only the two
    // real launch environments below can establish equivalent SSH settings.
    const guard = yield* configuration(args, { ...childEnv, SHELL: guardShell }, true);
    const command = socketCommand(guard, helper);
    if (!command) return undefined;
    const proxy = {
      args: ["-o", "ProxyUseFdpass=yes", "-o", `ProxyCommand=${command}`, ...args],
      env: { ...childEnv, SHELL: "/bin/sh" },
    };
    const [before, after] = yield* Effect.all(
      [configuration(args, childEnv), configuration(proxy.args, proxy.env)],
      { concurrency: "unbounded" },
    );
    return socketCommand(before, helper) === command && onlyProxyChanged(before, after, command)
      ? proxy
      : undefined;
  },
  Effect.timeout("500 millis"),
  Effect.orElseSucceed(() => undefined),
);
