import type { OrchestrationV2AppThread } from "@t3tools/contracts";
import type * as DateTime from "effect/DateTime";

type InboxStatus = OrchestrationV2AppThread["inboxStatus"];

export function inboxStatusWithoutAsks(status: InboxStatus): InboxStatus {
  if (status == null || status.asks.length === 0) return status;
  return status.waitingFor.length + status.followUps.length === 0
    ? null
    : { ...status, asks: [], askedAt: null };
}

/**
 * A settled thread that new activity brings back. Settling answered its asks, so they don't return.
 * `thread.unsettle` keeps them instead, because it undoes the settling.
 */
export const reopenSettledThread = (
  thread: OrchestrationV2AppThread,
  now: DateTime.Utc,
): OrchestrationV2AppThread => ({
  ...thread,
  settledOverride: null,
  settledAt: null,
  unsettledAt: now,
  inboxStatus: inboxStatusWithoutAsks(thread.inboxStatus),
  updatedAt: now,
});
