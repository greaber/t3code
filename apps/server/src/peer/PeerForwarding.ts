import {
  type EnvironmentId,
  OrchestratorMcpFailure,
  type OrchestratorMcpEnvironmentLinksResult,
  OrchestratorMcpThreadInterruptInput,
  OrchestratorMcpThreadInterruptResult,
  OrchestratorMcpThreadReadInput,
  OrchestratorMcpThreadReadResult,
  OrchestratorMcpThreadWaitInput,
  OrchestratorMcpThreadWaitResult,
  type PeerLinkError,
  RuntimeMode,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Tool from "effect/ai/Tool";
import * as HttpClient from "effect/http/HttpClient";

import { runtimeModeRank } from "../mcp/delegatedTaskModes.ts";
import { assertNotLinked } from "../mcp/linkOrigin.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { readCaller, unavailable } from "../mcp/threadAccess.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ClusterMirrorFallback from "./ClusterMirrorFallback.ts";
import * as ClusterPeerLinks from "./ClusterPeerLinks.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";
import * as PeerReconnect from "./PeerReconnect.ts";

// Match local waits: return before MCP client timeouts and T3 Connect's ~100 s idle drop.
const DEFAULT_WAIT_TIMEOUT_MS = 30_000;
const MAX_WAIT_TIMEOUT_MS = 45_000;
const isNodeExecError = Schema.is(ClusterPeerLinks.ClusterNodeExecError);

type Scope = McpInvocationContext.McpInvocationScope;

/**
 * Runs T3 MCP tools in a linked environment for an agent here. The tool's own
 * declaration checks the agent here first; the linked environment then holds
 * the call to the link's access, narrowed to the agent's modes, which every
 * forwarded call carries.
 */
export class PeerForwarding extends Context.Service<
  PeerForwarding,
  {
    /**
     * Runs `tool` in the linked environment `environmentId` with `params`. A
     * `t3_thread_wait` goes in pieces short enough to survive any route. When
     * the environment does not answer, notify its caller on reconnect. A
     * probe only checks which machine owns a thread and must not wake anyone.
     */
    readonly call: <T extends Tool.Any>(
      scope: Scope,
      tool: T,
      environmentId: EnvironmentId,
      params: Tool.Parameters<T>,
      intent?: "requested" | "probe",
    ) => Effect.Effect<Tool.Success<T>, OrchestratorMcpFailure>;
    readonly execNode: (
      scope: Scope,
      input: ClusterPeerLinks.ClusterNodeExecInput,
    ) => Effect.Effect<ClusterPeerLinks.ClusterNodeExecResult, OrchestratorMcpFailure>;
    /** Live reads only. A mirror may still show an earlier reply or queue state. */
    readonly readThread: (
      scope: Scope,
      environmentId: EnvironmentId,
      input: OrchestratorMcpThreadReadInput,
    ) => Effect.Effect<OrchestratorMcpThreadReadResult, OrchestratorMcpFailure>;
    /** `t3_thread_interrupt` there. */
    readonly interruptThread: (
      scope: Scope,
      environmentId: EnvironmentId,
      input: OrchestratorMcpThreadInterruptInput,
    ) => Effect.Effect<OrchestratorMcpThreadInterruptResult, OrchestratorMcpFailure>;
    /** `t3_thread_wait` there, bounded like a local wait. */
    readonly waitForThread: (
      scope: Scope,
      environmentId: EnvironmentId,
      input: OrchestratorMcpThreadWaitInput,
    ) => Effect.Effect<OrchestratorMcpThreadWaitResult, OrchestratorMcpFailure>;
    /** The environments this one links to, as an agent sees them. */
    readonly links: (
      scope: Scope,
    ) => Effect.Effect<OrchestratorMcpEnvironmentLinksResult, OrchestratorMcpFailure>;
  }
>()("t3/peer/PeerForwarding") {}

/** What an agent hears when it names another machine while the beta is off here. */
export const linkedEnvironmentsOff = new OrchestratorMcpFailure({
  code: "capability_denied",
  message:
    "Linked environments is off on this machine, so no tool can act on another machine. Leave out environmentId to work here; the user can turn it on in Settings → Labs.",
});

const isRuntimeMode = Schema.is(RuntimeMode);

const linkStorageFailure = (error: PeerLinkError) =>
  new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message });

