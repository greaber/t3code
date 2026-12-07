import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { HttpClient } from "effect/http";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HostProcess from "@t3tools/shared/HostProcess";

import { makeComponentLogger } from "./DesktopObservability.ts";

const { logInfo, logWarning } = makeComponentLogger("desktop-t3-link");

export interface ResolvedT3LinkLaunch {
  readonly bin: string;
  readonly configPath: string;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

export function parseLocalHttpBindUrl(tomlText: string): string | null {
  for (const rawLine of tomlText.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    if (line.startsWith("[")) break;
    const match = /^local_http_bind\s*=\s*"([^"]+)"(?:\s*(?:#.*)?)?$/u.exec(line);
    if (!match) continue;
    const candidate = match[1]?.trim();
    if (!candidate) return null;
    const parsed = URL.parse(`http://${candidate}`);
    if (parsed === null || !LOOPBACK_HOSTS.has(parsed.hostname)) return null;
    const port = Number(parsed.port);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
    return parsed.origin;
  }
  return null;
}

export const resolveT3LinkClusterHubUrl = Effect.fn("desktop.t3Link.resolveClusterHubUrl")(
  function* (input: {
    readonly env: NodeJS.ProcessEnv;
    readonly homeDir: string;
    readonly readFileString?: (candidate: string) => Effect.Effect<string | null>;
  }) {
    const explicit = input.env.T3CODE_CLUSTER_HUB_URL?.trim();
    if (explicit && explicit.length > 0) return explicit;

    const path = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const readText =
      input.readFileString ??
      ((candidate: string) => fs.readFileString(candidate).pipe(Effect.orElseSucceed(() => null)));

    const configuredPath = input.env.T3CODE_LINK_CONFIG?.trim();
    const configPath =
      configuredPath && configuredPath.length > 0
        ? configuredPath
        : path.join(input.homeDir, ".t3-link", "node.toml");
    const contents = yield* readText(configPath);
    return contents === null ? null : parseLocalHttpBindUrl(contents);
  },
);

const isGatewayHealthy = Effect.fn("desktop.t3Link.isGatewayHealthy")(
  function* (baseUrl: string) {
    const httpClient = yield* HttpClient.HttpClient;
    const response = yield* httpClient
      .get(`${baseUrl}/_cluster/health`)
      .pipe(Effect.timeout(Duration.millis(400)));
    return response.status >= 200 && response.status < 300;
  },
  Effect.orElseSucceed(() => false),
);

export const resolveT3LinkLaunch = Effect.fn("desktop.t3Link.resolveLaunch")(function* (input: {
  readonly env: NodeJS.ProcessEnv;
  readonly homeDir: string;
  readonly platform?: NodeJS.Platform | undefined;
  readonly resourcesPath?: string | undefined;
  readonly exists?: (candidate: string) => Effect.Effect<boolean>;
}) {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const checkExists =
    input.exists ??
    ((candidate: string) => fs.exists(candidate).pipe(Effect.orElseSucceed(() => false)));

  const configuredPath = input.env.T3CODE_LINK_CONFIG?.trim();
  const configPath =
    configuredPath && configuredPath.length > 0
      ? configuredPath
      : path.join(input.homeDir, ".t3-link", "node.toml");
  if (!(yield* checkExists(configPath))) return null;

  const explicitBin = input.env.T3CODE_LINK_BIN?.trim();
  if (explicitBin && explicitBin.length > 0) {
    return (yield* checkExists(explicitBin)) ? { bin: explicitBin, configPath } : null;
  }

  const binaryName = input.platform === "win32" ? "t3-link.exe" : "t3-link";
  const candidates = [
    ...(input.resourcesPath ? [path.join(input.resourcesPath, binaryName)] : []),
    path.join(input.homeDir, ".local", "bin", binaryName),
    path.join(input.homeDir, ".t3-link", binaryName),
  ];
  for (const candidate of candidates) {
    if (yield* checkExists(candidate)) {
      return { bin: candidate, configPath };
    }
  }
  return null;
});

/**
 * Starts the local `t3-link node` sidecar when `~/.t3-link/node.toml` (or `T3CODE_LINK_CONFIG`)
 * and a `t3-link` binary are present; `ChildProcessSpawner` cleans it up when the app scope closes.
 */
export const startOptional = Effect.gen(function* () {
  const env = yield* HostProcess.Environment;
  const homeDir = yield* HostProcess.HomeDirectory;
  const platform = yield* HostProcess.Platform;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const launch = yield* resolveT3LinkLaunch({
    env,
    homeDir,
    platform,
    resourcesPath: (process as { readonly resourcesPath?: string }).resourcesPath,
  });
  if (launch === null) return;

  const existingGateway = yield* resolveT3LinkClusterHubUrl({ env, homeDir });
  if (existingGateway !== null && (yield* isGatewayHealthy(existingGateway))) {
    yield* logInfo("t3-link daemon already running; reusing existing gateway", {
      url: existingGateway,
    });
    return;
  }

  const handle = yield* spawner
    .spawn(
      ChildProcess.make(launch.bin, ["node", "--config", launch.configPath], {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
      }),
    )
    .pipe(
      Effect.catchCause((cause) =>
        logWarning("failed to spawn t3-link sidecar", {
          bin: launch.bin,
          cause: String(cause),
        }).pipe(Effect.as(null)),
      ),
    );
  if (handle !== null) {
    yield* logInfo("started t3-link sidecar", {
      pid: handle.pid,
      bin: launch.bin,
      configPath: launch.configPath,
    });
  }
});
