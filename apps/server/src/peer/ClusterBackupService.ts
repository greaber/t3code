import type { ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import { resolveAttachmentPathById } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import { forkParked } from "../serverActivation.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as ClusterPeerLinks from "./ClusterPeerLinks.ts";
import * as HandoffGit from "./handoff/HandoffGit.ts";

const SYNC_INITIAL_DELAY = Duration.seconds(15);
const SYNC_INTERVAL = Duration.seconds(90);
const HUB_TIMEOUT = Duration.seconds(30);
const MAX_THREADS_PER_SWEEP = 20;
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const MAX_ATTACHMENTS_PER_SWEEP = 10;

const ClusterNodesResponse = Schema.Struct({
  nodes: Schema.Array(
    Schema.Struct({
      node_id: Schema.String,
      environment_id: Schema.NullOr(Schema.String),
    }),
  ),
});

const decodeClusterNodes = Schema.decodeUnknownEffect(Schema.fromJsonString(ClusterNodesResponse));

export interface ClusterBackupSyncSummary {
  readonly bundlesUploaded: number;
  readonly attachmentsUploaded: number;
}

/**
 * Periodically mirrors dirty/unpushed git WIP bundles (via `HandoffGit.pack`) and recent
 * attachment files from this node to the central `t3-link` hub blob store so threads can be
 * resumed on another machine even if this host goes to sleep or disappears.
 */
export class ClusterBackupService extends Context.Service<
  ClusterBackupService,
  {
    readonly syncOnce: () => Effect.Effect<ClusterBackupSyncSummary>;
    readonly start_: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/peer/ClusterBackupService") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const repoIdentities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const git = yield* HandoffGit.HandoffGit;
  const vcs = yield* VcsProcess.VcsProcess;
  const fileSystem = yield* FileSystem.FileSystem;
  const httpClient = yield* HttpClient.HttpClient;
  const crypto = yield* Digest.Digest;
  const hereId = yield* ServerEnvironment.ServerEnvironment.pipe(
    Effect.flatMap((env) => env.getEnvironmentId),
  );

  const lastFingerprintByThread = new Map<ThreadId, string>();
  const uploadedAttachments = new Set<string>();
  let cachedSelfNodeId: string | null = null;

  const sha256Hex = (bytes: Uint8Array) =>
    crypto.digest(Digest.sha256, bytes).pipe(Effect.map(Hex.encode), Effect.orDie);

  const resolveSelfNodeId = Effect.fn("ClusterBackupService.resolveSelfNodeId")(
    function* (hubOrigin: string) {
      if (cachedSelfNodeId !== null) return cachedSelfNodeId;
      const response = yield* httpClient
        .get(`${hubOrigin}/_cluster/nodes`)
        .pipe(Effect.timeout(HUB_TIMEOUT));
      if (response.status !== 200) return null;
      const decoded = yield* decodeClusterNodes(yield* response.text);
      const mine = decoded.nodes.find((n) => n.environment_id === hereId);
      if (mine !== undefined) {
        cachedSelfNodeId = mine.node_id;
      }
      return cachedSelfNodeId;
    },
    Effect.orElseSucceed(() => null),
  );

  const uploadBlobIfMissing = Effect.fn("ClusterBackupService.uploadBlobIfMissing")(function* (
    hubOrigin: string,
    sha256: string,
    bytes: Uint8Array,
    contentType: string,
    kind: "git_bundle" | "attachment",
  ) {
    const head = yield* httpClient
      .execute(HttpClientRequest.head(`${hubOrigin}/_cluster/blobs/${sha256}`))
      .pipe(Effect.timeout(HUB_TIMEOUT));
    if (head.status === 200) return false;
    const put = yield* httpClient
      .execute(
        HttpClientRequest.put(`${hubOrigin}/_cluster/blobs/${sha256}`).pipe(
          HttpClientRequest.setHeader("x-t3-blob-kind", kind),
          HttpClientRequest.setBody(HttpBody.uint8Array(bytes, contentType)),
        ),
      )
      .pipe(Effect.timeout(HUB_TIMEOUT));
    return put.status === 200;
  });

  const gitFingerprint = Effect.fn("ClusterBackupService.gitFingerprint")(
    function* (cwd: string) {
      const head = yield* vcs.run({
        operation: "ClusterBackup.head",
        command: "git",
        cwd,
        args: ["rev-parse", "--verify", "HEAD"],
        timeoutMs: 10_000,
        allowNonZeroExit: true,
      });
      if (head.exitCode !== 0) return null;
      const status = yield* vcs.run({
        operation: "ClusterBackup.status",
        command: "git",
        cwd,
        args: ["status", "--porcelain=v1", "--untracked-files=normal"],
        timeoutMs: 15_000,
        allowNonZeroExit: true,
      });
      if (status.exitCode !== 0) return null;
      const combined = `${head.stdout.trim()}\n${status.stdout}`;
      return yield* sha256Hex(new TextEncoder().encode(combined));
    },
    Effect.orElseSucceed(() => null),
  );

  const syncOnce: ClusterBackupService["Service"]["syncOnce"] = Effect.fn(
    "ClusterBackupService.syncOnce",
  )(function* () {
    const hubOrigin = ClusterPeerLinks.resolveClusterHubUrl();
    if (hubOrigin === null) {
      return { bundlesUploaded: 0, attachmentsUploaded: 0 };
    }
    const selfNodeId = yield* resolveSelfNodeId(hubOrigin);
    if (selfNodeId === null) {
      return { bundlesUploaded: 0, attachmentsUploaded: 0 };
    }

    const shell = yield* threads.getShellSnapshot().pipe(Effect.orElseSucceed(() => null));
    if (shell === null) {
      return { bundlesUploaded: 0, attachmentsUploaded: 0 };
    }

    const recentThreads = shell.threads
      .filter((t) => t.deletedAt === null && t.archivedAt === null)
      .toSorted((a, b) => Number(b.updatedAt) - Number(a.updatedAt))
      .slice(0, MAX_THREADS_PER_SWEEP);

    let bundlesUploaded = 0;
    let attachmentsUploaded = 0;

    for (const thread of recentThreads) {
      const project = yield* projects.getById(thread.projectId).pipe(
        Effect.map(Option.getOrUndefined),
        Effect.orElseSucceed(() => undefined),
      );
      const cwd = thread.worktreePath ?? project?.workspaceRoot;
      if (cwd !== undefined) {
        const fp = yield* gitFingerprint(cwd);
        if (fp !== null && lastFingerprintByThread.get(thread.id) !== fp) {
          const uploaded = yield* Effect.gen(function* () {
            const tempDir = yield* fileSystem.makeTempDirectoryScoped({
              prefix: "t3-cluster-backup-",
            });
            const handoffId = `mirror-${fp.slice(0, 12)}`;
            const packed = yield* git.pack({ cwd, handoffId, outDir: tempDir });
            const bundleBytes = yield* fileSystem.readFile(packed.bundlePath);
            const bundleSha = yield* sha256Hex(bundleBytes);
            yield* uploadBlobIfMissing(
              hubOrigin,
              bundleSha,
              bundleBytes,
              "application/x-git-bundle",
              "git_bundle",
            );
            const repoKey =
              project === undefined
                ? null
                : ((yield* repoIdentities.resolve(project.workspaceRoot))?.canonicalKey ?? null);
            const metaResp = yield* httpClient
              .execute(
                HttpClientRequest.put(
                  `${hubOrigin}/_cluster/mirror/nodes/${encodeURIComponent(selfNodeId)}/threads/${encodeURIComponent(thread.id)}/bundle`,
                ).pipe(
                  HttpClientRequest.setBody(
                    HttpBody.jsonUnsafe({
                      branch: packed.branch,
                      tip: packed.tip,
                      snapshot: packed.snapshot,
                      repoCanonicalKey: repoKey,
                      bundleSha256: bundleSha,
                      bundleBytes: packed.bundleBytes,
                    }),
                  ),
                ),
              )
              .pipe(Effect.timeout(HUB_TIMEOUT));
            if (metaResp.status === 200) {
              lastFingerprintByThread.set(thread.id, fp);
              return true;
            }
            return false;
          }).pipe(
            Effect.scoped,
            Effect.catchTags({
              HandoffNotARepositoryError: () =>
                Effect.sync(() => {
                  lastFingerprintByThread.set(thread.id, fp);
                  return false;
                }),
              HandoffTooLargeError: () =>
                Effect.sync(() => {
                  lastFingerprintByThread.set(thread.id, fp);
                  return false;
                }),
            }),
            Effect.tapError((error) =>
              Effect.logDebug("cluster-backup.bundle-skipped", {
                threadId: thread.id,
                error: String(error),
              }),
            ),
            Effect.orElseSucceed(() => false),
          );
          if (uploaded) bundlesUploaded += 1;
        }
      }

      if (attachmentsUploaded < MAX_ATTACHMENTS_PER_SWEEP) {
        const records = yield* threads
          .getThreadRecords(thread.id, ["messages"], { recentMessageLimit: 50 })
          .pipe(Effect.orElseSucceed(() => null));
        if (records !== null) {
          for (const msg of records.messages) {
            for (const att of msg.attachments) {
              if (attachmentsUploaded >= MAX_ATTACHMENTS_PER_SWEEP) break;
              if (uploadedAttachments.has(att.id)) continue;
              const attPath = resolveAttachmentPathById({
                attachmentsDir: config.attachmentsDir,
                attachmentId: att.id,
              });
              if (attPath === null) {
                uploadedAttachments.add(att.id);
                continue;
              }
              const done = yield* Effect.gen(function* () {
                const stat = yield* fileSystem.stat(attPath);
                if (Number(stat.size) > MAX_ATTACHMENT_BYTES) {
                  uploadedAttachments.add(att.id);
                  return false;
                }
                const bytes = yield* fileSystem.readFile(attPath);
                const sha = yield* sha256Hex(bytes);
                const uploaded = yield* uploadBlobIfMissing(
                  hubOrigin,
                  sha,
                  bytes,
                  att.mimeType,
                  "attachment",
                );
                uploadedAttachments.add(att.id);
                return uploaded;
              }).pipe(Effect.orElseSucceed(() => false));
              if (done) attachmentsUploaded += 1;
            }
          }
        }
      }
    }

    return { bundlesUploaded, attachmentsUploaded };
  });

  const start_: ClusterBackupService["Service"]["start_"] = () =>
    Effect.suspend(() => {
      if (ClusterPeerLinks.resolveClusterHubUrl() === null) {
        return Effect.void;
      }
      return forkParked(
        Effect.sleep(SYNC_INITIAL_DELAY).pipe(
          Effect.andThen(
            syncOnce().pipe(
              Effect.ignoreCause({ log: true }),
              Effect.repeat(Schedule.spaced(SYNC_INTERVAL)),
            ),
          ),
        ),
      );
    });

  return ClusterBackupService.of({ syncOnce, start_ });
});

export const layer = Layer.effect(ClusterBackupService, make);
