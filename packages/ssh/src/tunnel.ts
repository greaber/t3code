import {
  DESKTOP_UPDATE_IN_PROGRESS_MARKER_FILE,
  DESKTOP_UPDATE_IN_PROGRESS_TTL_MS,
} from "@t3tools/contracts";
import type {
  DesktopSshEnvironmentBootstrap,
  DesktopSshEnvironmentEnsureOptions,
  DesktopSshEnvironmentTarget,
} from "@t3tools/contracts";
import { waitForHttpReady as waitForHttpReadyShared } from "@t3tools/shared/httpReadiness";
import { cliReleaseDownloadBaseUrl } from "@t3tools/shared/cliRelease";
import {
  DATABASE_MIGRATION_PROGRESS_MESSAGE,
  DATABASE_MIGRATIONS_FINISHED_MESSAGE,
  DATABASE_MIGRATIONS_STARTED_MESSAGE,
} from "@t3tools/shared/databaseMigrationLog";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as NetService from "@t3tools/shared/Net";
import { extractJsonObject, fromLenientJson } from "@t3tools/shared/schemaJson";
import { satisfiesSemverRange } from "@t3tools/shared/semver";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Deferred from "effect/Deferred";
import * as Hex from "effect/encoding/Hex";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Random from "effect/Random";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { HttpClient } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as SshAuth from "./auth.ts";
import { socketFailureMessage, socketProxy } from "./sshConnect.ts";
import {
  baseSshArgs,
  buildSshHostSpecEffect,
  type SshConnectionOptions,
  controlMasterArgs,
  findLiveControlPath,
  getLastNonEmptyOutputLine,
  remoteStateKey,
  resolveSshCommand,
  resolveSshTarget,
  runSshCommand,
  shellSingleQuote,
  sshTargetLogFields,
  targetConnectionKey,
} from "./command.ts";
import {
  SshCommandError,
  SshHttpBridgeError,
  SshInvalidTargetError,
  SshLaunchError,
  SshPairingError,
  SshPasswordPromptError,
  SshReadinessError,
} from "./errors.ts";

const DEFAULT_REMOTE_PORT = 3773;
const REMOTE_PORT_SCAN_WINDOW = 200;
const SSH_READY_TIMEOUT_MS = 20_000;
const SSH_READY_PROBE_TIMEOUT_MS = 1_000;
// A forwarded HTTP probe crosses the client WAN; local server probes do not.
const SSH_TUNNEL_READY_PROBE_TIMEOUT_MS = 8_000;
// Start racing a make-before-break replacement after 4 s of silence; a slow-but-alive
// tunnel still stays active and can win the race if it answers first.
const SSH_TUNNEL_REUSE_READY_TIMEOUT_MS = 4_000;
const TUNNEL_SHUTDOWN_TIMEOUT_MS = 2_000;
const TUNNEL_STDERR_TAIL_CHARS = 16_384;
const REMOTE_READY_TIMEOUT_MS = 60_000;
const REMOTE_MIGRATION_GRACE_MS = 120_000;
const REMOTE_LAUNCH_BASE_TIMEOUT_MS = 90_000;
// Matches the node-script launch command's ssh run without the launch lock wait.
const SSH_TUNNEL_CONNECT_TIMEOUT_MS = REMOTE_LAUNCH_BASE_TIMEOUT_MS;
const SSH_TUNNEL_FORWARD_PROBE_INTERVAL_MS = 100;
// Control commands only talk to the local master.
const SSH_CONTROL_COMMAND_TIMEOUT_MS = 10_000;
// `ssh -O exit` needs a destination, though it only talks to the socket.
const STALE_CONTROL_TARGET: DesktopSshEnvironmentTarget = {
  alias: "t3-stale-control",
  hostname: "t3-stale-control",
  username: null,
  port: null,
};
// ssh binds the control socket at its path plus ".XXXXXXXXXXXXXXXX" before renaming it,
// and macOS allows 104 bytes for a socket path, including the terminating NUL.
const SSH_CONTROL_PATH_MAX_BYTES = 103 - 17;
// Cold archive launches download ~70 MB, which can take an hour on a slow link. Downloads fail
// only when they stall; the generous launch deadline only ends one stuck elsewhere, and ssh
// keepalives end one whose connection dies. Another launch waits this long for a concurrent install.
const REMOTE_ARCHIVE_STALL_BYTES_PER_SECOND = 1024;
const REMOTE_ARCHIVE_STALL_SECONDS = 60;
const REMOTE_ARCHIVE_LOCK_WAIT_SECONDS = 360;
const REMOTE_ARCHIVE_LAUNCH_TIMEOUT_MS = 2 * 60 * 60 * 1000;
const REMOTE_ARCHIVE_PAIRING_TIMEOUT_MS = 900_000;
// An update restart must not reconnect to a server that is still shutting down.
const REMOTE_STOP_WAIT_SECONDS = 60;
const REMOTE_REUSE_READY_TIMEOUT_MS = 2_000;
const REMOTE_PID_EXIT_WAIT_MS = 2_000;
// The server answers HTTP before it writes server-runtime.json, which is how
// a launch for another alias finds it.
const REMOTE_RUNTIME_RECORD_WAIT_SECONDS = 10;
// The desktop update wait runs under the home lock. Its last poll and the
// adoption after it each add a reuse probe, and the poll adds one sleep.
const REMOTE_UPDATE_WAIT_MS =
  DESKTOP_UPDATE_IN_PROGRESS_TTL_MS +
  2 * (REMOTE_REUSE_READY_TIMEOUT_MS + SSH_READY_PROBE_TIMEOUT_MS) +
  1_000;
// A launch waits this long for a server that holds the home to answer; its
// last poll adds a reuse probe.
const REMOTE_OWNER_WAIT_MS =
  REMOTE_READY_TIMEOUT_MS + REMOTE_REUSE_READY_TIMEOUT_MS + SSH_READY_PROBE_TIMEOUT_MS;
// A launch holds the home lock through up to two reuse probes, readiness, migration grace,
// two server exit waits, the runtime record wait, the update wait, and the owner
// wait; each probe may overrun its deadline by one request.
const REMOTE_LAUNCH_LOCK_WAIT_SECONDS = Math.ceil(
  (REMOTE_READY_TIMEOUT_MS +
    REMOTE_MIGRATION_GRACE_MS +
    2 * REMOTE_REUSE_READY_TIMEOUT_MS +
    2 * REMOTE_PID_EXIT_WAIT_MS +
    REMOTE_RUNTIME_RECORD_WAIT_SECONDS * 1000 +
    5 * SSH_READY_PROBE_TIMEOUT_MS +
    REMOTE_UPDATE_WAIT_MS +
    REMOTE_OWNER_WAIT_MS) /
    1000,
);
const REMOTE_LAUNCH_TIMEOUT_MS =
  REMOTE_LAUNCH_LOCK_WAIT_SECONDS * 1000 +
  REMOTE_UPDATE_WAIT_MS +
  REMOTE_OWNER_WAIT_MS +
  REMOTE_MIGRATION_GRACE_MS +
  REMOTE_LAUNCH_BASE_TIMEOUT_MS;

export interface RemoteT3RunnerOptions {
  readonly nodeScriptPath?: string | null;
  readonly nodeEngineRange?: string | null;
  readonly archiveVersion?: string | null;
  readonly releaseBaseUrl?: string | null;
}

export interface SshEnvironmentManagerOptions {
  readonly resolveCliRunner?: Effect.Effect<RemoteT3RunnerOptions>;
  /**
   * Where the app keeps its SSH control sockets, so each tunnel's commands share
   * one connection. Without it, every command opens its own connection.
   */
  readonly controlSocketDirectory?: string;
  readonly socketHelper?: string;
  // Identifies this install to the remote across edits of a connection; null when unknown.
  readonly resolveLauncherId?: Effect.Effect<string | null>;
}

interface SshTunnelEntry {
  readonly key: string;
  readonly target: DesktopSshEnvironmentTarget;
  readonly remotePort: number;
  readonly remoteServerKind: "external" | "managed" | null;
  readonly localPort: number;
  readonly httpBaseUrl: string;
  readonly wsBaseUrl: string;
  /** The control master the tunnel's forward runs in, when there is one. */
  readonly controlPath: string | null;
  readonly process: ChildProcessSpawner.ChildProcessHandle;
  readonly scope: Scope.Closeable;
}

type SshEnvironmentEffectContext =
  | ChildProcessSpawner.ChildProcessSpawner
  | Digest.Digest
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | Path.Path
  | HttpClient.HttpClient
  | NetService.NetService
  | SshAuth.SshPasswordPrompt;

type SshEnvironmentEffectError =
  | SshCommandError
  | SshInvalidTargetError
  | SshLaunchError
  | SshPairingError
  | SshReadinessError
  | SshPasswordPromptError
  | NetService.NetError;

function isNodeScriptRunner(runner: RemoteT3RunnerOptions | undefined): boolean {
  return Boolean(runner?.nodeScriptPath?.trim());
}

function sshRunnerLogFields(runner: RemoteT3RunnerOptions | undefined) {
  if (runner?.nodeScriptPath?.trim()) {
    return { runner: "node-script", nodeScriptPath: runner.nodeScriptPath.trim() };
  }
  if (runner?.archiveVersion?.trim()) {
    return { runner: "archive", archiveVersion: runner.archiveVersion.trim() };
  }
  return { runner: "archive" };
}

interface SshAuthOperationInput<T> {
  readonly key: string;
  readonly target: DesktopSshEnvironmentTarget;
  readonly operation: (
    authOptions: SshAuth.SshAuthOptions,
  ) => Effect.Effect<T, SshEnvironmentEffectError, SshEnvironmentEffectContext>;
}

interface SshAuthAttemptInput<T> extends SshAuthOperationInput<T> {
  readonly promptCount: number;
  readonly authSecret: string | null;
}

export interface SshEnvironmentManagerShape {
  readonly ensureEnvironment: (
    target: DesktopSshEnvironmentTarget,
    options?: DesktopSshEnvironmentEnsureOptions,
  ) => Effect.Effect<
    DesktopSshEnvironmentBootstrap,
    SshEnvironmentEffectError,
    SshEnvironmentEffectContext
  >;
  readonly finishTunnelClaim: (claim: string, retain: boolean) => Effect.Effect<void>;
  readonly disconnectEnvironment: (
    target: DesktopSshEnvironmentTarget,
  ) => Effect.Effect<void, SshEnvironmentEffectError, SshEnvironmentEffectContext>;
  /** Closes every tunnel, as the manager's scope finalizer does. */
  readonly closeAllTunnels: Effect.Effect<void>;
}

const RemoteLaunchResult = Schema.Struct({
  remotePort: Schema.Number,
  serverKind: Schema.optional(Schema.Literals(["external", "managed"])),
});

const RemotePairingResult = Schema.Struct({
  credential: Schema.String,
});

const decodeRemoteLaunchResult = Schema.decodeEffect(fromLenientJson(RemoteLaunchResult));
const decodeRemotePairingResult = Schema.decodeEffect(fromLenientJson(RemotePairingResult));

const decodeRemoteJsonOutput = <A, E>(
  stdout: string,
  decode: (input: string) => Effect.Effect<A, E>,
): Effect.Effect<A, E> =>
  decode(stdout).pipe(
    Effect.catch((error) =>
      Effect.gen(function* () {
        const jsonObject = extractJsonObject(stdout);
        if (jsonObject === stdout.trim()) {
          return yield* Effect.fail(error);
        }
        const exit = yield* Effect.exit(decode(jsonObject));
        if (Exit.isSuccess(exit)) {
          return exit.value;
        }
        return yield* Effect.fail(error);
      }),
    ),
  );

const decodeRemoteLaunchOutput = (stdout: string) =>
  decodeRemoteJsonOutput(stdout, decodeRemoteLaunchResult);

const decodeRemotePairingOutput = (stdout: string) =>
  decodeRemoteJsonOutput(stdout, decodeRemotePairingResult);

const remoteNodeEngineCheckMain = function remoteNodeEngineCheckMain() {
  const range = process.argv[2] || "";
  const rawVersion =
    process.versions && process.versions.node ? process.versions.node : process.version;

  if (!satisfiesSemverRange(rawVersion, range)) {
    process.stderr.write(
      "Remote node " + rawVersion + " does not satisfy required range " + range + ".\n",
    );
    process.exit(1);
  }
};

function buildRemoteNodeEngineCheckScript(): string {
  return `${satisfiesSemverRange.toString()}
(${remoteNodeEngineCheckMain.toString()})();`;
}

function normalizeSshErrorMessage(stderr: string, fallbackMessage: string): string {
  const cleaned = stderr.trim();
  return cleaned.length > 0 ? cleaned : fallbackMessage;
}

const isSshCommandError = Schema.is(SshCommandError);

// ssh reports these when it cannot create or use the control socket itself.
function isControlSocketFailure(error: unknown): boolean {
  return (
    isSshCommandError(error) &&
    /control ?socket|unix_listener|controlpath|mux_client|muxserver/iu.test(error.stderr)
  );
}

function stripTrailingNewlines(value: string): string {
  return value.replace(/\n+$/u, "");
}

function applyScriptPlaceholders(
  template: string,
  replacements: Readonly<Record<string, string>>,
): string {
  let result = template;
  for (const [token, value] of Object.entries(replacements)) {
    // A replacer function keeps `$$` and other `$` patterns in the value literal.
    result = result.replaceAll(`@@${token}@@`, () => value);
  }
  return result;
}

const REMOTE_PICK_PORT_SCRIPT = `const fs = require("node:fs");
const net = require("node:net");
const filePath = process.argv[2] ?? "";
const defaultPort = Number.parseInt(process.argv[3] ?? "", 10);
const scanWindow = Number.parseInt(process.argv[4] ?? "", 10);
const raw = fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8").trim() : "";
const preferred = Number.parseInt(raw, 10);
const start = Number.isInteger(preferred) ? preferred : defaultPort;
const end = start + scanWindow;

function canBind(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.unref();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => {
      server.close((error) => resolve(!error));
    });
  });
}

// macOS lets the bind above succeed while another process listens on
// *:<port>, so also skip any port that already answers on loopback.
function answersOnLoopback(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: "127.0.0.1" });
    socket.setTimeout(1000);
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("timeout", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

(async () => {
  for (let port = start; port < end; port += 1) {
    const available = (await canBind(port)) && !(await answersOnLoopback(port));
    if (available) {
      process.stdout.write(String(port));
      return;
    }
  }
  process.exit(1);
})().catch(() => process.exit(1));
`;

const REMOTE_WAIT_READY_SCRIPT = `const http = require("node:http");
const port = Number.parseInt(process.argv[2] ?? "", 10);
const timeoutMs = Number.parseInt(process.argv[3] ?? "", 10);
const probeTimeoutMs = Number.parseInt(process.argv[4] ?? "", 10);
if (!Number.isInteger(port) || !Number.isInteger(timeoutMs) || !Number.isInteger(probeTimeoutMs)) {
  process.exit(1);
}
const deadline = performance.now() + timeoutMs;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function probe(budgetMs) {
  return new Promise((resolve) => {
    const finish = (result) => {
      clearTimeout(timer);
      resolve(result);
    };
    const request = http.get({ hostname: "127.0.0.1", port, path: "/" }, (response) => {
      response.once("end", () => {
        finish(response.statusCode >= 200 && response.statusCode < 300 ? "ready" : "not-ready");
      });
      response.once("close", () => finish("not-ready"));
      response.resume();
    });
    const timer = setTimeout(() => {
      request.destroy();
      finish("not-ready");
    }, budgetMs);
    request.once("error", (error) => finish(error?.code === "ECONNREFUSED" ? "refused" : "not-ready"));
  });
}

(async () => {
  let refusedOnly = true;
  for (let remaining = timeoutMs; remaining > 0; remaining = deadline - performance.now()) {
    const result = await probe(Math.min(probeTimeoutMs, remaining));
    if (result === "ready") {
      process.exit(0);
    }
    refusedOnly &&= result === "refused";
    const retryDelay = Math.min(100, deadline - performance.now());
    if (retryDelay <= 0) break;
    await sleep(retryDelay);
  }
  process.exit(refusedOnly ? 2 : 1);
})().catch(() => process.exit(1));
`;

