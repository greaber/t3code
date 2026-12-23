import { DESKTOP_UPDATE_RESTART_MARKER_FILE } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import {
  SERVICE_STATE_FILE,
  SERVICE_STOP_MARKER_FILE,
  compareExactServiceVersions,
  parseServiceState,
  serviceStateHasPendingUpdate,
} from "./serviceProtocol.ts";

const DESKTOP_UPDATE_RESTART_MARKER_TTL = Duration.minutes(1);

export const isFreshRestartMarker = (at: number, now: number) =>
  now - at < Duration.toMillis(DESKTOP_UPDATE_RESTART_MARKER_TTL);

export const pendingServiceUpdateExists = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runtimeDir = path.join(config.baseDir, "runtime");
  const stateText = yield* fs
    .readFileString(path.join(runtimeDir, SERVICE_STATE_FILE))
    .pipe(Effect.option);
  return Option.isSome(stateText) && serviceStateHasPendingUpdate(stateText.value);
});

// The last release that cannot see a parked Claude. It would start a second one beside it.
const LAST_WITHOUT_CLAUDE_HANDOFF = "0.1.13-grant.35";

/** Whether the version this restart starts can rejoin Claude. Without a launcher it is this one. */
export const nextServerRejoinsClaude = Effect.fn("updateHandoff.nextServerRejoinsClaude")(
  function* (runningVersion: string) {
    const config = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const state = yield* fs
      .readFileString(path.join(config.baseDir, "runtime", SERVICE_STATE_FILE))
      .pipe(
        Effect.map(parseServiceState),
        Effect.orElseSucceed(() => undefined),
      );
    const next =
      state?.update?.status === "pending" ? state.update.targetVersion : state?.activeVersion;
    return (
      next === undefined ||
      next === runningVersion ||
      // Upstream releases have no such handoff, whatever their number.
      (/-grant\.\d+$/.test(next) &&
        compareExactServiceVersions(next, LAST_WITHOUT_CLAUDE_HANDOFF) > 0)
    );
  },
);

export const pendingUpdateHandoffExists = Effect.gen(function* () {
  if (!(yield* pendingServiceUpdateExists)) {
    return false;
  }
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runtimeDir = path.join(config.baseDir, "runtime");
  const stopping = yield* fs
    .exists(path.join(runtimeDir, SERVICE_STOP_MARKER_FILE))
    .pipe(Effect.orElseSucceed(() => false));
  return !stopping;
});

// Tunnel and provider finalizers can run in either order. Consume once on disk so a
// second server never inherits the intent, but let both owners observe it on this one.
const restartMarkers = new WeakMap<ServerConfig.ServerConfig["Service"], number>();
const readRestartMarker = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const observed = restartMarkers.get(config);
  if (observed !== undefined) return isFreshRestartMarker(observed, yield* Clock.currentTimeMillis);
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const markerPath = path.join(config.baseDir, "runtime", DESKTOP_UPDATE_RESTART_MARKER_FILE);
  const marker = yield* fs.stat(markerPath).pipe(Effect.option);
  if (Option.isNone(marker)) {
    const concurrent = restartMarkers.get(config);
    return (
      concurrent !== undefined && isFreshRestartMarker(concurrent, yield* Clock.currentTimeMillis)
    );
  }
  const timestamp = Option.getOrUndefined(marker.value.mtime)?.getTime();
  if (timestamp !== undefined) restartMarkers.set(config, timestamp);
  yield* fs.remove(markerPath).pipe(Effect.ignore);
  return timestamp !== undefined && isFreshRestartMarker(timestamp, yield* Clock.currentTimeMillis);
});

export const desktopUpdateRestartPending = readRestartMarker;
export const plannedRestart = Effect.gen(function* () {
  return (yield* readRestartMarker) || (yield* pendingUpdateHandoffExists);
});
