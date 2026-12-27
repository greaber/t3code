import { describe, expect, it } from "vite-plus/test";
import {
  makeStreamingTimelineFixture,
  makeThreadFixture,
  makeThreadProjectionFixture,
} from "../../test-fixtures";
import { MessageId } from "@t3tools/contracts";
import { finalReportItem, parseThreadWorkReport } from "./threadWorkReport.logic";

describe("thread work reports", () => {
  it("keeps distinct destinations when the labels match", () => {
    expect(
      parseThreadWorkReport(
        "## Optional follow-ups\n- Review [the patch](https://example.com/1).\n- Review [the patch](https://example.com/2).",
      )?.optional,
    ).toEqual([
      "Review the patch (https://example.com/1).",
      "Review the patch (https://example.com/2).",
    ]);
  });
  it("keeps required work separate and takes precedence over a contradictory sign-off", () => {
    expect(
      parseThreadWorkReport(
        "## Remaining work\n- Wait for CI.\n\n## Optional follow-ups\n- Add **examples**.\n- Profile large files.\nReady to settle.",
      ),
    ).toEqual({
      remaining: ["Wait for CI."],
      optional: ["Add examples.", "Profile large files."],
      ready: false,
    });
  });
  it("keeps bullets after a lead-in or subheading until the next section", () => {
    expect(
      parseThreadWorkReport(
        "## Remaining work\nThe following is pending.\n\n### Checks\n- None of the Windows tests ran.\n\n# Notes\n- Unrelated.\n\nReady to settle.",
      ),
    ).toEqual({
      remaining: ["None of the Windows tests ran."],
      optional: [],
      ready: false,
    });
  });
  it("does not turn a statement that nothing remains into a task", () => {
    expect(
      parseThreadWorkReport(
        "## Remaining work\n- None. The change landed.\n- No remaining work.\n\n## Optional follow-ups\n- No optional follow-ups.\n\nReady to settle.",
      ),
    ).toEqual({ remaining: [], optional: [], ready: true });
  });
  it("lets a thread be ready with optional work", () => {
    expect(
      parseThreadWorkReport(
        "## Optional follow-ups\r\n1. Update the guide.\r\nReady to settle.\r\n",
      ),
    ).toEqual({
      remaining: [],
      optional: ["Update the guide."],
      ready: true,
    });
    expect(parseThreadWorkReport("Done.\nReady to settle.")?.ready).toBe(true);
    expect(
      parseThreadWorkReport("## Optional follow-ups\n- None.\n\nReady to settle.")?.optional,
    ).toEqual([]);
  });
  it("ignores examples, quotes, unrelated lists and casual sign-offs", () => {
    for (const text of [
      "All done.",
      "> ## Optional follow-ups\n> - Foo.\n> Ready to settle.",
      "~~~md\n## Remaining work\n- Land.\nReady to settle.\n~~~",
      "## Optional follow-ups\n\n## Tests\n- Passed.",
      "I think this is Ready to settle.",
      "Ready to settle.\nActually, one more thing.",
    ])
      expect(parseThreadWorkReport(text)).toBeNull();
  });
});

it("takes only the final local answer of the current finished run", () => {
  const projection = makeThreadProjectionFixture();
  const { historyRunId, runId, visibleTurnItems } = makeStreamingTimelineFixture();
  const latestRun = {
    runId: historyRunId,
    status: "completed" as const,
    assistantMessageId: null,
    requestedAt: null,
    startedAt: null,
    completedAt: null,
  };
  const thread = makeThreadFixture({ latestRun });
  const run = {
    id: historyRunId,
    threadId: thread.id,
    ordinal: 1,
    providerInstanceId: projection.thread.providerInstanceId,
    modelSelection: projection.thread.modelSelection,
    providerThreadId: null,
    userMessageId: MessageId.make("history-user"),
    rootNodeId: null,
    activeAttemptId: null,
    status: "completed" as const,
    requestedAt: projection.thread.createdAt,
    startedAt: null,
    completedAt: projection.thread.updatedAt,
    checkpointId: null,
    contextHandoffId: null,
  };
  const finished = { ...projection, runs: [run], visibleTurnItems: visibleTurnItems.slice(0, 3) };
  expect(finalReportItem(finished, thread, latestRun)).toBe("history-assistant-item");
  const watch = {
    taskId: "pull-request-watch:github.com/acme/app#1",
    description: "Watching pull request #1",
    kind: "monitor" as const,
  };
  expect(finalReportItem(finished, { ...thread, pendingBackgroundTasks: [watch] }, latestRun)).toBe(
    "history-assistant-item",
  );
  expect(
    finalReportItem(
      finished,
      { ...thread, pendingBackgroundTasks: [{ ...watch, awaited: true }] },
      latestRun,
    ),
  ).toBeNull();
  expect(finalReportItem(finished, thread, { ...latestRun, runId })).toBeNull();
  expect(finalReportItem(finished, thread, { ...latestRun, status: "running" })).toBeNull();
  expect(finalReportItem(finished, { ...thread, hasPendingApprovals: true }, latestRun)).toBeNull();
  expect(
    finalReportItem(
      {
        ...finished,
        visibleTurnItems: finished.visibleTurnItems.map((row) => ({
          ...row,
          visibility: "inherited" as const,
        })),
      },
      thread,
      latestRun,
    ),
  ).toBeNull();
});
