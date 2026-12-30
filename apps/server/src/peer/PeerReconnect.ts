import { CommandId, EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { forkParked, withoutParentSpan } from "../serverActivation.ts";
import * as PeerLinks from "./PeerLinks.ts";

type Kind = "node" | "environment";
interface Wait {
  readonly id: string;
  readonly kind: Kind;
  readonly target: string;
  readonly thread_id: string;
  readonly outcome: "ready" | "failed" | null;
  readonly detail: string | null;
}

export const make = Effect.gen(function* () {
  const links = yield* PeerLinks.PeerLinks;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const random = yield* SecureRandom.SecureRandom;
  const sql = yield* SqlClient.SqlClient;
  const scope = yield* Scope.Scope;
  const retry = yield* PeerLinks.ReconnectSchedule;
  const active = new Map<string, Fiber.Fiber<void, unknown>>();
  const lock = yield* Semaphore.make(1);

  const deliver = Effect.fn("PeerReconnect.deliver")(function* (wait: Wait) {
    const threadId = ThreadId.make(wait.thread_id);
    const shell = yield* threads.getThreadShell(threadId);
    if (shell?.handoff?.state === "departing")
      return yield* Effect.fail({ _tag: "ThreadDeparting" } as const);
    if (
      shell &&
      shell.archivedAt === null &&
      shell.deletedAt === null &&
      shell.handoff?.state !== "departed"
    ) {
      const ready = wait.outcome === "ready";
      const node = wait.kind === "node";
      yield* threads
        .dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`command:peer-reconnect:${wait.id}`),
          threadId,
          messageId: MessageId.make(`message:peer-reconnect:${wait.id}`),
          text: !ready
            ? `Stopped waiting for ${wait.kind} ${wait.target}. ${wait.detail}`
            : node
              ? `T3 Link observed command access on ${wait.target}. Check current availability with a read-only t3_node_exec and verify what already ran before continuing. This notice did not replay any command.`
              : `${wait.detail} (environmentId ${wait.target}) answered again. Check whether the work is still needed. If retrying a failed call, reuse its clientRequestId.`,
          notification: {
            source: { kind: "background_task" },
            outcome: ready ? "completed" : "failed",
            summary: !ready
              ? `Stopped waiting for a linked ${wait.kind}`
              : node
                ? `${wait.detail} reconnected`
                : `${wait.detail} is back`,
          },
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        })
        .pipe(
          Effect.catchIf(
            (error) =>
              error._tag === "OrchestratorCommandPreviouslyRejectedError" ||
              error._tag === "ThreadManagementProviderInstanceDisabledError" ||
              error._tag === "OrchestratorRuntimeModeAboveCeilingError" ||
              error._tag === "OrchestratorThreadAboveModeLimitError",
            (error) =>
              Effect.logWarning("Reconnect notification was rejected", {
                id: wait.id,
                reason: error._tag,
              }),
          ),
        );
    }
    // A restart after dispatch reuses the same command receipt.
    yield* sql`DELETE FROM peer_reconnect_waits WHERE id = ${wait.id}`;
  });

  const send = (wait: Wait) =>
    deliver(wait).pipe(
      Effect.tapError((error) =>
        Effect.logWarning("Retrying reconnect notification", { id: wait.id, reason: error._tag }),
      ),
      Effect.retry(retry),
      Effect.forkIn(scope),
      Effect.asVoid,
    );

  const follow = Effect.fn("PeerReconnect.follow")(function* (kind: Kind, target: string) {
    const key = `${kind}:${target}`;
    if (active.has(key)) return;
    const check =
      kind === "node"
        ? links.whenNodeOnline(target)
        : links.whenReachable(EnvironmentId.make(target));
    const worker = yield* Effect.gen(function* () {
      const result = yield* Effect.result(check);
      const outcome = Result.isSuccess(result) ? "ready" : "failed";
      const detail = Result.isSuccess(result) ? result.success.label : result.failure.message;
      // Registering a new wait must see either the old probe or a new one, never a finished probe.
      const finished = yield* sql<Wait>`
        UPDATE peer_reconnect_waits SET outcome = ${outcome}, detail = ${detail}
        WHERE kind = ${kind} AND target = ${target} AND outcome IS NULL
        RETURNING *
      `.pipe(
        Effect.tap(() => Effect.sync(() => active.delete(key))),
        lock.withPermits(1),
        Effect.retry(retry),
      );
      yield* Effect.forEach(finished, send, { discard: true });
    }).pipe(withoutParentSpan, Effect.interruptible, Effect.forkIn(scope));
    active.set(key, worker);
    worker.addObserver(() => {
      if (active.get(key) === worker) active.delete(key);
    });
  });

  yield* forkParked(
    Effect.gen(function* () {
      const waits = yield* sql<Wait>`SELECT * FROM peer_reconnect_waits`;
      for (const wait of waits) {
        if (wait.outcome === null) yield* follow(wait.kind, wait.target);
        else yield* send(wait);
      }
    }).pipe(lock.withPermits(1), Effect.retry(retry)),
  );

  const watch = Effect.fn("PeerReconnect.watch")(
    function* (kind: Kind, target: string, threadId: ThreadId) {
      const id = yield* random.uuidV4();
      yield* sql`
        INSERT INTO peer_reconnect_waits (id, kind, target, thread_id)
        VALUES (${id}, ${kind}, ${target}, ${threadId})
        ON CONFLICT(kind, target, thread_id) WHERE outcome IS NULL DO UPDATE SET id = excluded.id
      `;
      yield* follow(kind, target);
    },
    Effect.uninterruptible,
    lock.withPermits(1),
  );
  // Only a wait predating this command can be satisfied by its reply.
  const pendingCommands = (threadId: ThreadId) =>
    active.size === 0
      ? Effect.succeed([])
      : sql<Pick<Wait, "id" | "target">>`SELECT id, target FROM peer_reconnect_waits
      WHERE thread_id = ${threadId} AND kind = 'node' AND outcome IS NULL`.pipe(
          Effect.orElseSucceed(() => []),
        );
  const commandAnswered = Effect.fn("PeerReconnect.commandAnswered")(
    function* (nodeId: string, pending: ReadonlyArray<Pick<Wait, "id" | "target">>) {
      const wait = pending.find((row) => row.target === nodeId);
      if (!wait) return;
      yield* sql`DELETE FROM peer_reconnect_waits WHERE id = ${wait.id} AND outcome IS NULL`;
      const other =
        yield* sql`SELECT 1 FROM peer_reconnect_waits WHERE kind = 'node' AND target = ${nodeId} AND outcome IS NULL LIMIT 1`;
      const worker = active.get(`node:${nodeId}`);
      if (!other.length && worker) yield* Fiber.interrupt(worker);
    },
    lock.withPermits(1),
    Effect.ignore({ log: true }),
  );
  return { watch, pendingCommands, commandAnswered };
});
