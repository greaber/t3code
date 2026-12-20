import {
  MessageId,
  PlanId,
  RunId,
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  makeStreamingTimelineFixture,
  makeThreadFixture,
  makeThreadProjectionFixture,
} from "~/test-fixtures";
import { coordinatorReport, coordinatorSection } from "./coordinator";

describe("coordinator", () => {
  const runId = RunId.make("run");
  const finished = makeThreadFixture({
    runtime: null,
    latestRun: {
      runId,
      status: "completed",
      requestedAt: null,
      startedAt: null,
      completedAt: null,
      assistantMessageId: null,
    },
  });
  const working = {
    ...finished,
    runtime: {
      status: "running" as const,
      activeRunId: runId,
      providerInstanceId: finished.providerInstanceId,
      providerName: null,
      lastError: null,
      updatedAt: finished.updatedAt,
    },
  };
  it("raises decisions ahead of work, including requests from linked workers", () => {
    expect(coordinatorSection(working)).toBe("working");
    expect(coordinatorSection({ ...working, hasPendingUserInput: true })).toBe("decisions");
    expect(coordinatorSection({ ...working, pendingSubagentRequest: "approval" })).toBe(
      "decisions",
    );
    expect(
      coordinatorSection({ ...finished, hasActionableProposedPlan: true, interactionMode: "plan" }),
    ).toBe("decisions");
    expect(coordinatorSection({ ...finished, pendingGuestMessageCount: 1 })).toBe("decisions");
    expect(coordinatorSection({ ...finished, remoteWorking: true })).toBe("working");
  });

  it("keeps offline runs and failures separate from completed work and omits drafts", () => {
    expect(coordinatorSection({ ...working, connectionPhase: "offline" })).toBe("blocked");
    for (const status of ["failed", "interrupted"] as const) {
      expect(
        coordinatorSection({ ...finished, latestRun: { ...finished.latestRun!, status } }),
      ).toBe("blocked");
    }
    expect(coordinatorSection(finished)).toBe("results");
    expect(coordinatorSection(makeThreadFixture())).toBeNull();
  });

  it("shows the person's request and current coordinator update without tool output, worker replies or stale answers", () => {
    const fixture = makeStreamingTimelineFixture("Checking the tests");
    const projection = makeThreadProjectionFixture();
    const ask = {
      createdBy: "user" as const,
      creationSource: "web" as const,
      id: MessageId.make("question"),
      threadId: fixture.threadId,
      runId: fixture.runId,
      nodeId: null,
      role: "user" as const,
      text: "Ship the change",
      attachments: [],
      streaming: false,
      createdAt: projection.updatedAt,
      updatedAt: projection.updatedAt,
    };
    const nodeId = NodeId.make("task");
    const withTasks: typeof projection = {
      ...projection,
      messages: [
        ask,
        {
          ...ask,
          id: MessageId.make("worker"),
          text: "internal",
          senderThreadId: fixture.threadId,
        },
      ],
      turnItems: fixture.visibleTurnItems.map(({ item }) => item),
      plans: [
        {
          id: PlanId.make("plan"),
          threadId: fixture.threadId,
          runId: fixture.runId,
          nodeId,
          status: "active",
          kind: "todo_list",
          steps: [
            { id: "one", text: "Change code", status: "completed" },
            { id: "two", text: "Verify", status: "running" },
          ],
        },
      ],
      subagents: [
        {
          id: nodeId,
          threadId: fixture.threadId,
          runId: fixture.runId,
          parentNodeId: nodeId,
          origin: "app_owned",
          createdBy: "agent",
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          providerThreadId: null,
          childThreadId: null,
          nativeTaskRef: null,
          prompt: "worker prompt",
          title: "Worker",
          model: null,
          status: "failed",
          result: "worker details",
          startedAt: null,
          completedAt: null,
          updatedAt: projection.updatedAt,
        },
      ],
    };
    const report = coordinatorReport(withTasks, fixture.runId);
    const wake = {
      ...ask,
      runId,
      createdBy: "agent" as const,
      delegatedCompletion: {
        parentRunId: fixture.runId,
        generation: 1,
        taskIds: [nodeId],
      },
    };
    expect(coordinatorReport({ ...withTasks, messages: [wake] }, runId)).toMatchObject({
      totalTasks: 1,
      failedTasks: 1,
      update: undefined,
    });
    expect(
      coordinatorReport({ ...withTasks, messages: [wake] }, fixture.historyRunId).totalTasks,
    ).toBe(0);
    expect(report).toMatchObject({
      ask: "Ship the change",
      update: "Checking the tests",
      step: "Verify",
      completedSteps: 1,
      totalSteps: 2,
      failedTasks: 1,
      totalTasks: 1,
    });
    expect(
      coordinatorReport(
        { ...projection, turnItems: fixture.visibleTurnItems.map(({ item }) => item) },
        runId,
      ).update,
    ).toBeUndefined();
  });
});
