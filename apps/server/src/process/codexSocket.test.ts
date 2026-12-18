// @effect-diagnostics nodeBuiltinImport:off -- ws upgrades the fixture's HTTP server on a Unix socket.
import * as NodeHttp from "node:http";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodeWS from "@effect/platform-node/NodeWS";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Queue from "effect/Queue";

import { connectCodexSocket } from "./codexSocket.ts";

const listen = Effect.fn("CodexSocketTest.listen")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped({ directory: "/tmp", prefix: "t3-ws-" });
  const path = `${dir}/codex :#.sock`;
  const server = yield* Effect.acquireRelease(
    Effect.sync(() => NodeHttp.createServer()),
    (server) =>
      Effect.callback<void>((resume) => {
        server.close(() => resume(Effect.void));
      }),
  );
  yield* Effect.promise(
    () =>
      new Promise<void>((resolve, reject) => {
        server.once("error", reject).listen(path, resolve);
      }),
  );
  return { path, server };
}, Effect.provide(NodeFileSystem.layer));

const fixture = Effect.fn("CodexSocketTest.fixture")(function* () {
  const { path, server } = yield* listen();
  const sockets = yield* Effect.acquireRelease(
    Effect.sync(() => new NodeWS.WebSocketServer({ server })),
    (sockets) =>
      Effect.sync(() => {
        for (const socket of sockets.clients) socket.terminate();
        sockets.close();
      }),
  );
  const peer = yield* Deferred.make<NodeWS.WebSocket>();
  const closed = yield* Deferred.make<void>();
  const frames = yield* Queue.unbounded<{ text: string; binary: boolean }>();
  sockets.on("connection", (socket) => {
    socket.on("message", (data, binary) =>
      Queue.offerUnsafe(frames, { text: data.toString(), binary }),
    );
    socket.once("close", () => Deferred.doneUnsafe(closed, Effect.void));
    Deferred.doneUnsafe(peer, Effect.succeed(socket));
  });
  return {
    path,
    peer: Deferred.await(peer),
    closed: Deferred.await(closed),
    frame: Queue.take(frames),
  };
});

