// @effect-diagnostics nodeBuiltinImport:off -- The Codex host runs before the CLI runtime loads.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodeStreamPromises from "node:stream/promises";
import * as NodeTimersPromises from "node:timers/promises";

import { T3_MCP_TOOL_TIMEOUT_SECONDS } from "./codexHostClient.ts";

const VERSION = "2025-06-18";
const SESSION = "mcp-session-id";
const PROTOCOL = "mcp-protocol-version";
const MAX_HANDSHAKE_BYTES = 64 * 1024;
const MAX_SESSIONS = 32;
const MAX_WAITING = 16;
// Registration waits for earlier turns. The handshake waits for every turn to finish rejoining.
const TOOL_TIMEOUT_MS = T3_MCP_TOOL_TIMEOUT_SECONDS * 1_000;

interface Credential {
  endpoint: string;
  authorizationHeader: string;
}

interface Target extends Credential {
  lifetime: AbortController;
  bindings: Map<string, Promise<string>>;
}

interface Handshake {
  body: string;
  id: string | number;
}

interface Thread {
  authorizationHeader: string;
  target: Target | undefined;
  sessions: Map<string, Handshake | null>;
  waiting: Set<() => void>;
}

function token() {
  return NodeCrypto.randomBytes(32).toString("base64url");
}

function localMcpAddress(endpoint: string) {
  const match = /^http:\/\/(?:([\d.]+)|\[([\da-f:]+)\]):[1-9]\d{0,4}\/mcp$/.exec(endpoint);
  const address = match?.[1] ?? match?.[2];
  if (!address || !URL.canParse(endpoint)) return undefined;
  if (address === "127.0.0.1" || address === "::1") return address;
  try {
    const local = Object.values(NodeOS.networkInterfaces()).some((entries) =>
      entries?.some((entry) => entry.address === address),
    );
    return local ? address : undefined;
  } catch {
    return undefined;
  }
}

function send(
  target: Target,
  signal: AbortSignal,
  method: string,
  headers: NodeHttp.OutgoingHttpHeaders,
  body?: string | NodeHttp.IncomingMessage,
) {
  return new Promise<NodeHttp.IncomingMessage>((resolve, reject) => {
    signal.throwIfAborted();
    // An interface can disappear after registration. Bind the source to the same IP too.
    const localAddress = localMcpAddress(target.endpoint);
    if (!localAddress) throw new Error("Invalid Codex MCP target");
    const upstream = NodeHttp.request(
      target.endpoint,
      {
        method,
        signal,
        localAddress,
        agent: false,
        headers: { ...headers, authorization: target.authorizationHeader },
      },
      resolve,
    );
    upstream.on("error", reject);
    if (typeof body === "string" || body === undefined) upstream.end(body);
    else body.pipe(upstream);
  });
}

async function readHandshake(message: NodeHttp.IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of message) {
    size += chunk.length;
    if (size > MAX_HANDSHAKE_BYTES) throw new Error("Oversized MCP handshake");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function handshake(
  body: string,
  reply: string,
  headers: NodeHttp.IncomingHttpHeaders,
): Handshake | null {
  try {
    const input = JSON.parse(body) as {
      jsonrpc?: unknown;
      method?: unknown;
      id?: unknown;
      params?: { clientInfo?: unknown; capabilities?: unknown };
    };
    if (
      input.jsonrpc !== "2.0" ||
      input.method !== "initialize" ||
      (typeof input.id !== "number" && typeof input.id !== "string") ||
      !accepted(reply, input.id, headers)
    ) {
      return null;
    }
    // Reconstruct only initialize. Never keep a batch, tool call or trailing data for replay.
    return {
      id: input.id,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: input.id,
        method: "initialize",
        params: {
          protocolVersion: VERSION,
          capabilities: input.params?.capabilities,
          clientInfo: input.params?.clientInfo,
        },
      }),
    };
  } catch {
    return null;
  }
}

function accepted(reply: string, id: string | number, headers: NodeHttp.IncomingHttpHeaders) {
  if (headers[PROTOCOL] !== undefined && headers[PROTOCOL] !== VERSION) return false;
  const data = reply.split(/\r?\n/).findLast((line) => line.startsWith("data:"));
  const rpc = JSON.parse(data?.slice(5) ?? reply) as {
    jsonrpc?: unknown;
    id?: unknown;
    result?: { protocolVersion?: unknown };
    error?: unknown;
  };
  return (
    rpc.jsonrpc === "2.0" &&
    rpc.id === id &&
    !("error" in rpc) &&
    rpc.result?.protocolVersion === VERSION
  );
}

