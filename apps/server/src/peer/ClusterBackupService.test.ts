import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId, ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { describe, expect, it, vi } from "@effect/vitest";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as ClusterBackupService from "./ClusterBackupService.ts";
import * as HandoffGit from "./handoff/HandoffGit.ts";

const envId = EnvironmentId.make("08c4b573-ec94-48b7-a573-ed2cfafc2d2c");
const projectId = ProjectId.make("project-1");
const threadId = ThreadId.make("thread-1");
const providerInstanceId = ProviderInstanceId.make("claude");

describe("ClusterBackupService", () => {
  it.effect("uploads changed WIP git bundles once and deduplicates unchanged sweeps", () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const blobPuts: Array<string> = [];
      const bundleMetaPuts: Array<string> = [];
      const existingBlobs = new Set<string>();

      const fakeHttp = HttpClient.make((request) => {
        if (request.url.endsWith("/_cluster/nodes")) {
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(
                JSON.stringify({
                  nodes: [{ node_id: "macbook", environment_id: envId }],
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              ),
            ),
          );
        }
        const blobMatch = request.url.match(/\/_cluster\/blobs\/([0-9a-f]{64})$/);
        if (blobMatch !== null) {
          const sha = blobMatch[1]!;
          if (request.method === "HEAD") {
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                new Response(null, { status: existingBlobs.has(sha) ? 200 : 404 }),
              ),
            );
          }
          if (request.method === "PUT") {
            existingBlobs.add(sha);
            blobPuts.push(sha);
            return Effect.succeed(
              HttpClientResponse.fromWeb(request, new Response("{}", { status: 200 })),
            );
          }
        }
        if (
          request.method === "PUT" &&
          request.url.endsWith(`/_cluster/mirror/nodes/macbook/threads/${threadId}/bundle`)
        ) {
          bundleMetaPuts.push(request.url);
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, new Response("{}", { status: 200 })),
          );
        }
        return Effect.succeed(
          HttpClientResponse.fromWeb(request, new Response("not found", { status: 404 })),
        );
      });

      const testLayer = ClusterBackupService.layer.pipe(
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-cluster-backup-test-" })),
        Layer.provide(
          Layer.mock(ServerEnvironment.ServerEnvironment)({
            getEnvironmentId: Effect.succeed(envId),
          }),
        ),
        Layer.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getShellSnapshot: () =>
              Effect.succeed({
                schemaVersion: 1,
                snapshotSequence: 1,
                projects: [],
                archivedThreads: [],
                threads: [
                  {
                    id: threadId,
                    projectId,
                    title: "Dirty worktree thread",
                    createdBy: "user" as const,
                    creationSource: "web" as const,
                    providerInstanceId,
                    modelSelection: {
                      instanceId: providerInstanceId,
                      provider: "claudeAgent" as const,
                      model: "claude-opus-4-6",
                    },
                    runtimeMode: "auto" as const,
                    interactionMode: "default" as const,
                    branch: "grant/feature",
                    worktreePath: "/tmp/wt",
                    lineage: {
                      rootThreadId: threadId,
                      parentThreadId: null,
                      relationshipToParent: null,
                      forkedFromItemId: null,
                    },
                    forkedFrom: null,
                    activeProviderThreadId: null,
                    latestRunId: null,
                    activeRunId: null,
                    status: "idle" as const,
                    pendingRuntimeRequest: null,
                    latestVisibleMessage: null,
                    latestUserMessageAt: now,
                    hasActionableProposedPlan: false,
                    pendingBackgroundTasks: [],
                    providerInstanceHistory: [],
                    itemCount: 0,
                    visibleItemCount: 0,
                    createdAt: now,
                    updatedAt: now,
                    archivedAt: null,
                    settledOverride: null,
                    settledAt: null,
                    deletedAt: null,
                  },
                ],
              }),
            getThreadRecords: () =>
              Effect.succeed({
                thread: {} as never,
                messages: [],
              } as never),
          }),
        ),
        Layer.provide(
          Layer.mock(ProjectService.ProjectService)({
            getById: () =>
              Effect.succeedSome({
                id: projectId,
                title: "t3code",
                workspaceRoot: "/d/repos/t3code",
                defaultModelSelection: null,
                scripts: [],
                createdAt: DateTime.formatIso(now),
                updatedAt: DateTime.formatIso(now),
                deletedAt: null,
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
          Layer.mock(VcsProcess.VcsProcess)({
            run: (input) =>
              Effect.succeed({
                exitCode: 0 as VcsProcess.VcsProcessOutput["exitCode"],
                stdout: input.args.includes("HEAD")
                  ? "1111111111111111111111111111111111111111\n"
                  : " M file.ts\n",
                stderr: "",
                stdoutTruncated: false,
                stderrTruncated: false,
              }),
          }),
        ),
        Layer.provide(
          Layer.mock(HandoffGit.HandoffGit)({
            pack: ({ outDir, handoffId }) =>
              Effect.gen(function* () {
                const fs = yield* FileSystem.FileSystem;
                const p = yield* Path.Path;
                const bundlePath = p.join(outDir, `${handoffId}.bundle`);
                yield* fs.writeFile(bundlePath, new Uint8Array([9, 8, 7, 6])).pipe(Effect.orDie);
                return {
                  bundlePath,
                  bundleBytes: 4,
                  branch: "grant/feature",
                  tip: "1111111111111111111111111111111111111111",
                  snapshot: "2222222222222222222222222222222222222222",
                  baseRemoteUrl: null,
                };
              }).pipe(Effect.provide(NodeServices.layer)),
          }),
        ),
        Layer.provide(Layer.succeed(HttpClient.HttpClient, fakeHttp)),
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );

      vi.stubEnv("T3CODE_CLUSTER_HUB_URL", "http://127.0.0.1:4480");
      try {
        const res = yield* ClusterBackupService.ClusterBackupService.pipe(
          Effect.flatMap((svc) =>
            Effect.gen(function* () {
              const first = yield* svc.syncOnce();
              const second = yield* svc.syncOnce();
              return { first, second };
            }),
          ),
          Effect.provide(testLayer),
        );
        expect(res.first.bundlesUploaded).toBe(1);
        expect(res.second.bundlesUploaded).toBe(0);
        expect(blobPuts).toHaveLength(1);
        expect(bundleMetaPuts).toHaveLength(1);
      } finally {
        vi.unstubAllEnvs();
      }
    }),
  );
});
