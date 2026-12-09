import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { describe, expect, it, vi } from "@effect/vitest";

import * as ServerConfig from "../config.ts";
import * as ThreadImportService from "../orchestration-v2/ThreadImportService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ClusterThreadResume from "./ClusterThreadResume.ts";
import * as HandoffGit from "./handoff/HandoffGit.ts";

const sourceEnvId = EnvironmentId.make("08c4b573-ec94-48b7-a573-ed2cfafc2d2c");
const sourceProjectId = ProjectId.make("project-remote");
const localProjectId = ProjectId.make("project-local");
const sourceThreadId = ThreadId.make("thread-asleep-1");
const importedThreadId = ThreadId.make("thread:import:resumed1");
const runId = RunId.make("run-1");
const messageId = MessageId.make("msg-1");
const itemId = TurnItemId.make("item-1");
const providerInstanceId = ProviderInstanceId.make("claude");
const nowIso = "2026-12-09T12:00:00.000Z";
const bundleSha = "a".repeat(64);

const mirrorHttpClient = HttpClient.make((request) => {
  if (request.url.endsWith("/_cluster/mirror/nodes")) {
    return Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        new Response(
          JSON.stringify({
            nodes: [
              {
                nodeId: "macbook",
                environmentId: sourceEnvId,
                label: "MacBook Pro (53)",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      ),
    );
  }
  if (request.url.endsWith(`/_cluster/mirror/nodes/macbook/threads/${sourceThreadId}`)) {
    return Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        new Response(
          JSON.stringify({
            nodeId: "macbook",
            label: "MacBook Pro (53)",
            updatedUnixMs: 1_796_800_000_000,
            projection: {
              thread: {
                id: sourceThreadId,
                projectId: sourceProjectId,
                title: "Asleep MacBook feature",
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
                branch: "grant/feature",
                worktreePath: null,
                linkedPullRequest: null,
                titleRegeneration: null,
                lineage: {
                  rootThreadId: sourceThreadId,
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
              runs: [],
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
                  threadId: sourceThreadId,
                  runId,
                  nodeId: null,
                  role: "user",
                  text: "Finish the benchmark patch",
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
                  sourceThreadId,
                  sourceItemId: itemId,
                  item: {
                    id: itemId,
                    threadId: sourceThreadId,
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
                    text: "Finish the benchmark patch",
                    attachments: [],
                    startedAt: nowIso,
                    completedAt: nowIso,
                    updatedAt: nowIso,
                  },
                },
              ],
              updatedAt: nowIso,
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      ),
    );
  }
  if (request.url.endsWith(`/_cluster/mirror/nodes/macbook/threads/${sourceThreadId}/bundle`)) {
    return Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        new Response(
          JSON.stringify({
            nodeId: "macbook",
            threadId: sourceThreadId,
            branch: "grant/feature",
            tip: "1111111111111111111111111111111111111111",
            snapshot: "2222222222222222222222222222222222222222",
            repoCanonicalKey: "github.com/greaber/t3code",
            bundleSha256: bundleSha,
            bundleBytes: 12,
            updatedUnixMs: 1_796_800_000_000,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      ),
    );
  }
  if (request.url.endsWith(`/_cluster/blobs/${bundleSha}`)) {
    return Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        new Response(new Uint8Array([1, 2, 3, 4]), {
          status: 200,
          headers: { "content-type": "application/x-git-bundle" },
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
                threadId: sourceThreadId,
                title: "Asleep MacBook feature",
                snippet: "Finish the [benchmark] patch",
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

describe("ClusterThreadResume", () => {
  it.effect(
    "resumes an asleep node's mirrored thread with its WIP git bundle and searches mirror FTS",
    () =>
      Effect.gen(function* () {
        let appliedBranch: string | null = null;
        let importedTitle = "";
        let importedMessageCount = 0;

        const testLayer = ClusterThreadResume.layer.pipe(
          Layer.provide(
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-cluster-resume-test-" }),
          ),
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(
            Layer.mock(ProjectService.ProjectService)({
              listPage: () =>
                Effect.succeed({
                  projects: [
                    {
                      id: localProjectId,
                      title: "t3code",
                      workspaceRoot: "/d/repos/t3code",
                      defaultModelSelection: null,
                      scripts: [],
                      createdAt: nowIso,
                      updatedAt: nowIso,
                      deletedAt: null,
                    },
                  ],
                  nextCursor: null,
                }),
            }),
          ),
          Layer.provide(
            Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({
              resolve: () =>
                Effect.succeed({
                  canonicalKey: "github.com/greaber/t3code",
                  locator: {
                    source: "git-remote" as const,
                    remoteName: "origin",
                    remoteUrl: "https://github.com/greaber/t3code.git",
                  },
                  owner: "greaber",
                  name: "t3code",
                  displayName: "greaber/t3code",
                }),
            }),
          ),
          Layer.provide(
            Layer.mock(HandoffGit.HandoffGit)({
              apply: (input) =>
                Effect.sync(() => {
                  appliedBranch = input.branch;
                  return { branch: input.branch, undo: Effect.void };
                }),
            }),
          ),
          Layer.provide(
            Layer.mock(ThreadImportService.ThreadImportService)({
              importThread: (input) =>
                Effect.gen(function* () {
                  if (input.workspace !== undefined) {
                    yield* input.workspace;
                  }
                  importedTitle = input.title;
                  importedMessageCount = input.messages.length;
                  return {
                    threadId: importedThreadId,
                    projectId: input.projectId,
                    created: true,
                    runId,
                  };
                }),
            }),
          ),
          Layer.provide(Layer.succeed(HttpClient.HttpClient, mirrorHttpClient)),
          Layer.provide(NodeServices.layer),
        );

        vi.stubEnv("T3CODE_CLUSTER_HUB_URL", "http://127.0.0.1:4480");
        try {
          const result = yield* ClusterThreadResume.ClusterThreadResume.pipe(
            Effect.flatMap((svc) =>
              Effect.all({
                search: svc.searchMirror({ query: "benchmark" }),
                resumed: svc.resumeFromMirror({
                  sourceEnvironmentId: sourceEnvId,
                  sourceThreadId,
                }),
                resumedByNodeId: svc.resumeFromMirror({
                  sourceEnvironmentId: EnvironmentId.make("macbook"),
                  sourceThreadId,
                }),
              }),
            ),
            Effect.provide(testLayer),
          );

          expect(result.search.hits).toHaveLength(1);
          expect(result.search.hits[0]?.nodeId).toBe("macbook");
          expect(result.search.hits[0]?.nodeLabel).toBe("MacBook Pro (53)");
          expect(result.search.hits[0]?.environmentId).toBe(sourceEnvId);
          expect(result.resumed.threadId).toBe(importedThreadId);
          expect(result.resumed.projectId).toBe(localProjectId);
          expect(result.resumed.bundleApplied).toBe(true);
          expect(result.resumed.branch).toBe("grant/feature");
          expect(result.resumedByNodeId.threadId).toBe(importedThreadId);
          expect(appliedBranch).toBe("grant/feature");
          expect(importedTitle).toBe("Asleep MacBook feature");
          expect(importedMessageCount).toBe(1);
        } finally {
          vi.unstubAllEnvs();
        }
      }),
  );
});
