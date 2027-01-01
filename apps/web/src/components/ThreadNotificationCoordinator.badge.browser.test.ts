import type { AnyRouter } from "@tanstack/react-router";
import { EnvironmentId, type OrchestrationV2InboxStatus } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { fakeTimers, stubGlobal } from "../../test/render";
import { RELEASED_COMPLETION_GRACE_MS } from "./ThreadNotificationCoordinator.logic";

const state = vi.hoisted(() => ({
  mode: "notifications",
  inApp: false,
  toast: vi.fn(),
  closeToast: vi.fn(),
  shells: null as unknown as { set: (id: string, value: unknown) => void },
  navigate: vi.fn(),
  sound: vi.fn(),
  unlock: vi.fn(),
  badge: vi.fn(),
  settingsListeners: new Set<() => void>(),
}));
vi.mock("./ui/toast", () => ({ toastManager: { add: state.toast, close: state.closeToast } }));
vi.mock(import("../state/shell"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentShell: {
      ...actual.environmentShell,
      stateValueAtom: ((id: string) => shellAtom(id)) as never,
    },
  };
});
vi.mock(import("../state/presentation"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentSummaries: {
      ...actual.environmentSummaries,
      // Read lazily: the factory runs before this module's own bindings exist.
      get environmentIdsAtom() {
        return environmentIdsAtom as never;
      },
    },
  };
});
vi.mock(import("../state/threads"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentThreadShells: {
      ...actual.environmentThreadShells,
      pendingSubagentRequestsAtom: (() => requestsAtom) as never,
      childThreadInputsAtom: (() => childInputsAtom) as never,
      threadShellAtom: (() => childShellAtom) as never,
      get remoteWorkAtom() {
        return remoteWorkAtom as never;
      },
      get delegatedUnderParentAtom() {
        return noDelegatedAtom as never;
      },
    },
  };
});
vi.mock(import("../hooks/useSettings"), async (original) => ({
  ...(await original()),
  subscribeClientSettings: ((listener: () => void) => {
    state.settingsListeners.add(listener);
    return () => state.settingsListeners.delete(listener);
  }) as never,
  getClientSettings: (() => ({
    notificationMode: state.mode,
    inAppNotificationsEnabled: state.inApp,
  })) as never,
}));
vi.mock(import("../threadNotifications"), async (original) => ({
  ...(await original()),
  playNotificationSound: state.sound,
  unlockNotificationAudio: state.unlock,
  setNotificationBadge: state.badge,
}));

import { startThreadNotifications } from "./ThreadNotificationCoordinator";

let registry: AtomRegistry.AtomRegistry;
const shellAtom = Atom.family((_id: string) => Atom.make<unknown>(null));
const environmentIdsAtom = Atom.make<ReadonlyArray<string>>([]);
const requestsAtom = Atom.make<ReadonlyMap<string, string>>(new Map());
const childInputsAtom = Atom.make<ReadonlyArray<unknown>>([]);
const childShellAtom = Atom.make<unknown>(null);
const remoteWorkAtom = Atom.make<ReadonlySet<string>>(new Set<string>());
const noDelegatedAtom = Atom.make<ReadonlySet<string>>(new Set<string>());
state.shells = { set: (id, value) => registry.set(shellAtom(id), value) };

class TestNotification extends EventTarget {
  static permission = "granted";
  static sent: TestNotification[] = [];
  close = vi.fn();
  get tag() {
    return this.options.tag ?? "";
  }
  constructor(
    readonly title: string,
    readonly options: NotificationOptions,
  ) {
    super();
    TestNotification.sent.push(this);
  }
}

const thread = {
  id: "thread",
  title: "Test thread",
  archivedAt: null as string | null,
  hasPendingApprovals: false,
  hasPendingUserInput: false,
  pendingRequestId: "request-1",
  session: null as { status: string } | null,
  latestTurn: { turnId: "turn", state: "running", completedAt: null as string | null },
};
let focused = false;
let visibility = "visible";

