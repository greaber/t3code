import {
  EnvironmentId,
  type OrchestrationV2ThreadShell,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { expect, it } from "vite-plus/test";

import { presentThreadShell } from "./models.ts";
import { v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import { threadNeed, threadsNeedingUser } from "./threadNeedsYou.ts";

const now = "2026-06-20T12:00:00.000Z";

const shell = (
  id: string,
  fields: Partial<OrchestrationV2ThreadShell> = {},
  childRequest: "approval" | "user_input" | null = null,
) =>
  presentThreadShell(
    EnvironmentId.make("environment-1"),
    { ...v2ThreadShell, id: ThreadId.make(id), ...fields },
    childRequest,
  );
const suggested = (order: number) => ({
  suggestion: {
    id: `suggestion-${order}`,
    headline: "Merge it?",
    reason: "Checks passed.",
    drafts: [{ label: "Merge", text: "Merge it." }],
    order,
    createdAt: now,
  },
});
const asking = (kind: "user_input" | "command", at: string) => ({
  pendingRuntimeRequest: {
    id: RuntimeRequestId.make(`request-${at}`),
    kind,
    createdAt: DateTime.makeUnsafe(at),
    blocking: true,
  },
});
const HOUR_AGO = "2026-06-20T11:00:00.000Z";
const DAY_AGO = "2026-06-19T12:00:00.000Z";

it("lists suggestions by order, then waiting threads by how long they have waited", () => {
  const threads = [
    shell("quiet"),
    shell("asked-lately", asking("user_input", HOUR_AGO)),
    shell("second", { ...suggested(2), ...asking("command", DAY_AGO) }),
    shell("asked-long-ago", asking("command", DAY_AGO)),
    shell("asks-in-reply", {
      inboxStatus: {
        asks: ["Which order?"],
        waitingFor: [],
        followUps: [],
        askedAt: "2026-06-20T06:00:00.000Z",
      },
    }),
    // Pinned, and later in the list than its order.
    shell("first", { ...suggested(1), pinnedAt: DateTime.makeUnsafe(now) }),
  ];
  expect(threadsNeedingUser(threads, { now }).map(({ id }) => id)).toEqual([
    "first",
    "second",
    "asked-long-ago",
    "asks-in-reply",
    "asked-lately",
  ]);
});

it.each([
  ["settled", { settledOverride: "settled" as const }],
  ["archived", { archivedAt: DateTime.makeUnsafe(now) }],
  [
    "snoozed",
    {
      snoozedAt: DateTime.makeUnsafe(HOUR_AGO),
      snoozedUntil: DateTime.makeUnsafe("2026-06-21T00:00:00.000Z"),
    },
  ],
])("leaves out a thread that is %s", (_, fields) => {
  expect(threadNeed(shell("thread", { ...suggested(1), ...fields }), { now })).toBeNull();
});

it("says what a thread waits for, its own request or a subagent's", () => {
  const kind = (...args: Parameters<typeof shell>) => threadNeed(shell(...args), { now })?.kind;
  expect(kind("own", asking("command", HOUR_AGO))).toBe("approval");
  expect(kind("own", asking("user_input", HOUR_AGO))).toBe("answer");
  expect(kind("child", {}, "approval")).toBe("approval");
  expect(kind("child", {}, "user_input")).toBe("answer");
  // An older server sends no suggestion.
  expect(kind("plain")).toBeUndefined();
});