const REMOTE_NODE_ENV_SCRIPT = `prepend_path_if_dir() {
  if [ -d "$1" ]; then
    case ":$PATH:" in
      *":$1:"*) ;;
      *) PATH="$1:$PATH" ;;
    esac
  fi
}

remote_node_satisfies_engine() {
  T3_NODE_ENGINE_RANGE=@@T3_NODE_ENGINE_RANGE@@
  if [ -z "$T3_NODE_ENGINE_RANGE" ]; then
    return 0
  fi
  node - "$T3_NODE_ENGINE_RANGE" <<'NODE'
@@T3_NODE_ENGINE_CHECK_SCRIPT@@
NODE
}

ensure_remote_node_path() {
  if command -v node >/dev/null 2>&1 && remote_node_satisfies_engine >/dev/null 2>&1; then
    return 0
  fi

  prepend_path_if_dir "$HOME/.local/bin"
  prepend_path_if_dir "$HOME/bin"
  prepend_path_if_dir "/opt/homebrew/bin"
  prepend_path_if_dir "/home/linuxbrew/.linuxbrew/bin"
  prepend_path_if_dir "/usr/local/bin"
  prepend_path_if_dir "/usr/bin"
  prepend_path_if_dir "/bin"

  if [ -z "\${VOLTA_HOME:-}" ]; then
    VOLTA_HOME="$HOME/.volta"
  fi
  export VOLTA_HOME
  prepend_path_if_dir "$VOLTA_HOME/bin"

  prepend_path_if_dir "$HOME/.asdf/shims"
  prepend_path_if_dir "$HOME/.asdf/bin"
  if [ ! -x "$HOME/.asdf/shims/node" ] && [ -s "$HOME/.asdf/asdf.sh" ]; then
    # shellcheck disable=SC1090
    . "$HOME/.asdf/asdf.sh"
  fi

  prepend_path_if_dir "$HOME/.local/share/mise/shims"
  prepend_path_if_dir "$HOME/.mise/shims"
  if ! command -v node >/dev/null 2>&1 && command -v mise >/dev/null 2>&1; then
    eval "$(mise activate sh)" >/dev/null 2>&1 || true
  fi

  if [ -z "\${FNM_DIR:-}" ]; then
    FNM_DIR="$HOME/.local/share/fnm"
  fi
  export FNM_DIR
  prepend_path_if_dir "$FNM_DIR"
  prepend_path_if_dir "$HOME/.fnm"
  if ! command -v node >/dev/null 2>&1 && command -v fnm >/dev/null 2>&1; then
    eval "$(fnm env --shell bash)" >/dev/null 2>&1 || true
    fnm use --silent-if-unchanged >/dev/null 2>&1 || fnm use default >/dev/null 2>&1 || true
  fi

  prepend_path_if_dir "$HOME/.nodenv/bin"
  prepend_path_if_dir "$HOME/.nodenv/shims"
  if ! command -v node >/dev/null 2>&1 && command -v nodenv >/dev/null 2>&1; then
    eval "$(nodenv init -)" >/dev/null 2>&1 || true
  fi

  if [ -z "\${NVM_DIR:-}" ]; then
    NVM_DIR="$HOME/.nvm"
  fi
  export NVM_DIR

  if [ -s "$NVM_DIR/nvm.sh" ]; then
    # shellcheck disable=SC1090
    . "$NVM_DIR/nvm.sh"
    if ! command -v node >/dev/null 2>&1 && command -v nvm >/dev/null 2>&1; then
      nvm use --silent default >/dev/null 2>&1 || nvm use --silent node >/dev/null 2>&1 || nvm use --silent --lts >/dev/null 2>&1 || true
    fi
  fi

  if ! command -v node >/dev/null 2>&1 && [ -d "$NVM_DIR/versions/node" ]; then
    for T3_NODE_BIN in "$NVM_DIR"/versions/node/*/bin; do
      if [ -x "$T3_NODE_BIN/node" ]; then
        PATH="$T3_NODE_BIN:$PATH"
        export PATH
      fi
    done
  fi

  command -v node >/dev/null 2>&1 && remote_node_satisfies_engine
}
`;

const REMOTE_LOCK_SCRIPT = `t3_claim_guard() {
  if command -v flock >/dev/null 2>&1; then
    flock -n 9
  elif command -v perl >/dev/null 2>&1; then
    # macOS ships Perl but no flock command.
    perl -MFcntl=:flock -e 'flock(STDOUT, LOCK_EX | LOCK_NB) or do {
      exit 1 if $!{EWOULDBLOCK};
      die "Failed to lock $ARGV[0]: $!\\n";
    }' "$1" >&9
  else
    T3_GUARDED=0
  fi
}
T3_LOCK_HELD=0
T3_BREAK_HELD=0
t3_remove_pid() {
  if [ "$T3_GUARDED" = 1 ]; then
    rm -f "$1"
  else
    # A waiter with a different PATH may have flock. Keep it from
    # reclaiming this PID while an unguarded unlink is pending.
    : >> "$1.releasing.$2"
    rm -f "$1"
    rm -f "$1.releasing.$2"
  fi
}
t3_release_break() {
  if [ "$T3_BREAK_HELD" = 1 ]; then
    T3_BREAK_HELD=0
    rm -f "$1.break"
  fi
}
t3_release_lock() {
  if [ "$T3_LOCK_HELD" = 1 ] && [ "$(cat "$1" 2>/dev/null || true)" = "$$" ]; then
    t3_remove_pid "$1" "$$"
  fi
  T3_LOCK_HELD=0
  t3_release_break "$1"
  exec 9>&-
}
t3_own_lock() {
  T3_LOCK_HELD=1
  # Without flock an abandoned .break cannot be reclaimed. Only use it
  # during acquisition so an interrupted startup leaves a recoverable PID.
  if [ "$T3_GUARDED" = 0 ]; then t3_release_break "$1"; fi
}
t3_pid_alive() {
  case "$1" in "" | 0* | *[!0-9]*) return 1 ;; esac
  kill -0 "$1" 2>/dev/null
}
t3_acquire_lock() {
  # Keep the guard inode in place. Even if the shell dies mid-release, its
  # rm inherits fd 9 and excludes the next owner until the unlink completes.
  exec 9>>"$1.guard"
  T3_GUARDED=1
  T3_LOCK_WAITED=0
  T3_LOCK_UNOWNED=0
  T3_BREAK_UNOWNED=0
  T3_WRITE_FAILURES=0
  while true; do
    T3_RC=0
    T3_WAIT_PATH="$1"
    t3_claim_guard "$1" || T3_RC=$?
    if [ "$T3_RC" -gt 1 ]; then exit 1; fi
    # Older launchers serialize stale removal only on .break. Claim it
    # before reading the PID, or leave an abandoned marker in place.
    if [ "$T3_RC" = 0 ] && [ "$T3_BREAK_HELD" = 0 ]; then
      if (umask 077; set -C; { printf '%s\\n' "$$" || { rm -f "$1.break"; exit 3; }; } >"$1.break") 2>/dev/null; then
        T3_BREAK_HELD=1
      elif [ "$?" = 3 ] || ! T3_BREAK_OWNER="$(cat "$1.break" 2>/dev/null)"; then
        T3_RC=3
        T3_WRITE_PATH="$1.break"
      elif [ -z "$T3_BREAK_OWNER" ]; then
        T3_BREAK_UNOWNED=$((T3_BREAK_UNOWNED + 1))
        if [ "$T3_BREAK_UNOWNED" -lt 5 ]; then T3_RC=1; fi
      else
        T3_BREAK_UNOWNED=0
        if t3_pid_alive "$T3_BREAK_OWNER"; then
          T3_WAIT_PATH="$1.break"
          T3_RC=1
        fi
      fi
    fi
    if [ "$T3_RC" = 0 ]; then
      if [ "$T3_GUARDED" = 0 ] && [ "$T3_BREAK_HELD" = 0 ]; then
        printf 'Cannot safely recover %s.break. If no %s is running, remove %s.break and retry.\\n' "$1" "$4" "$1" >&2
        exit 1
      fi
      T3_UNSAFE=0
      if [ -d "$1" ] && [ ! -L "$1" ] && [ "$4" = installation ]; then
        # Older installers rename pid.tmp to pid and never take the guard.
        T3_ENTRY=
        if [ -e "$1/pid" ]; then T3_ENTRY=pid
        elif [ -e "$1/pid.tmp" ]; then T3_ENTRY=pid.tmp
        fi
        T3_OWNER=
        T3_STALE=0
        if [ -n "$T3_ENTRY" ] && { [ ! -f "$1/$T3_ENTRY" ] ||
          ! T3_OWNER="$(cat "$1/$T3_ENTRY" 2>/dev/null)" || t3_pid_alive "$T3_OWNER"; }; then
          T3_LOCK_UNOWNED=0
        elif [ "$T3_ENTRY" != pid ]; then
          T3_LOCK_UNOWNED=$((T3_LOCK_UNOWNED + 1))
          if [ "$T3_LOCK_UNOWNED" -ge 5 ]; then T3_STALE=1; fi
        else
          T3_LOCK_UNOWNED=0
          case "$T3_OWNER" in "" | 0* | *[!0-9]*) ;; *) T3_STALE=1 ;; esac
        fi
        if [ "$T3_STALE" = 1 ]; then
          if [ "$T3_GUARDED" = 0 ]; then
            T3_UNSAFE=1
          else
            # Pin the directory across the reread and unlink. A replacement
            # directory keeps its own pid, and rmdir refuses a late publication.
            (
              cd "$1" 2>/dev/null || exit 0
              if [ "$T3_ENTRY" != pid ] && [ -e pid ]; then exit 0; fi
              if [ -f "$T3_ENTRY" ] && T3_CURRENT_OWNER="$(cat "$T3_ENTRY" 2>/dev/null)" &&
                [ "$T3_CURRENT_OWNER" = "$T3_OWNER" ] && ! t3_pid_alive "$T3_CURRENT_OWNER"; then
                rm -f "$T3_ENTRY"
              fi
              if [ . -ef "$1" ]; then rmdir "$1" 2>/dev/null || true; fi
            )
          fi
        fi
      elif [ -f "$1" ] && T3_OWNER="$(cat "$1" 2>/dev/null)"; then
        if [ -z "$T3_OWNER" ]; then
          T3_LOCK_UNOWNED=$((T3_LOCK_UNOWNED + 1))
        else
          T3_LOCK_UNOWNED=0
        fi
        if { [ -n "$T3_OWNER" ] || [ "$T3_LOCK_UNOWNED" -ge 5 ]; } && ! t3_pid_alive "$T3_OWNER"; then
          case "$T3_OWNER" in *[!0-9]*) T3_UNSAFE=1 ;; esac
          if [ -e "$1.releasing.$T3_OWNER" ]; then T3_UNSAFE=1; fi
          if ! T3_CURRENT_OWNER="$(cat "$1" 2>/dev/null)" || [ "$T3_CURRENT_OWNER" != "$T3_OWNER" ]; then
            T3_UNSAFE=0
          elif [ "$T3_UNSAFE" = 0 ] && [ "$4" = installation ]; then
            # Old installers can replace the file without taking either guard.
            # Update the opened inode only. Trailing newlines cover a longer old PID.
            if [ ! -L "$1" ] && (
              [ "$(cat "$1" 2>/dev/null)" = "$T3_OWNER" ] || exit 1
              printf '%s\\n\\n\\n\\n\\n\\n\\n\\n\\n\\n' "$$" >&8 || exit 3
            ) 8<>"$1"; then
              if [ "$(cat "$1" 2>/dev/null)" = "$$" ]; then
                t3_own_lock "$1"
                return 0
              fi
            elif [ "$?" = 3 ]; then
              T3_RC=3
              T3_WRITE_PATH="$1"
            fi
          elif [ "$T3_UNSAFE" = 0 ]; then
            t3_remove_pid "$1" "$T3_OWNER"
          fi
        fi
      else
        T3_LOCK_UNOWNED=0
      fi
      if [ "$T3_UNSAFE" = 1 ]; then
        printf 'Cannot safely recover %s. If no %s is running, remove %s and retry.\\n' "$1" "$4" "$1" >&2
        exit 1
      fi
      # Desktop also claims the PID file with exclusive create.
      if [ ! -e "$1" ]; then
        if (umask 077; set -C; { printf '%s\\n' "$$" || exit 3; } >"$1") 2>/dev/null; then
          t3_own_lock "$1"
          return 0
        elif [ "$?" = 3 ]; then
          if [ "$T3_GUARDED" = 0 ]; then
            printf 'Failed to write lock %s. If no %s is running, remove %s and retry.\\n' "$1" "$4" "$1" >&2
            exit 1
          fi
          rm -f "$1"
          T3_RC=3
        elif [ ! -e "$1" ]; then
          T3_RC=3
        fi
        T3_WRITE_PATH="$1"
      fi
    fi
    if [ "$T3_GUARDED" = 0 ]; then t3_release_break "$1"; fi
    if [ "$T3_RC" = 3 ]; then
      T3_WRITE_FAILURES=$((T3_WRITE_FAILURES + 1))
      if [ "$T3_WRITE_FAILURES" -gt 5 ] || [ "$T3_LOCK_WAITED" -ge "$2" ]; then
        printf 'Failed to write lock %s.\\n' "$T3_WRITE_PATH" >&2
        exit 1
      fi
    else
      T3_WRITE_FAILURES=0
    fi
    if [ "$T3_LOCK_WAITED" -ge "$2" ]; then break; fi
    sleep 1
    T3_LOCK_WAITED=$((T3_LOCK_WAITED + 1))
  done
  printf 'Another %s %s has held %s for too long.\\n' "$3" "$4" "$T3_WAIT_PATH" >&2
  exit 1
}`;

