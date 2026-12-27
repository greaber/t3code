import { AuthOrchestrationOperateScope, type EnvironmentId } from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { msg } from "gt-react";
import { useStore } from "zustand";

import { m } from "./i18n/messages";
import { releaseDraftAttachments } from "./lib/attachmentUploadQueue";
import { appAtomRegistry } from "./rpc/atomRegistry";
import { environmentPresentations } from "./state/presentation";
import {
  environmentSession,
  readEnvironmentScope,
  readEnvironmentScopeDenied,
} from "./state/session";
import { threadEnvironment } from "./state/threads";
import {
  createThreadOutboxStore,
  startThreadOutboxDelivery,
  type ThreadOutboxState,
} from "./threadOutbox";
import { type OutboxMessage } from "./threadOutbox.logic";
import { browserThreadOutboxStorage } from "./threadOutboxStorage";
import { toastManager } from "./components/ui/toast";

const storageError = () => m(msg("Could not update waiting messages on this device."));
export const threadOutboxStore = createThreadOutboxStore(browserThreadOutboxStorage, storageError);

void threadOutboxStore.loaded.catch(() => {
  toastManager.add({ type: "error", title: storageError() });
});

export function useThreadOutbox<T>(selector: (state: ThreadOutboxState) => T): T {
  return useStore(threadOutboxStore, selector);
}

function releasePreviews(message: OutboxMessage) {
  for (const image of message.snapshot?.images ?? []) {
    if (image.previewUrl.startsWith("blob:")) URL.revokeObjectURL(image.previewUrl);
  }
}

/** Optimistic previews can be revoked as soon as the user leaves the thread. */
export async function enqueueInterruptedTurn(message: OutboxMessage) {
  const snapshot = message.snapshot;
  const waiting = snapshot
    ? {
        ...message,
        snapshot: {
          ...snapshot,
          images: snapshot.images.map((image) => ({
            ...image,
            previewUrl: URL.createObjectURL(image.file),
          })),
        },
      }
    : message;
  try {
    await threadOutboxStore.getState().enqueue(waiting);
  } catch (error) {
    releasePreviews(waiting);
    throw error;
  }
}

export async function takeOutboxMessage(message: OutboxMessage) {
  const state = threadOutboxStore.getState();
  if (state.busy.includes(message.messageId) || !state.messages.includes(message)) return false;
  if (!(await state.remove(message.messageId))) return false;
  releasePreviews(message);
  return true;
}

export async function discardOutboxMessage(message: OutboxMessage) {
  if (await takeOutboxMessage(message))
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
    (readEnvironmentScope(environmentId, AuthOrchestrationOperateScope) ||
      readEnvironmentScopeDenied(environmentId, AuthOrchestrationOperateScope))
  );
}

async function prepareMessage(message: OutboxMessage) {
  const { environmentId, snapshot, text, messageId } = message;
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
  const attachments = await prepareTurnAttachments({
    environmentId,
    attachments: snapshot.attachments,
    usesAttachmentUploads: capabilities.supportsAttachmentUploads,
  });
  return {
    ...base,
    attachments,
    ...withMessageContext({
      text,
      context: turnMessageContext(snapshot, boundAttachmentIds(attachments, snapshot.attachments)),
    }),
  };
}

export function startAppThreadOutboxDelivery(): void {
  startThreadOutboxDelivery({
    store: threadOutboxStore,
    isConnected,
    subscribeConnection: (environmentId, onChange) => {
      const connection = appAtomRegistry.subscribe(
        environmentPresentations.presentationAtom(environmentId),
        onChange,
      );
      const session = appAtomRegistry.subscribe(
        environmentSession.sessionStateAtom(environmentId),
        onChange,
      );
      return () => {
        connection();
        session();
      };
    },
    send: async (message) => {
      const { environmentId } = message;
      if (readEnvironmentScopeDenied(environmentId, AuthOrchestrationOperateScope)) {
        throw new Error(m(msg("This connection cannot change threads.")));
      }
      const prepared = await prepareMessage(message).catch((error: unknown) => {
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
        return { ok: true };
      }
      return {
        ok: false,
        error: squashAtomCommandFailure(result),
        interrupted: isAtomCommandInterrupted(result),
      };
    },
    onDelivered: (message) => {
      releaseDraftAttachments(message.snapshot?.attachments ?? []);
      releasePreviews(message);
    },
    describeError: (error) => (error instanceof Error ? error.message : "The server refused it."),
  });
}
