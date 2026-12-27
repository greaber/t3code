import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Stream from "effect/Stream";

import { T3_HOME } from "../e2e.config.ts";
import { makeState, rpcClient, runPromise, test, WEB } from "./t3.ts";

test("Opening a failed thread keeps its sidebar status", WEB, async ({ t3, app, screen }) => {
  const project = await t3.project("demo");
  // t3.thread starts a replay turn, so wait for its model to be available.
  await runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const hook = `${project}/.git/hooks/post-checkout`;
      yield* fs.writeFileString(hook, "#!/bin/sh\nexit 1\n");
      yield* fs.chmod(hook, 0o755);
      const client = yield* rpcClient(T3_HOME, app.baseUrl!);
      yield* client.subscribeServerConfig({}).pipe(
        Stream.filter((event) => {
          const providers =
            event.type === "snapshot"
              ? event.config.providers
              : event.type === "providerStatuses"
                ? event.payload.providers
                : [];
          return providers.some(
            (provider) =>
              provider.instanceId === "devReplay" &&
              provider.models?.some((model) => model.slug === "multi-turn"),
          );
        }),
        Stream.runHead,
      );
    }).pipe(Effect.scoped, Effect.timeout("30 seconds")),
  );
  await t3.thread({ project, title: "Other task", messages: ["Hello"] });
  const failed = await runPromise(
    makeState(T3_HOME).cli(
      [
        "thread",
        "start",
        project,
        "Work in a new checkout",
        "--title",
        "New checkout",
        "--worktree",
        "main",
        "--provider",
        "devReplay",
        "--model",
        "multi-turn",
        "--wait",
        "--json",
      ],
      [1],
    ),
  );
  if (!failed.stdout) throw new Error(failed.stderr);
  await t3.open(JSON.parse(failed.stdout) as { threadId: string });
  await screen.getByText("Workspace preparation failed", { exact: true }).waitFor();
  await screen.getByRole("button", /^Other task,/).tap();
  await screen.getByRole("heading", "Other task").waitFor();
  await app.screenshot("visited-failure");
  await expect(screen.getByText("Failed", { exact: true })).toBeVisible();
  await expect(screen.getByRole("button", /^New checkout, Failed,/)).toBeVisible();
});