const REMOTE_RUNNER_SCRIPT = `#!/bin/sh
set -eu
@@T3_NODE_ENV_SCRIPT@@
T3_NODE_SCRIPT_PATH=@@T3_NODE_SCRIPT_PATH@@
if [ -n "$T3_NODE_SCRIPT_PATH" ]; then
  # Dev mode: a source checkout on the remote. This is the only path that
  # needs Node, so Node discovery runs here and nowhere else.
  ensure_remote_node_path || true
  if ! command -v node >/dev/null 2>&1; then
    printf 'Remote host is missing node on PATH. Install Node or configure a supported version manager for non-interactive shells.\\n' >&2
    exit 1
  fi
  exec node "$T3_NODE_SCRIPT_PATH" "$@"
fi
T3_ARCHIVE_VERSION=@@T3_ARCHIVE_VERSION@@
if [ -z "$T3_ARCHIVE_VERSION" ]; then
  printf 'No t3 release version was provided for the remote runtime.\\n' >&2
  exit 1
fi
T3_SYSTEM_EXECUTABLE="$(command -v t3 2>/dev/null || true)"
# A partial install can still run the launcher probes. For anything else, prove
# the whole CLI loads before preferring it to a working release archive.
t3_system_version() {
  case "\${1:-}:\${2:-}" in
    __ssh-helper:runtime-port|__ssh-helper:wait-ready)
      T3_SSH_VERSION_QUERY=1 "$T3_SYSTEM_EXECUTABLE" --version ;;
    *) "$T3_SYSTEM_EXECUTABLE" --version ;;
  esac
}
if [ -n "$T3_SYSTEM_EXECUTABLE" ] && T3_SYSTEM_VERSION="$(t3_system_version "$@" 2>/dev/null)" && [ "$T3_SYSTEM_VERSION" = "t3 v$T3_ARCHIVE_VERSION" ]; then
  # A matching host-provided runtime supports platforms such as musl Linux,
  # where the portable release archive cannot run.
  if [ "\${T3_RUNNER_PREPARE_ONLY:-}" = "1" ]; then exit 0; fi
  exec "$T3_SYSTEM_EXECUTABLE" "$@"
fi
# Self-contained release archive: no Node, npm, or compiler on the remote.
# Unpacked into the pinned-runtime layout so \`t3 service install\` reuses it.
T3_RELEASE_BASE_URL=@@T3_RELEASE_BASE_URL@@
T3_RUNTIME_DIR="$HOME/.t3/runtime/versions/$T3_ARCHIVE_VERSION"
t3_runtime_ready() {
  [ -x "$T3_RUNTIME_DIR/t3" ] && [ "$(cat "$T3_RUNTIME_DIR/.install-complete" 2>/dev/null)" = "$T3_ARCHIVE_VERSION" ]
}
if t3_runtime_ready; then
  if [ "\${T3_RUNNER_PREPARE_ONLY:-}" = "1" ]; then exit 0; fi
  exec "$T3_RUNTIME_DIR/t3" "$@"
fi
mkdir -p "$HOME/.t3/runtime/versions"
T3_LOCK="$HOME/.t3/runtime/versions/.$T3_ARCHIVE_VERSION.install.lock"
T3_STAGING=
${REMOTE_LOCK_SCRIPT}
t3_cleanup_install() {
  if [ -n "$T3_STAGING" ]; then rm -rf "$T3_STAGING"; fi
  t3_release_lock "$T3_LOCK"
}
trap t3_cleanup_install EXIT
trap 'exit 1' HUP INT PIPE TERM
t3_acquire_lock "$T3_LOCK" @@T3_ARCHIVE_LOCK_WAIT_SECONDS@@ "t3 $T3_ARCHIVE_VERSION" installation
if ! t3_runtime_ready; then
  # Keep aligned with CLI_ARCHIVE_PLATFORM_KEYS in packages/shared/src/cliRelease.ts.
  case "$(uname -s) $(uname -m)" in
    "Darwin arm64") T3_PLATFORM_KEY="darwin-arm64" ;;
    "Linux arm64" | "Linux aarch64") T3_PLATFORM_KEY="linux-arm64" ;;
    "Linux x86_64" | "Linux amd64") T3_PLATFORM_KEY="linux-x64" ;;
    *) printf 'Remote host %s has no t3 release archive.\\n' "$(uname -s) $(uname -m)" >&2; exit 1 ;;
  esac
  T3_ARCHIVE="t3-$T3_ARCHIVE_VERSION-$T3_PLATFORM_KEY.tar.gz"
  if ! command -v tar >/dev/null 2>&1; then
    printf 'Remote host needs tar to unpack %s. Install tar on it and try again.\\n' "$T3_ARCHIVE" >&2
    exit 1
  fi
  T3_STAGING="$(mktemp -d "$HOME/.t3/runtime/versions/.staging-XXXXXX")"
  t3_fetch() {
    if command -v curl >/dev/null 2>&1; then curl -fsSL --connect-timeout 30 --speed-limit @@T3_ARCHIVE_STALL_BYTES_PER_SECOND@@ --speed-time @@T3_ARCHIVE_STALL_SECONDS@@ "$1" -o "$2"
    elif command -v wget >/dev/null 2>&1; then wget -q --timeout=@@T3_ARCHIVE_STALL_SECONDS@@ --tries=1 "$1" -O "$2"
    else printf 'Remote host needs curl or wget to download %s.\\n' "$T3_ARCHIVE" >&2; exit 1
    fi || {
      printf 'Could not download t3 %s from %s. If this host cannot reach it, install t3 %s on it with https://raw.githubusercontent.com/greaber/t3code/v%s/scripts/install.sh (T3CODE_VERSION=%s; T3CODE_RELEASE_BASE_URL selects a mirror).\\n' "$T3_ARCHIVE_VERSION" "$1" "$T3_ARCHIVE_VERSION" "$T3_ARCHIVE_VERSION" "$T3_ARCHIVE_VERSION" >&2
      exit 1
    }
  }
  t3_fetch "$T3_RELEASE_BASE_URL/v$T3_ARCHIVE_VERSION/SHA256SUMS" "$T3_STAGING/SHA256SUMS"
  t3_fetch "$T3_RELEASE_BASE_URL/v$T3_ARCHIVE_VERSION/$T3_ARCHIVE" "$T3_STAGING/$T3_ARCHIVE"
  T3_EXPECTED="$(grep " \\*\\{0,1\\}$T3_ARCHIVE$" "$T3_STAGING/SHA256SUMS" | cut -d' ' -f1)"
  if command -v sha256sum >/dev/null 2>&1; then
    T3_ACTUAL="$(sha256sum < "$T3_STAGING/$T3_ARCHIVE" | cut -d' ' -f1)"
  else
    T3_ACTUAL="$(shasum -a 256 < "$T3_STAGING/$T3_ARCHIVE" | cut -d' ' -f1)"
  fi
  if [ -z "$T3_EXPECTED" ] || [ "$T3_ACTUAL" != "$T3_EXPECTED" ]; then
    printf 'Checksum mismatch for %s.\\n' "$T3_ARCHIVE" >&2; exit 1
  fi
  if ! T3_TAR_ERROR="$(tar -xzf "$T3_STAGING/$T3_ARCHIVE" -C "$T3_STAGING" --strip-components=1 2>&1)"; then
    # Some tars (BusyBox) gunzip internally, so gzip is only blamed once extraction fails.
    if command -v gzip >/dev/null 2>&1; then printf '%s\\n' "$T3_TAR_ERROR" >&2
    else printf 'Remote host needs gzip to unpack %s. Install gzip on it and try again.\\n' "$T3_ARCHIVE" >&2
    fi
    exit 1
  fi
  rm -f "$T3_STAGING/$T3_ARCHIVE" "$T3_STAGING/SHA256SUMS"
  # Prove the binary runs here (libc, arch) before marking it ready, or every
  # later launch would exec a broken install instead of retrying.
  if ! "$T3_STAGING/t3" --version >/dev/null 2>&1; then
    printf 'The t3 %s executable does not run on this host.\\n' "$T3_ARCHIVE_VERSION" >&2; exit 1
  fi
  printf '%s\\n' "$T3_ARCHIVE_VERSION" > "$T3_STAGING/.install-complete"
  rm -rf "$T3_RUNTIME_DIR"
  mv "$T3_STAGING" "$T3_RUNTIME_DIR"
fi
t3_release_lock "$T3_LOCK"
trap - EXIT HUP INT PIPE TERM
# A launch only needs the runtime installed; starting t3 takes a second on a busy host.
if [ "\${T3_RUNNER_PREPARE_ONLY:-}" = "1" ]; then
  exit 0
fi
exec "$T3_RUNTIME_DIR/t3" "$@"
`;

// kill -0 also passes for a zombie, a reused PID and, on Linux, a thread ID,
// which ps does not list. Only the serve command the launcher started counts;
// where ps cannot look up a PID at all, trust kill -0.
const REMOTE_MANAGED_SERVER_RUNNING_SCRIPT = `managed_server_running() {
  [ -n "$1" ] && kill -0 "$1" 2>/dev/null || return 1
  if MANAGED_ARGS="$(ps -ww -o args= -p "$1" 2>/dev/null)"; then
    case "$MANAGED_ARGS" in
      *" serve --host 127.0.0.1 --port "[0-9]*) return 0 ;;
    esac
    return 1
  fi
  ! ps -ww -o args= -p "$$" >/dev/null 2>&1
}`;

// NFS-shared homes can link ~/.t3 to a directory that does not exist yet, and
// mkdir -p fails with EEXIST on a dangling symlink, so create its target first.
const REMOTE_ENSURE_T3_HOME_SCRIPT = `if [ -L "$HOME/.t3" ] && [ ! -e "$HOME/.t3" ]; then
  (cd "$HOME" && mkdir -p "$(readlink .t3)")
fi`;

