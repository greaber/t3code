// @effect-diagnostics nodeBuiltinImport:off -- ws needs a Node socket factory for literal Unix paths.
import * as NodeNet from "node:net";

import * as NodeStream from "@effect/platform-node/NodeStream";
import * as NodeWS from "@effect/platform-node/NodeWS";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import * as CodexClient from "effect-codex-app-server/client";

// Match the JSONL limit in effect-codex-app-server before ws assembles a whole message.
const MAX_MESSAGE_BYTES = 128 * 1024 * 1024;

class CodexSocketConnectError extends Schema.TaggedError<
  CodexSocketConnectError,
  { readonly brand: unique symbol }
>()("CodexSocketConnectError", { cause: Schema.Defect() }) {
  override get message() {
    return "Failed to connect to the Codex App Server Unix socket.";
  }
}

const ioError = (method: "read" | "write", cause: unknown) =>
  PlatformError.systemError({ _tag: "Unknown", module: "CodexSocket", method, cause });

export const connectCodexSocket = Effect.fn("CodexSocket.connect")(function* (
  socketPath: string,
  options: CodexClient.CodexAppServerClientOptions,
  awaitAdmission: Effect.Effect<void> = Effect.void,
) {
  const opened = yield* Deferred.make<void, CodexSocketConnectError>();
  const { socket, messages } = yield* Effect.acquireRelease(
    Effect.try({
      try: () => {
        // ws splits ws+unix paths on ':' and leaves URL escapes encoded.
        const socket = new NodeWS.WebSocket("ws+unix://localhost/:/", {
          createConnection: () => NodeNet.createConnection({ path: socketPath }),
          handshakeTimeout: 5_000,
          maxPayload: MAX_MESSAGE_BYTES,
          perMessageDeflate: false,
        });
        const messages = NodeWS.createWebSocketStream(socket, {
          readableObjectMode: true,
          readableHighWaterMark: 1,
        });
        socket.once("open", () => Deferred.doneUnsafe(opened, Effect.void));
        messages.on("error", (cause) =>
          Deferred.doneUnsafe(opened, Effect.fail(new CodexSocketConnectError({ cause }))),
        );
        return { socket, messages };
      },
      catch: (cause) => new CodexSocketConnectError({ cause }),
    }).pipe(
      Effect.tap(({ socket }) =>
        Deferred.await(opened).pipe(
          Effect.onInterrupt(() => Effect.sync(() => socket.terminate())),
        ),
      ),
    ),
    ({ socket }) => Effect.sync(() => socket.terminate()),
    { interruptible: true },
  );

  const stdin = NodeStream.fromReadable<string | Buffer, PlatformError.PlatformError>({
    evaluate: () => messages,
    chunkSize: 1,
    onError: (cause) => ioError("read", cause),
  }).pipe(
    Stream.tap(() => awaitAdmission),
    Stream.mapEffect((message) => {
      const record = typeof message === "string" ? message.trimEnd() : "";
      if (!record || record.includes("\n")) {
        return Effect.fail(ioError("read", new Error("Expected one Codex text record.")));
      }
      return Effect.succeed(Buffer.from(`${record}\n`));
    }),
  );

  // The protocol enqueues one complete, LF-terminated JSON string per sink element.
  const stdout = Sink.forEach((chunk: string | Uint8Array) => {
    const line = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString();
    const message = line.slice(0, -1);
    if (
      !line.endsWith("\n") ||
      message.includes("\n") ||
      Buffer.byteLength(message) > MAX_MESSAGE_BYTES
    ) {
      return Effect.fail(ioError("write", new Error("Invalid or oversized Codex record.")));
    }
    return Effect.callback<void, PlatformError.PlatformError>((resume) => {
      socket.send(message, (error) =>
        resume(error ? Effect.fail(ioError("write", error)) : Effect.void),
      );
    });
  });
  return yield* CodexClient.make(
    Stdio.make({
      args: Effect.succeed([]),
      stdin,
      stdout: () => stdout,
      stderr: () => Sink.drain,
    }),
    options,
  );
});
