import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { threadKey, parseThreadKey } from "@t3tools/client-runtime/state/entities";
import { visibilityParentKey } from "@t3tools/client-runtime/state/threads";
import { threadHandoffClosesComposer } from "@t3tools/client-runtime/state/peerLinks";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { threadNeed, threadsNeedingUser } from "@t3tools/client-runtime/state/thread-needs-you";
import {
  type MessageId,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2ThreadSuggestion,
  type OrchestrationV2TurnItem,
  type ScopedThreadRef,
  threadSuggestionMessageId,
} from "@t3tools/contracts";
import { useNavigate, useRouter } from "@tanstack/react-router";
import {
  formatComposerContextReference,
  threadContextRecord,
} from "@t3tools/shared/composerContextReferences";
import { T, useGT, Var } from "gt-react";
import { ArrowRightIcon, CheckIcon, ChevronDownIcon, LightbulbIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { composerDraftHasUserContent, useComposerDraftStore } from "../../composerDraftStore";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useStableCallback } from "../../hooks/useStableCallback";
import {
  readThreadShell,
  useHiddenThreadKeys,
  useAnyEnvironmentHiding,
  useDelegatedUnderParent,
  useQuietThreadShell,
  useQuietThreadShells,
} from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useAtomQueryRunner } from "../../state/use-atom-query-runner";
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
  /** The thread's own open request. A message sent past it would leave it unanswered. */
  readonly waitsFor: "approval" | "question" | null;
  readonly canDismiss: boolean;
}

type SuggestionDraft = OrchestrationV2ThreadSuggestion["drafts"][number];

type SuggestionHistory = NonNullable<
  Extract<OrchestrationV2TurnItem, { type: "system_notice" }>["suggestionHistory"]
>;

function DiscussSuggestion({
  threadRef,
  suggestion,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly suggestion: OrchestrationV2ThreadSuggestion;
}) {
  const navigate = useNavigate();
  const router = useRouter();
  const [lookingUp, setLookingUp] = useState(false);
  const gt = useGT();
  const loadFamily = useAtomQueryRunner(orchestrationEnvironment.threadFamily, {
    reportFailure: false,
    refresh: true,
  });
  const hidden = useHiddenThreadKeys();
  const hiding = useAnyEnvironmentHiding();
  const canOpenUnlisted = useStableCallback((found: OrchestrationV2ThreadShell) => {
    if (!hiding) return true;
    const parent = visibilityParentKey(threadRef.environmentId, found);
    return (
      parent !== null && !hidden.has(parent) && readThreadShell(parseThreadKey(parent)) !== null
    );
  });
  const watcher = suggestion.watcherThreadId;
  if (!watcher || watcher === threadRef.threadId) return null;
  const discuss = async () => {
    const target = scopeThreadRef(threadRef.environmentId, watcher);
    const unavailable = () => {
      toastManager.add({ type: "error", title: gt("The watcher thread is unavailable.") });
    };
    if (hidden.has(threadKey(target))) return unavailable();
    let shell: ReturnType<typeof readThreadShell> | OrchestrationV2ThreadShell =
      readThreadShell(target);
    if (!shell) {
      const sourcePath = (router.state.resolvedLocation ?? router.state.location).pathname;
      setLookingUp(true);
      const family = await loadFamily({
        environmentId: target.environmentId,
        input: { threadId: watcher },
      }).finally(() => setLookingUp(false));
      if (router.latestLocation.pathname !== sourcePath) return;
      if (family._tag !== "Success") return unavailable();
      const found = family.value.threads.find((entry) => entry.id === watcher);
      if (!found || !canOpenUnlisted(found)) return unavailable();
      shell = found;
    }
    if (
      shell.archivedAt !== null ||
      shell.deletedAt != null ||
      threadHandoffClosesComposer(shell.handoff)
    )
      return unavailable();
    const store = useComposerDraftStore.getState();
    const draft = store.getComposerDraft(target);
    if (
      draft?.prompt ||
      composerDraftHasUserContent(draft) ||
      draft?.freshSessionArm !== undefined
    ) {
      toastManager.add({
        type: "info",
        title: gt("Kept your existing draft in the watcher thread"),
      });
    } else {
      const quote = [suggestion.headline, suggestion.reason, suggestion.recommendation]
        .filter(Boolean)
        .join("\n")
        .replaceAll("\n", "\n> ");
      const source = threadContextRecord(
        threadRef,
        readThreadShell(threadRef)?.title ?? threadRef.threadId,
      );
      store.addThreadContexts(target, [source], { appendReference: false });
      store.setPrompt(
        target,
        `About this suggestion for ${formatComposerContextReference(source)}\n\n> ${quote}\n\n`,
      );
    }
    void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(target) });
  };
  return (
    <Button size="xs" variant="outline" disabled={lookingUp} onClick={discuss}>
      <T>Discuss with watcher</T>
    </Button>
  );
}

function SuggestionExplanation({
  suggestion,
}: {
  readonly suggestion: OrchestrationV2ThreadSuggestion;
}) {
  return (
    <>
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
    </>
  );
}

