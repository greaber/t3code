// @effect-diagnostics nodeBuiltinImport:off -- Exercise the pre-CLI relay with isolated HTTP fixtures.
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodeStreamConsumers from "node:stream/consumers";

import { expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";

import { T3_MCP_TOOL_TIMEOUT_SECONDS } from "./codexHostClient.ts";
import { createCodexMcpRelay } from "./codexMcpRelay.ts";

vi.mock("node:os", { spy: true });

const VERSION = "2025-06-18";
const initialize = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-11-25",
    capabilities: { elicitation: {} },
    clientInfo: { name: "codex", version: "1" },
  },
});
const restore = initialize.replace("2025-11-25", VERSION);
const initialized = '{"jsonrpc":"2.0","method":"notifications/initialized"}';
const list = '{"jsonrpc":"2.0","id":2,"method":"tools/list"}';
const mutation = '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"write"}}';

async function fixture(handler: NodeHttp.RequestListener) {
  const server = NodeHttp.createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing fixture port");
  return {
    endpoint: `http://127.0.0.1:${address.port}/mcp`,
    [Symbol.dispose]() {
      server.close();
      server.closeAllConnections();
    },
  };
}

async function setup() {
  const relay = await createCodexMcpRelay();
  return { ...relay, [Symbol.dispose]: relay.close };
}

interface Client {
  endpoint: string;
  authorizationHeader: string;
}

function send(client: Client, body: string, headers: Record<string, string> = {}, method = "POST") {
  const request = NodeHttp.request(client.endpoint, {
    agent: false,
    method,
    headers: {
      authorization: client.authorizationHeader,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
  });
  const result = new Promise<NodeHttp.IncomingMessage>((resolve, reject) => {
    request.on("response", resolve);
    request.on("error", reject);
  });
  // Node sends 100 Continue when the relay has received the headers, even while parked.
  const admitted = headers.expect
    ? new Promise<void>((resolve, reject) => {
        request.once("error", reject);
        request.once("continue", resolve);
      })
    : undefined;
  request.end(body);
  return { admitted, result };
}

async function call(...args: Parameters<typeof send>) {
  const response = await send(...args).result;
  const body = await NodeStreamConsumers.text(response);
  return { status: response.statusCode, headers: response.headers, body };
}

function session(id: string) {
  return { "mcp-session-id": id, "mcp-protocol-version": VERSION };
}

function negotiate(response: NodeHttp.ServerResponse, id: string, version = VERSION) {
  const payload = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: version } });
  response
    .writeHead(200, {
      ...session(id),
      "mcp-protocol-version": version,
      "content-type": "text/event-stream",
    })
    .end(`data: ${payload}\n\n`);
}

async function open(client: Client) {
  const reply = await call(client, initialize);
  expect(reply.status).toBe(200);
  const id = reply.headers["mcp-session-id"];
  if (typeof id !== "string") throw new Error("Missing MCP session");
  return session(id);
}

it("isolates credentials and sessions, rejects browser requests and never follows a redirect", async () => {
  const calls: string[] = [];
  using target = await fixture((request, response) => {
    calls.push(request.headers.authorization ?? "");
    if (request.headers.authorization === "Bearer a") negotiate(response, "private-session");
    else response.writeHead(307, { location: "/other" }).end();
  });
  using relay = await setup();
  const a = relay.register({
    threadId: "a",
    endpoint: target.endpoint,
    authorizationHeader: "Bearer a",
  });
  const b = relay.register({
    threadId: "b",
    endpoint: target.endpoint,
    authorizationHeader: "Bearer b",
  });
  expect(a.authorizationHeader).not.toBe("Bearer a");
  expect(a.authorizationHeader).not.toBe(b.authorizationHeader);
  const headers = await open(a);
  expect(headers["mcp-session-id"]).not.toBe("private-session");
  expect((await call(b, mutation, headers)).status).toBe(404);
  expect((await call(a, mutation, session("private-session"))).status).toBe(404);
  expect((await call(a, mutation, { authorization: "Bearer b" })).status).toBe(401);
  expect((await call(a, mutation, { origin: "http://localhost" })).status).toBe(403);
  expect((await call(b, mutation)).status).toBe(502);
  expect(calls).toEqual(["Bearer a", "Bearer b"]);
  for (const endpoint of [
    "http://example.com:8000/mcp",
    "http://127.0.0.1:8000/other",
    target.endpoint + "?other",
    "http://127.0.0.1@localhost:8000/mcp",
    a.endpoint,
  ]) {
    expect(() =>
      relay.register({ threadId: "a", endpoint, authorizationHeader: "Bearer c" }),
    ).toThrow();
  }
  expect((await call(a, list, headers)).status).toBe(401);
});

