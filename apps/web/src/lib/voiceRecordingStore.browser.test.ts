import { expect, it, vi } from "vite-plus/test";

import { COMPOSER_DRAFT_STORAGE_KEY, useComposerDraftStore } from "../composerDraftStore";
import { PROMPT_STASH_STORAGE_KEY } from "../promptStashStore";
import {
  forgetVoiceRecording,
  readVoiceRecording,
  saveVoiceRecording,
} from "./voiceRecordingStore";

it("prunes abandoned audio but keeps drafts another tab saved after this one loaded", async () => {
  const name = "recording-1700000000000.wav";
  const file = new File(["voice"], name, { type: "audio/wav" });
  const held = { id: "other-tab-wav", name, sizeBytes: file.size, mimeType: file.type };
  const lost = { ...held, id: "abandoned-wav" };
  const stashed = { ...held, id: "other-tab-stashed" };
  const oldStash = localStorage.getItem(PROMPT_STASH_STORAGE_KEY);
  const previous = localStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY);
  try {
    {
      using _now = vi.spyOn(Date, "now").mockReturnValue(Date.now() - 3_600_001);
      saveVoiceRecording(held.id, file);
      saveVoiceRecording(lost.id, file);
      saveVoiceRecording(stashed.id, file);
    }
    expect(await readVoiceRecording(held)).not.toBeNull();
    expect(await readVoiceRecording(lost)).not.toBeNull();
    localStorage.setItem(
      COMPOSER_DRAFT_STORAGE_KEY,
      JSON.stringify({
        version: useComposerDraftStore.persist.getOptions().version,
        state: {
          draftsByThreadKey: { other: { prompt: "audio", attachments: [], files: [held] } },
          draftThreadsByThreadKey: {},
          logicalProjectDraftThreadKeyByLogicalProjectKey: {},
        },
      }),
    );
    localStorage.setItem(
      PROMPT_STASH_STORAGE_KEY,
      JSON.stringify({
        state: {
          entries: [
            {
              id: "other-tab-stash",
              createdAt: "2026-01-01T00:00:00.000Z",
              prompt: "Listen",
              attachments: [],
              droppedImageNames: [],
              files: [{ ...stashed, attachmentId: "pending-wav", environmentId: "env" }],
            },
          ],
        },
      }),
    );
    saveVoiceRecording("new-wav", file);
    await vi.waitFor(async () => expect(await readVoiceRecording(lost)).toBeNull());
    expect(await readVoiceRecording(held)).not.toBeNull();
    expect(await readVoiceRecording(stashed)).not.toBeNull();
  } finally {
    if (oldStash === null) localStorage.removeItem(PROMPT_STASH_STORAGE_KEY);
    else localStorage.setItem(PROMPT_STASH_STORAGE_KEY, oldStash);
    if (previous === null) localStorage.removeItem(COMPOSER_DRAFT_STORAGE_KEY);
    else localStorage.setItem(COMPOSER_DRAFT_STORAGE_KEY, previous);
    for (const id of [held.id, lost.id, stashed.id, "new-wav"]) forgetVoiceRecording(id);
  }
});
