import { msg } from "gt-react";
import { m } from "../i18n/messages";
import {
  type EnvironmentThreadShell,
  type PendingSubagentRequest,
  presentThreadShell,
} from "@t3tools/client-runtime/state/models";
import { isShownUnderParent } from "@t3tools/client-runtime/state/threads";
import type { AnyRouter } from "@tanstack/react-router";
import { deadlineStore } from "@t3tools/client-runtime/clock";
import { parseThreadKey, threadKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentId, OrchestrationV2ThreadShell, ThreadId } from "@t3tools/contracts";
import { monitorHoldsWakeCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import type { ClientSettings } from "@t3tools/contracts/settings";
import * as Option from "effect/Option";
import type { AtomRegistry } from "effect/reactivity";
import {
  AlarmClockIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  MessageCircleQuestionIcon,
  ShieldQuestionIcon,
} from "lucide-react";

import { getClientSettings, subscribeClientSettings } from "../hooks/useSettings";
import { isWindowsPlatform } from "../lib/utils";
import { environmentSummaries } from "../state/presentation";
import { environmentShell } from "../state/shell";
import { environmentThreadShells } from "../state/threads";
import {
  hasDesktopNotifications,
  hasNotificationSound,
  playNotificationSound,
  setNotificationBadge,
  threadNotificationTag,
  unlockNotificationAudio,
} from "../threadNotifications";
import { resolveBackgroundThreadRequest } from "./backgroundThreadAnnouncement";
import { resolveSidebarThreadStatus, type SidebarThreadStatus } from "./Sidebar.logic";
import { inboxFactText } from "./sidebar/SidebarThreadFacts";
import {
  createThreadNotificationGate,
  isSnoozedForNotification,
  saysMore,
  threadNeedsNotificationAttention,
  threadNews,
  type ThreadNews,
  type ThreadNotificationKind,
  type ThreadNotificationObservation,
} from "./ThreadNotificationCoordinator.logic";
import { toastManager } from "./ui/toast";

interface NotificationState extends ThreadNotificationObservation {
  readonly raw: OrchestrationV2ThreadShell;
  readonly subagentRequest: PendingSubagentRequest | null;
  readonly remoteWorking: boolean;
  readonly thread: EnvironmentThreadShell;
  readonly status: SidebarThreadStatus;
  readonly news: ThreadNews | null;
  /** When the next wait the thread reported runs out, which no shell update announces. */
  readonly nextDeadline: number | null;
}

type ToastId = ReturnType<typeof toastManager.add>;

interface WatchedEnvironment {
  unsubscribe: () => void;
  previous: Map<ThreadId, NotificationState>;
  reconnecting: boolean;
  /** The news each thread's last notification gave. */
  readonly told: Map<ThreadId, ThreadNews>;
  stopDeadline: () => void;
  readonly reobserve: () => void;
  readonly gate: ReturnType<typeof createThreadNotificationGate<ThreadId>>;
}

/**
 * Turns thread status transitions in every connected environment into sounds, in-app toasts,
 * and desktop notifications, and keeps the dock badge in step with the unread ones.
 */
export function startThreadNotifications(
  registry: AtomRegistry.AtomRegistry,
  router: AnyRouter,
): () => void {
  const pending = new Map<
    string,
    { environmentId: EnvironmentId; threadId: ThreadId; notification: Notification }
  >();
  const watched = new Map<EnvironmentId, WatchedEnvironment>();

  const trackNotification = (
    environmentId: EnvironmentId,
    threadId: ThreadId,
    notification: Notification,
  ) => {
    pending.get(notification.tag)?.notification.close();
    pending.set(notification.tag, { environmentId, threadId, notification });
    setNotificationBadge(pending.size);
  };
  // Toast ids by thread key, so hiding or opening a thread, or removing its environment, closes them.
  const openToasts = new Map<string, Array<ToastId>>();
  const forgetToast = (key: string, toastId: ToastId) => {
    const remaining = (openToasts.get(key) ?? []).filter((id) => id !== toastId);
    if (remaining.length === 0) openToasts.delete(key);
    else openToasts.set(key, remaining);
  };
  const closeToasts = (shouldClose: (key: string) => boolean) => {
    for (const [key, toastIds] of openToasts) {
      if (!shouldClose(key)) continue;
      for (const toastId of toastIds) toastManager.close(toastId);
      openToasts.delete(key);
    }
  };
  const activeThread = () =>
    (router.state.matches.at(-1)?.params ?? {}) as {
      environmentId?: EnvironmentId;
      threadId?: ThreadId;
    };
  const closeOpenedThreadToasts = () => {
    const { environmentId, threadId } = activeThread();
    if (environmentId === undefined || threadId === undefined) return;
    const opened = threadKey({ environmentId, threadId });
    closeToasts((key) => key === opened);
  };
  // A notification shown before the tag filter turned on must not stay on screen. While hiding,
  // one whose thread left the live list (archived) cannot be judged, so it closes too.
  const closeHiddenPending = () => {
    const hidden = registry.get(environmentThreadShells.hiddenThreadKeysAtom);
    const live = registry.get(environmentThreadShells.anyEnvironmentHidingAtom)
      ? new Set(registry.get(environmentThreadShells.threadRefsAtom).map(threadKey))
      : null;
    const shouldClose = (key: string) => hidden.has(key) || (live !== null && !live.has(key));
    closeToasts(shouldClose);
    const count = pending.size;
    for (const [tag, entry] of pending) {
      if (!shouldClose(threadKey(entry))) continue;
      entry.notification.close();
      pending.delete(tag);
    }
    if (count !== pending.size) setNotificationBadge(pending.size);
  };
  const clearPending = () => {
    for (const { notification } of pending.values()) notification.close();
    pending.clear();
    setNotificationBadge(0);
  };

  const present = (
    environmentId: EnvironmentId,
    state: NotificationState,
    kind: ThreadNotificationKind,
  ) => {
    const { thread, status, news } = state;
    // A run that ended with a question is still a completion to the system, but asks for the user.
    const needsUser = kind === "input" || (news !== null && news.kind !== "completed");
    if (
      registry
        .get(environmentThreadShells.hiddenThreadKeysAtom)
        .has(threadKey({ environmentId, threadId: thread.id }))
    )
      return;
    const { notificationMode: mode, inAppNotificationsEnabled } = getClientSettings();
    const active = activeThread();
    const overdue = news?.kind === "overdue";
    const title = overdue
      ? m(msg("Overdue", { $context: "a thread still waits for something that is late" }))
      : !needsUser
        ? m(msg("Thread completed"))
        : status === "approval"
          ? m(msg("Approval needed"))
          : status === "limited"
            ? m(msg("Usage limit reached"))
            : status === "failed"
              ? m(msg("Thread failed"))
              : status === "request"
                ? m(msg("Guest request"))
                : m(msg("Input needed"));
    // A subagent or side chat asking through its parent is named and opened directly.
    const requester =
      kind === "input" &&
      state.subagentRequest !== null &&
      !thread.hasPendingApprovals &&
      !thread.hasPendingUserInput
        ? (registry
            .get(
              environmentThreadShells.childThreadInputsAtom({ environmentId, threadId: thread.id }),
            )
            .find((child) =>
              state.subagentRequest === "approval"
                ? child.hasPendingApprovals
                : child.hasPendingUserInput &&
                  (child.lineage.sideChat === true ||
                    child.source.pendingRuntimeRequest?.userOnly === true),
            ) ?? null)
        : null;
    const body = requester
      ? m(msg("{child} (in {parent})", { child: requester.title, parent: thread.title }))
      : thread.title;
    const target = requester
      ? { environmentId: requester.environmentId, threadId: requester.id }
      : { environmentId, threadId: thread.id };
    // The child inputs above keep an old question, because rows only need to know that there is one.
    const asking = requester
      ? registry.get(environmentThreadShells.threadShellAtom(target))
      : thread;
    const questions = status === "input" ? (asking?.pendingQuestions ?? []) : [];
    const facts = news?.facts ?? questions.map((text) => ({ kind: "ask" as const, text }));
    const lines = facts.map((fact) => inboxFactText(fact, m));
    if (hasNotificationSound(mode)) {
      void playNotificationSound(needsUser ? "input" : "completion", () =>
        hasNotificationSound(getClientSettings().notificationMode),
      );
    }
    if (
      inAppNotificationsEnabled &&
      document.visibilityState === "visible" &&
      document.hasFocus() &&
      (active.environmentId !== environmentId || active.threadId !== thread.id)
    ) {
      const toastKey = threadKey({ environmentId, threadId: thread.id });
      const toastId: ToastId = toastManager.add({
        onRemove: (): void => forgetToast(toastKey, toastId),
        type: !needsUser ? "success" : status === "failed" ? "error" : "warning",
        title,
        description:
          lines.length === 0 ? (
            body
          ) : (
            <>
              {body}
              {lines.map((line) => (
                <span key={line} className="mt-1 block">
                  {line}
                </span>
              ))}
            </>
          ),
        data: {
          hideCopyButton: true,
          leadingIcon: overdue ? (
            <AlarmClockIcon aria-hidden className="size-4 text-warning-foreground" />
          ) : !needsUser ? (
            <CircleCheckIcon aria-hidden className="size-4 text-success-foreground" />
          ) : status === "approval" ? (
            <ShieldQuestionIcon aria-hidden className="size-4 text-warning-foreground" />
          ) : status === "limited" ? (
            <CircleAlertIcon aria-hidden className="size-4 text-warning-foreground" />
          ) : status === "failed" ? (
            <CircleAlertIcon aria-hidden className="size-4 text-destructive-foreground" />
          ) : (
            <MessageCircleQuestionIcon aria-hidden className="size-4 text-info-foreground" />
          ),
        },
        actionProps: {
          children: m(msg("Open thread")),
          onClick: () => {
            toastManager.close(toastId);
            void router.navigate({ to: "/$environmentId/$threadId", params: target });
          },
        },
      });
      openToasts.set(toastKey, [...(openToasts.get(toastKey) ?? []), toastId]);
      return;
    }
    if (
      !hasDesktopNotifications(mode) ||
      (document.visibilityState === "visible" && document.hasFocus()) ||
      typeof Notification === "undefined" ||
      Notification.permission !== "granted"
    )
      return;
    try {
      const notification = new Notification(title, {
        body: [body, ...lines].join("\n"),
        tag: threadNotificationTag(environmentId, thread.id),
        silent: true,
        // Windows drops clicks after a toast moves into Notification Center.
        requireInteraction: kind === "completion" && isWindowsPlatform(navigator.platform),
      });
      trackNotification(environmentId, thread.id, notification);
      notification.addEventListener("click", () => {
        notification.close();
        window.focus();
        void window.desktopBridge?.revealWindow().catch(() => undefined);
        void router.navigate({ to: "/$environmentId/$threadId", params: target });
      });
    } catch {
      // Some browsers expose Notification but reject desktop presentation.
    }
  };

  const observeThreads = (
    environmentId: EnvironmentId,
    entry: WatchedEnvironment,
    threads: ReadonlyArray<OrchestrationV2ThreadShell>,
  ) => {
    const previous = entry.previous;
    const next = new Map<ThreadId, NotificationState>();
    // A parent here also hears of what its tasks on linked environments ask.
    const subagentRequests = registry.get(
      environmentThreadShells.pendingSubagentRequestsAtom(environmentId),
    );
    const delegatedUnderParent = registry.get(environmentThreadShells.delegatedUnderParentAtom);
    const remoteWork = registry.get(environmentThreadShells.remoteWorkAtom);
    const changed: Array<[NotificationState | undefined, NotificationState]> = [];
    const now = Date.now();
    for (const rawThread of threads) {
      if (
        isShownUnderParent(
          { environmentId, threadId: rawThread.id },
          rawThread.lineage,
          delegatedUnderParent,
        )
      ) {
        continue;
      }
      const prior = previous.get(rawThread.id);
      const remoteWorking = remoteWork.has(threadKey({ environmentId, threadId: rawThread.id }));
      const subagentRequest = subagentRequests.get(rawThread.id) ?? null;
      if (
        !entry.reconnecting &&
        prior?.raw === rawThread &&
        (prior.nextDeadline === null || prior.nextDeadline > now) &&
        prior.remoteWorking === remoteWorking &&
        prior.subagentRequest === subagentRequest
      ) {
        next.set(rawThread.id, prior);
        continue;
      }
      const thread = presentThreadShell(environmentId, rawThread, subagentRequest);
      let status = resolveSidebarThreadStatus(thread);
      if (status === "ready" && thread.latestRun?.status === "failed") status = "failed";
      const needsAttention = threadNeedsNotificationAttention(
        status,
        rawThread.latestRunUsageLimitContinuation,
      );
      const parsedCompletedAt = Date.parse(thread.latestRun?.completedAt ?? "");
      const completedAt = Number.isFinite(parsedCompletedAt) ? parsedCompletedAt : null;
      // Give a failed run the same chance to retry. An undated runtime error still needs attention.
      const failedStop = (status === "failed" || status === "limited") && completedAt !== null;
      const immediate = needsAttention && !failedStop;
      const requestId = immediate ? resolveBackgroundThreadRequest(thread).requestId : null;
      // Queued messages become the latest run while a request stays pending, so a request
      // with an id is keyed by that id alone and announces once.
      const attention = !immediate
        ? null
        : requestId !== null
          ? `${status}:${requestId}`
          : `${thread.latestRun?.runId ?? ""}:${status}`;
      const failure =
        failedStop && needsAttention && !remoteWorking && !monitorHoldsWakeCompletion(rawThread);
      // As in the sidebar, its own background work outranks work it delegated elsewhere.
      const delegated = { ...thread, remoteWorking: remoteWorking && status === "ready" };
      const news = needsAttention ? null : threadNews(delegated, status, now);
      const deadlines = (thread.inboxStatus?.waitingFor ?? [])
        .map(({ until }) => Date.parse(until))
        .filter((until) => until > now);
      const state = {
        raw: rawThread,
        subagentRequest,
        thread,
        status,
        attention,
        requestId,
        remoteWorking,
        news,
        nextDeadline: deadlines.length === 0 ? null : Math.min(...deadlines),
        completedAt: failure ? completedAt : (news?.at ?? null),
      };
      next.set(thread.id, state);
      changed.push([prior, state]);
    }
    entry.reconnecting = false;
    entry.previous = next;
    entry.gate.retain(new Set(next.keys()));
    for (const threadId of entry.told.keys()) if (!next.has(threadId)) entry.told.delete(threadId);
    entry.stopDeadline();
    const nextDeadline = Math.min(...[...next.values()].map((s) => s.nextDeadline ?? Infinity));
    const deadline = deadlineStore(nextDeadline);
    entry.stopDeadline = deadline.subscribe(entry.reobserve);
    // It passed while the threads were read, so it notifies nobody who subscribes now.
    if (deadline.getSnapshot()) queueMicrotask(entry.reobserve);
    for (const [prior, state] of changed) {
      // Auto-settlement on merge uses the last activity time. It does not mean the result was read.
      const acknowledged =
        state.completedAt !== null &&
        (Date.parse(state.thread.lastVisitedAt ?? "") >= state.completedAt ||
          (state.thread.settledOverride === "settled" &&
            Date.parse(state.thread.settledAt ?? "") !== state.completedAt));
      const silence = {
        archived: state.thread.archivedAt !== null,
        quiet:
          (state.raw.latestRunStopRequested === true && state.news?.kind !== "overdue") ||
          acknowledged,
        snoozed: isSnoozedForNotification(state.thread, state.completedAt, now),
      };
      // The user saw this news or set it aside, so a later run that ends with it has nothing new.
      if (state.news && (!prior || silence.archived || silence.quiet || silence.snoozed)) {
        entry.told.set(state.thread.id, state.news);
      }
      entry.gate.observe(state.thread.id, prior, state, silence);
    }
  };

  const watchEnvironment = (environmentId: EnvironmentId): WatchedEnvironment => {
    const entry: WatchedEnvironment = {
      previous: new Map(),
      reconnecting: false,
      told: new Map(),
      stopDeadline: () => {},
      reobserve: () => {
        if (threads !== null) observeThreads(environmentId, entry, threads);
      },
      unsubscribe: () => {},
      gate: createThreadNotificationGate<ThreadId>((threadId, kind) => {
        const state = entry.previous.get(threadId);
        if (!state) return;
        const { news, status } = state;
        if (news !== null && kind === "completion") {
          const told = entry.told.get(threadId);
          entry.told.set(threadId, news);
          // Each subagent that returns ends another run, which repeats the same question.
          if (news.background && !saysMore(news, told)) return;
        }
        present(environmentId, state, status === "failed" || status === "limited" ? "input" : kind);
      }),
    };
    let threads: ReadonlyArray<OrchestrationV2ThreadShell> | null = null;
    const unsubscribeShell = registry.subscribe(
      environmentShell.stateValueAtom(environmentId),
      (shell) => {
        threads =
          shell.status === "live" && Option.isSome(shell.snapshot)
            ? shell.snapshot.value.threads
            : null;
        if (threads !== null) {
          observeThreads(environmentId, entry, threads);
          return;
        }
        entry.reconnecting = true;
        entry.gate.pause();
        entry.stopDeadline();
      },
      { immediate: true },
    );
    const unsubscribeRequests = registry.subscribe(
      environmentThreadShells.pendingSubagentRequestsAtom(environmentId),
      entry.reobserve,
    );
    const unsubscribeWork = registry.subscribe(
      environmentThreadShells.remoteWorkAtom,
      entry.reobserve,
    );
    const unsubscribeDelegated = registry.subscribe(
      environmentThreadShells.delegatedUnderParentAtom,
      entry.reobserve,
    );
    entry.unsubscribe = () => {
      unsubscribeShell();
      unsubscribeRequests();
      unsubscribeWork();
      unsubscribeDelegated();
      threads = null;
      entry.stopDeadline();
      entry.gate.clear();
    };
    return entry;
  };

  const syncEnvironments = () => {
    const { notificationMode, inAppNotificationsEnabled } = getClientSettings();
    const enabled = notificationMode !== "off" || inAppNotificationsEnabled;
    if (!enabled) closeToasts(() => true);
    const environmentIds = enabled ? registry.get(environmentSummaries.environmentIdsAtom) : [];
    const activeIds = new Set(environmentIds);
    for (const [environmentId, entry] of watched) {
      if (activeIds.has(environmentId)) continue;
      entry.unsubscribe();
      watched.delete(environmentId);
    }
    for (const environmentId of environmentIds) {
      if (!watched.has(environmentId)) watched.set(environmentId, watchEnvironment(environmentId));
    }
  };

  const pruneRemovedEnvironments = () => {
    const activeIds = new Set(registry.get(environmentSummaries.environmentIdsAtom));
    closeToasts((key) => !activeIds.has(parseThreadKey(key).environmentId));
    const count = pending.size;
    for (const [tag, entry] of pending) {
      if (activeIds.has(entry.environmentId)) continue;
      entry.notification.close();
      pending.delete(tag);
    }
    if (count !== pending.size) setNotificationBadge(pending.size);
  };

  // Listeners that only exist for some notification modes, rebuilt when the mode changes.
  let appliedMode: ClientSettings["notificationMode"] | null = null;
  let stopModeListeners = () => {};
  const applyMode = () => {
    const nextMode = getClientSettings().notificationMode;
    if (nextMode === appliedMode) return;
    appliedMode = nextMode;
    stopModeListeners();
    clearPending();
    const stops: Array<() => void> = [];
    if (hasDesktopNotifications(nextMode)) {
      const unsubscribeBadgeClear = window.desktopBridge?.onNotificationBadgeClear(clearPending);
      window.addEventListener("focus", clearPending);
      stops.push(() => {
        unsubscribeBadgeClear?.();
        window.removeEventListener("focus", clearPending);
        clearPending();
      });
    }
    if (hasNotificationSound(nextMode)) {
      // Electron's default autoplay policy needs no gesture, unlike browsers.
      if (window.desktopBridge) unlockNotificationAudio();
      document.addEventListener("pointerdown", unlockNotificationAudio);
      document.addEventListener("keydown", unlockNotificationAudio);
      stops.push(() => {
        document.removeEventListener("pointerdown", unlockNotificationAudio);
        document.removeEventListener("keydown", unlockNotificationAudio);
      });
    }
    stopModeListeners = () => {
      for (const stop of stops) stop();
    };
  };

  const onSettings = () => {
    applyMode();
    syncEnvironments();
  };
  const unsubscribeSettings = subscribeClientSettings(onSettings);
  const unsubscribeEnvironmentIds = registry.subscribe(
    environmentSummaries.environmentIdsAtom,
    () => {
      pruneRemovedEnvironments();
      syncEnvironments();
    },
  );
  const unsubscribeHidden = [
    registry.subscribe(environmentThreadShells.hiddenThreadKeysAtom, closeHiddenPending),
    registry.subscribe(environmentThreadShells.anyEnvironmentHidingAtom, closeHiddenPending),
    registry.subscribe(environmentThreadShells.threadRefsAtom, closeHiddenPending),
  ];
  const unsubscribeRoute = router.subscribe("onResolved", closeOpenedThreadToasts);
  onSettings();

  return () => {
    unsubscribeSettings();
    unsubscribeEnvironmentIds();
    for (const unsubscribe of unsubscribeHidden) unsubscribe();
    unsubscribeRoute();
    for (const entry of watched.values()) entry.unsubscribe();
    watched.clear();
    stopModeListeners();
    closeToasts(() => true);
  };
}