it("accepts only local interface addresses for a server bound to a specific IP", async () => {
  const nic = { mac: "00:00:00:00:00:00", internal: false, cidr: null, netmask: "" };
  using interfaces = vi.spyOn(NodeOS, "networkInterfaces").mockReturnValue({
    test: [
      { ...nic, family: "IPv4", address: "100.64.0.40" },
      { ...nic, family: "IPv6", address: "fd00::40", scopeid: 0 },
    ],
  });
  using relay = await setup();
  const register = (host: string) =>
    relay.register({
      threadId: "a",
      endpoint: `http://${host}:43123/mcp`,
      authorizationHeader: "Bearer a",
    });
  const client = register("100.64.0.40");
  expect(register("[fd00::40]")).toEqual(client);
  expect(register("[::1]")).toEqual(client);
  for (const host of ["100.64.0.41", "[fd00::41]", "0.0.0.0", "[::]", "localhost"]) {
    expect(() => register(host)).toThrow();
  }
  const previous = register("100.64.0.40");
  interfaces.mockReturnValue({});
  expect(() => register("100.64.0.40")).toThrow();
  expect((await call(previous, list)).status).toBe(401);
});

it("resumes a held tool call on its original session when the controller cancels", async () => {
  const calls: Array<[string | string[] | undefined, string]> = [];
  using target = await fixture(async (request, response) => {
    const body = await NodeStreamConsumers.text(request);
    calls.push([request.headers["mcp-session-id"], body]);
    if (body === initialize) return negotiate(response, "original");
    response.writeHead(204).end();
  });
  using relay = await setup();
  const input = { threadId: "a", endpoint: target.endpoint, authorizationHeader: "Bearer a" };
  const client = relay.register(input);
  const headers = await open(client);
  const deadline = new AbortController();
  using _timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
  expect(relay.reserveRestart()).toBe(true);
  const pending = send(client, mutation, { ...headers, expect: "100-continue" });
  await pending.admitted;
  deadline.abort();
  expect(() => relay.register({ ...input, threadId: "b" })).toThrow();
  expect(() => relay.register({ ...input, authorizationHeader: "Bearer rotated" })).toThrow();
  expect(relay.register(input)).toEqual(client);
  relay.cancelRestart();
  const response = await pending.result;
  response.resume();
  expect(response.statusCode).toBe(204);
  expect(calls).toEqual([
    [undefined, initialize],
    ["original", mutation],
  ]);
});

it("keeps a call held across back-to-back controller commands until it is revoked", async () => {
  using target = await fixture((_request, response) => response.writeHead(204).end());
  using relay = await setup();
  const client = relay.register({
    threadId: "a",
    endpoint: target.endpoint,
    authorizationHeader: "Bearer a",
  });
  expect(relay.reserveRestart()).toBe(true);
  const pending = send(client, mutation, { expect: "100-continue" });
  await pending.admitted;
  // Multiple control frames can arrive in a single socket read.
  relay.cancelRestart();
  expect(relay.reserveRestart()).toBe(true);
  const next = send(client, list, { expect: "100-continue" });
  await next.admitted;
  relay.unregister("a");
  for (const request of [pending, next]) {
    const reply = await request.result;
    reply.resume();
    expect(reply.statusCode).toBe(503);
  }
});