async function restore(target: Target, init: Handshake) {
  const signal = AbortSignal.any([target.lifetime.signal, AbortSignal.timeout(TOOL_TIMEOUT_MS)]);
  const headers = {
    accept: "application/json, text/event-stream",
    "content-type": "application/json",
  };
  const response = await send(target, signal, "POST", headers, init.body);
  const sessionId = response.headers[SESSION];
  const reply = await readHandshake(response);
  if (
    response.statusCode !== 200 ||
    typeof sessionId !== "string" ||
    !sessionId ||
    !accepted(reply, init.id, response.headers)
  ) {
    throw new Error("MCP session negotiation failed");
  }
  const ready = await send(
    target,
    signal,
    "POST",
    { ...headers, [SESSION]: sessionId, [PROTOCOL]: VERSION },
    '{"jsonrpc":"2.0","method":"notifications/initialized"}',
  );
  const ack = await readHandshake(ready);
  if (
    (ready.statusCode !== 202 && ready.statusCode !== 200 && ready.statusCode !== 204) ||
    ack.trim()
  ) {
    throw new Error("MCP session rejected");
  }
  return sessionId;
}

async function bind(thread: Thread, target: Target, id: string) {
  const existing = target.bindings.get(id);
  if (existing) return existing;
  const init = thread.sessions.get(id);
  if (!init) throw new Error("Unsupported MCP session");
  const pending = restore(target, init).catch((error: unknown) => {
    target.bindings.delete(id);
    throw error;
  });
  target.bindings.set(id, pending);
  return pending;
}

function waitForRegistration(
  thread: Thread,
  response: NodeHttp.ServerResponse,
  timeout?: AbortSignal,
) {
  return new Promise<void>((resolve) => {
    const wake = () => {
      timeout?.removeEventListener("abort", wake);
      thread.waiting.delete(wake);
      response.off("close", wake);
      resolve();
    };
    timeout?.addEventListener("abort", wake);
    thread.waiting.add(wake);
    response.once("close", wake);
  });
}

function detach(thread: Thread) {
  thread.target?.lifetime.abort();
  thread.target = undefined;
}

