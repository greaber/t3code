import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { threadNeed, threadsNeedingUser } from "@t3tools/client-runtime/state/thread-needs-you";
import {
  type MessageId,
  type OrchestrationV2ThreadSuggestion,
  type ScopedThreadRef,
  threadSuggestionMessageId,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";
import { ArrowRightIcon, CheckIcon, ChevronDownIcon, LightbulbIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { useNowMinute } from "../../hooks/useNowMinute";
import {
  useDelegatedUnderParent,
  useQuietThreadShell,
  useQuietThreadShells,
} from "../../state/entities";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { useThreadOutbox } from "../../threadOutboxDelivery";
import { buildThreadRouteParams } from "../../threadRoutes";
import { filterSidebarV2VisibleThreads } from "../Sidebar.logic";
import { Button } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { ComposerBanner } from "./ComposerBanner";

interface SuggestionActions {
  /** Null while the thread cannot take a message. */
  readonly onSend: ((text: string, messageId: MessageId) => Promise<void>) | null;
  /** Null while the message box holds something else, such as an answer. */
  readonly onEdit: ((text: string) => void) | null;
}

type SuggestionDraft = OrchestrationV2ThreadSuggestion["drafts"][number];

const DRAFT_LINE_LENGTH = 80;
const TALL_DRAFT_LINES = 8;

/** Judged from the text, so the card never changes height after it is drawn. */
const draftsAreTall = (drafts: ReadonlyArray<SuggestionDraft>) =>
  drafts
    .flatMap((draft) => draft.text.split("\n"))
    .reduce((lines, line) => lines + 1 + Math.floor(line.length / DRAFT_LINE_LENGTH), 0) >
  TALL_DRAFT_LINES;

function SuggestionDraftBox({
  draft,
  collapses,
  sendLabel,
  sendVariant,
  onSend,
  onEdit,
}: {
  readonly draft: SuggestionDraft;
  /** Starts closed behind its label. Nothing in it can be sent before it is open. */
  readonly collapses: boolean;
  readonly sendLabel: string;
  readonly sendVariant: "default" | "outline";
  readonly onSend: (() => void) | null;
  readonly onEdit: (() => void) | null;
}) {
  const [opened, setOpened] = useState(false);
  const open = !collapses || opened;
  return (
    <div className="flex flex-col gap-2 rounded-lg border border-border/70 px-2.5 py-2">
      {collapses ? (
        <button
          type="button"
          aria-expanded={open}
          onClick={(event) => {
            const toggle = event.currentTarget;
            setOpened(!opened);
            // The card scrolls at its full height, so the text would open below what shows.
            if (!opened) requestAnimationFrame(() => toggle.scrollIntoView({ block: "start" }));
          }}
          className="flex cursor-pointer items-center gap-1.5 rounded-sm text-start font-medium focus-visible:outline-2 focus-visible:outline-ring"
        >
          <ChevronDownIcon
            aria-hidden
            className={cn("size-3.5 shrink-0 text-muted-foreground", !open && "-rotate-90")}
          />
          <span dir="auto" className="min-w-0 wrap-anywhere">
            {draft.label}
          </span>
        </button>
      ) : null}
      {open ? (
        <>
          <p dir="auto" className="text-sm whitespace-pre-wrap wrap-anywhere">
            {draft.text}
          </p>
          <div className="flex flex-wrap justify-end gap-1.5">
            <Button size="xs" variant="ghost" disabled={onEdit === null} onClick={() => onEdit?.()}>
              <T>Edit</T>
            </Button>
            <Button
              size="xs"
              variant={sendVariant}
              disabled={onSend === null}
              onClick={() => onSend?.()}
            >
              {sendLabel}
            </Button>
          </div>
        </>
      ) : null}
    </div>
  );
}

function SuggestionCard({
  threadRef,
  suggestion,
  onSend,
  onEdit,
}: SuggestionActions & {
  readonly threadRef: ScopedThreadRef;
  readonly suggestion: OrchestrationV2ThreadSuggestion;
}) {
  const gt = useGT();
  const [busy, setBusy] = useState(false);
  const dismissSuggestion = useOrchestrationCommand(threadEnvironment.dismissSuggestion, {
    reportFailure: false,
  });
  const queued = useThreadOutbox((state) =>
    state.messages.some((message) =>
      suggestion.drafts.some(
        (_, index) => message.messageId === threadSuggestionMessageId(suggestion.id, index),
      ),
    ),
  );
  // Written offline: the timeline shows the message, and the server clears this once it arrives.
  if (queued) return null;
  const dismiss = async () => {
    setBusy(true);
    const result = await dismissSuggestion({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, suggestionId: suggestion.id },
    });
    setBusy(false);
    if (result._tag !== "Failure") return;
    const error = squashAtomCommandFailure(result);
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: gt("Could not dismiss the suggestion"),
        ...(error instanceof Error ? { description: error.message } : {}),
      }),
    );
  };
  return (
    <ComposerBanner.Root detached density="comfortable" aria-label={gt("Suggestion")} role="group">
      <ComposerBanner.Row>
        <ComposerBanner.Icon>
          <LightbulbIcon />
        </ComposerBanner.Icon>
        <ComposerBanner.Content>
          <span dir="auto" className="text-sm font-medium wrap-anywhere">
            {suggestion.headline}
          </span>
        </ComposerBanner.Content>
        <ComposerBanner.Actions>
          <ComposerBanner.Dismiss
            aria-label={gt("Dismiss suggestion")}
            disabled={busy}
            onClick={() => void dismiss()}
          />
        </ComposerBanner.Actions>
      </ComposerBanner.Row>
      <ComposerBanner.Scroll>
        <ComposerBanner.Body className="flex flex-col gap-2 pe-2 pb-1">
          <p dir="auto" className="whitespace-pre-wrap text-muted-foreground wrap-anywhere">
            {suggestion.reason}
          </p>
          {suggestion.recommendation === undefined ? null : (
            <p dir="auto" className="text-sm whitespace-pre-wrap wrap-anywhere">
              <T>
                <strong>Recommended:</strong> <Var>{suggestion.recommendation}</Var>
              </T>
            </p>
          )}
          {suggestion.drafts.map((draft, index) => {
            const messageId = threadSuggestionMessageId(suggestion.id, index);
            const recommended = draft.label === suggestion.recommendedDraft;
            return (
              <SuggestionDraftBox
                key={messageId}
                draft={draft}
                collapses={
                  suggestion.recommendedDraft !== undefined &&
                  !recommended &&
                  draftsAreTall(suggestion.drafts)
                }
                sendLabel={
                  suggestion.drafts.length === 1
                    ? gt("Send")
                    : gt("Send: {label}", { label: draft.label })
                }
                sendVariant={recommended || suggestion.drafts.length === 1 ? "default" : "outline"}
                onEdit={busy || onEdit === null ? null : () => onEdit(draft.text)}
                onSend={
                  busy || onSend === null
                    ? null
                    : () => {
                        setBusy(true);
                        void onSend(draft.text, messageId).finally(() => setBusy(false));
                      }
                }
              />
            );
          })}
        </ComposerBanner.Body>
      </ComposerBanner.Scroll>
    </ComposerBanner.Root>
  );
}

