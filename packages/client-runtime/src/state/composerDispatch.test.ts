import { expect, it } from "vite-plus/test";

import {
  audioBlocksSteering,
  compactionBlocksSteering,
  composerRunsDraftLocally,
  resolveComposerDispatchMode,
} from "./composerDispatch.ts";

it("queues a recording or WAV for the next model on the same Codex instance", () => {
  const running = { instanceId: "codex", model: "text-only" };
  const selection = { instanceId: "codex", model: "astra" };
  const input = {
    runs: [{ id: "run", modelSelection: running }],
    activeRunId: "run",
    selection,
    files: [{ name: "note.WAV" }],
    recording: false,
  };
  const switchingAwayFromAstra = {
    ...input,
    runs: [{ id: "run", modelSelection: selection }],
    selection: running,
  };
  for (const draft of [input, { ...input, files: [], recording: true }, switchingAwayFromAstra]) {
    expect(
      resolveComposerDispatchMode({
        running: true,
        alternateModifier: false,
        canSteer: !audioBlocksSteering(draft),
      }),
    ).toBe("queue");
  }
  expect(audioBlocksSteering({ ...input, activeRunId: undefined })).toBe(true);
  expect(audioBlocksSteering({ ...input, runs: [{ id: "run", modelSelection: selection }] })).toBe(
    false,
  );
  expect(audioBlocksSteering({ ...input, files: [{ name: "note.txt" }] })).toBe(false);
});

it("blocks steering for explicit compaction, and for automatic compaction unless the provider takes steers then", () => {
  const during = (
    text: string | undefined,
    attachments: ReadonlyArray<unknown> = [],
    steersDuringCompaction = true,
  ) =>
    compactionBlocksSteering({
      compactCommandIsActive: false,
      compactionRunning: true,
      steersDuringCompaction,
      run: { userMessageId: "user" },
      messages: [
        ...(text === undefined ? [] : [{ id: "user", text, attachments }]),
        { id: "later", text: "/compact" },
      ],
    });

  for (const text of ["/compact", "  /COMPACT  ", "/compact keep the debugging notes"]) {
    expect(during(text)).toBe(true);
  }
  for (const text of ["Read the code", "/compactify", "please /compact", undefined]) {
    expect(during(text)).toBe(false);
  }
  expect(during("/compact", [{}])).toBe(false);
  expect(during("Read the code", [], false)).toBe(true);

  expect(
    compactionBlocksSteering({
      compactCommandIsActive: true,
      compactionRunning: false,
      steersDuringCompaction: true,
      run: undefined,
      messages: undefined,
    }),
  ).toBe(true);
  expect(
    compactionBlocksSteering({
      compactCommandIsActive: false,
      compactionRunning: false,
      steersDuringCompaction: false,
      run: { userMessageId: "user" },
      messages: [{ id: "user", text: "/compact" }],
    }),
  ).toBe(false);
});

it("treats only the commands the composer runs itself as local", () => {
  const none = {
    holdsOnlyText: true,
    sideChat: false,
    usageLimits: false,
    codexFeedback: false,
    freshSession: false,
  };
  const all = {
    ...none,
    sideChat: true,
    usageLimits: true,
    codexFeedback: true,
    freshSession: true,
  };
  for (const text of ["/btw why?", "/usage-limits", "/feedback slow", "/clear"]) {
    expect(composerRunsDraftLocally({ ...all, text })).toBe(true);
    expect(composerRunsDraftLocally({ ...none, text })).toBe(false);
  }
  expect(composerRunsDraftLocally({ ...all, text: "fix the bug" })).toBe(false);
  expect(composerRunsDraftLocally({ ...all, holdsOnlyText: false, text: "/clear" })).toBe(false);
  expect(composerRunsDraftLocally({ ...all, holdsOnlyText: false, text: "/side why?" })).toBe(true);
});
