import * as NodeSqlite from "node:sqlite";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";

import { runServicePreflight } from "../cloud/servicePreflight.ts";
import {
  compareExactServiceVersions,
  decodeServiceLauncherContext,
  SERVICE_LAUNCHER_CONTEXT_ENV,
} from "../cloud/serviceProtocol.ts";

const encodeResult = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

// The old app updater calls the incoming executable, but ignores codexHandoff.
// Refuse a live transition here, before the old launcher stops the serving child.
function idleForLegacyUpdate(databasePath: string): boolean {
  try {
    using db = new NodeSqlite.DatabaseSync(databasePath, { readOnly: true });
    return (
      db
        .prepare(`
        SELECT 1 FROM orchestration_v2_projection_runs
        WHERE status IN ('preparing','starting','running','waiting')
        UNION ALL
        SELECT 1 FROM orchestration_v2_projection_provider_turns
        WHERE status NOT IN ('completed','cancelled','interrupted','failed','rolled_back')
        LIMIT 1
      `)
        .get() === undefined
    );
  } catch {
    return false;
  }
}

export const servicePreflightCommand = Command.make("__service-preflight", {
  databasePath: Flag.String("database-path"),
  launcherProtocol: Flag.Int("launcher-protocol"),
}).pipe(
  Command.unlisted,
  Command.withHandler(({ databasePath, launcherProtocol }) =>
    Effect.gen(function* () {
      const result = runServicePreflight({ databasePath, launcherProtocol });
      const environment = yield* HostProcess.Environment;
      const source = environment[SERVICE_LAUNCHER_CONTEXT_ENV];
      if (
        result.status === "ready" &&
        (yield* HostProcess.Platform) === "linux" &&
        environment.T3CODE_DURABLE_CODEX === "1" &&
        // A CLI in an agent thread can inherit the serving process's launcher context.
        !environment.T3CODE_THREAD_ID?.trim() &&
        source !== undefined
      ) {
        const context = decodeServiceLauncherContext(source);
        if (
          (!context || compareExactServiceVersions(context.childVersion, "0.1.13-grant.27") < 0) &&
          !idleForLegacyUpdate(databasePath)
        ) {
          return {
            status: "blocked",
            version: result.version,
            reason: "This update changes how Codex reconnects. Retry when the server is idle.",
          };
        }
      }
      return {
        ...result,
        // Bump when a parked host, Codex launch identity or turn snapshot from
        // earlier releases can no longer be adopted without restarting the turn.
        codexHandoff: 2,
      };
    }).pipe(Effect.flatMap(encodeResult), Effect.flatMap(Console.log)),
  ),
);