export function SuggestionHistoryRow({
  threadRef,
  history,
}: {
  readonly threadRef: ScopedThreadRef | null;
  readonly history: SuggestionHistory;
}) {
  const gt = useGT();
  const { suggestion, outcome } = history;
  return (
    <div className="my-2 flex flex-col gap-1.5 rounded-xl border border-border/70 px-3 py-2.5 text-xs">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-muted-foreground">
        <LightbulbIcon aria-hidden className="size-3.5" />
        <span>{suggestion.watcherThreadId ? gt("Watcher suggestion") : gt("Suggestion")}</span>
        <span aria-hidden>·</span>
        <span>{outcome === "message" ? gt("Message sent here") : gt("Dismissed")}</span>
      </div>
      <p dir="auto" className="text-sm font-medium wrap-anywhere">
        {suggestion.headline}
      </p>
      <SuggestionExplanation suggestion={suggestion} />
      <div className="flex flex-wrap items-start justify-between gap-2">
        <details className="min-w-0 flex-1">
          <summary className="cursor-pointer py-1 text-muted-foreground hover:text-foreground">
            <T>Suggested messages</T>
          </summary>
          {suggestion.drafts.map((draft) => (
            <div key={draft.label} className="mt-2 space-y-1 wrap-anywhere">
              <strong dir="auto">{draft.label}</strong>
              <p dir="auto" className="whitespace-pre-wrap">
                {draft.text}
              </p>
            </div>
          ))}
        </details>
        {threadRef && suggestion.watcherThreadId ? (
          <DiscussSuggestion threadRef={threadRef} suggestion={suggestion} />
        ) : null}
      </div>
    </div>
  );
}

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
  waitsFor,
  canDismiss,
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
          <div className="min-w-0">
            {suggestion.watcherThreadId ? (
              <span className="block text-xs text-muted-foreground">
                {gt("Watcher suggestion")}
              </span>
            ) : null}
            <span dir="auto" className="text-sm font-medium wrap-anywhere">
              {suggestion.headline}
            </span>
          </div>
        </ComposerBanner.Content>
        <ComposerBanner.Actions>
          <ComposerBanner.Dismiss
            aria-label={gt("Dismiss suggestion")}
            disabled={busy || !canDismiss}
            onClick={() => void dismiss()}
          />
        </ComposerBanner.Actions>
      </ComposerBanner.Row>
      <ComposerBanner.Scroll>
        <ComposerBanner.Body className="flex flex-col gap-2 pe-2 pb-1">
          <SuggestionExplanation suggestion={suggestion} />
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
                  busy || onSend === null || waitsFor !== null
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
      {suggestion.watcherThreadId ? (
        <div className="flex flex-wrap items-center justify-between gap-1 border-t border-border/60 px-2 py-1">
          <span className="text-muted-foreground">
            <T>Messages here go to this thread’s agent.</T>
          </span>
          {canDismiss ? <DiscussSuggestion threadRef={threadRef} suggestion={suggestion} /> : null}
        </div>
      ) : null}
      {waitsFor === null ? null : (
        <p className="px-2 py-1 text-end text-muted-foreground">
          {waitsFor === "approval"
            ? gt("Answer the approval first, then send")
            : gt("Answer the question first, then send")}
        </p>
      )}
    </ComposerBanner.Root>
  );
}

function NextNeedsYou({
  threadRef,
  saysNothingElse,
  onDismiss,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly saysNothingElse: boolean;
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
  if (next === undefined && !saysNothingElse) return null;
  return (
    <ComposerBanner.Root detached density="comfortable" role="status">
      <ComposerBanner.Row>
        <ComposerBanner.Icon>{next ? <ArrowRightIcon /> : <CheckIcon />}</ComposerBanner.Icon>
        <ComposerBanner.Content>
          {next ? (
            // The button does not shrink on its own; this track caps it so a long title truncates.
            <span className="grid min-w-0 grid-cols-[minmax(0,max-content)]">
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
                <span dir="auto" className="min-w-0 truncate">
                  {gt("Next: {title}", { title: next.title })}
                </span>
              </Button>
            </span>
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
  ...actions
}: SuggestionActions & {
  readonly threadRef: ScopedThreadRef;
  readonly offersNext: boolean;
}) {
  const now = useNowMinute();
  const thread = useQuietThreadShell(threadRef);
  const need = thread === null ? null : threadNeed(thread, { now });
  const kind = need?.kind ?? null;
  const [seen, setSeen] = useState<{
    readonly kind: typeof kind;
    /** The need that ended while the thread was open. */
    readonly ended: typeof kind;
  }>({ kind, ended: null });
  if (seen.kind !== kind) setSeen({ kind, ended: kind === null ? seen.kind : null });
  const content =
    need?.kind === "suggestion" ? (
      <SuggestionCard
        key={need.suggestion.id}
        threadRef={threadRef}
        suggestion={need.suggestion}
        {...actions}
      />
    ) : offersNext && seen.ended !== null && kind === null ? (
      <NextNeedsYou
        threadRef={threadRef}
        saysNothingElse={seen.ended === "suggestion"}
        onDismiss={() => setSeen({ kind, ended: null })}
      />
    ) : null;
  return content === null ? null : <div className="mb-2 empty:hidden">{content}</div>;
}
