import { createMemoryHistory } from "@tanstack/react-router";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { CommandId, MessageId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily, and its first transform takes several seconds;
// importing it here keeps that out of the test's timeout.
import "~/components/ChatView";
import { armFreshSession, readFreshSessionArm } from "./chat/freshSessionArms";
import { snapshotComposerSend } from "./ChatView.logic";
import { saveDraftFiles, readDraftFile, forgetDraftFile } from "~/lib/draftFileStore";
import { browserThreadOutboxStorage, readStoredOutboxMessage } from "~/threadOutboxStorage";
import { verifyStashedAttachmentUpload } from "~/lib/attachmentUploadQueue";
import { COMPOSER_DRAFT_STORAGE_KEY, useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  enqueueOutboxTurn,
  startAppThreadOutboxDelivery,
  threadOutboxStore,
} from "~/threadOutboxDelivery";
import {
  ENVIRONMENT_ID,
  disconnectFakeEnvironment,
  answerAssetUrls,
  hasPendingAssetUrl,
  dispatchedCommands,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { act, render } from "../../test/render";

// Its own file: the app's registry outlives each test, and an earlier test's cached
// shell would replace this thread's once the environment disconnects.
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

it("shows a message sent while disconnected in the thread until it is edited back", async () => {
  const thread = threadWithHistory("outbox-waiting", 1);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  // The fake server's thread runs with full access. A queued supervised send must not inherit it.
  const firstId = MessageId.make("message:supervised");
  const first = {
    environmentId: ENVIRONMENT_ID,
    threadId: thread.id,
    messageId: firstId,
    commandId: CommandId.make("command:supervised"),
    modelSelection: thread.modelSelection!,
    runtimeMode: "approval-required",
    interactionMode: "default",
    createdAt: "2026-01-01T00:00:00.000Z",
    text: "Ask before running",
    draftText: "Ask before running",
    failure: null,
  } as const;
  await act(() => threadOutboxStore.getState().enqueue(first));
  // A later send must not modify the thread's permissions while an earlier upload is busy.
  await act(() => {
    threadOutboxStore.getState().setBusy(firstId, true);
    useComposerDraftStore.getState().setRuntimeMode(threadRef, "auto-accept-edits");
    useComposerDraftStore.getState().setPrompt(threadRef, "Wait behind upload");
  });
  const stop = startAppThreadOutboxDelivery();
  try {
    await page.getByRole("button", { name: "Submit message" }).click();
    const removeWaiting = page.getByRole("button", { name: "Remove waiting message" });
    await expect.element(removeWaiting.last()).toBeEnabled();
    expect(dispatchedCommands().some((command) => command.type === "thread.runtime-mode.set")).toBe(
      false,
    );
    await removeWaiting.last().click();
    await expect.element(page.getByText(/Wait behind upload/)).not.toBeInTheDocument();
    await act(() => threadOutboxStore.getState().setBusy(firstId, false));
    await expect.element(page.getByText(/Thread settings changed/)).toBeVisible();
    expect(dispatchedCommands().some((command) => command.type === "thread.runtime-mode.set")).toBe(
      false,
    );

    // With another message still waiting, an explicit send must be able to apply the selected mode.
    await act(() => {
      useComposerDraftStore.getState().setRuntimeMode(threadRef, "approval-required");
    });
    await page.getByTestId("composer-editor").fill("Also wait for approval");
    await page.getByRole("button", { name: "Submit message" }).click();
    await expect.element(removeWaiting.nth(1)).toBeVisible();
    await expect.element(page.getByText("Also wait for approval", { exact: false })).toBeVisible();
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "thread.runtime-mode.set",
        runtimeMode: "approval-required",
      }),
    );
    expect(threadOutboxStore.getState().messages.map((entry) => entry.runtimeMode)).toEqual([
      "approval-required",
      "approval-required",
    ]);
    await removeWaiting.last().click();
    await expect
      .element(page.getByText("Also wait for approval", { exact: false }))
      .not.toBeInTheDocument();
    await removeWaiting.click();
    await expect.element(page.getByText(/Thread settings changed/)).not.toBeInTheDocument();
  } finally {
    stop();
  }

  // Another tab edited this message. The stale tab must leave the edited draft's file intact.
  const file = new File(["data"], "offline.txt", { type: "text/plain" });
  const attachment = {
    id: "edited-file",
    file,
    type: "file" as const,
    sizeBytes: file.size,
    mimeType: file.type,
    name: file.name,
  };
  const stale = {
    ...first,
    messageId: MessageId.make("message:edited"),
    commandId: CommandId.make("command:edited"),
    snapshot: snapshotComposerSend({
      prompt: first.text,
      images: [],
      files: [attachment],
      terminalContexts: [],
      sendableTerminalContexts: [],
      previewAnnotations: [],
      reviewComments: [],
      threadContexts: [],
      environmentContexts: [],
      replyTo: null,
    }),
  };
  await act(() => threadOutboxStore.getState().enqueue(stale));
  await saveDraftFiles([attachment]);
  await browserThreadOutboxStorage.update(stale.messageId, () => undefined);
  const stopStale = startAppThreadOutboxDelivery();
  try {
    await expect
      .element(page.getByRole("button", { name: "Remove waiting message" }))
      .not.toBeInTheDocument();
    expect(await (await readDraftFile(attachment))?.text()).toBe("data");
  } finally {
    stopStale();
    forgetDraftFile(attachment.id);
  }

  await page.getByRole("button", { name: "Reply to this response" }).first().click();
  const replyTo = useComposerDraftStore.getState().getComposerDraft(threadRef)?.replyTo;
  expect(replyTo).toBeTruthy();
  // A refresh of a cached upload can wait for the next socket. The row stays editable meanwhile.
  const uploaded = {
    ...attachment,
    file: null,
    uploadedAttachmentId: "pending-file",
    uploadEnvironmentId: ENVIRONMENT_ID,
  };
  const cached = verifyStashedAttachmentUpload({
    environmentId: ENVIRONMENT_ID,
    attachmentId: uploaded.uploadedAttachmentId,
  });
  await vi.waitFor(() => expect(hasPendingAssetUrl()).toBe(true));
  await answerAssetUrls();
  expect(await cached).toEqual({ status: "verified" });
  await saveDraftFiles([attachment]);
  const pending = {
    ...stale,
    messageId: MessageId.make("message:requeued"),
    commandId: CommandId.make("command:requeued"),
    snapshot: { ...stale.snapshot, files: [uploaded], attachments: [uploaded] },
  };
  await act(() => enqueueOutboxTurn(pending));
  const saved = await readStoredOutboxMessage(pending.messageId);
  expect(await saved?.snapshot?.files[0]?.file?.text()).toBe("data");
  const stopChecking = startAppThreadOutboxDelivery();
  try {
    await vi.waitFor(() => expect(hasPendingAssetUrl()).toBe(true));
    await act(() => disconnectFakeEnvironment());
    const removeWaiting = page.getByRole("button", { name: "Remove waiting message" });
    await expect.element(removeWaiting).toBeEnabled();
    await removeWaiting.click();
    await expect.element(removeWaiting).not.toBeInTheDocument();
  } finally {
    stopChecking();
    await answerAssetUrls();
    forgetDraftFile(attachment.id);
  }
  await act(() => armFreshSession(scopedThreadKey(threadRef)));
  const send = page.getByRole("button", { name: /^Send when .+ connects$/ });
  await page.getByTestId("composer-editor").fill("Wait for the link");
  await send.click();

  // The message leaves the composer and waits, visibly, at the end of the thread.
  await expect.element(page.getByText(/Wait for the link/)).toBeVisible();
  await expect.element(page.getByText(/^Sends when .+ connects$/)).toBeVisible();
  expect(threadOutboxStore.getState().messages.map((message) => message.draftText)).toEqual([
    "Wait for the link",
  ]);

  expect(threadOutboxStore.getState().messages[0]?.snapshot?.replyTo).toEqual(replyTo);
  expect(threadOutboxStore.getState().messages[0]?.freshContext).toBe(true);
  expect(readFreshSessionArm(scopedThreadKey(threadRef))).toBeUndefined();
  await page.getByRole("button", { name: "Edit waiting message" }).click();
  await expect
    .element(page.getByRole("button", { name: "Edit waiting message" }))
    .not.toBeInTheDocument();
  await expect.element(page.getByText(/^Sends when .+ connects$/)).not.toBeInTheDocument();
  expect(threadOutboxStore.getState().messages).toEqual([]);
  expect(useComposerDraftStore.getState().getComposerDraft(threadRef)?.replyTo).toEqual(replyTo);
  expect(useComposerDraftStore.getState().getComposerDraft(threadRef)?.prompt).toBe(
    "Wait for the link",
  );
  expect(readFreshSessionArm(scopedThreadKey(threadRef))).toBeDefined();
  await send.click();
  await expect.element(page.getByRole("button", { name: "Edit waiting message" })).toBeVisible();
  expect(threadOutboxStore.getState().messages[0]?.freshContext).toBe(true);
  expect(readFreshSessionArm(scopedThreadKey(threadRef))).toBeUndefined();
  await page.getByRole("button", { name: "Remove waiting message" }).click();
  await expect
    .element(page.getByRole("button", { name: "Remove waiting message" }))
    .not.toBeInTheDocument();

  // The draft must already contain the image bytes when the waiting row disappears.
  const dataUrl = document.createElement("canvas").toDataURL();
  const png = new File([await (await fetch(dataUrl)).blob()], "capture.png", { type: "image/png" });
  const image = {
    id: "image:edit",
    type: "image" as const,
    file: png,
    name: png.name,
    sizeBytes: png.size,
    mimeType: png.type,
    previewUrl: dataUrl,
  };
  await act(() =>
    enqueueOutboxTurn({
      ...stale,
      messageId: MessageId.make("message:picture"),
      commandId: CommandId.make("command:picture"),
      snapshot: { ...stale.snapshot, images: [image], files: [], attachments: [image] },
    }),
  );
  await page.getByRole("button", { name: "Edit waiting message" }).click();
  await expect
    .element(page.getByRole("button", { name: "Edit waiting message" }))
    .not.toBeInTheDocument();
  expect(localStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY)).toContain(dataUrl);
});
