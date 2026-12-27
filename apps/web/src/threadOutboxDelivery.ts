import { attachmentUploadError } from "@t3tools/client-runtime/state/attachment-uploads";
import { ConnectionTransientError } from "@t3tools/client-runtime/connection";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  isRuntimeModeAbove,
} from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { threadContextsOutsideEnvironment } from "@t3tools/shared/composerContextReferences";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { AtomRegistry } from "effect/reactivity";
import { msg } from "gt-react";
import { useStore } from "zustand";

import { serializeComposerImages } from "./components/chat/composerImagePersistence";
import type { PersistedComposerImageAttachment } from "./composerDraftStore";
import { m } from "./i18n/messages";
import { releaseDraftAttachments } from "./lib/attachmentUploadQueue";
import { readDraftFile, saveDraftFiles } from "./lib/draftFileStore";
import { appAtomRegistry } from "./rpc/atomRegistry";
import { environmentPresentations } from "./state/presentation";
import {
  environmentSession,
  readEnvironmentScope,
  readEnvironmentScopeDenied,
} from "./state/session";
import { environmentShell, environmentSnapshotAtom } from "./state/shell";
import { threadEnvironment, threadFamilies } from "./state/threads";
import {
  createThreadOutboxStore,
  startThreadOutboxDelivery,
  type ThreadOutboxState,
} from "./threadOutbox";
import { type OutboxMessage } from "./threadOutbox.logic";
import { browserThreadOutboxStorage, readStoredOutboxMessage } from "./threadOutboxStorage";
import { toastManager } from "./components/ui/toast";

const isConnectionTransientError = Schema.is(ConnectionTransientError);
const storageError = () => m(msg("Could not update waiting messages on this device."));
export const threadOutboxStore = createThreadOutboxStore(browserThreadOutboxStorage, storageError);

void threadOutboxStore.load().catch(() => {
  toastManager.add({ type: "error", title: storageError() });
});

export function useThreadOutbox<T>(selector: (state: ThreadOutboxState) => T): T {
  return useStore(threadOutboxStore, selector);
}

export function releaseOutboxPreviews(message: OutboxMessage) {
  for (const image of message.snapshot?.images ?? []) {
    if (image.previewUrl.startsWith("blob:")) URL.revokeObjectURL(image.previewUrl);
  }
}

/** Composer edits and optimistic rows own their own preview URLs. */
export async function enqueueOutboxTurn(message: OutboxMessage) {
  const snapshot = message.snapshot;
  if (!snapshot) return threadOutboxStore.getState().enqueue(message);
  // A reloaded draft with an upload ID can still have local bytes. Move them with the
  // message so an expired upload or draft cleanup cannot strand the queued attachment.
  const files = await Promise.all(
    snapshot.files.map(async (entry) =>
      entry.file ? entry : { ...entry, file: await readDraftFile(entry) },
    ),
  );
  const images = snapshot.images.map((image) => ({
    ...image,
    previewUrl: URL.createObjectURL(image.file),
  }));
  const waiting = {
    ...message,
    snapshot: { ...snapshot, images, files, attachments: [...images, ...files] },
  };
  try {
    await threadOutboxStore.getState().enqueue(waiting);
  } catch (error) {
    releaseOutboxPreviews(waiting);
    throw error;
  }
}

export async function takeOutboxMessage(
  message: OutboxMessage,
  action: "edit" | "discard" = "edit",
) {
  const state = threadOutboxStore.getState();
  if (state.busy.includes(message.messageId) || !state.messages.includes(message)) return undefined;
  let persistedImages: PersistedComposerImageAttachment[] = [];
  if (action === "edit" && message.snapshot?.attachments.length) {
    // Prepare the draft from committed bytes before removing the waiting copy. The
    // normal composer effect can finish too late if the user reloads after Edit.
    try {
      const stored = await readStoredOutboxMessage(message.messageId);
      if (stored?.snapshot) {
        persistedImages = await serializeComposerImages(stored.snapshot.images, []);
        if (persistedImages.length !== stored.snapshot.images.length) {
          toastManager.add({ type: "error", title: storageError() });
          return undefined;
        }
        await saveDraftFiles(stored.snapshot.files);
      }
    } catch {
      toastManager.add({ type: "error", title: storageError() });
      return undefined;
    }
  }
  const removed = await state.remove(
    message.messageId,
    message.awaitingReceipt === true && message.failure !== null,
  );
  if (!threadOutboxStore.getState().messages.some((entry) => entry.messageId === message.messageId))
    releaseOutboxPreviews(message);
  return removed && { message: removed, persistedImages };
}

