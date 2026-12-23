// @effect-diagnostics nodeBuiltinImport:off globalTimers:off -- The Claude SDK's spawn hook takes a ChildProcess-shaped object.
import * as NodeEvents from "node:events";
import * as NodeNet from "node:net";
import * as NodeStream from "node:stream";
import * as NodeTimersPromises from "node:timers/promises";

import {
  BRIDGE,
  controlFrame,
  type ControlFrame,
  readLines,
  repeatsRequest,
} from "./claudeBridge.ts";
import type { HostConnection } from "./codexHostClient.ts";

// Parking shares the launcher's 5 s shutdown deadline with every other session.
const DETACH_MS = 1_000;
const DETACHED = "t3_detached";

async function within(ms: number, condition: () => boolean) {
  const timeout = AbortSignal.timeout(ms);
  while (!condition()) {
    if (timeout.aborted) return false;
    await NodeTimersPromises.setTimeout(10);
  }
  return true;
}

/**
 * A Claude CLI that lives in a host, in the shape the SDK expects of its child process.
 * "exit" waits until the host is gone, so a replacement can start as soon as it fires.
 */
export class HostedClaude extends NodeEvents.EventEmitter {
  readonly stdout = new NodeStream.PassThrough();
  readonly stdin: NodeStream.Writable;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killed = false;
  /** The request that set this CLI up. A later server repeats it, so its prompt cannot drift. */
  setup: ControlFrame["request"];
  prompts = 0;

  private socket: NodeNet.Socket | undefined;
  private readonly unsent: string[] = [];
  /** Requests one side sent and the other hasn't answered. The next server can't answer them. */
  private readonly open = new Set<string>();
  private exit:
    | { code: number | null; signal: NodeJS.Signals | null; jobsLeft: boolean }
    | undefined;
  private exited = false;
  private released = false;
  private detached = false;
  /** Whether a pause loses nothing if this server reads on afterwards. */
  canPause = false;
  /** Input written since the detach. The saved session doesn't know what Claude would do with it. */
  private readonly held: string[] = [];
  /** Detach requests sent, and markers for their answers that the reader has passed. */
  private readonly detaches = { sent: 0, read: 0 };
  /** Claude is gone, but something it started could not be killed. */
  get leftJobs() {
    return this.exit?.jobsLeft === true;
  }
  private readonly host: Promise<HostConnection>;
  private readonly onStderr: (text: string) => void;

  constructor(
    host: Promise<HostConnection>,
    options: {
      readonly setup?: ControlFrame["request"];
      readonly signal?: AbortSignal;
      readonly onStderr: (text: string) => void;
    },
  ) {
    super();
    this.host = host;
    this.onStderr = options.onStderr;
    this.setup = options.setup;
    options.signal?.addEventListener("abort", () => this.kill(), { once: true });
    this.stdin = new NodeStream.Writable({
      final: (done) => {
        this.send(BRIDGE.end);
        done();
      },
      write: (chunk: Buffer, _encoding, done) => {
        input.write(chunk);
        done();
      },
    });
    const input = new NodeStream.PassThrough();
    readLines(input, (line) => this.sendInput(line));
    host.then(
      (connection) => this.connect(connection),
      (error: unknown) => this.emit("error", error),
    );
  }

  private detaching: Promise<boolean> | undefined;
  /** No longer read, and every earlier message was handled. */
  get paused() {
    return this.detached && !this.detaching;
  }

  private connect(host: HostConnection) {
    this.canPause = host.keepsRequests;
    const socket = NodeNet.createConnection(host.socketPath);
    socket.on("error", () => socket.destroy());
    readLines(socket, (frame) => this.receive(frame[0], frame.slice(1)));
    const ended = new Promise<void>((resolve) =>
      socket.once("close", () => {
        // Once parked, an ended stream would settle a turn that is still running.
        if (!this.released) this.stdout.end();
        resolve();
      }),
    );
    // The exit code comes on this socket, and the session is free once the host has closed the other.
    void Promise.all([ended, host.closed]).then(() => this.finish());
    this.socket = socket;
    for (const frame of [BRIDGE.attach, ...this.unsent.splice(0)]) socket.write(frame + "\n");
  }

  private finish() {
    if (this.exited) return;
    this.exited = true;
    this.exitCode = this.exit ? this.exit.code : this.released ? 0 : 1;
    this.signalCode = this.exit?.signal ?? null;
    this.stdout.end();
    setImmediate(() => this.emit("exit", this.exitCode, this.signalCode));
  }

