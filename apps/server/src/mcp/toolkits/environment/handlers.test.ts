import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it, vi } from "@effect/vitest";
import {
  CALM_HOST_PRESSURE,
  DEFAULT_SERVER_SETTINGS,
  DeviceOperationError,
  EnvironmentId,
  type OrchestrationV2ServerCommand,
  type Project,
  ProjectId,
  ProviderInstanceId,
  SecretRef,
  ServerSettingsError,
  type ServerSettingsPatch,
  ThreadId,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import { resolveWorktreeCleanup } from "@t3tools/shared/projectSettings";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../../../config.ts";
import * as DeviceService from "../../../device/DeviceService.ts";
import * as Keybindings from "../../../keybindings.ts";
import * as Environment from "../../../environment/ServerEnvironment.ts";
import * as HostResources from "../../../resourceTelemetry/HostResources.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import { descriptorOf, layerLinkingEnvironment } from "../../../peer/PeerLinks.testkit.ts";
import * as Projects from "../../../project/ProjectService.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as Settings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as EnvironmentHandlers from "./handlers.ts";
import { EnvironmentToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("environment:preferences");
const threadId = ThreadId.make("thread:preferences");
const projectId = ProjectId.make("project:preferences");

const layerEnvironment = (overrides: {
  readonly configure?: DeviceService.DeviceService["Service"]["configure"];
  readonly getThreadShell: ThreadManagement.ThreadManagementService["Service"]["getThreadShell"];
  readonly dispatch?: ThreadManagement.ThreadManagementService["Service"]["dispatch"];
  readonly updateSettings?: Settings.ServerSettingsService["Service"]["updateSettings"];
  readonly updateProjectMcpServer?: Settings.ServerSettingsService["Service"]["updateProjectMcpServer"];
  readonly consumeSecret?: SecretRequests.SecretRequests["Service"]["consume"];
  readonly settings?: typeof DEFAULT_SERVER_SETTINGS;
}) =>
  Layer.mergeAll(
    ThreadCommandExecutor.layer,
    Layer.mock(PeerForwarding.PeerForwarding)({}),
    NodeServices.layer,
    Layer.mock(Keybindings.Keybindings)({}),
    Layer.mock(DeviceService.DeviceService)(
      overrides.configure ? { configure: overrides.configure } : {},
    ),
    Layer.succeed(McpInvocationContext.McpInvocationContext, {
      environmentId,
      requestNamespace: "provider:preferences",
      thread: {
        threadId,
        providerSessionId: "provider:preferences",
        providerInstanceId: ProviderInstanceId.make("codex"),
      },
      client: undefined,
      capabilities: new Set(["orchestration" as const]),
      issuedAt: 0,
    }),
    Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadShell: overrides.getThreadShell,
      ...(overrides.dispatch ? { dispatch: overrides.dispatch } : {}),
    }),
    Layer.mock(Environment.ServerEnvironment)({
      getDescriptor: Effect.succeed({
        environmentId,
        label: "Test",
        platform: { os: "linux", arch: "x64" },
        serverVersion: "0.0.0",
        capabilities: { repositoryIdentity: false },
      }),
    }),
    Layer.mock(Settings.ServerSettingsService)({
      getSettings: Effect.succeed(overrides.settings ?? DEFAULT_SERVER_SETTINGS),
      ...(overrides.updateSettings === undefined
        ? {}
        : { updateSettings: overrides.updateSettings }),
      ...(overrides.updateProjectMcpServer === undefined
        ? {}
        : { updateProjectMcpServer: overrides.updateProjectMcpServer }),
    }),
    Layer.mock(Projects.ProjectService)({
      getById: (id) =>
        id === projectId
          ? Effect.succeedSome({ id: projectId } as unknown as Project)
          : Effect.succeedNone,
    }),
    Layer.mock(SecretRequests.SecretRequests)(
      overrides.consumeSecret === undefined ? {} : { consume: overrides.consumeSecret },
    ),
    Layer.mock(HostResources.HostResources)({
      read: Effect.succeed({
        sampledAt: 0,
        cpuUtilization: 0.934,
        cpuCount: 16,
        availableMemoryBytes: 3.26e9,
        totalMemoryBytes: 64e9,
        diskFreeBytes: 812e9,
        diskTotalBytes: 2e12,
      }),
      readPressure: Effect.succeed({ ...CALM_HOST_PRESSURE, memory: "severe", cpu: "elevated" }),
    }),
  );

