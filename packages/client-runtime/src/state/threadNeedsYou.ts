import type { OrchestrationV2ThreadSuggestion } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import type { EnvironmentThreadShell } from "./models.ts";
import { effectiveSnoozed } from "./threadSettled.ts";

type ThreadNeed =
  | { readonly kind: "suggestion"; readonly suggestion: OrchestrationV2ThreadSuggestion }
  | { readonly kind: "approval" | "answer" | "ask"; readonly since: number };

/** What a listed thread wants from the user: a suggested message to look at, or something only they can give. */
export function threadNeed(
  thread: EnvironmentThreadShell,
  options: { readonly now: string },
): ThreadNeed | null {
  if (
    thread.archivedAt !== null ||
    thread.settledOverride === "settled" ||
    effectiveSnoozed(thread, options)
  ) {
    return null;
  }
  const suggestion = thread.source.suggestion;
  if (suggestion != null) return { kind: "suggestion", suggestion };
  const approval = thread.hasPendingApprovals || thread.pendingSubagentRequest === "approval";
  if (!approval && !thread.hasPendingUserInput && thread.pendingSubagentRequest == null) {
    const askedAt = thread.inboxStatus?.askedAt;
    return askedAt == null ? null : { kind: "ask", since: Date.parse(askedAt) };
  }
  // A child's request has no time on its parent, so the parent's last change stands in for it.
  const since = thread.source.pendingRuntimeRequest?.createdAt ?? thread.source.updatedAt;
  return { kind: approval ? "approval" : "answer", since: DateTime.toEpochMillis(since) };
}

/**
 * The Needs you list: suggestions by their order, then threads that want something else,
 * longest wait first. Pass listed threads only.
 */
export function threadsNeedingUser<T extends EnvironmentThreadShell>(
  threads: ReadonlyArray<T>,
  options: { readonly now: string },
): ReadonlyArray<T> {
  const needs = threads.flatMap((thread) => {
    const need = threadNeed(thread, options);
    if (need === null) return [];
    return [
      need.kind === "suggestion"
        ? { thread, group: 0, rank: need.suggestion.order }
        : { thread, group: 1, rank: need.since },
    ];
  });
  // flatMap returned a new array; Hermes has no `toSorted`.
  return needs
    .sort(
      (left, right) =>
        left.group - right.group ||
        left.rank - right.rank ||
        left.thread.id.localeCompare(right.thread.id),
    )
    .map(({ thread }) => thread);
}