it.each([true, false])(
  "rebinds a parked session once on the new port and sends each pending call once (reserved: %s)",
  async (reserved) => {
    const calls: Array<[string | undefined, string | string[] | undefined, string]> = [];
    const restoring = Promise.withResolvers<void>();
    const ready = Promise.withResolvers<void>();
    using old = await fixture((request, response) => {
      if (request.headers["mcp-session-id"]) response.writeHead(202).end();
      else negotiate(response, "old-session");
    });
    using fresh = await fixture(async (request, response) => {
      const body = await NodeStreamConsumers.text(request);
      calls.push([request.headers.authorization, request.headers["mcp-session-id"], body]);
      if (body === restore) {
        restoring.resolve();
        await ready.promise;
        response
          .writeHead(200, { ...session("new-session"), "content-type": "application/json" })
          .end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: VERSION } }));
        return;
      }
      if (body === initialized) response.writeHead(202).end();
      else if (request.method === "DELETE") response.writeHead(204).end();
      else response.writeHead(200, session("new-session")).end("fresh result");
    });
    using listen = vi.spyOn(NodeHttp.Server.prototype, "listen");
    using relay = await setup();
    // A body larger than the stream buffer stays incomplete while the relay is parked.
    expect(listen.mock.contexts[0]).toMatchObject({
      requestTimeout: T3_MCP_TOOL_TIMEOUT_SECONDS * 1_000,
      headersTimeout: 60_000,
    });
    const client = relay.register({
      threadId: "a",
      endpoint: old.endpoint,
      authorizationHeader: "Bearer old",
    });
    const headers = await open(client);
    expect((await call(client, initialized, headers)).status).toBe(202);
    // A long replay can delay both this thread's registration and admission on /mcp.
    let elapsed = new AbortController();
    const timeout = AbortSignal.timeout;
    using _adoption = vi
      .spyOn(AbortSignal, "timeout")
      .mockImplementation((ms) => (ms <= 30 * 60_000 ? elapsed.signal : timeout(ms)));
    const enqueue = (body: string) => send(client, body, { ...headers, expect: "100-continue" });
    const largeCall = JSON.stringify({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "html_preview", arguments: { html: "x".repeat(256 * 1_024) } },
    });
    if (reserved) expect(relay.reserveRestart()).toBe(true);
    const held = reserved ? enqueue(largeCall) : undefined;
    if (held) await held.admitted;
    expect(relay.park()).toBe(true);
    const queued = [enqueue(list), held ?? enqueue(largeCall)];
    await Promise.all(queued.map((request) => request.admitted));
    expect(relay.park()).toBe(false);
    elapsed.abort();
    elapsed = new AbortController();
    expect(
      relay.register({
        threadId: "a",
        endpoint: fresh.endpoint,
        authorizationHeader: "Bearer fresh",
      }),
    ).toEqual(client);
    expect(
      await Promise.race([
        restoring.promise,
        ...queued.map((call) => call.result.then((r) => r.statusCode)),
      ]),
    ).toBeUndefined();
    expect(calls).toEqual([["Bearer fresh", undefined, restore]]);
    elapsed.abort();
    ready.resolve();
    for (const pending of queued) {
      const reply = await pending.result;
      expect(reply.headers["mcp-session-id"]).toBe(headers["mcp-session-id"]);
      expect(await NodeStreamConsumers.text(reply)).toBe("fresh result");
    }
    expect(calls.slice(0, 2)).toEqual([
      ["Bearer fresh", undefined, restore],
      ["Bearer fresh", "new-session", initialized],
    ]);
    expect(calls.slice(2)).toHaveLength(2);
    expect(calls.slice(2)).toEqual(
      expect.arrayContaining([
        ["Bearer fresh", "new-session", list],
        ["Bearer fresh", "new-session", largeCall],
      ]),
    );
    expect((await call(client, "", headers, "DELETE")).status).toBe(204);
    expect((await call(client, list, headers)).status).toBe(404);
  },
);

