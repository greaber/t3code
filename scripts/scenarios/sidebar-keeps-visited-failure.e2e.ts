import { expect } from "e2e";

import { T3_HOME } from "../e2e.config.ts";
import { makeState, runPromise, test, WEB } from "./t3.ts";

test("Opening a failed thread keeps its sidebar status", WEB, async ({ t3, app, screen }) => {
  const project = await t3.project("demo");
  await t3.thread({ project, title: "Other task", messages: ["Hello"] });
  // A missing base ref reliably fails the run without needing a live provider.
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
        "missing-branch",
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
  await t3.open(JSON.parse(failed.stdout) as { threadId: string });
  await screen.getByText("Workspace preparation failed", { exact: true }).waitFor();
  await screen.getByRole("button", /^Other task,/).tap();
  await screen.getByRole("heading", "Other task").waitFor();
  await app.screenshot("visited-failure");
  await expect(screen.getByRole("button", /^New checkout, Failed,/)).toBeVisible();
});
