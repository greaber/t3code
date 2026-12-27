import { msg } from "gt-react";
import type { MessageResolver } from "~/i18n/messages";
import { PULL_REQUEST_STATE_PRESENTATION } from "./pullRequestIcons";
import {
  pullRequestListLines,
  resolveThreadPullRequestChains,
  visibleThreadPullRequests,
} from "@t3tools/client-runtime/thread-pull-requests";
import type { PullRequestState, ThreadPullRequestLink } from "@t3tools/contracts";

export const requestStates = ["open", "pending", "merged", "closed"] as const;
type RequestState = (typeof requestStates)[number];

export function threadPullRequestOverview(
  links: ReadonlyArray<ThreadPullRequestLink>,
  liveState: (link: ThreadPullRequestLink) => PullRequestState | undefined,
) {
  const visible = visibleThreadPullRequests(links);
  if (!visible.length) return null;
  const counts = { open: 0, merged: 0, closed: 0, pending: 0 };
  const states: Record<string, RequestState> = {};
  for (const link of visible) {
    const state = liveState(link) ?? link.snapshot?.state ?? "pending";
    counts[state]++;
    states[link.url] = state;
  }
  return { counts, states, total: visible.length };
}

export type ThreadPullRequestOverview = NonNullable<ReturnType<typeof threadPullRequestOverview>>;

export function orderedPullRequestLines(
  links: ReadonlyArray<ThreadPullRequestLink>,
  overview: ThreadPullRequestOverview | null,
) {
  const lines = pullRequestListLines(resolveThreadPullRequestChains(links));
  if (!overview || lines.length < 2) return lines;
  // Keep the base next to its dependent PRs, even when only the top layer is open.
  const ranks = new Map<string, number>();
  for (const { chainKey, link } of lines) {
    const rank = requestStates.indexOf(overview.states[link.url] ?? "pending");
    ranks.set(chainKey, Math.min(rank, ranks.get(chainKey) ?? Infinity));
  }
  return lines.toSorted((a, b) => ranks.get(a.chainKey)! - ranks.get(b.chainKey)!);
}

export function pullRequestCountsLabel(
  overview: ThreadPullRequestOverview,
  resolve: MessageResolver,
) {
  return requestStates
    .filter((state) => overview.counts[state] > 0)
    .map((state) => {
      const label =
        state === "pending"
          ? resolve(msg("Waiting for host state"))
          : resolve(PULL_REQUEST_STATE_PRESENTATION[state].label);
      return `${label} ${overview.counts[state]}`;
    })
    .join(" · ");
}
