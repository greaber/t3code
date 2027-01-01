import type {
  OrchestrationV2AppThread,
  OrchestrationV2InboxLine,
  OrchestrationV2InboxStatus,
} from "@t3tools/contracts";

type Lists = Omit<OrchestrationV2InboxStatus, "askedAt">;

const LIST = { ask: "asks", "follow-up": "followUps" } as const;

const saysNothing = ({ asks, waitingFor, followUps }: Lists) =>
  asks.length + waitingFor.length + followUps.length === 0;

/** What the user took off the card since the agent last set it. */
const untold = (thread: OrchestrationV2AppThread) =>
  (thread.dismissedInboxLines ?? []).filter(({ told }) => !told);

const isLine = (line: OrchestrationV2InboxLine) => (other: OrchestrationV2InboxLine) =>
  other.kind === line.kind && other.text === line.text;

/**
 * Takes a line off the card. A card left with nothing is ready to settle, unless one of its asks was
 * dismissed: then it says nothing, because the work isn't done.
 */
export function dismissInboxLine(
  thread: OrchestrationV2AppThread,
  line: OrchestrationV2InboxLine,
): OrchestrationV2AppThread {
  const status = thread.inboxStatus;
  const list = LIST[line.kind];
  if (!status?.[list].includes(line.text)) return thread;
  const left = { ...status, [list]: status[list].filter((text) => text !== line.text) };
  const dismissedInboxLines = [
    ...untold(thread),
    {
      ...line,
      index: status[list].indexOf(line.text),
      askedAt: line.kind === "ask" ? status.askedAt : null,
      told: false,
    },
  ];
  return {
    ...thread,
    inboxStatus:
      saysNothing(left) && dismissedInboxLines.some(({ kind }) => kind === "ask")
        ? null
        : { ...left, askedAt: left.asks.length === 0 ? null : status.askedAt },
    dismissedInboxLines,
  };
}

/** Undoes a dismissal, unless the agent has set its status since. */
export function restoreInboxLine(
  thread: OrchestrationV2AppThread,
  line: OrchestrationV2InboxLine,
): OrchestrationV2AppThread {
  const dismissed = untold(thread).find(isLine(line));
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
export function setInboxLines(
  thread: OrchestrationV2AppThread,
  status: Lists,
): { readonly status: Lists | null } & Pick<OrchestrationV2AppThread, "dismissedInboxLines"> {
  const dismissed = untold(thread);
  // An ask the user dismissed doesn't come back as a follow-up either.
  const keep = (lines: ReadonlyArray<string>) =>
    lines.filter((line) => !dismissed.some(({ text }) => text === line));
  const left = { ...status, asks: keep(status.asks), followUps: keep(status.followUps) };
  return {
    status: left.asks.length < status.asks.length && saysNothing(left) ? null : left,
    dismissedInboxLines:
      dismissed.length === 0 ? undefined : dismissed.map((line) => ({ ...line, told: true })),
  };
}
