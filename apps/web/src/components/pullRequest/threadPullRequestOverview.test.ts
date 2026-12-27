import type { ThreadPullRequestLink, ThreadPullRequestSnapshot } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { orderedPullRequestLines, threadPullRequestOverview } from "./threadPullRequestOverview";
import { pullRequestDescriptionPreview } from "./pullRequestMarkdown.logic";

function link(
  number: number,
  snapshot: Partial<ThreadPullRequestSnapshot> | null,
): ThreadPullRequestLink {
  const linkedAt = "2026-01-02T00:00:00Z";
  return {
    host: "github.com",
    repository: "example/repo",
    number,
    url: `https://github.com/example/repo/pull/${number}`,
    source: "manual",
    linkedAt,
    stack: null,
    snapshot:
      snapshot === null
        ? null
        : {
            title: "Test",
            state: "open",
            headBranch: `feature-${number}`,
            baseBranch: "main",
            isDraft: false,
            updatedAt: null,
            syncedAt: linkedAt,
            ...snapshot,
          },
  };
}

describe("thread PRs", () => {
  it("counts drafts as outstanding, keeps unknowns separate and prefers fresh status", () => {
    const links = [
      link(1, { state: "closed" }),
      link(2, { state: "merged" }),
      link(3, null),
      link(4, { isDraft: true }),
      link(5, { state: "merged" }),
      { ...link(6, {}), source: "stack-dismissed" as const },
    ];
    const overview = threadPullRequestOverview(links, (entry) =>
      entry.number === 5 ? "open" : undefined,
    );
    expect(overview?.counts).toEqual({ open: 2, pending: 1, merged: 1, closed: 1 });
    expect(orderedPullRequestLines(links, overview).map((line) => line.link.number)).toEqual([
      4, 5, 3, 2, 1,
    ]);
  });
  it("moves an open stack ahead of merged work without losing its base", () => {
    const links = [
      link(1, { state: "merged" }),
      link(2, { state: "merged" }),
      link(3, { baseBranch: "feature-2" }),
    ];
    const lines = orderedPullRequestLines(
      links,
      threadPullRequestOverview(links, () => undefined),
    );
    expect(lines.map((line) => [line.link.number, line.depth])).toEqual([
      [2, 0],
      [3, 1],
      [1, 0],
    ]);
  });
  it("previews the first descriptive paragraph, without markup or check tables", () => {
    expect(
      pullRequestDescriptionPreview(
        "## Summary\n\nEnable **both** [options](https://example.com).\n\n## Tests\n\nPassed.",
        "github",
      ),
    ).toBe("Enable both options.");
    expect(pullRequestDescriptionPreview("", "gitlab")).toBe("");
  });
});