it.effect.each(["t3_environment_preferences_update", "t3_settings"] as const)(
  "refuses %s when the caller's turn ends while it waits",
  (tool) =>
    Effect.gen(function* () {
      const caller = yield* Ref.make<OrchestrationV2ThreadShell>(liveThreadShell(threadId));
      const updates = yield* Ref.make(0);
      const checked = yield* Deferred.make<void>();
      const layerDependencies = layerEnvironment({
        getThreadShell: () =>
          Ref.get(caller).pipe(Effect.tap(() => Deferred.succeed(checked, undefined))),
        updateSettings: () =>
          Ref.update(updates, (count) => count + 1).pipe(Effect.as(DEFAULT_SERVER_SETTINGS)),
      });
      yield* Effect.gen(function* () {
        const toolkit = yield* EnvironmentToolkit;
        const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
        const held = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const holder = yield* executor
          .withLock(
            threadId,
            Deferred.succeed(held, undefined).pipe(Effect.andThen(Deferred.await(release))),
          )
          .pipe(Effect.forkChild);
        yield* Deferred.await(held);
        const update = yield* toolkit
          .handle(
            tool,
            tool === "t3_settings"
              ? { name: "newWorktreesStartFromOrigin", value: true }
              : { newWorktreesStartFromOrigin: true },
          )
          .pipe(Stream.unwrap, Stream.runCollect, Effect.forkChild);
        yield* Deferred.await(checked);
        yield* Ref.update(caller, (shell) => ({ ...shell, activeRunId: null }));
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(holder);
        const result = yield* Fiber.join(update);
        expect(result.at(-1)?.result).toMatchObject({ code: "parent_not_active" });
        expect(yield* Ref.get(updates)).toBe(0);
      }).pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
            Layer.provideMerge(layerDependencies),
          ),
        ),
      );
    }),
);

