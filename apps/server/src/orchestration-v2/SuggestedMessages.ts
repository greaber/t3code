import {
  CommandId,
  isProviderNativeSubagentThread,
  MessageId,
  type OrchestrationV2SendSuggestedMessageInput,
  type OrchestrationV2SendSuggestedMessageResult,
  type OrchestrationV2SuggestedMessage,
  type OrchestrationV2SuggestedMessageProblem,
  type OrchestrationV2ThreadProjection,
  type ThreadId,
} from "@t3tools/contracts";
import { PROMPT_LINK_MAX_PROMPT_LENGTH, stripHiddenCharacters } from "@t3tools/shared/promptLinks";
import { parseSuggestedMessages } from "@t3tools/shared/suggestedMessages";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { userFacingDispatchErrorMessage } from "./UserFacingErrors.ts";

type Sent = NonNullable<OrchestrationV2SuggestedMessage["sent"]>;

const sentMessageId = (sourceMessageId: MessageId, suggestionId: string) =>
  MessageId.make(`suggested-message:${sourceMessageId}:${suggestionId}`);

function threadProblem(
  thread: OrchestrationV2ThreadProjection["thread"],
): OrchestrationV2SuggestedMessageProblem | null {
  if (thread.archivedAt !== null) return "archived";
  if (isProviderNativeSubagentThread(thread)) return "read-only";
  const handoff = thread.handoff?.state;
  return handoff === "departing" || handoff === "departed" ? "moved" : null;
}

/** The card shows plain text, so text that would reach the agent as something else is refused. */
function textProblem(text: string): OrchestrationV2SuggestedMessageProblem | null {
  if (text.length > PROMPT_LINK_MAX_PROMPT_LENGTH) return "too-long";
  if (text.trimStart().startsWith("/")) return "command";
  return /t3-(?:citation|context):/i.test(text) ? "context-link" : null;
}

/** What became of each message sent for a suggestion. Its row outlives a cancelled or undone run. */
const readSent = Effect.fn("SuggestedMessages.readSent")(function* (
  messageIds: ReadonlyArray<MessageId>,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{
    readonly id: MessageId;
    readonly text: string;
    readonly at: string;
    readonly state: Sent["state"];
  }>`
    SELECT message.message_id AS id, message.created_at AS at,
      json_extract(message.payload_json, '$.text') AS text,
      CASE
        WHEN run.status = 'queued' THEN 'waiting'
        WHEN run.status IS NULL OR run.status = 'rolled_back' OR (
          run.status = 'cancelled' AND json_extract(run.payload_json, '$.startedAt') IS NULL
        ) THEN 'gone'
        ELSE 'delivered'
      END AS state
    FROM orchestration_v2_projection_messages AS message
    LEFT JOIN orchestration_v2_projection_runs AS run ON run.run_id = message.run_id
    WHERE message.message_id IN ${sql.in(messageIds)}
  `;
  return new Map(rows.map(({ id, ...sent }): [MessageId, Sent] => [id, sent]));
});

export const readSuggestedMessages = Effect.fn("SuggestedMessages.read")(function* (
  sourceMessageId: MessageId,
) {
  const sql = yield* SqlClient.SqlClient;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const sources = yield* sql<{ readonly text: string }>`
    SELECT json_extract(payload_json, '$.text') AS text
    FROM orchestration_v2_projection_messages
    WHERE message_id = ${sourceMessageId} AND role = 'assistant' AND streaming = 0
  `;
  const blocks = parseSuggestedMessages(sources[0]?.text ?? "");
  if (blocks.length === 0) return [];
  const environmentId = yield* environment.getEnvironmentId;
  const targetIds = blocks.flatMap((block) =>
    block.environmentId === environmentId ? [block.threadId] : [],
  );
  const titles = yield* threads.getThreadTitles([...new Set(targetIds)]);
  const problems = new Map<ThreadId, OrchestrationV2SuggestedMessageProblem | null>();
  for (const threadId of Object.keys(titles) as ThreadId[]) {
    problems.set(threadId, threadProblem((yield* threads.getThreadRecords(threadId, [])).thread));
  }
  const sent = yield* readSent(blocks.map(({ id }) => sentMessageId(sourceMessageId, id)));
  return blocks.map((block): OrchestrationV2SuggestedMessage => {
    const here = block.environmentId === environmentId;
    return {
      id: block.id,
      label: block.label,
      text: block.text,
      hiddenCharacters: block.hiddenCharacters,
      threadId: block.threadId,
      title: here ? (titles[block.threadId] ?? null) : null,
      problem: !here
        ? "other-machine"
        : !problems.has(block.threadId)
          ? "missing"
          : (problems.get(block.threadId) ?? textProblem(block.text)),
      sent: sent.get(sentMessageId(sourceMessageId, block.id)) ?? null,
    };
  });
});

export const sendSuggestedMessage = Effect.fn("SuggestedMessages.send")(function* (
  input: OrchestrationV2SendSuggestedMessageInput,
): Effect.fn.Return<
  OrchestrationV2SendSuggestedMessageResult,
  Effect.Error<ReturnType<typeof readSuggestedMessages>>,
  Effect.Services<ReturnType<typeof readSuggestedMessages>>
> {
  const sql = yield* SqlClient.SqlClient;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const suggestion = (yield* readSuggestedMessages(input.messageId)).find(
    ({ id }) => id === input.suggestionId,
  );
  if (suggestion === undefined) {
    return { refused: { message: "This suggestion is no longer in the message." } };
  }
  if (suggestion.sent !== null) return { sent: suggestion.sent };
  const { text } = stripHiddenCharacters(input.text);
  const problem = suggestion.problem ?? textProblem(text);
  if (problem !== null) return { refused: problem };
  if (text.trim() === "") return { refused: { message: "The message is empty." } };

  const messageId = sentMessageId(input.messageId, input.suggestionId);
  // A recorded refusal answers its command id forever, so the count of them names the next one.
  // Callers that race get the same id, whose receipt lets one through.
  const [refusals] = yield* sql<{ readonly count: number }>`
    SELECT COUNT(*) AS count FROM orchestration_command_receipts
    WHERE command_id >= ${`${messageId}:`} AND command_id < ${`${messageId};`}
      AND status = 'rejected'
  `;
  const { thread } = yield* threads.getThreadRecords(suggestion.threadId, []);
  const result = yield* Effect.result(
    threads.sendToThread({
      projectId: thread.projectId,
      threadId: suggestion.threadId,
      commandId: CommandId.make(`${messageId}:${refusals?.count ?? 0}`),
      messageId,
      text,
      attachments: [],
      mode: "auto",
      createdBy: "user",
      creationSource: input.creationSource,
    }),
  );
  // The row decides, not the result: a failure can follow the commit, or lose to another caller.
  const sent = (yield* readSent([messageId])).get(messageId);
  if (sent !== undefined) return { sent };
  return {
    refused: {
      message:
        (Result.isFailure(result) ? userFacingDispatchErrorMessage(result.failure) : undefined) ??
        "The server could not send this message.",
    },
  };
});
