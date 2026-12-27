import type { EnvironmentThreadShell, ThreadStructure } from "@t3tools/client-runtime/state/shell";
import { markdownTree } from "~/markdown/wordsHast";
import { hastPlainTextDeep, plainHastText } from "./markdownHast.logic";

export function finalReportItem(
  projection: ThreadStructure,
  thread: EnvironmentThreadShell,
  latestRun: EnvironmentThreadShell["latestRun"],
) {
  if (
    latestRun?.status !== "completed" ||
    thread.latestRun?.runId !== latestRun.runId ||
    thread.latestRun.status !== "completed" ||
    thread.remoteWorking ||
    thread.pendingSubagentRequest ||
    thread.source.suggestion ||
    thread.hasPendingApprovals ||
    thread.hasPendingUserInput ||
    thread.hasActionableProposedPlan ||
    thread.pendingGuestMessageCount ||
    thread.pendingBackgroundTasks.length
  )
    return null;
  const { runId } = latestRun;
  const run = projection.runs.findLast((candidate) => candidate.id === runId);
  if (run?.status !== "completed") return null;
  const item = projection.visibleTurnItems.findLast(
    ({ item, visibility }) =>
      visibility === "local" &&
      item.runId === runId &&
      item.providerThreadId === run.providerThreadId &&
      item.parentItemId === null &&
      item.type === "assistant_message" &&
      item.delivery !== "async",
  )?.item;
  return item?.type === "assistant_message" &&
    item.status === "completed" &&
    !item.streaming &&
    (item.phase === undefined || item.phase === "final_answer")
    ? item.id
    : null;
}

const READY = "Ready to settle.";
const REMAINING = "Remaining work";
const OPTIONAL = "Optional follow-ups";

export function parseThreadWorkReport(text: string) {
  const body = text.trimEnd();
  if (
    !body.endsWith(READY) &&
    !body.includes("## Remaining work") &&
    !body.includes("## Optional follow-ups")
  )
    return null;
  // A line immediately after a bullet belongs to that bullet in Markdown.
  const source = body.endsWith("\n" + READY) ? body.slice(0, -READY.length) + "\n" + READY : body;
  const blocks = markdownTree(source).children.filter((child) => child.type === "element");
  const last = blocks.at(-1);
  const remaining: string[] = [];
  const optional: string[] = [];
  let section: string[] | null = null;
  for (const block of blocks) {
    if (block.tagName === "h2") {
      const title = plainHastText(block);
      section = title === REMAINING ? remaining : title === OPTIONAL ? optional : null;
    } else if (section !== null && (block.tagName === "ul" || block.tagName === "ol")) {
      for (const child of block.children) {
        if (child.type !== "element" || child.tagName !== "li") continue;
        const item = hastPlainTextDeep(child).trim();
        if (item && !/^none[.!]?$/iu.test(item) && !section.includes(item)) section.push(item);
      }
    } else {
      section = null;
    }
  }
  const ready =
    remaining.length === 0 &&
    last?.tagName === "p" &&
    plainHastText(last) === READY &&
    (body === READY || body.endsWith("\n" + READY));
  return ready || remaining.length || optional.length ? { remaining, optional, ready } : null;
}
