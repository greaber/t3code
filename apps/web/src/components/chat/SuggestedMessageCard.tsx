import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  type MessageId,
  type OrchestrationV2SuggestedMessage,
} from "@t3tools/contracts";
import {
  SUGGESTED_MESSAGE_MAX_LENGTH,
  type SuggestedMessage,
  suggestedMessageId,
} from "@t3tools/shared/suggestedMessages";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { CheckIcon, ClockIcon, SendIcon, TriangleAlertIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { useClientSettings } from "~/hooks/useSettings";
import { m } from "~/i18n/messages";
import { useConnectedEnvironmentIds, useEnvironmentIdentities } from "~/state/environments";
import { useServerConfigs, useThreadShell } from "~/state/entities";
import { orchestrationEnvironment } from "~/state/orchestration";
import { useEnvironmentQuery } from "~/state/query";
import { useEnvironmentScope, useEnvironmentScopeDenied } from "~/state/session";
import { threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import {
  readSuggestedMessageActivity,
  updateSuggestedMessageActivity,
  useSuggestedMessageActivity,
} from "~/suggestedMessageStore";
import { textDirection } from "~/textDirection";
import { DEFAULT_INTERACTION_MODE, DEFAULT_RUNTIME_MODE } from "~/types";

import { UnresolvedChip } from "../contextChipParts";
import { ThreadContextChip } from "../ThreadContextChip";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";
import { MessageCopyButton } from "./MessageCopyButton";
import {
  suggestedMessageDispatchMode,
  suggestedMessageProblem,
  suggestedMessageTextProblem,
  type SuggestedMessageProblem,
} from "./SuggestedMessageCard.logic";

const PROBLEM_COPY: Record<SuggestedMessageProblem, string> = {
  writing: msg("You can send this when the reply is finished."),
  incomplete: msg("The reply ended before this message was complete, so it can't be sent."),
  "unknown-environment": msg("This app isn't connected to the machine this thread is on."),
  disconnected: msg("{label} is not connected, so this can't be sent now."),
  "not-permitted": msg("Your connection to {label} can't send messages."),
  unsupported: msg("Update T3 Code on {label} to send this from here."),
  missing: msg("This thread no longer exists."),
  archived: msg("This thread is archived. Unarchive it to send this."),
  "read-only": msg("This thread belongs to a provider's own subagent and takes no messages."),
  moved: msg("This thread moved to another machine."),
};

const SENT_COPY: Record<NonNullable<OrchestrationV2SuggestedMessage["sent"]>["state"], string> = {
  started: msg("Sent"),
  steered: msg("Sent into the running turn"),
  queued: msg("Queued. The agent gets this when its current turn ends."),
  held: msg("Queued, but the thread's queue is paused. Open the thread to resume it."),
  removed: msg("Sent, then removed from the thread"),
};

/**
 * A message the reply suggests sending to another thread. The reply can quote other agents, so
 * everything but the label comes from this client: the thread's title, whether it takes a message,
 * and the exact text a press sends.
 */
export function SuggestedMessageCard({
  message,
  sourceMessageId,
  block,
}: {
  readonly message: SuggestedMessage;
  readonly sourceMessageId: MessageId;
  readonly block: "writing" | "incomplete" | "complete";
}) {
  const gt = useGT();
  const messages = useMessages();
  const { target } = message;
  const { environmentId, threadId } = target;
  const messageId = suggestedMessageId(sourceMessageId, message);
  const activity = useSuggestedMessageActivity(messageId);
  // Only a press on Edit takes focus, not a card that scrolls back into view with an edit in it.
  const [justOpened, setJustOpened] = useState(false);
  const followUpBehavior = useClientSettings((settings) => settings.followUpBehavior);
  const shell = useThreadShell(target);
  const environments = useEnvironmentIdentities();
  const saved = environments.find((candidate) => candidate.environmentId === environmentId);
  const connected = useConnectedEnvironmentIds().includes(environmentId);
  const permitted = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const denied = useEnvironmentScopeDenied(environmentId, AuthOrchestrationOperateScope);
  const config = useServerConfigs().get(environmentId);
  const supported = config === undefined ? null : config.suggestedMessages === true;
  const query = useEnvironmentQuery(
    block === "complete" && saved !== undefined && supported === true
      ? orchestrationEnvironment.suggestedMessage({ environmentId, input: { threadId, messageId } })
      : null,
    messages,
  );
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });

  const state = query.isSuccess ? query.data : undefined;
  const problem = suggestedMessageProblem({
    block,
    environment: { saved: saved !== undefined, connected, denied, supported },
    state,
  });
  const sent = state?.sent ?? null;
  const isSent = sent !== null || activity.sentText !== null;
  const text = sent?.text ?? activity.sentText ?? activity.draft ?? message.text;
  const editing = !isSent && problem === null && activity.draft !== null;
  const textProblem = suggestedMessageTextProblem(text);
  const dispatchMode = suggestedMessageDispatchMode({
    delivery: state?.delivery ?? "start",
    followUpBehavior,
    text,
  });
  const title = shell?.title.trim() || state?.title.trim() || gt("Unknown thread");
  const label = saved?.label ?? "";

  const send = async () => {
    // The card can be mounted twice, and a second press can land before it re-renders.
    if (!state || readSuggestedMessageActivity(messageId).sending) return;
    const sentText = text.trim();
    updateSuggestedMessageActivity(messageId, { sending: true, error: null });
    const result = await startTurn({
      environmentId,
      input: {
        threadId,
        commandId: state.commandId,
        message: { messageId, role: "user", text: sentText, attachments: [] },
        // Only a thread this creates would take these modes; an existing one keeps its own.
        runtimeMode: shell?.runtimeMode ?? DEFAULT_RUNTIME_MODE,
        interactionMode: DEFAULT_INTERACTION_MODE,
        dispatchMode,
      },
    });
    updateSuggestedMessageActivity(
      messageId,
      result._tag === "Success"
        ? { sending: false, draft: null, sentText }
        : {
            sending: false,
            error: isAtomCommandInterrupted(result)
              ? m(msg("The connection dropped before this was confirmed."))
              : (thrownErrorMessage(squashAtomCommandFailure(result), m) ??
                m(msg("The message could not be sent."))),
          },
    );
    query.refresh();
  };

  let status: ReactNode;
  if (isSent) {
    // A queued message has not reached the agent, which can take as long as its current turn.
    const waits = sent?.state === "queued" || sent?.state === "held";
    const SentIcon = waits ? ClockIcon : CheckIcon;
    // The server keeps the first delivery, so another device's text can stand in for this one's.
    const written = activity.sentText ?? activity.draft;
    const differs = written !== null && sent?.text != null && sent.text !== written.trim();
    status = (
      <>
        <SentIcon aria-hidden className="mt-0.5 size-3 shrink-0" />
        <span>
          {messages(SENT_COPY[sent?.state ?? "started"])}
          {differs ? (
            <span className="block">
              {gt("This is the text that was sent. It differs from yours.")}
            </span>
          ) : null}
        </span>
      </>
    );
  } else if (problem !== null) {
    status = messages(PROBLEM_COPY[problem], { label });
  } else if (activity.error !== null) {
    status = (
      <span role="alert" className="text-destructive-foreground">
        {gt("Not sent. {reason}", { reason: activity.error })}
      </span>
    );
  } else if (query.failure !== null) {
    status = query.error;
  } else if (textProblem === "too-long") {
    status = gt("Shorten this to {max} characters to send it.", {
      max: SUGGESTED_MESSAGE_MAX_LENGTH.toLocaleString("en-US"),
    });
  } else if (dispatchMode === "queue") {
    status = gt("Working now. This waits until the current turn ends.");
  } else if (dispatchMode === "steer") {
    status = gt("Working now. This joins the current turn.");
  }

  return (
    <div
      role="group"
      aria-label={gt("Suggested message to {title}", { title })}
      data-suggested-message={messageId}
      data-markdown-copy={`${text}\n\n`}
      className="my-[0.65rem] flex w-full min-w-0 flex-col gap-2 rounded-xl border border-border/70 bg-card/60 px-3 py-2.5 text-foreground shadow-xs"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-muted-foreground">
        <T>
          To{" "}
          <Var>
            {shell === null && !state ? (
              <UnresolvedChip
                label={title}
                tooltip={problem === null ? title : messages(PROBLEM_COPY[problem], { label })}
              />
            ) : (
              <ThreadContextChip record={{ environmentId, threadId, title }} projectId={null} />
            )}
          </Var>
        </T>
        {environments.length > 1 && label !== "" ? (
          <span className="min-w-0 truncate">{gt("on {label}", { label })}</span>
        ) : null}
      </div>
      {message.label === null ? null : (
        <div dir={textDirection(message.label)} className="text-sm font-medium wrap-anywhere">
          {message.label}
        </div>
      )}
      {editing ? (
        <Textarea
          showAll
          autoFocus={justOpened}
          aria-label={gt("Message to {title}", { title })}
          disabled={activity.sending}
          value={text}
          onChange={(event) =>
            updateSuggestedMessageActivity(messageId, { draft: event.target.value, error: null })
          }
        />
      ) : (
        <div dir={textDirection(text)} className="text-sm whitespace-pre-wrap wrap-anywhere">
          {text}
        </div>
      )}
      {message.hiddenCharacters > 0 && !isSent ? (
        <div className="flex items-start gap-1.5 text-xs text-warning-foreground">
          <TriangleAlertIcon aria-hidden className="mt-0.5 size-3 shrink-0" />
          <span>
            {gt(
              "{count, plural, one {T3 Code removed {count} hidden character. Read the prompt before you send it.} other {T3 Code removed {count} hidden characters. Read the prompt before you send it.}}",
              { count: message.hiddenCharacters },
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
          {isSent || problem !== null ? null : (
            <>
              <Button
                size="sm"
                variant="ghost"
                disabled={activity.sending}
                onClick={() => {
                  setJustOpened(!editing);
                  updateSuggestedMessageActivity(messageId, {
                    draft: editing ? null : message.text,
                    error: null,
                  });
                }}
              >
                {editing ? <T>Discard edit</T> : <T>Edit</T>}
              </Button>
              <Button
                size="sm"
                aria-label={gt("Send to {title}", { title })}
                disabled={!state || !permitted || activity.sending || textProblem !== null}
                onClick={() => void send()}
              >
                <SendIcon />
                {activity.sending ? gt("Sending…") : gt("Send")}
              </Button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
