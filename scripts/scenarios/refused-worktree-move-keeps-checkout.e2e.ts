/// <reference lib="dom" />
import { expect } from "e2e";

import { T3_HOME } from "../e2e.config.ts";
import { run } from "./shell.ts";
import { makeState, runPromise, test, WEB } from "./t3.ts";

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
        "default",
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
    await browser.locator('[data-slot="combobox-trigger"][aria-label^="Branch:"]:visible').click();
    await screen.getByRole("option", /^main default/).tap();
    await browser.locator("html[data-move-refused=yes]").waitFor();
    await app.screenshot("refused-move");
    expect((await git("branch", "--show-current")).stdout.trim()).toBe("shared");
    expect(await browser.evaluate(() => document.documentElement.dataset.detached === "yes")).toBe(
      false,
    );
  },
);
