import {
  EnvironmentId,
  ExecutionEnvironmentDescriptor,
  type PeerLink,
  PeerLinkError,
  type PeerLinkSummary,
} from "@t3tools/contracts";
import { isLocalLoopbackHost } from "@t3tools/shared/hostClassification";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

/** Sentinel bearer value replaced by the destination `t3-link` spoke with its local server token. */
export const CLUSTER_HUB_TOKEN_SENTINEL = "t3-link-cluster";

const CLUSTER_QUERY_TIMEOUT = Duration.seconds(2);
const CLUSTER_LINK_TTL_YEARS = 100;

const ClusterNodeRow = Schema.Struct({
  node_id: Schema.String,
  label: Schema.String,
  environment_id: Schema.optionalKey(Schema.NullOr(Schema.String)),
  status: Schema.Literals(["online", "asleep"]),
  exec_enabled: Schema.optionalKey(Schema.Boolean),
  last_seen_unix_ms: Schema.Number,
});

const ClusterNodesResponse = Schema.Struct({
  nodes: Schema.Array(ClusterNodeRow),
});

// Spokes refresh their descriptor every 20s. A dead QUIC session can still show online for 90s.
export const hasRecentHeartbeat = (node: typeof ClusterNodeRow.Type, now: number) =>
  node.status === "online" && Math.abs(now - node.last_seen_unix_ms) <= 30_000;

const decodeClusterNodes = Schema.decodeUnknownEffect(Schema.fromJsonString(ClusterNodesResponse));
const decodeDescriptor = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ExecutionEnvironmentDescriptor),
);
const decodeEnvironmentId = Schema.decodeOption(EnvironmentId);

/** Probes `${peerUrl}/.well-known/t3/environment` directly, preserving `/nodes/<id>` path prefixes. */
export const probeClusterPeerDescriptor = Effect.fn("ClusterPeerLinks.probeClusterPeerDescriptor")(
  function* (httpClient: HttpClient.HttpClient, peerUrl: string) {
    const response = yield* httpClient
      .get(`${peerUrl}/.well-known/t3/environment`)
      .pipe(Effect.timeout(Duration.seconds(5)));
    if (response.status !== 200) return null;
    const text = yield* response.text;
    return yield* decodeDescriptor(text);
  },
  Effect.orElseSucceed((): ExecutionEnvironmentDescriptor | null => null),
);

/**
 * Returns the validated loopback `t3-link` gateway origin from `T3CODE_CLUSTER_HUB_URL`,
 * or `null` when unset or non-loopback (refusing remote plaintext URLs).
 */
export function resolveClusterHubUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env.T3CODE_CLUSTER_HUB_URL?.trim();
  if (!raw) return null;
  const parsed = URL.parse(raw);
  if (parsed === null || parsed.protocol !== "http:" || !isLocalLoopbackHost(parsed.hostname)) {
    return null;
  }
  return parsed.origin;
}

export interface DiscoveredClusterPeer {
  readonly nodeId: string;
  readonly summary: PeerLinkSummary;
  readonly link: PeerLink;
  readonly url: string;
}

const ClusterExecRequest = Schema.Struct({
  target: Schema.String,
  command: Schema.Array(Schema.String),
  cwd: Schema.optionalKey(Schema.String),
  timeout_secs: Schema.Number,
});

const encodeClusterExecRequest = Schema.encodeEffect(Schema.fromJsonString(ClusterExecRequest));

const ClusterExecResponse = Schema.Struct({
  node_id: Schema.String,
  exit_code: Schema.Number,
  timed_out: Schema.Boolean,
  stdout: Schema.String,
  stderr: Schema.String,
});

const decodeClusterExec = Schema.decodeUnknownEffect(Schema.fromJsonString(ClusterExecResponse));

export class ClusterNodeExecError extends Schema.TaggedError<ClusterNodeExecError>()(
  "ClusterNodeExecError",
  {
    status: Schema.Number,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `t3-link exec failed (${this.status}): ${this.detail}`;
  }
}

