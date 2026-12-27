// @effect-diagnostics nodeBuiltinImport:off - Runs the generated runner in a real shell.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { DATABASE_MIGRATION_PROGRESS_MESSAGE } from "@t3tools/shared/databaseMigrationLog";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Result from "effect/Result";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { captureLauncher, captureLauncherFor, runLauncher } from "./launcherTestHarness.ts";
import * as SshAuth from "./auth.ts";
import { remoteStateKey, shellSingleQuote } from "./command.ts";
import { SshCommandError, SshPasswordPromptError, SshReadinessError } from "./errors.ts";
import * as SshTunnel from "./tunnel.ts";

const isSshCommandError = Schema.is(SshCommandError);

it.each(["truncated", "unfinished"] as const)(
  "handles a %s SSH launcher readiness response",
  async (kind) => {
    const launch = SshTunnel.buildRemoteLaunchScript({ nodeScriptPath: "/test/server.mjs" });
    const probe = launch.match(
      /<<'NODE'\n(const http = require\("node:http"\);[\s\S]*?)\nNODE/,
    )?.[1];
    assert.isString(probe);

    let requests = 0;
    await using server = NodeHttp.createServer((_request, response) => {
      if (++requests === 1) {
        response.writeHead(200);
        response.write("partial", () => {
          if (kind === "truncated") response.socket?.destroy();
        });
        return;
      }
      response.end("ready");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as NodeNet.AddressInfo;
    const exitCode = await new Promise<number | string | undefined>((resolve) => {
      const child = NodeChildProcess.execFile(
        process.execPath,
        [
          "-",
          String(port),
          kind === "truncated" ? "2000" : "500",
          kind === "truncated" ? "300" : "10000",
        ],
        { timeout: 3000 },
        (error) => resolve(error === null ? 0 : (error.code ?? undefined)),
      );
      child.stdin!.end(probe);
    });
    assert.equal(exitCode, kind === "truncated" ? 0 : 1);
    if (kind === "truncated") assert.equal(requests, 2);
    else assert.isAtLeast(requests, 1);
  },
);

const makeSuccessfulProcess = (stdout: string) => {
  const stdoutStream = Stream.make(new TextEncoder().encode(stdout));
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(123),
    stdout: stdoutStream,
    stderr: Stream.empty,
    all: stdoutStream,
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    stdin: Sink.drain,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void),
  });
};

const makeRunningProcess = (onKill: () => void) => {
  let finish: ((exitCode: ChildProcessSpawner.ExitCode) => void) | null = null;
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(123),
    stdout: Stream.empty,
    stderr: Stream.empty,
    all: Stream.empty,
    exitCode: Effect.callback<ChildProcessSpawner.ExitCode>((resume) => {
      finish = (exitCode) => resume(Effect.succeed(exitCode));
      return Effect.sync(() => {
        finish = null;
      });
    }),
    isRunning: Effect.succeed(true),
    kill: () =>
      Effect.sync(() => {
        onKill();
        finish?.(ChildProcessSpawner.ExitCode(143));
      }),
    stdin: Sink.drain,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void),
  });
};

const testHttpClient = HttpClient.make((request) =>
  Effect.succeed(HttpClientResponse.fromWeb(request, new Response("", { status: 200 }))),
);

const hangingHttpClient = HttpClient.make(() => Effect.never);

const testNetService = NetService.NetService.of({
  canListenOnHost: () => Effect.succeed(true),
  probeListenOnHost: () => Effect.succeed(true),
  isPortAvailableOnLoopback: () => Effect.succeed(true),
  hasListenerOnHost: () => Effect.succeed(true),
  reserveLoopbackPort: () => Effect.succeed(41_773),
  findAvailablePort: (preferred) => Effect.succeed(preferred),
});

function commandArgs(command: ChildProcess.Command): ReadonlyArray<string> {
  return command._tag === "StandardCommand" ? command.args.map(String) : [];
}

const ARCHIVE = { archiveVersion: "1.2.3-preview.20260911.4" } as const;

// Emulates `t3 serve`: it takes the home owner lock at startup, then binds
// once a second server has tried the same home (or after 2s), so a concurrent
// launch always sees the home still unclaimed. Like the real server, it
// publishes server-runtime.json after it starts answering HTTP, if at all.
const fakeT3Serve = (publishDelayMs: number | null) => `const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const args = process.argv.slice(2);
const port = Number(args[args.indexOf("--port") + 1]);
const userdata = path.join(args[args.indexOf("--base-dir") + 1], "userdata");
const servers = path.join(process.env.HOME, "servers");
fs.mkdirSync(userdata, { recursive: true });
fs.appendFileSync(servers, process.pid + "\\n");
try {
  fs.writeFileSync(path.join(userdata, "server.lock"), String(process.pid), { flag: "wx" });
} catch {
  console.error("ServerAlreadyRunningError: another server owns " + userdata);
  process.exit(1);
}
setTimeout(() => process.exit(0), 60_000);
const serve = (tries) => {
  if (tries > 0 && fs.readFileSync(servers, "utf8").trim().split("\\n").length < 2) {
    setTimeout(() => serve(tries - 1), 50);
    return;
  }
  http.createServer((_, response) => response.end()).listen(port, "127.0.0.1", () => {
    const origin = "http://127.0.0.1:" + port;
    ${publishDelayMs === null ? "return;" : ""}
    setTimeout(() => {
      fs.writeFileSync(path.join(userdata, "server-runtime.json"), JSON.stringify({ pid: process.pid, port, origin }));
    }, ${publishDelayMs});
  });
};
serve(40);
`;

// A release archive's `t3` installed in its runtime directory, named by its version.
const fakeT3Runtime = `#!/usr/bin/env node
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const path = require("node:path");
const version = path.basename(__dirname);
const [command, ...args] = process.argv.slice(2);
fs.appendFileSync(path.join(process.env.HOME, "t3-starts"), command + "\\n");
const option = (name) => args[args.indexOf(name) + 1];
if (command === "--version") {
  console.log(version);
} else if (command === "auth") {
  console.log(JSON.stringify({ credential: "paired-by-" + version }));
} else if (command === "__ssh-helper" && args[0] === "pick-port") {
  const server = net.createServer().listen(0, "127.0.0.1", () => {
    process.stdout.write(String(server.address().port));
    server.close();
  });
} else if (command === "__ssh-helper" && args[0] === "wait-ready") {
  const deadline = Date.now() + Number(args[2]);
  const probe = () =>
    http
      .get({ host: "127.0.0.1", port: Number(args[1]), path: "/" }, (response) => {
        response.resume();
        process.exit(0);
      })
      .on("error", () => (Date.now() < deadline ? setTimeout(probe, 50) : process.exit(1)));
  probe();
} else if (command === "__ssh-helper" && args[0] === "runtime-port") {
  try {
    const runtime = JSON.parse(fs.readFileSync(args[1], "utf8"));
    process.kill(runtime.pid, 0);
    process.stdout.write(runtime.pid + " " + runtime.port);
  } catch {
    process.exit(1);
  }
} else if (command === "serve") {
  const port = Number(option("--port"));
  const userdata = path.join(option("--base-dir"), "userdata");
  fs.mkdirSync(userdata, { recursive: true });
  fs.appendFileSync(path.join(process.env.HOME, "servers"), process.pid + "\\n");
  setTimeout(() => process.exit(0), 60_000);
  http.createServer((_, response) => response.end()).listen(port, "127.0.0.1", () => {
    const runtime = { pid: process.pid, port, origin: "http://127.0.0.1:" + port, serverVersion: version };
    fs.writeFileSync(path.join(userdata, "server-runtime.json"), JSON.stringify(runtime));
  });
} else {
  process.exit(2);
}
`;

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const killAll = (pids: ReadonlyArray<number>) => {
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
};

// The launch's POSIX bootstrap without the account login shell around it, so the
// test machine's login profile cannot move HOME.
const launchStateKey = (command: ChildProcess.Command) =>
  /exec sh -s -- ([^"]+)"/u.exec(commandArgs(command).join(" "))?.[1];

// Runs the remote half of an SSH launch as a local shell
// whose HOME is the given directory. Every launch after the first starts once
// a server is running (or after 10s), which lines up the race deterministically.
const localRemoteShellLayer = (home: string) =>
  Layer.effect(
    ChildProcessSpawner.ChildProcessSpawner,
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      let launches = 0;
      return ChildProcessSpawner.make((command) => {
        if (command._tag !== "StandardCommand") return spawner.spawn(command);
        const gate =
          launches++ === 0
            ? ""
            : 'i=0; while [ ! -s "$HOME/servers" ] && [ "$i" -lt 200 ]; do sleep 0.05; i=$((i+1)); done; ';
        return spawner.spawn(
          ChildProcess.make(
            "sh",
            ["-c", `${gate}exec sh -s -- "$1"`, "sh", launchStateKey(command) ?? ""],
            {
              ...command.options,
              env: { ...command.options.env, HOME: home },
              // Like an SSH session ending, the shell's exit leaves its nohup'd server running.
              detached: false,
            },
          ),
        );
      });
    }),
  );

const managerOnRemoteShell = (home: string) =>
  SshTunnel.SshEnvironmentManager.layer().pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        localRemoteShellLayer(home),
        Layer.succeed(HttpClient.HttpClient, testHttpClient),
        Layer.succeed(NetService.NetService, testNetService),
        SshAuth.SshPasswordPrompt.disabledLayer,
      ),
    ),
  );

