import type { MessageId } from "@t3tools/contracts";
import { decodeOutboxMessages, type OutboxMessage } from "./threadOutbox.logic";
import type { ThreadOutboxStorage } from "./threadOutbox";

const LEGACY_KEY = "t3code:thread-outbox:v1";
const STORE = "messages";

// One structured clone per message keeps the File bytes and context together. In particular,
// a successful write must include the bytes before the composer lets go of the originals.
async function transaction<A>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<A>,
): Promise<A> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("t3code:thread-outbox", 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(STORE, { keyPath: "messageId" });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const tx = db.transaction(STORE, mode);
  db.close();
  return new Promise<A>((resolve, reject) => {
    const request = run(tx.objectStore(STORE));
    tx.oncomplete = () => resolve(request.result);
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
  });
}

function legacyMessages(value: string) {
  try {
    const stored = JSON.parse(value) as { state?: { messages?: unknown } };
    return decodeOutboxMessages(stored.state?.messages);
  } catch {
    return [];
  }
}

// Only a read after the write commits returns independent bytes for a File picked from disk.
export function readStoredOutboxMessage(id: MessageId) {
  return transaction<OutboxMessage | undefined>("readonly", (store) => store.get(id));
}

export const browserThreadOutboxStorage: ThreadOutboxStorage = {
  async load() {
    if (typeof window === "undefined") return [];
    const legacy = localStorage.getItem(LEGACY_KEY);
    if (legacy !== null) {
      const messages = legacyMessages(legacy);
      await transaction("readwrite", (store) => {
        for (const message of messages) store.put(message);
        return store.count();
      });
      localStorage.removeItem(LEGACY_KEY);
    }
    const messages = decodeOutboxMessages(await transaction("readonly", (store) => store.getAll()));
    for (const { snapshot } of messages) {
      for (const image of snapshot?.images ?? []) {
        image.previewUrl = URL.createObjectURL(image.file);
      }
    }
    return messages;
  },
  async save(message) {
    await transaction("readwrite", (store) => store.put(message));
  },
  async remove(id) {
    return transaction<OutboxMessage | undefined>("readwrite", (store) => {
      const row = store.get(id);
      store.delete(id);
      return row;
    });
  },
  async updateFailure(id, failure) {
    await transaction("readwrite", (store) => {
      const row: IDBRequest<OutboxMessage | undefined> = store.get(id);
      row.onsuccess = () => {
        if (row.result) store.put({ ...row.result, failure });
      };
      return row;
    });
  },
};