const REMOTE_LAUNCH_SCRIPT = `set -eu
@@T3_NODE_ENV_SCRIPT@@
STATE_KEY="$1"
LAUNCHER_ID="\${2:-}"
STATE_DIR="$HOME/.t3/ssh-launch/$STATE_KEY"
DEFAULT_SERVER_HOME="$HOME/.t3"
DEFAULT_RUNTIME_FILE="$DEFAULT_SERVER_HOME/userdata/server-runtime.json"
PORT_FILE="$STATE_DIR/port"
PID_FILE="$STATE_DIR/pid"
MANAGED_FILE="$STATE_DIR/managed"
LOG_FILE="$STATE_DIR/server.log"
RUNNER_FILE="$STATE_DIR/run-t3.sh"
RUNNER_NEXT="$STATE_DIR/run-t3.next.$$"
LAUNCH_LOCK="$DEFAULT_SERVER_HOME/ssh-launch/.launch.lock"
${REMOTE_LOCK_SCRIPT}
@@T3_ENSURE_T3_HOME_SCRIPT@@
mkdir -p "$STATE_DIR"
# The state directory and log are for their owner only. A umask set here would reach the server.
chmod 700 "$STATE_DIR"
cleanup_launch() {
  rm -f "$RUNNER_NEXT"
  t3_release_lock "$LAUNCH_LOCK"
}
trap cleanup_launch EXIT
# A dropped SSH session signals the launch (PIPE on its next write); exit so
# the lock is released.
trap 'exit 1' HUP INT PIPE TERM
cat >"$RUNNER_NEXT" <<'SH'
@@T3_RUNNER_SCRIPT@@
SH
chmod 700 "$RUNNER_NEXT"
T3_ARCHIVE_MODE=@@T3_ARCHIVE_MODE@@
# Helpers run from RUNNER. RUNNER_FILE stays the runner of the server it
# started; this launch's runner replaces it only when it starts one.
RUNNER="$RUNNER_NEXT"
if [ "$T3_ARCHIVE_MODE" = "1" ]; then
  # The archive ships the helpers below inside the executable; the remote
  # needs no Node at all. Reusing this launcher's running server needs no
  # download: its own runner has them. Otherwise resolving the new runner here
  # downloads the archive before the port and readiness probes rely on it.
  RECORDED_PID="$(cat "$PID_FILE" 2>/dev/null || true)"
  if [ "$(cat "$MANAGED_FILE" 2>/dev/null || true)" = "managed" ] && [ -x "$RUNNER_FILE" ] && [ -n "$RECORDED_PID" ] && kill -0 "$RECORDED_PID" 2>/dev/null; then
    RUNNER="$RUNNER_FILE"
  else
    T3_RUNNER_PREPARE_ONLY=1 "$RUNNER_NEXT" __ssh-helper runtime-port
  fi
elif ! ensure_remote_node_path; then
  if ! command -v node >/dev/null 2>&1; then
    printf 'Remote host is missing node on PATH. Install Node or configure a supported version manager for non-interactive shells.\\n' >&2
  fi
  exit 1
fi
# Hold the home lock until the server is recorded and ready for other launches to reuse.
t3_acquire_lock "$LAUNCH_LOCK" @@T3_LAUNCH_LOCK_WAIT_SECONDS@@ "T3 server" launch
# Desktops with the same connection details share this record. A server
# another desktop launched is only borrowed: it is neither replaced nor
# claimed here, and that desktop's ID stays on record.
RECORDED_LAUNCHER="$(cat "$STATE_DIR/launcher" 2>/dev/null || true)"
FOREIGN_LAUNCHER=0
if [ -n "$LAUNCHER_ID" ] && [ -n "$RECORDED_LAUNCHER" ] && [ "$RECORDED_LAUNCHER" != "$LAUNCHER_ID" ]; then
  FOREIGN_LAUNCHER=1
elif [ -n "$LAUNCHER_ID" ]; then
  printf '%s\\n' "$LAUNCHER_ID" >"$STATE_DIR/launcher"
fi
pick_port() {
  if [ "$T3_ARCHIVE_MODE" = "1" ]; then
    "$RUNNER" __ssh-helper pick-port "$PORT_FILE" "@@T3_DEFAULT_REMOTE_PORT@@" "@@T3_REMOTE_PORT_SCAN_WINDOW@@"
    return
  fi
  node - "$PORT_FILE" "@@T3_DEFAULT_REMOTE_PORT@@" "@@T3_REMOTE_PORT_SCAN_WINDOW@@" <<'NODE'
@@T3_PICK_PORT_SCRIPT@@
NODE
}
wait_ready() {
  if [ "$T3_ARCHIVE_MODE" = "1" ]; then
    "$RUNNER" __ssh-helper wait-ready "$REMOTE_PORT" "$1" "@@T3_READY_PROBE_TIMEOUT_MS@@"
    return
  fi
  node - "$REMOTE_PORT" "$1" "@@T3_READY_PROBE_TIMEOUT_MS@@" <<'NODE'
@@T3_WAIT_READY_SCRIPT@@
NODE
}
wait_for_pid_exit() {
  PID_TO_WAIT="$1"
  WAIT_COUNT=0
  while kill -0 "$PID_TO_WAIT" 2>/dev/null && [ "$WAIT_COUNT" -lt @@T3_PID_EXIT_WAIT_TICKS@@ ]; do
    WAIT_COUNT=$((WAIT_COUNT + 1))
    sleep 0.1
  done
}
# kill -0 also succeeds for a server that exited but was not reaped yet, so
# a zombie does not count as running. Without ps to tell, trust kill -0.
server_running() {
  [ -n "$1" ] && kill -0 "$1" 2>/dev/null || return 1
  case "$(ps -o stat= -p "$1" 2>/dev/null || true)" in
    *Z*) return 1 ;;
  esac
}
# Only a fresh launch owns this log. A migration can take minutes before HTTP starts.
server_migrating() {
  server_running "$REMOTE_PID" &&
    grep -Fq -e ${shellSingleQuote(DATABASE_MIGRATIONS_STARTED_MESSAGE)} -e ${shellSingleQuote(DATABASE_MIGRATION_PROGRESS_MESSAGE)} "$LOG_FILE" &&
    ! grep -Fq ${shellSingleQuote(DATABASE_MIGRATIONS_FINISHED_MESSAGE)} "$LOG_FILE"
}
wait_for_new_server() {
  wait_ready "@@T3_READY_TIMEOUT_MS@@" && return 0
  server_migrating && wait_ready "@@T3_MIGRATION_GRACE_MS@@"
}
@@T3_MANAGED_SERVER_RUNNING_SCRIPT@@
# The server publishes its runtime record only after it answers, so one that
# has published and now refuses every connection has closed its listener to
# shut down; a starting server has not published yet. Exit 2 means refused.
managed_server_stopping() {
  [ "$DEFAULT_RUNTIME_PID" = "$REMOTE_PID" ] || return 1
  READY_STATUS=0
  wait_ready "@@T3_REUSE_READY_TIMEOUT_MS@@" || READY_STATUS=$?
  [ "$READY_STATUS" -eq 2 ]
}
# Both are SQLite locks the OS drops with their holder: a server holds
# server-owner.sqlite, and a boot service holds service-serving.lock from
# before it starts a server, between two of them during its own update, until
# it stops or idles behind another server.
home_owned() {
  if [ "$T3_ARCHIVE_MODE" = "1" ]; then
    "$RUNNER" __ssh-helper home-owned "$DEFAULT_SERVER_HOME" 2>/dev/null
    return
  fi
  node - "$DEFAULT_SERVER_HOME" 2>/dev/null <<'NODE'
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const held = (file) => {
  if (!fs.existsSync(file)) return false;
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;");
    return false;
  } catch (error) {
    return error?.errcode === 5;
  } finally {
    db.close();
  }
};
const home = process.argv[2];
process.exitCode =
  held(path.join(home, "runtime", "service-serving.lock")) ||
  held(path.join(home, "userdata", "server-owner.sqlite"))
    ? 0
    : 1;
NODE
}
resolve_default_runtime_port() {
  if [ "$T3_ARCHIVE_MODE" = "1" ]; then
    "$RUNNER" __ssh-helper runtime-port "$DEFAULT_RUNTIME_FILE"
    return
  fi
  node - "$DEFAULT_RUNTIME_FILE" <<'NODE'
const fs = require("node:fs");
const runtimePath = process.argv[2] ?? "";
try {
	  const runtime = JSON.parse(fs.readFileSync(runtimePath, "utf8"));
	  const pid = Number(runtime.pid);
	  const port = Number(runtime.port);
	  if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(port)) {
	    process.exit(1);
	  }
  const origin = new URL(String(runtime.origin ?? ""));
  if (origin.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(origin.hostname)) {
    process.exit(1);
  }
  process.kill(pid, 0);
  process.stdout.write(\`\${pid} \${port}\`);
} catch {
  process.exit(1);
}
NODE
}
# This script ships with the SSH client; older clients do not honor this marker.
update_remaining() {
  if [ "$T3_ARCHIVE_MODE" = "1" ]; then
    "$RUNNER" __ssh-helper update-remaining "$DEFAULT_SERVER_HOME/runtime/@@T3_UPDATE_MARKER_FILE@@"
    return
  fi
  node - "$DEFAULT_SERVER_HOME/runtime/@@T3_UPDATE_MARKER_FILE@@" <<'NODE'
const fs = require("node:fs");
const path = process.argv[2];
try {
  const { startedAt, expiresAt } = JSON.parse(fs.readFileSync(path, "utf8"));
  const now = Date.now();
  if (Number.isFinite(startedAt) && Number.isFinite(expiresAt) &&
      startedAt <= now && expiresAt > now && expiresAt > startedAt) {
    process.stdout.write(String(Math.min(expiresAt - now, @@T3_UPDATE_TTL_MS@@)));
  }
} catch {}
NODE
}
REMOTE_PID="$(cat "$PID_FILE" 2>/dev/null || true)"
REMOTE_PORT="$(cat "$PORT_FILE" 2>/dev/null || true)"
REMOTE_MANAGED="$(cat "$MANAGED_FILE" 2>/dev/null || true)"
adopt_default_server() {
DEFAULT_RUNTIME_INFO="$(resolve_default_runtime_port 2>/dev/null || true)"
DEFAULT_RUNTIME_PID=""
DEFAULT_REMOTE_PORT=""
ADOPTED_PID=""
if [ -n "$DEFAULT_RUNTIME_INFO" ]; then
  DEFAULT_RUNTIME_PID="\${DEFAULT_RUNTIME_INFO%% *}"
  DEFAULT_REMOTE_PORT="\${DEFAULT_RUNTIME_INFO#* }"
fi
# The managed server runs on the default home, so it writes the default
# runtime file too. When that file names the PID this launcher recorded as
# managed, it describes our own server and its real port, not one to adopt.
if [ -n "$DEFAULT_REMOTE_PORT" ] && [ "$REMOTE_MANAGED" = "managed" ] && [ "$DEFAULT_RUNTIME_PID" = "$REMOTE_PID" ]; then
  REMOTE_PORT="$DEFAULT_REMOTE_PORT"
  printf '%s\\n' "$REMOTE_PORT" >"$PORT_FILE"
  return 0
elif [ -n "$DEFAULT_REMOTE_PORT" ]; then
  REMOTE_PORT="$DEFAULT_REMOTE_PORT"
  if wait_ready "@@T3_REUSE_READY_TIMEOUT_MS@@"; then
    ADOPTED_PID="$DEFAULT_RUNTIME_PID"
    if [ "$REMOTE_MANAGED" = "managed" ]; then
      if managed_server_running "$REMOTE_PID"; then
        kill "$REMOTE_PID" 2>/dev/null || true
        wait_for_pid_exit "$REMOTE_PID"
      fi
      REMOTE_PID=""
      REMOTE_PORT="$DEFAULT_REMOTE_PORT"
      REMOTE_MANAGED="external"
      rm -f "$PID_FILE"
      printf '%s\\n' "$REMOTE_PORT" >"$PORT_FILE"
      printf 'external\\n' >"$MANAGED_FILE"
    else
      printf '%s\\n' "$REMOTE_PORT" >"$PORT_FILE"
      printf 'external\\n' >"$MANAGED_FILE"
      REMOTE_PID=""
      REMOTE_MANAGED="external"
    fi
    return 0
  else
    REMOTE_PID="$(cat "$PID_FILE" 2>/dev/null || true)"
    REMOTE_PORT="$(cat "$PORT_FILE" 2>/dev/null || true)"
    REMOTE_MANAGED="$(cat "$MANAGED_FILE" 2>/dev/null || true)"
  fi
fi
return 1
}
# Editing a connection's alias, host, user or port changes its key, so the
# adopted server may be one this desktop started under another key. Ownership
# moves here with its runner, so an explicit restart still reaches it.
# Another desktop's server stays external.
if adopt_default_server && [ -n "$ADOPTED_PID" ] && [ -n "$LAUNCHER_ID" ]; then
  for SIBLING_DIR in "$DEFAULT_SERVER_HOME"/ssh-launch/*; do
    [ "$SIBLING_DIR" != "$STATE_DIR" ] && [ "$(cat "$SIBLING_DIR/managed" 2>/dev/null || true)" = "managed" ] || continue
    [ "$(cat "$SIBLING_DIR/pid" 2>/dev/null || true)" = "$ADOPTED_PID" ] && managed_server_running "$ADOPTED_PID" || continue
    [ "$(cat "$SIBLING_DIR/launcher" 2>/dev/null || true)" = "$LAUNCHER_ID" ] || break
    cp "$SIBLING_DIR/run-t3.sh" "$RUNNER_FILE"
    RUNNER="$RUNNER_FILE"
    REMOTE_PID="$ADOPTED_PID"
    REMOTE_MANAGED="managed"
    printf '%s\\n' "$REMOTE_PID" >"$PID_FILE"
    printf 'managed\\n' >"$MANAGED_FILE"
    printf 'external\\n' >"$SIBLING_DIR/managed"
    rm -f "$SIBLING_DIR/pid"
    printf '%s\\n' "$LAUNCHER_ID" >"$STATE_DIR/launcher"
    FOREIGN_LAUNCHER=0
    break
  done
fi
if [ "$REMOTE_MANAGED" = "external" ]; then
  # A server adopted above has just answered. While it is still alive, probing
  # it again could catch a momentary stall and launch a second server beside it.
  if server_running "$ADOPTED_PID"; then
    :
  elif [ -z "$REMOTE_PORT" ] || ! wait_ready "@@T3_REUSE_READY_TIMEOUT_MS@@"; then
    REMOTE_PID=""
    REMOTE_PORT=""
    REMOTE_MANAGED=""
  fi
elif [ -n "$REMOTE_PORT" ] && managed_server_running "$REMOTE_PID"; then
  # Reconnect owns the local tunnel, not the lifetime of an already running
  # server, even an older version: agent turns may be running there. Updating
  # stops it explicitly first.
  if managed_server_stopping; then
    wait_for_pid_exit "$REMOTE_PID"
    if managed_server_running "$REMOTE_PID"; then
      printf 'The previous remote T3 server (PID %s) is still shutting down. Retry once it has exited.\\n' "$REMOTE_PID" >&2
      exit 1
    fi
    REMOTE_PID=""
    REMOTE_PORT=""
    REMOTE_MANAGED=""
  elif ! wait_ready "@@T3_READY_TIMEOUT_MS@@"; then
    printf 'Remote T3 server is still running but did not become ready. Retry the connection; the server was left running.\\n' >&2
    exit 1
  elif [ "$FOREIGN_LAUNCHER" -eq 1 ]; then
    REMOTE_MANAGED="external"
  fi
else
  REMOTE_PID=""
  REMOTE_PORT=""
  REMOTE_MANAGED=""
fi
# The server may answer long before it publishes its runtime record, or never
# publish one; another alias's launch record still names it. Only one server
# owns the home, so the first live one decides.
if [ -z "$REMOTE_PORT" ] && [ -z "$DEFAULT_RUNTIME_INFO" ]; then
  for SIBLING_DIR in "$DEFAULT_SERVER_HOME"/ssh-launch/*; do
    [ "$SIBLING_DIR" != "$STATE_DIR" ] && [ "$(cat "$SIBLING_DIR/managed" 2>/dev/null || true)" = "managed" ] || continue
    managed_server_running "$(cat "$SIBLING_DIR/pid" 2>/dev/null || true)" || continue
    REMOTE_PORT="$(cat "$SIBLING_DIR/port" 2>/dev/null || true)"
    if [ -n "$REMOTE_PORT" ] && wait_ready "@@T3_REUSE_READY_TIMEOUT_MS@@"; then
      REMOTE_MANAGED="external"
      rm -f "$PID_FILE"
      printf '%s\\n' "$REMOTE_PORT" >"$PORT_FILE"
      printf 'external\\n' >"$MANAGED_FILE"
    else
      REMOTE_PORT=""
    fi
    break
  done
fi
if [ -z "$REMOTE_PORT" ]; then
  if [ "$T3_ARCHIVE_MODE" = "1" ]; then
    # Preparation for reuse only checked the lightweight probes. Surface any
    # install failure here before the home and update checks suppress stderr.
    T3_RUNNER_PREPARE_ONLY=1 "$RUNNER_NEXT"
    RUNNER="$RUNNER_NEXT"
  fi
  # The sleep count bounds a host clock that stops advancing.
  UPDATE_WAITED=0
  UPDATE_SAW_MARKER=0
  while [ "$UPDATE_WAITED" -le @@T3_UPDATE_TTL_SECONDS@@ ]; do
    UPDATE_REMAINING="$(update_remaining 2>/dev/null || true)"
    [ -n "$UPDATE_REMAINING" ] || break
    UPDATE_SAW_MARKER=1
    [ "$UPDATE_WAITED" -lt @@T3_UPDATE_TTL_SECONDS@@ ] || break
    if adopt_default_server; then break; fi
    REMOTE_PID=""
    REMOTE_PORT=""
    REMOTE_MANAGED=""
    sleep 1
    UPDATE_WAITED=$((UPDATE_WAITED + 1))
  done
  # The desktop clears the marker after publishing runtime, possibly before the first marker read,
  # so refresh once more before falling back. A cleanly stopped server leaves no runtime file.
  if { [ "$UPDATE_SAW_MARKER" -eq 1 ] || [ -f "$DEFAULT_RUNTIME_FILE" ]; } && [ -z "$REMOTE_PORT" ] && ! adopt_default_server; then
    REMOTE_PID=""
    REMOTE_PORT=""
    REMOTE_MANAGED=""
  fi
fi
# A server that holds the home without answering yet is still starting, and a
# boot service holds it between two servers while it updates. A second server
# would lose the home to it or take the home from it, so wait while the home is
# held and start one only once it is free. The managed server an update just
# stopped may still be exiting. The sleep count bounds a host clock that stops.
OWNER_WAITED=0
OWNER_DEADLINE=$(($(date +%s) + @@T3_READY_TIMEOUT_SECONDS@@))
while [ -z "$REMOTE_PORT" ] && ! managed_server_running "$(cat "$PID_FILE" 2>/dev/null || true)" && home_owned; do
  if adopt_default_server; then break; fi
  REMOTE_PID=""
  REMOTE_PORT=""
  REMOTE_MANAGED=""
  if [ "$OWNER_WAITED" -ge @@T3_READY_TIMEOUT_SECONDS@@ ] || [ "$(date +%s)" -ge "$OWNER_DEADLINE" ]; then
    printf 'A T3 server or boot service holds %s but did not become ready, so no second server was started. Retry once it has started.\\n' "$DEFAULT_SERVER_HOME" >&2
    exit 1
  fi
  sleep 1
  OWNER_WAITED=$((OWNER_WAITED + 1))
done
if [ -z "$REMOTE_PORT" ]; then
  REMOTE_PORT="$(pick_port)" || true
  if [ -z "$REMOTE_PORT" ]; then
    if [ "$T3_ARCHIVE_MODE" = "1" ]; then
      printf 'Failed to find an available port on the remote host.\\n' >&2
    else
      printf 'Failed to find an available port on the remote host. Ensure node is available on PATH.\\n' >&2
    fi
    exit 1
  fi
  mv "$RUNNER_NEXT" "$RUNNER_FILE"
  RUNNER="$RUNNER_FILE"
  # Start this launch's log empty. Unlink rather than truncate: a process from an
  # earlier launch can still hold the old log open and keep writing to it.
  rm -f "$LOG_FILE"
  (umask 077 && : >"$LOG_FILE")
  nohup env T3CODE_NO_BROWSER=1 "$RUNNER_FILE" serve --host 127.0.0.1 --port "$REMOTE_PORT" --base-dir "$DEFAULT_SERVER_HOME" 9>&- >>"$LOG_FILE" 2>&1 < /dev/null &
  REMOTE_PID="$!"
  printf '%s\\n' "$REMOTE_PID" >"$PID_FILE"
  printf '%s\\n' "$REMOTE_PORT" >"$PORT_FILE"
  printf 'managed\\n' >"$MANAGED_FILE"
  # A stop keeps the launcher file; it must not name this server's owner.
  if [ -n "$LAUNCHER_ID" ]; then
    printf '%s\\n' "$LAUNCHER_ID" >"$STATE_DIR/launcher"
  else
    rm -f "$STATE_DIR/launcher"
  fi
  if ! wait_for_new_server; then
    if server_migrating; then
      printf 'The remote T3 server is still upgrading its database. It was left running. Retry the connection later.\\n' >&2
      exit 1
    fi
    printf 'Remote T3 server did not become ready on 127.0.0.1:%s.\\n' "$REMOTE_PORT" >&2
    if [ -s "$LOG_FILE" ]; then
      tail -n 80 "$LOG_FILE" >&2 2>/dev/null || true
    else
      printf 'It wrote nothing to %s, so it exited before producing any output.\\n' "$LOG_FILE" >&2
    fi
    kill "$REMOTE_PID" 2>/dev/null || true
    wait_for_pid_exit "$REMOTE_PID"
    rm -f "$PID_FILE" "$PORT_FILE" "$MANAGED_FILE"
    exit 1
  fi
  # Keep the lock until another alias's launch can find this server, or it
  # would start a second one that loses the home's owner lock.
  RECORD_DEADLINE=$(($(date +%s) + @@T3_RUNTIME_RECORD_WAIT_SECONDS@@))
  while [ "$(date +%s)" -lt "$RECORD_DEADLINE" ]; do
    DEFAULT_RUNTIME_INFO="$(resolve_default_runtime_port 2>/dev/null || true)"
    [ "\${DEFAULT_RUNTIME_INFO%% *}" = "$REMOTE_PID" ] && break
    # A host wrapper can spawn the server instead of replacing itself.
    RUNTIME_PID="\${DEFAULT_RUNTIME_INFO%% *}"
    if [ "\${DEFAULT_RUNTIME_INFO#* }" = "$REMOTE_PORT" ] && managed_server_running "$RUNTIME_PID"; then
      RUNTIME_ANCESTOR="$RUNTIME_PID"
      while [ -n "$RUNTIME_ANCESTOR" ] && [ "$RUNTIME_ANCESTOR" != "1" ] && [ "$RUNTIME_ANCESTOR" != "$REMOTE_PID" ]; do
        RUNTIME_ANCESTOR="$(ps -o ppid= -p "$RUNTIME_ANCESTOR" 2>/dev/null | tr -d '[:space:]')"
      done
      if [ "$RUNTIME_ANCESTOR" = "$REMOTE_PID" ]; then
        REMOTE_PID="$RUNTIME_PID"
        printf '%s\\n' "$REMOTE_PID" >"$PID_FILE"
        break
      fi
    fi
    sleep 0.1
  done
fi
printf '{"remotePort":%s,"serverKind":"%s"}\\n' "$REMOTE_PORT" "\${REMOTE_MANAGED:-managed}"
`;

const REMOTE_PAIRING_SCRIPT = `set -eu
STATE_DIR="$HOME/.t3/ssh-launch/@@T3_STATE_KEY@@"
DEFAULT_SERVER_HOME="$HOME/.t3"
RUNTIME_FILE="$DEFAULT_SERVER_HOME/userdata/server-runtime.json"
@@T3_ENSURE_T3_HOME_SCRIPT@@
mkdir -p "$STATE_DIR"
runtime_field() {
  sed -n 's/.*"'"$1"'"[[:space:]]*:[[:space:]]*"\\{0,1\\}\\([^",}]*\\).*/\\1/p' "$RUNTIME_FILE" 2>/dev/null | head -n 1
}
# A live server that owns this home issues the token with its own version: a
# newer binary would migrate the database under it. Find that server's runner
# through any alias's launch record, or its installed runtime.
PAIR_RUNNER=""
OWNER_PID="$(runtime_field pid)"
if [ -z "$OWNER_PID" ] || ! kill -0 "$OWNER_PID" 2>/dev/null; then
  OWNER_PID=""
  if [ "$(cat "$STATE_DIR/managed" 2>/dev/null || true)" = "managed" ]; then
    OWNER_PID="$(cat "$STATE_DIR/pid" 2>/dev/null || true)"
  fi
fi
if [ -n "$OWNER_PID" ] && kill -0 "$OWNER_PID" 2>/dev/null; then
  for LAUNCH_DIR in "$STATE_DIR" "$DEFAULT_SERVER_HOME"/ssh-launch/*; do
    if [ "$(cat "$LAUNCH_DIR/pid" 2>/dev/null || true)" = "$OWNER_PID" ] && [ -x "$LAUNCH_DIR/run-t3.sh" ]; then
      PAIR_RUNNER="$LAUNCH_DIR/run-t3.sh"
      break
    fi
  done
  OWNER_VERSION="$(runtime_field serverVersion)"
  case "$OWNER_VERSION" in */* | .*) OWNER_VERSION="" ;; esac
  OWNER_RUNTIME="$DEFAULT_SERVER_HOME/runtime/versions/$OWNER_VERSION"
  if [ -z "$PAIR_RUNNER" ] && [ -n "$OWNER_VERSION" ] && [ -x "$OWNER_RUNTIME/t3" ] && [ "$(cat "$OWNER_RUNTIME/.install-complete" 2>/dev/null || true)" = "$OWNER_VERSION" ]; then
    PAIR_RUNNER="$OWNER_RUNTIME/t3"
  fi
fi
if [ -z "$PAIR_RUNNER" ]; then
  PAIR_RUNNER="$STATE_DIR/run-t3.pair.$$"
  trap 'rm -f "$PAIR_RUNNER"' EXIT
  cat >"$PAIR_RUNNER" <<'SH'
@@T3_RUNNER_SCRIPT@@
SH
  chmod 700 "$PAIR_RUNNER"
fi
"$PAIR_RUNNER" auth pairing create --base-dir "$DEFAULT_SERVER_HOME" --json
`;