function NextNeedsYou({
  threadRef,
  onDismiss,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly onDismiss: () => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const now = useNowMinute();
  const threads = useQuietThreadShells();
  const delegatedUnderParent = useDelegatedUnderParent();
  const currentKey = scopedThreadKey(threadRef);
  const next = threadsNeedingUser(
    filterSidebarV2VisibleThreads(threads, null, delegatedUnderParent),
    { now },
  ).find(
    (thread) => scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)) !== currentKey,
  );
  return (
    <ComposerBanner.Root detached density="comfortable" role="status">
      <ComposerBanner.Row>
        <ComposerBanner.Icon>{next ? <ArrowRightIcon /> : <CheckIcon />}</ComposerBanner.Icon>
        <ComposerBanner.Content>
          {next ? (
            <Button
              size="xs"
              variant="ghost"
              onClick={() =>
                void navigate({
                  to: "/$environmentId/$threadId",
                  params: buildThreadRouteParams(scopeThreadRef(next.environmentId, next.id)),
                })
              }
            >
              <span className="min-w-0 truncate">{gt("Next: {title}", { title: next.title })}</span>
            </Button>
          ) : (
            <span className="text-muted-foreground">
              <T>Nothing else needs you</T>
            </span>
          )}
        </ComposerBanner.Content>
        <ComposerBanner.Actions>
          <ComposerBanner.Dismiss aria-label={gt("Hide")} onClick={onDismiss} />
        </ComposerBanner.Actions>
      </ComposerBanner.Row>
    </ComposerBanner.Root>
  );
}

/**
 * What the open thread wants from the user, above the message box, and where to go once it wants
 * nothing more. Give it a key per thread: it offers the next thread only after this one stops
 * needing the user while it is open, however that happened.
 */
export function ThreadSuggestionCard({
  threadRef,
  offersNext,
  onSend,
  onEdit,
}: SuggestionActions & {
  readonly threadRef: ScopedThreadRef;
  readonly offersNext: boolean;
}) {
  const now = useNowMinute();
  const thread = useQuietThreadShell(threadRef);
  const need = thread === null ? null : threadNeed(thread, { now });
  const needsUser = need !== null;
  const [seen, setSeen] = useState({ needsUser, showNext: false });
  if (seen.needsUser !== needsUser) setSeen({ needsUser, showNext: !needsUser });
  const content =
    need?.kind === "suggestion" ? (
      <SuggestionCard
        key={need.suggestion.id}
        threadRef={threadRef}
        suggestion={need.suggestion}
        onSend={onSend}
        onEdit={onEdit}
      />
    ) : offersNext && seen.showNext && !needsUser ? (
      <NextNeedsYou
        threadRef={threadRef}
        onDismiss={() => setSeen({ needsUser, showNext: false })}
      />
    ) : null;
  return content === null ? null : <div className="mb-2">{content}</div>;
}
