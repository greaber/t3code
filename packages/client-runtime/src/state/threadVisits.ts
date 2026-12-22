// @effect-diagnostics globalTimers:off globalDate:off - The tracker runs in atom subscriptions, outside an Effect runtime.
import type { EnvironmentId, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import { toServerClock } from "../clock.ts";
import { parseThreadKey, threadKey } from "./entities.ts";
import { isThreadMarkedUnread } from "./models.ts";
import { type AtomCommand, runAtomCommand } from "./runtime.ts";
import { noteThreadOpened } from "./threadSearch.ts";
import type { VisitThreadInput } from "../operations/commands.ts";

// During an active turn the thread's updatedAt advances several times per
// second, and every server-side visit is a full command dispatch plus a
// broadcast to all shell subscribers.
export const VISIT_DISPATCH_THROTTLE_MS = 10_000;

/** How often a thread that stays on screen counts as seen again without new activity. */
export const VISIT_REPEAT_MS = 5 * 60_000;

// A palette pick and the navigation it starts are one open.
const PICK_MERGE_MS = 500;
// Longer than a navigation takes, so a query never rides on a later open.
const PICKED_QUERY_MS = 10_000;

const pickedQueries = new Map<string, { readonly query: string; readonly at: number }>();
const mountedTrackers = new Map<string, () => void>();

/**
 * Call when the user picks a thread. Showing a thread is an open by itself, so this matters for one
 * already on screen, and for the search query that found it.
 */
export function pickThread(ref: ScopedThreadRef, searchQuery?: string): void {
  const key = threadKey(ref);
  if (searchQuery) pickedQueries.set(key, { query: searchQuery, at: Date.now() });
  mountedTrackers.get(key)?.();
}

function takePickedQuery(key: string): string | undefined {
  const picked = pickedQueries.get(key);
  pickedQueries.delete(key);
  return picked && Date.now() - picked.at < PICKED_QUERY_MS ? picked.query : undefined;
}

/** An open the server has not heard of. */
interface Opening {
  /** When the user opened the thread, or null when the app put it back on screen itself. */
  readonly at: number | null;
  readonly searchQuery: string | undefined;
}

const IDLE_TRACKER: Atom.Atom<void> = Atom.make(undefined).pipe(
  Atom.withLabel("thread-visit-tracker:idle"),
);
const IDLE_SHOWN = Atom.make(false).pipe(Atom.withLabel("thread-visit-shown:idle"));

interface VisitedShell {
  readonly environmentId: EnvironmentId;
  readonly id: ThreadId;
  readonly updatedAt: string;
  readonly lastVisitedAt?: string | null | undefined;
  readonly latestRun: { readonly completedAt: string | null } | null;
  /**
   * When a scheduled wake the user is looking at took effect. A wake later
   * than `updatedAt` is an update the server never sent, so the watermark
   * advances to it, and at once: leaving within the throttle would cancel
   * the dispatch and keep the thread marked Woke.
   */
  readonly wokeAt?: string | null | undefined;
}

export interface ThreadVisitTrackerOptions {
  readonly threadShellAtom: (ref: ScopedThreadRef) => Atom.Atom<VisitedShell | null>;
  readonly sessionGenerationAtom: (environmentId: EnvironmentId) => Atom.Atom<number>;
  readonly visit: AtomCommand<
    { readonly environmentId: EnvironmentId; readonly input: VisitThreadInput },
    unknown,
    unknown
  >;
  /**
   * Servers without visit tracking leave `lastVisitedAt` undefined; a client
   * that keeps its own watermark for them records the visit here instead.
   */
  readonly markLocalVisit?: (ref: ScopedThreadRef, visitedAt: string) => void;
  /**
   * Whether the user can see the app right now. While false, nothing is
   * recorded; the open and the watermark catch up when it turns true.
   */
  readonly viewingAtom?: Atom.Atom<boolean>;
  /** The server's `threadWorkingMarkUnread`: it records its own time and keeps marks. */
  readonly recordsVisitTime?: (environmentId: EnvironmentId) => boolean;
  /** Whether a thread mounting now came back with a reload or restart, not by the user's choice. */
  readonly isRestored?: (ref: ScopedThreadRef) => boolean;
}

/**
 * While mounted, shown and `viewingAtom` holds, a tracker counts as the user viewing the thread:
 * mounting it records one open (which also feeds search ranking), and every shell update after
 * that advances the visit watermark, throttled while a run streams. Covering and uncovering the
 * thread changes `shownAtom`, not the mount, so coming back is no open.
 */
export function createThreadVisitTracker(options: ThreadVisitTrackerOptions) {
  const shownFamily = Atom.family((key: string) =>
    Atom.make(false).pipe(Atom.withLabel(`thread-visit-shown:${key}`)),
  );
  const family = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    return Atom.make((get) => {
      const registry = get.registry;
      const shownAtom = shownFamily(key);
      // Showing the thread is the open, whether or not its shell has arrived;
      // the shell only decides when the server hears about it.
      // Recorded even when the server cannot take opens, so recents follow it.
      const open = (at: number | null): Opening => {
        noteThreadOpened(ref.environmentId, ref.threadId, Date.now());
        return { at, searchQuery: takePickedQuery(key) };
      };
      let opening: Opening | null = open(options.isRestored?.(ref) ? null : Date.now());
      let openedAt = opening.at ?? Number.NEGATIVE_INFINITY;
      // Dedupe per watermark: the shell updates again before the command's echo
      // lands. It also keeps a mark-unread on the open thread sticky, since the
      // rewind leaves updatedAt untouched.
      let lastDispatchedUpdatedAt: string | null = null;
      let lastAcceptedUpdatedAt: string | null = null;
      let retryPending = false;
      const sessionGenerationAtom = options.sessionGenerationAtom(ref.environmentId);
      let lastDispatchGeneration = registry.get(sessionGenerationAtom);
      let active = true;
      let lastDispatchAt = 0;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const clearTimer = () => {
        if (timer === undefined) return;
        clearTimeout(timer);
        timer = undefined;
      };
      const pickAgain = () => {
        const now = Date.now();
        if (now - openedAt < PICK_MERGE_MS) return;
        openedAt = now;
        opening = open(now);
        onShell(registry.get(options.threadShellAtom(ref)));
      };
      mountedTrackers.set(key, pickAgain);
      get.addFinalizer(() => {
        active = false;
        clearTimer();
        if (mountedTrackers.get(key) === pickAgain) mountedTrackers.delete(key);
      });

      const accept = (visitedAt: string) => {
        const visitedAtMs = Date.parse(visitedAt);
        if (Number.isNaN(visitedAtMs)) return;
        if (lastAcceptedUpdatedAt === null || visitedAtMs > Date.parse(lastAcceptedUpdatedAt))
          lastAcceptedUpdatedAt = visitedAt;
      };

      // The server has seen this visit or a later one, so a retry could only undo a later mark. A
      // server that keeps marks takes a repeated open safely.
      const isAccepted = (visitedAt: string, sent: Opening | null) =>
        lastAcceptedUpdatedAt !== null &&
        Date.parse(lastAcceptedUpdatedAt) >= Date.parse(visitedAt) &&
        !(sent !== null && options.recordsVisitTime?.(ref.environmentId));

      const dispatch = (shell: VisitedShell, visitedAt: string, sent: Opening | null) => {
        clearTimer();
        retryPending = false;
        lastDispatchedUpdatedAt = visitedAt;
        lastDispatchAt = Date.now();
        lastDispatchGeneration = registry.get(sessionGenerationAtom);
        void runAtomCommand(
          registry,
          options.visit,
          {
            environmentId: shell.environmentId,
            input: {
              threadId: shell.id,
              visitedAt,
              opened: sent !== null,
              ...(sent?.searchQuery ? { searchQuery: sent.searchQuery } : {}),
              ...(sent === null || sent.at === lastDispatchAt
                ? {}
                : {
                    openedAgoMs: sent.at === null ? null : Math.max(0, lastDispatchAt - sent.at),
                  }),
            },
          },
          { reportFailure: false },
        ).then((result) => {
          if (!active) return;
          if (!AsyncResult.isFailure(result)) {
            accept(visitedAt);
            return;
          }
          // Keep acceptance across a subsequent mark-unread, even if the ack was lost.
          if (isAccepted(visitedAt, sent)) return;
          if (sent === null && lastDispatchedUpdatedAt !== visitedAt) return;
          opening ??= sent;
          retryPending = true;
          onShell(registry.get(options.threadShellAtom(ref)));
        });
      };

      const onShell = (shell: VisitedShell | null) => {
        clearTimer();
        if (shell === null || !registry.get(shownAtom)) return;
        if (options.viewingAtom && !registry.get(options.viewingAtom)) return;

        const shellUpdatedAtMs = Date.parse(shell.updatedAt);
        if (Number.isNaN(shellUpdatedAtMs)) return;
        const wokeAtMs = shell.wokeAt ? Date.parse(shell.wokeAt) : NaN;
        const wakeIsLatest = wokeAtMs > shellUpdatedAtMs;
        const visitedAt = wakeIsLatest && shell.wokeAt ? shell.wokeAt : shell.updatedAt;
        const updatedAtMs = wakeIsLatest ? wokeAtMs : shellUpdatedAtMs;
        if (shell.lastVisitedAt === undefined) {
          options.markLocalVisit?.(ref, visitedAt);
          return;
        }
        if (shell.lastVisitedAt) accept(shell.lastVisitedAt);
        if (
          retryPending &&
          lastDispatchedUpdatedAt !== null &&
          isAccepted(lastDispatchedUpdatedAt, opening)
        ) {
          retryPending = false;
          opening = null;
        }
        // A rejected visit waits for a new session, even if streaming changes the shell.
        if (retryPending && registry.get(sessionGenerationAtom) === lastDispatchGeneration) return;
        const elapsed = Date.now() - lastDispatchAt;
        if (retryPending && elapsed < VISIT_DISPATCH_THROTTLE_MS) {
          timer = setTimeout(
            () => onShell(registry.get(options.threadShellAtom(ref))),
            VISIT_DISPATCH_THROTTLE_MS - elapsed,
          );
          return;
        }
        const recordsVisitTime = options.recordsVisitTime?.(ref.environmentId) === true;
        // The open rides on the first visit the server hears, however late
        // the shell arrives, so it still counts toward search ranking.
        if (opening !== null) {
          const sent = opening;
          opening = null;
          // An older server records what it is sent, and a working thread can be quiet for hours.
          const nowMs = toServerClock(ref.environmentId, Date.now());
          const isRunning = shell.latestRun !== null && shell.latestRun.completedAt === null;
          const sendNow = !recordsVisitTime && isRunning && nowMs > updatedAtMs;
          dispatch(shell, sendNow ? new Date(nowMs).toISOString() : visitedAt, sent);
          return;
        }
        if (isThreadMarkedUnread(shell)) return;
        const lastVisitedAtMs = shell.lastVisitedAt ? Date.parse(shell.lastVisitedAt) : NaN;
        if (!Number.isNaN(lastVisitedAtMs) && lastVisitedAtMs >= updatedAtMs) {
          // Already seen, so a later mark-unread stays sticky even when no open was sent.
          if (lastDispatchedUpdatedAt === null || Date.parse(lastDispatchedUpdatedAt) < updatedAtMs)
            lastDispatchedUpdatedAt = visitedAt;
          // Older servers take this for a look at a thread the user marked unread.
          if (recordsVisitTime)
            timer = setTimeout(
              () => dispatch(shell, visitedAt, null),
              Math.max(0, VISIT_REPEAT_MS - elapsed),
            );
          return;
        }
        if (
          !retryPending &&
          lastDispatchedUpdatedAt !== null &&
          Date.parse(lastDispatchedUpdatedAt) >= updatedAtMs
        )
          return;

        const completedAtMs = shell.latestRun?.completedAt
          ? Date.parse(shell.latestRun.completedAt)
          : NaN;
        const hasUnseenCompletion =
          !Number.isNaN(completedAtMs) &&
          (Number.isNaN(lastVisitedAtMs) || completedAtMs > lastVisitedAtMs);
        if (hasUnseenCompletion || wakeIsLatest || elapsed >= VISIT_DISPATCH_THROTTLE_MS) {
          dispatch(shell, visitedAt, null);
          return;
        }
        timer = setTimeout(
          () => dispatch(shell, visitedAt, null),
          VISIT_DISPATCH_THROTTLE_MS - elapsed,
        );
      };

      // `subscribe`, not `get`: a rebuild would reset the open and throttle
      // state on every streaming tick.
      get.subscribe(options.threadShellAtom(ref), onShell, { immediate: true });
      get.subscribe(sessionGenerationAtom, () =>
        onShell(registry.get(options.threadShellAtom(ref))),
      );
      for (const seenAtom of options.viewingAtom ? [shownAtom, options.viewingAtom] : [shownAtom])
        get.subscribe(seenAtom, () => onShell(registry.get(options.threadShellAtom(ref))));
    }).pipe(Atom.withLabel(`thread-visit-tracker:${key}`));
  });
  return {
    trackerAtom: (ref: ScopedThreadRef | null) =>
      ref === null ? IDLE_TRACKER : family(threadKey(ref)),
    /** Whether the thread is on screen, set by what shows it. */
    shownAtom: (ref: ScopedThreadRef | null) =>
      ref === null ? IDLE_SHOWN : shownFamily(threadKey(ref)),
  };
}