/** The linked environment a call names, or nothing when it names this one. */
export const remoteTarget = (scope: Scope, environmentId: EnvironmentId | undefined) =>
  environmentId === scope.environmentId ? undefined : environmentId;

// Older peers reject beforePosition during parameter validation.
const BEFORE_POSITION_REFUSAL =
  /^Invalid parameters for tool 't3_thread_read': Unknown arguments? (?:"[^"]+", )*"beforePosition"(?:, "[^"]+")*\. Accepted arguments: /;
export const refusesBeforePosition = (failure: {
  readonly code: string;
  readonly message: string;
}) => failure.code === "invalid_request" && BEFORE_POSITION_REFUSAL.test(failure.message);

/** A newest-page read, retried as the peer always served it when the peer refuses the cursor. */
export const readNewestOrRetry = Effect.fn("PeerForwarding.readNewestOrRetry")(function* <A>(
  read: (args: unknown) => Effect.Effect<A, OrchestratorMcpFailure>,
  newest: unknown,
  params: unknown,
) {
  return yield* read(newest).pipe(Effect.catchIf(refusesBeforePosition, () => read(params)));
});

export const ENVIRONMENT_LINKS_GUIDANCE =
  "localLabel names this machine and may differ from its hostname. For local work, omit environmentId. Compare machine load with t3_environment_read. For desktop installs over T3 Link use t3_node_exec even when asleep. A client-only node may be absent here. Use its node ID. For hosted sessions, call t3_environment_link with the environmentId if expired, or a hint from the user's words if missing from links.";

export const waitingForNode = (nodeId: string, refused: boolean, registered = true) =>
  new OrchestratorMcpFailure({
    code: registered ? "environment_unreachable" : "orchestration_error",
    message: `T3 Link node ${nodeId} did not return a result. ${refused ? "The hub refused this command before dispatch." : "The command may have run. Verify its outcome before doing anything else there."} ${registered ? "This thread gets a message when command access returns. End your turn without retrying or polling." : "No wake notice was saved. Tell the user."}`,
  });

export const waitingForEnvironment = (error: OrchestratorMcpFailure) =>
  new OrchestratorMcpFailure({
    code: error.code,
    message: `${error.message} This thread gets a message when it answers again. That waits for the remote T3 server. End your turn without retrying or polling.`,
  });

