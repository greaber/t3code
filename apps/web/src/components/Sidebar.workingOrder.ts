import {
  isThreadMarkedUnread,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import type { ClockStore } from "@t3tools/client-runtime/clock";

import { orderItemsByPreferredIds } from "./Sidebar.logic";

const POINTER_HOLD_MS = 10_000;
const WALK_HOLD_MS = 10 * 60_000;

export interface WorkingOrderHold extends ClockStore<boolean> {
  /** The pointer moved or pressed over the list. */
  readonly pointerActive: () => void;
  /** A row's menu opened; call the result once it closes. */
  readonly menuOpened: () => () => void;
  /** Next or previous is about to open this row. */
  readonly stepTo: (rowKey: string) => void;
  /** Reports the open row, so opening one any other way ends the walk. */
  readonly rowOpened: (rowKey: string | null) => void;
}

/**
 * Whether the Working section keeps its rows where they are. Opening a thread moves it to the end,
 * so without this a click would slide another row under the pointer, and next would have nowhere
 * to go after its first step.
 */
export function createWorkingOrderHold(): WorkingOrderHold {
  const listeners = new Set<() => void>();
  let held = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pointerUntil = 0;
  let walkUntil = 0;
  let openMenus = 0;
  let openRow: string | null = null;
  // Steps whose navigation has not landed yet; quick presses can queue several.
  let steps: string[] = [];

  const update = () => {
    clearTimeout(timer);
    const now = Date.now();
    const until = Math.max(pointerUntil, walkUntil);
    timer = until > now ? setTimeout(update, until - now) : undefined;
    const next = openMenus > 0 || until > now;
    if (next === held) return;
    held = next;
    for (const listener of listeners) listener();
  };

  return {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) clearTimeout(timer);
      };
    },
    getSnapshot: () => held,
    pointerActive: () => {
      pointerUntil = Date.now() + POINTER_HOLD_MS;
      // A pending timer rechecks the deadline, so a moving pointer does not rearm it.
      if (timer === undefined) update();
    },
    menuOpened: () => {
      openMenus += 1;
      update();
      return () => {
        openMenus -= 1;
        update();
      };
    },
    stepTo: (rowKey) => {
      steps.push(rowKey);
      walkUntil = Date.now() + WALK_HOLD_MS;
      update();
    },
    rowOpened: (rowKey) => {
      if (rowKey === openRow) return;
      openRow = rowKey;
      const step = rowKey === null ? -1 : steps.indexOf(rowKey);
      steps = steps.slice(step + 1);
      if (step !== -1 || walkUntil === 0) return;
      steps = [];
      walkUntil = 0;
      update();
    },
  };
}

/** The order to show: rows stay as last shown, new ones follow, and a thread marked unread leads. */
export function heldWorkingOrder(
  threads: readonly EnvironmentThreadShell[],
  shownKeys: readonly string[],
  getKey: (thread: EnvironmentThreadShell) => string,
): readonly EnvironmentThreadShell[] {
  return orderItemsByPreferredIds({
    items: threads,
    preferredIds: [...threads.filter(isThreadMarkedUnread).map(getKey), ...shownKeys],
    getId: getKey,
  });
}
