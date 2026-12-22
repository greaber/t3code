// @effect-diagnostics globalTimers:off globalDate:off - The tracker runs in atom subscriptions, outside an Effect runtime.
import type { EnvironmentId, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import { parseThreadKey, threadKey } from "./entities.ts";
import { type AtomCommand, runAtomCommand } from "./runtime.ts";
import { toServerClock } from "../clock.ts";
import { type EnvironmentThreadShell, isThreadMarkedUnread } from "./models.ts";
import { isThreadWorking } from "./threadInbox.ts";
import { claimThreadOpen } from "./threadSearch.ts";
import type { VisitThreadInput } from "../operations/commands.ts";

// During an active turn the thread's updatedAt advances several times per
// second, and every server-side visit is a full command dispatch plus a
// broadcast to all shell subscribers.
export const VISIT_DISPATCH_THROTTLE_MS = 10_000;

// Lists of working threads show when the user last saw each one, to the minute.
export const QUIET_VISIT_INTERVAL_MS = 60_000;

const IDLE_TRACKER: Atom.Atom<void> = Atom.make(undefined).pipe(
  Atom.withLabel("thread-visit-tracker:idle"),
);

type VisitedShell = Parameters<typeof isThreadWorking>[0] &
  Pick<EnvironmentThreadShell, "lineage"> & {
    readonly environmentId: EnvironmentId;
    readonly id: ThreadId;
    readonly updatedAt: string;
    readonly lastVisitedAt?: string | null | undefined;
    /**
     * When a scheduled wake the user is looking at took effect. A wake later
     * than `updatedAt` is an update the server never sent, so the watermark
     * advances to it, and at once: leaving within the throttle would cancel
     * the dispatch and keep the thread marked Woke.
     */
    readonly wokeAt?: string | null | undefined;
  };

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
   * Whether the user can see the thread right now. While false, nothing is
   * recorded; the open and the watermark catch up when it turns true.
   */
  readonly viewingAtom?: Atom.Atom<boolean>;
  /**
   * Whether the app is showing at all. Coming back counts as opening the thread again. Focus alone
   * must not: a native menu takes it, so choosing Mark unread there would undo itself.
   */
  readonly onScreenAtom?: Atom.Atom<boolean>;
}

/**
 * While mounted and `viewingAtom` holds, a tracker counts as the user viewing the thread: mounting it
 * records one open (which also feeds search ranking), and every shell update
 * after that advances the visit watermark, throttled while a run streams.
 */
export function createThreadVisitTracker(options: ThreadVisitTrackerOptions) {
  const family = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    return Atom.make((get) => {
      const registry = get.registry;
      // Showing the thread is the open, whether or not its shell has arrived;
      // the shell only decides when the server hears about it.
      // Recorded even when the server cannot take opens, so recents follow
      // it. A palette pick already sent the open with its query.
      let openPending = claimThreadOpen(ref.environmentId, ref.threadId, Date.now());
      // Set from the moment the thread comes on screen until a shell is seen there.
      let opening = true;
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
      // The thread the user follows by looking at this one: a side chat stands in for its parent.
      const followed = (shell: VisitedShell) => {
        const parentId = shell.lineage.sideChat === true ? shell.lineage.parentThreadId : null;
        return parentId === null
          ? shell
          : registry.get(
              options.threadShellAtom({ environmentId: ref.environmentId, threadId: parentId }),
            );
      };
      const serverNow = () => new Date(toServerClock(ref.environmentId, Date.now())).toISOString();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const clearTimer = () => {
        if (timer === undefined) return;
        clearTimeout(timer);
        timer = undefined;
      };
      get.addFinalizer(() => {
        active = false;
        clearTimer();
      });

      const accept = (visitedAt: string) => {
        const visitedAtMs = Date.parse(visitedAt);
        if (Number.isNaN(visitedAtMs)) return;
        if (lastAcceptedUpdatedAt === null || visitedAtMs > Date.parse(lastAcceptedUpdatedAt))
          lastAcceptedUpdatedAt = visitedAt;
      };

      const dispatch = (shell: VisitedShell, visitedAt: string, opened: boolean) => {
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
              opened,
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
          if (
            lastAcceptedUpdatedAt !== null &&
            Date.parse(lastAcceptedUpdatedAt) >= Date.parse(visitedAt)
          )
            return;
          if (lastDispatchedUpdatedAt !== visitedAt) return;
          if (opened) opening = openPending = true;
          retryPending = true;
          onShell(registry.get(options.threadShellAtom(ref)));
        });
      };

      const onShell = (shell: VisitedShell | null) => {
        clearTimer();
        if (shell === null) return;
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
          lastAcceptedUpdatedAt !== null &&
          lastDispatchedUpdatedAt !== null &&
          Date.parse(lastAcceptedUpdatedAt) >= Date.parse(lastDispatchedUpdatedAt)
        ) {
          retryPending = false;
          openPending = opening = false;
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
        const markedUnread = isThreadMarkedUnread(shell);
        const row = followed(shell);
        const working = row !== null && isThreadWorking(row);
        // A working thread can be quiet for hours, so its updates do not say when the user looked.
        const reopened =
          opening && (working || markedUnread || (row !== null && isThreadMarkedUnread(row)));
        opening = false;
        // The open rides on the first visit the server hears, however late
        // the shell arrives, so it still counts toward search ranking.
        if (openPending || reopened) {
          openPending = false;
          dispatch(shell, reopened ? serverNow() : visitedAt, true);
          return;
        }
        if (markedUnread) return;
        const lastVisitedAtMs = shell.lastVisitedAt ? Date.parse(shell.lastVisitedAt) : NaN;
        if (!Number.isNaN(lastVisitedAtMs) && lastVisitedAtMs >= updatedAtMs) {
          // Already seen, so a later mark-unread stays sticky even when no open was sent.
          if (lastDispatchedUpdatedAt === null || Date.parse(lastDispatchedUpdatedAt) < updatedAtMs)
            lastDispatchedUpdatedAt = visitedAt;
          if (working)
            timer = setTimeout(
              () => dispatch(shell, serverNow(), false),
              Math.max(0, QUIET_VISIT_INTERVAL_MS - elapsed),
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
          dispatch(shell, visitedAt, false);
          return;
        }
        timer = setTimeout(
          () => dispatch(shell, visitedAt, false),
          VISIT_DISPATCH_THROTTLE_MS - elapsed,
        );
      };

      // `subscribe`, not `get`: a rebuild would reset the open and throttle
      // state on every streaming tick.
      get.subscribe(options.threadShellAtom(ref), onShell, { immediate: true });
      get.subscribe(sessionGenerationAtom, () =>
        onShell(registry.get(options.threadShellAtom(ref))),
      );
      if (options.viewingAtom)
        get.subscribe(options.viewingAtom, () =>
          onShell(registry.get(options.threadShellAtom(ref))),
        );
      if (options.onScreenAtom)
        get.subscribe(options.onScreenAtom, (onScreen) => {
          if (!onScreen) return;
          opening = true;
          onShell(registry.get(options.threadShellAtom(ref)));
        });
    }).pipe(Atom.withLabel(`thread-visit-tracker:${key}`));
  });
  return (ref: ScopedThreadRef | null) => (ref === null ? IDLE_TRACKER : family(threadKey(ref)));
}