it.effect("after restart, a command wakes on the link alone and a session still waits for T3", () =>
  Effect.gen(function* () {
    const remote = descriptorOf("environment:mac", "Laptop");
    const messages = yield* Queue.unbounded<OrchestrationV2ServerCommand>();
    let online = false;
    let hosted = false;
    let acknowledge = false;
    let refusal = "Lost response";
    let status = 503;
    let lastSeen = 0;
    let commands = 0;
    const started = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<void>();
    const silent = Promise.withResolvers<void>();
    let holdReply = false;
    vi.stubEnv("T3CODE_CLUSTER_HUB_URL", "http://127.0.0.1:4480");
    vi.stubGlobal("fetch", async (input: string | URL | Request) => {
      const path = new URL(input instanceof Request ? input.url : input).pathname;
      if (path === "/_cluster/exec") {
        commands++;
        if (status === 0) {
          silent.resolve();
          return new Promise<Response>((_, reject) => {
            if (input instanceof Request)
              input.signal.addEventListener("abort", () => reject(input.signal.reason));
          });
        }
        if (status === 200) {
          if (holdReply) {
            started.resolve();
            await reply.promise;
          }
          return Response.json({
            node_id: "mac",
            exit_code: 0,
            timed_out: false,
            stdout: "",
            stderr: "",
          });
        }
        return new Response(refusal, { status });
      }
      if (path === "/_cluster/nodes") {
        return Response.json({
          nodes: [
            {
              node_id: "mac",
              environment_id: remote.environmentId,
              label: remote.label,
              status: online ? "online" : "asleep",
              exec_enabled: true,
              last_seen_unix_ms: lastSeen,
            },
          ],
        });
      }
      if (path === "/nodes/mac/.well-known/t3/environment" && hosted) return Response.json(remote);
      return new Response("No local server", { status: 502 });
    });
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        vi.unstubAllEnvs();
        vi.unstubAllGlobals();
      }),
    );
    const linking = yield* Layer.build(
      layerLinkingEnvironment(descriptorOf(environmentId, "Here")),
    );
    const forwarding = PeerForwarding.layer.pipe(
      Layer.provideMerge(Layer.succeedContext(linking)),
      Layer.provideMerge(FetchHttpClient.layer),
      Layer.provideMerge(
        layerEnvironment({
          getThreadShell: (id) => Effect.succeed(liveThreadShell(id)),
          dispatch: (command) =>
            Queue.offer(messages, command).pipe(
              Effect.andThen(
                acknowledge
                  ? Effect.succeed({ sequence: 0, storedEvents: [] } as never)
                  : Effect.never,
              ),
            ),
        }),
      ),
      Layer.fresh,
    );
    const server = McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
      Layer.provideMerge(forwarding),
    );
    yield* Effect.gen(function* () {
      const toolkit = yield* EnvironmentToolkit;
      const sql = yield* SqlClient.SqlClient;
      for (const target of ["mac", "missing"]) {
        refusal = target === "mac" ? "Lost response" : "node 'missing' is currently asleep";
        const failed = yield* toolkit
          .handle("t3_node_exec", { target, command: ["false"] })
          .pipe(Stream.unwrap, Stream.runCollect);
        expect(failed.at(-1)?.result).toMatchObject({ code: "orchestration_error" });
      }
      expect(yield* sql`SELECT * FROM peer_reconnect_waits`).toEqual([]);
      const run = () =>
        toolkit
          .handle("t3_node_exec", { target: "mac", command: ["true"] })
          .pipe(Stream.unwrap, Stream.runCollect);
      status = 502;
      refusal = "Lost connection";
      yield* sql`CREATE TRIGGER reject_notice BEFORE INSERT ON peer_reconnect_waits
        BEGIN SELECT RAISE(FAIL, 'refuse test write'); END`;
      expect((yield* run()).at(-1)?.result).toMatchObject({
        message: expect.stringMatching(/may have run.*no wake notice/i),
      });
      yield* sql`DROP TRIGGER reject_notice`;
      const ambiguous = yield* run();
      expect(ambiguous.at(-1)?.result).toMatchObject({
        message: expect.stringContaining("may have run"),
      });
      expect(yield* sql`SELECT target FROM peer_reconnect_waits`).toEqual([{ target: "mac" }]);
      // This command started before a newer outage. Its reply must leave that wait alone.
      status = 200;
      holdReply = true;
      const earlier = yield* run().pipe(Effect.forkChild);
      yield* Effect.promise(() => started.promise);
      status = 503;
      refusal = "node 'mac' is currently asleep";
      expect((yield* run()).at(-1)?.result).toMatchObject({ code: "environment_unreachable" });
      reply.resolve();
      expect((yield* Fiber.join(earlier)).at(-1)?.result).toMatchObject({ nodeId: "mac" });
      expect(yield* sql`SELECT target FROM peer_reconnect_waits`).toEqual([{ target: "mac" }]);
      status = 200;
      expect((yield* run()).at(-1)?.result).toMatchObject({ nodeId: "mac" });
      expect(yield* sql`SELECT * FROM peer_reconnect_waits`).toEqual([]);
      // The short timeout fires while the last pre-sleep heartbeat still looks fresh.
      status = 0;
      online = true;
      const short = yield* toolkit
        .handle("t3_node_exec", { target: "mac", command: ["true"], timeoutSecs: 1 })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.forkChild);
      yield* Effect.promise(() => silent.promise);
      yield* TestClock.adjust("17 seconds");
      expect((yield* Fiber.join(short)).at(-1)?.result).toMatchObject({
        code: "environment_unreachable",
        message: expect.stringContaining("may have run"),
      });
      expect(yield* sql`SELECT target FROM peer_reconnect_waits`).toEqual([{ target: "mac" }]);
      online = false;
      status = 503;
      refusal = "node 'mac' is currently asleep";
      for (const target of [remote.environmentId, "mac"]) {
        const reply = yield* toolkit
          .handle("t3_node_exec", { target, command: ["false"] })
          .pipe(Stream.unwrap, Stream.runCollect);
        expect(reply.at(-1)?.result).toMatchObject({ code: "environment_unreachable" });
      }
      const read = yield* toolkit
        .handle("t3_environment_read", { environmentId: remote.environmentId })
        .pipe(Stream.unwrap, Stream.runCollect);
      expect(read.at(-1)?.result).toMatchObject({ code: "environment_unreachable" });
      expect(yield* sql`SELECT kind, target FROM peer_reconnect_waits ORDER BY kind`).toEqual([
        { kind: "environment", target: remote.environmentId },
        { kind: "node", target: "mac" },
      ]);
    }).pipe(Effect.provide(server), Effect.scoped);
    expect(yield* Queue.size(messages)).toBe(0);
    online = true;
    // Stop after dispatch but before its acknowledgement. The retry must use the same receipt.
    const sent = yield* Effect.gen(function* () {
      // A brief wake leaves the hub's online bit set with no further heartbeats.
      yield* TestClock.adjust("61 seconds");
      expect(yield* Queue.size(messages)).toBe(0);
      for (let n = 1; n <= 6; n++) {
        yield* TestClock.adjust("20 seconds");
        lastSeen = yield* Clock.currentTimeMillis;
      }
      return yield* Queue.take(messages);
    }).pipe(Effect.provide(server), Effect.scoped);
    expect(sent).toMatchObject({ threadId, text: expect.stringContaining("t3_node_exec") });
    acknowledge = true;
    online = false;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      expect(yield* Queue.take(messages)).toEqual(sent);
      online = true;
      yield* TestClock.adjust("10 seconds");
      expect(yield* Queue.size(messages)).toBe(0);
      hosted = true;
      yield* TestClock.adjust("2 minutes");
      expect(yield* Queue.take(messages)).toMatchObject({
        threadId,
        text: expect.stringContaining("answered again"),
      });
      yield* TestClock.adjust("2 minutes");
      expect(yield* sql`SELECT * FROM peer_reconnect_waits`).toEqual([]);
      expect(yield* Queue.size(messages)).toBe(0);
      expect(commands).toBe(10);
    }).pipe(Effect.provide(server), Effect.scoped);
  }).pipe(Effect.scoped),
);

