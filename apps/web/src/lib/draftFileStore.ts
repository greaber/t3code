import { referencedComposerDraftFileIds } from "../composerDraftStore";
import { referencedPromptStashFileIds } from "../promptStashStore";

// Keep the original database name for existing voice notes. Edited outbox files use
// the same draft attachment IDs, which survive reloads, moves and stashing.
const DATABASE_NAME = "t3code:voice-recordings";
const STORE_NAME = "recordings";
// Taking a stash entry precedes the debounced draft write in the restoring tab.
// Start the grace period when a reference disappears, even for an old recording.
const UNREFERENCED_GRACE_MS = 60 * 60 * 1000;

interface StoredFile {
  readonly file: File;
  readonly unreferencedSince?: number;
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

async function pruneFiles(savedIds: readonly string[], now: number): Promise<void> {
  const keep = referencedComposerDraftFileIds();
  const stashed = referencedPromptStashFileIds();
  if (!keep || !stashed) return;
  for (const id of savedIds) keep.add(id);
  for (const id of stashed) keep.add(id);
  await withStore("readwrite", (store) => {
    const request = store.openCursor();
    request.addEventListener("success", () => {
      const cursor = request.result;
      if (!cursor) return;
      const entry = cursor.value as StoredFile;
      if (keep.has(String(cursor.key))) {
        if (entry.unreferencedSince !== undefined) cursor.update({ file: entry.file });
      } else if (entry.unreferencedSince === undefined) {
        cursor.update({ file: entry.file, unreferencedSince: now });
      } else if (now - entry.unreferencedSince > UNREFERENCED_GRACE_MS) {
        cursor.delete();
      }
      cursor.continue();
    });
  });
}

/** An outbox edit cannot release its original copy until the draft owns the bytes. */
export async function saveDraftFiles(
  files: readonly { readonly id: string; readonly file: File | null }[],
) {
  const local = files.filter((entry) => entry.file !== null);
  if (!local.length) return;
  await withStore("readwrite", (store) => {
    for (const { id, file } of local) store.put({ file }, id);
  });
  await pruneFiles(
    local.map((entry) => entry.id),
    Date.now(),
  ).catch(() => undefined);
}

export async function saveDraftFile(id: string, file: File): Promise<void> {
  if (typeof indexedDB === "undefined") return;
  await saveDraftFiles([{ id, file }]).catch(() => undefined);
}

export async function readDraftFile(file: {
  readonly id: string;
  readonly name: string;
  readonly sizeBytes: number;
}): Promise<File | null> {
  if (typeof indexedDB === "undefined") return null;
  try {
    const entry = (await withStore("readonly", (store) => store.get(file.id))) as
      | StoredFile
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

export function forgetDraftFile(id: string): void {
  if (typeof indexedDB === "undefined") return;
  void withStore("readwrite", (store) => store.delete(id)).catch(() => undefined);
}
