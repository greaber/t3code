/// <reference lib="dom" />
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Stream from "effect/Stream";

import { T3_HOME } from "../e2e.config.ts";
import { run } from "./shell.ts";
import { makeState, rpcClient, runPromise, test, WEB } from "./t3.ts";

test(
  "A refused worktree move leaves the agent and the shared checkout alone",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("demo");
    const git = (...args: string[]) => runPromise(run("git", args, { cwd: project }));
    await git("remote", "add", "origin", project);
    await git("update-ref", "refs/remotes/origin/main", "main");
    await git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    await git("switch", "-c", "shared");
    // Before the recordings load, Replay advertises only a temporary "default" model.
    await runPromise(
      Effect.gen(function* () {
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
    const { stdout } = await runPromise(
      makeState(T3_HOME).cli([
        "thread",
        "start",
        project,
        "Check the pears",
        "--worktree",
        "main",
        "--provider",
        "devReplay",
        "--model",
        "multi-turn",
        "--wait",
        "--json",
      ]),
    );

    await browser.addInitScript(() => {
      const send = WebSocket.prototype.send;
      WebSocket.prototype.send = function (data) {
        if (typeof data !== "string") return send.call(this, data);
        const wire = JSON.parse(data);
        for (const request of [wire].flat()) {
          const command = request.tag === "orchestration.dispatchCommand";
          if (command && request.payload.type === "provider-session.detach") {
            document.documentElement.dataset.detached = "yes";
          }
          if (
            request.tag !== "vcs.switchThreadToProject" &&
            !(
              command &&
              request.payload.type === "thread.metadata.update" &&
              request.payload.branch === "main"
            )
          )
            continue;
          if (document.documentElement.dataset.moveRefused === "yes") continue;
          // Simulate another client having changed the thread since the picker opened.
          request.payload.expectedBranch = "stale-branch";
          this.addEventListener("message", (event) => {
            for (const reply of [JSON.parse(String(event.data))].flat()) {
              if (
                reply._tag === "Exit" &&
                String(reply.requestId) === String(request.id) &&
                reply.exit?._tag === "Failure"
              ) {
                document.documentElement.dataset.moveRefused = "yes";
              }
            }
          });
          return send.call(this, JSON.stringify(wire));
        }
        return send.call(this, data);
      };
    });
    await t3.open(JSON.parse(stdout) as { threadId: string });
    const picker = browser.locator('[data-slot="combobox-trigger"][aria-label^="Branch:"]:visible');
    const pickMain = async () => {
      await picker.click();
      await screen.getByRole("option", /^main default/).tap();
    };
    await pickMain();
    await browser.locator("html[data-move-refused=yes]").waitFor();
    await app.screenshot("refused-move");
    expect((await git("branch", "--show-current")).stdout.trim()).toBe("shared");
    expect(await browser.evaluate(() => document.documentElement.dataset.detached === "yes")).toBe(
      false,
    );

    // A hook can fail after HEAD has changed. Tell the user what happened to the shared checkout.
    await git("config", "core.hooksPath", ".git/hooks");
    await runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const hook = `${project}/.git/hooks/post-checkout`;
        yield* fs.makeDirectory(`${project}/.git/hooks`, { recursive: true });
        yield* fs.writeFileString(hook, "#!/bin/sh\nexit 1\n");
        yield* fs.chmod(hook, 0o755);
      }),
    );
    await pickMain();
    await screen.getByText("git checkout failed", { exact: false }).waitFor();
    await app.screenshot("hook-failure");
    expect((await git("branch", "--show-current")).stdout.trim()).toBe("main");
    await expect(screen.getByText("Project checkout is on main.", { exact: false })).toBeVisible();
  },
);
