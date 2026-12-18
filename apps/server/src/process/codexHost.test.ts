// @effect-diagnostics nodeBuiltinImport:off -- Exercise the actual helper boundary with disposable Linux processes.
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeStreamConsumers from "node:stream/consumers";

import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";

import {
  hasParkedCodexHost,
  hostKey,
  hostPaths,
  lockHost,
  openCodexHost,
  retireParkedCodexHost,
  type CodexHostConnection,
} from "./codexHostClient.ts";

const native = `
  const net = require("node:net");
  if (process.argv.at(-2) !== "--listen" || !process.argv.at(-1).startsWith("unix://")) process.exit(1);
  net.createServer(socket => {
    socket.on("error", () => {});
    socket.once("data", data => {
      if (String(data) === "exit") process.exit(0);
      if (String(data) === "observe") return socket.write("ready");
      socket.end(JSON.stringify([process.pid, process.env.TEST_VALUE]));
    });
  }).listen(process.argv.at(-1).slice("unix://".length));
`;

const target = {
  threadId: "thread",
  endpoint: "http://127.0.0.1:1234/mcp",
  authorizationHeader: "Bearer private",
};

async function fixture() {
  const stateDir = await NodeFSP.mkdtemp(
    NodePath.join(NodeOS.tmpdir(), "t3-host-" + "x".repeat(110)),
  );
  const input = {
    stateDir,
    instanceId: "instance",
    sessionId: "session",
    binaryPath: process.execPath,
    args: ["-e", native, "--"],
    env: { TEST_VALUE: "secret", T3_SERVICE_LAUNCHER_CONTEXT: "old" },
    adopt: false,
    wrap: async (command: string, args: readonly string[]) => {
      expect(command).toBe(process.execPath);
      expect(args).toEqual([expect.stringMatching(/\/bin\.ts$/), "__codex-host"]);
      return { command, args };
    },
  };
  const connections: CodexHostConnection[] = [];
  const key = await hostKey(stateDir, input.sessionId);
  return {
    input,
    key,
    paths: hostPaths(key),
    async open(overrides: Partial<Parameters<typeof openCodexHost>[0]> = {}) {
      const connection = await openCodexHost({ ...input, ...overrides });
      connections.push(connection);
      return connection;
    },
    parked: () => hasParkedCodexHost(stateDir, input.sessionId),
    retire: () => retireParkedCodexHost(stateDir, input.sessionId),
    async [Symbol.asyncDispose]() {
      await Promise.all(connections.map((host) => host.close()));
      await NodeFSP.rm(stateDir, { recursive: true, force: true });
    },
  };
}

async function identify(host: CodexHostConnection) {
  const socket = NodeNet.createConnection(host.socketPath);
  socket.write("identify");
  return NodeStreamConsumers.json(socket);
}

async function observeExit(socketPath: string) {
  const socket = NodeNet.createConnection(socketPath);
  // A connected socket can still be queued in the kernel when the fixture exits.
  socket.write("observe");
  await NodeEvents.EventEmitter.once(socket, "data");
  return { exited: NodeEvents.EventEmitter.once(socket, "close") };
}

