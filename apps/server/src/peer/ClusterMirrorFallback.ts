import {
  type EnvironmentId,
  NonNegativeInt,
  OrchestrationThreadSearchMatch,
  OrchestrationV2ShellSnapshotJson,
  OrchestrationV2ThreadProjectionJson,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
  type OrchestratorMcpThreadListInput,
  type OrchestratorMcpThreadListItem,
  OrchestratorMcpThreadListResult,
  type OrchestratorMcpThreadReadInput,
  OrchestratorMcpThreadReadResult,
  type OrchestratorMcpThreadTimelineItem,
  Project,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";

import { AsyncAnswerHistory, asyncAnswerPrefix } from "../orchestration-v2/asyncAnswer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";

const MIRROR_TIMEOUT = Duration.seconds(5);
const DEFAULT_THREAD_LIST_LIMIT = 50;
const DEFAULT_THREAD_READ_LIMIT = 20;
const DEFAULT_THREAD_RUN_LIMIT = 20;
const DEFAULT_THREAD_ITEM_MAX_CHARS = 4_000;
const DEFAULT_PROJECT_LIST_LIMIT = 100;

const MirrorShellEnvelope = Schema.Struct({
  nodeId: Schema.String,
  label: Schema.String,
  updatedUnixMs: Schema.Number,
  snapshot: OrchestrationV2ShellSnapshotJson,
});

const MirrorThreadEnvelope = Schema.Struct({
  nodeId: Schema.String,
  label: Schema.String,
  updatedUnixMs: Schema.Number,
  projection: OrchestrationV2ThreadProjectionJson,
});

const MirrorProjectListResult = Schema.Struct({
  projects: Schema.Array(Project),
  nextCursor: Schema.NullOr(NonNegativeInt),
});

const MirrorSearchResponse = Schema.Struct({
  hits: Schema.Array(
    Schema.Struct({
      nodeId: Schema.String,
      threadId: ThreadId,
      title: Schema.String,
      snippet: Schema.String,
      updatedUnixMs: NonNegativeInt,
    }),
  ),
});

const MirrorThreadSearchResult = Schema.Struct({
  currentThreadId: Schema.optional(Schema.NullOr(ThreadId)),
  matches: Schema.Array(
    Schema.Struct({
      threadId: OrchestrationThreadSearchMatch.fields.threadId,
      projectId: OrchestrationThreadSearchMatch.fields.projectId,
      title: Schema.String,
      link: Schema.optional(Schema.String),
      source: Schema.Literals(["title", "user", "assistant"]),
      snippet: Schema.optional(OrchestrationThreadSearchMatch.fields.snippet),
      messageCreatedAt: Schema.optional(OrchestrationThreadSearchMatch.fields.messageCreatedAt),
    }),
  ),
});

const decodeMirrorShell = Schema.decodeUnknownEffect(Schema.fromJsonString(MirrorShellEnvelope));
const decodeMirrorThread = Schema.decodeUnknownEffect(Schema.fromJsonString(MirrorThreadEnvelope));
const decodeMirrorSearch = Schema.decodeUnknownEffect(Schema.fromJsonString(MirrorSearchResponse));
const decodeProjectListResult = Schema.decodeEffect(MirrorProjectListResult);
const decodeThreadListResult = Schema.decodeEffect(OrchestratorMcpThreadListResult);
const decodeThreadReadResult = Schema.decodeEffect(OrchestratorMcpThreadReadResult);
const decodeThreadSearchResult = Schema.decodeEffect(MirrorThreadSearchResult);

export const MIRROR_FALLBACK_TOOLS = new Set([
  "t3_project_list",
  "t3_thread_list",
  "t3_thread_read",
  "t3_thread_search",
]);

function jsonText(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function turnItemText(item: OrchestrationV2TurnItem): string | null {
  switch (item.type) {
    case "notification":
      return [item.summary, item.detail].filter((part) => part !== undefined).join("\n");
    case "user_message":
    case "assistant_message":
    case "reasoning":
      return item.text;
    case "proposed_plan":
      return item.markdown;
    case "todo_list":
      return [item.explanation, ...item.steps.map((step) => `[${step.status}] ${step.text}`)]
        .filter((line): line is string => line !== undefined)
        .join("\n");
    case "user_input_request":
      return item.questionAnswer === undefined
        ? jsonText(item.questions)
        : jsonText({ answers: item.questionAnswer.answers, questions: item.questions });
    case "file_change":
      return [
        item.fileName,
        item.additions === undefined && item.deletions === undefined
          ? undefined
          : `+${item.additions ?? 0} -${item.deletions ?? 0}`,
        item.diffStr ?? item.newStr,
      ]
        .filter((line): line is string => line !== undefined)
        .join("\n");
    case "command_execution":
      return [`$ ${item.input}`, item.output]
        .filter((line): line is string => line !== undefined)
        .join("\n");
    case "file_search":
      return jsonText({ pattern: item.pattern, results: item.results });
    case "web_search":
      return jsonText({ patterns: item.patterns, results: item.results });
    case "approval_request":
      return [item.prompt ?? item.requestKind, item.reason]
        .filter((line): line is string => line !== undefined)
        .join("\n");
    case "checkpoint":
      return jsonText(item.files);
    case "dynamic_tool":
      return [
        item.toolName ?? undefined,
        item.input === undefined ? undefined : jsonText(item.input),
        item.output === undefined ? undefined : jsonText(item.output),
      ]
        .filter((line): line is string => line !== undefined)
        .join("\n");
    case "error":
      return item.failure.message;
    case "subagent":
      return [item.prompt || undefined, item.result ?? undefined]
        .filter((line): line is string => line !== undefined)
        .join("\n");
    default:
      return null;
  }
}

function isMessageTimelineItem(item: OrchestrationV2TurnItem): boolean {
  return (
    item.type === "user_message" ||
    item.type === "assistant_message" ||
    item.type === "proposed_plan" ||
    item.type === "error" ||
    item.type === "notification"
  );
}

function isThreadSettled(thread: {
  readonly settledOverride?: "settled" | "active" | null | undefined;
  readonly settledAt?: DateTime.Utc | null | undefined;
}) {
  const settled =
    thread.settledOverride === "settled" ||
    (thread.settledOverride !== "active" && thread.settledAt != null);
  return {
    settled,
    settledAt: thread.settledAt == null ? null : DateTime.formatIso(thread.settledAt),
  };
}

function isThreadSnoozed(
  snoozedUntil: DateTime.Utc | null | undefined,
  nowMs: number,
): { readonly snoozed: boolean; readonly snoozedUntil: string | null } {
  const active = snoozedUntil != null && DateTime.toEpochMillis(snoozedUntil) > nowMs;
  return {
    snoozed: active,
    snoozedUntil: active && snoozedUntil != null ? DateTime.formatIso(snoozedUntil) : null,
  };
}

function shellToListItem(
  scope: Pick<McpInvocationContext.McpInvocationScope, "client">,
  targetEnvironmentId: EnvironmentId,
  shell: OrchestrationV2ThreadShell,
  nowMs: number,
): OrchestratorMcpThreadListItem {
  return {
    threadId: shell.id,
    projectId: shell.projectId,
    title: shell.title,
    link: McpInvocationContext.threadLinkFor(
      { environmentId: targetEnvironmentId, client: scope.client },
      shell.id,
      shell.title,
    ),
    createdBy: shell.createdBy,
    creationSource: shell.creationSource,
    status: shell.status,
    latestRunId: shell.latestRunId,
    providerInstanceId: shell.modelSelection.instanceId,
    model: shell.modelSelection.model,
    runtimeMode: shell.runtimeMode,
    interactionMode: shell.interactionMode,
    linkedPullRequest: shell.linkedPullRequest ?? null,
    ...isThreadSettled(shell),
    ...isThreadSnoozed(shell.snoozedUntil, nowMs),
    pinned: shell.pinnedAt != null,
    parentThreadId: shell.lineage.parentThreadId,
    relationshipToParent: shell.lineage.relationshipToParent,
    ...(shell.delegatedFrom == null ? {} : { delegatedFrom: shell.delegatedFrom }),
    itemCount: shell.visibleItemCount,
    createdAt: DateTime.formatIso(shell.createdAt),
    updatedAt: DateTime.formatIso(shell.updatedAt),
  };
}

function buildThreadReadResult(
  scope: Pick<McpInvocationContext.McpInvocationScope, "client">,
  targetEnvironmentId: EnvironmentId,
  projection: OrchestrationV2ThreadProjection,
  input: OrchestratorMcpThreadReadInput,
  nowMs: number,
): OrchestratorMcpThreadReadResult {
  const view = input.view ?? "messages";
  const limit = Math.min(Math.max(input.limit ?? DEFAULT_THREAD_READ_LIMIT, 1), 100);
  const runLimit = Math.min(Math.max(input.runLimit ?? DEFAULT_THREAD_RUN_LIMIT, 1), 50);
  const maxChars = Math.min(
    Math.max(input.maxCharsPerItem ?? DEFAULT_THREAD_ITEM_MAX_CHARS, 1),
    20_000,
  );
  const newestFirst = input.beforePosition !== undefined || input.afterPosition === undefined;

  const answers = new AsyncAnswerHistory();
  for (const { item } of projection.visibleTurnItems) answers.add(item);
  const messagesById = new Map(projection.messages.map((m) => [String(m.id), answers.message(m)]));
  const filteredRows = projection.visibleTurnItems
    .filter(
      ({ item }) =>
        view === "activity" ||
        isMessageTimelineItem(item) ||
        (item.type === "user_input_request" &&
          item.questionAnswer &&
          messagesById.has(asyncAnswerPrefix + item.requestId)),
    )
    .toSorted((a, b) => a.position - b.position);

  const selectedRows =
    input.itemId !== undefined
      ? filteredRows.filter((row) => row.sourceItemId === input.itemId)
      : newestFirst
        ? filteredRows
            .filter(
              (row) => input.beforePosition === undefined || row.position < input.beforePosition,
            )
            .slice(-limit)
        : filteredRows
            .filter(
              (row) => input.afterPosition === undefined || row.position > input.afterPosition,
            )
            .slice(0, limit);

  const items: Array<OrchestratorMcpThreadTimelineItem> = selectedRows.map((row) => {
    const messageId =
      row.item.type === "user_message" || row.item.type === "assistant_message"
        ? row.item.messageId
        : null;
    const message = messageId === null ? undefined : messagesById.get(messageId);
    const rawText =
      (row.item.type === "user_message" || row.item.type === "assistant_message") &&
      (row.item.textOmitted === true || row.item.text.length === 0) &&
      message !== undefined
        ? message.text
        : turnItemText(answers.turnItem(row.item));
    const offset = input.itemId !== undefined ? Math.max(0, input.textOffset ?? 0) : 0;
    const end = rawText === null ? 0 : Math.min(rawText.length, offset + maxChars);
    const textTruncated = rawText !== null && rawText.length > end;
    return {
      position: row.position,
      visibility: row.visibility,
      sourceThreadId: row.sourceThreadId,
      itemId: row.sourceItemId,
      ...(row.item.type === "subagent" ? { subagentId: row.item.subagentId } : {}),
      runId: row.item.runId,
      messageId,
      createdBy: message?.createdBy ?? null,
      creationSource: message?.creationSource ?? null,
      ...(message?.senderThreadId === undefined ? {} : { senderThreadId: message.senderThreadId }),
      type: row.item.type,
      status: row.item.status,
      title: row.item.title,
      text: rawText === null ? null : rawText.slice(offset, end),
      textTruncated,
      nextTextOffset: textTruncated ? end : null,
      updatedAt: DateTime.formatIso(row.item.updatedAt),
    };
  });

  const sortedRuns = projection.runs.toSorted((a, b) => b.ordinal - a.ordinal);
  const latestRun = sortedRuns[0] ?? null;
  const activeRun =
    sortedRuns.find(
      (r) =>
        r.status === "queued" ||
        r.status === "preparing" ||
        r.status === "starting" ||
        r.status === "running" ||
        r.status === "waiting",
    ) ?? null;

  const firstPos = selectedRows[0]?.position ?? null;
  const lastPos = selectedRows.at(-1)?.position ?? null;
  const oldestOverall = filteredRows[0]?.position ?? null;
  const newestOverall = filteredRows.at(-1)?.position ?? null;
  const earlierPosition =
    firstPos !== null && oldestOverall !== null && firstPos > oldestOverall ? firstPos : null;
  const hasMore = lastPos !== null && newestOverall !== null && lastPos < newestOverall;

  return {
    thread: {
      threadId: projection.thread.id,
      projectId: projection.thread.projectId,
      title: projection.thread.title,
      link: McpInvocationContext.threadLinkFor(
        { environmentId: targetEnvironmentId, client: scope.client },
        projection.thread.id,
        projection.thread.title,
      ),
      createdBy: projection.thread.createdBy,
      creationSource: projection.thread.creationSource,
      status: activeRun?.status ?? latestRun?.status ?? "idle",
      latestRunId: latestRun?.id ?? null,
      activeRunId: activeRun?.id ?? null,
      providerInstanceId: projection.thread.modelSelection.instanceId,
      model: projection.thread.modelSelection.model,
      runtimeMode: projection.thread.runtimeMode,
      interactionMode: projection.thread.interactionMode,
      linkedPullRequest: projection.thread.linkedPullRequest ?? null,
      titleRegeneration:
        projection.thread.titleRegeneration == null
          ? null
          : {
              requestId: projection.thread.titleRegeneration.requestId,
              startedAt: DateTime.formatIso(projection.thread.titleRegeneration.startedAt),
            },
      lastTitleRegeneration:
        projection.thread.lastTitleRegeneration == null
          ? null
          : {
              ...projection.thread.lastTitleRegeneration,
              completedAt: DateTime.formatIso(projection.thread.lastTitleRegeneration.completedAt),
            },
      branch: projection.thread.branch,
      worktreePath: projection.thread.worktreePath,
      parentThreadId: projection.thread.lineage.parentThreadId,
      relationshipToParent: projection.thread.lineage.relationshipToParent,
      ...(projection.thread.delegatedFrom == null
        ? {}
        : { delegatedFrom: projection.thread.delegatedFrom }),
      runCount: projection.runs.length,
      itemCount: filteredRows.length,
      pendingRequestCount: projection.runtimeRequests.filter((r) => r.status === "pending").length,
      archived: projection.thread.archivedAt !== null,
      ...isThreadSettled(projection.thread),
      ...isThreadSnoozed(projection.thread.snoozedUntil, nowMs),
      pinned: projection.thread.pinnedAt != null,
      createdAt: DateTime.formatIso(projection.thread.createdAt),
      updatedAt: DateTime.formatIso(projection.thread.updatedAt),
    },
    recentRuns: sortedRuns.slice(0, runLimit).map((run) => ({
      runId: run.id,
      ordinal: run.ordinal,
      status: run.status,
      providerInstanceId: run.modelSelection.instanceId,
      model: run.modelSelection.model,
      requestedAt: DateTime.formatIso(run.requestedAt),
      startedAt: run.startedAt === null ? null : DateTime.formatIso(run.startedAt),
      completedAt: run.completedAt === null ? null : DateTime.formatIso(run.completedAt),
    })),
    items,
    nextPosition: hasMore ? lastPos : null,
    hasMore,
    earlierPosition,
  };
}

/**
 * Serves read-only MCP tool queries (`t3_project_list`, `t3_thread_list`, `t3_thread_read`)
 * from the central `t3-link` hub mirror when the target node is asleep or unreachable.
 */
export const tryReadFromClusterMirror = Effect.fn("ClusterMirrorFallback.tryReadFromClusterMirror")(
  function* (input: {
    readonly httpClient: HttpClient.HttpClient;
    readonly hubOrigin: string;
    readonly nodeId: string;
    readonly environmentId: EnvironmentId;
    readonly scope: Pick<McpInvocationContext.McpInvocationScope, "client">;
    readonly toolName: string;
    readonly params: unknown;
  }) {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const encodedNode = encodeURIComponent(input.nodeId);

    if (input.toolName === "t3_project_list") {
      const response = yield* input.httpClient
        .get(`${input.hubOrigin}/_cluster/mirror/nodes/${encodedNode}/shell`)
        .pipe(Effect.timeout(MIRROR_TIMEOUT));
      if (response.status !== 200) return Option.none<unknown>();
      const decoded = yield* decodeMirrorShell(yield* response.text);
      const args = (input.params ?? {}) as { readonly cursor?: number; readonly limit?: number };
      const cursor = Math.max(0, args.cursor ?? 0);
      const limit = Math.min(Math.max(args.limit ?? DEFAULT_PROJECT_LIST_LIMIT, 1), 100);
      const projects = decoded.snapshot.projects
        .slice(cursor, cursor + limit)
        .map((project) => ({ ...project, deletedAt: null }));
      const nextCursor = cursor + limit < decoded.snapshot.projects.length ? cursor + limit : null;
      const validated = yield* decodeProjectListResult({
        projects,
        nextCursor,
      });
      return Option.some<unknown>(validated);
    }

    if (input.toolName === "t3_thread_list") {
      const response = yield* input.httpClient
        .get(`${input.hubOrigin}/_cluster/mirror/nodes/${encodedNode}/shell`)
        .pipe(Effect.timeout(MIRROR_TIMEOUT));
      if (response.status !== 200) return Option.none<unknown>();
      const decoded = yield* decodeMirrorShell(yield* response.text);
      const args = (input.params ?? {}) as OrchestratorMcpThreadListInput;
      const statuses =
        args.statuses === undefined || args.statuses.length === 0 ? null : new Set(args.statuses);
      const titleContains = args.titleContains?.toLocaleLowerCase();
      const filtered = decoded.snapshot.threads
        .filter((t) => t.deletedAt === null)
        .filter(
          (t) =>
            args.allProjects === true ||
            args.projectId === undefined ||
            t.projectId === args.projectId,
        )
        .filter(
          (t) => args.includeSubagents !== false || t.lineage.relationshipToParent !== "subagent",
        )
        .filter((t) => statuses === null || statuses.has(t.status))
        .filter((t) => args.settled === undefined || isThreadSettled(t).settled === args.settled)
        .filter(
          (t) =>
            args.snoozed === undefined ||
            isThreadSnoozed(t.snoozedUntil, nowMs).snoozed === args.snoozed,
        )
        .filter(
          (t) => titleContains === undefined || t.title.toLocaleLowerCase().includes(titleContains),
        )
        .toSorted(
          (a, b) => DateTime.toEpochMillis(b.updatedAt) - DateTime.toEpochMillis(a.updatedAt),
        );
      const cursor = Math.max(0, args.cursor ?? 0);
      const limit = Math.min(Math.max(args.limit ?? DEFAULT_THREAD_LIST_LIMIT, 1), 100);
      const page = filtered.slice(cursor, cursor + limit);
      const result: OrchestratorMcpThreadListResult = {
        projectId: args.allProjects ? null : (args.projectId ?? null),
        currentThreadId: null,
        threads: page.map((shell) =>
          shellToListItem(input.scope, input.environmentId, shell, nowMs),
        ),
        nextCursor: cursor + limit < filtered.length ? cursor + limit : null,
        total: filtered.length,
      };
      const validated = yield* decodeThreadListResult(result);
      return Option.some<unknown>(validated);
    }

    if (input.toolName === "t3_thread_read") {
      const args = input.params as OrchestratorMcpThreadReadInput;
      const threadId: ThreadId = args.threadId;
      const response = yield* input.httpClient
        .get(
          `${input.hubOrigin}/_cluster/mirror/nodes/${encodedNode}/threads/${encodeURIComponent(threadId)}`,
        )
        .pipe(Effect.timeout(MIRROR_TIMEOUT));
      if (response.status !== 200) return Option.none<unknown>();
      const decoded = yield* decodeMirrorThread(yield* response.text);
      const result = buildThreadReadResult(
        input.scope,
        input.environmentId,
        decoded.projection,
        args,
        nowMs,
      );
      const validated = yield* decodeThreadReadResult(result);
      return Option.some<unknown>(validated);
    }

    if (input.toolName === "t3_thread_search") {
      const args = (input.params ?? {}) as {
        readonly query?: string;
        readonly limit?: number;
        readonly projectId?: ProjectId;
      };
      const query = args.query?.trim() ?? "";
      if (query.length === 0) return Option.none<unknown>();
      const limit = Math.min(Math.max(args.limit ?? 20, 1), 100);
      const searchResponse = yield* input.httpClient
        .get(
          `${input.hubOrigin}/_cluster/mirror/search?q=${encodeURIComponent(query)}&node=${encodedNode}&limit=${limit}`,
        )
        .pipe(Effect.timeout(MIRROR_TIMEOUT));
      if (searchResponse.status !== 200) return Option.none<unknown>();
      const searchDecoded = yield* decodeMirrorSearch(yield* searchResponse.text);
      const shellResponse = yield* input.httpClient
        .get(`${input.hubOrigin}/_cluster/mirror/nodes/${encodedNode}/shell`)
        .pipe(Effect.timeout(MIRROR_TIMEOUT));
      const shellByThreadId = new Map<ThreadId, OrchestrationV2ThreadShell>();
      if (shellResponse.status === 200) {
        const shellDecoded = yield* decodeMirrorShell(yield* shellResponse.text).pipe(
          Effect.option,
        );
        if (Option.isSome(shellDecoded)) {
          for (const thread of [
            ...shellDecoded.value.snapshot.threads,
            ...shellDecoded.value.snapshot.archivedThreads,
          ]) {
            shellByThreadId.set(thread.id, thread);
          }
        }
      }
      const matches = searchDecoded.hits
        .flatMap((hit) => {
          const shell = shellByThreadId.get(hit.threadId);
          if (shell === undefined || shell.deletedAt !== null) return [];
          if (args.projectId !== undefined && shell.projectId !== args.projectId) return [];
          return [
            {
              threadId: hit.threadId,
              projectId: shell.projectId,
              title: hit.title || shell.title,
              link: McpInvocationContext.threadLinkFor(
                { environmentId: input.environmentId, client: input.scope.client },
                hit.threadId,
                hit.title || shell.title,
              ),
              source: hit.snippet.length > 0 ? ("assistant" as const) : ("title" as const),
              ...(hit.snippet.length > 0 ? { snippet: hit.snippet } : {}),
            },
          ];
        })
        .slice(0, limit);
      const validated = yield* decodeThreadSearchResult({
        currentThreadId: null,
        matches,
      });
      return Option.some<unknown>(validated);
    }

    return Option.none<unknown>();
  },
  Effect.tapError((error) =>
    Effect.logDebug("ClusterMirrorFallback skipped", { error: String(error) }),
  ),
  Effect.orElseSucceed(() => Option.none<unknown>()),
);
