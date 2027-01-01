import type {
  OrchestrationV2AppThread,
  OrchestrationV2InboxLine,
  OrchestrationV2InboxStatus,
} from "@t3tools/contracts";

import { inboxStatusWithoutAsks } from "./reopenSettledThread.ts";

type Lists = Omit<OrchestrationV2InboxStatus, "askedAt">;

const LIST = { ask: "asks", "follow-up": "followUps" } as const;
const MAX_DISMISSED = 20;

const isLine = (line: OrchestrationV2InboxLine) => (other: OrchestrationV2InboxLine) =>
  other.kind === line.kind && other.text === line.text;

/** Takes a line off the card. With its last ask gone, a card that says nothing else is empty, not ready to settle. */
export function dismissInboxLine(
  thread: OrchestrationV2AppThread,
  line: OrchestrationV2InboxLine,
): OrchestrationV2AppThread {
  const status = thread.inboxStatus;
  const list = LIST[line.kind];
  if (!status?.[list].includes(line.text)) return thread;
  const left = { ...status, [list]: status[list].filter((text) => text !== line.text) };
  return {
    ...thread,
    inboxStatus:
      line.kind === "ask" && left.asks.length === 0 ? inboxStatusWithoutAsks(status) : left,
    dismissedInboxLines: [
      ...(thread.dismissedInboxLines ?? []),
      {
        ...line,
        index: status[list].indexOf(line.text),
        askedAt: line.kind === "ask" ? status.askedAt : null,
      },
    ].slice(-MAX_DISMISSED),
  };
}

/** Undoes a dismissal. Once the agent has set its status again, it knows of it and there is nothing to undo. */
export function restoreInboxLine(
  thread: OrchestrationV2AppThread,
  line: OrchestrationV2InboxLine,
): OrchestrationV2AppThread {
  const dismissed = thread.dismissedInboxLines?.find(isLine(line));
  if (dismissed === undefined) return thread;
  const status = thread.inboxStatus ?? { asks: [], waitingFor: [], followUps: [], askedAt: null };
  const list = LIST[line.kind];
  return {
    ...thread,
    inboxStatus: {
      ...status,
      [list]: status[list].toSpliced(dismissed.index, 0, line.text),
      askedAt: status.askedAt ?? dismissed.askedAt,
    },
    dismissedInboxLines: thread.dismissedInboxLines?.filter((other) => other !== dismissed),
  };
}

/**
 * What the agent sets, without the lines the user dismissed since it last did: it hasn't heard of
 * those yet. It may list one again once it has. Null if only dismissed asks were left.
 */
export function withoutDismissedLines(
  thread: OrchestrationV2AppThread,
  status: Lists,
): Lists | null {
  const dismissed = thread.dismissedInboxLines ?? [];
  const keep = (kind: OrchestrationV2InboxLine["kind"], lines: ReadonlyArray<string>) =>
    lines.filter((text) => !dismissed.some(isLine({ kind, text })));
  const left = {
    ...status,
    asks: keep("ask", status.asks),
    followUps: keep("follow-up", status.followUps),
  };
  return left.asks.length < status.asks.length &&
    left.asks.length + left.waitingFor.length + left.followUps.length === 0
    ? null
    : left;
}
