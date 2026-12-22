import { sortWorkingThreadsByLastSeen } from "@t3tools/client-runtime/state/thread-inbox";
import { ThreadId } from "@t3tools/contracts";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { makeThreadFixture } from "../test-fixtures";
import { resolveAdjacentThreadId } from "./Sidebar.logic";
import { createWorkingOrderHold, heldWorkingOrder } from "./Sidebar.workingOrder";

const START = Date.UTC(2026, 0, 1);
const iso = (ms: number) => new Date(ms).toISOString();
const mockedNow = () => iso(vi.getMockedSystemTime()!.getTime());

beforeEach(() => {
  vi.useFakeTimers({ now: START });
});
afterEach(() => {
  vi.useRealTimers();
});

/** The sidebar around the hold: an inbox row, then working threads last seen in the given order. */
function sidebar(...ids: readonly string[]) {
  const hold = createWorkingOrderHold();
  hold.subscribe(() => {});
  const working = new Map(
    ids.map((id, index) => [
      id,
      makeThreadFixture({
        id: ThreadId.make(id),
        lastSeenAt: iso(START - 60_000 * (ids.length - index)),
      }),
    ]),
  );
  let shown: readonly string[] = ids;
  let route: string | null = null;
  const rows = () => {
    const sorted = sortWorkingThreadsByLastSeen([...working.values()]);
    const getKey = (thread: { readonly id: string }) => thread.id;
    shown = (hold.getSnapshot() ? heldWorkingOrder(sorted, shown, getKey) : sorted).map(getKey);
    return shown;
  };
  const see = (id: string) => {
    const thread = working.get(id);
    if (thread) working.set(id, { ...thread, lastSeenAt: mockedNow() });
  };
  const land = (key: string) => {
    route = key;
    hold.rowOpened(key);
    vi.advanceTimersByTime(1_000);
    see(key);
  };
  return {
    hold,
    rows,
    route: () => route,
    start: (id: string) =>
      working.set(id, makeThreadFixture({ id: ThreadId.make(id), lastSeenAt: mockedNow() })),
    mark: (id: string) =>
      working.set(id, {
        ...working.get(id)!,
        lastVisitedAt: iso(0),
        lastSeenAt: iso(0),
      }),
    open: land,
    click: (id: string) => {
      hold.pointerActive();
      land(id);
    },
    step: (direction: "next" | "previous") => {
      const target = resolveAdjacentThreadId({
        threadIds: ["inbox", ...rows()],
        currentThreadId: route,
        direction,
      });
      if (target === null) return null;
      hold.stepTo(target);
      land(target);
      return target;
    },
  };
}

it.each([
  ["Home", null],
  ["another section", "inbox"],
] as const)("next from %s visits every working thread in the order shown", (_, from) => {
  const t = sidebar("a", "b", "c");
  if (from) t.open(from);
  const visited = from ? [] : [t.step("next")];
  for (let i = 0; i < 3; i++) visited.push(t.step("next"));
  expect(visited).toEqual(from ? ["a", "b", "c"] : ["inbox", "a", "b", "c"]);
  expect(t.rows()).toEqual(["a", "b", "c"]);
  expect(t.step("next")).toBeNull();
});

it("reaches a thread that starts working during a walk, and sorts again once the walk ends", () => {
  const t = sidebar("a", "b");
  t.open("inbox");
  t.step("next");
  t.start("c");
  expect(t.rows()).toEqual(["a", "b", "c"]);
  expect([t.step("next"), t.step("next")]).toEqual(["b", "c"]);
  t.step("previous");
  expect(t.route()).toBe("b");

  t.open("inbox");
  expect(t.rows()).toEqual(["a", "c", "b"]);
});

it("ends a walk ten minutes after its last step", () => {
  const t = sidebar("a", "b");
  t.step("next");
  t.step("next");
  vi.advanceTimersByTime(9 * 60_000);
  expect(t.rows()).toEqual(["a", "b"]);
  vi.advanceTimersByTime(60_000);
  expect(t.rows()).toEqual(["b", "a"]);
});

it("keeps quick steps whose navigations have not landed in one walk", () => {
  const t = sidebar("a", "b", "c");
  t.hold.stepTo("a");
  t.hold.stepTo("b");
  t.open("a");
  t.open("b");
  expect(t.rows()).toEqual(["a", "b", "c"]);
});

it("holds after a click for ten seconds, and previous goes to the row shown above", () => {
  const t = sidebar("a", "b", "c");
  t.click("b");
  expect(t.rows()).toEqual(["a", "b", "c"]);
  expect(t.step("previous")).toBe("a");

  const resting = sidebar("a", "b", "c");
  resting.click("b");
  vi.advanceTimersByTime(8_000);
  expect(resting.rows()).toEqual(["a", "b", "c"]);
  vi.advanceTimersByTime(1_000);
  expect(resting.rows()).toEqual(["a", "c", "b"]);
  expect(resting.step("previous")).toBe("c");
});

it("holds while a menu is open, and shows a thread marked there first", () => {
  const t = sidebar("a", "b", "c");
  const menuClosed = t.hold.menuOpened();
  t.open("a");
  vi.advanceTimersByTime(60_000);
  expect(t.rows()).toEqual(["a", "b", "c"]);
  t.mark("c");
  expect(t.rows()).toEqual(["c", "a", "b"]);
  menuClosed();
  expect(t.rows()).toEqual(["c", "b", "a"]);
});