it.effect("t3_environment_read tells agents how loaded the machine is", () =>
  Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const result = yield* toolkit
      .handle("t3_environment_read", {})
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(result.at(-1)?.result).toMatchObject({
      machine: {
        pressure: { memory: "severe", cpu: "elevated", io: "none", disk: "none" },
        cpuCount: 16,
        cpuUsedPercent: 93,
        memoryAvailableGb: 3.3,
        memoryTotalGb: 64,
        diskFreeGb: 812,
      },
    });
  }).pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
        Layer.provideMerge(
          layerEnvironment({ getThreadShell: () => Effect.succeed(liveThreadShell(threadId)) }),
        ),
      ),
    ),
  ),
);

it("keeps agent feedback out of the general environment summary and legacy preferences tool", () => {
  expect(
    EnvironmentHandlers.preferences({
      ...DEFAULT_SERVER_SETTINGS,
      agentFeedback: { mode: "auto" },
    }),
  ).not.toHaveProperty("agentFeedback");
  expect(
    Object.keys(EnvironmentToolkit.tools.t3_environment_preferences_update.parametersSchema.fields),
  ).not.toContain("agentFeedback");
});

it.effect("t3_mcp_server_update saves a secretRef as a secret and never shows it back", () => {
  const ref = SecretRef.make("secret-ref:linear");
  const clientRef = SecretRef.make("secret-ref:linear-client");
  let saved: ServerSettingsPatch | undefined;
  return Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const result = yield* toolkit
      .handle("t3_mcp_server_update", {
        name: "linear",
        server: {
          url: "https://mcp.linear.app/mcp",
          headers: {
            Authorization: { secretRef: ref, prefix: "Bearer " },
            "X-Team": "${LINEAR_TEAM}",
          },
          oauth: { clientId: "lin-client", clientSecret: { secretRef: clientRef } },
        },
      })
      .pipe(Stream.unwrap, Stream.runCollect);

    expect(saved?.mcpServers?.linear?.transport).toEqual({
      type: "http",
      url: "https://mcp.linear.app/mcp",
      headers: [
        { name: "Authorization", value: "Bearer lin-secret", sensitive: true },
        { name: "X-Team", value: "${LINEAR_TEAM}", sensitive: false },
      ],
      oauth: { clientId: "lin-client", clientSecret: { value: "client-secret", sensitive: true } },
    });
    expect(result.at(-1)?.result).toEqual({
      servers: {
        linear: {
          enabled: true,
          url: "https://mcp.linear.app/mcp",
          headers: { Authorization: { stored: true }, "X-Team": "${LINEAR_TEAM}" },
          oauth: { clientId: "lin-client", clientSecret: { stored: true } },
        },
      },
    });
  }).pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
        Layer.provideMerge(
          layerEnvironment({
            getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
            consumeSecret: (input) =>
              input.ref === ref
                ? Effect.succeed("lin-secret")
                : input.ref === clientRef
                  ? Effect.succeed("client-secret")
                  : Effect.die("unexpected secretRef"),
            updateSettings: (patch) =>
              Effect.sync(() => {
                saved = patch;
                return {
                  ...DEFAULT_SERVER_SETTINGS,
                  mcpServers: { linear: patch.mcpServers!.linear! },
                };
              }),
          }),
        ),
      ),
    ),
  );
});

it.effect("t3_mcp_server_update refuses to keep a secret across a change of transport", () =>
  Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const result = yield* toolkit
      .handle("t3_mcp_server_update", {
        name: "linear",
        server: { command: "linear-mcp", env: { Authorization: { stored: true } } },
      })
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(result.at(-1)?.result).toMatchObject({ code: "invalid_request" });
  }).pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
        Layer.provideMerge(
          layerEnvironment({
            getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
            settings: {
              ...DEFAULT_SERVER_SETTINGS,
              mcpServers: {
                linear: {
                  enabled: true,
                  transport: {
                    type: "http",
                    url: "https://mcp.linear.app/mcp",
                    headers: [
                      { name: "Authorization", value: "Bearer lin-secret", sensitive: true },
                    ],
                  },
                },
              },
            },
            updateSettings: () => Effect.die("must not save"),
          }),
        ),
      ),
    ),
  ),
);

