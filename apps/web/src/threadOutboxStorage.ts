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
    tx.onabort = () => reject(tx.error);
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
    const messages = await transaction<OutboxMessage[]>("readonly", (store) => store.getAll());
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
    await transaction("readwrite", (store) => store.delete(id));
  },
};
