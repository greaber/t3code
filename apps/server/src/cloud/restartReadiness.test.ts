// @effect-diagnostics nodeBuiltinImport:off -- The external watcher speaks this protocol over a Unix socket.
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";

import {
  makeRestartAdmission,
  reserveAll,
  type RestartHold,
} from "../orchestration-v2/RestartAdmission.ts";
import { listenForRestart } from "./restartReadiness.ts";

const version = "0.1.13-grant.17";
const targetVersion = "0.1.13-grant.18";
const query = { pid: process.pid, targetVersion, runIds: ["run"] };
async function setup(reserve?: Effect.Effect<RestartHold | undefined>) {
  const baseDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-hold-"));
  const runtime = NodePath.join(baseDir, "runtime");
  await NodeFSP.mkdir(runtime);
  const environment = NodePath.join(baseDir, "service.env");
  await NodeFSP.writeFile(environment, "T3CODE_DURABLE_CODEX=1\nT3CODE_RESTART_READINESS=1\n", {
    mode: 0o600,
  });
  const marker = NodePath.join(runtime, ".restart-pending");
  const selection = NodePath.join(runtime, "service-state.json");
  await NodeFSP.writeFile(marker, targetVersion);
  await NodeFSP.writeFile(selection, JSON.stringify({ protocol: 4, activeVersion: targetVersion }));
  const calls: string[] = [];
  let valid = true;
  const cancelled = Promise.withResolvers<void>();
  const stop = await listenForRestart(
    {
      baseDir,
      stateDir: baseDir,
      version,
      restart: (target, deadline) => {
        assert.equal(target, targetVersion);
        assert.isTrue(Number.isSafeInteger(deadline));
        calls.push("requested");
      },
      reserve: (ids) =>
        reserve ??
        Effect.sync(() => {
          calls.push(...ids);
          return {
            confirm: Effect.sync(() => valid),
            cancel: Effect.sync(() => {
              calls.push("cancelled");
              cancelled.resolve();
            }),
          };
        }),
    },
    Effect.runPromise,
    300,
  );
  const connect = (request: unknown = query) => {
    const socket = NodeNet.createConnection(NodePath.join(baseDir, `restart-${process.pid}.sock`));
    const input = socket.setEncoding("utf8")[Symbol.asyncIterator]();
    socket.write(JSON.stringify(request) + "\n");
    return { socket, read: async () => (await input.next()).value };
  };
  return {
    marker,
    socketPath: NodePath.join(baseDir, `restart-${process.pid}.sock`),
    restartMarker: NodePath.join(runtime, "desktop-update-restart"),
    environment,
    calls,
    connect,
    cancelled: cancelled.promise,
    invalidate() {
      valid = false;
    },
    async [Symbol.asyncDispose]() {
      stop();
      await NodeFSP.rm(baseDir, { force: true, recursive: true });
    },
  };
}

it.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "rejects stale targets, mismatched identities and missing or duplicate runs before reservation",
  async () => {
    for (const invalid of [
      { ...query, pid: 1 + process.pid },
      { ...query, targetVersion: version },
      { ...query, runIds: [] },
      { ...query, idle: true },
      { ...query, idle: true, runIds: undefined },
      { ...query, runIds: ["run", "run"] },
      { ...query, targetVersion: "0.1.13-grant.19" },
    ]) {
      await using fixture = await setup();
      assert.isUndefined(await fixture.connect(invalid).read());
      assert.deepEqual(fixture.calls, []);
    }
  },
);

it.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "withdraws an obsolete idle guard after reconfiguration but keeps refusing invalid settings",
  async () => {
    for (const [configuration, withdraw] of [
      ["T3CODE_DURABLE_CODEX=1\nT3CODE_RESTART_READINESS=1\nOTHER=1\n", true],
      ["", false],
      ["T3CODE_DURABLE_CODEX=1\nT3CODE_RESTART_READINESS=invalid\n", false],
      ["T3CODE_DURABLE_CODEX=0\n", true],
      ["T3CODE_DURABLE_CODEX=1\n", true],
      ["T3CODE_DURABLE_CODEX=1\nT3CODE_RESTART_READINESS=0\n", true],
    ] as const) {
      await using fixture = await setup();
      await NodeFSP.writeFile(fixture.environment, configuration);
      assert.isUndefined(await fixture.connect().read());
      assert.isTrue((await NodeFSP.stat(fixture.socketPath)).isSocket());
      const channel = fixture.connect({ ...query, runIds: [], idle: true });
      assert.isUndefined(await channel.read());
      assert.deepEqual(fixture.calls, []);
      if (withdraw)
        await expect(NodeFSP.stat(fixture.socketPath)).rejects.toMatchObject({ code: "ENOENT" });
      else assert.isTrue((await NodeFSP.stat(fixture.socketPath)).isSocket());
    }
  },
);