describe.runIf(HostProcess.Platform.defaultValue() === "linux")("Codex host", () => {
  it("does not reclaim a starting host before its control socket is listening", async () => {
    await using test = await fixture();
    const lock = await lockHost(test.paths);
    if (!lock) throw new Error("Cannot lock fixture");
    try {
      await NodeFSP.mkdir(test.paths.directory, { mode: 0o700 });
      const before = await NodeFSP.stat(test.paths.directory);
      await expect(test.open()).rejects.toThrow();
      await expect(test.retire()).rejects.toThrow();
      expect((await NodeFSP.stat(test.paths.directory)).ino).toBe(before.ino);
    } finally {
      lock.close();
      await test.retire();
    }
  });

  it("allows exactly one new owner after SIGKILL leaves a stale control socket", async () => {
    await using test = await fixture();
    const { key, paths } = test;
    const helper = NodeChildProcess.spawn(process.execPath, [
      NodePath.join(import.meta.dirname, "../bin.ts"),
      "__codex-host",
    ]);
    const exited = NodeEvents.EventEmitter.once(helper, "exit");
    try {
      helper.stdin.end(JSON.stringify({ ...test.input, key, nonce: "test", identity: "test" }));
      await NodeEvents.EventEmitter.once(helper.stdout, "data");
      await expect(test.open()).rejects.toThrow();
      await expect(test.retire()).rejects.toThrow();
      const control = NodeNet.createConnection(paths.control);
      control.write('{"type":"start","nonce":"test"}\n');
      await NodeEvents.EventEmitter.once(control, "data");
      const native = await observeExit(paths.native);
      helper.kill("SIGKILL");
      expect((await exited)[1]).toBe("SIGKILL");
      expect((await NodeFSP.lstat(paths.control)).isSocket()).toBe(true);
      if (!NodeFS.existsSync("/usr/bin/setpriv")) {
        await expect(test.open()).rejects.toThrow();
        NodeNet.createConnection(paths.native).end("exit");
      }
      await native.exited;

      const attempts = await Promise.allSettled([test.open(), test.open()]);
      const winners = attempts.flatMap((result) =>
        result.status === "fulfilled" ? [result.value] : [],
      );
      expect(winners).toHaveLength(1);
      const [winner] = winners;
      if (!winner) throw new Error("No replacement host");
      expect(await identify(winner)).toEqual([expect.any(Number), "secret"]);
      await winner.close();
      await expect(NodeFSP.stat(paths.directory)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      helper.kill();
      await exited;
      await test.retire();
    }
  });

  it("retires a released handoff only after the native process and sockets are gone", async () => {
    await using test = await fixture();
    await test.retire();
    const host = await test.open();
    const original = await identify(host);
    await expect(test.retire()).rejects.toThrow();
    expect(await host.park({})).toBe(true);
    await expect(test.retire()).rejects.toThrow();
    expect(await identify(host)).toEqual(original);
    await host.close();
    const { exited } = await observeExit(host.socketPath);
    await test.retire();
    await expect(NodeFSP.stat(test.paths.directory)).rejects.toMatchObject({ code: "ENOENT" });
    await exited;
    await test.retire();
    await (await test.open()).close();
  });

  it("leaves a surviving native listener and untrusted socket entries intact", async () => {
    await using test = await fixture();
    const { directory, native } = test.paths;
    await NodeFSP.mkdir(directory, { mode: 0o700 });
    try {
      const survivor = NodeNet.createServer((socket) => socket.destroy());
      survivor.listen(native);
      await NodeEvents.EventEmitter.once(survivor, "listening");
      try {
        await expect(test.open()).rejects.toThrow();
        await expect(test.retire()).rejects.toThrow();
        expect((await NodeFSP.lstat(native)).isSocket()).toBe(true);
      } finally {
        await survivor[Symbol.asyncDispose]();
      }

      const target = NodePath.join(test.input.stateDir, "untouched");
      await NodeFSP.writeFile(target, "untouched");
      await NodeFSP.symlink(target, native);
      await expect(test.open()).rejects.toThrow();
      await expect(test.retire()).rejects.toThrow();
      expect(await NodeFSP.readlink(native)).toBe(target);
      expect(await NodeFSP.readFile(target, "utf8")).toBe("untouched");
      await NodeFSP.unlink(native);
      await test.retire();
      await expect(NodeFSP.stat(directory)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await NodeFSP.rm(directory, { recursive: true, force: true });
    }
  });

  it("only lets one controller reclaim a parked native process and its relay", async () => {
    await using test = await fixture();
    const host = await test.open();
    const original = await identify(host);
    expect(original).toEqual([expect.any(Number), "secret"]);
    expect(await test.parked()).toBe(false);
    await expect(test.open({ adopt: true })).rejects.toThrow();
    await expect(test.open()).rejects.toThrow();
    const credential = await host.register(target);
    expect(credential.authorizationHeader).not.toBe(target.authorizationHeader);

    const metadata = { threads: ["private", "ß".repeat(70_000)] };
    expect(await host.park(metadata)).toBe(true);
    expect(await test.parked()).toBe(false);
    await host.close();
    expect(await test.parked()).toBe(true);
    const directory = NodePath.dirname(host.socketPath);
    expect((await NodeFSP.stat(directory)).mode & 0o777).toBe(0o700);
    expect((await NodeFSP.readdir(directory)).toSorted()).toEqual(["codex.sock", "control.sock"]);
    expect(await NodeFSP.readdir(test.input.stateDir)).toEqual([]);

    const adopt = () =>
      test.open({
        adopt: true,
        env: { T3_SERVICE_LAUNCHER_CONTEXT: "trial", TEST_VALUE: "secret" },
        wrap: async () => {
          throw new Error("Cannot spawn during adoption");
        },
      });
    const claims = await Promise.allSettled([adopt(), adopt()]);
    const winners = claims.flatMap((claim) => (claim.status === "fulfilled" ? [claim.value] : []));
    expect(winners).toHaveLength(1);
    const [adopted] = winners;
    if (!adopted) throw new Error("No controller");
    expect(adopted.socketPath).toBe(host.socketPath);
    expect(adopted.metadata).toEqual(metadata);
    expect(await identify(adopted)).toEqual(original);
    expect(await test.parked()).toBe(false);
    const rotated = { ...target, authorizationHeader: "Bearer rotated" };
    expect(await adopted.register(rotated)).toEqual(credential);
    await adopted.unregister(target.threadId);
    expect(await adopted.register(rotated)).not.toEqual(credential);
    await adopted.close();
    await expect(NodeFSP.stat(directory)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(adopt()).rejects.toThrow();
  });

  it("refuses to contact a host outside a private directory", async () => {
    await using test = await fixture();
    const host = await test.open();
    const directory = NodePath.dirname(host.socketPath);
    expect(await host.park({})).toBe(true);
    await host.close();
    try {
      await NodeFSP.chmod(directory, 0o750);
      expect(await test.parked()).toBe(false);
      await expect(test.open({ adopt: true })).rejects.toThrow();
      await expect(test.retire()).rejects.toThrow();
    } finally {
      await NodeFSP.chmod(directory, 0o700);
      await (await test.open({ adopt: true })).close();
    }
  });

  it("tolerates a new fnm shell path only when its target is unchanged", async () => {
    await using test = await fixture();
    const env = async (name: string, dir: string) => {
      const link = NodePath.join(test.input.stateDir, name);
      await NodeFSP.symlink(dir, link);
      return { ...test.input.env, FNM_MULTISHELL_PATH: link, PATH: link + "/bin:/usr/bin" };
    };
    const host = await test.open({ env: await env("probe-one", test.input.stateDir) });
    expect(await host.park({})).toBe(true);
    await host.close();
    const next = await test.open({ adopt: true, env: await env("probe-two", test.input.stateDir) });
    expect(await next.park({})).toBe(true);
    await next.close();
    await expect(
      test.open({
        adopt: true,
        env: await env("different", NodePath.dirname(test.input.stateDir)),
      }),
    ).rejects.toThrow();
  });

  it("rejects a changed provider environment and retires the parked process before returning", async () => {
    await using test = await fixture();
    const host = await test.open();
    expect(await host.park({})).toBe(true);
    await host.close();
    await expect(test.open({ adopt: true, env: { TEST_VALUE: "changed" } })).rejects.toThrow();
    expect(await test.parked()).toBe(false);
    await expect(NodeFSP.stat(host.socketPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("keeps Codex alive for orderly shutdown when a tool call prevents parking", async () => {
    await using test = await fixture();
    const host = await test.open();
    const original = await identify(host);
    const arrived = Promise.withResolvers<NodeHttp.ServerResponse>();
    await using server = NodeHttp.createServer((_request, reply) => arrived.resolve(reply));
    server.listen(0, "127.0.0.1");
    await NodeEvents.EventEmitter.once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing test address");
    const relay = await host.register({
      ...target,
      endpoint: "http://127.0.0.1:" + address.port + "/mcp",
    });
    const response = new Promise<number | undefined>((resolve) => {
      NodeHttp.request(
        relay.endpoint,
        {
          method: "POST",
          headers: { authorization: relay.authorizationHeader, "content-type": "application/json" },
        },
        (reply) => {
          reply.resume();
          resolve(reply.statusCode);
        },
      )
        .once("error", () => resolve(undefined))
        .end(JSON.stringify({ jsonrpc: "2.0", method: "tools/call", id: 1 }));
    });
    const reply = await arrived.promise;
    try {
      expect(await host.park({})).toBe(false);
      expect(await identify(host)).toEqual(original);
      expect(await test.parked()).toBe(false);
      reply.writeHead(204).end();
      expect(await response).toBe(204);
      await host.close();
      await expect(NodeFSP.stat(host.socketPath)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      server.closeAllConnections();
    }
  });

  it("releases ownership after spawn failure, failed park and native process exit", async () => {
    await using test = await fixture();
    await expect(
      test.open({ binaryPath: NodePath.join(test.input.stateDir, "missing") }),
    ).rejects.toThrow();
    const host = await test.open();
    expect(await host.park({ invalid: 1n })).toBe(false);
    await expect(NodeFSP.stat(host.socketPath)).rejects.toMatchObject({ code: "ENOENT" });

    const next = await test.open();
    const socket = NodeNet.createConnection(next.socketPath);
    socket.write("exit");
    await NodeEvents.EventEmitter.once(socket, "close");
    await next.close();
    await expect(NodeFSP.stat(next.socketPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("reaps Codex when its controller exits without parking", async () => {
    await using test = await fixture();
    const client = new URL("./codexHostClient.ts", import.meta.url).href;
    const controller = NodeChildProcess.spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
      import { openCodexHost } from ${JSON.stringify(client)};
      const host = await openCodexHost({
        ...JSON.parse(process.argv[1]),
        wrap: async (command, args) => ({ command, args }),
      });
      process.stdout.end(host.socketPath);
      process.stdin.resume().once("end", () => process.exit(0));
    `,
        JSON.stringify({ ...test.input, env: {} }),
      ],
      { stdio: ["pipe", "pipe", "ignore"] },
    );
    const done = NodeEvents.EventEmitter.once(controller, "exit");
    try {
      const path = await NodeStreamConsumers.text(controller.stdout);
      const { exited } = await observeExit(path);
      controller.stdin.end();
      await exited;
      expect((await done)[0]).toBe(0);
    } finally {
      controller.stdin.end();
    }
  });

  it("expires an unclaimed handoff, even if the old controller stays connected", async () => {
    await using test = await fixture();
    const helper = new URL("./codexHost.ts", import.meta.url).href;
    const host = await test.open({
      wrap: async (command) => ({
        command,
        args: [
          "--input-type=module",
          "-e",
          `
          import { runCodexHost } from ${JSON.stringify(helper)};
          await runCodexHost(0);
        `,
        ],
      }),
    });
    const { exited } = await observeExit(host.socketPath);
    expect(await host.park({})).toBe(true);
    await exited;
    await host.close();
    expect(await test.parked()).toBe(false);
  });
});