describe("ssh tunnel scripts", () => {
  it.effect("connects and reuses a healthy tunnel when HTTP replies take 2.5 seconds", () =>
    Effect.gen(function* () {
      let tunnels = 0;
      let kills = 0;
      let remoteStops = 0;
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.sync(() => {
          const args = commandArgs(command);
          if (args.includes("-N")) {
            tunnels += 1;
            return makeRunningProcess(() => {
              kills += 1;
            });
          }
          if (args.at(-1) === "-s") remoteStops += 1;
          return makeSuccessfulProcess('{"remotePort":3773,"serverKind":"managed"}\n');
        }),
      );
      const requests = yield* Queue.unbounded<void>();
      const slowHttpClient = HttpClient.make((request) =>
        Queue.offer(requests, undefined).pipe(
          Effect.andThen(Effect.sleep("2500 millis")),
          Effect.as(HttpClientResponse.fromWeb(request, new Response("", { status: 200 }))),
        ),
      );
      const layer = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Layer.succeed(HttpClient.HttpClient, slowHttpClient),
        Layer.succeed(NetService.NetService, testNetService),
        SshAuth.SshPasswordPrompt.disabledLayer,
        SshTunnel.SshEnvironmentManager.layer({ resolveCliRunner: Effect.succeed(ARCHIVE) }),
      );
      yield* Effect.gen(function* () {
        const manager = yield* SshTunnel.SshEnvironmentManager;
        const target = { alias: "devbox", hostname: "devbox", username: null, port: null };
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const connection = yield* Effect.forkChild(
            manager.ensureEnvironment(target).pipe(Effect.timeoutOption("3 seconds")),
          );
          yield* Queue.take(requests);
          yield* TestClock.adjust("3 seconds");
          const result = yield* Fiber.join(connection);
          assert.isTrue(Option.isSome(result), "A healthy slow tunnel must become ready.");
        }
        assert.equal(tunnels, 1);
        assert.equal(kills, 0);
      }).pipe(Effect.provide(layer), Effect.scoped);
      // Quitting the app closes the manager: it drops the tunnel but leaves agent work running.
      assert.equal(kills, 1);
      assert.equal(remoteStops, 0);
    }),
  );

  // The first tunnel listens on 41773 and each replacement on the next port.
  const slowLinkHarness = Effect.fn("slowLinkHarness")(function* () {
    const spawned: Array<{ port: number; killed: boolean; liveAtSpawn: number }> = [];
    const unanswered = new Set<number>();
    const refused = new Set<number>();
    let nextPort = 41_773;
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.sync(() => {
        const args = commandArgs(command);
        if (args.includes("-N")) {
          const port = Number(args[args.indexOf("-L") + 1]!.split(":")[0]);
          const liveAtSpawn = spawned.filter((tunnel) => !tunnel.killed).length;
          const record = { port, killed: false, liveAtSpawn };
          spawned.push(record);
          return makeRunningProcess(() => {
            record.killed = true;
          });
        }
        return makeSuccessfulProcess('{"remotePort":3773,"serverKind":"managed"}\n');
      }),
    );
    const requests = yield* Queue.unbounded<number>();
    const oldResponse = yield* Deferred.make<void>();
    const httpClient = HttpClient.make((request) => {
      const port = Number(new URL(request.url).port);
      const response = HttpClientResponse.fromWeb(request, new Response("", { status: 200 }));
      return unanswered.has(port)
        ? Queue.offer(requests, port).pipe(
            Effect.andThen(port === 41_773 ? Deferred.await(oldResponse) : Effect.never),
            Effect.as(response),
          )
        : Effect.succeed(response);
    });
    const layer = Layer.mergeAll(
      NodeServices.layer,
      NodeCrypto.layer,
      Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Layer.succeed(HttpClient.HttpClient, httpClient),
      Layer.succeed(
        NetService.NetService,
        NetService.NetService.of({
          ...testNetService,
          reserveLoopbackPort: () => Effect.sync(() => nextPort++),
          hasListenerOnHost: (port) => Effect.sync(() => !refused.has(port)),
        }),
      ),
      SshAuth.SshPasswordPrompt.disabledLayer,
      SshTunnel.SshEnvironmentManager.layer({ resolveCliRunner: Effect.succeed(ARCHIVE) }),
    );
    const target = { alias: "devbox", hostname: "devbox", username: null, port: null };
    // Starts an ensure whose reuse probe of the current tunnel goes unanswered.
    const ensureAfterSlowProbe = Effect.gen(function* () {
      const manager = yield* SshTunnel.SshEnvironmentManager;
      yield* Queue.clear(requests);
      const connection = yield* Effect.forkChild(Effect.result(manager.ensureEnvironment(target)));
      yield* Queue.take(requests);
      yield* TestClock.adjust("10 seconds");
      return connection;
    });
    // The replacement launches through real file and process setup before it probes.
    const replacementProbed = Queue.take(requests).pipe(
      Effect.repeat({ until: (port) => port === 41_774 }),
    );
    return {
      spawned,
      unanswered,
      refused,
      layer,
      target,
      ensureAfterSlowProbe,
      replacementProbed,
      oldResponse,
    };
  });

  it.effect("switches to a replacement tunnel that answers before the slow one", () =>
    Effect.gen(function* () {
      const harness = yield* slowLinkHarness();
      yield* Effect.gen(function* () {
        const manager = yield* SshTunnel.SshEnvironmentManager;
        yield* manager.ensureEnvironment(harness.target);
        harness.unanswered.add(41_773);
        const result = yield* Fiber.join(yield* harness.ensureAfterSlowProbe);
        assert.isTrue(Result.isSuccess(result));
        if (Result.isSuccess(result)) {
          assert.equal(result.success.httpBaseUrl, "http://127.0.0.1:41774/");
        }
        // The slow tunnel stayed up until its replacement answered.
        assert.deepEqual(harness.spawned, [
          { port: 41_773, killed: true, liveAtSpawn: 0 },
          { port: 41_774, killed: false, liveAtSpawn: 1 },
        ]);
        const again = yield* manager.ensureEnvironment(harness.target);
        assert.equal(again.httpBaseUrl, "http://127.0.0.1:41774/");
        assert.equal(harness.spawned.length, 2);

        // A tunnel whose forward refuses connections is dead: replaced without a race.
        harness.unanswered.add(41_774);
        harness.refused.add(41_774);
        const replaced = yield* Fiber.join(yield* harness.ensureAfterSlowProbe);
        assert.isTrue(Result.isSuccess(replaced));
        assert.deepEqual(harness.spawned.slice(1), [
          { port: 41_774, killed: true, liveAtSpawn: 1 },
          { port: 41_775, killed: false, liveAtSpawn: 0 },
        ]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("keeps the slow tunnel and stops the replacement when the slow one answers first", () =>
    Effect.gen(function* () {
      const harness = yield* slowLinkHarness();
      yield* Effect.gen(function* () {
        const manager = yield* SshTunnel.SshEnvironmentManager;
        yield* manager.ensureEnvironment(harness.target);
        harness.unanswered.add(41_773);
        harness.unanswered.add(41_774);
        const connection = yield* harness.ensureAfterSlowProbe;
        // The replacement is waiting on its readiness probe; the old link recovers.
        yield* harness.replacementProbed;
        yield* Deferred.succeed(harness.oldResponse, undefined);
        const result = yield* Fiber.join(connection);
        assert.isTrue(Result.isSuccess(result));
        if (Result.isSuccess(result)) {
          assert.equal(result.success.httpBaseUrl, "http://127.0.0.1:41773/");
        }
        assert.deepEqual(harness.spawned, [
          { port: 41_773, killed: false, liveAtSpawn: 0 },
          { port: 41_774, killed: true, liveAtSpawn: 1 },
        ]);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("keeps a live tunnel when neither it nor the replacement answers", () =>
    Effect.gen(function* () {
      const harness = yield* slowLinkHarness();
      yield* Effect.gen(function* () {
        const manager = yield* SshTunnel.SshEnvironmentManager;
        yield* manager.ensureEnvironment(harness.target);
        harness.unanswered.add(41_773);
        harness.unanswered.add(41_774);
        const connection = yield* harness.ensureAfterSlowProbe;
        yield* harness.replacementProbed;
        yield* TestClock.adjust("30 seconds");
        const result = yield* Fiber.join(connection);
        assert.isTrue(Result.isFailure(result));
        if (Result.isFailure(result)) {
          assert.instanceOf(result.failure, SshReadinessError);
          assert.include(result.failure.message, "Keeping the current one");
        }
        assert.deepEqual(harness.spawned, [
          { port: 41_773, killed: false, liveAtSpawn: 0 },
          { port: 41_774, killed: true, liveAtSpawn: 1 },
        ]);
        // Once it answers again, the kept tunnel is reused.
        harness.unanswered.delete(41_773);
        const again = yield* manager.ensureEnvironment(harness.target);
        assert.equal(again.httpBaseUrl, "http://127.0.0.1:41773/");
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  // Counts the ssh processes that open their own connection to the host.
  const controlMasterHarness = Effect.fn("controlMasterHarness")(function* (input: {
    readonly controlSocketDirectory: string | undefined;
    readonly masterStderr?: string;
  }) {
    const spawned: Array<ReadonlyArray<string>> = [];
    const masters: Array<{ controlPath: string; killed: boolean }> = [];
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.sync(() => {
        const args = commandArgs(command);
        spawned.push(args);
        if (args.includes("ControlMaster=yes")) {
          const controlPath = args.find((arg) => arg.startsWith("ControlPath="))!.slice(12);
          if (input.masterStderr !== undefined) {
            return {
              ...makeSuccessfulProcess(""),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(255)),
              stderr: Stream.make(new TextEncoder().encode(input.masterStderr)),
            };
          }
          const master = { controlPath, killed: false };
          masters.push(master);
          NodeFS.writeFileSync(controlPath, "");
          return makeRunningProcess(() => {
            master.killed = true;
          });
        }
        if (args.includes("-N")) return makeRunningProcess(() => {});
        if (args.includes("-c") && launchStateKey(command) === undefined)
          return makeSuccessfulProcess('{"credential":"PAIRED"}\n');
        return makeSuccessfulProcess('{"remotePort":3773,"serverKind":"managed"}\n');
      }),
    );
    const refused = new Set<number>();
    const refusedProbes = yield* Queue.unbounded<void>();
    let httpRequests = 0;
    let nextPort = 41_773;
    const layer = Layer.mergeAll(
      NodeServices.layer,
      NodeCrypto.layer,
      Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          ++httpRequests > 0 && refused.has(Number(new URL(request.url).port))
            ? Queue.offer(refusedProbes, undefined).pipe(
                Effect.andThen(
                  Effect.fail(
                    new HttpClientError.HttpClientError({
                      reason: new HttpClientError.TransportError({ request }),
                    }),
                  ),
                ),
              )
            : Effect.succeed(
                HttpClientResponse.fromWeb(request, new Response("", { status: 200 })),
              ),
        ),
      ),
      Layer.succeed(
        NetService.NetService,
        NetService.NetService.of({
          ...testNetService,
          reserveLoopbackPort: () => Effect.sync(() => nextPort++),
          hasListenerOnHost: (port) => Effect.sync(() => !refused.has(port)),
        }),
      ),
      SshAuth.SshPasswordPrompt.disabledLayer,
      SshTunnel.SshEnvironmentManager.layer({
        resolveCliRunner: Effect.succeed(ARCHIVE),
        ...(input.controlSocketDirectory === undefined
          ? {}
          : { controlSocketDirectory: input.controlSocketDirectory }),
      }),
    );
    // Commands over a master cannot connect on their own (ProxyCommand=false).
    const connections = () =>
      spawned.filter((args) => !args.includes("-G") && !args.includes("ProxyCommand=false")).length;
    return {
      spawned,
      masters,
      refused,
      refusedProbes,
      layer,
      connections,
      httpRequests: () => httpRequests,
    };
  });

  it.effect.each([
    { mode: "plain connections", useControlMaster: false, connections: 4 },
    { mode: "one control master", useControlMaster: true, connections: 1 },
  ])("connect, pair, and disconnect open $connections ssh connection(s) with $mode", (row) =>
    Effect.gen(function* () {
      const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cm-"));
      const controlDirectory = NodePath.join(directory, "c");
      // A socket left by a crashed app.
      NodeFS.mkdirSync(controlDirectory);
      const stale = NodePath.join(controlDirectory, "stale");
      NodeFS.writeFileSync(stale, "");
      try {
        const harness = yield* controlMasterHarness({
          controlSocketDirectory: row.useControlMaster ? controlDirectory : undefined,
        });
        yield* Effect.gen(function* () {
          const manager = yield* SshTunnel.SshEnvironmentManager;
          const target = { alias: "devbox", hostname: "devbox", username: null, port: null };
          // Launch, tunnel forward, and pairing, then stopping the server.
          const result = yield* manager.ensureEnvironment(target, { issuePairingToken: true });
          assert.equal(result.pairingToken, "PAIRED");
          // The launch already saw the server answer; only plain tunnels probe through the forward.
          assert.equal(harness.httpRequests(), row.useControlMaster ? 0 : 1);
          const [master] = harness.masters;
          if (row.useControlMaster) assert.isFalse(master!.killed);
          yield* manager.disconnectEnvironment(target);
          assert.equal(harness.connections(), row.connections);
          if (!row.useControlMaster) return;

          assert.isTrue(master!.killed);
          assert.isFalse(NodeFS.existsSync(stale));
          assert.isTrue(
            harness.spawned.some(
              (args) => args.includes("exit") && args.includes(`ControlPath=${stale}`),
            ),
          );
          // Options from the user's ssh config (ControlMaster auto, ControlPersist)
          // cannot hand the forward to another master or fork it into the background.
          for (const args of harness.spawned.filter((entry) => !entry.includes("-G"))) {
            const controlPath = args.find((arg) => arg.startsWith("ControlPath="));
            assert.isDefined(controlPath);
            if (args.includes("-N")) {
              assert.includeMembers([...args], ["ControlMaster=yes", "ControlPersist=no"]);
            } else {
              assert.includeMembers([...args], ["ControlMaster=no", "ProxyCommand=false"]);
            }
          }
          assert.isTrue(harness.spawned.some((args) => args.includes("forward")));

          // A dead tunnel's replacement gets its own master.
          yield* manager.ensureEnvironment(target);
          const live = harness.masters[1]!;
          harness.refused.add(41_774);
          const replacing = yield* Effect.forkChild(manager.ensureEnvironment(target));
          yield* Queue.take(harness.refusedProbes);
          yield* TestClock.adjust("10 seconds");
          yield* Fiber.join(replacing);
          assert.equal(harness.connections(), 3);
          assert.equal(harness.masters.length, 3);
          assert.notEqual(harness.masters[2]!.controlPath, live.controlPath);
          assert.isTrue(live.killed);
          assert.isFalse(NodeFS.existsSync(live.controlPath));
        }).pipe(Effect.provide(harness.layer), Effect.scoped);
        // Quitting stops every master and removes its socket.
        assert.isTrue(harness.masters.every((master) => master.killed));
        if (row.useControlMaster) assert.deepEqual(NodeFS.readdirSync(controlDirectory), []);
      } finally {
        NodeFS.rmSync(directory, { recursive: true, force: true });
      }
    }),
  );

  it.effect("falls back to plain connections when ssh cannot create the control socket", () =>
    Effect.gen(function* () {
      const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cm-"));
      try {
        const harness = yield* controlMasterHarness({
          controlSocketDirectory: directory,
          masterStderr: `unix_listener: cannot bind to path ${directory}/x: Address already in use`,
        });
        yield* Effect.gen(function* () {
          const manager = yield* SshTunnel.SshEnvironmentManager;
          const result = yield* manager.ensureEnvironment({
            alias: "devbox",
            hostname: "devbox",
            username: null,
            port: null,
          });
          assert.equal(result.httpBaseUrl, "http://127.0.0.1:41773/");
          assert.isTrue(harness.spawned.some((args) => args.includes("ControlMaster=yes")));
          const tunnel = harness.spawned.find((args) => args.includes("-L"));
          assert.include(tunnel ?? [], "ControlPath=none");
        }).pipe(Effect.provide(harness.layer), Effect.scoped);
      } finally {
        NodeFS.rmSync(directory, { recursive: true, force: true });
      }
    }),
  );

  it.live("distinguishes an incompatible remote Node from a missing executable", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ssh-node-" });
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      for (const missing of [false, true]) {
        const nodeFixture = missing
          ? "command() { return 1; }; "
          : 'node() { cat >/dev/null; printf "Remote node 18.20.8 does not satisfy required range >=999.0.0.\\n" >&2; return 1; }; ';
        const remoteShell = ChildProcessSpawner.make((command) => {
          if (command._tag !== "StandardCommand") return spawner.spawn(command);
          return spawner.spawn(
            ChildProcess.make(
              "sh",
              ["-c", `${nodeFixture}eval "$(cat)"`, "sh", ...commandArgs(command).slice(-1)],
              {
                ...command.options,
                env: {
                  ...command.options.env,
                  HOME: home,
                  NVM_DIR: NodePath.join(home, ".nvm"),
                  FNM_DIR: NodePath.join(home, ".fnm"),
                  VOLTA_HOME: NodePath.join(home, ".volta"),
                },
              },
            ),
          );
        });
        const result = yield* SshTunnel.launchOrReuseRemoteServer(
          { alias: "devbox", hostname: "devbox", username: null, port: null },
          undefined,
          { nodeScriptPath: "/unused/server.ts", nodeEngineRange: ">=999.0.0" },
        ).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, remoteShell),
          Effect.result,
        );
        assert.isTrue(Result.isFailure(result));
        if (!Result.isFailure(result)) return;
        assert.isTrue(isSshCommandError(result.failure));
        if (!isSshCommandError(result.failure)) return;
        assert.equal(result.failure.exitCode, 1);
        assert.equal(result.failure.stderr.includes("missing node on PATH"), missing);
        assert.equal(
          result.failure.stderr.includes("does not satisfy required range >=999.0.0"),
          !missing,
        );
      }
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.live("reports only the failed launch's own output, not an earlier launch's log", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ssh-launch-log-" });
      const target = { alias: "devbox", hostname: "devbox", username: null, port: null };
      const stateDir = NodePath.join(home, ".t3", "ssh-launch", yield* remoteStateKey(target));
      const bin = NodePath.join(home, "bin");
      yield* fs.makeDirectory(stateDir, { recursive: true });
      yield* fs.makeDirectory(bin);
      yield* fs.writeFileString(NodePath.join(stateDir, "server.log"), "EARLIER_LAUNCH\n");
      // The new server exits without output. Readiness then fails after a process from the
      // earlier launch writes through the log descriptor it still holds (fd 3).
      yield* fs.writeFileString(
        NodePath.join(bin, "node"),
        '#!/bin/sh\n[ "$1" = - ] || exit 0\ncat >/dev/null\ncase "$2" in\n  */port) echo 37731 ;;\n  37731) { printf "EARLIER_PROCESS\\n" >&3; } 2>/dev/null; exit 1 ;;\n  *) exit 1 ;;\nesac\n',
        { mode: 0o755 },
      );
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const remoteShell = ChildProcessSpawner.make((command) => {
        if (command._tag !== "StandardCommand") return spawner.spawn(command);
        return spawner.spawn(
          ChildProcess.make(
            "sh",
            [
              "-c",
              'exec 3>>"$1/server.log"; exec sh -s -- "$2"',
              "sh",
              stateDir,
              launchStateKey(command) ?? "",
            ],
            {
              ...command.options,
              env: { HOME: home, PATH: `${bin}:${process.env.PATH ?? ""}` },
              extendEnv: false,
            },
          ),
        );
      });
      const result = yield* SshTunnel.launchOrReuseRemoteServer(target, undefined, {
        nodeScriptPath: "/unused/server.ts",
      }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, remoteShell),
        Effect.result,
      );
      assert.isTrue(Result.isFailure(result));
      if (!Result.isFailure(result)) return;
      assert.isTrue(isSshCommandError(result.failure));
      if (!isSshCommandError(result.failure)) return;
      assert.include(result.failure.stderr, "It wrote nothing to");
      assert.notInclude(result.failure.stderr, "EARLIER_LAUNCH");
      assert.notInclude(result.failure.stderr, "EARLIER_PROCESS");
      for (const [path, mode] of [
        [stateDir, 0o700],
        [NodePath.join(stateDir, "server.log"), 0o600],
      ] as const) {
        assert.equal((yield* fs.stat(path)).mode & 0o777, mode, path);
      }
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it("rejects archive versions that are not a single exact version segment", () => {
    for (const archiveVersion of [
      "../other",
      "1.2.3/evil",
      "1.2.3\\evil",
      "1.2.3-preview.1 x",
      "1.2.3-preview.1\nrm -rf /",
      "v1.2.3",
    ]) {
      assert.throws(
        () => SshTunnel.buildRemoteT3RunnerScript({ archiveVersion }),
        SshTunnel.SshInvalidArchiveVersionError,
        undefined,
        archiveVersion,
      );
    }
    assert.include(
      SshTunnel.buildRemoteT3RunnerScript(ARCHIVE),
      "T3_ARCHIVE_VERSION='1.2.3-preview.20260911.4'",
    );
  });

  it.each([
    { host: "Darwin x86_64", system: "Darwin", machine: "x86_64", downloads: false },
    { host: "Darwin arm64", system: "Darwin", machine: "arm64", downloads: true },
  ])(
    "only downloads a release archive the host can run: $host",
    ({ system, machine, downloads }) => {
      const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-ssh-runner-"));
      try {
        const bin = NodePath.join(root, "bin");
        NodeFS.mkdirSync(bin);
        NodeFS.mkdirSync(NodePath.join(root, "home"));
        NodeFS.writeFileSync(
          NodePath.join(bin, "uname"),
          `#!/bin/sh\ncase "$1" in -s) echo ${system} ;; -m) echo ${machine} ;; esac\n`,
          { mode: 0o755 },
        );
        NodeFS.writeFileSync(
          NodePath.join(bin, "curl"),
          '#!/bin/sh\necho "download attempt $*" >&2\nexit 22\n',
          { mode: 0o755 },
        );
        const runner = NodePath.join(root, "run-t3.sh");
        NodeFS.writeFileSync(runner, SshTunnel.buildRemoteT3RunnerScript(ARCHIVE));
        const result = NodeChildProcess.spawnSync("sh", [runner, "--version"], {
          encoding: "utf8",
          env: { HOME: NodePath.join(root, "home"), PATH: `${bin}:${process.env.PATH ?? ""}` },
        });
        assert.notEqual(result.status, 0);
        if (downloads) {
          assert.include(result.stderr, "download attempt");
          // Slow links get no total deadline; only a stalled transfer fails.
          assert.include(result.stderr, "--speed-limit 1024 --speed-time 60");
          assert.notInclude(result.stderr, "--max-time");
          // A bare curl error does not tell the user that t3 itself could not be downloaded.
          assert.include(result.stderr, ARCHIVE.archiveVersion);
          assert.include(result.stderr, "https://github.com/greaber/t3code/releases/download");
        } else {
          assert.notInclude(result.stderr, "download attempt");
          assert.include(result.stderr, "has no t3 release archive.");
        }
      } finally {
        NodeFS.rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it.each([
    { installed: ARCHIVE.archiveVersion, status: 0, reuses: true },
    { installed: ARCHIVE.archiveVersion, status: 1, reuses: false },
    { installed: "9.9.9", status: 0, reuses: false },
  ])(
    "reuses a host t3 only at exactly the requested version: installed $installed, status $status",
    ({ installed, status, reuses }) => {
      const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-ssh-runner-"));
      try {
        const bin = NodePath.join(root, "bin");
        NodeFS.mkdirSync(bin);
        NodeFS.mkdirSync(NodePath.join(root, "home"));
        // A host the release archive cannot run on, so only reuse can succeed.
        NodeFS.writeFileSync(
          NodePath.join(bin, "uname"),
          `#!/bin/sh\ncase "$1" in -s) echo Darwin ;; -m) echo x86_64 ;; esac\n`,
          { mode: 0o755 },
        );
        NodeFS.writeFileSync(
          NodePath.join(bin, "t3"),
          `#!/bin/sh
if [ "$1" = --version ]; then
  echo "t3 v${installed}"
  if [ "$T3_SSH_VERSION_QUERY" = 1 ]; then exit 0; fi
  exit ${status}
fi
[ -z "$T3_SSH_VERSION_QUERY" ] || exit 3
echo "host t3 $*"
`,
          { mode: 0o755 },
        );
        const runner = NodePath.join(root, "run-t3.sh");
        NodeFS.writeFileSync(runner, SshTunnel.buildRemoteT3RunnerScript(ARCHIVE));
        const env = { HOME: NodePath.join(root, "home"), PATH: `${bin}:${process.env.PATH ?? ""}` };
        if (installed === ARCHIVE.archiveVersion && status !== 0) {
          // A partial install can still run the two probes, but not the full CLI.
          for (const probe of ["runtime-port", "wait-ready"]) {
            const result = NodeChildProcess.spawnSync("sh", [runner, "__ssh-helper", probe], {
              encoding: "utf8",
              env,
            });
            assert.equal(result.status, 0, result.stderr);
            assert.equal(result.stdout, `host t3 __ssh-helper ${probe}\n`);
          }
        }
        const result = NodeChildProcess.spawnSync("sh", [runner, "serve"], {
          encoding: "utf8",
          env,
        });
        if (reuses) {
          assert.equal(result.status, 0);
          assert.equal(result.stdout, "host t3 serve\n");
        } else {
          assert.notEqual(result.status, 0);
          assert.include(result.stderr, "has no t3 release archive.");
        }
      } finally {
        NodeFS.rmSync(root, { recursive: true, force: true });
      }
    },
  );

  // sha256sum and shasum escape a newline in a file name they print, so the home path has one.
  const checksumTools =
    NodeChildProcess.spawnSync("sh", ["-c", 'command -v "$1"', "sh", "shasum"]).status === 0
      ? ["sha256sum", "shasum"]
      : ["sha256sum"];
  it.each(checksumTools)("names missing gzip after verifying with %s", (checksum) => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-ssh-runner-"));
    try {
      const bin = NodePath.join(root, "bin");
      const release = NodePath.join(root, "release");
      const home = NodePath.join(root, "home\ncache");
      const archive = `t3-${ARCHIVE.archiveVersion}-linux-x64.tar.gz`;
      NodeFS.mkdirSync(bin);
      NodeFS.mkdirSync(home);
      NodeFS.mkdirSync(NodePath.join(release, "t3"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(release, "t3", "t3"), "#!/bin/sh\necho ok\n", {
        mode: 0o755,
      });
      NodeChildProcess.execFileSync("tar", ["-czf", archive, "t3"], { cwd: release });
      NodeChildProcess.execFileSync("sh", ["-c", `sha256sum ${archive} > SHA256SUMS`], {
        cwd: release,
      });
      for (const tool of [
        "sh",
        "mkdir",
        "mktemp",
        "cat",
        "rm",
        "grep",
        "cut",
        checksum,
        "tar",
        "mv",
      ]) {
        NodeFS.symlinkSync(
          NodeChildProcess.execFileSync("sh", ["-c", `command -v ${tool}`], {
            encoding: "utf8",
          }).trim(),
          NodePath.join(bin, tool),
        );
      }
      NodeFS.writeFileSync(
        NodePath.join(bin, "uname"),
        '#!/bin/sh\ncase "$1" in -s) echo Linux ;; -m) echo x86_64 ;; esac\n',
        { mode: 0o755 },
      );
      NodeFS.writeFileSync(
        NodePath.join(bin, "curl"),
        `#!/bin/sh\nfor last; do :; done\nfor a; do case "$a" in http*) src="${release}/\${a##*/}" ;; esac; done\nexec cat "$src" > "$last"\n`,
        { mode: 0o755 },
      );
      const runner = NodePath.join(root, "run-t3.sh");
      NodeFS.writeFileSync(runner, SshTunnel.buildRemoteT3RunnerScript(ARCHIVE));
      const result = NodeChildProcess.spawnSync(NodePath.join(bin, "sh"), [runner, "--version"], {
        encoding: "utf8",
        env: { HOME: home, PATH: bin },
      });
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /(missing|needs) gzip/);
      assert.notInclude(result.stderr, "Cannot exec");
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });

  it("names missing tar before downloading the release archive", () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-ssh-runner-"));
    try {
      const bin = NodePath.join(root, "bin");
      const home = NodePath.join(root, "home");
      NodeFS.mkdirSync(bin);
      NodeFS.mkdirSync(home);
      for (const tool of ["sh", "mkdir", "mktemp", "cat", "rm"]) {
        NodeFS.symlinkSync(
          NodeChildProcess.execFileSync("sh", ["-c", `command -v ${tool}`], {
            encoding: "utf8",
          }).trim(),
          NodePath.join(bin, tool),
        );
      }
      NodeFS.writeFileSync(
        NodePath.join(bin, "uname"),
        '#!/bin/sh\ncase "$1" in -s) echo Linux ;; -m) echo x86_64 ;; esac\n',
        { mode: 0o755 },
      );
      NodeFS.writeFileSync(
        NodePath.join(bin, "curl"),
        '#!/bin/sh\necho "download attempt" >&2\nexit 1\n',
        { mode: 0o755 },
      );
      const runner = NodePath.join(root, "run-t3.sh");
      NodeFS.writeFileSync(runner, SshTunnel.buildRemoteT3RunnerScript(ARCHIVE));
      const result = NodeChildProcess.spawnSync(NodePath.join(bin, "sh"), [runner, "--version"], {
        encoding: "utf8",
        env: { HOME: home, PATH: bin },
      });
      assert.notEqual(result.status, 0);
      assert.include(result.stderr, "needs tar");
      assert.notInclude(result.stderr, "download attempt");
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });

  it.effect("accepts launch JSON after a slow archive launch and remote shell noise", () => {
    const target = {
      alias: "devbox",
      hostname: "devbox.example.com",
      username: "julius",
      port: 2222,
    } as const;
    const spawnedCommands: Array<ReadonlyArray<string>> = [];
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.sync(() => {
        spawnedCommands.push(commandArgs(command));
        // A cold archive download on a slow link outlasts the normal command timeout.
        return {
          ...makeSuccessfulProcess('loaded nvm default\n{"remotePort":3774}\n'),
          exitCode: Effect.sleep(Duration.minutes(20)).pipe(
            Effect.as(ChildProcessSpawner.ExitCode(0)),
          ),
        };
      }),
    );
    const layerSpawner = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner);
    const layerProcess = Layer.merge(
      Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
      layerSpawner,
    );

    return Effect.gen(function* () {
      const launch = yield* Effect.forkChild(
        SshTunnel.launchOrReuseRemoteServer(target, undefined, ARCHIVE),
      );
      yield* TestClock.adjust(Duration.minutes(20));
      const result = yield* Fiber.join(launch);
      assert.equal(result.remotePort, 3774);
      assert.includeMembers(
        [...spawnedCommands[0]!],
        ["ServerAliveInterval=15", "ServerAliveCountMax=3"],
      );
    }).pipe(Effect.provide(layerProcess));
  });

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "loads login settings without changing the POSIX bootstrap or its state key",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ssh-login-" });
        const startupFile = `${directory}/bash-env`;
        const bash = `${directory}/bash`;
        // System profiles can reset HOME. Suppress profile reads while BASH_ENV
        // checks that the launcher still requests Bash login mode.
        yield* fs.writeFileString(bash, '#!/bin/sh\nexec /bin/bash --noprofile "$@"\n');
        yield* fs.chmod(bash, 0o755);
        yield* fs.writeFileString(
          startupFile,
          "if shopt -q login_shell; then export T3_SSH_LOGIN_ENV=loaded; fi\n",
        );
        const target = { alias: "login-test", hostname: "login-test", username: null, port: null };
        const remoteCommands: string[] = [];
        const capture = ChildProcessSpawner.make((command) =>
          Effect.sync(() => {
            const args = commandArgs(command);
            remoteCommands.push(args.slice(args.indexOf(target.alias) + 1).join(" "));
            return makeSuccessfulProcess('{"remotePort":3774,"credential":"test"}\n');
          }),
        );
        yield* SshTunnel.launchOrReuseRemoteServer(target, undefined, ARCHIVE).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, capture),
        );
        yield* SshTunnel.issueRemotePairingToken(target, undefined, ARCHIVE).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, capture),
        );
        yield* fs.writeFileString(
          `${directory}/.zprofile`,
          "if [[ -o login ]]; then export T3_SSH_LOGIN_ENV=loaded; fi\n",
        );
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const cases = [
          { shell: bash, outerShell: "/bin/sh", expected: "loaded" },
          { shell: "/bin/sh", outerShell: "/bin/sh", expected: "missing" },
          { shell: "", outerShell: "/bin/sh", expected: "missing" },
          { shell: "/unavailable/csh", outerShell: "/bin/sh", expected: "missing" },
          { shell: "/unavailable/tcsh", outerShell: "/bin/sh", expected: "missing" },
          { shell: "/unavailable/pwsh", outerShell: "/bin/sh", expected: "missing" },
        ];
        if (yield* fs.exists("/bin/zsh")) {
          cases.push({ shell: "/bin/zsh", outerShell: "/bin/zsh", expected: "loaded" });
        }
        if (yield* fs.exists("/bin/tcsh")) {
          cases.push({ shell: "/bin/tcsh", outerShell: "/bin/tcsh", expected: "missing" });
        }
        const environment = yield* HostProcess.Environment;
        for (const folder of (environment.PATH ?? "").split(":")) {
          const nu = `${folder}/nu`;
          if (folder && (yield* fs.exists(nu))) {
            cases.push({ shell: nu, outerShell: nu, expected: "missing" });
            break;
          }
        }
        for (const { shell, outerShell, expected, index, remoteCommand } of cases.flatMap((entry) =>
          remoteCommands.map((remoteCommand, index) => ({ ...entry, remoteCommand, index })),
        )) {
          const child = yield* spawner.spawn(
            ChildProcess.make(outerShell, ["-c", remoteCommand], {
              env: {
                PATH: environment.PATH ?? "/usr/bin:/bin",
                HOME: directory,
                XDG_CONFIG_HOME: directory,
                SHELL: shell,
                BASH_ENV: startupFile,
                ZDOTDIR: directory,
                T3_SSH_LOGIN_ENV: "",
              },
              stdin: {
                stream: Stream.make(
                  new TextEncoder().encode('printf "%s:%s" "${T3_SSH_LOGIN_ENV:-missing}" "$1"'),
                ),
                endOnDone: true,
              },
            }),
          );
          const [stdout, stderr, exitCode] = yield* Effect.all(
            [
              child.stdout.pipe(
                Stream.decodeText(),
                Stream.runFold(
                  () => "",
                  (a, b) => a + b,
                ),
              ),
              child.stderr.pipe(
                Stream.decodeText(),
                Stream.runFold(
                  () => "",
                  (a, b) => a + b,
                ),
              ),
              child.exitCode,
            ],
            { concurrency: "unbounded" },
          );
          assert.equal(Number(exitCode), 0, stderr);
          // First-run shell messages can precede the bootstrap response.
          const response = stdout.trim().split(/\r?\n/u).at(-1) ?? "";
          assert.match(
            response,
            new RegExp(index === 0 ? `^${expected}:[a-f0-9]{16}$` : `^${expected}:$`),
            shell || "unset SHELL",
          );
        }
      }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("accepts pretty-printed pairing JSON after remote shell startup noise", () => {
    const target = {
      alias: "devbox",
      hostname: "devbox.example.com",
      username: "julius",
      port: 2222,
    } as const;
    const spawner = ChildProcessSpawner.make(() =>
      Effect.succeed(
        makeSuccessfulProcess(`loaded nvm default
{
  "id": "88941235-6ed5-4184-a2ff-5339e2075958",
  "credential": "LCL4R2TPHDKQ",
  "scopes": ["orchestration:read"],
  "expiresAt": "2026-04-29T01:01:20.994Z"
}

`),
      ),
    );
    const layerSpawner = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner);
    const layerProcess = Layer.merge(
      Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
      layerSpawner,
    );
    return Effect.gen(function* () {
      const result = yield* SshTunnel.issueRemotePairingToken(target, undefined, ARCHIVE);
      assert.equal(result.credential, "LCL4R2TPHDKQ");
    }).pipe(Effect.provide(layerProcess));
  });

  it.effect("retains a bounded diagnostic tail when the tunnel exits before readiness", () =>
    Effect.gen(function* () {
      const diagnostic = "Connection refused: café";
      const output = new TextEncoder().encode(
        "old diagnostics\n" + "x".repeat(32_768) + "\n" + diagnostic,
      );
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.succeed(
          commandArgs(command).includes("-N")
            ? {
                ...makeSuccessfulProcess(""),
                exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
                stderr: Stream.make(output.subarray(0, output.length - 1), output.subarray(-1)),
              }
            : makeSuccessfulProcess('{"remotePort":3773}\n'),
        ),
      );
      const layer = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Layer.succeed(HttpClient.HttpClient, hangingHttpClient),
        Layer.succeed(NetService.NetService, testNetService),
        SshAuth.SshPasswordPrompt.disabledLayer,
        SshTunnel.SshEnvironmentManager.layer({ resolveCliRunner: Effect.succeed(ARCHIVE) }),
      );
      yield* Effect.gen(function* () {
        const manager = yield* SshTunnel.SshEnvironmentManager;
        const result = yield* Effect.result(
          manager.ensureEnvironment({
            alias: "devbox",
            hostname: "devbox",
            username: null,
            port: null,
          }),
        );
        assert.isTrue(Result.isFailure(result));
        if (Result.isFailure(result)) {
          assert.instanceOf(result.failure, SshCommandError);
          if (isSshCommandError(result.failure)) {
            assert.equal(result.failure.exitCode, 1);
            assert.equal(result.failure.stderr.length, 16_384);
            assert.isTrue(result.failure.stderr.endsWith(diagnostic));
            assert.equal(result.failure.message, result.failure.stderr.trim());
          }
        }
      }).pipe(Effect.provide(layer), Effect.scoped);
    }),
  );

  it.effect("reports the real exit when reading tunnel diagnostics fails", () =>
    Effect.gen(function* () {
      const diagnostic = "Permission denied (publickey)";
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.succeed(
          commandArgs(command).includes("-N")
            ? {
                ...makeSuccessfulProcess(""),
                exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(255)),
                stderr: Stream.make(new TextEncoder().encode(diagnostic)).pipe(
                  Stream.concat(
                    Stream.fail(
                      PlatformError.systemError({
                        _tag: "Unknown",
                        module: "Stream",
                        method: "read",
                        description: "stderr read failed",
                      }),
                    ),
                  ),
                ),
              }
            : makeSuccessfulProcess('{"remotePort":3773}\n'),
        ),
      );
      const layer = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Layer.succeed(HttpClient.HttpClient, hangingHttpClient),
        Layer.succeed(NetService.NetService, testNetService),
        SshAuth.SshPasswordPrompt.disabledLayer,
        SshTunnel.SshEnvironmentManager.layer({ resolveCliRunner: Effect.succeed(ARCHIVE) }),
      );
      yield* Effect.gen(function* () {
        const manager = yield* SshTunnel.SshEnvironmentManager;
        const result = yield* Effect.result(
          manager.ensureEnvironment({
            alias: "devbox",
            hostname: "devbox",
            username: null,
            port: null,
          }),
        );
        assert.isTrue(Result.isFailure(result));
        if (Result.isFailure(result)) {
          assert.instanceOf(result.failure, SshCommandError);
          if (isSshCommandError(result.failure)) {
            assert.equal(result.failure.exitCode, 255);
            assert.equal(result.failure.stderr, diagnostic);
          }
        }
      }).pipe(Effect.provide(layer), Effect.scoped);
    }),
  );

  it.effect("waits for a tunnel whose ssh connection outlasts the readiness timeout", () =>
    Effect.gen(function* () {
      const LOCAL_PORT = 41_773;
      // ssh spends ConnectTimeout on each unreachable address before the forward listens.
      const SSH_CONNECT_MS = 25_000;
      let forwardListensAt = Number.POSITIVE_INFINITY;
      const tunnelSpawned = yield* Deferred.make<void>();
      const forwardListening = (port: number) =>
        Clock.currentTimeMillis.pipe(
          Effect.map((now) => port === LOCAL_PORT && now >= forwardListensAt),
        );
      const spawner = ChildProcessSpawner.make((command) =>
        commandArgs(command).includes("-N")
          ? Effect.gen(function* () {
              forwardListensAt = (yield* Clock.currentTimeMillis) + SSH_CONNECT_MS;
              yield* Deferred.succeed(tunnelSpawned, undefined);
              return makeRunningProcess(() => undefined);
            })
          : Effect.succeed(makeSuccessfulProcess('{"remotePort":3773}\n')),
      );
      const httpClient = HttpClient.make((request) =>
        forwardListening(LOCAL_PORT).pipe(
          Effect.flatMap((listening) =>
            listening
              ? Effect.succeed(
                  HttpClientResponse.fromWeb(request, new Response("", { status: 200 })),
                )
              : Effect.fail(
                  new HttpClientError.HttpClientError({
                    reason: new HttpClientError.TransportError({
                      request,
                      description: `connect ECONNREFUSED 127.0.0.1:${LOCAL_PORT}`,
                    }),
                  }),
                ),
          ),
        ),
      );
      const net = NetService.NetService.of({
        ...testNetService,
        reserveLoopbackPort: () => Effect.succeed(LOCAL_PORT),
        canListenOnHost: (port) =>
          forwardListening(port).pipe(Effect.map((listening) => !listening)),
        isPortAvailableOnLoopback: (port) =>
          forwardListening(port).pipe(Effect.map((listening) => !listening)),
        hasListenerOnHost: (port) => forwardListening(port),
      });
      const layer = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Layer.succeed(HttpClient.HttpClient, httpClient),
        Layer.succeed(NetService.NetService, net),
        SshAuth.SshPasswordPrompt.disabledLayer,
        SshTunnel.SshEnvironmentManager.layer({ resolveCliRunner: Effect.succeed(ARCHIVE) }),
      );
      yield* Effect.gen(function* () {
        const manager = yield* SshTunnel.SshEnvironmentManager;
        const ensure = yield* Effect.forkChild(
          manager.ensureEnvironment({
            alias: "devbox",
            hostname: "devbox",
            username: null,
            port: null,
          }),
        );
        yield* Deferred.await(tunnelSpawned);
        yield* TestClock.adjust(Duration.seconds(60));
        const environment = yield* Fiber.join(ensure);
        assert.equal(environment.httpBaseUrl, `http://127.0.0.1:${LOCAL_PORT}/`);
      }).pipe(Effect.provide(layer), Effect.scoped);
    }),
  );

  it.effect.each([
    // Over a ~1s RTT link each request through the forward takes a few round trips.
    { condition: "responses take over a second", reconnectResponseMs: 2_500 },
    // An alive server whose event loop stalls (e.g. on a blocked fsync) answers late.
    { condition: "server stalls for 20 seconds", reconnectResponseMs: 20_000 },
    // ssh closes the forwarded connection when nothing listens on the remote port.
    { condition: "server is gone", reconnectResponseMs: 0, serverGone: true },
  ])("connects and reuses a tunnel whose $condition", ({ reconnectResponseMs, serverGone }) =>
    Effect.gen(function* () {
      const RESPONSE_MS = 2_500;
      const tunnelSpawned = yield* Deferred.make<void>();
      const reconnectProbed = yield* Deferred.make<void>();
      const forwardReplaced = yield* Deferred.make<void>();
      let forwards = 0;
      let connected = false;
      const spawner = ChildProcessSpawner.make((command) =>
        commandArgs(command).includes("-N")
          ? Effect.sync(() => ++forwards).pipe(
              Effect.flatMap((count) =>
                Deferred.succeed(count === 1 ? tunnelSpawned : forwardReplaced, undefined),
              ),
              Effect.as(makeRunningProcess(() => undefined)),
            )
          : Effect.succeed(makeSuccessfulProcess('{"remotePort":3773}\n')),
      );
      const httpClient = HttpClient.make((request) =>
        Effect.gen(function* () {
          if (connected) yield* Deferred.succeed(reconnectProbed, undefined);
          yield* Effect.sleep(Duration.millis(connected ? reconnectResponseMs : RESPONSE_MS));
          if (connected && serverGone) {
            return yield* new HttpClientError.HttpClientError({
              reason: new HttpClientError.TransportError({
                request,
                description: "socket hang up",
              }),
            });
          }
          return HttpClientResponse.fromWeb(request, new Response("", { status: 200 }));
        }),
      );
      const layer = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Layer.succeed(HttpClient.HttpClient, httpClient),
        Layer.succeed(NetService.NetService, testNetService),
        SshAuth.SshPasswordPrompt.disabledLayer,
        SshTunnel.SshEnvironmentManager.layer({ resolveCliRunner: Effect.succeed(ARCHIVE) }),
      );
      yield* Effect.gen(function* () {
        const manager = yield* SshTunnel.SshEnvironmentManager;
        const ensure = yield* Effect.forkChild(
          Effect.result(
            manager.ensureEnvironment({
              alias: "devbox",
              hostname: "devbox",
              username: null,
              port: null,
            }),
          ),
        );
        yield* Deferred.await(tunnelSpawned);
        yield* TestClock.adjust(Duration.seconds(60));
        const result = yield* Fiber.join(ensure);
        assert.isTrue(
          Result.isSuccess(result),
          Result.isFailure(result) ? result.failure.message : undefined,
        );
        if (Result.isFailure(result)) return;

        connected = true;
        const reconnect = yield* Effect.forkChild(manager.ensureEnvironment(result.success.target));
        yield* Deferred.await(reconnectProbed);
        yield* TestClock.adjust(Duration.seconds(60));
        const outcome = serverGone
          ? yield* Effect.raceFirst(
              Fiber.join(reconnect).pipe(Effect.map((environment) => environment.httpBaseUrl)),
              Deferred.await(forwardReplaced).pipe(Effect.as("replaced the forward")),
            )
          : (yield* Fiber.join(reconnect)).httpBaseUrl;
        assert.equal(outcome, serverGone ? "replaced the forward" : result.success.httpBaseUrl);
      }).pipe(Effect.provide(layer), Effect.scoped);
    }),
  );

  it.effect("reconnects a saved alias through the port its ssh config names now", () =>
    Effect.gen(function* () {
      let configPort = 53_791;
      const tunnelPorts: Array<string | undefined> = [];
      const spawner = ChildProcessSpawner.make((command) => {
        const args = commandArgs(command);
        if (args.includes("-G")) {
          return Effect.succeed(
            makeSuccessfulProcess(`hostname 127.0.0.1\nuser developer\nport ${configPort}\n`),
          );
        }
        if (args.includes("-N")) {
          tunnelPorts.push(args[args.indexOf("-p") + 1]);
          return Effect.succeed(makeRunningProcess(() => undefined));
        }
        return Effect.succeed(makeSuccessfulProcess('{"remotePort":3773}\n'));
      });
      const layer = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Layer.succeed(HttpClient.HttpClient, testHttpClient),
        Layer.succeed(NetService.NetService, testNetService),
        SshAuth.SshPasswordPrompt.disabledLayer,
        SshTunnel.SshEnvironmentManager.layer({ resolveCliRunner: Effect.succeed(ARCHIVE) }),
      );
      yield* Effect.gen(function* () {
        const manager = yield* SshTunnel.SshEnvironmentManager;
        const added = yield* manager.ensureEnvironment({
          alias: "lima-sandbox",
          hostname: "lima-sandbox",
          username: null,
          port: null,
        });
        // The VM restarts on a new port; the client reconnects with the target it saved.
        yield* manager.disconnectEnvironment(added.target);
        configPort = 53_812;
        yield* manager.ensureEnvironment(added.target);
        assert.deepStrictEqual(tunnelPorts, ["53791", "53812"]);
      }).pipe(Effect.provide(layer), Effect.scoped);
    }),
  );

  it.effect.each([
    {
      name: "a different explicit port",
      secondPort: 2222,
      retainSecond: false,
      killed: [2222],
      resolves: 2,
    },
    {
      name: "a concurrent add on the configured port",
      secondPort: 22,
      retainSecond: true,
      killed: [],
      resolves: 2,
    },
    {
      name: "an alias changed during the save",
      secondPort: undefined,
      retainSecond: false,
      killed: [22],
      resolves: 1,
    },
  ])(
    "releases the failed add's tunnel with $name",
    ({ secondPort, retainSecond, killed, resolves }) =>
      Effect.gen(function* () {
        let configPort = 22;
        let resolutions = 0;
        const killedPorts: number[] = [];
        const spawner = ChildProcessSpawner.make((command) => {
          const args = commandArgs(command);
          if (args.includes("-G")) {
            resolutions++;
            return Effect.succeed(
              makeSuccessfulProcess(`hostname 127.0.0.1\nuser developer\nport ${configPort}\n`),
            );
          }
          if (args.includes("-N")) {
            const port = Number(args[args.indexOf("-p") + 1]);
            return Effect.succeed(makeRunningProcess(() => killedPorts.push(port)));
          }
          return Effect.succeed(makeSuccessfulProcess('{"remotePort":3773}\n'));
        });
        const layer = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Layer.succeed(HttpClient.HttpClient, testHttpClient),
          Layer.succeed(NetService.NetService, testNetService),
          SshAuth.SshPasswordPrompt.disabledLayer,
          SshTunnel.SshEnvironmentManager.layer({ resolveCliRunner: Effect.succeed(ARCHIVE) }),
        );
        yield* Effect.gen(function* () {
          const manager = yield* SshTunnel.SshEnvironmentManager;
          const target = { alias: "devbox", hostname: "devbox", username: null, port: null };
          const first = yield* manager.ensureEnvironment(target, { claimTunnel: true });
          assert(first.tunnelClaim !== undefined);
          if (secondPort === undefined) {
            configPort = 2222;
            yield* manager.finishTunnelClaim(first.tunnelClaim, false);
          } else {
            if (!retainSecond) yield* manager.finishTunnelClaim(first.tunnelClaim, true);
            const second = yield* manager.ensureEnvironment(
              { ...target, port: secondPort },
              { claimTunnel: true },
            );
            assert(second.tunnelClaim !== undefined);
            if (retainSecond) {
              assert.strictEqual(second.httpBaseUrl, first.httpBaseUrl);
              yield* manager.finishTunnelClaim(first.tunnelClaim, false);
              assert.deepStrictEqual(killedPorts, []);
            }
            yield* manager.finishTunnelClaim(second.tunnelClaim, retainSecond);
          }
          assert.deepStrictEqual(killedPorts, killed);
          assert.strictEqual(resolutions, resolves);
        }).pipe(Effect.provide(layer), Effect.scoped);
      }),
  );

  it.effect("fails with a readiness error when ssh never connects", () =>
    Effect.gen(function* () {
      const tunnelSpawned = yield* Deferred.make<void>();
      let tunnelKilled = false;
      const spawner = ChildProcessSpawner.make((command) =>
        commandArgs(command).includes("-N")
          ? Deferred.succeed(tunnelSpawned, undefined).pipe(
              Effect.as(
                makeRunningProcess(() => {
                  tunnelKilled = true;
                }),
              ),
            )
          : Effect.succeed(makeSuccessfulProcess('{"remotePort":3773}\n')),
      );
      const layer = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Layer.succeed(HttpClient.HttpClient, hangingHttpClient),
        Layer.succeed(
          NetService.NetService,
          NetService.NetService.of({
            ...testNetService,
            hasListenerOnHost: () => Effect.succeed(false),
          }),
        ),
        SshAuth.SshPasswordPrompt.disabledLayer,
        SshTunnel.SshEnvironmentManager.layer({ resolveCliRunner: Effect.succeed(ARCHIVE) }),
      );
      yield* Effect.gen(function* () {
        const manager = yield* SshTunnel.SshEnvironmentManager;
        const ensure = yield* Effect.forkChild(
          Effect.result(
            manager.ensureEnvironment({
              alias: "devbox",
              hostname: "devbox",
              username: null,
              port: null,
            }),
          ),
        );
        yield* Deferred.await(tunnelSpawned);
        yield* TestClock.adjust(Duration.minutes(2));
        const result = yield* Fiber.join(ensure);
        assert.isTrue(Result.isFailure(result));
        if (Result.isFailure(result)) {
          assert.instanceOf(result.failure, SshReadinessError);
          assert.include(result.failure.message, "SSH connection to devbox did not come up");
        }
        assert.isTrue(tunnelKilled);
      }).pipe(Effect.provide(layer), Effect.scoped);
    }),
  );

  it.effect.each([
    {
      name: "does not ask for a password when the agent cannot sign an accepted key",
      stderr:
        'sign_and_send_pubkey: signing failed for ED25519 "/home/julius/.ssh/id_ed25519" from agent: communication with agent failed\r\n' +
        "julius@devbox: Permission denied (publickey,password).\r\n",
      expectedPromptAttempts: [],
    },
    {
      name: "asks for a password when signing failure has no agent provenance",
      stderr:
        'sign_and_send_pubkey: signing failed for ED25519-CERT "key-cert.pub": agent refused operation\n' +
        "julius@devbox: Permission denied (publickey,password).\n",
      expectedPromptAttempts: [1],
    },
    {
      name: "does not ask for a password when the host key cannot be verified",
      stderr: "Host key verification failed.\r\n",
      expectedPromptAttempts: [],
    },
    {
      name: "asks for a password when the server rejects every key",
      stderr: "julius@devbox: Permission denied (publickey,password).\r\n",
      expectedPromptAttempts: [1],
    },
  ])("$name", ({ stderr, expectedPromptAttempts }) =>
    Effect.gen(function* () {
      const promptAttempts: Array<number> = [];
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.succeed(
          commandArgs(command).includes("-G")
            ? makeSuccessfulProcess("")
            : {
                ...makeSuccessfulProcess(""),
                exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(255)),
                stderr: Stream.make(new TextEncoder().encode(stderr)),
              },
        ),
      );
      const layer = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Layer.succeed(HttpClient.HttpClient, testHttpClient),
        Layer.succeed(NetService.NetService, testNetService),
        Layer.succeed(
          SshAuth.SshPasswordPrompt,
          SshAuth.SshPasswordPrompt.of({
            isAvailable: true,
            request: (request) =>
              Effect.sync(() => {
                promptAttempts.push(request.attempt);
                return null;
              }),
          }),
        ),
        SshTunnel.SshEnvironmentManager.layer({ resolveCliRunner: Effect.succeed(ARCHIVE) }),
      );
      yield* Effect.gen(function* () {
        const manager = yield* SshTunnel.SshEnvironmentManager;
        const result = yield* Effect.result(
          manager.ensureEnvironment({
            alias: "devbox",
            hostname: "devbox",
            username: null,
            port: null,
          }),
        );
        assert.isTrue(Result.isFailure(result));
        assert.deepEqual(promptAttempts, expectedPromptAttempts);
        if (Result.isFailure(result)) {
          if (expectedPromptAttempts.length === 0) {
            assert.instanceOf(result.failure, SshCommandError);
            if (isSshCommandError(result.failure)) {
              assert.equal(result.failure.stderr, stderr);
            }
          } else {
            assert.instanceOf(result.failure, SshPasswordPromptError);
          }
        }
      }).pipe(Effect.provide(layer), Effect.scoped);
    }),
  );

  it.effect.each(["local tunnel", "remote server"] as const)(
    "waits for %s shutdown before reconnecting the same target",
    (stalledStep) =>
      Effect.gen(function* () {
        const shutdownStarted = yield* Deferred.make<void>();
        const finishShutdown = yield* Deferred.make<void>();
        const reconnectsStarted = yield* Deferred.make<void>();
        const pauseShutdown = Deferred.succeed(shutdownStarted, undefined).pipe(
          Effect.andThen(Deferred.await(finishShutdown)),
        );
        let resolutions = 0;
        let launches = 0;
        let tunnels = 0;
        let stops = 0;
        let remoteRunning = false;
        const target = { alias: "devbox", hostname: "devbox", username: null, port: null };
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            const args = commandArgs(command);
            const isTarget = args.includes(target.alias);
            if (args.includes("-G")) {
              if (isTarget && ++resolutions === 4) {
                yield* Deferred.succeed(reconnectsStarted, undefined);
              }
              return makeSuccessfulProcess("");
            }
            if (args.includes("-N")) {
              const tunnel = makeRunningProcess(() => undefined);
              if (isTarget && ++tunnels === 1 && stalledStep === "local tunnel") {
                return {
                  ...tunnel,
                  kill: (options?: ChildProcess.KillOptions) =>
                    pauseShutdown.pipe(Effect.andThen(tunnel.kill(options))),
                };
              }
              return tunnel;
            }
            if (args.includes("-c")) {
              if (isTarget) {
                launches += 1;
                remoteRunning = true;
              }
              return makeSuccessfulProcess('{"remotePort":3773}\n');
            }
            const stop = makeSuccessfulProcess('{"stopped":true}\n');
            if (!isTarget) return stop;
            const pause = ++stops === 1 && stalledStep === "remote server";
            return {
              ...stop,
              exitCode: (pause ? pauseShutdown : Effect.void).pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    remoteRunning = false;
                    return ChildProcessSpawner.ExitCode(0);
                  }),
                ),
              ),
            };
          }),
        );
        const layer = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Layer.succeed(HttpClient.HttpClient, testHttpClient),
          Layer.succeed(NetService.NetService, testNetService),
          SshAuth.SshPasswordPrompt.disabledLayer,
          SshTunnel.SshEnvironmentManager.layer({ resolveCliRunner: Effect.succeed(ARCHIVE) }),
        );
        yield* Effect.gen(function* () {
          const manager = yield* SshTunnel.SshEnvironmentManager;
          yield* manager.ensureEnvironment(target);
          const disconnect = yield* Effect.forkChild(manager.disconnectEnvironment(target));
          yield* Deferred.await(shutdownStarted);
          const firstReconnect = yield* Effect.forkChild(manager.ensureEnvironment(target));
          const secondReconnect = yield* Effect.forkChild(manager.ensureEnvironment(target));
          yield* Deferred.await(reconnectsStarted);

          yield* manager.ensureEnvironment({
            alias: "other",
            hostname: "other",
            username: null,
            port: null,
          });
          yield* TestClock.adjust(Duration.zero);
          const launchesBeforeShutdown = launches;
          yield* Deferred.succeed(finishShutdown, undefined);
          yield* Fiber.join(disconnect);
          const first = yield* Fiber.join(firstReconnect);
          const second = yield* Fiber.join(secondReconnect);

          assert.equal(launchesBeforeShutdown, 1);
          assert.equal(launches, 2);
          assert.equal(tunnels, 2);
          assert.isTrue(remoteRunning);
          assert.equal(first.httpBaseUrl, second.httpBaseUrl);
        }).pipe(
          Effect.ensuring(Deferred.succeed(finishShutdown, undefined)),
          Effect.provide(layer),
          Effect.scoped,
        );
      }),
  );

  it.effect("disconnect cancels a launch still running for the same target", () =>
    Effect.gen(function* () {
      const launchStarted = yield* Deferred.make<void>();
      let stops = 0;
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          const args = commandArgs(command);
          if (args.includes("-G")) return makeSuccessfulProcess("");
          if (launchStateKey(command) !== undefined) {
            yield* Deferred.succeed(launchStarted, undefined);
            // Stuck on the remote host, holding the target's lock.
            return makeRunningProcess(() => undefined);
          }
          stops += 1;
          return makeSuccessfulProcess('{"stopped":true}\n');
        }),
      );
      const layer = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Layer.succeed(HttpClient.HttpClient, testHttpClient),
        Layer.succeed(NetService.NetService, testNetService),
        SshAuth.SshPasswordPrompt.disabledLayer,
        SshTunnel.SshEnvironmentManager.layer({ resolveCliRunner: Effect.succeed(ARCHIVE) }),
      );
      yield* Effect.gen(function* () {
        const manager = yield* SshTunnel.SshEnvironmentManager;
        const target = { alias: "devbox", hostname: "devbox", username: null, port: null };
        const connect = yield* Effect.forkChild(Effect.result(manager.ensureEnvironment(target)));
        yield* Deferred.await(launchStarted);
        yield* manager.disconnectEnvironment(target);
        const result = yield* Fiber.join(connect);
        assert.isTrue(Result.isFailure(result));
        if (Result.isFailure(result)) {
          assert.include(result.failure.message, "disconnected");
        }
        assert.equal(stops, 1);
      }).pipe(Effect.provide(layer), Effect.scoped);
    }),
  );

  it.effect.each([
    { name: "rides a live ControlMaster", masterLive: true, privateMaster: false },
    {
      name: "uses the signed-in master when the private master cannot sign in",
      masterLive: true,
      privateMaster: true,
    },
    {
      name: "keeps the auth failure without a live ControlMaster",
      masterLive: false,
      privateMaster: false,
    },
  ])("when the tunnel cannot sign in again, $name", ({ masterLive, privateMaster }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "cm" });
      const denied = "julius@devbox: Permission denied (publickey,keyboard-interactive).\n";
      const openedForwards: Array<string | undefined> = [];
      const cancelledForwards: Array<string | undefined> = [];
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.sync(() => {
          const args = commandArgs(command);
          const forward = args.includes("-L") ? args[args.indexOf("-L") + 1] : undefined;
          const muxCommand = args.includes("-O") ? args[args.indexOf("-O") + 1] : undefined;
          const failed = (stderr: string) => ({
            ...makeSuccessfulProcess(""),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(255)),
            stderr: Stream.make(new TextEncoder().encode(stderr)),
          });
          if (args.includes("-G")) {
            return makeSuccessfulProcess("hostname devbox\ncontrolpath /tmp/t3-cm\n");
          }
          if (args.includes("ControlMaster=yes")) return failed(denied);
          if (
            privateMaster &&
            launchStateKey(command) !== undefined &&
            !args.includes("ControlPath=/tmp/t3-cm")
          )
            return failed(denied);
          if (muxCommand === "check") {
            return masterLive
              ? makeSuccessfulProcess("")
              : failed("Control socket connect: ENOENT\n");
          }
          if (muxCommand === "cancel") {
            cancelledForwards.push(forward);
            return makeSuccessfulProcess("");
          }
          if (forward !== undefined) {
            // Only the signed-in master can pass the host's one-time-code prompt.
            if (!masterLive || args.includes("ControlPath=none")) return failed(denied);
            openedForwards.push(forward);
            return muxCommand === "forward"
              ? makeSuccessfulProcess("")
              : makeRunningProcess(() => undefined);
          }
          return makeSuccessfulProcess('{"remotePort":3773}\n');
        }),
      );
      const layer = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            openedForwards.length > 0 ? testHttpClient.execute(request) : Effect.never,
          ),
        ),
        Layer.succeed(NetService.NetService, testNetService),
        SshAuth.SshPasswordPrompt.disabledLayer,
        SshTunnel.SshEnvironmentManager.layer({
          resolveCliRunner: Effect.succeed(ARCHIVE),
          ...(privateMaster ? { controlSocketDirectory: directory } : {}),
        }),
      );
      const target = { alias: "devbox", hostname: "devbox", username: null, port: null };
      yield* Effect.gen(function* () {
        const manager = yield* SshTunnel.SshEnvironmentManager;
        const result = yield* Effect.result(manager.ensureEnvironment(target));
        if (!masterLive) {
          assert.isTrue(Result.isFailure(result));
          if (Result.isFailure(result)) {
            assert.instanceOf(result.failure, SshCommandError);
            assert.include(result.failure.message, "Permission denied");
          }
          assert.deepEqual(openedForwards, []);
          return;
        }
        assert.equal(Result.isFailure(result) ? result.failure.message : "connected", "connected");
        assert.lengthOf(openedForwards, 1);
        yield* manager.disconnectEnvironment(target);
        // The master keeps a forward after the client that asked for it exits.
        assert.deepEqual(cancelledForwards, openedForwards);
      }).pipe(Effect.provide(layer), Effect.scoped);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("an archive reconnect reuses the running server and its runner until disconnect", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ssh-update-" });
      const servers = () =>
        fs
          .readFileString(path.join(home, "servers"))
          .pipe(Effect.map((pids) => pids.trim().split("\n").filter(Boolean).map(Number)));
      yield* Effect.addFinalizer(() => servers().pipe(Effect.map(killAll), Effect.ignore));
      const install = (version: string) =>
        Effect.gen(function* () {
          const runtime = path.join(home, ".t3", "runtime", "versions", version);
          yield* fs.makeDirectory(runtime, { recursive: true });
          yield* fs.writeFileString(path.join(runtime, "t3"), fakeT3Runtime, { mode: 0o755 });
          yield* fs.writeFileString(path.join(runtime, ".install-complete"), `${version}\n`);
        });
      // Nothing answers here, so any download fails the launch.
      const runner = (archiveVersion: string) => ({
        archiveVersion,
        releaseBaseUrl: "http://127.0.0.1:9/releases",
      });
      const devbox = { alias: "devbox", hostname: "devbox", username: null, port: null };
      const tailnet = {
        alias: "devbox-tailnet",
        hostname: "devbox-tailnet",
        username: null,
        port: null,
      };

      yield* Effect.gen(function* () {
        yield* install("1.0.0");
        const first = yield* SshTunnel.launchOrReuseRemoteServer(
          devbox,
          undefined,
          runner("1.0.0"),
        );
        const [runningPid] = yield* servers();

        // After an app update the runner names 1.0.1, which is not downloaded yet.
        const reconnect = yield* SshTunnel.launchOrReuseRemoteServer(
          devbox,
          undefined,
          runner("1.0.1"),
        );
        assert.deepEqual(reconnect, first);
        assert.deepEqual(yield* servers(), [runningPid]);
        assert.isTrue(isAlive(runningPid!), "Reconnecting must not stop the running server.");
        const paired = yield* SshTunnel.issueRemotePairingToken(devbox, undefined, runner("1.0.1"));
        assert.equal(paired.credential, "paired-by-1.0.0");

        // Another alias adopts the same server and still pairs with its version.
        yield* install("1.0.1");
        const startsBefore = (yield* fs.readFileString(path.join(home, "t3-starts"))).length;
        const adopted = yield* SshTunnel.launchOrReuseRemoteServer(
          tailnet,
          undefined,
          runner("1.0.1"),
        );
        assert.equal(adopted.remotePort, first.remotePort);
        assert.equal(adopted.remoteServerKind, "external");
        // Each t3 start costs about a second on a busy host; an installed runtime needs none to prepare.
        assert.notInclude(
          (yield* fs.readFileString(path.join(home, "t3-starts"))).slice(startsBefore),
          "--version",
        );
        const adoptedPairing = yield* SshTunnel.issueRemotePairingToken(
          tailnet,
          undefined,
          runner("1.0.1"),
        );
        assert.equal(adoptedPairing.credential, "paired-by-1.0.0");

        // Updating stops the server explicitly; the next connect starts the new runner.
        const manager = yield* SshTunnel.SshEnvironmentManager;
        yield* manager.disconnectEnvironment(devbox);
        assert.isFalse(isAlive(runningPid!));
        const relaunched = yield* SshTunnel.launchOrReuseRemoteServer(
          devbox,
          undefined,
          runner("1.0.1"),
        );
        assert.equal(relaunched.remoteServerKind, "managed");
        const [, relaunchedPid] = yield* servers();
        assert.isTrue(isAlive(relaunchedPid!));
        assert.include(
          yield* fs.readFileString(
            path.join(home, ".t3", "ssh-launch", yield* remoteStateKey(devbox), "run-t3.sh"),
          ),
          "T3_ARCHIVE_VERSION='1.0.1'",
        );
      }).pipe(Effect.provide(managerOnRemoteShell(home)));
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.live("disconnect waits for a slow server to exit before it returns", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ssh-stop-" });
      // Like `t3 serve` finishing its shutdown work after SIGTERM.
      const server = NodeChildProcess.spawn(
        process.execPath,
        [
          "-e",
          "process.on('SIGTERM', () => setTimeout(() => process.exit(0), 2500)); setInterval(() => {}, 1000); console.log('ready');",
          "--",
          "serve",
          "--host",
          "127.0.0.1",
          "--port",
          "3773",
        ],
        { stdio: ["ignore", "pipe", "ignore"] },
      );
      const pid = server.pid!;
      yield* Effect.addFinalizer(() => Effect.sync(() => killAll([pid])));
      yield* Effect.callback<void>((resume) => {
        server.stdout!.once("data", () => resume(Effect.void));
      });
      const devbox = { alias: "devbox", hostname: "devbox", username: null, port: null };
      const stateDir = path.join(home, ".t3", "ssh-launch", yield* remoteStateKey(devbox));
      yield* fs.makeDirectory(stateDir, { recursive: true });
      yield* fs.writeFileString(path.join(home, "servers"), `${pid}\n`);
      yield* fs.writeFileString(path.join(stateDir, "pid"), `${pid}\n`);
      yield* fs.writeFileString(path.join(stateDir, "managed"), "managed\n");

      yield* Effect.gen(function* () {
        const manager = yield* SshTunnel.SshEnvironmentManager;
        yield* manager.disconnectEnvironment(devbox);
        assert.isFalse(isAlive(pid), "The restart must not reconnect to an exiting server.");
        assert.isFalse(yield* fs.exists(path.join(stateDir, "pid")));
      }).pipe(Effect.provide(managerOnRemoteShell(home)));
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.live("concurrent launches on one remote home record the server that owns it", () =>
    // The second row's server never publishes server-runtime.json.
    Effect.forEach([1_500, null, "wrapper"] as const, (variant) =>
      Effect.gen(function* () {
        const publishDelayMs = variant === "wrapper" ? 0 : variant;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ssh-launch-" });
        const serversFile = path.join(home, "servers");
        yield* Effect.addFinalizer(() =>
          fs.readFileString(serversFile).pipe(
            Effect.map((pids) => {
              for (const pid of pids.split("\n").filter(Boolean)) {
                try {
                  process.kill(Number(pid), "SIGKILL");
                } catch {}
              }
            }),
            Effect.ignore,
          ),
        );
        const serverScript = path.join(home, "fake-t3.cjs");
        yield* fs.writeFileString(serverScript, fakeT3Serve(publishDelayMs));
        const wrapperScript = path.join(home, "wrapper.cjs");
        yield* fs.writeFileString(
          wrapperScript,
          `const child = require("node:child_process").spawn(process.execPath, [${JSON.stringify(serverScript)}, ...process.argv.slice(2)], { stdio: "inherit" });
child.on("exit", (code) => process.exit(code ?? 1));`,
        );
        // A launch that died holding the lock must not block or double-admit later ones.
        const launchLock = path.join(home, ".t3", "ssh-launch", ".launch.lock");
        yield* fs.makeDirectory(path.dirname(launchLock), { recursive: true });
        yield* fs.writeFileString(launchLock, "999999999\n");
        const targets = [
          { alias: "devbox", hostname: "devbox", username: null, port: null },
          { alias: "devbox-tailnet", hostname: "devbox-tailnet", username: null, port: null },
        ];

        const launches = yield* Effect.forEach(
          targets,
          (target) =>
            SshTunnel.launchOrReuseRemoteServer(target, undefined, {
              nodeScriptPath: variant === "wrapper" ? wrapperScript : serverScript,
            }),
          { concurrency: "unbounded" },
        ).pipe(Effect.provide(localRemoteShellLayer(home)));

        const ownerPid = Number(
          yield* fs.readFileString(path.join(home, ".t3", "userdata", "server.lock")),
        );
        assert.sameMembers(
          launches.map((launch) => launch.remoteServerKind),
          ["managed", "external"],
        );
        assert.equal(launches[0]!.remotePort, launches[1]!.remotePort);
        assert.deepEqual((yield* fs.readFileString(serversFile)).trim().split("\n"), [
          String(ownerPid),
        ]);
        for (const [index, launch] of launches.entries()) {
          if (launch.remoteServerKind !== "managed") continue;
          const stateKey = yield* remoteStateKey(targets[index]!);
          const recordedPid = yield* fs.readFileString(
            path.join(home, ".t3", "ssh-launch", stateKey, "pid"),
          );
          assert.equal(
            Number(recordedPid.trim()),
            ownerPid,
            `${targets[index]!.alias} reported a managed server, but its recorded PID is not the server that owns the remote home`,
          );
        }
        assert.isFalse(yield* fs.exists(launchLock));
      }).pipe(Effect.scoped),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});

// On Linux kill -0 accepts a thread ID and kill <tid> signals its whole process,
// but ps lists only thread-group leaders. After a reboot the managed pid file can
// name a thread or a whole process that is not our server.
describe.runIf(HostProcess.Platform.defaultValue() === "linux")("stale managed pid file", () => {
  const FAKE_SERVER = `const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const args = process.argv.slice(2);
const flag = (name) => args[args.indexOf(name) + 1];
const server = http.createServer((request, response) => {
  // Closes the listener but stays up, like a server stuck in its teardown.
  if (request.url === "/stop") {
    server.close();
    setInterval(() => {}, 1 << 30);
    response.setHeader("connection", "close");
  }
  response.end("ok");
});
server.listen(Number(flag("--port") ?? 0), "127.0.0.1", () => {
  const port = server.address().port;
  const base = flag("--base-dir");
  if (base) {
    fs.mkdirSync(path.join(base, "userdata"), { recursive: true });
    fs.writeFileSync(
      path.join(base, "userdata", "server-runtime.json"),
      JSON.stringify({ version: 1, pid: process.pid, port, origin: "http://127.0.0.1:" + port }),
    );
  }
  console.log(port);
});
`;
  const target = { alias: "devbox", hostname: "devbox", username: null, port: null } as const;
  const staleIds = ["a thread of an unrelated process", "an unrelated process"] as const;

  const isRunning = (pid: number) =>
    Effect.flatMap(FileSystem.FileSystem, (fs) => fs.readFileString(`/proc/${pid}/stat`)).pipe(
      Effect.map((stat) => !/^\d+ \(.*\) Z/u.test(stat)),
      Effect.orElseSucceed(() => false),
    );

  const prepare = (staleId: (typeof staleIds)[number]) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const realSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-stale-pid-" });
      const home = `${root}/home`;
      const fakeServer = `${root}/fake-t3.cjs`;
      yield* fs.makeDirectory(home, { recursive: true });
      yield* fs.writeFileString(fakeServer, FAKE_SERVER);
      // Runs the remote command locally under the temp HOME. setsid keeps a launched server alive
      // when the command's process group goes away, as sshd would.
      const sshAsLocalShell = ChildProcessSpawner.make((command) => {
        if (command._tag !== "StandardCommand" || command.command !== "ssh") {
          return realSpawner.spawn(command);
        }
        if (command.args.includes("-G")) return Effect.succeed(makeSuccessfulProcess(""));
        const stateKey = launchStateKey(command);
        const remoteArgs =
          stateKey === undefined
            ? command.args.slice(command.args.indexOf("--") + 2)
            : ["sh", "-s", "--", ...stateKey.split(" ")];
        return realSpawner.spawn(
          ChildProcess.make("setsid", ["-w", ...remoteArgs], {
            ...command.options,
            env: { PATH: process.env.PATH ?? "", HOME: home },
            extendEnv: false,
          }),
        );
      });
      const holder = yield* realSpawner.spawn(ChildProcess.make("node", [fakeServer]));
      const holderPort = Number(
        Option.getOrThrow(
          yield* holder.stdout.pipe(Stream.decodeText(), Stream.splitLines, Stream.runHead),
        ),
      );
      const tid = Number(
        (yield* fs.readDirectory(`/proc/${holder.pid}/task`)).find(
          (task) => task !== `${holder.pid}`,
        ),
      );
      assert.isTrue(Number.isInteger(tid));
      return {
        fs,
        home,
        fakeServer,
        holder,
        holderPort,
        sshAsLocalShell,
        staleId: staleId === "an unrelated process" ? holder.pid : tid,
        stateDir: `${home}/.t3/ssh-launch/${yield* remoteStateKey(target)}`,
      };
    });

  it.live.each(staleIds)("launches a fresh server when the managed pid file names %s", (kind) =>
    Effect.gen(function* () {
      const { fs, home, fakeServer, holderPort, sshAsLocalShell, staleId, stateDir } =
        yield* prepare(kind);
      const launch = SshTunnel.launchOrReuseRemoteServer(target, undefined, {
        nodeScriptPath: fakeServer,
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, sshAsLocalShell));
      const readPid = fs
        .readFileString(`${stateDir}/pid`)
        .pipe(Effect.map((pid) => Number(pid.trim())));
      const launchedPids: Array<number> = [];
      yield* Effect.addFinalizer(() =>
        Effect.forEach(launchedPids, (pid) =>
          Effect.sync(() => {
            try {
              process.kill(pid, "SIGKILL");
            } catch {}
          }),
        ),
      );

      const first = yield* launch;
      const firstPid = yield* readPid;
      launchedPids.push(firstPid);
      assert.deepEqual(yield* launch, first);
      assert.equal(yield* readPid, firstPid);

      // Reboot: our server is gone and its recorded PID now names something that
      // answers on the recorded port.
      process.kill(firstPid, "SIGKILL");
      yield* fs.remove(`${home}/.t3/userdata/server-runtime.json`);
      yield* fs.writeFileString(`${stateDir}/pid`, `${staleId}\n`);
      yield* fs.writeFileString(`${stateDir}/port`, `${holderPort}\n`);

      const relaunched = yield* launch;
      const pid = yield* readPid;
      if (pid !== staleId) launchedPids.push(pid);
      assert.notEqual(
        relaunched.remotePort,
        holderPort,
        `the launcher kept ${kind} as its running server`,
      );
      assert.isTrue(yield* isRunning(pid));
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.live("a reconnect names the previous server while it is still shutting down", () =>
    Effect.gen(function* () {
      const { fs, fakeServer, sshAsLocalShell, stateDir } = yield* prepare("an unrelated process");
      const launch = SshTunnel.launchOrReuseRemoteServer(target, undefined, {
        nodeScriptPath: fakeServer,
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, sshAsLocalShell));

      const first = yield* launch;
      const pid = Number((yield* fs.readFileString(`${stateDir}/pid`)).trim());
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          try {
            process.kill(pid, "SIGKILL");
          } catch {}
        }),
      );
      yield* HttpClient.get(`http://127.0.0.1:${first.remotePort}/stop`).pipe(
        Effect.flatMap((response) => response.text),
        Effect.provide(FetchHttpClient.layer),
      );

      const error = yield* Effect.flip(launch);
      assert.include(
        error.message,
        `The previous remote T3 server (PID ${pid}) is still shutting down.`,
      );
      assert.isTrue(yield* isRunning(pid), "the launcher signalled the stopping server");
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.live("renaming transfers management without restarting a running server", () =>
    Effect.gen(function* () {
      const { fs, home, fakeServer, sshAsLocalShell, stateDir } =
        yield* prepare("an unrelated process");
      const updatedServer = `${home}/fake-t3-next.cjs`;
      yield* fs.writeFileString(updatedServer, FAKE_SERVER);
      const renamed = { ...target, alias: "devbox-renamed" };
      const launch = (
        launchTarget: typeof renamed,
        nodeScriptPath: string,
        launcherId: string | null = "a".repeat(32),
      ) =>
        SshTunnel.launchOrReuseRemoteServer(
          launchTarget,
          undefined,
          { nodeScriptPath },
          launcherId,
        ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, sshAsLocalShell));
      const runtimePid = fs
        .readFileString(`${home}/.t3/userdata/server-runtime.json`)
        .pipe(Effect.map((runtime) => Number(JSON.parse(runtime).pid)));
      const launchedPids: Array<number> = [];
      yield* Effect.addFinalizer(() =>
        Effect.forEach(launchedPids, (pid) =>
          Effect.sync(() => {
            try {
              process.kill(pid, "SIGKILL");
            } catch {}
          }),
        ),
      );

      assert.equal((yield* launch(target, fakeServer)).remoteServerKind, "managed");
      const originalPid = yield* runtimePid;
      launchedPids.push(originalPid);

      // Another desktop on another version shares the server; it must not take it over.
      const otherDesktop = yield* launch(
        { ...target, alias: "devbox-other" },
        updatedServer,
        "b".repeat(32),
      );
      assert.equal(otherDesktop.remoteServerKind, "external");
      assert.isTrue(yield* isRunning(originalPid), "another desktop replaced the server");

      const afterRename = yield* launch(renamed, fakeServer);
      assert.equal(yield* runtimePid, originalPid, "renaming alone restarted the server");
      assert.equal(
        yield* fs.readFileString(`${stateDir}/managed`),
        "external\n",
        "the old alias still owns the server, so its disconnect would stop it",
      );
      const afterUpdate = yield* launch(renamed, updatedServer);
      launchedPids.push(yield* runtimePid);
      assert.deepEqual(
        [afterRename.remoteServerKind, afterUpdate.remoteServerKind],
        ["managed", "managed"],
      );
      assert.equal(yield* runtimePid, originalPid);

      // An explicit disconnect is required to replace a managed server.
      const updatedPid = yield* runtimePid;
      const renamedAndUpdated = yield* launch({ ...target, alias: "devbox-again" }, fakeServer);
      launchedPids.push(yield* runtimePid);
      assert.equal(renamedAndUpdated.remoteServerKind, "managed");
      assert.equal(yield* runtimePid, updatedPid);

      // A server that a launch without an ID started under a reused key is not this desktop's.
      const again = { ...target, alias: "devbox-again" };
      process.kill(yield* runtimePid, "SIGKILL");
      assert.equal((yield* launch(again, fakeServer, null)).remoteServerKind, "managed");
      const unownedPid = yield* runtimePid;
      launchedPids.push(unownedPid);
      const final = yield* launch({ ...target, alias: "devbox-final" }, updatedServer);
      assert.equal(final.remoteServerKind, "external");
      assert.isTrue(yield* isRunning(unownedPid), "a stale launcher ID claimed another's server");
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.live(
    "another desktop with the same connection details neither owns nor stops the server",
    () =>
      Effect.gen(function* () {
        const { fs, home, fakeServer, sshAsLocalShell, stateDir } =
          yield* prepare("an unrelated process");
        const launch = (launcherId: string) =>
          SshTunnel.launchOrReuseRemoteServer(
            target,
            undefined,
            { nodeScriptPath: fakeServer },
            launcherId,
          ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, sshAsLocalShell));
        const runtimePid = fs
          .readFileString(`${home}/.t3/userdata/server-runtime.json`)
          .pipe(Effect.map((runtime) => Number(JSON.parse(runtime).pid)));

        assert.equal((yield* launch("a".repeat(32))).remoteServerKind, "managed");
        const serverPid = yield* runtimePid;
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            try {
              process.kill(serverPid, "SIGKILL");
            } catch {}
          }),
        );

        const otherDesktop = yield* launch("b".repeat(32));
        assert.equal(
          yield* fs.readFileString(`${stateDir}/launcher`),
          `${"a".repeat(32)}\n`,
          "the second desktop recorded itself as the server's launcher",
        );
        assert.equal(otherDesktop.remoteServerKind, "external");

        const layer = Layer.mergeAll(
          NodeServices.layer,
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, sshAsLocalShell),
          Layer.succeed(HttpClient.HttpClient, testHttpClient),
          Layer.succeed(NetService.NetService, testNetService),
          SshAuth.SshPasswordPrompt.disabledLayer,
          SshTunnel.SshEnvironmentManager.layer({
            resolveCliRunner: Effect.succeed(ARCHIVE),
            resolveLauncherId: Effect.succeed("b".repeat(32)),
          }),
        );
        yield* Effect.flatMap(SshTunnel.SshEnvironmentManager, (manager) =>
          manager.disconnectEnvironment(target),
        ).pipe(Effect.provide(layer));
        assert.isTrue(
          yield* isRunning(serverPid),
          "the second desktop's disconnect stopped the server the first desktop launched",
        );
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.live.each(staleIds)("disconnecting does not signal %s named by the managed pid file", (kind) =>
    Effect.gen(function* () {
      const { fs, holder, sshAsLocalShell, staleId, stateDir } = yield* prepare(kind);
      yield* fs.makeDirectory(stateDir, { recursive: true });
      yield* fs.writeFileString(`${stateDir}/pid`, `${staleId}\n`);
      yield* fs.writeFileString(`${stateDir}/managed`, "managed\n");
      const layer = Layer.mergeAll(
        NodeServices.layer,
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, sshAsLocalShell),
        Layer.succeed(HttpClient.HttpClient, testHttpClient),
        Layer.succeed(NetService.NetService, testNetService),
        SshAuth.SshPasswordPrompt.disabledLayer,
        SshTunnel.SshEnvironmentManager.layer({ resolveCliRunner: Effect.succeed(ARCHIVE) }),
      );

      yield* Effect.flatMap(SshTunnel.SshEnvironmentManager, (manager) =>
        manager.disconnectEnvironment(target),
      ).pipe(Effect.provide(layer));
      assert.isTrue(yield* isRunning(holder.pid), `disconnecting signalled ${kind}`);
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});

// On macOS, Node can bind 127.0.0.1:<port> while another process (such as the
// desktop app with network access on) listens on *:<port>. Linux refuses that
// bind unless both sockets set SO_REUSEPORT, so on Linux the preload adds it to
// the picker's probe and the holder sets it too.

// Reuse decisions live in generated shell, so drive the real launch script in
// a temporary HOME. Each archive version gets a pre-installed fake runtime
// whose server writes the default runtime file the way `t3 serve` does.
describe("archive launch script", () => {
  const windowsHost = HostProcess.Platform.defaultValue() === "win32";
  const FAKE_T3 = `const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const path = require("node:path");
const [version, ...args] = process.argv.slice(2);
const flag = (name) => args[args.indexOf(name) + 1];
const probe = (port) =>
  new Promise((resolve) => {
    http
      .get({ hostname: "127.0.0.1", port, path: "/", timeout: 1000 }, (response) => {
        response.resume();
        resolve(response.statusCode === 200);
      })
      .once("error", () => resolve(false));
  });
const canBind = (port) =>
  new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
  });
(async () => {
  if (args[0] === "--version") return console.log(version);
  if (args[0] === "serve") {
    const server = http.createServer((_request, response) => response.end("ok"));
    server.listen(Number(flag("--port")), "127.0.0.1", () => {
      const port = server.address().port;
      const userdata = path.join(flag("--base-dir"), "userdata");
      fs.mkdirSync(userdata, { recursive: true });
      fs.writeFileSync(
        path.join(userdata, "server-runtime.json"),
        JSON.stringify({
          version: 1,
          pid: process.pid,
          port,
          origin: "http://127.0.0.1:" + port,
          startedAt: new Date().toISOString(),
          serverVersion: version,
        }),
      );
    });
    return;
  }
  const [helper, a, b, c] = args.slice(1);
  if (helper === "pick-port") {
    const start = Number(fs.existsSync(a) ? fs.readFileSync(a, "utf8") : b);
    for (let port = start; port < start + Number(c); port += 1) {
      if (await canBind(port)) return process.stdout.write(String(port));
    }
  } else if (helper === "wait-ready") {
    const timeout = path.join(process.env.HOME, "migration-timeouts");
    if (fs.existsSync(timeout)) {
      const log = path.join(process.env.HOME, ".t3/ssh-launch/test-state/server.log");
      fs.appendFileSync(log, "${DATABASE_MIGRATION_PROGRESS_MESSAGE} (4 of 14, long step)\\n");
      const remaining = Number(fs.readFileSync(timeout, "utf8")) - 1;
      if (remaining > 0) fs.writeFileSync(timeout, String(remaining));
      else fs.unlinkSync(timeout);
      process.exitCode = 2;
      return;
    }
    const deadline = Date.now() + Number(b);
    while (Date.now() < deadline) {
      if (await probe(Number(a))) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  } else if (helper === "runtime-port") {
    try {
      const runtime = JSON.parse(fs.readFileSync(a, "utf8"));
      process.kill(runtime.pid, 0);
      return process.stdout.write(runtime.pid + " " + runtime.port);
    } catch {}
  } else if (helper === "keep-server") {
    try {
      const runtime = JSON.parse(fs.readFileSync(a, "utf8"));
      const order = runtime.serverVersion.localeCompare(version, "en", { numeric: true });
      if (String(runtime.pid) === b && order >= 0) return;
    } catch {}
  }
  process.exitCode = 1;
})();
`;

  const isAlive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  const freeLoopbackPort = Effect.callback<number>((resume) => {
    const server = NodeNet.createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() =>
        resume(Effect.succeed(typeof address === "object" && address ? address.port : 0)),
      );
    });
  });

  const runScript = (home: string, args: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      // Effect kills a detached command's process group on nonzero exit. A failed SSH
      // command cannot signal the server on the other machine.
      const child = yield* spawner.spawn(
        ChildProcess.make("sh", args, { env: { HOME: home }, detached: false }),
      );
      const collect = (stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>) =>
        stream.pipe(Stream.decodeText(), Stream.mkString);
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [collect(child.stdout), collect(child.stderr), child.exitCode.pipe(Effect.map(Number))],
        { concurrency: "unbounded" },
      );
      return { stdout, stderr, exitCode };
    });

  // Installs a fake runtime per version so the runner never downloads. The
  // seeded remembered port keeps the test off the default 3773, which a live
  // T3 on this machine may own.
  const prepareLaunch = (versions: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-archive-launch-" });
      const home = `${root}/home`;
      const stateDir = `${home}/.t3/ssh-launch/test-state`;
      const fakeT3 = `${root}/fake-t3.cjs`;
      yield* fs.makeDirectory(stateDir, { recursive: true });
      yield* fs.writeFileString(`${stateDir}/port`, `${yield* freeLoopbackPort}\n`);
      yield* fs.writeFileString(fakeT3, FAKE_T3);
      for (const version of versions) {
        const runtimeDir = `${home}/.t3/runtime/versions/${version}`;
        yield* fs.makeDirectory(runtimeDir, { recursive: true });
        // The runner gets only HOME, so `node` would resolve on sh's default PATH, which may not have it.
        yield* fs.writeFileString(
          `${runtimeDir}/t3`,
          `#!/bin/sh\nexec ${shellSingleQuote(process.execPath)} ${shellSingleQuote(fakeT3)} ${shellSingleQuote(version)} "$@"\n`,
        );
        yield* fs.chmod(`${runtimeDir}/t3`, 0o755);
        yield* fs.writeFileString(`${runtimeDir}/.install-complete`, `${version}\n`);
      }
      const readManagedPid = fs
        .readFileString(`${stateDir}/pid`)
        .pipe(Effect.map((pid) => Number(pid.trim())));
      const readServerVersion = fs
        .readFileString(`${home}/.t3/userdata/server-runtime.json`)
        .pipe(Effect.map((raw) => (JSON.parse(raw) as { serverVersion: string }).serverVersion));
      // Launched servers outlive the script, so stop each PID it recorded.
      const launchedPids = new Set<number>();
      yield* Effect.addFinalizer(() =>
        readManagedPid.pipe(
          Effect.map((pid) => [...launchedPids, pid]),
          Effect.orElseSucceed(() => [...launchedPids]),
          Effect.map((pids) => {
            for (const pid of pids) {
              if (isAlive(pid)) process.kill(pid, "SIGKILL");
            }
          }),
        ),
      );
      const tryConnect = (archiveVersion: string) =>
        Effect.gen(function* () {
          const launch = `${root}/launch-${archiveVersion}.sh`;
          yield* fs.writeFileString(launch, SshTunnel.buildRemoteLaunchScript({ archiveVersion }));
          return yield* runScript(home, [launch, "test-state"]);
        });
      const connect = (archiveVersion: string) =>
        Effect.gen(function* () {
          const result = yield* tryConnect(archiveVersion);
          assert.equal(result.exitCode, 0, result.stderr);
          const pid = yield* readManagedPid;
          launchedPids.add(pid);
          return pid;
        });
      const timeoutDuringMigration = (waits: number) =>
        fs.writeFileString(`${home}/migration-timeouts`, String(waits));
      return { tryConnect, connect, readManagedPid, readServerVersion, timeoutDuringMigration };
    });

  it.live.skipIf(windowsHost)(
    "a reconnect from an older client keeps a newer managed server running",
    () =>
      Effect.gen(function* () {
        const { connect, readServerVersion } = yield* prepareLaunch(["0.1.5", "0.1.6"]);
        const newerPid = yield* connect("0.1.6");
        assert.equal(yield* readServerVersion, "0.1.6");

        const pidAfterOlderClient = yield* connect("0.1.5");
        assert.isTrue(
          isAlive(newerPid),
          "the 0.1.6 managed server was killed by a 0.1.5 reconnect",
        );
        assert.equal(pidAfterOlderClient, newerPid);
        assert.equal(yield* readServerVersion, "0.1.6");
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  // An NFS home can carry a ~/.t3 symlink whose target exists only on another host.
  it.live.skipIf(windowsHost)("launches through a ~/.t3 symlink whose target is missing", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-dangling-home-" });
      const home = `${root}/home`;
      const target = `${root}/shared/t3`;
      yield* fs.makeDirectory(home, { recursive: true });
      yield* fs.symlink(target, `${home}/.t3`);
      const launch = `${root}/launch.sh`;
      yield* fs.writeFileString(
        launch,
        SshTunnel.buildRemoteLaunchScript({
          archiveVersion: "0.1.6",
          releaseBaseUrl: "http://127.0.0.1:9",
        }),
      );
      const result = yield* runScript(home, [launch, "test-state"]);
      assert.notInclude(result.stderr, "File exists");
      assert.isTrue(yield* fs.exists(`${target}/ssh-launch/test-state`), result.stderr);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live.skipIf(windowsHost)(
    "a newer client reuses the older managed server until an explicit restart",
    () =>
      Effect.gen(function* () {
        const { connect, readServerVersion } = yield* prepareLaunch(["0.1.5", "0.1.6"]);
        const olderPid = yield* connect("0.1.5");

        const newerPid = yield* connect("0.1.6");
        assert.equal(newerPid, olderPid);
        assert.isTrue(isAlive(olderPid));
        assert.equal(yield* readServerVersion, "0.1.5");
      }).pipe(Effect.provide(NodeServices.layer)),
  );
  for (const waits of [1, 2]) {
    it.live.skipIf(windowsHost)(
      `keeps the migrating server after ${waits} readiness attempts`,
      () =>
        Effect.gen(function* () {
          const launch = yield* prepareLaunch(["0.1.6"]);
          yield* launch.timeoutDuringMigration(waits);
          const result = yield* launch.tryConnect("0.1.6");
          assert.equal(result.exitCode, waits === 1 ? 0 : 1, result.stderr);
          if (waits === 2) assert.include(result.stderr, "still upgrading");
          const pid = yield* launch.readManagedPid;
          assert.isTrue(isAlive(pid));
          assert.equal(yield* launch.connect("0.1.6"), pid);
        }).pipe(Effect.provide(NodeServices.layer)),
    );
  }
});

describe("SSH launch during desktop update", () => {
  it.effect("recovers a stale launch without removing another recovery marker", () =>
    Effect.gen(function* () {
      const result = runLauncher(yield* captureLauncher, { staleLocks: "both" });
      assert.deepEqual(result.output, { remotePort: 5999, serverKind: "managed" });
      assert.isTrue(result.breakLockExists);
    }),
  );

  it.effect("reports the recovery marker when it alone blocks a launch", () =>
    Effect.gen(function* () {
      const script = (yield* captureLauncher).replace("T3_LOCK_WAITED=0", "T3_LOCK_WAITED=9999");
      const result = runLauncher(script, { staleLocks: "liveMarker", allowFailure: true });
      assert.notEqual(result.status, 0);
      assert.include(result.stderr, ".launch.lock.break");
      assert.isTrue(result.breakLockExists);
    }),
  );

  it.effect("a launch without flock or Perl leaves only a recoverable PID during startup", () =>
    Effect.gen(function* () {
      const script = (yield* captureLauncher).replaceAll(/command -v (?:flock|perl)\b/g, "false");
      const first = runLauncher(script, {});
      assert.deepEqual(first.output, { remotePort: 5999, serverKind: "managed" });
      assert.notInclude(first.events, "held-break");
      const next = runLauncher(script, { staleLocks: "pid" });
      assert.deepEqual(next.output, first.output);
      assert.notInclude(next.events, "held-break");
      assert.isFalse(next.breakLockExists);
      const unsafe = runLauncher(script, { staleLocks: "both", allowFailure: true });
      assert.notEqual(unsafe.status, 0);
      assert.isTrue(unsafe.breakLockExists);
    }),
  );

  it.effect("archive launcher reuses the replacement without host Node", () =>
    Effect.gen(function* () {
      const script = yield* captureLauncherFor({ archiveVersion: "1.2.3" });
      const result = runLauncher(script, {
        archive: true,
        marker: { startedAt: 0, expiresAt: 60_000 },
        readyAt: 2_000,
      });
      assert.deepEqual(result.output, { remotePort: 4888, serverKind: "external" });
      assert.equal(result.now, 2_000);
      assert.isFalse(result.events.some((event) => event.startsWith("start ")));
    }),
  );

  it.effect.each(["managed", "external"] as const)(
    "reuses recorded %s server without runtime metadata or an update wait",
    (recordedKind) =>
      Effect.gen(function* () {
        const result = runLauncher(yield* captureLauncher, {
          marker: { startedAt: 0, expiresAt: 60_000 },
          recordedKind,
        });
        assert.deepEqual(result.output, { remotePort: 5999, serverKind: recordedKind });
        assert.equal(result.now, 0);
        assert.isFalse(result.events.some((event) => event.startsWith("kill ")));
        assert.isFalse(result.events.some((event) => event.startsWith("start ")));
      }),
  );

  it.effect.each([
    ["malformed", "broken"],
    ["future", { startedAt: 1_000, expiresAt: 61_000 }],
    ["expired", { startedAt: -60_000, expiresAt: 0 }],
  ] as const)("preserves %s markers without waiting", ([, marker]) =>
    Effect.gen(function* () {
      const result = runLauncher(yield* captureLauncher, { marker });
      assert.equal(result.now, 0);
      assert.isTrue(result.markerExists);
      assert.deepEqual(result.output, { remotePort: 5999, serverKind: "managed" });
    }),
  );

  it.effect("bounds the wait when the host clock jumps back", () =>
    Effect.gen(function* () {
      const result = runLauncher(yield* captureLauncher, {
        marker: { startedAt: 0, expiresAt: 60_000 },
        clockJump: -30_000,
      });
      assert.deepEqual(result.output, { remotePort: 5999, serverKind: "managed" });
      assert.isBelow(result.events.filter((event) => event.startsWith("runtime ")).length, 62);
    }),
  );

  it.effect("refreshes runtime after readiness removes the marker between polls", () =>
    Effect.gen(function* () {
      const result = runLauncher(yield* captureLauncher, {
        marker: { startedAt: 0, expiresAt: 60_000 },
        readyAt: 8_000,
        clearMarkerOnReady: true,
      });
      assert.deepEqual(result.output, { remotePort: 4888, serverKind: "external" });
      assert.equal(result.now, 8_000);
      assert.isFalse(result.markerExists);
      assert.isFalse(result.events.some((event) => event.startsWith("start ")));
      assert.isFalse(result.events.some((event) => event.startsWith("kill ")));
    }),
  );

  it.effect("reuses a runtime published before the first marker read", () =>
    Effect.gen(function* () {
      const result = runLauncher(yield* captureLauncher, {
        marker: { startedAt: 0, expiresAt: 60_000 },
        publishAfterFirstRuntimeRead: true,
      });
      assert.deepEqual(result.output, { remotePort: 4888, serverKind: "external" });
      assert.equal(result.now, 0);
      assert.isFalse(result.events.some((event) => event.startsWith("start ")));
    }),
  );

  it.effect("waits across the eight-second installer gap and reuses the replacement server", () =>
    Effect.gen(function* () {
      const result = runLauncher(yield* captureLauncher, {
        marker: { startedAt: 0, expiresAt: 60_000 },
        readyAt: 8_000,
      });
      assert.deepEqual(result.output, { remotePort: 4888, serverKind: "external" });
      assert.equal(result.now, 8_000);
      assert.isFalse(result.events.some((event) => event.startsWith("start ")));
      assert.isAtLeast(result.events.filter((event) => event.startsWith("runtime ")).length, 2);
    }),
  );

  it.effect("keeps waiting while a stale runtime record points at a dead port", () =>
    Effect.gen(function* () {
      const result = runLauncher(yield* captureLauncher, {
        marker: { startedAt: 0, expiresAt: 60_000 },
        initialPort: 3773,
        readyAt: 3_000,
      });
      assert.deepEqual(result.output, { remotePort: 4888, serverKind: "external" });
      assert.equal(result.now, 3_000);
      assert.isFalse(result.events.some((event) => event.startsWith("start ")));
    }),
  );

  it.effect("starts a server when the marker expires without a replacement becoming ready", () =>
    Effect.gen(function* () {
      const result = runLauncher(yield* captureLauncher, {
        marker: { startedAt: 0, expiresAt: 60_000 },
      });
      assert.deepEqual(result.output, { remotePort: 5999, serverKind: "managed" });
      assert.isAtLeast(result.now, 60_000);
      assert.isAtMost(result.now, 61_000);
      assert.isTrue(result.markerExists, "an expired marker is ignored, not deleted");
      assert.equal(result.events.filter((event) => event.startsWith("start ")).length, 1);
    }),
  );

  it.effect.each([false, true])(
    "waits for a boot service between two servers (archive: %s)",
    (archive) =>
      Effect.gen(function* () {
        const script = yield* archive
          ? captureLauncherFor({ archiveVersion: "1.2.3" })
          : captureLauncher;
        const result = runLauncher(script, { archive, serviceServing: true, readyAt: 5_000 });
        assert.deepEqual(result.output, { remotePort: 4888, serverKind: "external" });
        assert.equal(result.now, 5_000);
        assert.isFalse(result.events.some((event) => event.startsWith("start ")));
      }),
  );

  it.effect("fails without starting a second server when the home's owner never answers", () =>
    Effect.gen(function* () {
      const result = runLauncher(yield* captureLauncher, {
        serviceServing: true,
        allowFailure: true,
      });
      assert.equal(result.status, 1);
      assert.include(result.stderr, "no second server was started");
      assert.equal(result.now, 60_000);
      assert.isFalse(result.events.some((event) => event.startsWith("start ")));
    }),
  );

  it.effect("starts immediately without a marker", () =>
    Effect.gen(function* () {
      const result = runLauncher(yield* captureLauncher, {});
      assert.deepEqual(result.output, { remotePort: 5999, serverKind: "managed" });
      assert.equal(result.now, 0);
      assert.equal(result.events.filter((event) => event.startsWith("start ")).length, 1);
      assert.equal(result.events.filter((event) => event.startsWith("marker ")).length, 1);
      assert.equal(result.events.filter((event) => event.startsWith("runtime ")).length, 1);
    }),
  );
});

describe.skipIf(HostProcess.Platform.defaultValue() === "win32")("remote stop script", () => {
  // In a container whose PID 1 never reaps orphans (`sshd && exec sleep infinity`),
  // a stopped server stays a zombie, and kill -0 still accepts its PID.
  it.live("disconnecting stops a managed server whose exit is never reaped", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const realSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-stop-zombie-" });
      const home = `${root}/home`;
      const target = { alias: "devbox", hostname: "devbox", username: null, port: null } as const;
      const stateDir = `${home}/.t3/ssh-launch/${yield* remoteStateKey(target)}`;
      yield* fs.makeDirectory(stateDir, { recursive: true });
      // The shell starts the server, then becomes a sleep that never waits for it.
      const parent = yield* realSpawner.spawn(
        ChildProcess.make("/bin/sh", [
          "-c",
          `"$0" -e 'setInterval(() => {}, 1000)' serve --host 127.0.0.1 --port 5999 & echo $!; exec sleep 30`,
          process.execPath,
        ]),
      );
      const serverPid = Number(
        Option.getOrThrow(
          yield* parent.stdout.pipe(Stream.decodeText(), Stream.splitLines, Stream.runHead),
        ),
      );
      yield* fs.writeFileString(`${stateDir}/pid`, `${serverPid}\n`);
      yield* fs.writeFileString(`${stateDir}/port`, "5999\n");
      yield* fs.writeFileString(`${stateDir}/managed`, "managed\n");
      const sshAsLocalShell = ChildProcessSpawner.make((command) => {
        if (command._tag !== "StandardCommand" || command.command !== "ssh") {
          return realSpawner.spawn(command);
        }
        if (command.args.includes("-G")) return Effect.succeed(makeSuccessfulProcess(""));
        const [remote = "sh", ...remoteArgs] = command.args.slice(command.args.indexOf("--") + 2);
        return realSpawner.spawn(
          ChildProcess.make(remote as string, remoteArgs, {
            ...command.options,
            env: { PATH: process.env.PATH ?? "", HOME: home },
            extendEnv: false,
          }),
        );
      });
      const layer = Layer.mergeAll(
        NodeServices.layer,
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, sshAsLocalShell),
        Layer.succeed(HttpClient.HttpClient, testHttpClient),
        Layer.succeed(NetService.NetService, testNetService),
        SshAuth.SshPasswordPrompt.disabledLayer,
        SshTunnel.SshEnvironmentManager.layer({ resolveCliRunner: Effect.succeed(ARCHIVE) }),
      );

      yield* Effect.flatMap(SshTunnel.SshEnvironmentManager, (manager) =>
        manager.disconnectEnvironment(target),
      ).pipe(Effect.provide(layer));
      assert.isFalse(yield* fs.exists(`${stateDir}/pid`), "the stopped server is still on record");
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});
