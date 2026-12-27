import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  createThreadOutboxStore,
  startThreadOutboxDelivery,
  type OutboxSendResult,
} from "./threadOutbox";
import {
  environmentWillConnect,
  outboxSendDecision,
  type OutboxMessage,
} from "./threadOutbox.logic";

const devbox = EnvironmentId.make("environment:devbox");
const laptop = EnvironmentId.make("environment:laptop");

function outboxMessage(id: string, overrides: Partial<OutboxMessage> = {}): OutboxMessage {
  return {
    environmentId: devbox,
    threadId: ThreadId.make("thread:a"),
    messageId: MessageId.make(`message:${id}`),
    commandId: CommandId.make(`command:${id}`),
    text: id,
    draftText: id,
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    createdAt: `2026-11-20T09:00:0${id.length}.000Z`,
    failure: null,
    ...overrides,
  };
}

function setup() {
  const saved = new Map<MessageId, OutboxMessage>();
  const storage = {
    load: async () => [...saved.values()],
    save: async (message: OutboxMessage) => {
      saved.set(message.messageId, message);
    },
    update: async (
      id: MessageId,
      change: (message: OutboxMessage) => OutboxMessage | undefined,
    ) => {
      const message = saved.get(id);
      if (message) {
        const next = change(message);
        if (next) saved.set(id, next);
        else saved.delete(id);
      }
      return message;
    },
  };
  const store = createThreadOutboxStore(storage, () => "storage failed");
  const connected = new Set<EnvironmentId>();
  const listeners = new Map<EnvironmentId, () => void>();
  const sends: Array<{ message: OutboxMessage; finish: (result: OutboxSendResult) => void }> = [];
  const stop = startThreadOutboxDelivery({
    store,
    isConnected: (environmentId) => connected.has(environmentId),
    subscribeConnection: (environmentId, onChange) => {
      listeners.set(environmentId, onChange);
      return () => listeners.delete(environmentId);
    },
    send: (message) =>
      new Promise((resolve) => {
        sends.push({ message, finish: resolve });
      }),
    describeError: (error) => (error instanceof Error ? error.message : "refused"),
  });
  const connect = (environmentId: EnvironmentId, isConnected: boolean) => {
    if (isConnected) connected.add(environmentId);
    else connected.delete(environmentId);
    listeners.get(environmentId)?.();
  };
  const settle = async (
    index: number,
    result: OutboxSendResult,
    settled = () => expect(store.getState().busy).not.toContain(sends[index]!.message.messageId),
  ) => {
    sends[index]!.finish(result);
    await vi.waitFor(settled);
  };
  return { storage, store, sends, connect, settle, stop };
}