  private send(tag: string, text = "") {
    if (this.released) return;
    if (this.socket) this.socket.write(tag + text + "\n");
    else this.unsent.push(tag + text);
  }

  private sendInput(line: string) {
    if (this.detached) return void this.held.push(line);
    const frame = controlFrame(line);
    if (frame?.type === "control_response") this.open.delete(frame.response?.request_id ?? "");
    else if (frame?.type === "control_request") {
      // Claude may never answer this one, and nothing depends on its answer.
      if (frame.request?.subtype !== "background_tasks") this.open.add(frame.request_id ?? "");
      if (frame.request?.subtype === "initialize") {
        if (this.setup) {
          const request = { ...this.setup, hooks: frame.request.hooks };
          return this.send(BRIDGE.line, JSON.stringify({ ...frame, request }));
        }
        this.setup = frame.request;
      }
    } else if ((JSON.parse(line) as { readonly type?: unknown }).type === "user") this.prompts++;
    this.send(BRIDGE.line, line);
  }

  private receive(tag: string | undefined, text: string) {
    if (tag === BRIDGE.line) {
      const frame = controlFrame(text);
      if (frame?.type === "control_response") this.open.delete(frame.response?.request_id ?? "");
      else if (frame?.type === "control_cancel_request") this.open.delete(frame.request_id ?? "");
      else if (frame?.type === "control_request" && !repeatsRequest(frame))
        this.open.add(frame.request_id ?? "");
      this.stdout.write(text + "\n");
    } else if (tag === BRIDGE.stderr) this.onStderr(JSON.parse(text) as string);
    else if (tag === BRIDGE.exit) this.exit = JSON.parse(text) as NonNullable<typeof this.exit>;
    else if (tag === BRIDGE.detach) {
      // Travels through the SDK behind every line already received.
      const marker = { type: "system", subtype: DETACHED, session_id: "", uuid: DETACHED };
      this.stdout.write(JSON.stringify(marker) + "\n");
    }
  }

  /** True for the marker that follows the last message this server receives. */
  readsDetachMarker(message: { readonly type: string; readonly subtype?: unknown }) {
    if (message.type !== "system" || message.subtype !== DETACHED) return false;
    this.detaches.read++;
    return true;
  }

  /** False while the next server would miss an answer or a prompt. */
  settled(offeredPrompts: number) {
    return (
      !!this.socket &&
      !this.exit &&
      this.open.size === 0 &&
      this.prompts === offeredPrompts &&
      !this.holdsRequest()
    );
  }

  /** Claude asks for a held answer again, but the next server would never know of the rest. */
  private holdsRequest() {
    return this.held.some((line) => controlFrame(line)?.type !== "control_response");
  }

  /**
   * Stops reading at a line boundary and waits until every earlier message was handled. The host
   * keeps later output. False leaves this server reading.
   */
  detach(offeredPrompts: number): Promise<boolean> {
    // A shutdown can find a reservation still at it.
    this.detaching ??= this.stopReading(offeredPrompts).finally(() => {
      this.detaching = undefined;
    });
    return this.detaching;
  }

  private async stopReading(offeredPrompts: number): Promise<boolean> {
    if (!this.socket || this.exited || this.detached) return false;
    if (!(await within(DETACH_MS, () => this.settled(offeredPrompts)))) return false;
    this.detached = true;
    this.detaches.sent++;
    this.send(BRIDGE.detach);
    // An abandoned attempt can still be answered late, so count instead of taking any marker.
    if (
      await within(
        DETACH_MS,
        () => this.detaches.read === this.detaches.sent || this.exit !== undefined,
      )
    )
      if (this.settled(offeredPrompts)) return true;
    this.reattach();
    return false;
  }

  reattach() {
    this.detached = false;
    this.send(BRIDGE.attach);
    for (const line of this.held.splice(0)) this.sendInput(line);
  }

  /**
   * Hands Claude to the next server. Nothing this server does afterwards reaches it. False if a
   * message or request is held, which would be lost, or if this server reads Claude again.
   */
  async park(metadata: unknown): Promise<boolean> {
    if (!this.paused || this.holdsRequest()) return false;
    if (!(await (await this.host).park(metadata))) return false;
    this.released = true;
    this.socket?.end();
    return true;
  }

  kill(_signal?: NodeJS.Signals): boolean {
    if (this.exited) return false;
    this.killed = true;
    // Already parked, this only gives up the control connection.
    void this.host.then((host) => host.close()).catch(() => this.finish());
    return true;
  }
}
