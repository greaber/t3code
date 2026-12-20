import { referencedComposerDraftFileIds } from "../composerDraftStore";
import { referencedPromptStashFileIds } from "../promptStashStore";

// A voice note has no original file to reattach. Keep the bytes out of localStorage and
// key them by the draft attachment id, which survives reloads, moves and stashing.
const DATABASE_NAME = "t3code:voice-recordings";
const STORE_NAME = "recordings";
// Another tab may have saved a recording its draft has not persisted yet.
const PRUNE_MIN_AGE_MS = 60 * 60 * 1000;

interface StoredRecording {
  readonly file: File;
  readonly savedAt: number;
}

let database: Promise<IDBDatabase> | undefined;

function openDatabase() {
  if (database) return database;
  const request = indexedDB.open(DATABASE_NAME, 1);
  return (database = new Promise<IDBDatabase>((resolve, reject) => {
    request.addEventListener("upgradeneeded", () => {
      request.result.createObjectStore(STORE_NAME);
    });
    request.addEventListener("success", () => {
      const db = request.result;
      const forget = () => {
        database = undefined;
        db.close();
      };
      db.addEventListener("close", forget);
      db.addEventListener("versionchange", forget);
      resolve(db);
    });
    request.addEventListener("error", () => {
      database = undefined;
      reject(request.error);
    });
  }));
}

async function withStore<A>(
  mode: IDBTransactionMode,
  use: (store: IDBObjectStore) => IDBRequest<A> | void,
): Promise<A | undefined> {
  const transaction = (await openDatabase()).transaction(STORE_NAME, mode);
  const request = use(transaction.objectStore(STORE_NAME));
  await new Promise<void>((resolve, reject) => {
    transaction.addEventListener("complete", () => resolve());
    transaction.addEventListener("abort", () => reject(transaction.error));
    transaction.addEventListener("error", () => reject(transaction.error));
  });
  return request?.result;
}

async function pruneRecordings(now: number): Promise<void> {
  const keep = referencedComposerDraftFileIds();
  const stashed = referencedPromptStashFileIds();
  if (!keep || !stashed) return;
  for (const id of stashed) keep.add(id);
  await withStore("readwrite", (store) => {
    const request = store.openCursor();
    request.addEventListener("success", () => {
      const cursor = request.result;
      if (!cursor) return;
      const entry = cursor.value as StoredRecording;
      if (!keep.has(String(cursor.key)) && now - entry.savedAt > PRUNE_MIN_AGE_MS) {
        cursor.delete();
      }
      cursor.continue();
    });
  });
}

export function saveVoiceRecording(id: string, file: File): void {
  if (typeof indexedDB === "undefined") return;
  const now = Date.now();
  const entry: StoredRecording = { file, savedAt: now };
  void withStore("readwrite", (store) => store.put(entry, id))
    .then(() => pruneRecordings(now))
    .catch(() => undefined);
}

export async function readVoiceRecording(file: {
  readonly id: string;
  readonly name: string;
  readonly sizeBytes: number;
  readonly mimeType?: string;
}): Promise<File | null> {
  if (
    typeof indexedDB === "undefined" ||
    (file.mimeType !== undefined && file.mimeType !== "audio/wav")
  )
    return null;
  try {
    const entry = (await withStore("readonly", (store) => store.get(file.id))) as
      | StoredRecording
      | undefined;
    return entry?.file instanceof File &&
      entry.file.name === file.name &&
      entry.file.size === file.sizeBytes
      ? entry.file
      : null;
  } catch {
    return null;
  }
}

export function forgetVoiceRecording(id: string): void {
  if (typeof indexedDB === "undefined") return;
  void withStore("readwrite", (store) => store.delete(id)).catch(() => undefined);
}
