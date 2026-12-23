import {
  formatAsyncAnswer,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2TurnItem,
  type ProviderUserInputAnswers,
} from "@t3tools/contracts";

export const asyncAnswerPrefix = "async-answer:";

type Question = Extract<OrchestrationV2TurnItem, { type: "user_input_request" }>;

/** Only the call that asked knows an option by its value. In a message, its label has to say it. */
export function withOptionLabels(
  questions: Question["questions"],
  answers: ProviderUserInputAnswers,
): ProviderUserInputAnswers {
  const optionsById = new Map(questions.map(({ id, options }) => [id, options]));
  return Object.fromEntries(
    Object.entries(answers).map(([id, answer]) => {
      const label = (value: unknown) =>
        optionsById.get(id)?.find((option) => option.value === value)?.label ?? value;
      return [id, Array.isArray(answer) ? answer.map(label) : label(answer)];
    }),
  );
}

/** Older servers copied the question into the reply. Never guess from a newline or strip an edit. */
export class AsyncAnswerHistory {
  readonly questions = new Map<string, Question>();

  add(item: OrchestrationV2TurnItem) {
    if (
      item.type === "user_input_request" &&
      (item.status === "waiting" || item.questionAnswer?.requestId === item.requestId)
    ) {
      this.questions.set(asyncAnswerPrefix + item.requestId, item);
    }
  }

  message<
    T extends
      | OrchestrationV2ConversationMessage
      | Extract<OrchestrationV2TurnItem, { type: "user_message" }>,
  >(item: T): T {
    const question = this.questions.get("messageId" in item ? item.messageId : item.id);
    const answer = question?.questionAnswer;
    if (
      !answer ||
      question.threadId !== item.threadId ||
      item.creationSource !== "server" ||
      item.createdBy !== "user"
    )
      return item;
    const formatted = formatAsyncAnswer(
      question.questions,
      answer.answers,
      answer.attachmentsByQuestionId,
    );
    return !("error" in formatted) && formatted.legacyText === item.text
      ? { ...item, text: formatted.text }
      : item;
  }

  turnItem(item: OrchestrationV2TurnItem): OrchestrationV2TurnItem {
    if (
      item.type === "user_input_request" &&
      !item.responseMode &&
      this.questions.get(asyncAnswerPrefix + item.requestId)?.id === item.id
    )
      return { ...item, responseMode: "message" };
    return item.type === "user_message" ? this.message(item) : item;
  }
}
