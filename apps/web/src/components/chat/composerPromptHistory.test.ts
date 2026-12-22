import {
  EnvironmentId,
  MessageId,
  type OrchestrationV2TurnItem,
  RuntimeRequestId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import {
  formatComposerContextReference,
  threadContextRecord,
} from "@t3tools/shared/composerContextReferences";
import { describe, expect, it } from "vite-plus/test";

import {
  buildComposerPromptHistoryEntries,
  recallableComposerPrompt,
  stepComposerPromptHistory,
  stepInPromptHistoryWindow,
  type ComposerPromptHistoryPosition,
  type ComposerPromptHistoryWindow,
} from "./composerPromptHistory";
import { environmentContextRecord } from "../../lib/composerContextRecords";
import { deriveTimelineEntriesFromVisibleTurnItems } from "../../session-logic";

const entries = buildComposerPromptHistoryEntries([
  { id: "m1", role: "user", text: "first" },
  { id: "a1", role: "assistant", text: "reply" },
  { id: "m2", role: "user", text: "second" },
  { id: "m3", role: "user", text: "third" },
]);

function backward(position: ComposerPromptHistoryPosition | null, currentPrompt: string) {
  return stepComposerPromptHistory({ direction: "backward", entries, position, currentPrompt });
}

function forward(position: ComposerPromptHistoryPosition | null, currentPrompt: string) {
  return stepComposerPromptHistory({ direction: "forward", entries, position, currentPrompt });
}

describe("recallableComposerPrompt", () => {
  it.each([
    "Render <preview_annotation>",
    "Render\n<preview_annotation>\nhere",
    "Render &lt;preview_annotation&gt;",
  ])("strips an annotation whose comment contains a literal opening tag: %s", (comment) => {
    expect(
      recallableComposerPrompt(
        `Prompt\n<preview_annotation>\nComment: ${comment}\n</preview_annotation>`,
      ),
    ).toBe("Prompt");
  });

  it("preserves a malformed annotation containing a nested opening tag", () => {
    const text =
      "Prompt\n<preview_annotation>\nouter literal\n<preview_annotation>\ninner\n</preview_annotation>";
    expect(recallableComposerPrompt(text)).toBe(text);
  });
  it("does not strip a terminal label embedded in ordinary prose", () => {
    expect(
      recallableComposerPrompt(
        "email@build:7\n<terminal_context>\n- Build line 7:\n  output\n</terminal_context>",
      ),
    ).toBe("email@build:7");
  });
  it("strips legacy send-time context blocks and the ultrathink prefix", () => {
    const sent =
      "Ultrathink:\nInvestigate this\n\n<terminal_context>\n- Terminal 1 lines 12-13:\n  12 | git status\n  13 | On branch main\n</terminal_context>\n\n<element_context>\n- <button>:\n  url: https://example.com\n</element_context>";
    expect(recallableComposerPrompt(sent)).toBe("Investigate this");
  });

  it.each([
    ["Look at @terminal-1:4 please", "Look at please"],
    [
      "@terminal-1:4 typed twice: @terminal-1:4\n    indented  code",
      "typed twice: @terminal-1:4\n    indented  code",
    ],
    [
      "see @terminal-1:40 and @terminal-1:4-12 then @terminal-1:4",
      "see @terminal-1:40 and @terminal-1:4-12 then",
    ],
  ])("removes only the matching legacy terminal label from %s", (typed, expected) => {
    const sent =
      typed + "\n\n<terminal_context>\n- Terminal 1 line 4:\n  4 | ls\n</terminal_context>";
    expect(recallableComposerPrompt(sent)).toBe(expected);
  });

  it("strips only review comments appended at the end", () => {
    const block = '<review_comment filePath="src/app.ts">Keep this configurable.</review_comment>';
    expect(recallableComposerPrompt("Please update this.\n\n" + block)).toBe("Please update this.");
    const midPrompt = "Before\n\n" + block + "\n\nAfter";
    expect(recallableComposerPrompt(midPrompt)).toBe(midPrompt);
    expect(recallableComposerPrompt(midPrompt + "\n\n" + block)).toBe(midPrompt);
  });

  it("removes canonical references without restoring dangling chips", () => {
    const sent =
      "Look at [Terminal](t3-context://v1/terminal/term-1) please\n    indented  code\n![image](t3-context://v1/image/img-1)";
    expect(recallableComposerPrompt(sent)).toBe("Look at please\n    indented  code");
    expect(recallableComposerPrompt("![image](t3-context://v1/image/img-1)")).toBe("");
  });
});

describe("buildComposerPromptHistoryEntries", () => {
  it("collapses consecutive duplicates onto the newest message id", () => {
    const collapsed = buildComposerPromptHistoryEntries([
      { id: "m1", role: "user", text: "same" },
      { id: "m2", role: "user", text: "same" },
      { id: "m3", role: "user", text: "other" },
      { id: "m4", role: "user", text: "same" },
    ]);
    expect(collapsed.map(({ id, prompt }) => ({ id, prompt }))).toEqual([
      { id: "m2", prompt: "same" },
      { id: "m3", prompt: "other" },
      { id: "m4", prompt: "same" },
    ]);
  });

  it("keeps thread and machine mentions with the records the draft needs to resolve them", () => {
    const environmentId = EnvironmentId.make("env-1");
    const thread = threadContextRecord(
      { environmentId, threadId: ThreadId.make("thread-1") },
      "Correct invoice charge categories",
    );
    const unmentioned = threadContextRecord(
      { environmentId, threadId: ThreadId.make("thread-2") },
      "Removed before send",
    );
    const machine = environmentContextRecord(environmentId, "Build box");
    const threadChip = formatComposerContextReference(thread);
    const machineChip = formatComposerContextReference(machine);
    const [entry] = buildComposerPromptHistoryEntries([
      {
        id: "m1",
        role: "user",
        text: `Agent in ${threadChip} finished on ${machineChip}. See [Gone](t3-context://v1/thread/gone) ![shot](t3-context://v1/image/img-1)`,
        context: { version: 1, records: [thread, unmentioned, machine] },
      },
    ]);
    expect(entry).toEqual({
      id: "m1",
      prompt: `Agent in ${threadChip} finished on ${machineChip}. See`,
      mentions: { threadContexts: [thread], environmentContexts: [machine] },
    });
    const recalled = stepComposerPromptHistory({
      direction: "backward",
      entries: [entry!],
      position: null,
      currentPrompt: "",
    });
    expect(recalled?.mentions).toEqual({
      threadContexts: [thread],
      environmentContexts: [machine],
    });
  });

  it("skips messages sent by automations, agents, and T3 Code", () => {
    const typed = buildComposerPromptHistoryEntries([
      { id: "m1", role: "user", text: "typed" },
      { id: "m2", role: "user", text: "scheduled", scheduledTaskId: ScheduledTaskId.make("task") },
      {
        id: "scheduled-task-message:task:1:scheduled",
        role: "user",
        text: "[Triggered by schedule task: Daily]\n\nlegacy scheduled",
      },
      { id: "m3", role: "user", text: "from agent", createdBy: "agent", creationSource: "mcp" },
      { id: "m4", role: "user", text: "from server", createdBy: "agent", creationSource: "server" },
    ]);
    expect(typed.map((entry) => entry.id)).toEqual(["m1"]);
  });
});

describe("stepComposerPromptHistory", () => {
  it("walks back from the newest entry", () => {
    const first = backward(null, "");
    expect(first).toMatchObject({
      position: { entryId: "m3", recalled: "third" },
      prompt: "third",
    });
    expect(backward(first!.position, "third")?.prompt).toBe("second");
  });

  it("walks forward and empties the composer past the newest entry", () => {
    const newer = forward({ entryId: "m2", recalled: "second" }, "second");
    expect(newer?.prompt).toBe("third");
    expect(forward(newer!.position, "third")).toEqual({
      position: null,
      prompt: "",
      mentions: { threadContexts: [], environmentContexts: [] },
    });
  });

  it("treats an edited recall as a fresh draft", () => {
    const position: ComposerPromptHistoryPosition = { entryId: "m3", recalled: "third" };
    expect(backward(position, "third edited")).toBeNull();
    expect(forward(position, "third edited")).toBeNull();
    expect(backward(position, "")?.position).toEqual({ entryId: "m3", recalled: "third" });
  });

  it("follows the entry by id when the list changes under it", () => {
    const grown = buildComposerPromptHistoryEntries([
      { id: "m0", role: "user", text: "zeroth" },
      { id: "m1", role: "user", text: "A" },
      { id: "m2", role: "user", text: "B" },
      { id: "m3", role: "user", text: "A" },
    ]);
    const older = stepComposerPromptHistory({
      direction: "backward",
      entries: grown,
      position: { entryId: "m1", recalled: "A" },
      currentPrompt: "A",
    });
    expect(older?.prompt).toBe("zeroth");
    const missing = stepComposerPromptHistory({
      direction: "forward",
      entries: grown,
      position: { entryId: "gone", recalled: "not sent" },
      currentPrompt: "not sent",
    });
    expect(missing).toBeNull();
  });

  it("falls back to matching text when a duplicate collapse retires the id", () => {
    const collapsed = buildComposerPromptHistoryEntries([
      { id: "m1", role: "user", text: "first" },
      { id: "m3", role: "user", text: "A" },
    ]);
    const step = stepComposerPromptHistory({
      direction: "backward",
      entries: collapsed,
      position: { entryId: "m2", recalled: "A" },
      currentPrompt: "A",
    });
    expect(step?.prompt).toBe("first");
  });
});

describe("stepInPromptHistoryWindow", () => {
  const threadId = ThreadId.make("thread");
  const at = (second: number) => DateTime.makeUnsafe(Date.UTC(2026, 8, 4, 12, 0, second));
  const base = (id: string, ordinal: number, startedAt: number, completedAt = startedAt) => ({
    id: TurnItemId.make(id),
    threadId,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    status: "completed" as const,
    title: null,
    startedAt: at(startedAt),
    completedAt: at(completedAt),
    updatedAt: at(completedAt),
  });
  const message = (
    id: string,
    ordinal: number,
    text: string,
    second = ordinal,
  ): OrchestrationV2TurnItem => ({
    ...base(id, ordinal, second),
    type: "user_message",
    messageId: MessageId.make(id),
    inputIntent: "steer",
    text,
    createdBy: "user",
    creationSource: "web",
    attachments: [],
  });
  const card = (
    id: string,
    ordinal: number,
    answers: Readonly<Record<string, string | ReadonlyArray<string>>>,
    options: { readonly answeredAt?: number; readonly responseMode?: "message" } = {},
  ): OrchestrationV2TurnItem => ({
    ...base(id, ordinal, ordinal, options.answeredAt),
    type: "user_input_request",
    requestId: RuntimeRequestId.make(id),
    ...(options.responseMode ? { responseMode: options.responseMode } : {}),
    questions: Object.keys(answers).map((questionId) => ({
      id: questionId,
      header: questionId,
      question: `${questionId}?`,
      options: [
        { label: "Warm", description: "Warm", value: "1" },
        { label: "Cold", description: "Cold" },
      ],
    })),
    questionAnswer: { requestId: id, answers, attachmentsByQuestionId: {} },
  });
  const entriesOf = (items: ReadonlyArray<OrchestrationV2TurnItem>) =>
    deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems: items.map((item, position) => ({
        position,
        visibility: "local",
        sourceThreadId: threadId,
        sourceItemId: item.id,
        item,
      })),
      optimisticMessages: [],
    });
  const recallAll = (source: ComposerPromptHistoryWindow) => {
    const recalled: string[] = [];
    let position: ComposerPromptHistoryPosition | null = null;
    for (;;) {
      const step = stepInPromptHistoryWindow(source, "backward", position, recalled.at(-1) ?? "");
      if (step === null || "cursor" in step) return recalled;
      recalled.push(step.prompt);
      position = step.position;
    }
  };

  it("recalls the messages the conversation shows, in the order they were sent", () => {
    const entries = entriesOf([
      message("first", 1, "first"),
      card(
        "blocking",
        2,
        { start: "Cold", why: "because of the cache", also: ["1", "Cold"], who: "the data team" },
        { answeredAt: 4 },
      ),
      message("while-asked", 3, "sent while the card was open"),
      card("async", 5, { how: "slowly", when: "1" }, { responseMode: "message" }),
      message("async-answer:async", 6, "1. slowly\n\n2. 1"),
      card("picked", 7, { start: "1" }),
      card("attached", 8, { file: 'Attached file "plan.md": "/srv/attachments/plan.md"' }),
      // Queued before anything else, but its turn started last.
      message("queued", 9, "queued"),
    ]);
    const messages = [{ id: MessageId.make("queued"), createdAt: at(0) }];
    expect(recallAll({ entries, messages, history: { historyCursor: null } })).toEqual([
      "1. slowly\n\n2. Warm",
      "the data team",
      "because of the cache",
      "sent while the card was open",
      "first",
      "queued",
    ]);
  });

  it("keeps its place when an older page brings the card of the recalled answer", () => {
    const answer = message("async-answer:async", 5, "1. slowly\n\n2. 1");
    const recent = { entries: entriesOf([answer]), history: { historyCursor: "older" } };
    const first = stepInPromptHistoryWindow(recent, "backward", null, "");
    if (first === null || "cursor" in first) throw new Error("Expected a recalled answer");
    expect(first.prompt).toBe("1. slowly\n\n2. 1");
    expect(stepInPromptHistoryWindow(recent, "backward", first.position, first.prompt)).toEqual({
      cursor: "older",
      gapSeamItemId: undefined,
    });

    const loaded = {
      entries: entriesOf([
        message("first", 1, "first"),
        card("async", 2, { how: "slowly", when: "1" }, { responseMode: "message" }),
        answer,
      ]),
      history: { historyCursor: null },
    };
    const older = stepInPromptHistoryWindow(loaded, "backward", first.position, first.prompt);
    if (older === null || "cursor" in older) throw new Error("Expected an older prompt");
    expect(older.prompt).toBe("first");
    expect(
      stepInPromptHistoryWindow(loaded, "forward", older.position, older.prompt),
    ).toMatchObject({
      position: { entryId: "async-answer:async" },
      prompt: "1. slowly\n\n2. Warm",
    });
  });
});