it.effect("t3_mcp_server_update with projectId switches the environment's server there", () => {
  const linear = {
    enabled: true,
    transport: {
      type: "http" as const,
      url: "https://mcp.linear.app/mcp",
      headers: [{ name: "Authorization", value: "Bearer lin-secret", sensitive: true }],
    },
  };
  let saved: unknown;
  return Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const result = yield* toolkit
      .handle("t3_mcp_server_update", { projectId, name: "docs", server: { enabled: false } })
      .pipe(Stream.unwrap, Stream.runCollect);

    expect(saved).toEqual([projectId, "docs", { enabled: false }]);
    expect(result.at(-1)?.result).toEqual({
      servers: {
        linear: {
          enabled: true,
          url: "https://mcp.linear.app/mcp",
          headers: { Authorization: { stored: true } },
        },
        docs: { enabled: false },
      },
    });
  }).pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
        Layer.provideMerge(
          layerEnvironment({
            getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
            settings: {
              ...DEFAULT_SERVER_SETTINGS,
              mcpServers: {
                docs: {
                  enabled: true,
                  transport: { type: "stdio", command: "docs-mcp", args: [], env: [] },
                },
              },
              projectSettingsOverrides: {
                [projectId]: { defaultAutoPull: false, mcpServers: { linear } },
              },
            },
            updateProjectMcpServer: (id, name, server) =>
              Effect.sync(() => {
                saved = [id, name, server];
                return {
                  ...DEFAULT_SERVER_SETTINGS,
                  projectSettingsOverrides: {
                    [id]: { mcpServers: { linear, [name]: server! } },
                  },
                };
              }),
          }),
        ),
      ),
    ),
  );
});

it.effect(
  "lets a full-access thread switch devices back on and off through the device service",
  () => {
    const calls: unknown[] = [];
    return Effect.gen(function* () {
      const toolkit = yield* EnvironmentToolkit;
      for (const [name, value] of [
        ["enableDeviceSupport", true],
        ["enableAgentDeviceAccess", true],
        ["enableDeviceSupport", false],
      ] as const) {
        const result = yield* toolkit
          .handle("t3_settings", { name, value })
          .pipe(Stream.unwrap, Stream.runCollect);
        expect(result.at(-1)?.result).toMatchObject({ name, value });
      }
      expect(calls).toEqual([
        { enabled: true, onboardingCompleted: true },
        { agentAccessEnabled: true },
        { enabled: false, agentAccessEnabled: false },
      ]);
    }).pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
          Layer.provideMerge(
            layerEnvironment({
              getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
              configure: (input) =>
                Effect.sync(() => {
                  calls.push(input);
                  return {
                    hosts: [],
                    hostStatus: input.enabled === false ? ("disabled" as const) : ("idle" as const),
                    hostStatuses: {},
                    devices: [],
                    sessions: [],
                    onboardingCompleted: true,
                    agentAccessEnabled: input.agentAccessEnabled ?? false,
                    hubBasePath: "/hub",
                    revision: 1,
                  };
                }),
            }),
          ),
        ),
      ),
    );
  },
);

const isJson = Schema.is(Schema.Json);
const callSetting = Effect.fnUntraced(function* (
  input: typeof EnvironmentToolkit.tools.t3_settings.parametersSchema.Type,
) {
  const toolkit = yield* EnvironmentToolkit;
  const results = yield* toolkit
    .handle("t3_settings", input)
    .pipe(Stream.unwrap, Stream.runCollect);
  const last = results.at(-1);
  if (!last) throw new Error("Missing tool result");
  return last.result;
});
const withSettings = (modes: Parameters<typeof liveThreadShell>[1] = {}) =>
  McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
    Layer.provideMerge(
      Layer.merge(
        layerEnvironment({
          getThreadShell: () => Effect.succeed(liveThreadShell(threadId, modes)),
        }),
        Layer.merge(
          Settings.layerTest({ cloudSpeechCredentials: { openai: "fake-test-token" } }),
          Keybindings.layer.pipe(
            Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-settings-tool-" })),
            Layer.provide(NodeServices.layer),
          ),
        ),
      ),
    ),
  );