export async function discardOutboxMessage(message: OutboxMessage) {
  if (await takeOutboxMessage(message, "discard"))
    releaseDraftAttachments(message.snapshot?.attachments ?? []);
}

export function retryOutboxMessage(message: OutboxMessage) {
  const state = threadOutboxStore.getState();
  if (!state.busy.includes(message.messageId) && state.messages.includes(message)) {
    return state.setFailure(message.messageId, null);
  }
}

function isConnected(environmentId: EnvironmentId) {
  const environment = appAtomRegistry.get(environmentPresentations.presentationAtom(environmentId));
  return (
    environment?.entry.enabled === true &&
    environment.connection.phase === "connected" &&
    environment.serverConfig !== null &&
    appAtomRegistry.get(environmentShell.statusAtom(environmentId)) === "live" &&
    (readEnvironmentScope(environmentId, AuthOrchestrationOperateScope) ||
      readEnvironmentScopeDenied(environmentId, AuthOrchestrationOperateScope))
  );
}

function subscribeConnection(environmentId: EnvironmentId, onChange: () => void) {
  const connection = appAtomRegistry.subscribe(
    environmentPresentations.presentationAtom(environmentId),
    onChange,
  );
  const session = appAtomRegistry.subscribe(
    environmentSession.sessionStateAtom(environmentId),
    onChange,
  );
  const shell = appAtomRegistry.subscribe(environmentShell.statusAtom(environmentId), onChange);
  return () => {
    shell();
    connection();
    session();
  };
}

// Cached queries can keep their previous result in the waiting state throughout backoff.
// Release the outbox row for editing as soon as its connection drops.
async function readWhileConnected<A, E>(environmentId: EnvironmentId, query: Effect.Effect<A, E>) {
  const controller = new AbortController();
  const onChange = () => {
    if (!isConnected(environmentId)) controller.abort();
  };
  const unsubscribe = subscribeConnection(environmentId, onChange);
  try {
    onChange();
    return await Effect.runPromise(query, { signal: controller.signal });
  } catch (error) {
    if (controller.signal.aborted) {
      throw new ConnectionTransientError({ reason: "network", detail: m(msg("Not connected")) });
    }
    throw error;
  } finally {
    unsubscribe();
  }
}

// Uploads are shared with drafts and can outlive a send. A cached upload check
// must still release that send when the socket goes away.
export function prepareAttachmentsWhileConnected<A>(
  environmentId: EnvironmentId,
  prepare: () => Promise<A>,
) {
  return readWhileConnected(
    environmentId,
    Effect.tryPromise({
      try: prepare,
      catch: (error) => (isConnectionTransientError(error) ? error : attachmentUploadError(error)),
    }),
  );
}

async function checkThreadSettings(message: OutboxMessage) {
  const { environmentId, threadId } = message;
  const currentThread = () =>
    appAtomRegistry
      .get(environmentSnapshotAtom(environmentId))
      ?.threads.find((thread) => thread.id === threadId);
  let thread = currentThread();
  if (!thread) {
    // Older settled threads and children can be absent from a synchronized shell.
    threadFamilies.refresh(appAtomRegistry, environmentId, threadId);
    const family = await readWhileConnected(
      environmentId,
      AtomRegistry.getResult(appAtomRegistry, threadFamilies.familyAtom(environmentId, threadId), {
        suspendOnWaiting: true,
      }),
    );
    thread = currentThread() ?? family.threads.find((entry) => entry.id === threadId);
  }
  if (!thread) throw new Error(m(msg("This thread is no longer available.")));
  // Existing turns inherit the server's settings. Never overwrite another device's changes.
  if (
    isRuntimeModeAbove(thread.runtimeMode, message.runtimeMode) ||
    (message.interactionMode === "plan" && thread.interactionMode !== "plan")
  ) {
    throw new Error(
      message.awaitingReceipt
        ? m(msg("Thread settings changed. Check the thread before retrying."))
        : m(msg("Thread settings changed. Edit this message and send it again.")),
    );
  }
}

