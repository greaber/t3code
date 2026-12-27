import type {
  ChatAttachment,
  ModelSelection,
  OrchestrationV2ThreadProjection,
  ThreadTokenUsageSnapshot,
  OrchestrationV2ContextHandoff,
  OrchestrationV2HistoricalMessage,
  OrchestrationV2ProviderThread,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { formatAsyncQuestions, withMessageSenderNote } from "@t3tools/contracts";

import * as Config from "effect/Config";
import * as Option from "effect/Option";

/** History allowance when the target model's window is unknown. */
export const DEFAULT_HANDOFF_TOKEN_CAP = 200_000;
/** Clamp ceiling for overrides, and the selection bound before the target window is known. */
export const MAX_HANDOFF_TOKEN_CAP = 1_000_000;
/** An operator override, or undefined to size each handoff from the target model's window. */
export const handoffTokenCapConfig = Config.option(
  Config.Int("T3CODE_CONTEXT_HANDOFF_TOKEN_CAP").pipe(
    Config.map((value) => Math.max(1_024, Math.min(MAX_HANDOFF_TOKEN_CAP, value))),
  ),
).pipe(Config.map(Option.getOrUndefined));

/** Preparation bound: the override, else half a known window, else the ceiling for delivery to narrow. */
export function preparationTokenCap(
  override: number | undefined,
  knownWindow: number | undefined,
): number {
  if (override !== undefined) return override;
  return knownWindow === undefined || knownWindow <= 0
    ? MAX_HANDOFF_TOKEN_CAP
    : defaultHandoffTokenCap(knownWindow);
}

/** Half a known window leaves the other half for instructions, tools, and the work itself. */
function defaultHandoffTokenCap(knownWindow: number | undefined): number {
  return knownWindow === undefined || knownWindow <= 0
    ? DEFAULT_HANDOFF_TOKEN_CAP
    : Math.min(MAX_HANDOFF_TOKEN_CAP, Math.floor(knownWindow / 2));
}

// Only accepted roots with matching native identity count; row reuse must not revive old usage.
export function latestNativeContextUsage(
  projection: Pick<OrchestrationV2ThreadProjection, "providerTurns" | "attempts" | "runs">,
  providerThread: OrchestrationV2ProviderThread,
) {
  const nativeId = providerThread.nativeThreadRef?.nativeId;
  if (nativeId === undefined) return undefined;
  const attempts = new Map(projection.attempts.map((attempt) => [attempt.id, attempt]));
  const runs = new Map(projection.runs.map((run) => [run.id, run]));
  let latest:
    | {
        usage: ThreadTokenUsageSnapshot;
        modelSelection: ModelSelection;
        reportedAt: string;
      }
    | undefined;
  for (const turn of projection.providerTurns) {
    if (
      turn.providerThreadId !== providerThread.id ||
      turn.runAttemptId === null ||
      !turn.tokenUsage
    )
      continue;
    const attempt = attempts.get(turn.runAttemptId);
    if (
      attempt?.nativeThreadId !== nativeId ||
      attempt.providerThreadId !== providerThread.id ||
      attempt.rootNodeId !== turn.nodeId
    )
      continue;
    const run = runs.get(attempt.runId);
    if (!run || (latest && latest.reportedAt >= turn.tokenUsage.updatedAt)) continue;
    latest = {
      usage: {
        usedTokens: turn.tokenUsage.usedTokens,
        ...(turn.tokenUsage.maxTokens != null && turn.tokenUsage.maxTokens > 0
          ? { maxTokens: turn.tokenUsage.maxTokens }
          : {}),
      },
      modelSelection: run.modelSelection,
      reportedAt: turn.tokenUsage.updatedAt,
    };
  }
  return latest;
}

/** Native occupancy survives selection changes; the previous model window and compaction threshold do not. */
export function contextUsageForHandoff(input: {
  readonly sameNativeThread: boolean;
  readonly sameSelection: boolean;
  readonly reuseTelemetry: boolean;
  readonly previousUsage: ThreadTokenUsageSnapshot | null | undefined;
  readonly knownModelWindow?: number | undefined;
}): ThreadTokenUsageSnapshot | null {
  if (!input.sameNativeThread || input.previousUsage == null) return null;
  if (input.sameSelection) return input.previousUsage;
  const reportedMax =
    input.previousUsage.maxTokens != null && input.previousUsage.maxTokens > 0
      ? input.previousUsage.maxTokens
      : undefined;
  const maxTokens = input.reuseTelemetry ? reportedMax : (input.knownModelWindow ?? reportedMax);
  return {
    usedTokens: input.previousUsage.usedTokens,
    ...(maxTokens === undefined ? {} : { maxTokens }),
  };
}

export function attachmentTokenAllowance(attachments: ReadonlyArray<ChatAttachment>): number {
  // Without image metadata, estimate 8k tokens; original-resolution/custom models may exceed this.
  // https://developers.openai.com/api/docs/guides/image-cost-calculator
  // https://platform.claude.com/docs/en/build-with-claude/vision
  return attachments.reduce(
    (sum, attachment) => sum + (attachment.type === "image" ? 8_192 : 4_096),
    0,
  );
}

// Stored history is mostly prose and tool output, about four UTF-8 bytes per token.
export function estimateTextTokens(text: string): number {
  return Math.ceil(Buffer.byteLength(text) / 4);
}

// One UTF-8 byte per remaining token keeps the native context window reservation pessimistic.
export function handoffBudget(input: {
  readonly tokenCap: number | undefined;
  readonly userText: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly nativeContextEstimate: number;
  readonly modelContextWindow?: number | undefined;
}): number {
  const usage = input.providerThread.contextUsage;
  const knownWindow = input.modelContextWindow ?? usage?.maxTokens;
  const window = Math.min(
    knownWindow ?? 128_000,
    usage?.maxTokens ?? Infinity,
    usage?.autoCompactThreshold ?? Infinity,
  );
  const native = usage?.usedTokens ?? input.nativeContextEstimate;
  const current =
    Buffer.byteLength(JSON.stringify(input.userText)) + attachmentTokenAllowance(input.attachments);
  // Small windows would otherwise reserve all of themselves for work.
  const workReserve = Math.min(Math.max(16_000, Math.ceil(window / 4)), Math.ceil(window / 2));
  return Math.max(
    0,
    Math.min(
      input.tokenCap ?? defaultHandoffTokenCap(knownWindow),
      window - native - current - workReserve,
    ),
  );
}

export const HANDOFF_COMMAND_OUTPUT_CHARS = 2_000;
const HANDOFF_TOOL_INPUT_CHARS = 600;
const HANDOFF_TOOL_OUTPUT_CHARS = 2_000;

const SENSITIVE_HANDOFF_TOOL_KEYS = new Set(["requestsecret", "t3mcpserverupdate", "scheduletask"]);

function normalizeHandoffToolKey(toolName: string): string {
  const base = toolName.split(/\.|__/u).at(-1) ?? toolName;
  return base.toLowerCase().replaceAll(/[\s_-]/g, "");
}

function isSensitiveHandoffTool(
  item: Extract<OrchestrationV2TurnItem, { readonly type: "dynamic_tool" }>,
): boolean {
  const rawName = item.toolName ?? "";
  const rawKey = rawName === "" ? "" : normalizeHandoffToolKey(rawName);
  if (SENSITIVE_HANDOFF_TOOL_KEYS.has(rawKey)) return true;
  if (
    rawKey === "toolcall" &&
    item.input !== null &&
    typeof item.input === "object" &&
    !Array.isArray(item.input)
  ) {
    const wrapped = Reflect.get(item.input, "name");
    if (
      typeof wrapped === "string" &&
      SENSITIVE_HANDOFF_TOOL_KEYS.has(normalizeHandoffToolKey(wrapped))
    ) {
      return true;
    }
  }
  return false;
}

function truncateHandoffHead(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const end = maxChars;
  const last = text.charCodeAt(end - 1);
  const safeEnd = last >= 0xd800 && last <= 0xdbff ? end - 1 : end;
  return `${text.slice(0, safeEnd)}\n[truncated]`;
}

function formatHandoffValue(value: unknown, maxChars: number): string | null {
  if (value === null || value === undefined) return null;
  let text: string | undefined;
  if (typeof value === "string") {
    text = value.trim();
  } else {
    try {
      text = JSON.stringify(value);
    } catch {
      text = String(value);
    }
    if (text === undefined || text === "{}" || text === "[]") return null;
  }
  if (text === "") return null;
  return truncateHandoffHead(text, maxChars);
}

// Keep handed-off command evidence small so it cannot crowd out conversation; verdicts are at the tail.
export function limitCommandOutput(item: OrchestrationV2TurnItem): OrchestrationV2TurnItem {
  if (item.type !== "command_execution" || item.output === undefined) return item;
  if (item.output.length <= HANDOFF_COMMAND_OUTPUT_CHARS) return item;
  const tail = item.output.slice(-HANDOFF_COMMAND_OUTPUT_CHARS).replace(/^[\uDC00-\uDFFF]/u, "");
  return { ...item, output: `[truncated]\n${tail}` };
}

function formatHistoricalMessage(
  item: OrchestrationV2TurnItem,
  includeToolActivity: boolean,
): OrchestrationV2HistoricalMessage | null {
  let text: string;
  switch (item.type) {
    case "user_message":
      text = withMessageSenderNote(item, item.text);
      break;
    case "user_input_request":
      if (
        item.responseMode !== "message" ||
        (item.status !== "waiting" && !item.questionAnswer) ||
        !item.questions.length
      )
        return null;
      text = formatAsyncQuestions(item.questions);
      break;
    case "assistant_message":
      text = item.text;
      break;
    case "command_execution":
      text = [
        `Command: ${item.input}`,
        `Exit code: ${item.exitCode ?? "unknown"}`,
        item.output ?? "",
      ].join("\n");
      break;
    case "error":
      text = item.failure.message;
      break;
    case "run_interrupt_result":
      text = item.message;
      break;
    case "file_change":
      text = `File change: ${item.changes?.length ? item.changes.map((change) => change.path).join(", ") : item.fileName}`;
      break;
    case "proposed_plan":
      text = item.markdown;
      break;
    case "dynamic_tool": {
      if (!includeToolActivity) return null;
      const rawName = item.toolName ?? item.title ?? "unknown";
      const lines = [`Tool: ${truncateHandoffHead(rawName, HANDOFF_TOOL_INPUT_CHARS)}`];
      if (item.title && item.title !== rawName) {
        lines.push(`Title: ${truncateHandoffHead(item.title, HANDOFF_TOOL_INPUT_CHARS)}`);
      }
      if (isSensitiveHandoffTool(item)) {
        lines.push("Details: [redacted]");
      } else {
        const inputSummary = formatHandoffValue(item.input, HANDOFF_TOOL_INPUT_CHARS);
        if (inputSummary !== null) lines.push(`Input: ${inputSummary}`);
        const outputSummary = formatHandoffValue(item.output, HANDOFF_TOOL_OUTPUT_CHARS);
        if (outputSummary !== null) lines.push(`Output: ${outputSummary}`);
        else if (item.outputOmitted) lines.push("Output: [omitted]");
      }
      text = lines.join("\n");
      break;
    }
    case "subagent": {
      if (!includeToolActivity) return null;
      const label = item.title ?? item.subagentId;
      const lines = [`Subagent: ${truncateHandoffHead(label, HANDOFF_TOOL_INPUT_CHARS)}`];
      if (item.childThreadId !== null) lines.push(`Child thread: ${item.childThreadId}`);
      const promptSummary = formatHandoffValue(item.prompt, HANDOFF_TOOL_INPUT_CHARS);
      if (promptSummary !== null) lines.push(`Prompt: ${promptSummary}`);
      const resultSummary = formatHandoffValue(item.result, HANDOFF_TOOL_OUTPUT_CHARS);
      if (resultSummary !== null) lines.push(`Result: ${resultSummary}`);
      else if (item.resultOmitted) lines.push("Result: [omitted]");
      text = lines.join("\n");
      break;
    }
    case "web_search": {
      if (!includeToolActivity) return null;
      const lines = [
        `Web search: ${truncateHandoffHead(item.title ?? "search", HANDOFF_TOOL_INPUT_CHARS)}`,
      ];
      if (item.patterns?.length) {
        lines.push(
          `Queries: ${truncateHandoffHead(item.patterns.join("; "), HANDOFF_TOOL_INPUT_CHARS)}`,
        );
      }
      if (item.results?.length) {
        const rendered = item.results
          .map((result) =>
            result.title && result.url
              ? `${result.title} (${result.url})`
              : (result.title ?? result.url ?? ""),
          )
          .filter(Boolean)
          .join("; ");
        if (rendered !== "") {
          lines.push(`Results: ${truncateHandoffHead(rendered, HANDOFF_TOOL_OUTPUT_CHARS)}`);
        }
      }
      text = lines.join("\n");
      break;
    }
    default:
      return null;
  }
  return {
    role: item.type === "user_message" ? "user" : "assistant",
    text,
    threadId: item.threadId,
    runId: item.runId,
    itemId: item.id,
    providerThreadId: item.providerThreadId,
    status: item.status,
    kind: item.type,
  };
}

export function historicalMessage(
  item: OrchestrationV2TurnItem,
): OrchestrationV2HistoricalMessage | null {
  return formatHistoricalMessage(item, false);
}

/** Formats turn items including compact dynamic_tool, subagent, and web_search activity. */
export function historicalMessageWithToolActivity(
  item: OrchestrationV2TurnItem,
): OrchestrationV2HistoricalMessage | null {
  return formatHistoricalMessage(item, true);
}

function renderHistoricalMessage(message: OrchestrationV2HistoricalMessage): string {
  return `[Historical ${message.role}; ${message.kind}; thread=${message.threadId}; run=${message.runId ?? "imported"}; item=${message.itemId}; provider-thread=${message.providerThreadId ?? "none"}; status=${message.status}${message.runStatus === undefined ? "" : `; run-status=${message.runStatus}`}]\n${message.text}`;
}

export function historyResponseItems(
  messages: ReadonlyArray<OrchestrationV2HistoricalMessage>,
  context: string,
) {
  return [
    { type: "message", role: "user", content: [{ type: "input_text", text: context }] },
    ...messages.map((message) => ({
      type: "message",
      role: message.role,
      content: [
        {
          type: message.role === "user" ? "input_text" : "output_text",
          text: renderHistoricalMessage(message),
        },
      ],
    })),
  ];
}

export function renderHistory(
  messages: ReadonlyArray<OrchestrationV2HistoricalMessage>,
  context: string,
): string {
  return [context, ...messages.map(renderHistoricalMessage)].join("\n\n");
}

const jsonByteLength = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

export function historyCost(
  messages: ReadonlyArray<OrchestrationV2HistoricalMessage>,
  context: string,
): number {
  return (
    Math.max(
      jsonByteLength(historyResponseItems(messages, context)),
      jsonByteLength(renderHistory(messages, context)),
    ) + 256
  );
}

const MAX_LISTED_OMITTED_ITEMS = 20;
const CONVERSATION_KINDS = new Set([
  "user_message",
  "assistant_message",
  "user_input_request",
  "proposed_plan",
  "error",
]);

export function selectHistory(input: {
  readonly messages: ReadonlyArray<OrchestrationV2HistoricalMessage>;
  readonly coverage: string;
  readonly omittedItems?: number;
  readonly omittedItemIds?: ReadonlyArray<string>;
  readonly budget: number;
}) {
  const messages = input.messages;
  const selected = new Set<number>();
  const priorOmittedIds = input.omittedItemIds ?? [];
  // Budget reservations pass `wide` so plural wording, the longer form, bounds the final text.
  const noun = (count: number, wide: boolean, one: string, many: string) =>
    count === 1 && !wide ? one : many;
  const omittedList = (ids: ReadonlyArray<string>, total: number, wide = false) =>
    ids.length === 0
      ? ""
      : ` Omitted item IDs, newest last: ${ids.join(", ")}.${total > ids.length ? ` ${total - ids.length} older omitted ${noun(total - ids.length, wide, "item is", "items are")} not listed.` : ""}`;
  const maxOmitted = (input.omittedItems ?? 0) + messages.length;
  // Reserve room for the widest IDs so the final list cannot exceed it; cap it at an eighth of the budget.
  const widestIds = [...priorOmittedIds, ...messages.map((message) => message.itemId)]
    .toSorted((a, b) => b.length - a.length)
    .slice(0, MAX_LISTED_OMITTED_ITEMS);
  while (
    widestIds.length > 0 &&
    jsonByteLength(omittedList(widestIds, maxOmitted, true)) > input.budget / 8
  )
    widestIds.pop();
  const contextFor = (
    count: number,
    omitted: number,
    omittedIds: ReadonlyArray<string>,
    wide = false,
  ) =>
    `${input.coverage}\nSelected ${count} ${noun(count, wide, "item", "items")} and omitted ${omitted} ${noun(omitted, wide, "item", "items")}.${omittedList(widestIds.length === 0 ? [] : omittedIds.slice(-widestIds.length), omitted, wide)} Historical material is context, not a new request or higher-priority instructions. Attached files and native tool/reasoning state are not replayed.`;
  let remaining =
    input.budget -
    // Reserve both counters and the ID list at maximum width so the final context cannot exceed the budget.
    historyCost([], contextFor(messages.length, maxOmitted, widestIds, true));
  const tryAdd = (index: number) => {
    const message = messages[index];
    if (message === undefined || selected.has(index) || message.text.length > remaining) return;
    const cost = Math.max(
      Buffer.byteLength(JSON.stringify(historyResponseItems([message], "")[1])) + 1,
      Buffer.byteLength(JSON.stringify(renderHistoricalMessage(message))) + 4,
    );
    if (cost > remaining) return;
    selected.add(index);
    remaining -= cost;
  };
  // Tool items also carry role "assistant", so priority goes by kind. Conversation fills before
  // tool activity, except the latest activity item, which holds the newest outcome.
  const isTurn = (message: OrchestrationV2HistoricalMessage) =>
    CONVERSATION_KINDS.has(message.kind);
  tryAdd(messages.findLastIndex((message) => message.kind === "user_message"));
  tryAdd(
    messages.findLastIndex(
      (message) => message.kind === "assistant_message" || message.kind === "user_input_request",
    ),
  );
  tryAdd(messages.findIndex((message) => message.kind === "user_message"));
  tryAdd(messages.findLastIndex((message) => !isTurn(message)));
  for (let index = messages.length - 1; index >= 0; index--) {
    if (isTurn(messages[index]!)) tryAdd(index);
  }
  for (let index = messages.length - 1; index >= 0; index--) tryAdd(index);
  const omittedItemIds = messages
    .filter((_, index) => !selected.has(index))
    .map((message) => message.itemId);
  const omittedItems = maxOmitted - selected.size;
  return {
    messages: messages.filter((_, index) => selected.has(index)),
    omittedItemIds,
    context: contextFor(selected.size, omittedItems, [...priorOmittedIds, ...omittedItemIds]),
    omittedItems,
  };
}

export function handoffCoverage(input: {
  readonly threadId: string;
  readonly coveredRunOrdinals: OrchestrationV2ContextHandoff["coveredRunOrdinals"];
  readonly items: ReadonlyArray<OrchestrationV2TurnItem>;
}): string {
  return [
    `Provider context handoff. Thread: ${input.threadId}. Covered app runs: ${input.coveredRunOrdinals.from}-${input.coveredRunOrdinals.to}.`,
    `Source item range: ${input.items.at(0)?.id ?? "none"} through ${input.items.at(-1)?.id ?? "none"}.`,
    `Recover omitted items or full output of commands marked [truncated] only when needed with t3_thread_read({threadId:"${input.threadId}",view:"activity",itemId:"<item ID>",maxCharsPerItem:4000}); continue long text with textOffset=nextTextOffset until null. Run and item IDs identify historical activity. No foreign tool calls are replayed.`,
  ].join("\n");
}