const SHELL_NOW = DateTime.makeUnsafe("2026-09-13T07:00:00.000Z");

function toV2ThreadShell(input: typeof thread) {
  const latestTurn = input.latestTurn;
  return {
    id: input.id,
    projectId: "project",
    title: input.title,
    providerInstanceId: "codex",
    modelSelection: { instanceId: "codex", model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: {
      rootThreadId: input.id,
      parentThreadId: null,
      relationshipToParent: null,
    },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    latestRunId: latestTurn.turnId,
    activeRunId: null,
    status:
      latestTurn.state === "completed"
        ? "completed"
        : latestTurn.state === "error" || input.session?.status === "error"
          ? "failed"
          : "running",
    pendingRuntimeRequest: input.hasPendingUserInput
      ? { id: input.pendingRequestId, kind: "user_input", createdAt: SHELL_NOW }
      : input.hasPendingApprovals
        ? { id: input.pendingRequestId, kind: "command", createdAt: SHELL_NOW }
        : null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: SHELL_NOW,
    updatedAt: SHELL_NOW,
    latestRunRequestedAt: SHELL_NOW,
    latestRunStartedAt: SHELL_NOW,
    latestRunCompletedAt: latestTurn.completedAt
      ? DateTime.makeUnsafe(latestTurn.completedAt)
      : undefined,
    archivedAt: input.archivedAt ? DateTime.makeUnsafe(input.archivedAt) : null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
}

function shell(overrides: Partial<typeof thread> = {}, ...others: Partial<typeof thread>[]) {
  return {
    status: "live",
    snapshot: Option.some({
      threads: [overrides, ...others].map((override) =>
        toV2ThreadShell({ ...thread, ...override }),
      ),
    }),
  };
}
// The mocked modules read `state` and the focus flags, so every test resets them before
// starting the service.
function setup() {
  vi.clearAllMocks();
  const stack = new AsyncDisposableStack();
  registry = AtomRegistry.make();
  const testRegistry = registry;
  stack.defer(() => testRegistry.dispose());
  state.mode = "notifications";
  state.inApp = false;
  state.settingsListeners.clear();
  registry.set(environmentIdsAtom, ["one", "two"]);
  state.shells.set("one", shell());
  state.shells.set("two", shell());
  focused = false;
  visibility = "visible";
  TestNotification.permission = "granted";
  TestNotification.sent = [];
  stack.use(stubGlobal("Notification", TestNotification));
  stack.use(vi.spyOn(window, "focus").mockImplementation(() => undefined));
  stack.use(vi.spyOn(document, "hasFocus").mockImplementation(() => focused));
  stack.use(
    vi
      .spyOn(document, "visibilityState", "get")
      .mockImplementation(() => visibility as DocumentVisibilityState),
  );
  const routeListeners = new Set<() => void>();
  const route = { params: {} as Record<string, string> };
  const router = {
    state: { matches: [route] },
    navigate: state.navigate,
    subscribe: (_event: string, listener: () => void) => {
      routeListeners.add(listener);
      return () => routeListeners.delete(listener);
    },
  } as unknown as AnyRouter;
  return {
    start: () => {
      stack.defer(startThreadNotifications(testRegistry, router));
    },
    setEnvironmentIds: (ids: ReadonlyArray<string>) => testRegistry.set(environmentIdsAtom, ids),
    openThread: (environmentId: string, threadId: string) => {
      route.params = { environmentId, threadId };
      for (const listener of routeListeners) listener();
    },
    changeSettings: () => {
      for (const listener of state.settingsListeners) listener();
    },
    [Symbol.asyncDispose]: () => stack.disposeAsync(),
  };
}

it.each(["hasPendingApprovals", "hasPendingUserInput"] as const)(
  "badges %s and clears when notifications are disabled",
  async (flag) => {
    await using app = setup();
    app.start();
    state.shells.set("one", shell({ [flag]: true }));
    expect(state.badge).toHaveBeenLastCalledWith(1);
    const notification = TestNotification.sent[0]!;
    notification.dispatchEvent(new Event("click"));
    expect(state.navigate).toHaveBeenCalledWith({
      to: "/$environmentId/$threadId",
      params: { environmentId: EnvironmentId.make("one"), threadId: "thread" },
    });
    state.mode = "sound";
    app.changeSettings();
    expect(state.badge).toHaveBeenLastCalledWith(0);
    expect(notification.close).toHaveBeenCalled();
  },
);

it.each(["hasPendingApprovals", "hasPendingUserInput"] as const)(
  "notifies once per %s request, not again as queued runs start behind it",
  async (flag) => {
    await using app = setup();
    app.start();
    const waiting = (turnId: string, pendingRequestId: string) =>
      shell({
        [flag]: true,
        pendingRequestId,
        latestTurn: { turnId, state: "running", completedAt: null },
      });
    state.shells.set("one", waiting("turn-1", "request-1"));
    state.shells.set("one", waiting("turn-2", "request-1"));
    state.shells.set("one", waiting("turn-2", "request-2"));
    const title = flag === "hasPendingApprovals" ? "Approval needed" : "Input needed";
    expect(TestNotification.sent.map(({ title }) => title)).toEqual([title, title]);
  },
);

it("names a subagent asking for approval through its parent and opens it", async () => {
  await using app = setup();
  app.start();
  registry.set(childInputsAtom, [
    {
      environmentId: "two",
      id: "child",
      title: "Fix flaky test",
      hasPendingApprovals: true,
      lineage: { sideChat: false },
    },
  ]);
  registry.set(requestsAtom, new Map([["thread", "approval"]]));
  const [notification] = TestNotification.sent;
  expect([notification?.title, notification?.options.body]).toEqual([
    "Approval needed",
    "Fix flaky test (in Test thread)",
  ]);
  notification!.dispatchEvent(new Event("click"));
  expect(state.navigate).toHaveBeenCalledWith({
    to: "/$environmentId/$threadId",
    params: { environmentId: "two", threadId: "child" },
  });
});

it("opens the child that needs a private answer, skipping questions for its coordinator", async () => {
  await using app = setup();
  app.start();
  registry.set(
    childInputsAtom,
    [false, true].map((userOnly) => ({
      environmentId: "two",
      id: userOnly ? "secret" : "internal",
      title: userOnly ? "Sign in" : "Internal question",
      hasPendingUserInput: true,
      source: { pendingRuntimeRequest: { userOnly } },
      lineage: { sideChat: false },
    })),
  );
  registry.set(requestsAtom, new Map([["thread", "user_input"]]));
  expect(TestNotification.sent[0]?.options.body).toBe("Sign in (in Test thread)");
  TestNotification.sent[0]!.dispatchEvent(new Event("click"));
  expect(state.navigate).toHaveBeenCalledWith({
    to: "/$environmentId/$threadId",
    params: { environmentId: "two", threadId: "secret" },
  });
});

it("keeps a completed parent quiet while a remote child works and cancels the alert on continuation", async () => {
  await using app = setup();
  using _timers = fakeTimers();
  app.start();
  const stopped = shell({
    latestTurn: { turnId: "turn", state: "completed", completedAt: "2026-09-13T07:00:01.000Z" },
  });
  state.shells.set("one", stopped);
  registry.set(remoteWorkAtom, new Set(["one\u0000thread"]));
  vi.advanceTimersByTime(RELEASED_COMPLETION_GRACE_MS);
  expect(TestNotification.sent).toHaveLength(0);
  registry.set(remoteWorkAtom, new Set());
  vi.advanceTimersByTime(RELEASED_COMPLETION_GRACE_MS - 1);
  state.shells.set("one", shell());
  vi.advanceTimersByTime(RELEASED_COMPLETION_GRACE_MS);
  expect(TestNotification.sent).toHaveLength(0);
  state.shells.set("one", shell({ hasPendingUserInput: true }));
  expect(TestNotification.sent.map((sent) => sent.title)).toEqual(["Input needed"]);
});

it.each(["auto", "manual", "read"])(
  "only alerts for an unseen result after %s during the grace",
  async (action) => {
    await using app = setup();
    using _timers = fakeTimers();
    app.start();
    const stopped = {
      ...thread,
      latestTurn: { turnId: "turn", state: "completed", completedAt: "2026-09-13T07:00:01.000Z" },
    };
    state.shells.set("one", shell(stopped));
    const later = DateTime.makeUnsafe("2026-09-13T07:00:02.000Z");
    const result = toV2ThreadShell(stopped);
    state.shells.set("one", {
      status: "live",
      snapshot: Option.some({
        threads: [
          {
            ...result,
            ...(action === "read"
              ? { lastVisitedAt: later }
              : {
                  settledOverride: "settled",
                  settledAt: action === "auto" ? result.latestRunCompletedAt : later,
                }),
          },
        ],
      }),
    });
    vi.advanceTimersByTime(RELEASED_COMPLETION_GRACE_MS);
    expect(TestNotification.sent).toHaveLength(action === "auto" ? 1 : 0);
  },
);

const status = { asks: [], waitingFor: [], followUps: [], askedAt: null };
/** A thread whose run ended at the given second, with what its agent recorded for the inbox. */
const reported = (
  second: number,
  inboxStatus: Partial<OrchestrationV2InboxStatus>,
  fields: Record<string, unknown> = {},
) => {
  const completedAt = `2026-09-13T07:00:${String(second).padStart(2, "0")}.000Z`;
  const latestTurn = { turnId: `turn-${second}`, state: "completed", completedAt };
  return {
    status: "live",
    snapshot: Option.some({
      threads: [
        {
          ...toV2ThreadShell({ ...thread, latestTurn }),
          inboxStatus: { ...status, ...inboxStatus },
          ...fields,
        },
      ],
    }),
  };
};
const sent = () => TestNotification.sent.map(({ title, options }) => [title, options.body]);
const wait = { what: "the fix", until: "2026-09-13T08:00:00.000Z" };

it.each([
  ["asks", { asks: ["Which order?", "And when?"], followUps: ["Tidy up"] }, "Input needed"],
  ["recommends something", { followUps: ["Tidy up"] }, "Thread completed"],
  ["is done", {}, "Thread completed"],
])("says what the card says when a thread %s", async (_, inboxStatus, title) => {
  await using app = setup();
  using _timers = fakeTimers();
  state.mode = "notifications-and-sound";
  app.start();
  state.shells.set("one", reported(1, inboxStatus));
  vi.advanceTimersByTime(RELEASED_COMPLETION_GRACE_MS);
  const { asks = [], followUps = [] } = inboxStatus as Partial<OrchestrationV2InboxStatus>;
  const lines = [
    ...asks.map((text) => `For you: ${text}`),
    ...followUps.map((text) => `Follow-up: ${text}`),
  ];
  expect(sent()).toEqual([
    [title, ["Test thread", ...(lines.length === 0 ? ["Ready to settle"] : lines)].join("\n")],
  ]);
  const sound = title === "Input needed" ? "input" : "completion";
  expect(state.sound).toHaveBeenCalledWith(sound, expect.any(Function));
});

it("adds the question a prompt asks", async () => {
  await using app = setup();
  app.start();
  const request = { id: "request", kind: "user_input", createdAt: SHELL_NOW };
  const pendingRuntimeRequest = { ...request, questions: ["Which region?"] };
  state.shells.set("one", reported(1, {}, { status: "running", pendingRuntimeRequest }));
  expect(sent()).toEqual([["Input needed", "Test thread\nFor you: Which region?"]]);
});

it("adds the question a side chat asks through its parent", async () => {
  await using app = setup();
  app.start();
  const child = { environmentId: "one", id: "side", title: "Side chat", hasPendingUserInput: true };
  registry.set(childInputsAtom, [
    { ...child, lineage: { sideChat: true }, pendingQuestions: ["An answered one?"] },
  ]);
  registry.set(childShellAtom, { ...child, pendingQuestions: ["Which region?"] });
  registry.set(requestsAtom, new Map([["thread", "user_input"]]));
  expect(sent()[0]).toEqual(["Input needed", "Side chat (in Test thread)\nFor you: Which region?"]);
});

it("names the wait that just ran out first, on a notification Windows keeps", async () => {
  await using app = setup();
  using _timers = fakeTimers();
  using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
  vi.setSystemTime("2026-09-13T07:00:00.000Z");
  app.start();
  const review = { what: "a review", until: "2026-09-13T09:00:00.000Z" };
  state.shells.set("one", reported(1, { asks: ["Which order?"], waitingFor: [wait, review] }));
  vi.advanceTimersByTime(3 * 60 * 60_000);
  expect(sent()).toEqual([
    ["Input needed", "Test thread\nFor you: Which order?"],
    ["Overdue", "Test thread\nOverdue: the fix\nFor you: Which order?"],
    ["Overdue", "Test thread\nOverdue: a review\nFor you: Which order?\nOverdue: the fix"],
  ]);
  expect(TestNotification.sent.map(({ options }) => options.requireInteraction)).toEqual([
    true,
    true,
    true,
  ]);
});

it("stays quiet while a thread only waits, until the wait takes too long", async () => {
  await using app = setup();
  using _timers = fakeTimers();
  vi.setSystemTime("2026-09-13T07:00:00.000Z");
  app.start();
  state.shells.set("one", reported(1, { waitingFor: [wait] }));
  vi.advanceTimersByTime(59 * 60_000);
  expect(sent()).toEqual([]);
  vi.advanceTimersByTime(60_000 + RELEASED_COMPLETION_GRACE_MS);
  expect(sent()).toEqual([["Overdue", "Test thread\nOverdue: the fix"]]);
  vi.advanceTimersByTime(60 * 60_000);
  expect(sent()).toHaveLength(1);
});

it.each([
  [
    "a suggested message",
    { suggestion: { id: "s", headline: "Merge it?", reason: "", drafts: [], order: 1 } },
  ],
  [
    "an unread answer",
    {
      latestUserAuthoredRunCompletedAt: DateTime.makeUnsafe("2026-09-13T07:00:01.000Z"),
      lastVisitedAt: SHELL_NOW,
    },
  ],
])("alerts for %s in a thread that waits", async (_, fields) => {
  await using app = setup();
  using _timers = fakeTimers();
  vi.setSystemTime("2026-09-13T07:00:00.000Z");
  app.start();
  state.shells.set("one", reported(1, { waitingFor: [wait] }, fields));
  vi.advanceTimersByTime(RELEASED_COMPLETION_GRACE_MS);
  expect(sent()).toEqual([["Thread completed", "Test thread"]]);
});

it.each([
  ["after the user stopped its run", "2026-09-13T08:00:00.000Z", { latestRunStopRequested: true }],
  [
    "while a run went on and subagents still work",
    "2026-09-13T07:00:00.500Z",
    { pendingBackgroundTasks: [{ taskId: "task", kind: "subagent" }] },
  ],
])("calls a wait overdue that ran out %s", async (_, until, fields) => {
  await using app = setup();
  using _timers = fakeTimers();
  vi.setSystemTime("2026-09-13T07:00:01.000Z");
  app.start();
  // A linked machine also works for the second one, whose card shows its own background work.
  if ("pendingBackgroundTasks" in fields)
    registry.set(remoteWorkAtom, new Set(["one\u0000thread"]));
  state.shells.set("one", reported(1, { waitingFor: [{ ...wait, until }] }, fields));
  vi.advanceTimersByTime(60 * 60_000 + RELEASED_COMPLETION_GRACE_MS);
  expect(sent()).toEqual([["Overdue", "Test thread\nOverdue: the fix"]]);
});

it.each(["was open when the app started", "the user has read"])(
  "doesn't repeat a question that %s",
  async (known) => {
    await using app = setup();
    using _timers = fakeTimers();
    const ask = { asks: ["Which order?"], askedAt: "2026-09-13T07:00:01.000Z" };
    const read = known === "the user has read";
    const working = {
      pendingBackgroundTasks: [{ taskId: "task", kind: "subagent" }],
      lastVisitedAt: read ? DateTime.makeUnsafe("2026-09-13T07:00:01.500Z") : null,
    };
    if (read) app.start();
    state.shells.set("one", reported(1, ask, working));
    if (!read) app.start();
    state.shells.set("one", reported(2, ask, working));
    vi.advanceTimersByTime(RELEASED_COMPLETION_GRACE_MS);
    expect(sent()).toEqual([]);
  },
);

it("asks at once while subagents work, and again only for something new", async () => {
  await using app = setup();
  using _timers = fakeTimers();
  app.start();
  const working = { pendingBackgroundTasks: [{ taskId: "task", kind: "subagent" }] };
  const steps = [
    [1, {}, working, 0],
    [2, { asks: ["Which order?"], askedAt: "2026-09-13T07:00:02.000Z" }, working, 1],
    // A subagent returned, and its run ended with the same question.
    [3, { asks: ["Which order?"], askedAt: "2026-09-13T07:00:02.000Z" }, working, 1],
    [4, { asks: ["Which order?"], askedAt: "2026-09-13T07:00:04.000Z" }, working, 2],
    [5, { asks: ["Which order?", "When?"], askedAt: "2026-09-13T07:00:05.000Z" }, working, 3],
    // The user took a line off the card, which is no news to them.
    [6, { asks: ["Which order?"], askedAt: "2026-09-13T07:00:05.000Z" }, working, 3],
    [7, { asks: ["Which order?"], askedAt: "2026-09-13T07:00:05.000Z" }, {}, 4],
  ] as const;
  for (const [second, inboxStatus, fields, count] of steps) {
    state.shells.set("one", reported(second, inboxStatus, fields));
    vi.advanceTimersByTime(RELEASED_COMPLETION_GRACE_MS);
    expect(sent()).toHaveLength(count);
  }
});

it("skips a failure followed by a retry and announces a failure that persists", async () => {
  await using app = setup();
  using _timers = fakeTimers();
  app.start();
  state.shells.set(
    "one",
    shell({
      latestTurn: { turnId: "attempt", state: "error", completedAt: "2026-09-13T07:00:01.000Z" },
    }),
  );
  vi.advanceTimersByTime(RELEASED_COMPLETION_GRACE_MS - 1);
  state.shells.set("one", shell());
  vi.advanceTimersByTime(RELEASED_COMPLETION_GRACE_MS);
  expect(TestNotification.sent).toHaveLength(0);
  state.shells.set(
    "one",
    shell({
      latestTurn: { turnId: "retry", state: "error", completedAt: "2026-09-13T07:00:10.000Z" },
    }),
  );
  vi.advanceTimersByTime(RELEASED_COMPLETION_GRACE_MS);
  expect(TestNotification.sent.map(({ title }) => title)).toEqual(["Thread failed"]);
});

it("presents a completion and sound only after the thread stays idle", async () => {
  await using app = setup();
  using _timers = fakeTimers();
  state.mode = "notifications-and-sound";
  app.start();
  state.shells.set(
    "one",
    shell({
      latestTurn: { turnId: "turn", state: "completed", completedAt: "2026-09-13T07:00:01.000Z" },
    }),
  );
  expect(TestNotification.sent).toHaveLength(0);
  expect(state.sound).not.toHaveBeenCalled();
  vi.advanceTimersByTime(RELEASED_COMPLETION_GRACE_MS);
  expect(TestNotification.sent.map((sent) => [sent.title, sent.options.body])).toEqual([
    ["Thread completed", "Test thread"],
  ]);
  expect(state.sound).toHaveBeenCalledWith("completion", expect.any(Function));
});

it.each([
  { client: "desktop app", when: "at startup", bridge: {}, beforeGesture: 1 },
  { client: "browser", when: "on the first gesture", bridge: undefined, beforeGesture: 0 },
])("readies notification sound in the $client $when", async ({ bridge, beforeGesture }) => {
  await using app = setup();
  using _bridge = stubGlobal("desktopBridge", bridge);
  state.mode = "sound";
  app.start();
  expect(state.unlock).toHaveBeenCalledTimes(beforeGesture);
  document.dispatchEvent(new Event("pointerdown"));
  expect(state.unlock).toHaveBeenCalledTimes(beforeGesture + 1);
});

it.each([false, true])(
  "presents one completion when a monitor ends with a final wake (disconnected: %s)",
  async (disconnect) => {
    await using app = setup();
    using _timers = fakeTimers();
    state.mode = "notifications-and-sound";
    app.start();
    const watching = (
      turnId: string,
      turnState: string,
      completedAt: string | null,
      latestRunBackgroundWake: boolean,
      pendingBackgroundTasks: ReadonlyArray<{ taskId: string; kind: "monitor" }>,
    ) => ({
      status: "live",
      snapshot: Option.some({
        threads: [
          {
            ...toV2ThreadShell({
              ...thread,
              latestTurn: { turnId, state: turnState, completedAt },
            }),
            latestRunBackgroundWake,
            pendingBackgroundTasks,
          },
        ],
      }),
    });
    const monitor = [{ taskId: "watch", kind: "monitor" as const }];
    const titles = () => TestNotification.sent.map(({ title }) => title);
    state.shells.set(
      "one",
      watching("turn", "completed", "2026-09-13T07:00:01.000Z", false, monitor),
    );
    vi.advanceTimersByTime(RELEASED_COMPLETION_GRACE_MS);
    expect(titles()).toEqual(["Thread completed"]);

    state.shells.set("one", watching("wake", "running", null, true, monitor));
    state.shells.set(
      "one",
      watching("wake", "completed", "2026-09-13T07:00:09.000Z", true, monitor),
    );
    expect(titles()).toEqual(["Thread completed"]);

    // The adapter drains the roster before the final wake starts.
    state.shells.set("one", watching("wake", "completed", "2026-09-13T07:00:09.000Z", true, []));
    expect(titles()).toEqual(["Thread completed"]);
    if (disconnect) {
      state.shells.set("one", {
        ...watching("wake", "completed", "2026-09-13T07:00:09.000Z", true, []),
        status: "cached",
      });
      vi.advanceTimersByTime(RELEASED_COMPLETION_GRACE_MS);
      expect(titles()).toEqual(["Thread completed"]);
    }

    state.shells.set("one", watching("final", "running", null, false, []));
    vi.advanceTimersByTime(RELEASED_COMPLETION_GRACE_MS);
    state.shells.set("one", watching("final", "completed", "2026-09-13T07:00:11.000Z", false, []));
    vi.advanceTimersByTime(RELEASED_COMPLETION_GRACE_MS);
    expect(titles()).toEqual(["Thread completed", "Thread completed"]);
    expect(state.sound).toHaveBeenCalledTimes(2);
  },
);

it.each(["hasPendingApprovals", "hasPendingUserInput"] as const)(
  "notifies for offline completion and %s once across reconnects",
  async (flag) => {
    await using app = setup();
    using _timers = fakeTimers();
    const asking = { id: "asking", hasPendingApprovals: true };
    const offline = { id: "offline", [flag]: true };
    const done = {
      id: "done",
      latestTurn: {
        turnId: "done-turn",
        state: "completed",
        completedAt: "2026-09-13T07:00:00.000Z",
      },
    };
    state.shells.set("one", shell({ id: "working" }, { id: "asking" }, { id: "offline" }, done));
    app.start();
    state.shells.set("one", shell({ id: "working" }, asking, { id: "offline" }, done));
    state.shells.set("one", {
      ...shell({ id: "working" }, asking, { id: "offline" }, done),
      status: "cached",
    });

    const completed = {
      id: "working",
      latestTurn: { turnId: "turn", state: "completed", completedAt: "2026-09-13T07:05:00.000Z" },
    };
    state.shells.set("one", {
      ...shell(completed, asking, offline, done),
      status: "synchronizing",
    });
    state.shells.set("one", shell(completed, asking, offline, done));
    vi.advanceTimersByTime(RELEASED_COMPLETION_GRACE_MS);

    expect(TestNotification.sent.map(({ title }) => title)).toEqual([
      "Approval needed",
      flag === "hasPendingApprovals" ? "Approval needed" : "Input needed",
      "Thread completed",
    ]);
    state.shells.set("one", { ...shell(completed, asking, offline, done), status: "cached" });
    state.shells.set("one", shell(completed, asking, offline, done));
    vi.advanceTimersByTime(RELEASED_COMPLETION_GRACE_MS);
    expect(TestNotification.sent.map(({ title }) => title)).toEqual([
      "Approval needed",
      flag === "hasPendingApprovals" ? "Approval needed" : "Input needed",
      "Thread completed",
    ]);
  },
);

it.each([false, true])(
  "does not replay a notified completion after reconnect (continued: %s)",
  async (continued) => {
    await using app = setup();
    app.start();
    const completed = shell({
      latestTurn: { turnId: "turn", state: "completed", completedAt: "2026-09-13T07:05:00.000Z" },
    });
    using _timers = fakeTimers();
    state.shells.set("one", completed);
    vi.advanceTimersByTime(RELEASED_COMPLETION_GRACE_MS);
    state.shells.set("one", { ...completed, status: "cached" });
    expect(TestNotification.sent.map(({ title }) => title)).toEqual(["Thread completed"]);
    state.shells.set("one", continued ? shell() : completed);
    vi.advanceTimersByTime(RELEASED_COMPLETION_GRACE_MS);
    expect(TestNotification.sent.map(({ title }) => title)).toEqual(["Thread completed"]);
  },
);

it("opening a thread or removing its environment closes only its in-app toasts, and disabling notifications closes the rest", async () => {
  await using app = setup();
  using _timers = fakeTimers();
  state.inApp = true;
  focused = true;
  state.toast
    .mockReturnValueOnce("one-completed")
    .mockReturnValueOnce("one-approval")
    .mockReturnValueOnce("one-other")
    .mockReturnValueOnce("two-completed");
  state.shells.set("one", shell({}, { id: "other" }));
  app.start();
  const completed = {
    latestTurn: { turnId: "turn", state: "completed", completedAt: "2026-09-13T07:01:00Z" },
  };
  state.shells.set("one", shell(completed, { id: "other" }));
  vi.advanceTimersByTime(RELEASED_COMPLETION_GRACE_MS);
  state.shells.set("one", shell({ ...completed, hasPendingApprovals: true }, { id: "other" }));
  state.shells.set(
    "one",
    shell({ ...completed, hasPendingApprovals: true }, { ...completed, id: "other" }),
  );
  state.shells.set("two", shell(completed));
  vi.advanceTimersByTime(RELEASED_COMPLETION_GRACE_MS);
  expect(state.toast).toHaveBeenCalledTimes(4);

  app.openThread("one", "thread");
  expect(state.closeToast.mock.calls).toEqual([["one-completed"], ["one-approval"]]);

  app.setEnvironmentIds(["one"]);
  expect(state.closeToast.mock.calls.slice(2)).toEqual([["two-completed"]]);

  state.mode = "off";
  state.inApp = false;
  app.changeSettings();
  expect(state.closeToast.mock.calls.slice(3)).toEqual([["one-other"]]);
});