it("refuses an incompatible session and withholds the mutation if renegotiation fails", async () => {
  const bodies: string[] = [];
  using target = await fixture(async (request, response) => {
    bodies.push(await NodeStreamConsumers.text(request));
    negotiate(
      response,
      "session",
      request.headers.authorization === "Bearer ok" ? VERSION : "unknown",
    );
  });
  using relay = await setup();
  const register = (key: string) =>
    relay.register({
      threadId: "a",
      endpoint: target.endpoint,
      authorizationHeader: `Bearer ${key}`,
    });
  const client = register("ok");
  const headers = await open(client);
  expect(relay.park()).toBe(true);
  register("incompatible");
  expect((await call(client, mutation, headers)).status).toBe(502);
  expect(bodies).toEqual([initialize, restore]);
  await open(client);
  expect(relay.reserveRestart()).toBe(false);
  expect(relay.park()).toBe(false);
});

it("cancels a displaced handshake before it can send a tool call with stale credentials", async () => {
  const started = Promise.withResolvers<void>();
  const calls: string[] = [];
  using target = await fixture(async (request, response) => {
    const body = await NodeStreamConsumers.text(request);
    calls.push(body);
    if (body === initialize) return negotiate(response, "initial");
    if (body === restore) {
      started.resolve();
      return;
    }
    response.writeHead(204).end();
  });
  using relay = await setup();
  const register = (key: string) =>
    relay.register({
      threadId: "a",
      endpoint: target.endpoint,
      authorizationHeader: `Bearer ${key}`,
    });
  const client = register("initial");
  const headers = await open(client);
  expect(relay.park()).toBe(true);
  register("intermediate");
  const pending = call(client, mutation, headers);
  await started.promise;
  expect(relay.park()).toBe(false);
  register("final");
  expect((await pending).status).toBe(502);
  expect(calls).toEqual([initialize, restore]);
});

it("never resends a mutation when the target disconnects before replying", async () => {
  const calls: string[] = [];
  using target = await fixture(async (request, response) => {
    const body = await NodeStreamConsumers.text(request);
    calls.push(body);
    if (body === mutation) response.destroy();
    else response.writeHead(200).end("ok");
  });
  using relay = await setup();
  const input = { threadId: "a", endpoint: target.endpoint, authorizationHeader: "Bearer a" };
  const client = relay.register(input);
  expect((await call(client, mutation)).status).toBe(502);
  expect(relay.park()).toBe(true);
  relay.register({ ...input, authorizationHeader: "Bearer fresh" });
  expect((await call(client, list)).body).toBe("ok");
  expect(calls).toEqual([mutation, list]);
});

it("blocks parking during streamed tool results and releases passive event listeners", async () => {
  const tool = Promise.withResolvers<NodeHttp.ServerResponse>();
  const closed = Promise.withResolvers<void>();
  using target = await fixture((request, response) => {
    response.writeHead(200, { "content-type": "text/event-stream" }).write(": keepalive\n\n");
    if (request.method === "GET") response.once("close", closed.resolve);
    else tool.resolve(response);
  });
  using relay = await setup();
  const client = relay.register({
    threadId: "a",
    endpoint: target.endpoint,
    authorizationHeader: "Bearer a",
  });
  const listener = await send(client, "", {}, "GET").result;
  listener.on("error", () => {}).resume();
  const stream = await send(client, mutation).result;
  expect(relay.park()).toBe(false);
  (await tool.promise).end("data: result\n\n");
  expect(await NodeStreamConsumers.text(stream)).toContain("data: result");
  expect(relay.park()).toBe(true);
  await closed.promise;
});

