import {
  CommandId,
  type OrchestrationV2InboxStatus,
  type ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import { sanitizeLinkedPrompt } from "@t3tools/shared/promptLinks";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as ThreadManagement from "./ThreadManagementService.ts";

const Line = TrimmedNonEmptyString.check(Schema.isMaxLength(200));
const MAX_LINES = 5;

/** What an agent passes. `hours` rather than a time: models often get the current time wrong. */
export const ThreadInboxStatusInput = Schema.Struct({
  asks: Schema.Array(Line).check(Schema.isMaxLength(MAX_LINES)).annotate({
    description:
      "What the user must answer, decide or do before work can go on. One each, clear without opening the thread. Leave out what an open question prompt, secret card or approval already asks. Their next message clears these.",
  }),
  waitingFor: Schema.Array(
    Schema.Struct({
      what: Line.annotate({
        description: 'Completes "Waiting for: …", such as "the import fix from Billing cleanup".',
      }),
      hours: Schema.Finite.check(Schema.isBetween({ minimum: 0.1, maximum: 336 })).annotate({
        description: "Latest you expect it, in hours. Then the row says overdue.",
      }),
    }),
  )
    .check(Schema.isMaxLength(MAX_LINES))
    .annotate({
      description:
        "What has to happen before you carry on by yourself. Leave out subagents, background tasks and watched pull requests: the row shows those.",
    }),
  followUps: Schema.Array(Line).check(Schema.isMaxLength(MAX_LINES)).annotate({
    description:
      "Optional next steps, one each: work you recommend, or what the user can do any time, such as install an update. Not work that was asked for, nor mere ideas.",
  }),
});
export type ThreadInboxStatusInput = typeof ThreadInboxStatusInput.Type;

const clean = (line: string) => sanitizeLinkedPrompt(line).text.replace(/\s+/gu, " ").trim();
const cleanAll = (lines: ReadonlyArray<string>) => lines.map(clean).filter((line) => line !== "");

/**
 * Replaces what the thread's row in the inbox says it wants from the user or waits for. Returns the
 * lines the user took off the row since the last call, which the new ones leave out.
 */
export const setThreadInboxStatus = Effect.fn("ThreadInboxStatus.set")(function* (
  threadId: ThreadId,
  input: ThreadInboxStatusInput,
) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const now = yield* DateTime.now;
  const id = yield* SecureRandom.SecureRandom.pipe(Effect.flatMap((random) => random.uuidV4()));
  const status: Omit<OrchestrationV2InboxStatus, "askedAt"> = {
    asks: cleanAll(input.asks),
    waitingFor: input.waitingFor
      .map(({ what, hours }) => ({
        what: clean(what),
        until: DateTime.formatIso(DateTime.add(now, { milliseconds: hours * 3_600_000 })),
      }))
      .filter(({ what }) => what !== ""),
    followUps: cleanAll(input.followUps),
  };
  const { storedEvents } = yield* threads.dispatch({
    type: "thread.inbox-status.set",
    commandId: CommandId.make(`command:thread-inbox-status:${id}`),
    threadId,
    status,
  });
  return storedEvents.flatMap(({ event }) =>
    event.type === "thread.metadata-updated"
      ? (event.payload.dismissedInboxLines ?? []).map(({ text }) => text)
      : [],
  );
});