it.effect("lists settings with an input schema per key and redacts stored credentials", () =>
  Effect.gen(function* () {
    for (const project of [{}, { projectId }]) {
      const listing = yield* callSetting(project);
      if (!("names" in listing) || !listing.names) throw new Error("Missing settings list");
      expect(listing.names).toContain("enableAgentDeviceAccess");
      expect(listing.names).not.toContain("mcpServers");
      for (const name of listing.names) {
        const response = yield* callSetting({ ...project, name });
        expect(response, name).toMatchObject({ name, inputSchema: expect.any(Object) });
        expect(JSON.stringify(response)).not.toContain("fake-test-token");
      }
    }
    const saved = yield* callSetting({
      name: "cloudSpeechCredentials",
      value: { openai: "fake-saved-token" },
    });
    expect(saved).toMatchObject({ name: "cloudSpeechCredentials" });
    expect(JSON.stringify(saved)).not.toContain("fake-saved-token");
  }).pipe(Effect.provide(withSettings())),
);
it.effect(
  "updates typed preferences and individual provider instances while preserving adjacent values",
  () =>
    Effect.gen(function* () {
      const preferences = yield* Settings.ServerSettingsService;
      expect(yield* callSetting({ name: "agentFeedback", value: { mode: "auto" } })).toMatchObject({
        value: { mode: "auto" },
      });
      expect(
        yield* callSetting({ name: "automaticGitFetchInterval", value: 600000 }),
      ).toMatchObject({ value: 600000 });
      const filter = { include: [{ model: "selected" }] };
      expect(yield* callSetting({ name: "usageModelFilter", value: filter })).toMatchObject({
        value: filter,
      });
      expect(yield* callSetting({ name: "usageModelFilter", value: null })).toMatchObject({
        unset: true,
      });
      expect(yield* callSetting({ name: "deviceHosts", value: [] })).toMatchObject({ value: [] });
      const add = {
        operation: "upsert",
        instanceId: "alternate",
        instance: { driver: "codex", displayName: "Second" },
      };
      expect(yield* callSetting({ name: "providerInstances", value: add })).toMatchObject({
        value: { alternate: add.instance },
      });
      expect(
        yield* callSetting({
          name: "providerInstances",
          value: { operation: "remove", instanceId: add.instanceId },
        }),
      ).toMatchObject({ name: "providerInstances" });
      const settings = yield* preferences.getSettings;
      expect(settings.providerInstances).not.toHaveProperty("alternate");
      expect(settings.agentFeedback.mode).toBe("auto");
      expect(settings.cloudSpeechCredentials.openai).toBe("fake-test-token");
    }).pipe(Effect.provide(withSettings())),
);
it.effect(
  "inherits one project setting without erasing sibling overrides or treating null as inheritance",
  () =>
    Effect.gen(function* () {
      const setting = { projectId, name: "defaultModelSelection" };
      expect(yield* callSetting({ ...setting, value: null })).toMatchObject({
        inherited: false,
        value: null,
      });
      expect(
        yield* callSetting({ projectId, name: "enableAgentDeviceAccess", value: true }),
      ).toMatchObject({ inherited: false, value: true });
      expect(yield* callSetting({ ...setting, inherit: true })).toMatchObject({ inherited: true });
      expect(yield* callSetting({ projectId, name: "enableAgentDeviceAccess" })).toMatchObject({
        value: true,
      });
      expect(yield* callSetting({ name: "enableAgentDeviceAccess" })).toMatchObject({
        value: false,
      });
      expect(
        yield* callSetting({ projectId, name: "enableAgentDeviceAccess", inherit: true }),
      ).toMatchObject({ inherited: true });
      const settings = yield* Settings.ServerSettingsService;
      expect((yield* settings.getSettings).projectSettingsOverrides).toEqual({});
    }).pipe(Effect.provide(withSettings())),
);
it.effect(
  "refuses unknown, malformed and ambiguous patches without reflecting submitted values",
  () =>
    Effect.gen(function* () {
      for (const input of [
        { name: "__proto__" },
        { name: "toString" },
        { value: "bad" },
        { name: "enableDeviceSupport", value: 2 },
        { name: "agentFeedback", value: { mode: "auto", typo: "never-echo" } },
        { name: "agentFeedback", inherit: true },
        { name: "mcpServers", value: {} },
        { name: "projectSettingsOverrides", value: {} },
        { projectId, name: "defaultModelSelection", inherit: true, value: null },
        { projectId, name: "enableDeviceSupport", value: true },
      ] as const) {
        const result = yield* callSetting(input);
        expect(result, input.name).toMatchObject({ code: "invalid_request" });
        expect(JSON.stringify(result)).not.toContain("never-echo");
      }
      const unknown = yield* callSetting({
        projectId: ProjectId.make("project:missing"),
        name: "enableAgentBrowserAccess",
        value: true,
      });
      expect(unknown).toHaveProperty("code");
    }).pipe(Effect.provide(withSettings())),
);
it.effect.each([{ runtimeMode: "approval-required" }, { interactionMode: "plan" }] as const)(
  "settings require a live full-access default thread (%j)",
  (modes) =>
    Effect.gen(function* () {
      for (const input of [{}, { name: "agentFeedback", value: { mode: "auto" } }]) {
        expect(yield* callSetting(input)).toHaveProperty("code");
      }
    }).pipe(Effect.provide(withSettings(modes))),
);

it.effect("adds and removes a shortcut in the format returned by the tool", () =>
  Effect.gen(function* () {
    const rule = { key: "ctrl+alt+9", command: "terminal.toggle" };
    const added = yield* callSetting({ name: "keybindings", value: { upsert: rule } });
    expect(added).toMatchObject({ value: expect.arrayContaining([expect.objectContaining(rule)]) });
    if (!("value" in added) || !Array.isArray(added.value)) throw new Error("Missing shortcuts");
    const returned: unknown = added.value.find((row: { key: string }) => row.key === rule.key);
    if (!isJson(returned)) throw new Error("Missing shortcut");
    const removed = yield* callSetting({ name: "keybindings", value: { remove: returned } });
    expect(removed).toMatchObject({
      value: expect.not.arrayContaining([expect.objectContaining(rule)]),
    });
  }).pipe(Effect.provide(withSettings())),
);

