import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import { CLAUDE_HANDOFF_FORMAT } from "../orchestration-v2/Adapters/ClaudeHandoff.ts";
import { pinnedRuntimeVersionsDir } from "./pinnedRuntime.ts";

/** Written next to a staged version from its own preflight answer. */
export const HANDOFF_FORMATS_FILE = "handoff.json";

const HandoffFormats = Schema.Struct({
  codexHandoff: Schema.optional(Schema.Int),
  claudeHandoff: Schema.optional(Schema.Int),
});
const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(HandoffFormats));

/** The parked sessions this version can take over. A different number means it cannot. */
export const HANDOFF_FORMATS = {
  // Bump when a parked host, Codex launch identity or turn snapshot from
  // earlier releases can no longer be adopted without restarting the turn.
  codexHandoff: 2,
  claudeHandoff: CLAUDE_HANDOFF_FORMAT,
};

const NUMBER_OF: Readonly<Record<string, keyof typeof HANDOFF_FORMATS>> = {
  codex: "codexHandoff",
  claudeAgent: "claudeHandoff",
};

/** Which agents a staged version can take over. None, if nothing was recorded for it. */
export const readAdoptedAgents = Effect.fn("handoffFormats.readAdoptedAgents")(function* (
  version: string,
) {
  const { baseDir } = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  const file = path.join(pinnedRuntimeVersionsDir(path, baseDir), version, HANDOFF_FORMATS_FILE);
  const next = yield* (yield* FileSystem.FileSystem).readFileString(file).pipe(
    Effect.flatMap(decode),
    Effect.orElseSucceed((): typeof HandoffFormats.Type => ({})),
  );
  return (driver: string) => {
    const number = NUMBER_OF[driver];
    return number !== undefined && next[number] === HANDOFF_FORMATS[number];
  };
});