export async function createCodexMcpRelay() {
  const threads = new Map<string, Thread>();
  const credentials = new Map<string, Thread>();
  const busy = new Set<NodeHttp.ServerResponse>();
  let reserved = false;
  const activeTarget = (thread: Thread) => (reserved ? undefined : thread.target);

  async function handle(request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse) {
    const { method, headers } = request;
    if (request.url !== "/mcp") return response.writeHead(404).end();
    if (headers.origin !== undefined) return response.writeHead(403).end();
    const thread = credentials.get(headers.authorization ?? "");
    if (!thread) return response.writeHead(401).end();
    if (method !== "POST" && method !== "GET" && method !== "DELETE") {
      return response.writeHead(405).end();
    }
    const id = headers[SESSION];
    if (id !== undefined && (typeof id !== "string" || !thread.sessions.has(id))) {
      return response.writeHead(404).end();
    }

    // Calls admitted during a reservation haven't touched either target. Only the
    // controller can end the hold, and parking starts the usual reconnect deadline.
    const held = reserved;
    let target = activeTarget(thread);
    if (!held && method !== "GET") busy.add(response);
    if (!target && thread.waiting.size >= MAX_WAITING) return response.writeHead(503).end();
    while (!target) {
      const timeout = reserved ? undefined : AbortSignal.timeout(TOOL_TIMEOUT_MS);
      await waitForRegistration(thread, response, timeout);
      if (response.destroyed) return;
      if (timeout?.aborted || !credentials.has(thread.authorizationHeader))
        return response.writeHead(503).end();
      target = activeTarget(thread);
    }
    if (held && method !== "GET") busy.add(response);

    const client = new AbortController();
    response.once("close", () => client.abort());
    const signal = AbortSignal.any([client.signal, target.lifetime.signal]);
    const forwarded: NodeHttp.OutgoingHttpHeaders = {};
    for (const key of [
      "accept",
      "content-type",
      PROTOCOL,
      "mcp-method",
      "mcp-name",
      "t3-tool-exposure",
      "t3-mode-limit",
      "last-event-id",
    ]) {
      if (headers[key] !== undefined) forwarded[key] = headers[key];
    }
    if (id !== undefined) forwarded[SESSION] = await bind(thread, target, id);

    const mcpMethod = headers["mcp-method"];
    const listener = mcpMethod === "subscriptions/listen" || mcpMethod === "events/stream";
    const opening = !id && (!mcpMethod || mcpMethod === "initialize");
    if (opening && method === "POST" && thread.sessions.size >= MAX_SESSIONS) {
      return response.writeHead(503).end();
    }
    let body: string | NodeHttp.IncomingMessage | undefined;
    if (method === "POST") {
      body = listener || opening ? await readHandshake(request) : request;
    }
    const passive =
      listener &&
      typeof body === "string" &&
      (JSON.parse(body) as { method?: unknown })?.method === mcpMethod;
    const upstream = await send(target, signal, method, forwarded, body);
    const status = upstream.statusCode ?? 502;
    if (status >= 300 && status < 400) {
      upstream.destroy();
      return response.writeHead(502).end();
    }
    for (const key of ["content-type", PROTOCOL, "allow"]) {
      const value = upstream.headers[key];
      if (value !== undefined) response.setHeader(key, value);
    }
    if (id && method === "DELETE" && (status === 404 || (status >= 200 && status < 300))) {
      thread.sessions.delete(id);
      target.bindings.delete(id);
    }
    const serverId = upstream.headers[SESSION];
    if (status === 200 && typeof serverId === "string" && !id && method === "POST") {
      const reply = await readHandshake(upstream);
      signal.throwIfAborted();
      if (thread.sessions.size >= MAX_SESSIONS || typeof body !== "string") {
        return response.writeHead(503).end();
      }
      const stableId = token();
      thread.sessions.set(stableId, handshake(body, reply, upstream.headers));
      target.bindings.set(stableId, Promise.resolve(serverId));
      response.setHeader(SESSION, stableId);
      return response.writeHead(status).end(reply);
    }
    if (serverId && id) response.setHeader(SESSION, id);
    // A tools/call may also stream SSE. Only a passive subscription can be dropped on park.
    if (passive && upstream.headers["content-type"]?.startsWith("text/event-stream")) {
      busy.delete(response);
    }
    response.writeHead(status);
    response.flushHeaders();
    await NodeStreamPromises.pipeline(upstream, response);
  }

  // Backpressure can leave a large tool request unread until registration and restore finish.
  const server = NodeHttp.createServer({ requestTimeout: TOOL_TIMEOUT_MS }, (request, response) => {
    const disconnect = () => response.destroy();
    request.once("error", disconnect);
    response.on("error", disconnect);
    void handle(request, response)
      .catch(() => {
        if (response.destroyed) return;
        if (response.headersSent) response.destroy();
        else response.writeHead(502).end();
      })
      .finally(() => {
        request.off("error", disconnect);
        busy.delete(response);
      });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("MCP relay failed to bind");
  const endpoint = `http://127.0.0.1:${address.port}/mcp`;

  function unregister(threadId: string) {
    const thread = threads.get(threadId);
    if (!thread) return;
    threads.delete(threadId);
    credentials.delete(thread.authorizationHeader);
    detach(thread);
    for (const wake of thread.waiting) wake();
  }

  function canPark() {
    if (busy.size > 0) return false;
    for (const thread of threads.values()) {
      if ([...thread.sessions.values()].includes(null)) return false;
    }
    return true;
  }

  function cancelRestart() {
    if (!reserved) return;
    reserved = false;
    for (const thread of threads.values()) {
      for (const wake of thread.waiting) wake();
    }
  }

  return {
    register({ threadId, endpoint: url, authorizationHeader }: Credential & { threadId: string }) {
      let thread = threads.get(threadId);
      if (reserved) {
        if (
          thread?.target?.endpoint === url &&
          thread.target.authorizationHeader === authorizationHeader
        )
          return { endpoint, authorizationHeader: thread.authorizationHeader };
        throw new Error("Codex restart reserved");
      }
      if (
        !server.listening ||
        typeof threadId !== "string" ||
        !threadId ||
        typeof url !== "string" ||
        typeof authorizationHeader !== "string" ||
        url === endpoint ||
        !localMcpAddress(url) ||
        !/^Bearer [!-~]+$/.test(authorizationHeader)
      ) {
        unregister(threadId);
        throw new Error("Invalid Codex MCP target");
      }
      if (!thread) {
        thread = {
          authorizationHeader: `Bearer ${token()}`,
          target: undefined,
          sessions: new Map(),
          waiting: new Set(),
        };
        credentials.set(thread.authorizationHeader, thread);
        threads.set(threadId, thread);
      }
      if (
        thread.target?.endpoint !== url ||
        thread.target.authorizationHeader !== authorizationHeader
      ) {
        detach(thread);
        thread.target = {
          endpoint: url,
          authorizationHeader,
          lifetime: new AbortController(),
          bindings: new Map(),
        };
        for (const wake of thread.waiting) wake();
      }
      return { endpoint, authorizationHeader: thread.authorizationHeader };
    },
    unregister,
    reserveRestart(): boolean {
      if (!canPark()) return false;
      reserved = true;
      return true;
    },
    cancelRestart,
    async drain(timeoutMs: number): Promise<boolean> {
      reserved = true;
      const timeout = AbortSignal.timeout(timeoutMs);
      while (!canPark()) {
        if (timeout.aborted || !server.listening || !reserved) {
          cancelRestart();
          return false;
        }
        await NodeTimersPromises.setTimeout(20);
      }
      return reserved;
    },
    park(): boolean {
      if (!canPark()) return false;
      for (const thread of threads.values()) detach(thread);
      cancelRestart();
      return true;
    },
    close() {
      server.close();
      server.closeAllConnections();
      for (const id of threads.keys()) unregister(id);
    },
  };
}
