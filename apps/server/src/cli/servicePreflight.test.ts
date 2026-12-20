import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { Command } from "effect/cli";
import * as TestConsole from "effect/testing/TestConsole";

import packageJson from "../../package.json" with { type: "json" };
import { SERVICE_LAUNCHER_CONTEXT_ENV } from "../cloud/serviceProtocol.ts";
import { servicePreflightCommand } from "./servicePreflight.ts";

const launcher = (childVersion: string) => JSON.stringify({ protocol: 4, childVersion });
const old = launcher("0.1.13-grant.26");

it.layer(NodeServices.layer)("Codex handoff preflight", (it) => {
  it.effect("protects the old app update without blocking agent CLI staging", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const databasePath = path.join(yield* fs.makeTempDirectoryScoped(), "state.sqlite");
      using db = new NodeSqlite.DatabaseSync(databasePath);
      db.exec(`
        CREATE TABLE orchestration_v2_projection_runs (status TEXT);
        CREATE TABLE orchestration_v2_projection_provider_turns (status TEXT);
        INSERT INTO orchestration_v2_projection_runs VALUES ('running');
      `);
      const check = (env: NodeJS.ProcessEnv = {}, platform: NodeJS.Platform = "linux") =>
        Command.runWith(servicePreflightCommand, { version: packageJson.version })([
          "--database-path",
          databasePath,
          "--launcher-protocol",
          "4",
        ]).pipe(
          Effect.andThen(TestConsole.logLines),
          Effect.map((lines) => JSON.parse(String(lines[0])) as unknown),
          Effect.provideService(HostProcess.Platform, platform),
          Effect.provideService(HostProcess.Environment, {
            T3CODE_DURABLE_CODEX: "1",
            [SERVICE_LAUNCHER_CONTEXT_ENV]: old,
            ...env,
          }),
          Effect.provide(Layer.fresh(TestConsole.layer)),
        );
      const blocked = { status: "blocked", reason: expect.stringContaining("idle") };
      const ready = { status: "ready", codexHandoff: 2 };
      expect(yield* check()).toMatchObject(blocked);
      expect(yield* check({ [SERVICE_LAUNCHER_CONTEXT_ENV]: "invalid" })).toMatchObject(blocked);
      expect(
        yield* check({ [SERVICE_LAUNCHER_CONTEXT_ENV]: launcher("0.1.13-grant.27") }),
      ).toMatchObject(ready);
      expect(yield* check({ T3CODE_DURABLE_CODEX: "0" })).toMatchObject(ready);
      expect(yield* check({}, "darwin")).toMatchObject(ready);
      expect(yield* check({ T3CODE_THREAD_ID: "coordinator" })).toMatchObject(ready);

      db.exec(`
        UPDATE orchestration_v2_projection_runs SET status='completed';
        INSERT INTO orchestration_v2_projection_provider_turns VALUES ('running');
      `);
      expect(yield* check()).toMatchObject(blocked);
      db.exec("UPDATE orchestration_v2_projection_provider_turns SET status='completed'");
      expect(yield* check()).toMatchObject(ready);
    }),
  );
});