describe("thread outbox delivery", () => {
  it("sends each thread's messages in order once its environment connects", async () => {
    const { store, sends, connect, settle, stop } = setup();
    const first = outboxMessage("a");
    const second = outboxMessage("bb");
    const otherThread = outboxMessage("c", { threadId: ThreadId.make("thread:b") });
    const otherEnvironment = outboxMessage("d", { environmentId: laptop });
    await store.getState().enqueue(second);
    await store.getState().enqueue(first);
    await store.getState().enqueue(otherThread);
    await store.getState().enqueue(otherEnvironment);
    expect(sends).toHaveLength(0);

    connect(devbox, true);
    expect(sends.map(({ message }) => message.messageId)).toEqual([
      first.messageId,
      otherThread.messageId,
    ]);

    await settle(0, { ok: true });
    expect(sends.map(({ message }) => message.messageId)).toEqual([
      first.messageId,
      otherThread.messageId,
      second.messageId,
    ]);
    expect(store.getState().messages.map((message) => message.messageId)).not.toContain(
      first.messageId,
    );
    expect(store.getState().messages.map((message) => message.messageId)).toContain(
      otherEnvironment.messageId,
    );
    stop();
  });

  it("retries an unanswered send with the same command id and holds a refused one", async () => {
    vi.useFakeTimers();
    try {
      const { store, sends, connect, settle, stop } = setup();
      const first = outboxMessage("a");
      const second = outboxMessage("bb");
      await store.getState().enqueue(first);
      await store.getState().enqueue(second);
      connect(devbox, true);

      // The socket dropped mid-send: the server may or may not have the message.
      await settle(
        0,
        { ok: false, error: new Error("Socket is not connected"), interrupted: false },
        () => expect(vi.getTimerCount()).toBe(1),
      );
      expect(sends).toHaveLength(1);
      expect(store.getState().busy).toEqual([]);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(sends).toHaveLength(2);
      expect(sends[1]!.message.commandId).toBe(first.commandId);
      expect(sends[1]!.message.messageId).toBe(first.messageId);

      await settle(1, {
        ok: false,
        error: { _tag: "OrchestrationDispatchCommandError", message: "Thread was deleted." },
        interrupted: false,
      });
      expect(store.getState().messages.find((m) => m.messageId === first.messageId)?.failure).toBe(
        "refused",
      );
      // A refused message keeps the ones behind it waiting, so they never overtake it.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(sends).toHaveLength(2);

      await store.getState().remove(first.messageId);
      expect(sends.at(-1)?.message.messageId).toBe(second.messageId);
      stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("serializes dispatch against an edit or removal in another tab", async () => {
    const { store, storage, stop } = setup();
    const first = outboxMessage("a");
    const second = outboxMessage("b");
    await store.getState().enqueue(first);
    await store.getState().enqueue(second);
    const other = createThreadOutboxStore(storage, () => "storage failed");
    await other.load();

    // Removed during preparation: the original send must stop before dispatch.
    expect(await other.getState().remove(first.messageId)).toEqual(first);
    expect(await store.getState().beginDispatch(first.messageId)).toBe(false);

    // Already dispatched: even a stale tab must not offer a fresh command for the same send.
    expect(await store.getState().beginDispatch(second.messageId)).toBe(true);
    expect(await other.getState().remove(second.messageId)).toBeUndefined();
    expect(other.getState().messages[0]?.awaitingReceipt).toBe(true);
    const reopened = createThreadOutboxStore(storage, () => "storage failed");
    await reopened.load();
    expect(await reopened.getState().remove(second.messageId)).toBeUndefined();
    await reopened.getState().setFailure(second.messageId, "replay unavailable");
    expect(await reopened.getState().remove(second.messageId)).toBeUndefined();
    expect(await reopened.getState().remove(second.messageId, true)).toMatchObject({
      failure: "replay unavailable",
      awaitingReceipt: true,
    });
    stop();
  });

  it("recovers from a transient failure reading the queue at startup", async () => {
    const { storage, store, stop } = setup();
    vi.spyOn(storage, "load").mockRejectedValueOnce(new Error("could not open"));
    await expect(store.load()).rejects.toThrow("could not open");
    await store.getState().enqueue(outboxMessage("a"));
    expect(store.getState().messages).toEqual([outboxMessage("a")]);
    stop();
  });

  it("does not publish an unsaved message or send it on reconnect", async () => {
    const { storage, store, sends, connect, stop } = setup();
    vi.spyOn(storage, "save").mockRejectedValueOnce(new Error("quota"));
    await expect(store.getState().enqueue(outboxMessage("a"))).rejects.toThrow("quota");
    connect(devbox, true);
    expect(store.getState().messages).toEqual([]);
    expect(sends).toHaveLength(0);
    stop();
  });

  it("retries only local cleanup when deletion fails after a receipt", async () => {
    vi.useFakeTimers();
    try {
      const { storage, store, sends, connect, settle, stop } = setup();
      const first = outboxMessage("a");
      const second = outboxMessage("bb");
      await store.getState().enqueue(first);
      await store.getState().enqueue(second);
      vi.spyOn(storage, "update").mockRejectedValueOnce(new Error("quota"));
      connect(devbox, true);
      await settle(0, { ok: true }, () => expect(vi.getTimerCount()).toBe(1));
      expect(store.getState().messages).toEqual([second]);
      expect(sends[1]?.message).toEqual(second);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await storage.load()).toEqual([second]);
      expect(sends).toHaveLength(2);
      stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps queued messages across a restart", async () => {
    const { storage, store, stop } = setup();
    const message = outboxMessage("a");
    await store.getState().enqueue(message);
    stop();

    const reopened = createThreadOutboxStore(storage, () => "storage failed");
    await reopened.load();
    expect(reopened.getState().messages).toEqual([message]);
  });
});

describe("outboxSendDecision", () => {
  it.each([
    // unavailable, will connect, waiting, ordinary turn, decision
    ["queues any message while reconnecting", true, true, false, true, "queue"],
    ["rejects a live action while reconnecting", true, true, false, false, "reject"],
    ["rejects while switched off", true, false, false, true, "reject"],
    ["queues behind waiting messages once connected", false, false, true, true, "queue"],
    ["sends directly with nothing waiting", false, false, false, true, "send"],
  ] as const)(
    "%s",
    (
      _name,
      environmentUnavailable,
      environmentWillConnect,
      threadHasOutboxMessages,
      isTurn,
      expected,
    ) => {
      expect(
        outboxSendDecision({
          environmentUnavailable,
          environmentWillConnect,
          threadHasOutboxMessages,
          isTurn,
        }),
      ).toBe(expected);
    },
  );

  it.each([
    ["connecting", true, true],
    ["reconnecting", true, true],
    ["offline", true, true],
    ["error", true, true],
    ["available", false, false],
    ["unsupported", true, false],
  ] as const)("an environment %s (enabled: %s) will connect: %s", (phase, enabled, expected) => {
    expect(environmentWillConnect({ phase, enabled })).toBe(expected);
  });
});
