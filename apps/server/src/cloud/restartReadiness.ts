// @effect-diagnostics nodeBuiltinImport:off globalTimers:off -- Private Linux socket with a bounded lifetime independent of its client.
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as NodeTimers from "node:timers";
import * as NodeUtil from "node:util";
import { DESKTOP_UPDATE_RESTART_MARKER_FILE } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type { RestartHold } from "../orchestration-v2/RestartAdmission.ts";
import { answerRestart, type RestartAnswer } from "../orchestration-v2/RestartAnswer.ts";
import type { RestartReservation } from "../orchestration-v2/ProviderRuntimeRecoveryService.ts";
import {
  SERVICE_ENV_FILE,
  SERVICE_RESTART_PENDING_FILE,
  SERVICE_STATE_FILE,
  compareExactServiceVersions,
  isExactServiceVersion,
  parseServiceState,
} from "./serviceProtocol.ts";
import { acquireServiceSelectionLock } from "./serviceSelectionLock.ts";
import { isFreshRestartMarker } from "./updateHandoff.ts";

interface Options {
  readonly baseDir: string;
  readonly stateDir: string;
  readonly version: string;
  readonly restart: (targetVersion: string, expiresAtMs: number) => void;
  readonly reserve: (runIds: readonly string[]) => Effect.Effect<RestartHold | undefined>;
  /** What a restart into this version would move, wait for and cut. Pauses nothing. */
  readonly answer?: (update: RestartTarget) => Effect.Effect<RestartAnswer>;
  /** Reserves what the server itself finds, instead of the runs a watcher names. */
  readonly reserveUpdate?: (update: RestartTarget) => Effect.Effect<RestartReservation>;
}

export interface RestartTarget {
  readonly version: string;
  /** service.env changed since this server started, so no running agent can be taken over. */
  readonly environmentChanged: boolean;
}

function decode(line: string, version: string) {
  const request = JSON.parse(line) as {
    pid?: unknown;
    targetVersion?: unknown;
    runIds?: unknown;
    idle?: unknown;
    ask?: unknown;
  };
  const { targetVersion, runIds, idle, ask } = request;
  if (
    request.pid !== process.pid ||
    typeof targetVersion !== "string" ||
    !isExactServiceVersion(targetVersion) ||
    !isExactServiceVersion(version) ||
    compareExactServiceVersions(targetVersion, version) <= 0
  )
    return;
  if (ask === "answer" || ask === "reserve") return { targetVersion, ask, runIds: [] };
  if (
    ask !== undefined ||
    !Array.isArray(runIds) ||
    (runIds.length === 0 ? idle !== true : idle !== undefined) ||
    !runIds.every((id: unknown) => typeof id === "string" && id.length > 0) ||
    new Set(runIds).size !== runIds.length
  )
    return;
  return { targetVersion, ask: undefined, runIds: runIds as string[] };
}