it.effect("uses the same optional JSON fields for input and readback", () =>
  Effect.gen(function* () {
    const value = { include: [{ model: "test", provider: null }], exclude: null };
    expect(yield* callSetting({ name: "usageModelFilter", value })).toMatchObject({
      value: { include: [{ model: "test" }] },
    });
  }).pipe(Effect.provide(withSettings())),
);

it.effect("rejects malformed skill exclusions without resetting the saved list", () =>
  Effect.gen(function* () {
    const name = "disabledSkills";
    yield* callSetting({ name, value: ["git"] });
    expect(yield* callSetting({ name, value: [1] })).toHaveProperty("code", "invalid_request");
    expect(yield* callSetting({ name })).toMatchObject({ value: ["git"] });
    for (const setting of [name, "worktreeSubmodules"]) {
      const current = yield* callSetting({ name: setting, projectId });
      expect(current).not.toHaveProperty("inputSchema", {});
      expect(yield* callSetting({ name: setting, projectId, value: [1] })).toHaveProperty(
        "code",
        "invalid_request",
      );
    }
  }).pipe(Effect.provide(withSettings())),
);

it.effect("keeps effective project style fields during partial edits", () =>
  Effect.gen(function* () {
    const name = "sourceControlWritingStyle";
    const style = { mode: "custom", followChangeRequestTemplates: false };
    yield* callSetting({ name, value: style });
    expect(
      yield* callSetting({ name, projectId, value: { customInstructions: "project" } }),
    ).toMatchObject({ value: { ...style, customInstructions: "project" } });
    expect(
      yield* callSetting({ name, projectId, value: { mode: "repo_conventions" } }),
    ).toMatchObject({
      value: {
        mode: "repo_conventions",
        followChangeRequestTemplates: false,
        customInstructions: "project",
      },
    });
  }).pipe(Effect.provide(withSettings())),
);

it.effect("applies storage changes to the effective cleanup policy and preserves other rules", () =>
  Effect.gen(function* () {
    const settings = yield* Settings.ServerSettingsService;
    const name = "storageCleanup";
    yield* callSetting({
      name: "worktreeCleanup",
      value: { mode: "custom", rules: { worktreeOnDelete: true, worktreeAfterDays: 12 } },
    });
    expect(yield* callSetting({ name })).toMatchObject({
      value: { worktreeOnDelete: true, worktreeAfterDays: 12 },
    });
    const scoped = { projectId, name: "worktreeCleanup" };
    yield* callSetting({ ...scoped, value: { mode: "custom", rules: { worktreeOnMerge: true } } });
    yield* callSetting({
      ...scoped,
      value: { mode: "custom", rules: { worktreeUnchanged: true } },
    });
    expect(yield* callSetting({ name, value: { worktreeOnDelete: false } })).toMatchObject({
      value: { worktreeOnDelete: false, worktreeAfterDays: 12 },
    });
    expect(resolveWorktreeCleanup(yield* settings.getSettings, projectId)).toMatchObject({
      worktreeOnDelete: true,
      worktreeOnMerge: true,
      worktreeUnchanged: true,
      worktreeAfterDays: 12,
    });
    expect(resolveWorktreeCleanup(yield* settings.getSettings, null)).toMatchObject({
      worktreeOnDelete: false,
      worktreeAfterDays: 12,
    });
    yield* callSetting({ name: "worktreeCleanup", value: { mode: "off" } });
    yield* callSetting({ name, value: { worktreeOnDelete: true } });
    expect(resolveWorktreeCleanup(yield* settings.getSettings, null)).toMatchObject({
      worktreeOnDelete: true,
      worktreeAfterDays: null,
      worktreeOnMerge: false,
    });
  }).pipe(Effect.provide(withSettings())),
);

it.effect("keeps dormant deletion rules off when editing a cleanup interval", () =>
  Effect.gen(function* () {
    const settings = yield* Settings.ServerSettingsService;
    const name = "worktreeCleanup";
    yield* callSetting({
      name: "storageCleanup",
      value: { worktreeOnDelete: true, worktreeSettledAfterDays: 0 },
    });
    yield* callSetting({ name, value: { mode: "off" } });
    yield* callSetting({ name, value: { mode: "custom", rules: { worktreeAfterDays: 14 } } });
    expect(resolveWorktreeCleanup(yield* settings.getSettings, null)).toMatchObject({
      worktreeAfterDays: 14,
      worktreeOnDelete: false,
      worktreeSettledAfterDays: null,
    });
  }).pipe(Effect.provide(withSettings())),
);

