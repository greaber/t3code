import {
  EnvironmentId,
  type OrchestrationV2InboxStatus,
  type OrchestrationV2ThreadShell,
  RunId,
  RuntimeRequestId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { presentThreadShell } from "./models.ts";
import { v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import { isThreadWorking } from "./threadInbox.ts";
import { dismissibleLine, threadInboxFacts, threadLastOpenedAt } from "./threadInboxStatus.ts";

const NOW = "2026-06-20T12:00:00.000Z";
const LATER = "2026-06-20T14:00:00.000Z";
const EARLIER = "2026-06-20T11:00:00.000Z";
const nowMs = Date.parse(NOW);
const at = (iso: string) => DateTime.makeUnsafe(iso);

const shell = (
  status: Partial<OrchestrationV2InboxStatus> | null,
  fields: Partial<OrchestrationV2ThreadShell> = {},
) =>
  presentThreadShell(EnvironmentId.make("environment-1"), {
    ...v2ThreadShell,
    status: "completed",
    activityRunStatus: null,
    activeRunId: null,
    latestRunId: RunId.make("run"),
    latestRunRequestedAt: at(EARLIER),
    latestRunStartedAt: at(EARLIER),
    latestRunCompletedAt: at(EARLIER),
    latestUserAuthoredMessageAt: at(EARLIER),
    pendingBackgroundTasks: [],
    inboxStatus: status && { asks: [], waitingFor: [], followUps: [], askedAt: null, ...status },
    ...fields,
  });
const running = {
  status: "running",
  activityRunStatus: "running",
  activeRunId: RunId.make("run"),
  latestRunCompletedAt: null,
} as const;
const wait = (until: string) => ({ waitingFor: [{ what: "the fix", until }] });
const work = {
  pendingBackgroundTasks: [
    { taskId: "a", kind: "subagent" },
    { taskId: "b", kind: "subagent" },
    { taskId: "pull-request-watch:github.com/acme/app#1", kind: "monitor", awaited: true },
    { taskId: "c", kind: "command", description: "Nightly checks", awaited: true },
    { taskId: "dev", kind: "command", description: "vp run dev" },
  ],
} as const;

const plan = { interactionMode: "plan", hasActionableProposedPlan: true } as const;
const suggested = {
  suggestion: {
    id: "suggestion",
    headline: "Merge it?",
    reason: "Checks passed.",
    drafts: [{ label: "Merge", text: "Merge it." }],
    order: 1,
    createdAt: NOW,
  },
};

describe("threadInboxFacts", () => {
  it("lists every ask, wait and follow-up in full", () => {
    const facts = threadInboxFacts(
      shell({ asks: ["Which order?"], ...wait(LATER), followUps: ["Tidy up", "Measure"] }, work),
      nowMs,
    );
    expect(facts).toEqual([
      { kind: "ask", text: "Which order?" },
      { kind: "waiting-for-work", agents: 2, pullRequests: 1 },
      { kind: "waiting", text: "Nightly checks" },
      { kind: "waiting", text: "the fix" },
      { kind: "follow-up", text: "Tidy up" },
      { kind: "follow-up", text: "Measure" },
    ]);
  });

  it("shows what a question prompt asks, before what the agent recorded", () => {
    const asking = {
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make("request"),
        kind: "user_input" as const,
        createdAt: at(EARLIER),
        questions: ["Which color?", "Which size?"],
      },
    };
    // The agent recorded one of them too, which adds nothing to its card.
    expect(threadInboxFacts(shell({ asks: ["Which size?", "When?"] }, asking), nowMs)).toEqual([
      { kind: "ask", text: "Which color?" },
      { kind: "ask", text: "Which size?" },
      { kind: "ask", text: "When?" },
    ]);
  });

  it("lets the user dismiss what the agent recorded, not a wait or a prompt's question", () => {
    const thread = shell(
      { asks: ["Which size?", "When?"], followUps: ["Tidy up"], ...wait(EARLIER) },
      {
        pendingRuntimeRequest: {
          id: RuntimeRequestId.make("request"),
          kind: "user_input",
          createdAt: at(EARLIER),
          questions: ["Which size?"],
        },
      },
    );
    const lines = threadInboxFacts(thread, nowMs).map((fact) => dismissibleLine(thread, fact));
    expect(lines.filter((line) => line !== null)).toEqual([
      { kind: "ask", text: "When?" },
      { kind: "follow-up", text: "Tidy up" },
    ]);
  });

  it("calls a wait overdue once its time has passed", () => {
    expect(threadInboxFacts(shell(wait(EARLIER)), nowMs)).toEqual([
      { kind: "overdue", text: "the fix" },
    ]);
  });

  it("counts background tasks it cannot name", () => {
    const task = (taskId: string, description?: string) => ({
      taskId,
      kind: "background_task" as const,
      ...(description === undefined ? {} : { description }),
    });
    const facts = (...tasks: ReturnType<typeof task>[]) =>
      threadInboxFacts(shell(null, { pendingBackgroundTasks: tasks }), nowMs);
    expect(facts(task("a", "Build"), task("b"))).toEqual([{ kind: "waiting-for-tasks", count: 2 }]);
    expect(facts(...["a", "b", "c", "d"].map((id) => task(id, id)))).toEqual([
      { kind: "waiting-for-tasks", count: 4 },
    ]);
  });

  it("says a thread is ready to settle only when its agent reported nothing left", () => {
    const ready = [{ kind: "ready" }];
    expect(threadInboxFacts(shell({}), nowMs)).toEqual(ready);
    // Its agent never said, so the row doesn't either.
    expect(threadInboxFacts(shell(null), nowMs)).toEqual([]);
    expect(threadInboxFacts(shell({}, running), nowMs)).toEqual([]);
    expect(threadInboxFacts(shell({}, { status: "failed" }), nowMs)).toEqual([]);
    expect(threadInboxFacts(shell({}, work), nowMs)).not.toContainEqual(ready[0]);
  });

  it.each([
    ["a suggestion", shell({}, suggested)],
    ["a guest's message", shell({}, { pendingGuestMessageCount: 1 })],
    ["a plan to approve", shell({}, plan)],
    ["a subagent's request", { ...shell({}), pendingSubagentRequest: "approval" as const }],
  ])("doesn't call a thread with %s ready to settle", (_, thread) => {
    expect(threadInboxFacts(thread, nowMs)).toEqual([]);
  });

  it("keeps asks and follow-ups while the agent works, but not what it waited for", () => {
    const facts = threadInboxFacts(
      shell({ asks: ["Which order?"], ...wait(LATER), followUps: ["Tidy up"] }, running),
      nowMs,
    );
    expect(facts.map(({ kind }) => kind)).toEqual(["ask", "follow-up"]);
  });
});

describe("where a reported status puts a thread", () => {
  const woken = { ...running, latestRunRequestedAt: at(NOW) };
  const unread = { lastVisitedAt: at("2026-06-20T10:00:00.000Z") };
  const unreadAnswer = { ...unread, latestUserAuthoredRunCompletedAt: at(EARLIER) };
  const twoWaits = { waitingFor: [...wait(EARLIER).waitingFor, ...wait(LATER).waitingFor] };
  it.each([
    ["waits, with nothing for the user", shell(wait(LATER)), true],
    ["waits longer than its agent expected", shell(wait(EARLIER)), false],
    ["waits, but its last run failed", shell(wait(LATER), { status: "failed" }), false],
    ["waits and has follow-ups", shell({ ...wait(LATER), followUps: ["Tidy up"] }), false],
    ["holds for subagents and has follow-ups", shell({ followUps: ["Tidy up"] }, work), false],
    ["asks while it carries on", shell({ asks: ["Which order?"] }, running), false],
    ["has follow-ups and answers the user", shell({ followUps: ["Tidy up"] }, running), true],
    // Otherwise every background wake would move it out of the inbox and back.
    ["has follow-ups and was woken", shell({ followUps: ["Tidy up"] }, woken), false],
    ["is ready to settle", shell({}), false],
    ["waits for two things, one of them overdue", shell(twoWaits), false],
    ["waits, with a plan to approve", shell(wait(LATER), plan), false],
    ["waits, with a guest's message", shell(wait(LATER), { pendingGuestMessageCount: 1 }), false],
    ["waits, with an answer the user hasn't read", shell(wait(LATER), unreadAnswer), false],
    [
      "waits, with an unread answer and a wake since",
      shell(wait(LATER), {
        ...unreadAnswer,
        latestRunRequestedAt: at(NOW),
        latestRunCompletedAt: at(NOW),
      }),
      false,
    ],
    [
      "waits, with an unread answer and a wake under way",
      shell(wait(LATER), { ...unreadAnswer, ...woken }),
      false,
    ],
    [
      "waits, with an unread answer and subagents at work",
      shell(wait(LATER), { ...unreadAnswer, ...work }),
      false,
    ],
    ["waits, with unread news that answers nobody", shell(wait(LATER), unread), true],
    ["waits while its subagents work", shell(wait(LATER), work), true],
    ["waits too long while its subagents work", shell(wait(EARLIER), work), false],
    [
      "has follow-ups while a linked machine works for it",
      { ...shell({ followUps: ["Tidy up"] }), remoteWorking: true },
      false,
    ],
  ])("a thread that %s", (_, thread, working) => {
    expect(isThreadWorking(thread, nowMs)).toBe(working);
  });
});

describe("threadLastOpenedAt", () => {
  const opened = (openedAt: string) => ({
    opens: { openedAt: Date.parse(openedAt), score: 1, picks: [] },
  });
  it.each([
    ["was opened, then left on screen", { ...opened(NOW), lastVisitedAt: at(LATER) }, LATER],
    ["was opened after its last news", { ...opened(LATER), lastVisitedAt: at(NOW) }, LATER],
    // The first message sets this mark, so that its answer can be unread.
    ["nobody opened, only marked as read", { opens: null, lastVisitedAt: at(NOW) }, null],
    ["nobody visited", { opens: null, lastVisitedAt: null }, null],
  ])("a thread that %s", (_, fields, expected) => {
    expect(threadLastOpenedAt(shell(null, fields))).toBe(
      expected === null ? null : Date.parse(expected),
    );
  });

  it("is unknown when the server records no visits", () => {
    const { lastVisitedAt: _, ...thread } = shell(null);
    expect(threadLastOpenedAt(thread)).toBeUndefined();
  });
});
