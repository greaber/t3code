import { MessageId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import {
  browserThreadOutboxStorage as storage,
  readStoredOutboxMessage,
} from "./threadOutboxStorage";

it("moves waiting text into IndexedDB once without changing retry IDs or unblocking refusals", async () => {
  const key = "t3code:thread-outbox:v1";
  const message = {
    environmentId: "env:desktop",
    threadId: "thread:offline",
    messageId: MessageId.make("message:old"),
    commandId: "command:old",
    text: "Wait",
    draftText: "Wait",
    modelSelection: { instanceId: "codex", model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    createdAt: "2026-11-20T09:00:00.000Z",
    failure: "Declined",
  };
  localStorage.setItem(key, JSON.stringify({ version: 1, state: { messages: [message] } }));
  try {
    expect(await storage.load()).toContainEqual(message);
    expect(localStorage.getItem(key)).toBeNull();
    expect(await storage.load()).toContainEqual(message);
    await storage.update(message.messageId, (row) => ({ ...row, failure: null }));
    expect(await readStoredOutboxMessage(message.messageId)).toEqual({ ...message, failure: null });
    expect(await storage.update(message.messageId, () => undefined)).toEqual({
      ...message,
      failure: null,
    });
    await storage.update(message.messageId, (row) => ({ ...row, failure: "Too late" }));
    expect(await readStoredOutboxMessage(message.messageId)).toBeUndefined();
    expect(await storage.load()).not.toContainEqual(message);
  } finally {
    localStorage.removeItem(key);
    await storage.update(message.messageId, () => undefined);
  }
});
