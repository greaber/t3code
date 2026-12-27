import type { EnvironmentId, MessageId } from "@t3tools/contracts";
import { createStore, type StoreApi } from "zustand";

import {
  outboxFailureAction,
  outboxMessagesToSend,
  type OutboxMessage,
} from "./threadOutbox.logic";

export interface ThreadOutboxStorage {
  readonly load: () => Promise<OutboxMessage[]>;
  readonly save: (message: OutboxMessage) => Promise<void>;
  readonly remove: (id: MessageId) => Promise<OutboxMessage | undefined>;
  readonly updateFailure: (id: MessageId, failure: string | null) => Promise<void>;
}

export interface ThreadOutboxState {
  readonly initialized: boolean;
  readonly messages: ReadonlyArray<OutboxMessage>;
  /** In-flight deliveries and storage changes cannot be edited. */
  readonly busy: ReadonlyArray<MessageId>;
  readonly enqueue: (message: OutboxMessage) => Promise<void>;
  readonly remove: (messageId: MessageId) => Promise<OutboxMessage | undefined>;
  readonly acknowledge: (messageId: MessageId) => Promise<void>;
  readonly setFailure: (messageId: MessageId, reason: string | null) => Promise<void>;
  readonly setBusy: (messageId: MessageId, busy: boolean) => void;
}

export function createThreadOutboxStore(storage: ThreadOutboxStorage, storageError: () => string) {
  function markFailure(message: OutboxMessage, failure: string | null) {
    store.setState(({ messages }) => ({
      messages: messages.map((item) => (item === message ? { ...message, failure } : item)),
    }));
  }
  const store = createStore<ThreadOutboxState>((set, get) => ({
    initialized: false,
    messages: [],
    busy: [],
    enqueue: async (message) => {
      await load();
      await storage.save(message);
      set(({ messages }) => ({
        messages: [...messages.filter((item) => item.messageId !== message.messageId), message],
      }));
    },
    acknowledge: async (id) => {
      // Only local deletion can be retried after a receipt. Never offer to edit or send it again.
      set(({ messages, busy }) => ({
        messages: messages.filter((item) => item.messageId !== id),
        busy: busy.filter((entry) => entry !== id),
      }));
      await storage.remove(id);
    },
    remove: async (id) => {
      const message = get().messages.find((item) => item.messageId === id);
      if (!message) return undefined;
      get().setBusy(id, true);
      try {
        const removed = await storage.remove(id);
        set(({ messages }) => ({ messages: messages.filter((item) => item.messageId !== id) }));
        return removed;
      } catch {
        markFailure(message, storageError());
        return undefined;
      } finally {
        get().setBusy(id, false);
      }
    },
    setFailure: async (id, failure) => {
      const message = get().messages.find((item) => item.messageId === id);
      if (!message) return;
      get().setBusy(id, true);
      try {
        await storage.updateFailure(id, failure);
        markFailure(message, failure);
      } catch {
        markFailure(message, failure ?? storageError());
      } finally {
        get().setBusy(id, false);
      }
    },
    setBusy: (id, busy) =>
      set((state) => ({
        busy: busy
          ? [...state.busy.filter((entry) => entry !== id), id]
          : state.busy.filter((entry) => entry !== id),
      })),
  }));
  let loading: Promise<void> | undefined;
  const load = (): Promise<void> =>
    (loading ??= storage.load().then(
      (messages) => store.setState({ messages, initialized: true }),
      (error: unknown) => {
        loading = undefined;
        throw error;
      },
    ));
  return Object.assign(store, { load });
}

export type OutboxSendResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly error: unknown; readonly interrupted: boolean };

const RETRY_BASE_DELAY_MS = 1_000;
const RETRY_MAX_DELAY_MS = 30_000;

/**
 * Sends each thread's queued messages in order once its environment connects. A send that
 * fails without an answer retries with the same command id, which the server accepts at most
 * once; a refused message stays queued, marked, until the user retries, edits, or removes it.
 */