it.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "withdraws idle readiness only for an expired restart marker without removing it",
  async () => {
    for (const stale of [false, true]) {
      await using fixture = await setup();
      await NodeFSP.writeFile(fixture.restartMarker, "", { mode: 0o600 });
      if (stale) await NodeFSP.utimes(fixture.restartMarker, 1, 1);
      const channel = fixture.connect({ ...query, runIds: [], idle: true });
      assert.isUndefined(await channel.read());
      assert.deepEqual(fixture.calls, []);
      assert.isTrue((await NodeFSP.stat(fixture.restartMarker)).isFile());
      if (stale)
        await expect(NodeFSP.stat(fixture.socketPath)).rejects.toMatchObject({ code: "ENOENT" });
      else assert.isTrue((await NodeFSP.stat(fixture.socketPath)).isSocket());
    }
  },
);

it.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "holds and rechecks an explicitly idle server before requesting restart",
  async () => {
    await using fixture = await setup();
    const channel = fixture.connect({ ...query, runIds: [], idle: true });
    assert.equal(await channel.read(), "ready\n");
    channel.socket.write("commit\n");
    assert.equal(await channel.read(), "requested\n");
    await fixture.cancelled;
    assert.deepEqual(fixture.calls, ["requested", "cancelled"]);
  },
);

it.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "leaves a pre-existing restart marker alone without reserving the host",
  async () => {
    await using fixture = await setup();
    await NodeFSP.writeFile(fixture.restartMarker, "");
    await NodeFSP.utimes(fixture.restartMarker, 1, 1);
    const channel = fixture.connect();
    try {
      assert.isUndefined(await channel.read());
      assert.deepEqual(fixture.calls, []);
      assert.equal((await NodeFSP.stat(fixture.restartMarker)).mtimeMs, 1000);
    } finally {
      channel.socket.destroy();
    }
  },
);

it
  .skipIf(HostProcess.Platform.defaultValue() !== "linux")
  .each([
    "abandon",
    "restage",
    "disable",
    "remove",
    "permissions",
    "marker",
    "busy",
    "accept",
  ] as const)("rechecks a staged update and bounds the reservation on %s", async (operation) => {
  await using fixture = await setup();
  const channel = fixture.connect();
  assert.equal(await channel.read(), "ready\n");
  if (operation === "abandon") channel.socket.end();
  else {
    if (operation === "restage") await NodeFSP.writeFile(fixture.marker, "0.1.13-grant.20");
    if (operation === "disable")
      await NodeFSP.writeFile(fixture.environment, "T3CODE_DURABLE_CODEX=0\n");
    if (operation === "remove") await NodeFSP.unlink(fixture.environment);
    if (operation === "permissions") await NodeFSP.chmod(fixture.environment, 0o660);
    if (operation === "marker") await NodeFSP.writeFile(fixture.restartMarker, "");
    if (operation === "busy") fixture.invalidate();
    channel.socket.write("commit\n");
    assert.strictEqual(await channel.read(), operation === "accept" ? "requested\n" : "declined\n");
  }
  await fixture.cancelled;
  assert.deepEqual(
    fixture.calls,
    operation === "accept" ? ["run", "requested", "cancelled"] : ["run", "cancelled"],
  );
});

for (const stage of ["inspection", "reserve", "policy", "commit"] as const) {
  it.effect.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    `reopens admission when the watcher disconnects during ${stage}`,
    () =>
      Effect.gen(function* () {
        const gate = makeRestartAdmission();
        const entered = yield* Deferred.make<void>();
        const released = yield* Deferred.make<void>();
        const stall = Effect.andThen(Deferred.succeed(entered, undefined), Effect.never);
        const events: string[] = [];
        let checks = 0;
        const participant = {
          reserve: Effect.andThen(
            Effect.sync(() => {
              events.push("paused");
            }),
            stage === "reserve" ? stall : Effect.succeed(true),
          ),
          confirm: Effect.suspend(() =>
            stage === "policy" || (stage === "commit" && ++checks === 2)
              ? stall
              : Effect.succeed(true),
          ),
          cancel: Effect.sync(() => {
            events.push("resumed");
          }),
        };
        const reservation = reserveAll(
          {
            ...gate,
            resume: Effect.andThen(gate.resume, Deferred.succeed(released, undefined)).pipe(
              Effect.asVoid,
            ),
          },
          stage === "inspection" ? stall : Effect.succeed([participant]),
          Effect.succeed(true),
        );
        const fixture = yield* Effect.acquireDisposable(Effect.promise(() => setup(reservation)));
        const channel = fixture.connect();
        if (stage === "commit") {
          assert.equal(yield* Effect.promise(channel.read), "ready\n");
          channel.socket.write("commit\n");
        }
        yield* Deferred.await(entered);
        const admitted = gate.track(Effect.succeed(true), Effect.succeed(false));
        assert.isFalse(yield* admitted);
        channel.socket.end();
        yield* Deferred.await(released);
        assert.isTrue(yield* admitted);
        assert.isTrue(yield* gate.pause);
        assert.deepEqual(events, stage === "inspection" ? [] : ["paused", "resumed"]);
        assert.deepEqual(fixture.calls, []);
      }),
  );
}
