import {
  formatAsyncQuestions,
  type OrchestrationV2ThreadProjection,
  type OrchestratorMcpImportedMessage,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { AsyncAnswerHistory } from "../../orchestration-v2/asyncAnswer.ts";

export function conversationForImport(
  source: OrchestrationV2ThreadProjection["messages"],
  questions: OrchestrationV2ThreadProjection["turnItems"],
) {
  const answers = new AsyncAnswerHistory();
  for (const item of questions) answers.add(item);
  const messages: Array<OrchestratorMcpImportedMessage> = [];
  let bytes = 0;
  for (const message of source.toReversed()) {
    if (
      message.streaming ||
      message.notification !== undefined ||
      message.delegatedCompletion !== undefined ||
      message.text.trim() === ""
    )
      continue;
    const imported = {
      role: message.role === "user" ? ("user" as const) : ("assistant" as const),
      text: answers.message(message).text.slice(0, 200_000),
      createdAt: DateTime.formatIso(message.createdAt),
    };
    // The import only carries messages. Keep the question and its reply together at the cutoff.
    const card = answers.questions.get(message.id);
    const pair: OrchestratorMcpImportedMessage[] = [imported];
    if (
      card?.questionAnswer &&
      card.questions.length &&
      card.threadId === message.threadId &&
      message.role === "user" &&
      message.createdBy === "user" &&
      message.creationSource === "server"
    ) {
      pair.push({
        role: "assistant",
        text: formatAsyncQuestions(card.questions).slice(0, 200_000),
        createdAt: imported.createdAt,
      });
    }
    for (const row of pair) bytes += Buffer.byteLength(JSON.stringify(row)) + 1;
    if (messages.length + pair.length > 2_000 || bytes > 4 * 1024 * 1024) break;
    messages.push(...pair);
  }
  return messages.reverse();
}