const make = Effect.gen(function* () {
  const peers = yield* PeerMcpClient.PeerMcpClient;
  const links = yield* PeerLinks.PeerLinks;
  const crypto = yield* Digest.Digest;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const { watch, pendingCommands, commandAnswered } = yield* PeerReconnect.make;
  const maybeHttpClient = yield* Effect.serviceOption(HttpClient.HttpClient);
  const execNode: PeerForwarding["Service"]["execNode"] = Effect.fn("PeerForwarding.execNode")(
    function* (scope, input) {
      const origin = ClusterPeerLinks.resolveClusterHubUrl();
      if (origin === null || Option.isNone(maybeHttpClient)) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "t3-link cluster hub is not configured (set T3CODE_CLUSTER_HUB_URL).",
        });
      }
      const pending = scope.thread ? yield* pendingCommands(scope.thread.threadId) : [];
      const result = yield* Effect.result(
        ClusterPeerLinks.runClusterNodeExec(maybeHttpClient.value, origin, input),
      );
      if (result._tag === "Success") {
        if (pending.length) yield* commandAnswered(result.success.nodeId, pending);
        return result.success;
      }
      const error = result.failure;
      // Only the hub's pre-dispatch refusal proves that no command reached the node.
      const refusedNode =
        isNodeExecError(error) && error.status === 503
          ? /^node '([^']+)' is currently asleep$/u.exec(error.detail)?.[1]
          : undefined;
      const timedOut = Cause.isTimeoutError(error);
      const lostReply = !isNodeExecError(error) || error.status === 502;
      if (scope.thread && (refusedNode || lostReply)) {
        // The hub uses the same refusal for an unmatched selector. A catalog outage can recover.
        const catalog = yield* ClusterPeerLinks.listClusterNodes(
          maybeHttpClient.value,
          origin,
        ).pipe(Effect.option);
        const nodes = Option.getOrElse(catalog, () => []);
        if (
          refusedNode &&
          Option.isSome(catalog) &&
          !nodes.some((node) => node.node_id === refusedNode)
        ) {
          return yield* new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: "No T3 Link node matched that target. The command was not sent.",
          });
        }
        // A 502 can mean a missing executable on a live machine. A short timeout can
        // beat the next heartbeat, so let the watcher confirm sustained availability.
        const target = nodes.find(
          (row) => row.node_id === input.target || row.environment_id === input.target,
        );
        const nodeId =
          refusedNode ??
          (target &&
          (timedOut ||
            !ClusterPeerLinks.hasRecentHeartbeat(
              target,
              DateTime.toEpochMillis(yield* DateTime.now),
            ))
            ? target.node_id
            : undefined);
        if (nodeId) {
          const registered = yield* watch("node", nodeId, scope.thread.threadId).pipe(
            Effect.tapError((cause) =>
              Effect.logWarning("Could not save T3 Link wake notice", cause),
            ),
            Effect.isSuccess,
          );
          return yield* waitingForNode(nodeId, refusedNode !== undefined, registered);
        }
      }
      return yield* new OrchestratorMcpFailure({
        code: "orchestration_error",
        message: lostReply
          ? `T3 Link returned no command result. Unless the error rules out execution, verify what ran before retrying. ${error.message}`
          : error instanceof Error
            ? error.message
            : String(error),
      });
    },
  );

  /**
   * The caller's own limits and thread, which travel with every forwarded call: the peer sees only the
   * link's credential, so a caller that may not control threads here is refused here. Work a
   * link started never uses this environment's links, since the peer would see this
   * environment's session instead of that link, and its fence could not hold.
   */
  const forwardingCaller = (scope: Scope) =>
    readCaller().pipe(
      // Inside a trusted t3-link cluster, nodes share mutual PQ/PSK membership so transitive routing is allowed.
      Effect.tap((caller) =>
        ClusterPeerLinks.resolveClusterHubUrl() !== null
          ? Effect.void
          : assertNotLinked(caller, "use this environment's links"),
      ),
      Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
      Effect.provideService(ThreadManagement.ThreadManagementService, threads),
    );

  /**
   * Every caller here reaches the peer as the one link session, so a retry
   * key is scoped to its caller before it leaves: two agents here reusing a
   * key never collide there, and one agent retrying gets its first result.
   */
  const scopedRequestId = (namespace: string, clientRequestId: string) =>
    crypto.digest(Digest.sha256, new TextEncoder().encode(`${namespace}\n${clientRequestId}`)).pipe(
      Effect.map((digest) => `fwd:${Hex.encode(digest)}`),
      Effect.orDie,
    );

  /**
   * The linked environment refuses a mode above the link's access too, but as
   * "broader than parent mode", which misleads when the parent here is broader.
   * A read-only link refuses the launch there with its own capability error,
   * and an expired one is left to say it expired.
   */
  const assertWithinLinkAccess = Effect.fn("PeerForwarding.assertWithinLinkAccess")(function* (
    environmentId: EnvironmentId,
    requested: unknown,
  ) {
    if (!isRuntimeMode(requested)) return;
    const link = yield* links.get(environmentId).pipe(Effect.mapError(linkStorageFailure));
    if (Option.isNone(link)) return;
    if (DateTime.isLessThanOrEqualTo(link.value.expiresAt, yield* DateTime.now)) return;
    const { label, access } = link.value;
    if (access === "read-only" || runtimeModeRank(requested) <= runtimeModeRank(access)) return;
    return yield* new OrchestratorMcpFailure({
      code: "runtime_mode_escalation_denied",
      message: `Linked environment "${label}" was linked with ${access} access, so work there cannot run in ${requested}. Omit runtimeMode to run it at a mode up to ${access}, or link it again with broader access.`,
    });
  });

  /** Tool and contract schemas are plain data: they encode and decode without services. */
  const forward = Effect.fn("PeerForwarding.forward")(function* <A>(
    scope: Scope,
    toolName: string,
    parameters: Schema.Top,
    success: Schema.Top,
    environmentId: EnvironmentId,
    params: unknown,
    source: "live" | "allowMirror" = "live",
  ) {
    const { caller, limits } = yield* forwardingCaller(scope);
    const encoded = (yield* Schema.encodeUnknownEffect(parameters as Schema.Encoder<unknown>)(
      params,
    ).pipe(Effect.mapError(unavailable))) as Record<string, unknown>;
    const { environmentId: _target, ...args } = encoded;
    yield* assertWithinLinkAccess(environmentId, args.runtimeMode);
    // A pending upload lives here, so it cannot go with the call.
    if (Array.isArray(args.attachments) && args.attachments.length > 0) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "A launch in a linked environment cannot carry attachments yet.",
      });
    }
    if (typeof args.clientRequestId === "string") {
      args.clientRequestId = yield* scopedRequestId(scope.requestNamespace, args.clientRequestId);
    }
    // So a message sent there names the thread that sent it, even to a client that cannot reach here.
    const sender =
      caller === undefined
        ? undefined
        : {
            environmentId: scope.environmentId,
            threadId: caller.id,
            title: caller.title,
          };
    return yield* peers
      .call({
        environmentId,
        tool: toolName,
        arguments: args,
        limits,
        ...(sender === undefined ? {} : { sender }),
        success: success as Schema.Decoder<A>,
      })
      .pipe(
        Effect.catchIf(
          (error) =>
            source === "allowMirror" &&
            error.code === "environment_unreachable" &&
            ClusterMirrorFallback.MIRROR_FALLBACK_TOOLS.has(toolName) &&
            Option.isSome(maybeHttpClient),
          (error) =>
            Effect.gen(function* () {
              const hubOrigin = ClusterPeerLinks.resolveClusterHubUrl();
              if (hubOrigin === null || Option.isNone(maybeHttpClient)) {
                return yield* error;
              }
              const clusterPeers = yield* ClusterPeerLinks.listClusterPeers(
                maybeHttpClient.value,
                scope.environmentId,
                hubOrigin,
              ).pipe(Effect.mapError(() => error));
              const peer = clusterPeers.find((p) => p.link.environmentId === environmentId);
              if (peer === undefined) {
                return yield* error;
              }
              const cached = yield* ClusterMirrorFallback.tryReadFromClusterMirror({
                httpClient: maybeHttpClient.value,
                hubOrigin,
                nodeId: peer.nodeId,
                environmentId,
                scope,
                toolName,
                params,
              });
              if (Option.isSome(cached)) {
                return cached.value as A;
              }
              return yield* error;
            }),
        ),
      );
  });

  const readThread: PeerForwarding["Service"]["readThread"] = (scope, environmentId, input) =>
    forward<OrchestratorMcpThreadReadResult>(
      scope,
      "t3_thread_read",
      OrchestratorMcpThreadReadInput,
      OrchestratorMcpThreadReadResult,
      environmentId,
      input,
    );

  const interruptThread: PeerForwarding["Service"]["interruptThread"] = (
    scope,
    environmentId,
    input,
  ) =>
    forward<OrchestratorMcpThreadInterruptResult>(
      scope,
      "t3_thread_interrupt",
      OrchestratorMcpThreadInterruptInput,
      OrchestratorMcpThreadInterruptResult,
      environmentId,
      input,
    );

  const waitForThread: PeerForwarding["Service"]["waitForThread"] = (scope, environmentId, input) =>
    forward<OrchestratorMcpThreadWaitResult>(
      scope,
      "t3_thread_wait",
      OrchestratorMcpThreadWaitInput,
      OrchestratorMcpThreadWaitResult,
      environmentId,
      {
        ...input,
        timeoutMs: Math.min(
          MAX_WAIT_TIMEOUT_MS,
          Math.max(1, input.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS),
        ),
      },
    );

  // While the beta is off, agents start nothing over links. Tasks already running there keep
  // following through readThread, waitForThread and interruptThread, so they still finish.
  const requireEnabled = links.enabled.pipe(
    Effect.flatMap((enabled) => (enabled ? Effect.void : Effect.fail(linkedEnvironmentsOff))),
  );

  // Older peers page some cursorless reads forward; ask for the newest page, as a read here gets.
  const newestPage = (toolName: string, params: unknown) => {
    if (toolName !== "t3_thread_read") return undefined;
    const input = params as OrchestratorMcpThreadReadInput;
    return input.afterPosition === undefined && input.beforePosition === undefined
      ? { ...input, beforePosition: Number.MAX_SAFE_INTEGER }
      : undefined;
  };

  const call: PeerForwarding["Service"]["call"] = (
    scope,
    tool,
    environmentId,
    params,
    intent = "requested",
  ) => {
    const forwardTool = (
      args: unknown,
    ): Effect.Effect<Tool.Success<typeof tool>, OrchestratorMcpFailure> =>
      forward(
        scope,
        tool.name,
        tool.parametersSchema,
        tool.successSchema,
        environmentId,
        args,
        "allowMirror",
      );
    const newest = newestPage(tool.name, params);
    const forwarded: Effect.Effect<
      Tool.Success<typeof tool>,
      OrchestratorMcpFailure
    > = tool.name === "t3_thread_wait"
      ? (waitForThread(
          scope,
          environmentId,
          params as OrchestratorMcpThreadWaitInput,
        ) as Effect.Effect<Tool.Success<typeof tool>, OrchestratorMcpFailure>)
      : newest === undefined
        ? forwardTool(params)
        : readNewestOrRetry(forwardTool, newest, params);
    const threadId = intent === "requested" ? scope.thread?.threadId : undefined;
    return Effect.andThen(requireEnabled, forwarded).pipe(
      Effect.catchIf(
        (error) => error.code === "environment_unreachable" && threadId !== undefined,
        (error) =>
          watch("environment", environmentId, threadId!).pipe(
            Effect.mapError(unavailable),
            Effect.andThen(Effect.fail(waitingForEnvironment(error))),
          ),
      ),
    );
  };

  const listLinks: PeerForwarding["Service"]["links"] = Effect.fn("PeerForwarding.listLinks")(
    function* (scope) {
      yield* forwardingCaller(scope);
      yield* requireEnabled;
      const listed = yield* links.list.pipe(Effect.mapError(linkStorageFailure));
      return {
        environmentId: scope.environmentId,
        localLabel: yield* links.localLabel,
        links: listed.map((link) => ({
          environmentId: link.environmentId,
          label: link.label,
          status: link.status,
          access: link.access,
          expiresAt: DateTime.formatIso(link.expiresAt),
          lastError: link.lastError,
        })),
        notListed: ENVIRONMENT_LINKS_GUIDANCE,
      };
    },
  );

  return PeerForwarding.of({
    call,
    execNode,
    readThread,
    interruptThread,
    waitForThread,
    links: listLinks,
  });
});

export const layer = Layer.effect(PeerForwarding, make);