const REMOTE_STOP_SCRIPT = `set -eu
STATE_DIR="$HOME/.t3/ssh-launch/@@T3_STATE_KEY@@"
PID_FILE="$STATE_DIR/pid"
PORT_FILE="$STATE_DIR/port"
MANAGED_FILE="$STATE_DIR/managed"
LAUNCHER_ID="@@T3_LAUNCHER_ID@@"
RECORDED_LAUNCHER="$(cat "$STATE_DIR/launcher" 2>/dev/null || true)"
# Another desktop with the same connection details launched this server.
if [ -n "$LAUNCHER_ID" ] && [ -n "$RECORDED_LAUNCHER" ] && [ "$RECORDED_LAUNCHER" != "$LAUNCHER_ID" ]; then
  printf '{"stopped":false}\\n'
  exit 0
fi
REMOTE_MANAGED="$(cat "$MANAGED_FILE" 2>/dev/null || true)"
REMOTE_PID="$(cat "$PID_FILE" 2>/dev/null || true)"
@@T3_MANAGED_SERVER_RUNNING_SCRIPT@@
if [ "$REMOTE_MANAGED" != "external" ] && managed_server_running "$REMOTE_PID"; then
  kill "$REMOTE_PID" 2>/dev/null || true
  WAIT_COUNT=0
  # An exited server that nobody reaps still passes kill -0.
  while managed_server_running "$REMOTE_PID" && [ "$WAIT_COUNT" -lt @@T3_STOP_WAIT_TICKS@@ ]; do
    WAIT_COUNT=$((WAIT_COUNT + 1))
    sleep 0.1
  done
  if managed_server_running "$REMOTE_PID"; then
    printf 'Remote T3 server with PID %s did not stop within @@T3_STOP_WAIT_SECONDS@@ seconds. Its ownership files were kept.\\n' "$REMOTE_PID" >&2
    exit 1
  fi
fi
rm -f "$PID_FILE" "$PORT_FILE" "$MANAGED_FILE"
printf '{"stopped":true}\\n'
`;

const REMOTE_LOG_TAIL_SCRIPT = `set -eu
STATE_DIR="$HOME/.t3/ssh-launch/@@T3_STATE_KEY@@"
LOG_FILE="$STATE_DIR/server.log"
if [ -f "$LOG_FILE" ]; then
  tail -n 80 "$LOG_FILE" 2>/dev/null || true
fi
`;

export class SshInvalidArchiveVersionError extends Schema.TaggedError<SshInvalidArchiveVersionError>()(
  "SshInvalidArchiveVersionError",
  { archiveVersion: Schema.String },
) {
  override get message(): string {
    return `'${this.archiveVersion}' is not an exact t3 version and cannot name a runtime directory.`;
  }
}

// The version becomes a directory name the runner removes and recreates, so
// it must be one exact SemVer segment: no separators, no `..`, no shell
// metacharacters beyond what SemVer allows.
const EXACT_ARCHIVE_VERSION =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;

export class SshMissingRunnerError extends Schema.TaggedError<SshMissingRunnerError>()(
  "SshMissingRunnerError",
  {},
) {
  override get message(): string {
    return "A remote t3 runner needs an archive version or a node script path.";
  }
}

export function buildRemoteT3RunnerScript(input?: RemoteT3RunnerOptions): string {
  const nodeScriptPath = input?.nodeScriptPath?.trim() || "";
  const archiveVersion = input?.archiveVersion?.trim() || "";
  if (nodeScriptPath === "" && archiveVersion === "") {
    throw new SshMissingRunnerError();
  }
  if (archiveVersion !== "" && !EXACT_ARCHIVE_VERSION.test(archiveVersion)) {
    throw new SshInvalidArchiveVersionError({ archiveVersion });
  }
  const releaseBaseUrl = cliReleaseDownloadBaseUrl("", input?.releaseBaseUrl ?? undefined).replace(
    /\/v$/u,
    "",
  );
  return stripTrailingNewlines(
    applyScriptPlaceholders(REMOTE_RUNNER_SCRIPT, {
      T3_NODE_SCRIPT_PATH: shellSingleQuote(nodeScriptPath),
      T3_ARCHIVE_VERSION: shellSingleQuote(archiveVersion),
      T3_RELEASE_BASE_URL: shellSingleQuote(releaseBaseUrl),
      T3_ARCHIVE_LOCK_WAIT_SECONDS: String(REMOTE_ARCHIVE_LOCK_WAIT_SECONDS),
      T3_ARCHIVE_STALL_BYTES_PER_SECOND: String(REMOTE_ARCHIVE_STALL_BYTES_PER_SECOND),
      T3_ARCHIVE_STALL_SECONDS: String(REMOTE_ARCHIVE_STALL_SECONDS),
      T3_NODE_ENV_SCRIPT: buildRemoteNodeEnvScript(input),
    }),
  );
}

export function buildRemoteNodeEnvScript(input?: RemoteT3RunnerOptions): string {
  return stripTrailingNewlines(
    applyScriptPlaceholders(REMOTE_NODE_ENV_SCRIPT, {
      T3_NODE_ENGINE_RANGE: shellSingleQuote(input?.nodeEngineRange?.trim() || ""),
      T3_NODE_ENGINE_CHECK_SCRIPT: stripTrailingNewlines(buildRemoteNodeEngineCheckScript()),
    }),
  );
}

export function buildRemoteLaunchScript(input?: RemoteT3RunnerOptions): string {
  return applyScriptPlaceholders(REMOTE_LAUNCH_SCRIPT, {
    T3_UPDATE_MARKER_FILE: DESKTOP_UPDATE_IN_PROGRESS_MARKER_FILE,
    T3_UPDATE_TTL_MS: String(DESKTOP_UPDATE_IN_PROGRESS_TTL_MS),
    T3_UPDATE_TTL_SECONDS: String(DESKTOP_UPDATE_IN_PROGRESS_TTL_MS / 1000),
    T3_ARCHIVE_MODE: isNodeScriptRunner(input) ? "0" : "1",
    T3_NODE_ENV_SCRIPT: buildRemoteNodeEnvScript(input),
    T3_RUNNER_SCRIPT: stripTrailingNewlines(buildRemoteT3RunnerScript(input)),
    T3_PICK_PORT_SCRIPT: stripTrailingNewlines(REMOTE_PICK_PORT_SCRIPT),
    T3_WAIT_READY_SCRIPT: stripTrailingNewlines(REMOTE_WAIT_READY_SCRIPT),
    T3_MANAGED_SERVER_RUNNING_SCRIPT: REMOTE_MANAGED_SERVER_RUNNING_SCRIPT,
    T3_ENSURE_T3_HOME_SCRIPT: REMOTE_ENSURE_T3_HOME_SCRIPT,
    T3_DEFAULT_REMOTE_PORT: String(DEFAULT_REMOTE_PORT),
    T3_REMOTE_PORT_SCAN_WINDOW: String(REMOTE_PORT_SCAN_WINDOW),
    T3_READY_TIMEOUT_MS: String(REMOTE_READY_TIMEOUT_MS),
    T3_MIGRATION_GRACE_MS: String(REMOTE_MIGRATION_GRACE_MS),
    T3_READY_TIMEOUT_SECONDS: String(REMOTE_READY_TIMEOUT_MS / 1000),
    T3_REUSE_READY_TIMEOUT_MS: String(REMOTE_REUSE_READY_TIMEOUT_MS),
    T3_READY_PROBE_TIMEOUT_MS: String(SSH_READY_PROBE_TIMEOUT_MS),
    T3_PID_EXIT_WAIT_TICKS: String(REMOTE_PID_EXIT_WAIT_MS / 100),
    T3_LAUNCH_LOCK_WAIT_SECONDS: String(REMOTE_LAUNCH_LOCK_WAIT_SECONDS),
    T3_RUNTIME_RECORD_WAIT_SECONDS: String(REMOTE_RUNTIME_RECORD_WAIT_SECONDS),
  });
}

function buildRemotePairingScript(stateKey: string, input?: RemoteT3RunnerOptions): string {
  return applyScriptPlaceholders(REMOTE_PAIRING_SCRIPT, {
    T3_STATE_KEY: stateKey,
    T3_ENSURE_T3_HOME_SCRIPT: REMOTE_ENSURE_T3_HOME_SCRIPT,
    T3_RUNNER_SCRIPT: stripTrailingNewlines(buildRemoteT3RunnerScript(input)),
  });
}

// Launcher IDs are interpolated into remote shell commands, so only hex passes.
const validLauncherId = (launcherId: string | null | undefined) =>
  typeof launcherId === "string" && /^[0-9a-f]{32}$/u.test(launcherId) ? launcherId : null;

function buildRemoteStopScript(stateKey: string, launcherId: string | null): string {
  return applyScriptPlaceholders(REMOTE_STOP_SCRIPT, {
    T3_STATE_KEY: stateKey,
    T3_STOP_WAIT_TICKS: String(REMOTE_STOP_WAIT_SECONDS * 10),
    T3_STOP_WAIT_SECONDS: String(REMOTE_STOP_WAIT_SECONDS),
    T3_LAUNCHER_ID: launcherId ?? "",
    T3_MANAGED_SERVER_RUNNING_SCRIPT: REMOTE_MANAGED_SERVER_RUNNING_SCRIPT,
  });
}

function buildRemoteLogTailScript(stateKey: string): string {
  return applyScriptPlaceholders(REMOTE_LOG_TAIL_SCRIPT, {
    T3_STATE_KEY: stateKey,
  });
}

// Shells known to take `-l -c` with a POSIX-style `exec` read their own login
// profiles first; any other shell (csh, pwsh, ...) keeps the plain `sh -l` launch.
const remoteLoginShellArgs = (args = "") => [
  "sh",
  "-c",
  shellSingleQuote(
    `case "\${SHELL##*/}" in bash|zsh|ksh|fish|nu) exec "$SHELL" -l -c "exec sh -s${args ? ` -- ${args}` : ""}" ;; *) exec sh -l -s${args ? ` -- ${args}` : ""} ;; esac`,
  ),
];

export const launchOrReuseRemoteServer = Effect.fn("ssh/tunnel.launchOrReuseRemoteServer")(
  function* (
    target: DesktopSshEnvironmentTarget,
    input?: SshConnectionOptions,
    runner?: RemoteT3RunnerOptions,
    launcherId?: string | null,
  ): Effect.fn.Return<
    { readonly remotePort: number; readonly remoteServerKind: "external" | "managed" | null },
    SshCommandError | SshInvalidTargetError | SshLaunchError,
    ChildProcessSpawner.ChildProcessSpawner | Digest.Digest | FileSystem.FileSystem | Path.Path
  > {
    const stateKey = yield* remoteStateKey(target);
    const validId = validLauncherId(launcherId);
    const launchArgs = validId === null ? stateKey : `${stateKey} ${validId}`;
    yield* Effect.logInfo("ssh.remoteServer.launch.start", {
      ...sshTargetLogFields(target),
      ...sshRunnerLogFields(runner),
      stateKey,
    });
    const result = yield* runSshCommand(target, {
      remoteCommandArgs: remoteLoginShellArgs(launchArgs),
      stdin: buildRemoteLaunchScript(runner),
      timeoutMs: isNodeScriptRunner(runner)
        ? REMOTE_LAUNCH_TIMEOUT_MS
        : REMOTE_ARCHIVE_LAUNCH_TIMEOUT_MS + 2 * REMOTE_MIGRATION_GRACE_MS,
      controlPath: input?.controlPath,
      ...(input?.authSecret === undefined ? {} : { authSecret: input.authSecret }),
      ...(input?.batchMode === undefined ? {} : { batchMode: input.batchMode }),
      ...(input?.interactiveAuth === undefined ? {} : { interactiveAuth: input.interactiveAuth }),
    });
    if (!getLastNonEmptyOutputLine(result.stdout)) {
      return yield* new SshLaunchError({
        message: "SSH launch did not return a remote port.",
        stdout: result.stdout,
      });
    }
    const parsed = yield* decodeRemoteLaunchOutput(result.stdout).pipe(
      Effect.mapError(
        (cause) =>
          new SshLaunchError({
            message: "SSH launch returned unparseable output.",
            stdout: result.stdout,
            cause,
          }),
      ),
    );
    if (!Number.isInteger(parsed.remotePort)) {
      return yield* new SshLaunchError({
        message: `SSH launch returned an invalid remote port: ${String(parsed.remotePort)}.`,
        stdout: result.stdout,
      });
    }
    yield* Effect.logInfo("ssh.remoteServer.launch.ready", {
      ...sshTargetLogFields(target),
      remotePort: parsed.remotePort,
      remoteServerKind: parsed.serverKind ?? null,
      stateKey,
    });
    return {
      remotePort: parsed.remotePort,
      remoteServerKind: parsed.serverKind ?? null,
    };
  },
);

export const issueRemotePairingToken = Effect.fn("ssh/tunnel.issueRemotePairingToken")(function* (
  target: DesktopSshEnvironmentTarget,
  input?: SshConnectionOptions,
  runner?: RemoteT3RunnerOptions,
): Effect.fn.Return<
  {
    readonly credential: string;
  },
  SshCommandError | SshInvalidTargetError | SshPairingError,
  ChildProcessSpawner.ChildProcessSpawner | Digest.Digest | FileSystem.FileSystem | Path.Path
> {
  const stateKey = yield* remoteStateKey(target);
  yield* Effect.logDebug("ssh.remoteServer.pairingToken.start", {
    ...sshTargetLogFields(target),
    stateKey,
  });
  const result = yield* runSshCommand(target, {
    remoteCommandArgs: remoteLoginShellArgs(),
    stdin: buildRemotePairingScript(stateKey, runner),
    ...(isNodeScriptRunner(runner) ? {} : { timeoutMs: REMOTE_ARCHIVE_PAIRING_TIMEOUT_MS }),
    controlPath: input?.controlPath,
    ...(input?.authSecret === undefined ? {} : { authSecret: input.authSecret }),
    ...(input?.batchMode === undefined ? {} : { batchMode: input.batchMode }),
    ...(input?.interactiveAuth === undefined ? {} : { interactiveAuth: input.interactiveAuth }),
  });
  if (!getLastNonEmptyOutputLine(result.stdout)) {
    return yield* new SshPairingError({
      message: "SSH pairing did not return a credential.",
      stdout: result.stdout,
    });
  }
  const parsed = yield* decodeRemotePairingOutput(result.stdout).pipe(
    Effect.mapError(
      (cause) =>
        new SshPairingError({
          message: "SSH pairing returned unparseable output.",
          stdout: result.stdout,
          cause,
        }),
    ),
  );
  if (parsed.credential.trim().length === 0) {
    return yield* new SshPairingError({
      message: "SSH pairing command returned an invalid credential.",
      stdout: result.stdout,
    });
  }
  yield* Effect.logDebug("ssh.remoteServer.pairingToken.created", {
    ...sshTargetLogFields(target),
    stateKey,
  });
  return {
    credential: parsed.credential,
  };
});

const stopRemoteServer = Effect.fn("ssh/tunnel.stopRemoteServer")(function* (
  target: DesktopSshEnvironmentTarget,
  input?: SshConnectionOptions,
  launcherId?: string | null,
): Effect.fn.Return<
  void,
  SshCommandError | SshInvalidTargetError,
  ChildProcessSpawner.ChildProcessSpawner | Digest.Digest | FileSystem.FileSystem | Path.Path
> {
  const stateKey = yield* remoteStateKey(target);
  yield* Effect.logInfo("ssh.remoteServer.stop.start", {
    ...sshTargetLogFields(target),
    stateKey,
  });
  yield* runSshCommand(target, {
    remoteCommandArgs: ["sh", "-s"],
    stdin: buildRemoteStopScript(stateKey, validLauncherId(launcherId)),
    timeoutMs: (REMOTE_STOP_WAIT_SECONDS + 30) * 1000,
    controlPath: input?.controlPath,
    ...(input?.authSecret === undefined ? {} : { authSecret: input.authSecret }),
    ...(input?.batchMode === undefined ? {} : { batchMode: input.batchMode }),
    ...(input?.interactiveAuth === undefined ? {} : { interactiveAuth: input.interactiveAuth }),
  });
  yield* Effect.logInfo("ssh.remoteServer.stop.succeeded", {
    ...sshTargetLogFields(target),
    stateKey,
  });
});