describe.skipIf(HostProcess.Platform.defaultValue() === "win32")("connectCodexSocket", () => {
  it.live("exchanges one text record per message and closes the socket on scope exit", () =>
    Effect.gen(function* () {
      const fixtureServer = yield* fixture();
      yield* Effect.scoped(
        Effect.gen(function* () {
          const client = yield* connectCodexSocket(fixtureServer.path, {});
          const peer = yield* fixtureServer.peer;
          const deltas: unknown[] = [];
          yield* client.handleUnknownServerNotification((_method, payload) =>
            Effect.sync(() => {
              deltas.push(payload);
            }),
          );
          yield* client.notify("initialized", undefined);
          const account = yield* client.request("account/read", {}).pipe(Effect.forkScoped);
          expect(yield* fixtureServer.frame).toEqual({
            text: '{"method":"initialized"}',
            binary: false,
          });
          const { text, binary } = yield* fixtureServer.frame;
          expect(binary).toBe(false);
          expect(text).not.toContain("\n");
          const request = JSON.parse(text) as { id: number };
          expect(request).toMatchObject({ method: "account/read", params: {} });
          const delta = { text: "first\nsecond 🐈" };
          peer.send(JSON.stringify({ method: "fixture/delta", params: delta }));
          const result = { account: null, requiresOpenaiAuth: false };
          const response = JSON.stringify({ id: request.id, result });
          peer.send(response.slice(0, 5), { fin: false });
          peer.send(response.slice(5));
          expect(yield* Fiber.join(account)).toEqual(result);
          expect(deltas).toEqual([delta]);
        }),
      );
      yield* fixtureServer.closed;
    }),
  );

  it.live("holds socket intake during reservation and drains in order on cancellation", () =>
    Effect.gen(function* () {
      const { path, peer } = yield* fixture();
      const entered = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const client = yield* connectCodexSocket(
        path,
        {},
        Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(resume))),
      );
      const socket = yield* peer;
      const received: unknown[] = [];
      yield* client.handleUnknownServerNotification((_method, payload) =>
        Effect.sync(() => {
          received.push(payload);
        }),
      );
      const sent = [{ index: 1 }, { index: 2 }];
      for (const params of sent) socket.send(JSON.stringify({ method: "fixture/delta", params }));
      yield* Deferred.await(entered);
      expect(received).toEqual([]);
      yield* Deferred.succeed(resume, undefined);
      socket.close();
      yield* Effect.flip(client.awaitTermination);
      expect(received).toEqual(sent);
    }),
  );

  it.live("drains a burst of messages in order before reporting a clean close", () =>
    Effect.gen(function* () {
      const { path, peer } = yield* fixture();
      const client = yield* connectCodexSocket(path, {});
      const socket = yield* peer;
      const started = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const received: unknown[] = [];
      yield* client.handleUnknownServerNotification((_method, payload) =>
        Effect.gen(function* () {
          yield* Deferred.succeed(started, undefined);
          yield* Deferred.await(resume);
          received.push(payload);
        }),
      );
      const sent = Array.from({ length: 64 }, (_, index) => ({ index, text: "x".repeat(4096) }));
      for (const params of sent) {
        socket.send(JSON.stringify({ method: "fixture/delta", params }) + "\n");
      }
      socket.close();
      yield* Deferred.await(started);
      yield* Deferred.succeed(resume, undefined);
      yield* Effect.flip(client.awaitTermination);
      expect(received).toEqual(sent);
    }),
  );

  it.live("fails pending and subsequent requests when the peer disappears", () =>
    Effect.gen(function* () {
      const { path, peer, frame } = yield* fixture();
      const client = yield* connectCodexSocket(path, {});
      const pending = yield* client
        .request("account/read", {})
        .pipe(Effect.flip, Effect.forkScoped);
      yield* frame;
      (yield* peer).terminate();
      const failure = yield* Effect.flip(client.awaitTermination);
      expect(failure._tag).toBe("CodexAppServerInputStreamEndedError");
      expect(yield* Fiber.join(pending)).toBe(failure);
      expect(yield* Effect.flip(client.request("account/read", {}))).toBe(failure);
    }),
  );

  it.live.each(["binary", "batched"])("rejects a %s message before routing it", (kind) =>
    Effect.gen(function* () {
      const { path, peer, frame, closed } = yield* fixture();
      const client = yield* connectCodexSocket(path, {});
      const pending = yield* client
        .request("account/read", {})
        .pipe(Effect.flip, Effect.forkScoped);
      const request = JSON.parse((yield* frame).text) as { id: number };
      const response = JSON.stringify({ id: request.id, result: true });
      (yield* peer).send(kind === "binary" ? Buffer.from(response) : `${response}\n${response}`);
      expect(yield* Fiber.join(pending)).toMatchObject({
        _tag: "CodexAppServerTransportError",
        operation: "read-input-stream",
      });
      yield* closed;
    }),
  );

  it.live("reports a typed connection failure and releases an interrupted handshake", () =>
    Effect.gen(function* () {
      const { path, server } = yield* listen();
      const failure = yield* Effect.flip(connectCodexSocket(`${path}.missing`, {}));
      expect(failure).toMatchObject({ _tag: "CodexSocketConnectError", cause: { code: "ENOENT" } });

      const accepted = yield* Deferred.make<void>();
      const closed = yield* Deferred.make<void>();
      server.once("upgrade", (_request, socket) => {
        socket.once("end", () => socket.end());
        socket.once("close", () => Deferred.doneUnsafe(closed, Effect.void));
        socket.resume();
        Deferred.doneUnsafe(accepted, Effect.void);
      });
      const opening = yield* Effect.forkScoped(connectCodexSocket(path, {}));
      yield* Deferred.await(accepted);
      yield* Fiber.interrupt(opening);
      yield* Deferred.await(closed);
    }),
  );
});