export function startThreadOutboxDelivery(input: {
  readonly store: StoreApi<ThreadOutboxState>;
  readonly isConnected: (environmentId: EnvironmentId) => boolean;
  readonly subscribeConnection: (environmentId: EnvironmentId, onChange: () => void) => () => void;
  readonly send: (message: OutboxMessage) => Promise<OutboxSendResult>;
  readonly describeError: (error: unknown) => string;
  readonly onDelivered?: (message: OutboxMessage) => void;
}): () => void {
  const { store } = input;
  const connections = new Map<EnvironmentId, () => void>();
  const retryAttempts = new Map<MessageId, number>();
  const waiting = new Set<MessageId>();
  const retryTimers = new Set<ReturnType<typeof setTimeout>>();
  let stopped = false;

  const retryLater = (id: MessageId, retry: () => void) => {
    const attempt = (retryAttempts.get(id) ?? 0) + 1;
    retryAttempts.set(id, attempt);
    const delayMs = Math.min(RETRY_BASE_DELAY_MS * 2 ** (attempt - 1), RETRY_MAX_DELAY_MS);
    const timer = setTimeout(() => {
      retryTimers.delete(timer);
      retry();
    }, delayMs);
    retryTimers.add(timer);
  };

  const cleanUpDelivered = async (id: MessageId) => {
    try {
      await store.getState().acknowledge(id);
      retryAttempts.delete(id);
    } catch {
      if (!stopped) retryLater(id, () => void cleanUpDelivered(id));
    }
  };

  const deliver = async (message: OutboxMessage) => {
    const state = store.getState();
    state.setBusy(message.messageId, true);
    let result: OutboxSendResult;
    try {
      result = await input.send(message);
    } catch (error) {
      result = { ok: false, error, interrupted: false };
    }
    const current = store.getState();
    if (result.ok) {
      retryAttempts.delete(message.messageId);
      input.onDelivered?.(message);
      await cleanUpDelivered(message.messageId);
      return;
    }
    if (outboxFailureAction(result) === "refused") {
      retryAttempts.delete(message.messageId);
      await current.setFailure(message.messageId, input.describeError(result.error));
      return;
    }
    if (!stopped) {
      retryLater(message.messageId, () => {
        waiting.delete(message.messageId);
        if (!store.getState().messages.includes(message)) retryAttempts.delete(message.messageId);
        pump();
      });
      waiting.add(message.messageId);
    }
    current.setBusy(message.messageId, false);
  };

  let pumping = false;
  let pumpAgain = false;
  const pump = () => {
    if (stopped) return;
    // Starting a send updates the store, which calls back in here before the loop finishes.
    if (pumping) {
      pumpAgain = true;
      return;
    }
    pumping = true;
    try {
      do {
        pumpAgain = false;
        pumpOnce();
      } while (pumpAgain && !stopped);
    } finally {
      pumping = false;
    }
  };

  const pumpOnce = () => {
    const { messages, busy } = store.getState();
    const environmentIds = new Set(messages.map((message) => message.environmentId));
    for (const [environmentId, unsubscribe] of connections) {
      if (!environmentIds.has(environmentId)) {
        unsubscribe();
        connections.delete(environmentId);
      }
    }
    for (const environmentId of environmentIds) {
      if (!connections.has(environmentId)) {
        connections.set(environmentId, input.subscribeConnection(environmentId, pump));
      }
    }
    for (const message of outboxMessagesToSend(
      messages,
      input.isConnected,
      new Set([...busy, ...waiting]),
    )) {
      void deliver(message);
    }
  };

  const unsubscribeStore = store.subscribe(pump);
  pump();
  return () => {
    stopped = true;
    unsubscribeStore();
    for (const unsubscribe of connections.values()) unsubscribe();
    connections.clear();
    for (const timer of retryTimers) clearTimeout(timer);
    retryTimers.clear();
  };
}
