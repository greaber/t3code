import { CommandId, EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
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
  const active = new Set<string>();
  const lock = yield* Semaphore.make(1);

  const deliver = Effect.fn("PeerReconnect.deliver")(function* (wait: Wait) {
    const threadId = ThreadId.make(wait.thread_id);
    const shell = yield* threads.getThreadShell(threadId);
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
              ? `T3 Link node ${wait.target} is online for t3_node_exec. Your command was never sent. Check whether the work is still needed before continuing.`
              : `${wait.detail} (environmentId ${wait.target}) answers again. Carry on with what you were doing there; retry a call that failed with the same clientRequestId.`,
          notification: {
            source: { kind: "background_task" },
            outcome: ready ? "completed" : "failed",
            summary: ready ? `${wait.detail} is back` : `Stopped waiting for a linked ${wait.kind}`,
          },
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        })
        .pipe(
          // A persisted rejection is final for this command ID. Transport and restart errors can retry.
          Effect.catchTags({
            OrchestratorCommandPreviouslyRejectedError: () =>
              Effect.logWarning("Reconnect notification was rejected", { id: wait.id }),
          }),
        );
    }
    // A restart after dispatch reuses the same command receipt.
    yield* sql`DELETE FROM peer_reconnect_waits WHERE id = ${wait.id}`;
  });

  const send = (wait: Wait) =>
    deliver(wait).pipe(
      Effect.tapError(() => Effect.logWarning("Retrying reconnect notification", { id: wait.id })),
      Effect.retry(retry),
      Effect.forkIn(scope),
      Effect.asVoid,
    );

  const follow = Effect.fn("PeerReconnect.follow")(function* (kind: Kind, target: string) {
    const key = `${kind}:${target}`;
    if (active.has(key)) return;
    active.add(key);
    const check =
      kind === "node"
        ? links.whenNodeOnline(target)
        : links.whenReachable(EnvironmentId.make(target));
    yield* Effect.gen(function* () {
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

  return Effect.fn("PeerReconnect.watch")(
    function* (kind: Kind, target: string, threadId: ThreadId) {
      const id = yield* random.uuidV4();
      yield* sql`
        INSERT INTO peer_reconnect_waits (id, kind, target, thread_id)
        VALUES (${id}, ${kind}, ${target}, ${threadId}) ON CONFLICT DO NOTHING
      `;
      yield* follow(kind, target);
    },
    Effect.uninterruptible,
    lock.withPermits(1),
  );
});
