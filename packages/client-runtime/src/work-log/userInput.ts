import {
  type OrchestrationV2TurnItem,
  type OrchestrationV2UserInputQuestion,
  type UserInputAttachmentAnswerPayload,
} from "@t3tools/contracts";
import { composerContextProviderTextForDisplay } from "@t3tools/shared/composerContextReferences";

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

type AnsweredQuestion = Pick<OrchestrationV2UserInputQuestion, "id" | "options">;

export function userInputRequestQuestions(
  item: OrchestrationV2TurnItem | undefined,
): ReadonlyArray<AnsweredQuestion> | undefined {
  return item?.type === "user_input_request" ? item.questions : undefined;
}

export function getQuestionAnswerText(
  value: unknown,
  question?: Pick<AnsweredQuestion, "options">,
): string {
  if (typeof value === "string") {
    // Options with an explicit value were submitted as that value, not their label.
    const option = question?.options.find((candidate) => candidate.value === value);
    // Answers holding context chips are stored in provider form.
    return option ? option.label : composerContextProviderTextForDisplay(value);
  }
  if (Array.isArray(value)) {
    return value
      .map((entry) => getQuestionAnswerText(entry, question))
      .filter(Boolean)
      .join(", ");
  }
  const nested = record(value);
  return nested ? getQuestionAnswerText(nested.answers, question) : "";
}

export type UserInputRequestItem = Extract<OrchestrationV2TurnItem, { type: "user_input_request" }>;

/** The user message that delivers an answer to an agent that kept working after asking. */
export function asyncAnswerMessageId(requestId: string): string {
  return `async-answer:${requestId}`;
}

/** The card's answers as one reply, numbered like a delivered async answer when it asked several. */
export function getQuestionReplyText(item: UserInputRequestItem): string {
  return item.questions
    .flatMap((question, index) => {
      const text = getQuestionAnswerText(item.questionAnswer?.answers[question.id], question);
      if (!text) return [];
      return [item.questions.length > 1 ? `${index + 1}. ${text}` : text];
    })
    .join("\n\n");
}

function answerValues(value: unknown): ReadonlyArray<string> {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(answerValues);
  const nested = record(value);
  return nested ? answerValues(nested.answers) : [];
}

/** The answers the user wrote themselves, without the options they picked. */
export function getTypedQuestionAnswers(
  item: UserInputRequestItem,
): ReadonlyArray<{ readonly questionId: string; readonly text: string }> {
  return item.questions.flatMap((question) => {
    const text = answerValues(item.questionAnswer?.answers[question.id])
      .filter(
        (value) =>
          !question.options.some(
            (option) => (option.value ?? option.label).trim() === value.trim(),
          ),
      )
      .map(composerContextProviderTextForDisplay)
      .join(", ");
    return text.trim() ? [{ questionId: question.id, text }] : [];
  });
}

export function getQuestionTextPreview(answer: UserInputAttachmentAnswerPayload): string {
  return Object.values(answer.questionTextById ?? {})
    .map((text) => text.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join(" · ");
}

export function getQuestionAnswerPreview(
  answer: UserInputAttachmentAnswerPayload,
  questions?: ReadonlyArray<AnsweredQuestion>,
): string {
  const answers = Object.entries(answer.answers)
    .map(([questionId, value]) =>
      getQuestionAnswerText(
        value,
        questions?.find((question) => question.id === questionId),
      ),
    )
    .filter(Boolean);
  const attachments = Object.values(answer.attachmentsByQuestionId)
    .flat()
    .map((attachment) => attachment.name);
  return (
    answers.length > 0
      ? answers.join(" · ")
      : attachments.length > 0
        ? attachments.join(", ")
        : Object.values(answer.questionTextById ?? {}).join(" · ")
  )
    .replace(/\s+/g, " ")
    .trim();
}

export function hasQuestionAnswer(answer: UserInputAttachmentAnswerPayload): boolean {
  return (
    Object.values(answer.answers).some((value) => getQuestionAnswerText(value)) ||
    Object.values(answer.attachmentsByQuestionId).some((attachments) => attachments.length > 0)
  );
}
