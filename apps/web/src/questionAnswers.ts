import {
  type ChatAttachment,
  formatAsyncAnswer,
  MessageId,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { composerContextProviderTextForDisplay } from "@t3tools/shared/composerContextReferences";
import * as DateTime from "effect/DateTime";

import type { ChatMessage } from "./types";

type QuestionCard = Extract<OrchestrationV2TurnItem, { type: "user_input_request" }>;
type SentAnswer = Pick<
  Extract<OrchestrationV2TurnItem, { type: "user_message" }>,
  "text" | "attachments"
>;

/** One bubble of an answer: what the agent asked and what the user said to it. */
export interface QuestionReply {
  readonly questions: ReadonlyArray<string>;
  readonly text: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  /** False when the user only picked offered options. */
  readonly typed: boolean;
}

export interface BlockingAnswer {
  readonly message: ChatMessage;
  readonly replies: ReadonlyArray<QuestionReply>;
}

interface AsyncAnswer {
  readonly text: string;
  /** Missing until the question card is loaded. */
  readonly replies?: ReadonlyArray<QuestionReply>;
}

const ASYNC_ANSWER_PREFIX = "async-answer:";

/** The user message that delivers an answer to an agent that kept working after asking. */
export function asyncAnswerMessageId(requestId: string): string {
  return ASYNC_ANSWER_PREFIX + requestId;
}

export function isAsyncAnswerMessageId(messageId: string): boolean {
  return messageId.startsWith(ASYNC_ANSWER_PREFIX);
}

export function findQuestionCard(
  messageId: string,
  rows: ReadonlyArray<{ readonly item: { readonly type: string } | QuestionCard }> | undefined,
): QuestionCard | undefined {
  for (const { item } of rows ?? []) {
    if (
      item.type === "user_input_request" &&
      "requestId" in item &&
      asyncAnswerMessageId(item.requestId) === messageId
    )
      return item;
  }
  return undefined;
}

const ATTACHMENT_PLACEHOLDER = /(?:^|\n\n)(?:\d+\. )?\[Attachment\](?=\n\n|$)/g;

/** An async answer as people read it, without the note that stands in for a bare attachment. */
function readableAsyncAnswer({ text, attachments }: SentAnswer): string {
  const readable = composerContextProviderTextForDisplay(text);
  return attachments.length > 0 ? readable.replace(ATTACHMENT_PLACEHOLDER, "").trim() : readable;
}

/** Drops the file paths the server ends a blocking answer with (its userInputAttachments.ts). */
function withoutAttachmentLines(value: string, attachments: ReadonlyArray<ChatAttachment>): string {
  const lines = value.split("\n");
  const added = lines.splice(-attachments.length, attachments.length);
  const isAdded =
    attachments.length > 0 &&
    attachments.every(({ type, name }, index) =>
      added[index]?.startsWith(`Attached ${type} ${JSON.stringify(name)}: "`),
    );
  // A blank line separates them from what the user wrote.
  return isAdded && !lines.pop() ? lines.join("\n") : value;
}

function answerValues(value: unknown): ReadonlyArray<string> {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(answerValues);
  return value !== null && typeof value === "object" && "answers" in value
    ? answerValues(value.answers)
    : [];
}

function cardReplies(card: QuestionCard) {
  return card.questions.flatMap((question, index) => {
    const answer = card.questionAnswer?.answers[question.id];
    const attachments = card.questionAnswer?.attachmentsByQuestionId[question.id] ?? [];
    const values = answerValues(answer).flatMap((submitted) => {
      const value = withoutAttachmentLines(submitted, attachments);
      const option = question.options.find(
        (candidate) => (candidate.value ?? candidate.label).trim() === value.trim(),
      );
      const text = option?.label ?? composerContextProviderTextForDisplay(value);
      return text.trim() === "" ? [] : [{ text, typed: option === undefined }];
    });
    if (question.multiSelect && !question.required && Array.isArray(answer) && !answer.length) {
      // oxlint-disable-next-line t3code/no-untranslated-copy -- the server sends these words for an async answer
      values.push({ text: "None selected", typed: false });
    }
    if (values.length === 0 && attachments.length === 0) return [];
    const reply: QuestionReply = {
      questions: [question.question],
      text: values.map((value) => value.text).join(", "),
      attachments,
      typed: values.some((value) => value.typed),
    };
    return [{ index, reply }];
  });
}

const blockingAnswers = new WeakMap<QuestionCard, BlockingAnswer | null>();

/** The answer to a card that held the agent up. Nothing else records it, so the card speaks for the user. */
export function blockingAnswer(card: QuestionCard): BlockingAnswer | null {
  const known = blockingAnswers.get(card);
  if (known !== undefined) return known;
  const replies = cardReplies(card).map(({ reply }) => reply);
  const answeredAt = DateTime.formatIso(card.completedAt ?? card.updatedAt);
  const answer: BlockingAnswer | null =
    replies.length === 0
      ? null
      : {
          message: {
            id: MessageId.make(card.id),
            role: "user",
            text: replies.flatMap(({ text }) => (text ? [text] : [])).join("\n\n"),
            attachments: replies.flatMap(({ attachments }) => attachments),
            runId: card.runId,
            streaming: false,
            createdAt: answeredAt,
            updatedAt: answeredAt,
          },
          replies,
        };
  blockingAnswers.set(card, answer);
  return answer;
}

/** Whether the message still says exactly what the card recorded, so its answers can be told apart. */
function sentAsRecorded(sentAnswer: SentAnswer, card: QuestionCard): boolean {
  const answer = card.questionAnswer;
  if (!answer) return false;
  const sent = formatAsyncAnswer(card.questions, answer.answers, answer.attachmentsByQuestionId);
  const attachmentIds = (attachments: ReadonlyArray<{ readonly id: string }>) =>
    attachments.map(({ id }) => id).join("\n");
  return (
    !("error" in sent) &&
    (sent.text === sentAnswer.text || sent.legacyText === sentAnswer.text) &&
    attachmentIds(Object.values(answer.attachmentsByQuestionId).flat()) ===
      attachmentIds(sentAnswer.attachments)
  );
}

const asyncAnswers = new WeakMap<
  SentAnswer,
  { readonly card: QuestionCard | undefined; readonly answer: AsyncAnswer }
>();

/** An answer sent as a message. The message is the source; the card adds the question and option labels. */
export function asyncAnswer(sentAnswer: SentAnswer, card: QuestionCard | undefined): AsyncAnswer {
  const known = asyncAnswers.get(sentAnswer);
  if (known && known.card === card) return known.answer;
  let answer: AsyncAnswer;
  if (card && sentAsRecorded(sentAnswer, card)) {
    const replies = cardReplies(card);
    answer = {
      text: replies
        .flatMap(({ index, reply }) => {
          if (!reply.text) return [];
          return [card.questions.length > 1 ? `${index + 1}. ${reply.text}` : reply.text];
        })
        .join("\n\n"),
      replies: replies.map(({ reply }) => reply),
    };
  } else {
    const text = readableAsyncAnswer(sentAnswer);
    answer = card
      ? {
          text,
          replies: [
            {
              questions: card.questions.map(({ question }) => question),
              text,
              attachments: sentAnswer.attachments,
              typed: true,
            },
          ],
        }
      : { text };
  }
  asyncAnswers.set(sentAnswer, { card, answer });
  return answer;
}

/** One reply of an answer as its own message. Only the message's attachments carry preview URLs. */
export function replyMessage(message: ChatMessage, reply: QuestionReply): ChatMessage {
  return {
    ...message,
    text: reply.text,
    attachments: reply.attachments.map(
      (attachment) => message.attachments?.find(({ id }) => id === attachment.id) ?? attachment,
    ),
  };
}