it.effect("inherits disabled cleanup when clearing a project policy with null", () =>
  Effect.gen(function* () {
    const settings = yield* Settings.ServerSettingsService;
    const name = "worktreeCleanup";
    yield* callSetting({
      name: "storageCleanup",
      value: { worktreeOnDelete: true, worktreeSettledAfterDays: 0 },
    });
    yield* callSetting({ name, value: { mode: "off" } });
    yield* callSetting({
      name,
      projectId,
      value: { mode: "custom", rules: { worktreeOnMerge: true } },
    });
    expect(yield* callSetting({ name, projectId, value: null })).toMatchObject({ inherited: true });
    expect(resolveWorktreeCleanup(yield* settings.getSettings, projectId)).toMatchObject({
      worktreeOnMerge: false,
      worktreeOnDelete: false,
      worktreeSettledAfterDays: null,
    });
  }).pipe(Effect.provide(withSettings())),
);

it.effect("reports saved device support when local discovery returns a failed hub", () =>
  Effect.gen(function* () {
    const result = yield* callSetting({ name: "enableDeviceSupport", value: true });
    expect(result).toMatchObject({
      code: "orchestration_error",
      message: expect.stringContaining("enableDeviceSupport is true"),
    });
    expect(JSON.stringify(result)).not.toContain("private error");
  }).pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
        Layer.provideMerge(
          layerEnvironment({
            getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
            settings: { ...DEFAULT_SERVER_SETTINGS, enableDeviceSupport: true },
            configure: () =>
              Effect.succeed({
                hosts: [],
                hostStatus: "failed" as const,
                hostStatusDetail: "private error",
                hostStatuses: {},
                devices: [],
                sessions: [],
                onboardingCompleted: true,
                agentAccessEnabled: false,
                hubBasePath: "/hub",
                revision: 1,
              }),
          }),
        ),
      ),
    ),
  ),
);

it.effect("explains a managed device refusal without exposing local settings paths", () =>
  Effect.gen(function* () {
    const result = yield* callSetting({ name: "enableAgentDeviceAccess", value: true });
    expect(result).toMatchObject({
      code: "capability_denied",
      message: "enableAgentDeviceAccess is managed by Example Corp and cannot be changed.",
    });
    expect(JSON.stringify(result)).not.toContain("private-path");
  }).pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
        Layer.provideMerge(
          layerEnvironment({
            getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
            configure: () =>
              Effect.fail(
                new DeviceOperationError({
                  operation: "configure",
                  reason: "settings_failed",
                  cause: new ServerSettingsError({
                    settingsPath: "private-path",
                    operation: "write-managed-setting",
                    managedSetting: "enableAgentDeviceAccess",
                    managedBy: "Example Corp",
                  }),
                }),
              ),
          }),
        ),
      ),
    ),
  ),
);

it.effect("reports saved device access even if the device service cannot start", () =>
  Effect.gen(function* () {
    const result = yield* callSetting({ name: "enableAgentDeviceAccess", value: true });
    expect(result).toMatchObject({
      code: "orchestration_error",
      message: expect.stringContaining("enableAgentDeviceAccess is true"),
    });
    expect(JSON.stringify(result)).not.toContain("private error");
  }).pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
        Layer.provideMerge(
          layerEnvironment({
            getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
            settings: {
              ...DEFAULT_SERVER_SETTINGS,
              enableDeviceSupport: true,
              enableAgentDeviceAccess: true,
            },
            configure: () =>
              Effect.fail(
                new DeviceOperationError({
                  operation: "configure",
                  reason: "command_failed",
                  cause: "private error",
                }),
              ),
          }),
        ),
      ),
    ),
  ),
);

it.effect("rejects malformed shortcuts, conditions and replacement targets before writing", () =>
  Effect.gen(function* () {
    const keys = yield* Keybindings.Keybindings;
    const before = yield* keys.getSnapshot;
    const valid = { key: "ctrl+alt+9", command: "terminal.toggle" };
    const broken = { ...valid, key: "ctrl+not+a+key+++" };
    for (const upsert of [broken, { ...valid, when: "bad && ||" }, { ...valid, replace: broken }]) {
      expect(yield* callSetting({ name: "keybindings", value: { upsert } })).toHaveProperty(
        "code",
        "invalid_request",
      );
    }
    expect(yield* keys.getSnapshot).toEqual(before);
  }).pipe(Effect.provide(withSettings())),
);

it.effect("leaves the calling thread available while device setup runs", () =>
  Effect.gen(function* () {
    const executor = yield* ThreadCommandExecutor.make;
    const result = yield* callSetting({ name: "enableDeviceSupport", value: true }).pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
          Layer.provideMerge(
            Layer.merge(
              layerEnvironment({
                getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
                configure: () =>
                  Effect.gen(function* () {
                    expect(yield* executor.activeKeys).not.toContain(threadId);
                    return yield* new DeviceOperationError({
                      operation: "configure",
                      reason: "command_failed",
                      cause: "stopped",
                    });
                  }),
              }),
              Layer.succeed(ThreadCommandExecutor.ThreadCommandExecutor, executor),
            ),
          ),
        ),
      ),
    );
    expect(result).toHaveProperty("code", "orchestration_error");
  }),
);
