import {
  type ChatFileAttachment,
  ChatAttachmentId,
  MessageId,
  type OrchestrationV2TurnItem,
  type OrchestrationV2UserInputQuestion,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { asyncAnswer, blockingAnswer, replyMessage } from "./questionAnswers";

type Card = Extract<OrchestrationV2TurnItem, { type: "user_input_request" }>;
type UserMessage = Extract<OrchestrationV2TurnItem, { type: "user_message" }>;

const at = DateTime.makeUnsafe("2026-09-04T12:00:00.000Z");
const base = {
  id: TurnItemId.make("item"),
  threadId: ThreadId.make("thread"),
  runId: null,
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 0,
  status: "completed" as const,
  title: null,
  startedAt: at,
  completedAt: at,
  updatedAt: at,
};
const question = (id: string): OrchestrationV2UserInputQuestion => ({
  id,
  header: id,
  question: `${id}?`,
  options: [{ label: "Postgres", description: "Postgres", value: "pg" }],
});
const file = (name: string): ChatFileAttachment => ({
  type: "file",
  id: ChatAttachmentId.make(name.replace(/\W/g, "-")),
  name,
  mimeType: "text/plain",
  sizeBytes: 1,
});
const card = (
  answers: Readonly<Record<string, unknown>>,
  attachmentsByQuestionId: Readonly<Record<string, ReadonlyArray<ChatFileAttachment>>> = {},
): Card => ({
  ...base,
  type: "user_input_request",
  requestId: RuntimeRequestId.make("request"),
  questions: Object.keys({ ...answers, ...attachmentsByQuestionId }).map(question),
  questionAnswer: { requestId: "request", answers, attachmentsByQuestionId },
});
const sent = (text: string, attachments: ReadonlyArray<ChatFileAttachment> = []): UserMessage => ({
  ...base,
  type: "user_message",
  messageId: MessageId.make("async-answer:request"),
  inputIntent: "steer",
  text,
  createdBy: "user",
  creationSource: "server",
  attachments,
});

// Shape the web client submits for an answer holding a review-comment chip.
const withReviewComment = [
  "See my note: [Review comment: notes.md L2; ref=review-comment_c1]",
  "",
  '<t3_context version="1">',
  '<context kind="review-comment" id="review-comment_c1">',
  "file: notes.md",
  "</context>",
  "</t3_context>",
].join("\n");
const readableReviewComment = "See my note: [Review comment: notes.md L2]";
const OPEN_CODE = "Run this:\n\n```sh\nmake";

describe("blockingAnswer", () => {
  it("keeps each answer apart, with its own attachments and without the paths added for the agent", () => {
    const notes = file('no"tes.txt');
    const paper = file("paper.pdf");
    const replies = blockingAnswer(
      card(
        {
          code: OPEN_CODE,
          database: "pg",
          why: `${withReviewComment}\n\nAttached file "no\\"tes.txt": "/srv/a/no\\"tes.txt"`,
          paper:
            'Attached file "paper.pdf": "/srv/a/paper.pdf" (text extracted to: "/srv/a/paper.txt")',
        },
        { why: [notes], paper: [paper] },
      ),
    )?.replies;
    expect(replies).toEqual([
      { questions: ["code?"], text: OPEN_CODE, attachments: [], typed: true },
      { questions: ["database?"], text: "Postgres", attachments: [], typed: false },
      { questions: ["why?"], text: readableReviewComment, attachments: [notes], typed: true },
      { questions: ["paper?"], text: "", attachments: [paper], typed: false },
    ]);
  });

  it("strips only the lines added for the files that were attached", () => {
    const plan = file("plan.md");
    const line = 'Attached file "plan.md": "/srv/a/plan.md"';
    const typed = `Keep this line:\n\n${line}`;
    expect(
      blockingAnswer(
        card(
          { picked: `pg\n\n${line}`, several: ["pg", line], quoted: `${typed}\n\n${line}`, typed },
          { picked: [plan], several: [plan], quoted: [plan] },
        ),
      )?.replies.map(({ text, typed }) => ({ text, typed })),
    ).toEqual([
      { text: "Postgres", typed: false },
      { text: "Postgres", typed: false },
      { text: typed, typed: true },
      { text: typed, typed: true },
    ]);
  });

  it("has nothing to show for a card that was skipped", () => {
    expect(blockingAnswer(card({ why: "" }))).toBeNull();
  });
});

describe("asyncAnswer", () => {
  it("reads like a blocking answer once its card is loaded", () => {
    const notes = file("notes.txt");
    const message = sent(`1. ${OPEN_CODE}\n\n2. pg\n\n3. ${withReviewComment}\n\n4. [Attachment]`, [
      notes,
    ]);
    const loaded = card(
      { code: OPEN_CODE, database: "pg", why: withReviewComment },
      { file: [notes] },
    );
    expect(asyncAnswer(message, loaded)).toEqual({
      text: `1. ${OPEN_CODE}\n\n2. Postgres\n\n3. ${readableReviewComment}`,
      replies: [
        { questions: ["code?"], text: OPEN_CODE, attachments: [], typed: true },
        { questions: ["database?"], text: "Postgres", attachments: [], typed: false },
        { questions: ["why?"], text: readableReviewComment, attachments: [], typed: true },
        { questions: ["file?"], text: "", attachments: [notes], typed: false },
      ],
    });
    expect(asyncAnswer(message, undefined)).toEqual({
      text: `1. ${OPEN_CODE}\n\n2. pg\n\n3. ${readableReviewComment}`,
    });
  });

  it("keeps the other answers apart when an optional multi-select was left empty", () => {
    const answered = card({ databases: [], why: "Not yet" });
    const loaded: Card = {
      ...answered,
      questions: answered.questions.map((asked) => ({
        ...asked,
        multiSelect: asked.id === "databases",
      })),
    };
    const replies = [
      { questions: ["databases?"], text: "None selected", attachments: [], typed: false },
      { questions: ["why?"], text: "Not yet", attachments: [], typed: true },
    ];
    expect(asyncAnswer(sent("1. None selected\n\n2. Not yet"), loaded).replies).toEqual(replies);
    expect(blockingAnswer(loaded)?.replies).toEqual(replies);
  });

  it("draws attachments with the message's preview URLs", () => {
    const notes = file("notes.txt");
    const loaded = card({ why: "See the file" }, { why: [notes] });
    const [reply] = asyncAnswer(sent("See the file", [notes]), loaded).replies!;
    const previewed = { ...notes, previewUrl: "blob:notes" };
    const message = { ...blockingAnswer(loaded)!.message, attachments: [previewed] };
    expect(replyMessage(message, reply!).attachments).toEqual([previewed]);
  });

  it.each([
    "database? Postgres (option 1)",
    // Sent before the text said which question and option it was.
    "pg",
    "database?\npg",
  ])("shows the chosen option of an answer that was sent as %j", (text) => {
    expect(asyncAnswer(sent(text), card({ database: "pg" })).replies).toEqual([
      { questions: ["database?"], text: "Postgres", attachments: [], typed: false },
    ]);
  });

  it("shows an edited message as it was sent, not what the card recorded", () => {
    expect(asyncAnswer(sent("Neither, use files"), card({ database: "pg" })).replies).toEqual([
      { questions: ["database?"], text: "Neither, use files", attachments: [], typed: true },
    ]);
  });
});
