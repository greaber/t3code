import {
  CommandId,
  isProviderNativeSubagentThread,
  type OrchestrationV2ThreadSuggestion,
  type OrchestrationV2ThreadSuggestionInput,
  ThreadId,
} from "@t3tools/contracts";
import { SKILL_MENTION_PATTERN } from "@t3tools/shared/composerInlineTokens";
import { sanitizeLinkedPrompt } from "@t3tools/shared/promptLinks";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as ThreadManagement from "./ThreadManagementService.ts";

const MAX_HEADLINE_LENGTH = 120;
const MAX_REASON_LENGTH = 500;
const MAX_RECOMMENDATION_LENGTH = 300;
const MAX_LABEL_LENGTH = 40;
const MAX_TEXT_LENGTH = 4_000;

export class ThreadSuggestionRefusedError extends Schema.TaggedError<ThreadSuggestionRefusedError>()(
  "ThreadSuggestionRefusedError",
  { reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}

const refused = (field: string, problem: string) =>
  Result.fail(
    new ThreadSuggestionRefusedError({ reason: `The suggestion's ${field} ${problem}.` }),
  );

class ThreadSuggestionThreadNotFoundError extends Schema.TaggedError<ThreadSuggestionThreadNotFoundError>()(
  "ThreadSuggestionThreadNotFoundError",
  { threadId: ThreadId },
) {
  override get message(): string {
    return `Thread ${this.threadId} was not found.`;
  }
}

type SuggestionContent = Omit<OrchestrationV2ThreadSuggestion, "id" | "createdAt">;

function checkText(
  field: string,
  raw: string,
  maxLength: number,
  singleLine: boolean,
): Result.Result<string, ThreadSuggestionRefusedError> {
  const { text, hiddenCharacters } = sanitizeLinkedPrompt(raw);
  const problem =
    hiddenCharacters > 0
      ? "has hidden characters"
      : text === ""
        ? "is empty"
        : text.length > maxLength
          ? `is longer than ${maxLength} characters`
          : singleLine && text.includes("\n")
            ? "has a line break"
            : null;
  return problem === null ? Result.succeed(text) : refused(field, problem);
}

/** The composer would run these or attach something to them, so the card would not show what goes. */
function draftProblem(text: string, quoted = false): string | null {
  if (!quoted && text.startsWith("/")) return 'starts with "/", which runs a command';
  if (text.search(SKILL_MENTION_PATTERN) !== -1) return "mentions a skill";
  return /t3-(?:citation|context):/i.test(text) ? "has a citation or context link" : null;
}

/** Clients show and send a stored suggestion as it is, so everything they would refuse is refused here. */
export const checkThreadSuggestion = (
  input: OrchestrationV2ThreadSuggestionInput,
): Result.Result<SuggestionContent, ThreadSuggestionRefusedError> =>
  Result.gen(function* () {
    const headline = yield* checkText("headline", input.headline, MAX_HEADLINE_LENGTH, true);
    const reason = yield* checkText("reason", input.reason, MAX_REASON_LENGTH, false);
    const recommendation =
      input.recommendation === undefined
        ? undefined
        : yield* checkText(
            "recommendation",
            input.recommendation,
            MAX_RECOMMENDATION_LENGTH,
            false,
          );
    const drafts: Array<SuggestionContent["drafts"][number]> = [];
    for (const [index, draft] of input.drafts.entries()) {
      const label = yield* checkText(
        `draft ${index + 1} label`,
        draft.label,
        MAX_LABEL_LENGTH,
        true,
      );
      const field = `draft ${index + 1} text`;
      const text = yield* checkText(field, draft.text, MAX_TEXT_LENGTH, false);
      const problem = draftProblem(text);
      if (problem !== null) return yield* refused(field, problem);
      drafts.push({ label, text });
    }
    if (drafts.length === 2 && drafts[0]?.label === drafts[1]?.label) {
      return yield* refused("drafts", "have the same label");
    }
    const recommendedDraft = input.recommendedDraft?.trim();
    if (
      recommendedDraft !== undefined &&
      !drafts.some((draft) => draft.label === recommendedDraft)
    ) {
      return yield* refused("recommendedDraft", "is not the label of one of its drafts");
    }
    const isRecommended = (draft: { readonly label: string }) => draft.label === recommendedDraft;
    if (input.watcherThreadId !== undefined) {
      const problem = draftProblem([headline, reason, recommendation].join("\n"), true);
      if (problem !== null) return yield* refused("discussion text", problem);
    }
    return {
      ...(input.watcherThreadId === undefined ? {} : { watcherThreadId: input.watcherThreadId }),
      headline,
      reason,
      ...(recommendation === undefined ? {} : { recommendation }),
      // First here, so every client lists the drafts alike and their message ids agree.
      drafts: [...drafts.filter(isRecommended), ...drafts.filter((draft) => !isRecommended(draft))],
      ...(recommendedDraft === undefined ? {} : { recommendedDraft }),
      order: input.order,
    };
  });

/** Replaces the thread's suggestion, or removes it for `null`. */
export const setThreadSuggestion = Effect.fn("ThreadSuggestion.set")(function* (
  threadId: ThreadId,
  input: OrchestrationV2ThreadSuggestionInput | null,
) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const content = input === null ? null : yield* Effect.fromResult(checkThreadSuggestion(input));
  if (content?.watcherThreadId !== undefined) {
    const watcher = yield* threads.getThreadShell(content.watcherThreadId);
    if (
      watcher === null ||
      watcher.archivedAt !== null ||
      watcher.id === threadId ||
      isProviderNativeSubagentThread(watcher) ||
      watcher.handoff?.state === "departing" ||
      watcher.handoff?.state === "departed"
    ) {
      return yield* new ThreadSuggestionRefusedError({
        reason: "Choose a different thread on this server that can receive messages.",
      });
    }
  }
  const id = yield* SecureRandom.SecureRandom.pipe(Effect.flatMap((random) => random.uuidV4()));
  yield* threads
    .dispatch({
      type: "thread.suggestion.set",
      commandId: CommandId.make(`command:thread-suggestion:${id}`),
      threadId,
      suggestion:
        content === null
          ? null
          : { id, ...content, createdAt: DateTime.formatIso(yield* DateTime.now) },
    })
    .pipe(
      Effect.catchTags({
        // The orchestrator writes a refusal as a sentence; any other cause is a failure.
        OrchestratorDispatchError: (error) =>
          Effect.fail(
            typeof error.cause === "string"
              ? new ThreadSuggestionRefusedError({ reason: error.cause })
              : error,
          ),
        OrchestratorThreadMovedError: (error) =>
          Effect.fail(new ThreadSuggestionRefusedError({ reason: error.message })),
        OrchestratorProjectionError: (error) =>
          Effect.fail(
            Predicate.isTagged(error.cause, "ProjectionStoreThreadNotFoundError")
              ? new ThreadSuggestionThreadNotFoundError({ threadId })
              : error,
          ),
      }),
    );
});
