import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  EnvironmentId,
  MessageId,
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadListResult,
  type OrchestratorMcpThreadReadResult,
  type Project,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { describe, expect, it, vi } from "@effect/vitest";

import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import { OrchestratorToolkit } from "../mcp/toolkits/orchestrator/tools.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { tryReadFromClusterMirror } from "./ClusterMirrorFallback.ts";
import * as PeerForwarding from "./PeerForwarding.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";

const targetEnvId = EnvironmentId.make("08c4b573-ec94-48b7-a573-ed2cfafc2d2c");
const projectId = ProjectId.make("project-1");
const threadId = ThreadId.make("thread-1");
const runId = RunId.make("run-1");
const messageId = MessageId.make("msg-1");
const itemId = TurnItemId.make("item-1");
const providerInstanceId = ProviderInstanceId.make("claude");
const nowIso = "2026-12-09T12:00:00.000Z";

const fakeShellPayload = JSON.stringify({
  nodeId: "macbook",
  label: "MacBook Pro (53)",
  updatedUnixMs: 1_796_800_000_000,
  snapshot: {
    schemaVersion: 1,
    snapshotSequence: 42,
    projects: [
      {
        id: projectId,
        title: "t3code",
        workspaceRoot: "/Users/grant/repos/t3code",
        defaultModelSelection: null,
        scripts: [],
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    ],
    threads: [
      {
        id: threadId,
        projectId,
        title: "Offline laptop thread",
        createdBy: "user",
        creationSource: "web",
        status: "idle",
        providerInstanceId,
        latestRunId: runId,
        activeRunId: null,
        activeProviderThreadId: null,
        modelSelection: {
          instanceId: providerInstanceId,
          provider: "claudeAgent",
          model: "claude-opus-4-6",
        },
        runtimeMode: "auto",
        interactionMode: "default",
        branch: "grant/main",
        worktreePath: null,
        linkedPullRequest: null,
        lineage: {
          rootThreadId: threadId,
          parentThreadId: null,
          relationshipToParent: null,
          forkedFromItemId: null,
        },
        forkedFrom: null,
        itemCount: 1,
        visibleItemCount: 1,
        archivedAt: null,
        deletedAt: null,
        pinnedAt: null,
        settledOverride: null,
        settledAt: null,
        snoozedUntil: null,
        pendingRuntimeRequest: null,
        latestVisibleMessage: null,
        latestUserMessageAt: nowIso,
        hasActionableProposedPlan: false,
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    ],
    archivedThreads: [],
  },
});

const fakeThreadPayload = JSON.stringify({
  nodeId: "macbook",
  label: "MacBook Pro (53)",
  updatedUnixMs: 1_796_800_000_000,
  projection: {
    thread: {
      id: threadId,
      projectId,
      title: "Offline laptop thread",
      createdBy: "user",
      creationSource: "web",
      providerInstanceId,
      activeProviderThreadId: null,
      modelSelection: {
        instanceId: providerInstanceId,
        provider: "claudeAgent",
        model: "claude-opus-4-6",
      },
      runtimeMode: "auto",
      interactionMode: "default",
      branch: "grant/main",
      worktreePath: null,
      linkedPullRequest: null,
      titleRegeneration: null,
      lineage: {
        rootThreadId: threadId,
        parentThreadId: null,
        relationshipToParent: null,
        forkedFromItemId: null,
      },
      forkedFrom: null,
      archivedAt: null,
      deletedAt: null,
      pinnedAt: null,
      settledOverride: null,
      settledAt: null,
      snoozedUntil: null,
      lastVisitedAt: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    },
    runs: [
      {
        id: runId,
        threadId,
        ordinal: 1,
        status: "completed",
        providerInstanceId,
        providerThreadId: null,
        userMessageId: messageId,
        rootNodeId: null,
        activeAttemptId: null,
        modelSelection: {
          instanceId: providerInstanceId,
          provider: "claudeAgent",
          model: "claude-opus-4-6",
        },
        requestedAt: nowIso,
        startedAt: nowIso,
        completedAt: nowIso,
        checkpointId: null,
        contextHandoffId: null,
      },
    ],
    attempts: [],
    nodes: [],
    subagents: [],
    providerSessions: [],
    providerThreads: [],
    providerTurns: [],
    runtimeRequests: [],
    messages: [
      {
        id: messageId,
        threadId,
        runId,
        nodeId: null,
        role: "user",
        text: "Check the GPU run on j5",
        attachments: [],
        streaming: false,
        createdBy: "user",
        creationSource: "web",
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    ],
    plans: [],
    turnItems: [],
    checkpointScopes: [],
    checkpoints: [],
    contextHandoffs: [],
    contextTransfers: [],
    visibleTurnItems: [
      {
        position: 0,
        visibility: "local",
        sourceThreadId: threadId,
        sourceItemId: itemId,
        item: {
          id: itemId,
          threadId,
          runId,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 0,
          type: "user_message",
          status: "completed",
          title: null,
          messageId,
          createdBy: "user",
          creationSource: "web",
          inputIntent: "turn_start",
          text: "",
          textOmitted: true,
          attachments: [],
          startedAt: nowIso,
          completedAt: nowIso,
          updatedAt: nowIso,
        },
      },
    ],
    updatedAt: nowIso,
  },
});

const makeMirrorHttpClient = () =>
  HttpClient.make((request) => {
    if (request.url.endsWith("/_cluster/nodes")) {
      const nodes = [
        {
          node_id: "macbook",
          label: "Laptop",
          environment_id: targetEnvId,
          status: "asleep",
          last_seen_unix_ms: 1_796_800_000_000,
        },
      ];
      return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({ nodes })));
    }
    if (request.url.endsWith("/_cluster/mirror/nodes/macbook/shell")) {
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response(fakeShellPayload, {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        ),
      );
    }
    if (request.url.endsWith(`/_cluster/mirror/nodes/macbook/threads/${threadId}`)) {
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response(fakeThreadPayload, {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        ),
      );
    }
    if (request.url.includes("/_cluster/mirror/search?")) {
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response(
            JSON.stringify({
              hits: [
                {
                  nodeId: "macbook",
                  threadId,
                  title: "Offline laptop thread",
                  snippet: "Check the [GPU] run on j5",
                  updatedUnixMs: 1_796_800_000_000,
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        ),
      );
    }
    return Effect.succeed(
      HttpClientResponse.fromWeb(request, new Response("not found", { status: 404 })),
    );
  });

describe("ClusterMirrorFallback", () => {
  it.effect(
    "offline browsing can use the mirror, but a delegated result requires a live read",
    () =>
      Effect.gen(function* () {
        const forwarding = yield* PeerForwarding.PeerForwarding;
        const scope: McpInvocationScope = {
          environmentId: EnvironmentId.make("037fd648-5a96-4db0-bd63-6dde7f282554"),
          requestNamespace: "test",
          capabilities: new Set(["orchestration"]),
          thread: undefined,
          client: undefined,
          issuedAt: 1,
        };
        vi.stubEnv("T3CODE_CLUSTER_HUB_URL", "http://127.0.0.1:4480");
        yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
        const page = yield* forwarding.call(
          scope,
          OrchestratorToolkit.tools.t3_thread_read,
          targetEnvId,
          { threadId },
        );
        expect(page.items[0]?.text).toBe("Check the GPU run on j5");
        const result = yield* Effect.flip(forwarding.readThread(scope, targetEnvId, { threadId }));
        expect(result.code).toBe("environment_unreachable");
      }).pipe(
        Effect.scoped,
        Effect.provide(
          PeerForwarding.layer.pipe(
            Layer.provide(Sqlite.layerMemory),
            Layer.provide(NodeCrypto.layer),
            Layer.provide(Layer.mock(ThreadManagement.ThreadManagementService)({})),
            Layer.provide(Layer.mock(PeerLinks.PeerLinks)({ enabled: Effect.succeed(true) })),
            Layer.provide(
              Layer.mock(PeerMcpClient.PeerMcpClient)({
                call: () =>
                  Effect.fail(
                    new OrchestratorMcpFailure({
                      code: "environment_unreachable",
                      message: "Asleep",
                    }),
                  ),
              }),
            ),
            Layer.provide(Layer.succeed(HttpClient.HttpClient, makeMirrorHttpClient())),
          ),
        ),
      ),
  );

  it.effect(
    "serves t3_project_list, t3_thread_list, and t3_thread_read from the central hub mirror",
    () =>
      Effect.gen(function* () {
        const httpClient = makeMirrorHttpClient();
        const projects = yield* tryReadFromClusterMirror({
          httpClient,
          hubOrigin: "http://127.0.0.1:4480",
          nodeId: "macbook",
          environmentId: targetEnvId,
          scope: { client: undefined },
          toolName: "t3_project_list",
          params: {},
        });
        expect(Option.isSome(projects)).toBe(true);
        if (Option.isSome(projects)) {
          const value = projects.value as { projects: ReadonlyArray<Project> };
          expect(value.projects).toHaveLength(1);
          expect(value.projects[0]?.id).toBe(projectId);
        }

        const listed = yield* tryReadFromClusterMirror({
          httpClient,
          hubOrigin: "http://127.0.0.1:4480",
          nodeId: "macbook",
          environmentId: targetEnvId,
          scope: { client: undefined },
          toolName: "t3_thread_list",
          params: { allProjects: true },
        });
        expect(Option.isSome(listed)).toBe(true);
        if (Option.isSome(listed)) {
          const value = listed.value as OrchestratorMcpThreadListResult;
          expect(value.total).toBe(1);
          expect(value.threads[0]?.threadId).toBe(threadId);
          expect(value.threads[0]?.title).toBe("Offline laptop thread");
        }

        const read = yield* tryReadFromClusterMirror({
          httpClient,
          hubOrigin: "http://127.0.0.1:4480",
          nodeId: "macbook",
          environmentId: targetEnvId,
          scope: { client: undefined },
          toolName: "t3_thread_read",
          params: { threadId, view: "messages" },
        });
        expect(Option.isSome(read)).toBe(true);
        if (Option.isSome(read)) {
          const value = read.value as OrchestratorMcpThreadReadResult;
          expect(value.thread.title).toBe("Offline laptop thread");
          expect(value.items).toHaveLength(1);
          expect(value.items[0]?.text).toBe("Check the GPU run on j5");
        }

        const searched = yield* tryReadFromClusterMirror({
          httpClient,
          hubOrigin: "http://127.0.0.1:4480",
          nodeId: "macbook",
          environmentId: targetEnvId,
          scope: { client: undefined },
          toolName: "t3_thread_search",
          params: { query: "GPU" },
        });
        expect(Option.isSome(searched)).toBe(true);
        if (Option.isSome(searched)) {
          const value = searched.value as {
            matches: ReadonlyArray<{ threadId: string; title: string; snippet?: string }>;
          };
          expect(value.matches).toHaveLength(1);
          expect(value.matches[0]?.threadId).toBe(threadId);
          expect(value.matches[0]?.snippet).toContain("GPU");
        }
      }),
  );
});
