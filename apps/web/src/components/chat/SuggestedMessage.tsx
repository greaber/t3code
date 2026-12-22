import { useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  EnvironmentAuthorizationError,
  type EnvironmentId,
  type MessageId,
  type OrchestrationV2SuggestedMessage,
  type OrchestrationV2SuggestedMessageProblem,
} from "@t3tools/contracts";
import { PROMPT_LINK_MAX_PROMPT_LENGTH } from "@t3tools/shared/promptLinks";
import * as Schema from "effect/Schema";
import { msg, T, useGT, useLocale, useMessages, Var } from "gt-react";
import { CheckIcon, ClockIcon, SendIcon, TriangleAlertIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { useClientSettings } from "~/hooks/useSettings";
import { useConnectedEnvironmentIds, useEnvironmentIdentities } from "~/state/environments";
import { useServerConfigs } from "~/state/entities";
import { orchestrationEnvironment } from "~/state/orchestration";
import { useEnvironmentQuery } from "~/state/query";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import {
  readSuggestedMessageActivity,
  updateSuggestedMessageActivity,
  useSuggestedMessageActivity,
} from "~/suggestedMessageStore";
import { textDirection } from "~/textDirection";
import { formatDayAwareTimestamp } from "~/timestampFormat";

import { UnresolvedChip } from "../contextChipParts";
import { ThreadContextChip } from "../ThreadContextChip";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";
import { MessageCopyButton } from "./MessageCopyButton";

const isAuthorizationError = Schema.is(EnvironmentAuthorizationError);

const PROBLEM_COPY: Record<OrchestrationV2SuggestedMessageProblem, string> = {
  "other-machine": msg("This thread is on another machine."),
  missing: msg("This thread no longer exists."),
  archived: msg("This thread is archived. Unarchive it to send this."),
  moved: msg("This thread moved to another machine."),
  "read-only": msg("This thread belongs to a provider's own subagent and takes no messages."),
  command: msg("Text that starts with a slash can run a command, so it can't be sent from here."),
  "context-link": msg(
    "This has a T3 Code context link, which the agent would read differently, so it can't be sent from here.",
  ),
  "too-long": msg("This is longer than {max} characters, so it can't be sent from here."),
};

/** `fallback` is the code block, which stays when the server knows no such suggestion. */
export function SuggestedMessage({
  environmentId,
  sourceMessageId,
  suggestionId,
  fallback,
}: {
  readonly environmentId: EnvironmentId;
  readonly sourceMessageId: MessageId;
  readonly suggestionId: string;
  readonly fallback: ReactNode;
}) {
  const supported = useServerConfigs().get(environmentId)?.suggestedMessages === true;
  const query = useEnvironmentQuery(
    supported
      ? orchestrationEnvironment.suggestedMessages({
          environmentId,
          input: { messageId: sourceMessageId },
        })
      : null,
  );
  const suggestion = query.data?.find(({ id }) => id === suggestionId);
  return suggestion === undefined ? (
    fallback
  ) : (
    <SuggestedMessageCard
      environmentId={environmentId}
      sourceMessageId={sourceMessageId}
      suggestion={suggestion}
      readAt={query.dataUpdatedAt}
      refresh={query.refresh}
    />
  );
}

/** Its text, thread and state are the server's, which parsed them from the stored message. */
function SuggestedMessageCard({
  environmentId,
  sourceMessageId,
  suggestion,
  readAt,
  refresh,
}: {
  readonly environmentId: EnvironmentId;
  readonly sourceMessageId: MessageId;
  readonly suggestion: OrchestrationV2SuggestedMessage;
  readonly readAt: number;
  readonly refresh: () => void;
}) {
  const gt = useGT();
  const locale = useLocale();
  const messages = useMessages();
  const key = `${sourceMessageId}:${suggestion.id}`;
  const activity = useSuggestedMessageActivity(key);
  // Only a press on Edit takes focus, not a card that scrolls back into view with an edit in it.
  const [justOpened, setJustOpened] = useState(false);
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const connected = useConnectedEnvironmentIds().includes(environmentId);
  const allowed = useAtomValue(
    orchestrationEnvironment.sendSuggestedMessage.permissionAtom(environmentId),
  );
  const label =
    useEnvironmentIdentities().find((candidate) => candidate.environmentId === environmentId)
      ?.label ?? "";
  const sendMessage = useOrchestrationCommand(orchestrationEnvironment.sendSuggestedMessage, {
    reportFailure: false,
  });

  const { draft, sending, refused } = activity;
  const sent = suggestion.sent ?? activity.sent;
  const text = sent?.text ?? draft ?? suggestion.text;
  const sendable = sent === null && suggestion.problem === null;
  const editing = sendable && draft !== null;
  const title = suggestion.title?.trim() || gt("Unknown thread");
  const describe = (problem: OrchestrationV2SuggestedMessageProblem) =>
    messages(PROBLEM_COPY[problem], {
      max: PROMPT_LINK_MAX_PROMPT_LENGTH.toLocaleString(locale),
    });

  const send = async () => {
    // A second press can land before the card re-renders.
    if (readSuggestedMessageActivity(key).sending) return;
    updateSuggestedMessageActivity(key, { sending: true, refused: null, unconfirmedAt: null });
    const result = await sendMessage({
      environmentId,
      input: {
        messageId: sourceMessageId,
        suggestionId: suggestion.id,
        text,
        creationSource: "web",
      },
    });
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      updateSuggestedMessageActivity(key, {
        sending: false,
        ...(isAuthorizationError(error)
          ? { refused: { message: error.message } }
          : { unconfirmedAt: Date.now() }),
      });
    } else if ("sent" in result.value) {
      const { sent } = result.value;
      updateSuggestedMessageActivity(key, {
        sending: false,
        sent,
        draft: sent.text === text ? null : text,
      });
    } else {
      updateSuggestedMessageActivity(key, { sending: false, refused: result.value.refused });
    }
    refresh();
  };

  let status: ReactNode;
  if (sent !== null) {
    const SentIcon = sent.state === "waiting" ? ClockIcon : CheckIcon;
    const time = formatDayAwareTimestamp(sent.at, timestampFormat, undefined, undefined, messages);
    status = (
      <>
        <SentIcon aria-hidden className="mt-0.5 size-3 shrink-0" />
        <span>
          {sent.state === "waiting"
            ? gt("Sent {time}. Waiting in the thread's queue.", { time })
            : sent.state === "gone"
              ? gt("Sent {time}. No longer in the thread.", { time })
              : gt("Sent {time}", { time })}
          {draft !== null && draft !== sent.text ? (
            <span className="block">
              {gt("This is the text that was sent. It differs from yours.")}
            </span>
          ) : null}
        </span>
      </>
    );
  } else if (suggestion.problem !== null) {
    status = describe(suggestion.problem);
  } else if (activity.unconfirmedAt !== null && readAt <= activity.unconfirmedAt) {
    status = gt("Not confirmed. This checks again once the connection is back.");
  } else if (sending) {
    // The button says so. Losing the connection now says nothing about whether it arrived.
    status = null;
  } else if (!connected) {
    status = gt("{label} is not connected, so this can't be sent now.", { label });
  } else if (!allowed) {
    status = gt("This connection cannot change threads or projects.");
  } else if (refused !== null) {
    status = (
      <span role="alert" className="text-destructive-foreground">
        {gt("Not sent. {reason}", {
          reason: typeof refused === "string" ? describe(refused) : refused.message,
        })}
      </span>
    );
  }

  return (
    <div
      role="group"
      aria-label={gt("Suggested message to {title}", { title })}
      data-suggested-message={suggestion.id}
      data-markdown-copy={`${text}\n\n`}
      className="my-[0.65rem] flex w-full min-w-0 flex-col gap-2 rounded-xl border border-border/70 bg-card/60 px-3 py-2.5 text-foreground shadow-xs"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-muted-foreground">
        <T>
          To{" "}
          <Var>
            {suggestion.title === null ? (
              <UnresolvedChip
                label={title}
                tooltip={suggestion.problem === null ? title : describe(suggestion.problem)}
              />
            ) : (
              <ThreadContextChip
                record={{ environmentId, threadId: suggestion.threadId, title }}
                projectId={null}
              />
            )}
          </Var>
        </T>
      </div>
      {suggestion.label === null ? null : (
        <div dir={textDirection(suggestion.label)} className="text-sm font-medium wrap-anywhere">
          {suggestion.label}
        </div>
      )}
      {editing ? (
        <Textarea
          showAll
          autoFocus={justOpened}
          aria-label={gt("Message to {title}", { title })}
          disabled={sending}
          value={text}
          onChange={(event) =>
            updateSuggestedMessageActivity(key, { draft: event.target.value, refused: null })
          }
        />
      ) : (
        <div dir={textDirection(text)} className="text-sm whitespace-pre-wrap wrap-anywhere">
          {text}
        </div>
      )}
      {suggestion.hiddenCharacters > 0 && sent === null ? (
        <div className="flex items-start gap-1.5 text-xs text-warning-foreground">
          <TriangleAlertIcon aria-hidden className="mt-0.5 size-3 shrink-0" />
          <span>
            {gt(
              "{count, plural, one {T3 Code removed {count} hidden character. Read the prompt before you send it.} other {T3 Code removed {count} hidden characters. Read the prompt before you send it.}}",
              { count: suggestion.hiddenCharacters },
            )}
          </span>
        </div>
      ) : null}
      <div data-thread-find-ignore className="flex flex-wrap items-center justify-end gap-2">
        <div
          aria-live="polite"
          className="flex min-w-0 flex-1 basis-40 items-start gap-1.5 text-xs text-muted-foreground"
        >
          {status}
        </div>
        <div className="flex items-center gap-1.5">
          <MessageCopyButton text={text} variant="ghost" />
          {sendable ? (
            <>
              <Button
                size="sm"
                variant="ghost"
                disabled={sending}
                onClick={() => {
                  setJustOpened(!editing);
                  updateSuggestedMessageActivity(key, {
                    draft: editing ? null : suggestion.text,
                    refused: null,
                  });
                }}
              >
                {editing ? <T>Discard edit</T> : <T>Edit</T>}
              </Button>
              <Button
                size="sm"
                aria-label={gt("Send to {title}", { title })}
                disabled={!connected || !allowed || sending || text.trim() === ""}
                onClick={() => void send()}
              >
                <SendIcon />
                {sending ? gt("Sending…") : gt("Send")}
              </Button>
            </>
          ) : null}
        </div>
      </div>
    </div>
  );
}