it("can park again while a passive GET waits for registration", async () => {
  using target = await fixture((_request, response) => response.writeHead(204).end());
  using relay = await setup();
  const input = { threadId: "a", endpoint: target.endpoint, authorizationHeader: "Bearer a" };
  const client = relay.register(input);
  expect(relay.park()).toBe(true);
  const pending = send(client, "", { expect: "100-continue" }, "GET");
  await pending.admitted;
  const parked = relay.park();
  relay.register(input);
  const reply = await pending.result;
  reply.resume();
  expect(parked).toBe(true);
  expect(reply.statusCode).toBe(204);
});

it("cancels the upstream upload when a client aborts a streamed tool request", async () => {
  const started = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  using target = await fixture((request, response) => {
    request.once("data", started.resolve);
    response.once("close", closed.resolve);
  });
  using relay = await setup();
  const client = relay.register({
    threadId: "a",
    endpoint: target.endpoint,
    authorizationHeader: "Bearer a",
  });
  const upload = NodeHttp.request(client.endpoint, {
    method: "POST",
    agent: false,
    headers: { authorization: client.authorizationHeader, "mcp-method": "tools/call" },
  });
  upload.on("error", () => {});
  upload.write(mutation.slice(0, -1));
  await started.promise;
  expect(relay.park()).toBe(false);
  upload.destroy();
  await closed.promise;
  expect(relay.park()).toBe(true);
});

it("bounds parked requests, revokes waiting and old clients and closes its listening socket", async () => {
  using target = await fixture((_request, response) => response.writeHead(204).end());
  using relay = await setup();
  const input = { threadId: "a", endpoint: target.endpoint, authorizationHeader: "Bearer a" };
  const client = relay.register(input);
  expect(relay.park()).toBe(true);
  const queued = Array.from({ length: 16 }, () =>
    send(client, mutation, { expect: "100-continue" }),
  );
  await Promise.all(queued.map((request) => request.admitted));
  expect((await call(client, mutation)).status).toBe(503);
  relay.unregister("a");
  for (const pending of queued) {
    const reply = await pending.result;
    reply.resume();
    expect(reply.statusCode).toBe(503);
  }
  const replacement = relay.register(input);
  expect((await call(client, mutation)).status).toBe(401);
  expect((await call(replacement, list)).status).toBe(204);
  relay.close();
  await expect(call(replacement, list)).rejects.toMatchObject({ code: "ECONNREFUSED" });
});

it("drains by holding new calls while it waits for a running one, and gives up in time", async () => {
  const calls: Array<{ body: string; response: NodeHttp.ServerResponse }> = [];
  using upstream = await fixture((request, response) => {
    void NodeStreamConsumers.text(request).then((body) => {
      if (body === initialize) return negotiate(response, "upstream");
      calls.push({ body, response });
    });
  });
  using relay = await setup();
  const client = relay.register({
    threadId: "thread",
    endpoint: upstream.endpoint,
    authorizationHeader: "Bearer server",
  });
  const headers = await open(client);
  const running = call(client, mutation, headers);
  await vi.waitFor(() => expect(calls).toHaveLength(1));

  expect(await relay.drain(50)).toBe(false);
  const draining = relay.drain(60_000);
  const held = send(client, list, { ...headers, expect: "100-continue" });
  await held.admitted;
  calls[0]?.response.end("done");
  expect(await draining).toBe(true);
  expect((await running).body).toBe("done");
  expect(calls.map(({ body }) => body)).toEqual([mutation]);
  relay.cancelRestart();
  await vi.waitFor(() => expect(calls).toHaveLength(2));
  // A cancelled wait ends at once and holds nothing.
  const abandoned = relay.drain(60_000);
  relay.cancelRestart();
  expect(await abandoned).toBe(false);
  calls[1]?.response.end();
  await held.result;
});
