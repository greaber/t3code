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

import { asyncAnswer, blockingAnswer } from "./questionAnswers";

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

  it("shows an edited message as it was sent, not what the card recorded", () => {
    expect(asyncAnswer(sent("Neither, use files"), card({ database: "pg" })).replies).toEqual([
      { questions: ["database?"], text: "Neither, use files", attachments: [], typed: true },
    ]);
  });
});
