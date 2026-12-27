import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import { shouldRetryThreadOutboxDelivery } from "@t3tools/client-runtime/errors";
import {
  CommandId,
  EnvironmentId,
  IsoDateTime,
  MessageId,
  ModelSelection,
  ProviderInteractionMode,
  RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import type { ComposerSendSnapshot } from "./components/ChatView.logic";

/** A message written while its environment was unreachable, sent once it connects. */
const TextMessage = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  messageId: MessageId,
  // Reused on every attempt, so a retry after an unanswered send cannot add a second turn.
  commandId: CommandId,
  /** What the provider receives. */
  text: Schema.String,
  /** What the user wrote, shown in the thread and restored to the composer for editing. */
  draftText: Schema.String,
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  createdAt: IsoDateTime,
  /** Why the server refused it; a refused message waits for the user. */
  failure: Schema.NullOr(Schema.String),
});
export type OutboxMessage = typeof TextMessage.Type & {
  /** Old text-only entries have no composer snapshot. */
  readonly snapshot?: ComposerSendSnapshot;
  readonly freshContext?: boolean;
  /** A dispatch may already have reached the server. Only its original command can be retried. */
  readonly awaitingReceipt?: boolean;
};

const isTextMessage = Schema.is(TextMessage);

function isOutboxMessage(value: unknown): value is OutboxMessage {
  if (!isTextMessage(value)) return false;
  const { snapshot } = value as OutboxMessage;
  return (
    snapshot === undefined ||
    (Array.isArray(snapshot?.images) &&
      snapshot.images.every((image) => image?.file instanceof Blob) &&
      Array.isArray(snapshot.files) &&
      Array.isArray(snapshot.attachments) &&
      Array.isArray(snapshot.threadContexts))
  );
}

export function decodeOutboxMessages(value: unknown): OutboxMessage[] {
  return Array.isArray(value) ? value.filter(isOutboxMessage) : [];
}

export function threadOutboxMessages(
  messages: ReadonlyArray<OutboxMessage>,
  environmentId: EnvironmentId,
  threadId: ThreadId,
): OutboxMessage[] {
  return messages
    .filter((message) => message.environmentId === environmentId && message.threadId === threadId)
    .toSorted((left, right) => left.createdAt.localeCompare(right.createdAt));
}

/**
 * The messages to send now: each thread's oldest, so a thread's messages arrive in order. A
 * thread waits while its oldest is sending, was refused, or its environment is not connected.
 */
export function outboxMessagesToSend(
  messages: ReadonlyArray<OutboxMessage>,
  isConnected: (environmentId: EnvironmentId) => boolean,
  sending: ReadonlySet<MessageId>,
): OutboxMessage[] {
  const oldestByThread = new Map<string, OutboxMessage>();
  for (const message of messages) {
    const key = `${message.environmentId}\n${message.threadId}`;
    const oldest = oldestByThread.get(key);
    if (oldest === undefined || message.createdAt.localeCompare(oldest.createdAt) < 0) {
      oldestByThread.set(key, message);
    }
  }
  return [...oldestByThread.values()].filter(
    (message) =>
      message.failure === null &&
      !sending.has(message.messageId) &&
      isConnected(message.environmentId),
  );
}

/** A dropped connection or interrupted send is retried with the same command id; a refusal is not. */
export function outboxFailureAction(input: {
  readonly error: unknown;
  readonly interrupted: boolean;
}): "retry" | "refused" {
  return input.interrupted || shouldRetryThreadOutboxDelivery(input.error) ? "retry" : "refused";
}

/**
 * Whether an environment that is not connected will be again without the user
 * turning it back on: one starting up, reconnecting, offline, or waiting for a
 * fix such as signing in. A switched-off or unsupported one will not.
 */
export function environmentWillConnect(environment: {
  readonly phase: EnvironmentConnectionPhase;
  readonly enabled: boolean;
}): boolean {
  return environment.enabled && environment.phase !== "unsupported";
}

/** A turn must not overtake an earlier message, even after the connection is back. */
export function outboxSendDecision(input: {
  readonly environmentUnavailable: boolean;
  readonly environmentWillConnect: boolean;
  readonly threadHasOutboxMessages: boolean;
  /** A message to an existing conversation, as opposed to an action on a live request. */
  readonly isTurn: boolean;
}): "queue" | "reject" | "send" {
  if (!input.environmentUnavailable) {
    return input.threadHasOutboxMessages && input.isTurn ? "queue" : "send";
  }
  return input.environmentWillConnect && input.isTurn ? "queue" : "reject";
}
