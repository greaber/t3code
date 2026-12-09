import {
  ClusterMirrorSearchHit,
  EnvironmentId,
  type ModelSelection,
  OrchestrationV2ShellSnapshotJson,
  OrchestrationV2ThreadProjectionJson,
  type OrchestratorMcpImportedMessage,
  type ProjectId,
  type ProviderInteractionMode,
  type RuntimeMode,
  ThreadHandoffError,
  type ThreadHandoffResumeFromMirrorResult,
  type ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";

import * as ServerConfig from "../config.ts";
import * as ThreadImportService from "../orchestration-v2/ThreadImportService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as ServerSettings from "../serverSettings.ts";
import { resolveWorktreesDirectory } from "../worktreesDirectory.ts";
import * as ClusterPeerLinks from "./ClusterPeerLinks.ts";
import * as HandoffGit from "./handoff/HandoffGit.ts";

const HUB_TIMEOUT = Duration.seconds(20);
const BLOB_TIMEOUT = Duration.seconds(60);

const MirrorNodesList = Schema.Struct({
  nodes: Schema.Array(
    Schema.Struct({
      nodeId: Schema.String,
      environmentId: Schema.NullOr(Schema.String),
      label: Schema.String,
    }),
  ),
});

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

const MirrorBundleMeta = Schema.Struct({
  nodeId: Schema.String,
  threadId: Schema.String,
  branch: Schema.NullOr(Schema.String),
  tip: Schema.String,
  snapshot: Schema.String,
  repoCanonicalKey: Schema.NullOr(Schema.String),
  bundleSha256: Schema.String,
  bundleBytes: Schema.Number,
  updatedUnixMs: Schema.Number,
});

const MirrorSearchEnvelope = Schema.Struct({
  hits: Schema.Array(ClusterMirrorSearchHit),
});

const decodeMirrorNodes = Schema.decodeUnknownEffect(Schema.fromJsonString(MirrorNodesList));
const decodeMirrorShell = Schema.decodeUnknownEffect(Schema.fromJsonString(MirrorShellEnvelope));
const decodeMirrorThread = Schema.decodeUnknownEffect(Schema.fromJsonString(MirrorThreadEnvelope));
const decodeMirrorBundle = Schema.decodeUnknownEffect(Schema.fromJsonString(MirrorBundleMeta));
const decodeMirrorSearch = Schema.decodeUnknownEffect(Schema.fromJsonString(MirrorSearchEnvelope));
const isThreadHandoffError = Schema.is(ThreadHandoffError);

export interface ClusterThreadResumeInput {
  readonly sourceEnvironmentId: EnvironmentId;
  readonly sourceThreadId: ThreadId;
  readonly projectId?: ProjectId | undefined;
  readonly continuationPrompt?: string | undefined;
  readonly modelSelection?: ModelSelection | undefined;
  readonly runtimeMode?: RuntimeMode | undefined;
  readonly interactionMode?: ProviderInteractionMode | undefined;
}

/**
 * Resumes a conversation from another cluster machine (even when that machine is asleep or gone)
 * using the central `t3-link` hub mirror + optional WIP git bundle, and queries cross-cluster FTS5 search.
 */
export class ClusterThreadResume extends Context.Service<
  ClusterThreadResume,
  {
    readonly resumeFromMirror: (
      input: ClusterThreadResumeInput,
    ) => Effect.Effect<ThreadHandoffResumeFromMirrorResult, ThreadHandoffError>;
    readonly searchMirror: (input: {
      readonly query: string;
      readonly nodeId?: string | undefined;
      readonly limit?: number | undefined;
    }) => Effect.Effect<
      { readonly hits: ReadonlyArray<ClusterMirrorSearchHit> },
      ThreadHandoffError
    >;
  }
>()("t3/peer/ClusterThreadResume") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const settings = yield* ServerSettings.ServerSettingsService;
  const projects = yield* ProjectService.ProjectService;
  const repoIdentities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const threadImport = yield* ThreadImportService.ThreadImportService;
  const git = yield* HandoffGit.HandoffGit;
  const httpClient = yield* HttpClient.HttpClient;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const requireHubOrigin = () => {
    const origin = ClusterPeerLinks.resolveClusterHubUrl();
    if (origin === null) {
      return Effect.fail(
        new ThreadHandoffError({
          reason: "refused",
          message: "Cluster mirror is not configured on this host (T3CODE_CLUSTER_HUB_URL unset).",
        }),
      );
    }
    return Effect.succeed(origin);
  };

  const failHandoff = (
    message: string,
    reason: "failed" | "refused" | "project_required" = "failed",
  ) => new ThreadHandoffError({ reason, message });

  const searchMirror: ClusterThreadResume["Service"]["searchMirror"] = Effect.fn(
    "ClusterThreadResume.searchMirror",
  )(function* (input) {
    const hubOrigin = yield* requireHubOrigin();
    const params = new URLSearchParams({ q: input.query });
    if (input.nodeId !== undefined) params.set("node", input.nodeId);
    if (input.limit !== undefined) params.set("limit", String(input.limit));
    const [response, nodesResp] = yield* Effect.all(
      [
        httpClient.get(`${hubOrigin}/_cluster/mirror/search?${params.toString()}`).pipe(
          Effect.timeout(HUB_TIMEOUT),
          Effect.mapError(() =>
            failHandoff("Could not reach the central cluster mirror for search."),
          ),
        ),
        httpClient
          .get(`${hubOrigin}/_cluster/mirror/nodes`)
          .pipe(Effect.timeout(HUB_TIMEOUT), Effect.option),
      ],
      { concurrency: 2 },
    );
    if (response.status !== 200) {
      return yield* failHandoff(`Cluster mirror search failed (HTTP ${response.status}).`);
    }
    const decoded = yield* decodeMirrorSearch(
      yield* response.text.pipe(Effect.orElseSucceed(() => "")),
    ).pipe(Effect.mapError(() => failHandoff("Cluster mirror search returned malformed JSON.")));
    const nodesDecoded =
      Option.isSome(nodesResp) && nodesResp.value.status === 200
        ? yield* decodeMirrorNodes(
            yield* nodesResp.value.text.pipe(Effect.orElseSucceed(() => "")),
          ).pipe(Effect.option)
        : Option.none();
    const nodeById = new Map(
      Option.isSome(nodesDecoded)
        ? nodesDecoded.value.nodes.map((n) => [n.nodeId, n] as const)
        : [],
    );
    const hits = decoded.hits.map((hit) => {
      const node = nodeById.get(hit.nodeId);
      if (node === undefined) return hit;
      return {
        ...hit,
        nodeLabel: node.label,
        environmentId: node.environmentId !== null ? EnvironmentId.make(node.environmentId) : null,
      };
    });
    return { hits };
  });

  const resumeFromMirror: ClusterThreadResume["Service"]["resumeFromMirror"] = Effect.fn(
    "ClusterThreadResume.resumeFromMirror",
  )(function* (input) {
    const hubOrigin = yield* requireHubOrigin();
    const nodesResp = yield* httpClient.get(`${hubOrigin}/_cluster/mirror/nodes`).pipe(
      Effect.timeout(HUB_TIMEOUT),
      Effect.mapError(() => failHandoff("Could not reach the central cluster mirror.")),
    );
    if (nodesResp.status !== 200) {
      return yield* failHandoff(`Cluster mirror returned HTTP ${nodesResp.status}.`);
    }
    const nodesDecoded = yield* decodeMirrorNodes(
      yield* nodesResp.text.pipe(Effect.orElseSucceed(() => "")),
    ).pipe(Effect.mapError(() => failHandoff("Malformed node catalog from cluster mirror.")));
    const sourceNode = nodesDecoded.nodes.find(
      (n) =>
        n.environmentId === input.sourceEnvironmentId || n.nodeId === input.sourceEnvironmentId,
    );
    if (sourceNode === undefined) {
      return yield* failHandoff(
        `No mirrored node found for environmentId ${input.sourceEnvironmentId}.`,
        "refused",
      );
    }
    const resolvedSourceEnvironmentId =
      sourceNode.environmentId !== null
        ? EnvironmentId.make(sourceNode.environmentId)
        : input.sourceEnvironmentId;

    const encodedNode = encodeURIComponent(sourceNode.nodeId);
    const encodedThread = encodeURIComponent(input.sourceThreadId);

    const threadResp = yield* httpClient
      .get(`${hubOrigin}/_cluster/mirror/nodes/${encodedNode}/threads/${encodedThread}`)
      .pipe(
        Effect.timeout(HUB_TIMEOUT),
        Effect.mapError(() => failHandoff("Failed to fetch mirrored thread from hub.")),
      );
    if (threadResp.status !== 200) {
      return yield* failHandoff(
        `Thread ${input.sourceThreadId} is not cached in the central mirror for ${sourceNode.label}.`,
        "refused",
      );
    }
    const threadDecoded = yield* decodeMirrorThread(
      yield* threadResp.text.pipe(Effect.orElseSucceed(() => "")),
    ).pipe(Effect.mapError(() => failHandoff("Mirrored thread payload could not be decoded.")));
    const projection = threadDecoded.projection;

    const shellResp = yield* httpClient
      .get(`${hubOrigin}/_cluster/mirror/nodes/${encodedNode}/shell`)
      .pipe(Effect.timeout(HUB_TIMEOUT), Effect.option);
    const sourceShell =
      Option.isSome(shellResp) && shellResp.value.status === 200
        ? yield* decodeMirrorShell(
            yield* shellResp.value.text.pipe(Effect.orElseSucceed(() => "")),
          ).pipe(Effect.option)
        : Option.none();

    const bundleResp = yield* httpClient
      .get(`${hubOrigin}/_cluster/mirror/nodes/${encodedNode}/threads/${encodedThread}/bundle`)
      .pipe(Effect.timeout(HUB_TIMEOUT), Effect.option);
    const bundleMeta =
      Option.isSome(bundleResp) && bundleResp.value.status === 200
        ? yield* decodeMirrorBundle(
            yield* bundleResp.value.text.pipe(Effect.orElseSucceed(() => "")),
          ).pipe(Effect.option)
        : Option.none();

    // Resolve destination project locally (explicit projectId or matching repository canonicalKey).
    const localProject = yield* Effect.gen(function* () {
      if (input.projectId !== undefined) {
        const found = yield* projects.getById(input.projectId).pipe(
          Effect.map(Option.getOrUndefined),
          Effect.orElseSucceed(() => undefined),
        );
        if (found === undefined) {
          return yield* failHandoff(`Project ${input.projectId} was not found here.`, "refused");
        }
        return found;
      }
      const sourceProjectShell = Option.isSome(sourceShell)
        ? sourceShell.value.snapshot.projects.find((p) => p.id === projection.thread.projectId)
        : undefined;
      const desiredKey =
        (Option.isSome(bundleMeta) ? bundleMeta.value.repoCanonicalKey : null) ??
        sourceProjectShell?.repositoryIdentity?.canonicalKey ??
        null;
      if (desiredKey === null) {
        return yield* failHandoff(
          "Choose a destination projectId on this host (source repository identity is unknown).",
          "project_required",
        );
      }
      const allLocal = yield* projects.listPage({ cursor: 0, limit: 200 }).pipe(
        Effect.map((page) => page.projects),
        Effect.orElseSucceed(() => []),
      );
      const matches = [];
      for (const candidate of allLocal) {
        const identity = yield* repoIdentities
          .resolve(candidate.workspaceRoot)
          .pipe(Effect.orElseSucceed(() => null));
        if (identity?.canonicalKey === desiredKey) {
          matches.push(candidate);
        }
      }
      if (matches.length === 1) return matches[0]!;
      return yield* failHandoff(
        matches.length === 0
          ? `No local project matches repository ${desiredKey}. Add or clone it here first, or pass projectId.`
          : `Multiple local projects match ${desiredKey} (${matches.map((p) => p.title).join(", ")}); pass projectId.`,
        "project_required",
      );
    });

    // Extract user/assistant conversation messages (4 MiB / 2000 message cap, matching ThreadHandoff).
    const messages: Array<OrchestratorMcpImportedMessage> = [];
    let bytes = 0;
    for (const message of projection.messages.toReversed()) {
      if (
        message.streaming ||
        message.notification !== undefined ||
        message.delegatedCompletion !== undefined ||
        message.text.trim() === ""
      ) {
        continue;
      }
      const imported: OrchestratorMcpImportedMessage = {
        role: message.role === "user" ? "user" : "assistant",
        text: message.text.slice(0, 200_000),
        createdAt: DateTime.formatIso(message.createdAt),
      };
      bytes += Buffer.byteLength(imported.text) + 64;
      if (bytes > 4 * 1024 * 1024) break;
      messages.push(imported);
    }
    messages.reverse();

    const handoffId = `mirror-resume:${DateTime.formatIso(projection.updatedAt)}`;
    let bundleApplied = false;
    let appliedWorktreePath: string | null = null;
    let appliedBranch: string | null = null;

    const workspaceEffect = Option.isNone(bundleMeta)
      ? undefined
      : Effect.gen(function* () {
          const meta = bundleMeta.value;
          const blobResp = yield* httpClient
            .get(`${hubOrigin}/_cluster/blobs/${encodeURIComponent(meta.bundleSha256)}`)
            .pipe(
              Effect.timeout(BLOB_TIMEOUT),
              Effect.mapError(() =>
                failHandoff("Could not download mirrored WIP git bundle from cluster hub."),
              ),
            );
          if (blobResp.status !== 200) {
            return yield* failHandoff(
              `Mirrored WIP git bundle blob ${meta.bundleSha256.slice(0, 12)} was evicted or missing (HTTP ${blobResp.status}).`,
            );
          }
          const rawBytes = new Uint8Array(
            yield* blobResp.arrayBuffer.pipe(
              Effect.mapError(() => failHandoff("Failed reading mirrored WIP bundle bytes.")),
            ),
          );
          const worktreesSetting = yield* settings.getSettings.pipe(
            Effect.map((current) => current.worktreesDirectory),
            Effect.orElseSucceed(() => ""),
          );
          const parent = resolveWorktreesDirectory(
            worktreesSetting,
            config.worktreesDir,
            path,
            yield* HostProcess.HomeDirectory,
          );
          if (parent === null) {
            return yield* failHandoff("Worktree directory is not configured on this host.");
          }
          const trimmed = (meta.branch ?? "").replace(/\//g, "-").trim();
          const name =
            trimmed === "" || trimmed === "." ? `resume-${meta.snapshot.slice(0, 8)}` : trimmed;
          const preferred = path.join(parent, path.basename(localProject.workspaceRoot), name);
          const worktreePath = (yield* fileSystem
            .exists(preferred)
            .pipe(Effect.orElseSucceed(() => true)))
            ? `${preferred}-${meta.snapshot.slice(0, 8)}`
            : preferred;

          const applied = yield* Effect.gen(function* () {
            const tempDir = yield* fileSystem
              .makeTempDirectoryScoped({ prefix: "t3-mirror-resume-" })
              .pipe(
                Effect.mapError(() => failHandoff("No temp space to unpack mirrored git bundle.")),
              );
            const bundleFile = path.join(tempDir, `${meta.snapshot.slice(0, 12)}.bundle`);
            yield* fileSystem
              .writeFile(bundleFile, rawBytes)
              .pipe(Effect.mapError(() => failHandoff("Failed writing mirrored git bundle.")));
            return yield* git
              .apply({
                repoRoot: localProject.workspaceRoot,
                worktreePath,
                handoffId: meta.snapshot.slice(0, 16),
                bundlePath: bundleFile,
                branch: meta.branch,
                tip: meta.tip,
                snapshot: meta.snapshot,
              })
              .pipe(Effect.mapError((error) => failHandoff(error.message)));
          }).pipe(Effect.scoped);

          bundleApplied = true;
          appliedWorktreePath = worktreePath;
          appliedBranch = applied.branch;
          return {
            worktreePath,
            branch: applied.branch,
            undo: applied.undo,
          } satisfies ThreadImportService.ImportedWorkspace;
        });

    const imported = yield* threadImport
      .importThread({
        source: {
          environmentId: resolvedSourceEnvironmentId,
          threadId: input.sourceThreadId,
          handoffId,
        },
        projectId: localProject.id,
        title: projection.thread.title,
        modelSelection: input.modelSelection ?? projection.thread.modelSelection,
        runtimeMode: input.runtimeMode ?? projection.thread.runtimeMode,
        interactionMode: input.interactionMode ?? projection.thread.interactionMode,
        linkOrigin: undefined,
        messages,
        continuationPrompt:
          input.continuationPrompt ??
          (Option.isSome(bundleMeta)
            ? `This thread was resumed here from ${sourceNode.label} via the central cluster mirror, with its conversation and latest mirrored git work. Continue where it left off.`
            : `This thread was resumed here from ${sourceNode.label} via the central cluster mirror with its conversation. Continue where it left off.`),
        ...(workspaceEffect === undefined ? {} : { workspace: workspaceEffect }),
      })
      .pipe(
        Effect.mapError((error) =>
          isThreadHandoffError(error) ? error : failHandoff(error.message),
        ),
      );

    return {
      threadId: imported.threadId,
      projectId: imported.projectId,
      created: imported.created,
      runId: imported.runId,
      branch: appliedBranch,
      worktreePath: appliedWorktreePath,
      bundleApplied,
    };
  });

  return ClusterThreadResume.of({ resumeFromMirror, searchMirror });
});

export const layer = Layer.effect(ClusterThreadResume, make);