const readRemoteServerLogTail = Effect.fn("ssh/tunnel.readRemoteServerLogTail")(function* (
  target: DesktopSshEnvironmentTarget,
  input?: SshConnectionOptions,
): Effect.fn.Return<
  string,
  SshCommandError | SshInvalidTargetError,
  ChildProcessSpawner.ChildProcessSpawner | Digest.Digest | FileSystem.FileSystem | Path.Path
> {
  const result = yield* runSshCommand(target, {
    remoteCommandArgs: ["sh", "-s"],
    stdin: buildRemoteLogTailScript(yield* remoteStateKey(target)),
    timeoutMs: 10_000,
    controlPath: input?.controlPath,
    ...(input?.authSecret === undefined ? {} : { authSecret: input.authSecret }),
    ...(input?.batchMode === undefined ? {} : { batchMode: input.batchMode }),
    ...(input?.interactiveAuth === undefined ? {} : { interactiveAuth: input.interactiveAuth }),
  });
  return result.stdout.trim();
});

const waitForHttpReady = (input: {
  readonly baseUrl: string;
  readonly timeoutMs?: number;
  readonly intervalMs?: number;
  readonly probeTimeoutMs?: number;
  readonly path?: string;
  readonly onProbeFailure?: (unanswered: boolean) => void;
}): Effect.Effect<void, SshReadinessError, HttpClient.HttpClient> =>
  waitForHttpReadyShared({
    baseUrl: input.baseUrl,
    ...(input.path === undefined ? {} : { path: input.path }),
    ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
    ...(input.intervalMs === undefined ? {} : { intervalMs: input.intervalMs }),
    probeTimeoutMs: input.probeTimeoutMs ?? SSH_TUNNEL_READY_PROBE_TIMEOUT_MS,
    makeError: ({ requestUrl, probeTimeoutMs, cause }) => {
      if (typeof cause === "object" && cause !== null && "kind" in cause) {
        const kind = (cause as { readonly kind?: unknown }).kind;
        if (kind === "probe-timeout") {
          input.onProbeFailure?.(true);
          return new SshReadinessError({
            message: `Backend readiness probe exceeded ${probeTimeoutMs}ms at ${requestUrl}.`,
            cause,
          });
        }
        if (kind === "overall-timeout") {
          const overall = cause as unknown as {
            readonly baseUrl: string;
            readonly timeoutMs: number;
            readonly lastFailure: unknown;
          };
          return new SshReadinessError({
            message: `Timed out waiting ${overall.timeoutMs}ms for backend readiness at ${overall.baseUrl}.`,
            cause: overall.lastFailure,
          });
        }
      }
      input.onProbeFailure?.(false);
      return new SshReadinessError({
        message: `Backend readiness probe failed at ${requestUrl}.`,
        cause,
      });
    },
  });

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[(.*)\]$/, "$1");
  return normalized === "127.0.0.1" || normalized === "::1" || normalized === "localhost";
}

export const resolveLoopbackSshHttpBaseUrl = Effect.fn("ssh/tunnel.resolveLoopbackSshHttpBaseUrl")(
  function* (rawHttpBaseUrl: unknown): Effect.fn.Return<string, SshHttpBridgeError> {
    return yield* Effect.try({
      try: () => {
        if (typeof rawHttpBaseUrl !== "string" || rawHttpBaseUrl.trim().length === 0) {
          throw new Error("Invalid SSH forwarded http base URL.");
        }
        const baseUrl = new URL(rawHttpBaseUrl);
        if (!isLoopbackHostname(baseUrl.hostname)) {
          throw new Error("SSH desktop bridge only supports loopback forwarded URLs.");
        }
        return baseUrl.toString();
      },
      catch: (cause) =>
        new SshHttpBridgeError({
          message: cause instanceof Error ? cause.message : "Invalid SSH forwarded http base URL.",
          cause,
        }),
    });
  },
);

const reserveLocalTunnelPort = Effect.fn("ssh/tunnel.reserveLocalTunnelPort")(function* () {
  const net = yield* NetService.NetService;
  return yield* net.reserveLoopbackPort();
});

// ssh only binds the forward after it connects, which can take ConnectTimeout per dead address.
const waitForTunnelForward = Effect.fn("ssh/tunnel.waitForTunnelForward")(function* (input: {
  readonly target: DesktopSshEnvironmentTarget;
  readonly localPort: number;
}) {
  const net = yield* NetService.NetService;
  yield* net.hasListenerOnHost(input.localPort, "127.0.0.1").pipe(
    Effect.repeat({
      schedule: Schedule.spaced(Duration.millis(SSH_TUNNEL_FORWARD_PROBE_INTERVAL_MS)),
      until: (listening) => listening,
    }),
    Effect.timeoutOrElse({
      duration: Duration.millis(SSH_TUNNEL_CONNECT_TIMEOUT_MS),
      orElse: () =>
        Effect.fail(
          new SshReadinessError({
            message: `SSH connection to ${input.target.alias} did not come up within ${SSH_TUNNEL_CONNECT_TIMEOUT_MS}ms.`,
          }),
        ),
    }),
  );
});

interface WatchedSshProcess {
  readonly child: ChildProcessSpawner.ChildProcessHandle;
  readonly command: ReadonlyArray<string>;
  /** Fails with the exit code and stderr tail once the process exits. */
  readonly exitFailure: Effect.Effect<never, SshCommandError>;
}

interface SshControlMaster extends WatchedSshProcess {
  readonly controlPath: string;
}

// Runs a long-lived ssh (a tunnel or a control master) in `scope`, draining its stderr.
const spawnWatchedSsh = Effect.fn("ssh/tunnel.spawnWatchedSsh")(function* (input: {
  readonly role: "tunnel" | "controlMaster";
  readonly socketHelper?: string | undefined;
  readonly target: DesktopSshEnvironmentTarget;
  readonly authOptions: SshAuth.SshAuthOptions;
  readonly args: ReadonlyArray<string>;
  readonly remoteCommand?: string;
  readonly scope: Scope.Closeable;
  readonly logFields: Record<string, unknown>;
}): Effect.fn.Return<
  WatchedSshProcess,
  SshCommandError | SshInvalidTargetError,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> {
  const label = input.role === "tunnel" ? "SSH tunnel" : "SSH connection";
  const hostSpec = yield* buildSshHostSpecEffect(input.target);
  const childEnvironment = yield* SshAuth.buildSshChildEnvironment({
    ...(input.authOptions.authSecret === undefined
      ? {}
      : { authSecret: input.authOptions.authSecret }),
    ...(input.authOptions.interactiveAuth === undefined
      ? {}
      : { interactiveAuth: input.authOptions.interactiveAuth }),
  }).pipe(
    Effect.mapError(
      (cause) =>
        new SshCommandError({
          command: ["ssh"],
          exitCode: null,
          stderr: "",
          message: "Failed to prepare SSH authentication helpers.",
          cause,
        }),
    ),
  );
  const baseArgs = [
    ...input.args,
    "--",
    hostSpec,
    ...(input.remoteCommand ? [input.remoteCommand] : []),
  ];
  const proxy = input.socketHelper ? yield* socketProxy(input.socketHelper, baseArgs) : undefined;
  const sshCommand = proxy ? "/usr/bin/ssh" : yield* resolveSshCommand;
  const args = proxy ? [...proxy, ...baseArgs] : baseArgs;
  const command = [sshCommand, ...args];
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const logFields = { ...sshTargetLogFields(input.target), command, ...input.logFields };
  yield* Effect.logDebug(`ssh.${input.role}.spawn.start`, logFields);
  const child = yield* spawner
    .spawn(
      ChildProcess.make(sshCommand, args, {
        env: proxy ? { ...childEnvironment, SHELL: "/bin/sh" } : childEnvironment,
        extendEnv: true,
        stdin: input.remoteCommand ? "pipe" : { stream: Stream.empty, endOnDone: true },
      }),
    )
    .pipe(
      Effect.provideService(Scope.Scope, input.scope),
      Effect.mapError(
        (cause) =>
          new SshCommandError({
            command,
            exitCode: null,
            stderr: "",
            message:
              cause instanceof Error
                ? cause.message
                : `Failed to spawn ${label} for ${input.target.alias}.`,
            cause,
          }),
      ),
    );
  yield* Effect.logDebug(`ssh.${input.role}.spawn.succeeded`, { ...logFields, pid: child.pid });
  // Readiness cancels the exit waiter, but diagnostics must drain until the process closes.
  let stderrTail = "";
  const stderrDrain = yield* child.stderr.pipe(
    Stream.decodeText(),
    Stream.runForEach((chunk) =>
      Effect.sync(() => {
        stderrTail = (stderrTail + chunk).slice(-TUNNEL_STDERR_TAIL_CHARS);
      }),
    ),
    // Diagnostics are best-effort: a failed read must not hide the real exit.
    Effect.ignore,
    Effect.forkIn(input.scope),
  );
  const exitFailure = Effect.all(
    [Fiber.join(stderrDrain), child.exitCode.pipe(Effect.map(Number))],
    { concurrency: "unbounded" },
  ).pipe(
    Effect.mapError(
      (cause) =>
        new SshCommandError({
          command,
          exitCode: null,
          stderr: "",
          message:
            cause instanceof Error
              ? cause.message
              : `Failed to monitor ${label} for ${input.target.alias}.`,
          cause,
        }),
    ),
    Effect.flatMap(([, exitCode]) => {
      const stderr = stderrTail;
      const error = new SshCommandError({
        command,
        exitCode,
        stderr,
        message: normalizeSshErrorMessage(
          proxy ? socketFailureMessage(stderr) : stderr,
          `${label} exited unexpectedly for ${input.target.alias} (exit ${exitCode}).`,
        ),
      });
      return Effect.logWarning(`ssh.${input.role}.process.exited`, {
        ...logFields,
        pid: child.pid,
        exitCode,
        stderr,
      }).pipe(Effect.andThen(Effect.fail(error)));
    }),
  );
  return { child, command, exitFailure };
});

const killSshProcess = (child: ChildProcessSpawner.ChildProcessHandle) =>
  child
    .kill({ killSignal: "SIGTERM", forceKillAfter: TUNNEL_SHUTDOWN_TIMEOUT_MS })
    .pipe(Effect.ignore);