async function checkLinkedThreads(message: OutboxMessage) {
  const { environmentId, snapshot } = message;
  if (!snapshot?.threadContexts.length) return;
  const external = threadContextsOutsideEnvironment({
    text: snapshot.messageText,
    records: snapshot.threadContexts,
    environmentId,
    linkedEnvironments: new Map(),
  });
  if (!external.length) return;
  const { peerLinkEnvironment, offersLinkedEnvironmentsAtom } = await import("./state/peerLinks");
  if (appAtomRegistry.get(offersLinkedEnvironmentsAtom(environmentId))) {
    const atom = peerLinkEnvironment.names({ environmentId, input: {} });
    appAtomRegistry.refresh(atom);
    const { links } = await readWhileConnected(
      environmentId,
      AtomRegistry.getResult(appAtomRegistry, atom, { suspendOnWaiting: true }),
    );
    if (
      external.every((record) => links.some((link) => link.environmentId === record.environmentId))
    )
      return;
  }
  throw new Error(m(msg("Attached thread is on another machine")));
}

async function prepareMessage(message: OutboxMessage) {
  const { environmentId, snapshot, text, messageId } = message;
  await checkLinkedThreads(message);
  const base = { messageId, role: "user" as const, text };
  if (!snapshot) return { ...base, attachments: [] };
  const {
    liveAttachmentCapabilities,
    startDraftAttachmentUploads,
    prepareTurnAttachments,
    turnMessageContext,
  } = await import("./components/chat/chatViewSend");
  const { withMessageContext, boundAttachmentIds } = await import("./components/ChatView.logic");
  const capabilities = liveAttachmentCapabilities(environmentId, snapshot.files);
  if (capabilities.fileBlockReason) throw new Error(capabilities.fileBlockReason);
  if (capabilities.supportsAttachmentUploads)
    startDraftAttachmentUploads(environmentId, snapshot.attachments);
  const attachments =
    snapshot.attachments.length === 0
      ? []
      : await prepareAttachmentsWhileConnected(environmentId, () =>
          prepareTurnAttachments({
            environmentId,
            attachments: snapshot.attachments,
            usesAttachmentUploads: capabilities.supportsAttachmentUploads,
          }),
        );
  return {
    ...base,
    attachments,
    ...withMessageContext({
      text,
      context: turnMessageContext(snapshot, boundAttachmentIds(attachments, snapshot.attachments)),
    }),
  };
}

export function startAppThreadOutboxDelivery() {
  return startThreadOutboxDelivery({
    store: threadOutboxStore,
    isConnected,
    subscribeConnection,
    send: async (message) => {
      const { environmentId } = message;
      if (readEnvironmentScopeDenied(environmentId, AuthOrchestrationOperateScope)) {
        throw new Error(m(msg("This connection cannot change threads.")));
      }
      const stored = await readStoredOutboxMessage(message.messageId);
      if (!stored) return { ok: true };
      if (stored.failure !== null) throw new Error(stored.failure);
      const prepared = await prepareMessage(stored)
        .then(async (turn) => {
          await checkThreadSettings(stored);
          return turn;
        })
        .catch((error: unknown) => {
          if (!isConnected(environmentId)) return null;
          throw error;
        });
      if (
        !prepared ||
        !isConnected(environmentId) ||
        !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)
      ) {
        return { ok: false, error: null, interrupted: true };
      }
      if (!(await threadOutboxStore.getState().beginDispatch(message.messageId)))
        return { ok: true };
      const result = await runAtomCommand(
        appAtomRegistry,
        threadEnvironment.startTurn,
        {
          environmentId,
          input: {
            threadId: message.threadId,
            commandId: message.commandId,
            resendAfterSocketLoss: false,
            message: prepared,
            modelSelection: message.modelSelection,
            runtimeMode: message.runtimeMode,
            interactionMode: message.interactionMode,
            ...(message.freshContext ? { freshContext: true } : {}),
            // Written without seeing the thread's current turn, so it never steers into one.
            dispatchMode: "queue",
            createdAt: message.createdAt,
          },
        },
        { reportFailure: false },
      );
      if (result._tag === "Success") {
        // Only a receipt releases the bytes. A missing row may now be a draft in another tab.
        releaseDraftAttachments(stored.snapshot?.attachments ?? []);
        return { ok: true };
      }
      return {
        ok: false,
        error: squashAtomCommandFailure(result),
        interrupted: isAtomCommandInterrupted(result),
      };
    },
    onRemoved: releaseOutboxPreviews,
    describeError: (error) => (error instanceof Error ? error.message : "The server refused it."),
  });
}