export async function listenForRestart(
  options: Options,
  run: <A>(task: Effect.Effect<A>, options?: Effect.RunOptions) => Promise<A>,
  leaseMs = 30_000,
) {
  const dir = await NodeFSP.lstat(options.stateDir);
  const path = NodePath.join(options.stateDir, `restart-${process.pid}.sock`);
  if (
    !dir.isDirectory() ||
    dir.uid !== process.geteuid?.() ||
    dir.mode & 0o077 ||
    Buffer.byteLength(path) >= 108
  )
    throw new Error(
      "Restart readiness requires a private state directory and a short socket path.",
    );
  // Replacing service.env can opt out of durable mode or change the launch identity.
  const environment = NodePath.join(options.baseDir, SERVICE_ENV_FILE);
  const stamp = async () => {
    const file = await NodeFSP.lstat(environment, { bigint: true });
    if (!file.isFile() || file.uid !== BigInt(dir.uid) || file.mode & 0o022n)
      throw new Error(
        "service.env must be an owned regular file without group or public write access. Use chmod 600.",
      );
    return [file.dev, file.ino, file.ctimeNs].join(":");
  };
  const readEnvironment = async () => {
    // Two edits can share a filesystem timestamp, including a flag changing from 1 to 0.
    const identity = await stamp();
    const contents = await NodeFSP.readFile(environment, "utf8");
    if ((await stamp()) !== identity) throw new Error("service.env changed while reading");
    return { identity, contents };
  };
  const initial = await readEnvironment();
  const flags = NodeUtil.parseEnv(initial.contents);
  if (flags.T3CODE_DURABLE_CODEX !== "1" || flags.T3CODE_RESTART_READINESS !== "1")
    throw new Error("Service restart reservations are disabled");
  const runtime = NodePath.join(options.baseDir, "runtime");
  const statePath = NodePath.join(runtime, SERVICE_STATE_FILE);
  const restartMarker = NodePath.join(runtime, DESKTOP_UPDATE_RESTART_MARKER_FILE);
  const server = NodeNet.createServer();
  const inspect = async (version: string, now: number) => {
    const state = parseServiceState(await NodeFSP.readFile(statePath, "utf8"));
    if (state?.activeVersion !== version || state.update) return "refused";
    const pending = await NodeFSP.readFile(
      NodePath.join(runtime, SERVICE_RESTART_PENDING_FILE),
      "utf8",
    );
    if (pending.trim() !== version) return "refused";

    const config = await readEnvironment();
    const changed = config.identity !== initial.identity || config.contents !== initial.contents;
    let off = false;
    if (changed) {
      const { T3CODE_RESTART_READINESS: readiness, T3CODE_DURABLE_CODEX: durable } =
        NodeUtil.parseEnv(config.contents);
      off = readiness === "0" || durable === "0";
      const valid = [readiness, durable].every((flag) => flag === undefined || flag === "1");
      if (!off && !valid) return "refused";
      // A request that names its turns is refused then, and keeps the socket.
      if (!off && durable === undefined) return "unset";
      off ||= readiness === undefined;
    }
    // The launcher needs exclusive creation. Never overwrite another restart's intent.
    const marker = await NodeFSP.lstat(restartMarker).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    if (
      marker &&
      (!marker.isFile() ||
        marker.uid !== dir.uid ||
        marker.size !== 0 ||
        marker.mode & 0o022 ||
        isFreshRestartMarker(marker.mtimeMs, now))
    )
      return "refused";
    return marker ? "stale marker" : off ? "switched off" : changed ? "changed" : "selected";
  };
  const selected = async (version: string, idle: boolean, now: number) => {
    const state = await inspect(version, now);
    if (state === "selected" || state === "refused" || state === "unset")
      return state === "selected";
    // Only an idle probe can retire an obsolete guard. Never turn a live
    // handoff, an in-progress reservation or a work refusal into a fallback.
    if (idle) server.close();
    return false;
  };

  let current: NodeNet.Socket | undefined;
  let closing = false;
  let committed: { timer: NodeJS.Timeout; release: () => void } | undefined;
  async function handle(socket: NodeNet.Socket, signal: AbortSignal) {
    const checkSelection = (version: string, idle = false) =>
      run(
        Effect.flatMap(Clock.currentTimeMillis, (now) =>
          Effect.promise(() => selected(version, idle, now)),
        ),
        { signal },
      );
    const readTarget = async (version: string): Promise<RestartTarget | undefined> => {
      const state = await run(
        Effect.flatMap(Clock.currentTimeMillis, (now) =>
          Effect.promise(() => inspect(version, now)),
        ),
        { signal },
      );
      // The watcher then waits until everything is idle, as it does without this socket.
      if (state === "switched off" || state === "unset") server.close();
      return state === "selected" || state === "changed"
        ? { version, environmentChanged: state === "changed" }
        : undefined;
    };
    let release: (() => void) | undefined;
    let hold: RestartHold | undefined;
    let stillSelected = (version: string) => checkSelection(version);
    try {
      socket.setEncoding("utf8");
      let text = "";
      let target: string | undefined;
      for await (const chunk of socket) {
        text += String(chunk);
        if (text.length > 65536) return;
        if (!text.includes("\n")) continue;
        if (text.indexOf("\n") !== text.length - 1) return;
        if (!hold) {
          const request = decode(text, options.version);
          if (!request) return;
          target = request.targetVersion;
          if (request.ask === "answer") {
            const update = options.answer && (await readTarget(target));
            const answer = update
              ? await run(options.answer(update), { signal })
              : answerRestart([], ["the staged update is not ready"]);
            socket.end(JSON.stringify(answer) + "\n");
            return;
          }
          release = await acquireServiceSelectionLock(statePath, {
            waitForRetry: async () => {
              throw new Error("Installation in progress");
            },
          });
          if (request.ask === "reserve") {
            const update = options.reserveUpdate && (await readTarget(target));
            if (!update || closing || socket.destroyed || signal.aborted) return;
            const found = await run(options.reserveUpdate(update), {
              signal,
              uninterruptible: true,
            });
            hold = found.hold;
            if (closing || socket.destroyed || signal.aborted) return;
            text = "";
            if (!found.hold) {
              socket.end(JSON.stringify(found.answer) + "\n");
              return;
            }
            stillSelected = async () =>
              (await readTarget(update.version))?.environmentChanged === update.environmentChanged;
            socket.write(JSON.stringify({ ...found.answer, ready: found.hold.runIds }) + "\n");
            continue;
          }
          if (
            closing ||
            socket.destroyed ||
            !(await checkSelection(target, request.runIds.length === 0)) ||
            signal.aborted
          )
            return;
          // Interrupt the probes inside reserveAll, never the transfer of a successful
          // reservation to this handler. Its finally block owns cancellation from then on.
          hold = await run(options.reserve(request.runIds), { signal, uninterruptible: true });
          if (!hold || closing || socket.destroyed || signal.aborted) return;
          text = "";
          socket.write("ready\n");
          continue;
        }
        if (text !== "commit\n" || !target || !release || closing || socket.destroyed) return;
        // An explicit refusal lets the watcher retry. Once launcher dispatch is
        // attempted its outcome may be unknown, so keep it outside this catch.
        let confirmed = false;
        try {
          confirmed = (await run(hold.confirm, { signal })) && (await stillSelected(target));
        } catch {
          confirmed = false;
        }
        if (!confirmed) {
          socket.end("declined\n");
          return;
        }
        if (closing || socket.destroyed || signal.aborted) return;
        const reservation = hold;
        const unlock = release;
        // Only this server's supervising launcher can stop it. Give the launcher
        // a shorter deadline on the same monotonic clock than the admission hold.
        const expiresAtMs = Number(process.hrtime.bigint() / 1_000_000n) + Math.floor(leaseMs / 2);
        options.restart(target, expiresAtMs);
        const timer = NodeTimers.setTimeout(() => {
          committed = undefined;
          try {
            unlock();
          } catch {
            void run(Effect.logWarning("Could not release the update selection lock."));
          } finally {
            void run(reservation.cancel);
          }
        }, leaseMs);
        committed = { timer, release: unlock };
        socket.end("requested\n");
        return;
      }
    } finally {
      if (!committed) {
        try {
          if (hold) await run(hold.cancel);
        } finally {
          release?.();
        }
      }
    }
  }
  server.on("connection", (socket) => {
    socket.on("error", () => socket.destroy());
    if (closing || committed || current) return socket.destroy();
    current = socket;
    const controller = new AbortController();
    const abort = () => controller.abort();
    socket.once("end", abort);
    socket.once("close", abort);
    const timeout = NodeTimers.setTimeout(() => {
      abort();
      socket.destroy();
    }, 10_000);
    void handle(socket, controller.signal)
      .catch(() => socket.destroy())
      .finally(() => {
        NodeTimers.clearTimeout(timeout);
        socket.destroy();
        current = undefined;
      });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => {
      server.off("error", reject);
      server.on("error", () => current?.destroy());
      resolve();
    });
  });
  return () => {
    closing = true;
    if (server.listening) server.close();
    current?.destroy();
    if (committed) {
      // Shutdown consumes the reservation. The provider finalizer parks the hosts.
      NodeTimers.clearTimeout(committed.timer);
      committed.release();
    }
  };
}