// ssh creates the control socket once the connection is authenticated.
const waitForControlSocket = Effect.fn("ssh/tunnel.waitForControlSocket")(function* (input: {
  readonly target: DesktopSshEnvironmentTarget;
  readonly controlPath: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.exists(input.controlPath).pipe(
    Effect.orElseSucceed(() => false),
    Effect.repeat({
      schedule: Schedule.spaced(Duration.millis(SSH_TUNNEL_FORWARD_PROBE_INTERVAL_MS)),
      until: (exists) => exists,
    }),
    Effect.timeoutOrElse({
      duration: Duration.millis(SSH_TUNNEL_CONNECT_TIMEOUT_MS),
      orElse: () =>
        Effect.fail(
          new SshReadinessError({
            message: `SSH connection to ${input.target.alias} did not come up within ${SSH_TUNNEL_CONNECT_TIMEOUT_MS}ms.`,
          }),
        ),
    }),
  );
});

// One authenticated connection per tunnel entry: the launch, the forward, and
// later commands run over it, which saves a handshake each on slow links.
const startControlMaster = Effect.fn("ssh/tunnel.startControlMaster")(function* (input: {
  readonly socketHelper: string | undefined;
  readonly target: DesktopSshEnvironmentTarget;
  readonly controlPath: string;
  readonly authOptions: SshAuth.SshAuthOptions;
  readonly scope: Scope.Closeable;
}): Effect.fn.Return<
  SshControlMaster,
  SshCommandError | SshInvalidTargetError | SshReadinessError,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> {
  const fs = yield* FileSystem.FileSystem;
  const master = yield* spawnWatchedSsh({
    role: "controlMaster",
    socketHelper: input.socketHelper,
    target: input.target,
    authOptions: input.authOptions,
    scope: input.scope,
    logFields: { controlPath: input.controlPath },
    args: [
      ...baseSshArgs(input.target, { batchMode: input.authOptions.batchMode ?? "no" }),
      // Explicit options override any ControlMaster settings in the user's ssh config.
      "-o",
      "ControlMaster=yes",
      "-o",
      `ControlPath=${input.controlPath}`,
      "-o",
      "ControlPersist=no",
      "-o",
      "ExitOnForwardFailure=yes",
      "-o",
      "ServerAliveInterval=15",
      "-o",
      "ServerAliveCountMax=3",
      "-n",
      "-N",
    ],
  });
  yield* Scope.addFinalizer(
    input.scope,
    killSshProcess(master.child).pipe(
      // A force-killed master cannot remove its own socket.
      Effect.andThen(fs.remove(input.controlPath, { force: true }).pipe(Effect.ignore)),
    ),
  );
  yield* Effect.raceFirst(
    waitForControlSocket({ target: input.target, controlPath: input.controlPath }),
    master.exitFailure,
  ).pipe(
    Effect.tap(() =>
      Effect.logInfo("ssh.controlMaster.ready", {
        ...sshTargetLogFields(input.target),
        pid: master.child.pid,
        controlPath: input.controlPath,
      }),
    ),
    Effect.onExit((exit) => (Exit.isSuccess(exit) ? Effect.void : killSshProcess(master.child))),
  );
  return { ...master, controlPath: input.controlPath };
});

const startSshTunnel = Effect.fn("ssh/tunnel.startSshTunnel")(function* (input: {
  readonly key: string;
  readonly resolvedTarget: DesktopSshEnvironmentTarget;
  readonly remotePort: number;
  readonly localPort: number;
  readonly httpBaseUrl: string;
  readonly wsBaseUrl: string;
  readonly authOptions: SshAuth.SshAuthOptions;
  readonly remoteServerKind: "external" | "managed" | null;
  readonly controlMaster: SshControlMaster | null;
  readonly borrowedControlPath: string | null;
  readonly scope: Scope.Closeable;
}): Effect.fn.Return<
  SshTunnelEntry,
  SshCommandError | SshInvalidTargetError | SshReadinessError,
  | ChildProcessSpawner.ChildProcessSpawner
  | Digest.Digest
  | FileSystem.FileSystem
  | Path.Path
  | HttpClient.HttpClient
  | NetService.NetService
> {
  const forward = `${input.localPort}:127.0.0.1:${input.remotePort}`;
  const logFields = {
    localPort: input.localPort,
    remotePort: input.remotePort,
    remoteServerKind: input.remoteServerKind,
    httpBaseUrl: input.httpBaseUrl,
  };
  const controlPath = input.controlMaster?.controlPath ?? input.borrowedControlPath ?? undefined;
  const borrowedForward = `127.0.0.1:${forward}`;
  if (input.borrowedControlPath !== null) {
    const services = yield* Effect.context<
      ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
    >();
    // A borrowed master outlives our mux client and keeps its forward until cancelled.
    yield* Scope.addFinalizer(
      input.scope,
      runSshCommand(input.resolvedTarget, {
        controlPath: input.borrowedControlPath,
        preHostArgs: ["-O", "cancel", "-L", borrowedForward],
      }).pipe(Effect.provide(services), Effect.ignore),
    );
  }
  // The master owns the forward, so its exit is the tunnel's exit.
  const tunnel =
    input.controlMaster ??
    (yield* spawnWatchedSsh({
      role: "tunnel",
      target: input.resolvedTarget,
      authOptions: input.authOptions,
      scope: input.scope,
      logFields,
      ...(input.borrowedControlPath === null
        ? {}
        : { remoteCommand: "sh -c 'exec cat >/dev/null'" }),
      args:
        input.borrowedControlPath !== null
          ? [
              ...baseSshArgs(input.resolvedTarget, { batchMode: "yes" }),
              ...controlMasterArgs(input.borrowedControlPath),
              "-o",
              "ExitOnForwardFailure=yes",
              "-o",
              "ControlMaster=no",
              "-T",
              "-L",
              borrowedForward,
            ]
          : [
              ...baseSshArgs(input.resolvedTarget, {
                batchMode: input.authOptions.batchMode ?? "no",
              }),
              "-o",
              "ExitOnForwardFailure=yes",
              "-o",
              "ControlMaster=no",
              "-o",
              "ControlPath=none",
              "-o",
              "ControlPersist=no",
              "-o",
              "ServerAliveInterval=15",
              "-o",
              "ServerAliveCountMax=3",
              "-n",
              "-N",
              "-L",
              forward,
            ],
    }));
  const { child } = tunnel;
  const tunnelCommand = tunnel.command;
  const forwardReady: Effect.Effect<
    void,
    SshCommandError | SshInvalidTargetError | SshReadinessError,
    | ChildProcessSpawner.ChildProcessSpawner
    | FileSystem.FileSystem
    | Path.Path
    | NetService.NetService
  > =
    input.controlMaster === null
      ? waitForTunnelForward({ target: input.resolvedTarget, localPort: input.localPort })
      : runSshCommand(input.resolvedTarget, {
          preHostArgs: ["-O", "forward", "-L", forward],
          controlPath,
          batchMode: "yes",
          timeoutMs: SSH_CONTROL_COMMAND_TIMEOUT_MS,
        }).pipe(Effect.asVoid);
  const tunnelEntry: SshTunnelEntry = {
    key: input.key,
    target: input.resolvedTarget,
    remotePort: input.remotePort,
    remoteServerKind: input.remoteServerKind,
    localPort: input.localPort,
    httpBaseUrl: input.httpBaseUrl,
    wsBaseUrl: input.wsBaseUrl,
    controlPath: controlPath ?? null,
    process: child,
    scope: input.scope,
  };
  // The launch only reports a server that answered on the host, and a forward added
  // to a live master listens at once, so a probe through it would only cost round trips.
  yield* Effect.raceFirst(
    forwardReady.pipe(
      Effect.andThen(
        input.controlMaster === null
          ? waitForHttpReady({
              baseUrl: input.httpBaseUrl,
              timeoutMs: SSH_READY_TIMEOUT_MS,
              probeTimeoutMs: SSH_TUNNEL_READY_PROBE_TIMEOUT_MS,
            })
          : Effect.void,
      ),
    ),
    tunnel.exitFailure,
  ).pipe(
    Effect.tap(() =>
      Effect.logInfo("ssh.tunnel.ready", {
        ...sshTargetLogFields(input.resolvedTarget),
        command: tunnelCommand,
        pid: child.pid,
        ...logFields,
        controlPath: controlPath ?? null,
      }),
    ),
    Effect.tapError((cause) =>
      Effect.gen(function* () {
        const net = yield* NetService.NetService;
        const processRunningExit = yield* Effect.exit(child.isRunning);
        const localPortAvailableExit = yield* Effect.exit(
          net.canListenOnHost(input.localPort, "127.0.0.1"),
        );
        const remoteLogTailExit = yield* Effect.exit(
          readRemoteServerLogTail(input.resolvedTarget, { ...input.authOptions, controlPath }),
        );
        const processRunning = Exit.isSuccess(processRunningExit) ? processRunningExit.value : null;
        const localPortAvailable = Exit.isSuccess(localPortAvailableExit)
          ? localPortAvailableExit.value
          : null;
        const remoteLogTail = Exit.isSuccess(remoteLogTailExit)
          ? remoteLogTailExit.value || null
          : null;
        yield* Effect.logWarning("ssh.tunnel.ready.failed", {
          ...sshTargetLogFields(input.resolvedTarget),
          command: tunnelCommand,
          pid: child.pid,
          processRunning,
          ...(Exit.isSuccess(processRunningExit)
            ? {}
            : { processRunningError: processRunningExit.cause }),
          localPort: input.localPort,
          localPortListening: localPortAvailable === null ? null : !localPortAvailable,
          remotePort: input.remotePort,
          httpBaseUrl: input.httpBaseUrl,
          ...(Exit.isSuccess(localPortAvailableExit)
            ? {}
            : { localPortProbeError: localPortAvailableExit.cause }),
          ...(remoteLogTail === null ? {} : { remoteLogTail }),
          ...(Exit.isSuccess(remoteLogTailExit)
            ? {}
            : { remoteLogTailError: remoteLogTailExit.cause }),
          cause,
        });
      }),
    ),
    Effect.onExit((exit) => (Exit.isSuccess(exit) ? Effect.void : killSshProcess(child))),
  );
  return tunnelEntry;
});

const makeSshEnvironmentManager = Effect.fn("ssh/tunnel.SshEnvironmentManager.make")(function* (
  options: SshEnvironmentManagerOptions = {},
): Effect.fn.Return<SshEnvironmentManagerShape, never, Scope.Scope> {
  const managerScope = yield* Scope.Scope;
  const tunnels = new Map<string, SshTunnelEntry>();
  const tunnelClaims = new Map<string, SshTunnelEntry>();
  const pendingClaims = new Map<SshTunnelEntry, { claims: Set<string>; retained: boolean }>();
  const targetLocks = yield* KeyedLock.make<string>();
  const authSecrets = new Map<string, string>();
  // Disconnect cancels a connect queued or running for the same target, so a
  // stuck launch cannot keep Switch off or Remove waiting behind it.
  const connectCancellations = new Map<string, Deferred.Deferred<void>>();
  const connectCancellation = (key: string) => {
    let cancellation = connectCancellations.get(key);
    if (cancellation === undefined) {
      cancellation = Deferred.makeUnsafe<void>();
      connectCancellations.set(key, cancellation);
    }
    return cancellation;
  };
  const resolveLauncherId = options.resolveLauncherId ?? Effect.succeed(null);

  // Keep one lock per target so reconnect cannot reuse a server while stop is pending.
  const withTargetLock = Effect.fn("ssh/tunnel.withTargetLock")(function* <A, E, R>(
    key: string,
    effect: Effect.Effect<A, E, R>,
  ): Effect.fn.Return<A, E, R> {
    return yield* targetLocks.withLock(key, effect);
  });

  const closeTunnelEntry = Effect.fn("ssh/tunnel.closeTunnelEntry")(function* (
    entry: SshTunnelEntry,
  ) {
    yield* Effect.logDebug("ssh.tunnel.close.start", {
      ...sshTargetLogFields(entry.target),
      key: entry.key,
      localPort: entry.localPort,
      remotePort: entry.remotePort,
    });
    yield* Scope.close(entry.scope, Exit.void).pipe(Effect.ignore);
    yield* Effect.logInfo("ssh.tunnel.close.succeeded", {
      ...sshTargetLogFields(entry.target),
      key: entry.key,
      localPort: entry.localPort,
      remotePort: entry.remotePort,
    });
  });

  const settleTunnelClaim = Effect.fn("ssh/tunnel.settleTunnelClaim")(function* (
    entry: SshTunnelEntry,
    claim: string,
    retain: boolean,
  ) {
    const pending = pendingClaims.get(entry);
    if (!pending?.claims.delete(claim)) return;
    tunnelClaims.delete(claim);
    pending.retained ||= retain;
    if (pending.claims.size > 0) return;
    pendingClaims.delete(entry);
    if (!pending.retained && tunnels.get(entry.key) === entry) {
      // An alias can move during onboarding. Close this forward without dialing the alias again.
      tunnels.delete(entry.key);
      yield* closeTunnelEntry(entry);
    }
  });

  const finishTunnelClaim = Effect.fn("ssh/tunnel.finishTunnelClaim")(function* (
    claim: string,
    retain: boolean,
  ) {
    const entry = tunnelClaims.get(claim);
    if (entry === undefined) return;
    yield* withTargetLock(
      entry.key,
      settleTunnelClaim(entry, claim, retain).pipe(Effect.uninterruptible),
    );
  });

  const closeAllTunnels = Effect.sync(() => [...tunnels.values()]).pipe(
    Effect.flatMap((entries) =>
      Effect.forEach(entries, closeTunnelEntry, { concurrency: "unbounded" }),
    ),
    Effect.ignore,
  );

  yield* Scope.addFinalizer(managerScope, closeAllTunnels);

  const promptForPassword = Effect.fn("ssh/tunnel.promptForPassword")(function* (
    target: DesktopSshEnvironmentTarget,
    attempt: number,
  ): Effect.fn.Return<
    string,
    SshInvalidTargetError | SshPasswordPromptError,
    SshAuth.SshPasswordPrompt
  > {
    const promptService = yield* SshAuth.SshPasswordPrompt;
    const hostSpec = yield* buildSshHostSpecEffect(target);
    if (!promptService.isAvailable) {
      yield* Effect.logWarning("ssh.auth.passwordPrompt.unavailable", {
        ...sshTargetLogFields(target),
        attempt,
      });
      return yield* new SshPasswordPromptError({
        message: `SSH authentication failed for ${hostSpec}.`,
      });
    }

    yield* Effect.logInfo("ssh.auth.passwordPrompt.request", {
      ...sshTargetLogFields(target),
      attempt,
    });
    const password = yield* promptService.request({
      attempt,
      destination: target.alias.trim() || target.hostname.trim(),
      username: target.username,
      prompt: `Enter the SSH password or verification code for ${hostSpec}.`,
    });
    if (password === null) {
      yield* Effect.logWarning("ssh.auth.passwordPrompt.cancelled", {
        ...sshTargetLogFields(target),
        attempt,
      });
      return yield* new SshPasswordPromptError({
        message: `SSH authentication cancelled for ${hostSpec}.`,
      });
    }
    yield* Effect.logInfo("ssh.auth.passwordPrompt.received", {
      ...sshTargetLogFields(target),
      attempt,
    });
    return password;
  });

  const handleSshAuthFailure = Effect.fn("ssh/tunnel.runWithSshAuthAttempt.handleFailure")(
    function* <T>(
      input: SshAuthAttemptInput<T> & {
        readonly error: SshEnvironmentEffectError;
      },
    ): Effect.fn.Return<T, SshEnvironmentEffectError, SshEnvironmentEffectContext> {
      if (!SshAuth.isSshAuthFailure(input.error)) {
        return yield* input.error;
      }

      yield* Effect.logWarning("ssh.auth.failed", {
        ...sshTargetLogFields(input.target),
        key: input.key,
        promptCount: input.promptCount,
        cause: input.error,
      });
      const promptService = yield* SshAuth.SshPasswordPrompt;
      if (!promptService.isAvailable) {
        return yield* input.error;
      }
      if (input.authSecret !== null) {
        authSecrets.delete(input.key);
      }
      if (input.promptCount >= 2 || SshAuth.isSshAgentSigningFailure(input.error)) {
        return yield* input.error;
      }

      const nextPromptCount = input.promptCount + 1;
      const nextAuthSecret = yield* promptForPassword(input.target, nextPromptCount);
      authSecrets.set(input.key, nextAuthSecret);
      return yield* runWithSshAuthAttempt({
        ...input,
        promptCount: nextPromptCount,
        authSecret: nextAuthSecret,
      });
    },
  );

  const runWithSshAuthAttempt = Effect.fn("ssh/tunnel.runWithSshAuthAttempt")(function* <T>(
    input: SshAuthAttemptInput<T>,
  ): Effect.fn.Return<T, SshEnvironmentEffectError, SshEnvironmentEffectContext> {
    const promptService = yield* SshAuth.SshPasswordPrompt;
    const authOptions =
      input.authSecret === null
        ? {
            batchMode: promptService.isAvailable ? ("yes" as const) : ("no" as const),
            interactiveAuth: !promptService.isAvailable,
          }
        : {
            authSecret: input.authSecret,
            batchMode: "no" as const,
            interactiveAuth: true,
          };

    return yield* input
      .operation(authOptions)
      .pipe(Effect.catch((error) => handleSshAuthFailure({ ...input, error })));
  });

  const runWithSshAuth = Effect.fn("ssh/tunnel.runWithSshAuth")(function* <T>(
    input: SshAuthOperationInput<T>,
  ): Effect.fn.Return<T, SshEnvironmentEffectError, SshEnvironmentEffectContext> {
    return yield* runWithSshAuthAttempt({
      ...input,
      promptCount: 0,
      authSecret: authSecrets.get(input.key) ?? null,
    });
  });

  // A master left by a crashed app would hold its connection open indefinitely.
  // Runs once, before this manager creates a socket of its own.
  const sweepStaleControlMasters = yield* Effect.cached(
    Effect.gen(function* () {
      const directory = options.controlSocketDirectory;
      if (directory === undefined || (yield* HostProcess.Platform) === "win32") return;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const names = yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed(() => []));
      yield* Effect.forEach(
        names,
        (name) => {
          const controlPath = path.join(directory, name);
          return runSshCommand(STALE_CONTROL_TARGET, {
            preHostArgs: ["-F", "/dev/null", "-O", "exit"],
            controlPath,
            batchMode: "yes",
            timeoutMs: SSH_CONTROL_COMMAND_TIMEOUT_MS,
          }).pipe(
            Effect.ignore,
            Effect.andThen(fs.remove(controlPath, { force: true }).pipe(Effect.ignore)),
          );
        },
        { concurrency: "unbounded", discard: true },
      );
      if (names.length > 0) {
        yield* Effect.logInfo("ssh.controlMaster.staleSwept", { count: names.length });
      }
    }).pipe(Effect.withSpan("ssh/tunnel.sweepStaleControlMasters")),
  );

  // Each entry gets a fresh socket name, so a replacement tunnel never joins the
  // master of the tunnel it may replace.
  const makeControlPath = Effect.fn("ssh/tunnel.makeControlPath")(function* (key: string) {
    const directory = options.controlSocketDirectory;
    if (directory === undefined || (yield* HostProcess.Platform) === "win32") return null;
    yield* sweepStaleControlMasters;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const digestService = yield* Digest.Digest;
    const digest = yield* digestService.digest(Digest.sha256, new TextEncoder().encode(key));
    const suffix = (yield* Random.nextIntBetween(0, 0xffff_ffff)).toString(16).padStart(8, "0");
    const controlPath = path.join(directory, `${Hex.encode(digest).slice(0, 8)}-${suffix}`);
    // ssh splits option values at whitespace and expands % tokens.
    if (
      new TextEncoder().encode(controlPath).length > SSH_CONTROL_PATH_MAX_BYTES ||
      /[\s%"]/u.test(controlPath)
    ) {
      yield* Effect.logInfo("ssh.controlMaster.unavailable", { controlPath, reason: "path" });
      return null;
    }
    const created = yield* Effect.exit(
      fs.makeDirectory(directory, { recursive: true, mode: 0o700 }),
    );
    if (Exit.isFailure(created)) {
      yield* Effect.logWarning("ssh.controlMaster.unavailable", {
        controlPath,
        reason: "directory",
        cause: created.cause,
      });
      return null;
    }
    return controlPath;
  });

  const createTunnelEntry = Effect.fn("ssh/tunnel.ensureTunnelEntry.create")(function* (input: {
    readonly key: string;
    readonly resolvedTarget: DesktopSshEnvironmentTarget;
    readonly runner?: RemoteT3RunnerOptions;
  }): Effect.fn.Return<SshTunnelEntry, SshEnvironmentEffectError, SshEnvironmentEffectContext> {
    yield* Effect.logDebug("ssh.environment.tunnel.create.start", {
      ...sshTargetLogFields(input.resolvedTarget),
      ...sshRunnerLogFields(input.runner),
      key: input.key,
    });
    const entryScope = yield* Scope.make("sequential");
    return yield* Effect.gen(function* () {
      const controlPath = yield* makeControlPath(input.key);
      let borrowedControlPath: string | null = null;
      const controlMaster =
        controlPath === null
          ? null
          : yield* runWithSshAuth({
              key: input.key,
              target: input.resolvedTarget,
              operation: (authOptions) =>
                startControlMaster({
                  socketHelper: options.socketHelper,
                  target: input.resolvedTarget,
                  controlPath,
                  authOptions,
                  scope: entryScope,
                }).pipe(
                  Effect.catchIf(SshAuth.isSshAuthFailure, (error) =>
                    findLiveControlPath(input.resolvedTarget).pipe(
                      Effect.flatMap((path) => {
                        if (path === null) return Effect.fail(error);
                        borrowedControlPath = path;
                        return Effect.succeed(null);
                      }),
                    ),
                  ),
                ),
            }).pipe(
              Effect.catchIf(isControlSocketFailure, (cause) =>
                Effect.logWarning("ssh.controlMaster.unavailable", {
                  ...sshTargetLogFields(input.resolvedTarget),
                  controlPath,
                  reason: "socket",
                  cause,
                }).pipe(Effect.as(null)),
              ),
            );
      const connection = {
        controlPath: controlMaster?.controlPath ?? borrowedControlPath ?? undefined,
      };
      const launcherId =
        options.resolveLauncherId === undefined ? null : yield* options.resolveLauncherId;
      const remoteLaunch = yield* runWithSshAuth({
        key: input.key,
        target: input.resolvedTarget,
        operation: (authOptions) =>
          launchOrReuseRemoteServer(
            input.resolvedTarget,
            { ...authOptions, ...connection },
            input.runner,
            launcherId,
          ),
      });
      const remotePort = remoteLaunch.remotePort;
      yield* Effect.logDebug("ssh.environment.remotePort.ready", {
        ...sshTargetLogFields(input.resolvedTarget),
        key: input.key,
        remotePort,
        remoteServerKind: remoteLaunch.remoteServerKind,
      });
      const localPort = yield* reserveLocalTunnelPort();
      const httpBaseUrl = `http://127.0.0.1:${localPort}/`;
      const wsBaseUrl = `ws://127.0.0.1:${localPort}/`;
      yield* Effect.logDebug("ssh.environment.localPort.reserved", {
        ...sshTargetLogFields(input.resolvedTarget),
        key: input.key,
        localPort,
        remotePort,
      });
      const tunnelEntry = yield* runWithSshAuth({
        key: input.key,
        target: input.resolvedTarget,
        operation: (authOptions) => {
          const start = (borrowedControlPath: string | null) =>
            startSshTunnel({
              key: input.key,
              resolvedTarget: input.resolvedTarget,
              remotePort,
              localPort,
              httpBaseUrl,
              wsBaseUrl,
              authOptions,
              remoteServerKind: remoteLaunch.remoteServerKind,
              controlMaster,
              borrowedControlPath,
              scope: entryScope,
            });
          return start(borrowedControlPath).pipe(
            Effect.catchIf(
              (error) =>
                controlMaster === null &&
                borrowedControlPath === null &&
                SshAuth.isSshAuthFailure(error),
              (error) =>
                findLiveControlPath(input.resolvedTarget).pipe(
                  Effect.flatMap((path) => (path === null ? Effect.fail(error) : start(path))),
                ),
            ),
          );
        },
      });
      // Closing a tunnel, including when the app quits, leaves the remote server
      // running: agent turns may be working there. Only disconnect stops it.
      yield* Scope.addFinalizer(
        entryScope,
        Effect.suspend(() => {
          const pending = pendingClaims.get(tunnelEntry);
          if (pending !== undefined) {
            for (const claim of pending.claims) tunnelClaims.delete(claim);
            pendingClaims.delete(tunnelEntry);
          }
          if (tunnels.get(tunnelEntry.key) === tunnelEntry) {
            tunnels.delete(tunnelEntry.key);
          }
          return tunnelEntry.process.kill({
            killSignal: "SIGTERM",
            forceKillAfter: TUNNEL_SHUTDOWN_TIMEOUT_MS,
          });
        }).pipe(Effect.ignore),
      );
      yield* Effect.logDebug("ssh.environment.tunnel.create.succeeded", {
        ...sshTargetLogFields(input.resolvedTarget),
        key: input.key,
        localPort,
        remotePort,
        controlPath: tunnelEntry.controlPath,
      });
      return tunnelEntry;
    }).pipe(
      Effect.onExit((exit) =>
        Exit.isSuccess(exit) ? Effect.void : Scope.close(entryScope, Exit.void).pipe(Effect.ignore),
      ),
    );
  });

  const tunnelStillForwarding = Effect.fn("ssh/tunnel.tunnelStillForwarding")(function* (
    entry: SshTunnelEntry,
  ) {
    const net = yield* NetService.NetService;
    const processRunning = yield* entry.process.isRunning.pipe(Effect.orElseSucceed(() => false));
    return processRunning && (yield* net.hasListenerOnHost(entry.localPort, "127.0.0.1"));
  });

  // Make before break: the slow tunnel stays in use while a replacement on a new
  // local port comes up, and whichever answers first is kept. The target lock
  // allows one replacement per environment; the loser's ssh is always stopped.
  const raceReplacementTunnel = Effect.fn("ssh/tunnel.raceReplacementTunnel")(function* (input: {
    readonly key: string;
    readonly entry: SshTunnelEntry;
    readonly resolvedTarget: DesktopSshEnvironmentTarget;
    readonly runner?: RemoteT3RunnerOptions;
  }): Effect.fn.Return<SshTunnelEntry, SshEnvironmentEffectError, SshEnvironmentEffectContext> {
    const { key, entry, resolvedTarget } = input;
    const recoveryTimeoutMs = SSH_READY_TIMEOUT_MS + SSH_TUNNEL_REUSE_READY_TIMEOUT_MS;
    const oldRecovers = waitForHttpReady({
      baseUrl: entry.httpBaseUrl,
      timeoutMs: recoveryTimeoutMs,
      probeTimeoutMs: recoveryTimeoutMs,
    }).pipe(Effect.as(entry));
    const replacement = createTunnelEntry({
      key,
      resolvedTarget,
      ...(input.runner === undefined ? {} : { runner: input.runner }),
    });
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        // Interrupting the race stops the replacement, whose scope closes its ssh.
        const winnerExit = yield* Effect.exit(restore(Effect.race(oldRecovers, replacement)));
        if (Exit.isSuccess(winnerExit)) {
          const winner = winnerExit.value;
          if (winner === entry) {
            yield* Effect.logInfo("ssh.environment.tunnel.existing.recovered", {
              ...sshTargetLogFields(resolvedTarget),
              key,
              localPort: entry.localPort,
            });
            return entry;
          }
          tunnels.set(key, winner);
          yield* closeTunnelEntry(entry);
          yield* Effect.logInfo("ssh.environment.tunnel.replaced", {
            ...sshTargetLogFields(resolvedTarget),
            key,
            previousLocalPort: entry.localPort,
            localPort: winner.localPort,
          });
          return winner;
        }
        // Neither answered. A still-live tunnel stays for the next attempt, which
        // races another replacement; ssh keepalives end it if the link is dead.
        if (yield* tunnelStillForwarding(entry)) {
          yield* Effect.logWarning("ssh.environment.tunnel.replacement.failed", {
            ...sshTargetLogFields(resolvedTarget),
            key,
            cause: winnerExit.cause,
          });
          return yield* new SshReadinessError({
            message: `The connection to ${resolvedTarget.alias} is slow, and a new SSH tunnel did not answer either. Keeping the current one and trying again.`,
          });
        }
        tunnels.delete(key);
        yield* closeTunnelEntry(entry);
        return yield* Effect.failCause(winnerExit.cause);
      }),
    );
  });

  const ensureTunnelEntry = Effect.fn("ssh/tunnel.ensureTunnelEntry")(function* (
    key: string,
    resolvedTarget: DesktopSshEnvironmentTarget,
    runner?: RemoteT3RunnerOptions,
  ): Effect.fn.Return<SshTunnelEntry, SshEnvironmentEffectError, SshEnvironmentEffectContext> {
    const entry = tunnels.get(key) ?? null;

    if (entry !== null) {
      yield* Effect.logDebug("ssh.environment.tunnel.existing.check", {
        ...sshTargetLogFields(resolvedTarget),
        key,
        localPort: entry.localPort,
        remotePort: entry.remotePort,
      });
      // A probe still in flight at the deadline also went unanswered.
      let unanswered = true;
      const readinessExit = yield* Effect.exit(
        waitForHttpReady({
          baseUrl: entry.httpBaseUrl,
          timeoutMs: SSH_TUNNEL_REUSE_READY_TIMEOUT_MS,
          probeTimeoutMs: Math.min(
            SSH_TUNNEL_READY_PROBE_TIMEOUT_MS,
            SSH_TUNNEL_REUSE_READY_TIMEOUT_MS,
          ),
          onProbeFailure: (timedOut) => {
            unanswered = timedOut;
          },
        }),
      );
      if (Exit.isSuccess(readinessExit)) {
        yield* Effect.logDebug("ssh.environment.tunnel.reused", {
          ...sshTargetLogFields(resolvedTarget),
          key,
          localPort: entry.localPort,
          remotePort: entry.remotePort,
        });
        return entry;
      }
      // Unanswered probes through a live ssh process and local forward may be a
      // slow link rather than a dead tunnel, so keep it and race a replacement.
      // A refused forward (after sleep), an exited ssh, or a server error is dead.
      if (unanswered && (yield* tunnelStillForwarding(entry))) {
        yield* Effect.logWarning("ssh.environment.tunnel.existing.slow", {
          ...sshTargetLogFields(resolvedTarget),
          key,
          localPort: entry.localPort,
          remotePort: entry.remotePort,
          cause: readinessExit.cause,
        });
        return yield* raceReplacementTunnel({
          key,
          entry,
          resolvedTarget,
          ...(runner === undefined ? {} : { runner }),
        });
      }
      yield* Effect.logWarning("ssh.environment.tunnel.existing.stale", {
        ...sshTargetLogFields(resolvedTarget),
        key,
        localPort: entry.localPort,
        remotePort: entry.remotePort,
        cause: readinessExit.cause,
      });
      tunnels.delete(key);
      yield* closeTunnelEntry(entry);
    }

    const created = yield* createTunnelEntry({
      key,
      resolvedTarget,
      ...(runner === undefined ? {} : { runner }),
    }).pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("ssh.environment.tunnel.create.failed", {
          ...sshTargetLogFields(resolvedTarget),
          key,
          cause,
        }),
      ),
    );
    tunnels.set(key, created);
    return created;
  });

  const ensureEnvironment = Effect.fn("ssh/tunnel.ensureEnvironment")(function* (
    target: DesktopSshEnvironmentTarget,
    requestOptions?: DesktopSshEnvironmentEnsureOptions,
  ): Effect.fn.Return<
    DesktopSshEnvironmentBootstrap,
    SshEnvironmentEffectError,
    SshEnvironmentEffectContext
  > {
    yield* Effect.logInfo("ssh.environment.ensure.start", {
      ...sshTargetLogFields(target),
      issuePairingToken: requestOptions?.issuePairingToken === true,
    });
    const baseResolved = yield* resolveSshTarget(target.alias || target.hostname);
    const resolvedTarget: DesktopSshEnvironmentTarget = {
      ...baseResolved,
      ...(target.username !== null ? { username: target.username } : {}),
      ...(target.port !== null ? { port: target.port } : {}),
    };
    const key = targetConnectionKey(resolvedTarget);
    yield* Effect.logDebug("ssh.environment.target.resolved", {
      ...sshTargetLogFields(resolvedTarget),
      key,
    });
    const runner =
      options.resolveCliRunner === undefined ? undefined : yield* options.resolveCliRunner;
    yield* Effect.logDebug("ssh.environment.runner.resolved", {
      ...sshTargetLogFields(resolvedTarget),
      ...sshRunnerLogFields(runner),
      key,
    });
    const cancellation = connectCancellation(key);
    const connect = withTargetLock(
      key,
      Effect.gen(function* () {
        const claim =
          requestOptions?.claimTunnel === true
            ? yield* (yield* SecureRandom.SecureRandom).uuidV4()
            : undefined;
        const previous = tunnels.get(key);
        const entry = yield* ensureTunnelEntry(key, resolvedTarget, runner);
        let pending = pendingClaims.get(entry);
        if (claim !== undefined) {
          if (pending === undefined) {
            pending = { claims: new Set(), retained: previous === entry };
            pendingClaims.set(entry, pending);
          }
          pending.claims.add(claim);
          tunnelClaims.set(claim, entry);
        } else if (pending !== undefined) {
          pending.retained = true;
        }

        const pairingResult = requestOptions?.issuePairingToken
          ? yield* runWithSshAuth({
              key,
              target: entry.target,
              operation: (authOptions) =>
                issueRemotePairingToken(
                  entry.target,
                  { ...authOptions, controlPath: entry.controlPath ?? undefined },
                  runner,
                ),
            }).pipe(
              Effect.onExit((exit) =>
                Exit.isFailure(exit) && claim !== undefined
                  ? settleTunnelClaim(entry, claim, false)
                  : Effect.void,
              ),
            )
          : null;
        const pairingToken = pairingResult?.credential ?? null;

        yield* Effect.logInfo("ssh.environment.ensure.succeeded", {
          ...sshTargetLogFields(entry.target),
          key,
          localPort: entry.localPort,
          remotePort: entry.remotePort,
          remoteServerKind: entry.remoteServerKind,
          issuedPairingToken: pairingToken !== null,
        });
        return {
          // Callers save this target; a port ssh -G resolved would pin the alias's current Port.
          target: { ...entry.target, port: target.port },
          httpBaseUrl: entry.httpBaseUrl,
          wsBaseUrl: entry.wsBaseUrl,
          pairingToken,
          ...(claim === undefined ? {} : { tunnelClaim: claim }),
          remotePort: entry.remotePort,
          ...(entry.remoteServerKind ? { remoteServerKind: entry.remoteServerKind } : {}),
        };
      }),
    );
    return yield* Effect.raceFirst(
      connect,
      Deferred.await(cancellation).pipe(
        Effect.andThen(
          Effect.fail(
            new SshLaunchError({
              message: `Connecting to ${resolvedTarget.alias} stopped because it was disconnected.`,
              stdout: "",
            }),
          ),
        ),
      ),
    );
  });

  const disconnectEnvironment = Effect.fn("ssh/tunnel.disconnectEnvironment")(function* (
    target: DesktopSshEnvironmentTarget,
  ): Effect.fn.Return<void, SshEnvironmentEffectError, SshEnvironmentEffectContext> {
    yield* Effect.logInfo("ssh.environment.disconnect.start", sshTargetLogFields(target));
    const baseResolved = yield* resolveSshTarget(target.alias || target.hostname);
    const resolvedTarget: DesktopSshEnvironmentTarget = {
      ...baseResolved,
      ...(target.username !== null ? { username: target.username } : {}),
      ...(target.port !== null ? { port: target.port } : {}),
    };
    const key = targetConnectionKey(resolvedTarget);
    const pendingConnect = connectCancellations.get(key);
    if (pendingConnect !== undefined) {
      connectCancellations.delete(key);
      yield* Deferred.succeed(pendingConnect, undefined);
    }
    yield* withTargetLock(
      key,
      Effect.gen(function* () {
        const entry = tunnels.get(key) ?? null;
        yield* Effect.logDebug("ssh.environment.disconnect.targetResolved", {
          ...sshTargetLogFields(resolvedTarget),
          key,
          hasTunnel: entry !== null,
        });
        // Stop over the tunnel's live master rather than a new connection, then close it.
        const controlPath =
          entry !== null &&
          entry.controlPath !== null &&
          (yield* entry.process.isRunning.pipe(Effect.orElseSucceed(() => false)))
            ? entry.controlPath
            : undefined;
        const launcherId = yield* resolveLauncherId;
        const stop = runWithSshAuth({
          key,
          target: resolvedTarget,
          operation: (authOptions) =>
            stopRemoteServer(resolvedTarget, { ...authOptions, controlPath }, launcherId),
        });
        const closeEntry =
          entry === null
            ? Effect.void
            : Effect.gen(function* () {
                tunnels.delete(key);
                yield* closeTunnelEntry(entry);
              }).pipe(Effect.uninterruptible);
        if (controlPath === undefined) {
          yield* closeEntry;
          yield* stop;
        } else {
          yield* stop.pipe(Effect.ensuring(closeEntry));
        }
        yield* Effect.logInfo("ssh.environment.disconnect.succeeded", {
          ...sshTargetLogFields(resolvedTarget),
          key,
        });
      }),
    );
  });

  return SshEnvironmentManager.of({
    ensureEnvironment,
    finishTunnelClaim,
    disconnectEnvironment,
    closeAllTunnels,
  });
});

/**
 * @effect-expect-leaking ChildProcessSpawner | Digest | FileSystem | HttpClient | NetService | Path | SecureRandom | SshPasswordPrompt
 */
export class SshEnvironmentManager extends Context.Service<
  SshEnvironmentManager,
  SshEnvironmentManagerShape
>()("@t3tools/ssh/tunnel/SshEnvironmentManager") {
  static readonly layer = (options: SshEnvironmentManagerOptions = {}) =>
    Layer.effect(SshEnvironmentManager, makeSshEnvironmentManager(options));
}
