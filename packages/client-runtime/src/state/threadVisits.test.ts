import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import { Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import type { VisitThreadInput } from "../operations/commands.ts";
import {
  createThreadVisitTracker,
  pickThread,
  VISIT_DISPATCH_THROTTLE_MS,
  VISIT_REPEAT_MS,
} from "./threadVisits.ts";

const environmentId = EnvironmentId.make("env-visits");

interface Shell {
  readonly environmentId: EnvironmentId;
  readonly id: ThreadId;
  readonly updatedAt: string;
  readonly lastVisitedAt?: string | null;
  readonly latestRun: { readonly completedAt: string | null } | null;
  readonly wokeAt?: string | null;
}

interface ServerOptions {
  /** A server that records its own visit time and keeps marks. */
  readonly recordsVisitTime?: boolean;
  readonly restored?: boolean;
}

function at(seconds: number) {
  return `2026-01-01T00:00:${String(seconds).padStart(2, "0")}.000Z`;
}

// Picks and mounted trackers are module state, so each test opens its own thread.
function setup(
  threadName: string,
  initial: Omit<Shell, "environmentId" | "id"> | null,
  { recordsVisitTime = false, restored = false }: ServerOptions = {},
) {
  vi.useFakeTimers({ now: Date.UTC(2026, 0, 1) });
  const threadId = ThreadId.make(threadName);
  const ref = { environmentId, threadId };
  const shellAtom = Atom.make<Shell | null>(
    initial === null ? null : { environmentId, id: threadId, ...initial },
  );
  // Visits the server accepted; offline ones fail without reaching it.
  const visits: Array<VisitThreadInput> = [];
  const localVisits: Array<string> = [];
  let online = true;
  let pendingResult: Effect.Effect<void, string> | undefined;
  const attempts: Array<VisitThreadInput> = [];
  const sessionGenerationAtom = Atom.make(1);
  const { trackerAtom, shownAtom } = createThreadVisitTracker({
    recordsVisitTime: () => recordsVisitTime,
    isRestored: () => restored,
    threadShellAtom: () => shellAtom,
    sessionGenerationAtom: () => sessionGenerationAtom,
    visit: {
      label: "test-visit",
      run: (_registry, value) =>
        Effect.suspend(() => {
          attempts.push(value.input);
          const pending = pendingResult;
          pendingResult = undefined;
          if (online) visits.push(value.input);
          if (pending) return pending;
          if (!online) return Effect.fail("disconnected");
          return Effect.void;
        }),
    },
    markLocalVisit: (_ref, visitedAt) => localVisits.push(visitedAt),
  });
  const registry = AtomRegistry.make();
  return {
    ref,
    visits,
    localVisits,
    attempts,
    deferNextVisit: () => {
      const deferred = Deferred.makeUnsafe<void, string>();
      pendingResult = Deferred.await(deferred);
      return () => Deferred.doneUnsafe(deferred, Effect.fail("disconnected"));
    },
    reconnect: () => registry.set(sessionGenerationAtom, registry.get(sessionGenerationAtom) + 1),
    mount: (shown = true) => {
      registry.mount(shownAtom(ref));
      registry.set(shownAtom(ref), shown);
      return registry.mount(trackerAtom(ref));
    },
    setShown: (shown: boolean) => registry.set(shownAtom(ref), shown),
    setOnline: (value: boolean) => {
      online = value;
    },
    update: (patch: Partial<Shell>) => {
      const current = registry.get(shellAtom);
      registry.set(shellAtom, {
        environmentId,
        id: threadId,
        updatedAt: at(0),
        latestRun: null,
        ...current,
        ...patch,
      });
    },
    [Symbol.dispose]: () => vi.useRealTimers(),
  };
}

it("records the open once, then throttles streaming visits", () => {
  using t = setup("thread-throttle", {
    updatedAt: at(10),
    lastVisitedAt: at(0),
    latestRun: null,
  });
  t.mount();
  expect(t.visits).toEqual([{ threadId: t.ref.threadId, visitedAt: at(10), opened: true }]);

  vi.advanceTimersByTime(1_000);
  t.update({ updatedAt: at(11) });
  t.update({ updatedAt: at(12) });
  expect(t.visits).toHaveLength(1);

  vi.advanceTimersByTime(VISIT_DISPATCH_THROTTLE_MS - 1_000);
  expect(t.visits.slice(1)).toEqual([
    { threadId: t.ref.threadId, visitedAt: at(12), opened: false },
  ]);
});

it("sends an unseen completion without waiting for the throttle", () => {
  using t = setup("thread-completion", {
    updatedAt: at(10),
    lastVisitedAt: at(0),
    latestRun: null,
  });
  t.mount();
  t.update({ updatedAt: at(20), latestRun: { completedAt: at(20) } });
  expect(t.visits.slice(1)).toEqual([
    { threadId: t.ref.threadId, visitedAt: at(20), opened: false },
  ]);
});

it("sends one open for a palette pick, with its query", () => {
  using t = setup("thread-palette", { updatedAt: at(10), lastVisitedAt: at(0), latestRun: null });
  pickThread(t.ref, "upl");
  t.mount();
  // The navigation reports the same pick again.
  pickThread(t.ref);
  expect(t.visits).toEqual([
    { threadId: t.ref.threadId, visitedAt: at(10), opened: true, searchQuery: "upl" },
  ]);
});

it("keeps a mark-unread on the open thread until new activity lands", () => {
  using t = setup("thread-unread", { updatedAt: at(10), lastVisitedAt: at(0), latestRun: null });
  t.mount();
  t.update({ lastVisitedAt: at(10) });
  t.update({ lastVisitedAt: at(5) });
  vi.advanceTimersByTime(VISIT_DISPATCH_THROTTLE_MS);
  expect(t.visits).toHaveLength(1);

  t.update({ updatedAt: at(30) });
  expect(t.visits.slice(1)).toEqual([
    { threadId: t.ref.threadId, visitedAt: at(30), opened: false },
  ]);
});

it("keeps a mark-unread on a read thread through an older snapshot", () => {
  using t = setup("thread-unread-reopened", {
    updatedAt: at(10),
    lastVisitedAt: at(10),
    latestRun: { completedAt: at(9) },
  });
  t.mount();
  t.update({ lastVisitedAt: at(8) });
  vi.advanceTimersByTime(VISIT_DISPATCH_THROTTLE_MS);
  expect(t.visits).toHaveLength(1);

  // An authoritative snapshot can briefly replace the row with an older one.
  t.update({ updatedAt: at(5), lastVisitedAt: at(5), latestRun: { completedAt: at(4) } });
  t.update({ updatedAt: at(10), lastVisitedAt: at(8), latestRun: { completedAt: at(9) } });
  vi.advanceTimersByTime(VISIT_DISPATCH_THROTTLE_MS);
  expect(t.visits).toHaveLength(1);
});

it("keeps mark unread sticky after an expired wake is retired", () => {
  using t = setup("thread-unread-retired-wake", {
    updatedAt: at(10),
    lastVisitedAt: at(0),
    latestRun: { completedAt: at(9) },
    wokeAt: at(15),
  });
  t.mount();
  expect(t.visits).toEqual([{ threadId: t.ref.threadId, visitedAt: at(15), opened: true }]);
  t.update({ lastVisitedAt: at(15) });
  t.update({ lastVisitedAt: at(8), wokeAt: null });
  vi.advanceTimersByTime(VISIT_DISPATCH_THROTTLE_MS);
  expect(t.visits).toHaveLength(1);

  t.update({ updatedAt: at(30) });
  expect(t.visits.slice(1)).toEqual([
    { threadId: t.ref.threadId, visitedAt: at(30), opened: false },
  ]);
});

it("waits for the shell and records local visits for servers without tracking", () => {
  using t = setup("thread-local", null);
  t.mount();
  expect(t.visits).toEqual([]);
  t.update({ updatedAt: at(10), latestRun: null });
  t.update({ updatedAt: at(11) });
  expect(t.visits).toEqual([]);
  expect(t.localVisits).toEqual([at(10), at(11)]);
});

it("drops a pending visit when the thread is no longer viewed", () => {
  using t = setup("thread-unmount", { updatedAt: at(10), lastVisitedAt: at(0), latestRun: null });
  const unmount = t.mount();
  t.update({ updatedAt: at(11) });
  unmount();
  vi.advanceTimersByTime(VISIT_DISPATCH_THROTTLE_MS);
  expect(t.visits).toHaveLength(1);
});

it("sends the open with the first visit when the shell arrives after the thread is shown", () => {
  using t = setup("thread-shell-missing", null);
  t.mount();
  expect(t.visits).toEqual([]);

  t.update({ updatedAt: at(10), lastVisitedAt: at(0), latestRun: null });
  expect(t.visits).toEqual([{ threadId: t.ref.threadId, visitedAt: at(10), opened: true }]);

  t.update({ updatedAt: at(10), lastVisitedAt: at(10) });
  vi.advanceTimersByTime(VISIT_DISPATCH_THROTTLE_MS);
  expect(t.visits).toHaveLength(1);
});

it("advances the watermark to a wake without waiting for the throttle", () => {
  using t = setup("thread-wake", { updatedAt: at(10), lastVisitedAt: at(0), latestRun: null });
  t.mount();
  t.update({ wokeAt: at(15) });
  expect(t.visits.slice(1)).toEqual([
    { threadId: t.ref.threadId, visitedAt: at(15), opened: false },
  ]);

  vi.advanceTimersByTime(1_000);
  t.update({ updatedAt: at(16) });
  expect(t.visits).toHaveLength(2);
});

it("retries a failed visit when the same shell returns after reconnect", async () => {
  using t = setup("thread-retry-failed", {
    updatedAt: at(10),
    lastVisitedAt: at(0),
    latestRun: null,
  });
  t.setOnline(false);
  t.mount();
  await vi.advanceTimersByTimeAsync(0);
  expect(t.visits).toEqual([]);

  t.setOnline(true);
  t.reconnect();
  await vi.advanceTimersByTimeAsync(VISIT_DISPATCH_THROTTLE_MS);
  expect(t.visits).toEqual([
    {
      threadId: t.ref.threadId,
      visitedAt: at(10),
      opened: true,
      openedAgoMs: VISIT_DISPATCH_THROTTLE_MS,
    },
  ]);
});

it("does not retry a failed visit the server already shows as seen", async () => {
  using t = setup("thread-failed-seen", {
    updatedAt: at(10),
    lastVisitedAt: at(0),
    latestRun: null,
  });
  t.setOnline(false);
  t.mount();
  t.update({ lastVisitedAt: at(10) });
  await vi.advanceTimersByTimeAsync(0);

  t.setOnline(true);
  t.reconnect();
  t.update({ lastVisitedAt: at(0) });
  await vi.advanceTimersByTimeAsync(VISIT_DISPATCH_THROTTLE_MS);
  expect(t.visits).toEqual([]);
});

it("preserves mark unread when an accepted visit fails after the rewind", async () => {
  using t = setup("thread-accepted-rewound-failure", {
    updatedAt: at(10),
    lastVisitedAt: at(0),
    latestRun: null,
  });
  const fail = t.deferNextVisit();
  t.mount();
  t.update({ lastVisitedAt: at(10) });
  t.update({ lastVisitedAt: at(5) });
  fail();
  await vi.advanceTimersByTimeAsync(0);
  t.reconnect();
  t.update({});
  await vi.advanceTimersByTimeAsync(VISIT_DISPATCH_THROTTLE_MS);
  expect(t.attempts).toEqual([{ threadId: t.ref.threadId, visitedAt: at(10), opened: true }]);
});

it.each(["unchanged shell", "new shell snapshot"] as const)(
  "retries with %s when reconnect arrives before the pending visit fails",
  async (snapshot) => {
    using t = setup(`thread-reconnect-before-failure-${snapshot}`, {
      updatedAt: at(10),
      lastVisitedAt: at(0),
      latestRun: null,
    });
    t.setOnline(false);
    const fail = t.deferNextVisit();
    t.mount();
    t.setOnline(true);
    t.reconnect();
    if (snapshot === "new shell snapshot") t.update({});
    fail();
    await vi.advanceTimersByTimeAsync(VISIT_DISPATCH_THROTTLE_MS);
    expect(t.visits).toEqual([
      {
        threadId: t.ref.threadId,
        visitedAt: at(10),
        opened: true,
        openedAgoMs: VISIT_DISPATCH_THROTTLE_MS,
      },
    ]);
  },
);

it("retries rejected opens only once per connection generation", async () => {
  using t = setup("thread-rejection-throttle", {
    updatedAt: at(10),
    lastVisitedAt: at(0),
    latestRun: null,
  });
  t.setOnline(false);
  t.mount();
  await vi.advanceTimersByTimeAsync(0);
  for (let second = 1; second < 10; second++) {
    await vi.advanceTimersByTimeAsync(1_000);
    t.update({});
    await vi.advanceTimersByTimeAsync(0);
  }
  expect(t.attempts).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(t.attempts).toHaveLength(1);
  t.reconnect();
  await vi.advanceTimersByTimeAsync(0);
  expect(t.attempts).toHaveLength(2);
  t.update({ updatedAt: at(20), latestRun: { completedAt: at(20) } });
  await vi.advanceTimersByTimeAsync(3 * VISIT_DISPATCH_THROTTLE_MS);
  expect(t.attempts).toHaveLength(2);
});

const NEVER_SEEN = "1970-01-01T00:00:00.000Z";
const CAPABLE = { recordsVisitTime: true };

it("repeats the visit of a quiet thread only while it shows", () => {
  using t = setup(
    "thread-quiet",
    { updatedAt: at(0), lastVisitedAt: at(0), latestRun: null },
    CAPABLE,
  );
  t.mount(false);
  vi.advanceTimersByTime(VISIT_REPEAT_MS);
  expect(t.visits).toEqual([]);

  t.setShown(true);
  expect(t.visits).toEqual([
    { threadId: t.ref.threadId, visitedAt: at(0), opened: true, openedAgoMs: VISIT_REPEAT_MS },
  ]);
  t.update({ lastVisitedAt: at(1) });
  vi.advanceTimersByTime(VISIT_REPEAT_MS);
  expect(t.visits.slice(1)).toEqual([
    { threadId: t.ref.threadId, visitedAt: at(0), opened: false },
  ]);

  // Covered by Settings or another screen: no visit, and uncovering it is no open.
  t.update({ lastVisitedAt: at(2) });
  t.setShown(false);
  vi.advanceTimersByTime(3 * VISIT_REPEAT_MS);
  expect(t.visits).toHaveLength(2);
  t.setShown(true);
  vi.advanceTimersByTime(0);
  expect(t.visits.slice(2)).toEqual([
    { threadId: t.ref.threadId, visitedAt: at(0), opened: false },
  ]);
});

it("keeps a mark through activity and returning, until the user picks the thread again", () => {
  using t = setup(
    "thread-unread-working",
    { updatedAt: at(1), lastVisitedAt: at(0), latestRun: null },
    CAPABLE,
  );
  t.mount();
  t.update({ lastVisitedAt: at(1) });
  t.update({ lastVisitedAt: NEVER_SEEN });
  for (let second = 2; second < 50; second++) {
    vi.advanceTimersByTime(1_000);
    t.update({ updatedAt: at(second) });
  }
  t.update({ updatedAt: at(51), latestRun: { completedAt: at(51) } });
  t.setShown(false);
  t.setShown(true);
  vi.advanceTimersByTime(2 * VISIT_REPEAT_MS);
  expect(t.visits).toHaveLength(1);

  pickThread(t.ref);
  expect(t.visits.slice(1)).toEqual([
    { threadId: t.ref.threadId, visitedAt: at(51), opened: true },
  ]);
});

it("says a restored thread was not opened by the user", () => {
  using t = setup(
    "thread-restored",
    { updatedAt: at(1), lastVisitedAt: NEVER_SEEN, latestRun: null },
    { ...CAPABLE, restored: true },
  );
  t.mount();
  expect(t.visits).toEqual([
    { threadId: t.ref.threadId, visitedAt: at(1), opened: true, openedAgoMs: null },
  ]);
  pickThread(t.ref);
  expect(t.visits.slice(1)).toEqual([{ threadId: t.ref.threadId, visitedAt: at(1), opened: true }]);
});

it("retries a failed open of a seen thread with the time the user opened it", async () => {
  using t = setup(
    "thread-retry-aged",
    { updatedAt: at(1), lastVisitedAt: at(1), latestRun: null },
    CAPABLE,
  );
  t.setOnline(false);
  t.mount();
  await vi.advanceTimersByTimeAsync(40_000);
  // Someone marks it unread meanwhile; the server compares the times.
  t.update({ lastVisitedAt: NEVER_SEEN });
  t.setOnline(true);
  t.reconnect();
  expect(t.visits).toEqual([
    { threadId: t.ref.threadId, visitedAt: at(1), opened: true, openedAgoMs: 40_000 },
  ]);
});

it("tells an older server the time, since it records what it is sent", () => {
  using t = setup("thread-older-server", {
    updatedAt: at(0),
    lastVisitedAt: at(0),
    latestRun: { completedAt: null },
  });
  vi.advanceTimersByTime(30_000);
  t.mount();
  expect(t.visits).toEqual([{ threadId: t.ref.threadId, visitedAt: at(30), opened: true }]);
  t.update({ lastVisitedAt: at(30) });
  vi.advanceTimersByTime(3 * VISIT_REPEAT_MS);
  expect(t.visits).toHaveLength(1);
});
