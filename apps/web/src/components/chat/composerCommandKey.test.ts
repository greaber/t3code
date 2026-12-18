import { MessageId } from "@t3tools/contracts";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { describe, expect, it, vi } from "vite-plus/test";

import { DraftId } from "../../composerDraftStore";
import { makeStreamingTimelineFixture } from "../../test-fixtures";
import { composerCommandKeyHandler } from "./composerCommandKey";

function setup(prompt: string, composerRichTextEnabled: boolean) {
  const applyPromptReplacement = vi.fn(() => true);
  const submitComposer = vi.fn();
  const input: Parameters<typeof composerCommandKeyHandler>[0] = {
    keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
    getShortcutContext: () => ({
      terminalFocus: false,
      terminalOpen: false,
      previewFocus: false,
      previewOpen: false,
      isWeb: true,
      isDesktop: false,
    }),
    sendShortcut: "enter",
    composerRichTextEnabled,
    routeKind: "draft",
    phase: "ready",
    canSteer: true,
    followUpBehavior: "queue",
    isSoftwareKeyboardOpen: false,
    isLiteralPendingAnswer: false,
    pendingUserInputs: [],
    promptHistory: { entries: [], history: { historyCursor: null } },
    pendingRecallRef: { current: null },
    loadEarlierPromptHistory: async () => null,
    promptHistoryPositionRef: { current: null },
    composerDraftTarget: DraftId.make("draft"),
    promptRef: { current: prompt },
    composerImagesRef: { current: [] },
    composerFilesRef: { current: [] },
    composerTerminalContextsRef: { current: [] },
    composerPreviewAnnotations: [],
    composerReviewComments: [],
    composerEditorRef: {
      current: {
        focus: vi.fn(),
        focusAt: vi.fn(),
        focusAtEnd: vi.fn(),
        pasteAtCodeBlockEnd: () => false,
        readSelectionRange: () => ({ start: prompt.length, end: prompt.length }),
        captureAttachmentInsertion: () => undefined,
        requestCitationComment: vi.fn(),
        readSnapshot: () => ({
          value: prompt,
          cursor: prompt.length,
          expandedCursor: prompt.length,
          contextIds: [],
        }),
        isCaretOnVisualEdge: () => false,
      },
    },
    composerMenuItemsRef: { current: [] },
    activeComposerMenuItemRef: { current: null },
    setComposerDraftPrompt: vi.fn(),
    setComposerDraftThreadContexts: vi.fn(),
    setComposerDraftEnvironmentContexts: vi.fn(),
    setComposerCursor: vi.fn(),
    setComposerTrigger: vi.fn(),
    setComposerHighlightedItemId: vi.fn(),
    dismissComposerTrigger: vi.fn(),
    nudgeComposerMenuHighlight: vi.fn(),
    onSelectComposerItem: vi.fn(),
    resolveActiveComposerTrigger: () => ({ trigger: null }),
    readComposerSnapshot: () => ({ value: prompt }),
    applyPromptReplacement,
    submitComposer,
    promptSuggestion: null,
    dismissPromptSuggestion: vi.fn(),
  };
  return {
    input,
    onKey: composerCommandKeyHandler(input),
    applyPromptReplacement,
    submitComposer,
  };
}

function keyEvent(key: string, shiftKey: boolean) {
  return { key, shiftKey, ctrlKey: false, metaKey: false, altKey: false } as KeyboardEvent;
}

describe.each([false, true])("composer list keys (rich text: %s)", (richText) => {
  it.each([
    { prompt: "1. item", key: "Enter", shift: true },
    { prompt: "1. item", key: "Tab", shift: false },
    { prompt: "  1. item", key: "Tab", shift: true },
  ])("edits lists only in rich text for $key on $prompt", ({ prompt, key, shift }) => {
    const { onKey, applyPromptReplacement, submitComposer } = setup(prompt, richText);
    onKey(key, keyEvent(key, shift));
    expect(applyPromptReplacement).toHaveBeenCalledTimes(richText ? 1 : 0);
    expect(submitComposer).not.toHaveBeenCalled();
  });
});