export interface ClusterNodeExecInput {
  readonly target: string;
  readonly command: ReadonlyArray<string>;
  readonly cwd?: string | undefined;
  readonly timeoutSecs?: number | undefined;
}

export interface ClusterNodeExecResult {
  readonly nodeId: string;
  readonly exitCode: number;
  readonly timedOut: boolean;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs a command on a cluster node (or capability tag such as `tag:gpu`) via `t3-link`. */
export const runClusterNodeExec = Effect.fn("ClusterPeerLinks.runClusterNodeExec")(function* (
  httpClient: HttpClient.HttpClient,
  hubOrigin: string,
  input: ClusterNodeExecInput,
) {
  const timeoutSecs = Math.min(Math.max(input.timeoutSecs ?? 120, 1), 3600);
  const body = yield* encodeClusterExecRequest({
    target: input.target,
    command: input.command,
    ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
    timeout_secs: timeoutSecs,
  });
  const request = HttpClientRequest.post(`${hubOrigin}/_cluster/exec`).pipe(
    HttpClientRequest.setBody(HttpBody.text(body, "application/json")),
  );
  const response = yield* httpClient
    .execute(request)
    .pipe(Effect.timeout(Duration.seconds(timeoutSecs + 15)));
  const text = yield* response.text;
  if (response.status !== 200) {
    return yield* new ClusterNodeExecError({
      status: response.status,
      detail: text.slice(0, 400),
    });
  }
  const decoded = yield* decodeClusterExec(text);
  return {
    nodeId: decoded.node_id,
    exitCode: decoded.exit_code,
    timedOut: decoded.timed_out,
    stdout: decoded.stdout,
    stderr: decoded.stderr,
  } satisfies ClusterNodeExecResult;
});

export const listClusterNodes = Effect.fn("ClusterPeerLinks.listClusterNodes")(
  function* (httpClient: HttpClient.HttpClient, hubOrigin: string) {
    const response = yield* httpClient
      .get(`${hubOrigin}/_cluster/nodes`)
      .pipe(Effect.flatMap(HttpClientResponse.filterStatus((status) => status === 200)));
    return (yield* decodeClusterNodes(yield* response.text)).nodes;
  },
  Effect.timeout(CLUSTER_QUERY_TIMEOUT),
  Effect.mapError(
    () =>
      new PeerLinkError({
        reason: "unreachable",
        message: "The t3-link cluster catalog is temporarily unavailable.",
      }),
  ),
);

/** Project the other nodes with a T3 environment into links routed through `/nodes/<node_id>`. */
export const listClusterPeers = Effect.fn("ClusterPeerLinks.listClusterPeers")(function* (
  httpClient: HttpClient.HttpClient,
  selfEnvironmentId: EnvironmentId,
  hubOrigin: string,
) {
  const nodes = yield* listClusterNodes(httpClient, hubOrigin);
  const now = yield* DateTime.now;
  const expiresAt = DateTime.add(now, { years: CLUSTER_LINK_TTL_YEARS });
  const results: Array<DiscoveredClusterPeer> = [];
  for (const node of nodes) {
    if (node.environment_id == null || node.environment_id === selfEnvironmentId) continue;
    const decodedEnvId = decodeEnvironmentId(node.environment_id);
    if (decodedEnvId._tag === "None") continue;
    const url = `${hubOrigin}/nodes/${encodeURIComponent(node.node_id)}`;
    const lastSeen = node.last_seen_unix_ms > 0 ? DateTime.makeUnsafe(node.last_seen_unix_ms) : now;
    const link: PeerLink = {
      environmentId: decodedEnvId.value,
      label: node.label,
      urls: [url],
      access: "full-access",
      linkedAt: lastSeen,
      expiresAt,
      lastReachedAt: node.status === "online" ? now : lastSeen,
      lastError: node.status === "asleep" ? "Node is asleep" : null,
    };
    results.push({
      nodeId: node.node_id,
      url,
      link,
      summary: {
        ...link,
        status: node.status === "online" ? "reachable" : "unreachable",
      },
    });
  }
  return results;
});