describe("composer prompt history", () => {
  const createdAt = "2026-01-01T00:00:00Z";
  const entry = (text: string, createdBy: "agent" | "user") => ({
    kind: "message" as const,
    id: text,
    createdAt,
    message: {
      id: MessageId.make(text),
      text,
      createdBy,
      role: "user" as const,
      runId: null,
      streaming: false,
      createdAt,
      updatedAt: createdAt,
    },
  });

  it("keeps looking across agent-only pages and coalesces repeated Up presses", async () => {
    const { input } = setup("", true);
    input.composerEditorRef.current!.isCaretOnVisualEdge = () => true;
    const applied = Promise.withResolvers<string>();
    const loadEarlierPromptHistory = vi
      .fn<typeof input.loadEarlierPromptHistory>()
      .mockResolvedValueOnce({
        entries: [entry("update", "agent")],
        history: { historyCursor: "second" },
      })
      .mockResolvedValueOnce({
        entries: [entry("my prompt", "user"), entry("update", "agent")],
        history: { historyCursor: null },
      });
    const onKey = composerCommandKeyHandler({
      ...input,
      promptHistory: { entries: [], history: { historyCursor: "first" } },
      loadEarlierPromptHistory,
      setComposerDraftPrompt: (_, prompt) => applied.resolve(prompt),
    });
    expect(onKey("ArrowUp", keyEvent("ArrowUp", false))).toBe(true);
    onKey("ArrowUp", keyEvent("ArrowUp", false));
    expect(await applied.promise).toBe("my prompt");
    expect(loadEarlierPromptHistory).toHaveBeenCalledTimes(2);
  });

  it("fills a gap before recalling a prompt from an older search result", async () => {
    const { input } = setup("", true);
    input.composerEditorRef.current!.isCaretOnVisualEdge = () => true;
    const applied = Promise.withResolvers<string>();
    const older = {
      ...entry("old prompt", "user"),
      projectedItem: makeStreamingTimelineFixture().visibleTurnItems[0]!,
    };
    const loadEarlierPromptHistory = vi
      .fn<typeof input.loadEarlierPromptHistory>()
      .mockResolvedValue({
        entries: [older, entry("latest prompt", "user")],
        history: { historyCursor: null },
      });
    const onKey = composerCommandKeyHandler({
      ...input,
      promptHistory: {
        entries: [older],
        history: {
          historyCursor: "before-search-result",
          gaps: [{ ordinal: 7, afterOrdinal: 1, seamItemId: "seam", cursor: "gap" }],
        },
      },
      loadEarlierPromptHistory,
      setComposerDraftPrompt: (_, prompt) => applied.resolve(prompt),
    });
    expect(onKey("ArrowUp", keyEvent("ArrowUp", false))).toBe(true);
    expect(await applied.promise).toBe("latest prompt");
    expect(loadEarlierPromptHistory).toHaveBeenCalledWith("seam", expect.any(AbortSignal));
  });

  it.each(["moving the caret", "switching input mode"])(
    "keeps the recalled prompt after %s while an earlier page loads",
    async (action) => {
      const { input } = setup("", true);
      const editor = input.composerEditorRef.current!;
      editor.isCaretOnVisualEdge = () => true;
      let cursor = 0;
      editor.readSelectionRange = () => ({ start: cursor, end: cursor });
      const latest = entry("my prompt", "user");
      const older =
        Promise.withResolvers<Awaited<ReturnType<typeof input.loadEarlierPromptHistory>>>();
      const onKey = composerCommandKeyHandler({
        ...input,
        promptHistory: { entries: [latest], history: { historyCursor: "first" } },
        loadEarlierPromptHistory: () => older.promise,
      });
      expect(onKey("ArrowUp", keyEvent("ArrowUp", false))).toBe(true);
      cursor = input.promptRef.current.length;
      expect(onKey("ArrowUp", keyEvent("ArrowUp", false))).toBe(true);
      if (action === "moving the caret") cursor--;
      else input.pendingRecallRef.current!.abort();
      older.resolve({
        entries: [entry("older", "user"), latest],
        history: { historyCursor: null },
      });
      await older.promise;
      expect(input.promptRef.current).toBe("my prompt");
    },
  );

  it("leaves a new draft alone when earlier prompts arrive", async () => {
    const { input } = setup("", true);
    input.composerEditorRef.current!.isCaretOnVisualEdge = () => true;
    const older =
      Promise.withResolvers<Awaited<ReturnType<typeof input.loadEarlierPromptHistory>>>();
    const onKey = composerCommandKeyHandler({
      ...input,
      promptHistory: { entries: [], history: { historyCursor: "first" } },
      loadEarlierPromptHistory: () => older.promise,
    });
    expect(onKey("ArrowUp", keyEvent("ArrowUp", false))).toBe(true);
    input.promptRef.current = "a new draft";
    older.resolve({ entries: [entry("my prompt", "user")], history: { historyCursor: null } });
    await older.promise;
    expect(input.promptRef.current).toBe("a new draft");
  });
});
