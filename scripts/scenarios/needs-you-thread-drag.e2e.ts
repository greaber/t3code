import { expect } from "e2e";

import { T3_HOME } from "../e2e.config.ts";
import { makeState, runPromise, test, WEB } from "./t3.ts";

test(
  "A thread with a suggestion can be dragged from Needs you into another composer",
  WEB,
  async ({ t3, app, screen }) => {
    const project = await t3.project("demo", {
      "suggestion.json": JSON.stringify({
        headline: "Try the nearby helper?",
        reason: "The last test finished.",
        drafts: [{ label: "Try it", text: "Run another test." }],
        order: 1,
      }),
    });
    const source = await t3.thread({ project, title: "Investigate streaming", messages: ["Test"] });
    const target = await t3.thread({ project, title: "Review work", messages: ["Review"] });
    await runPromise(
      makeState(T3_HOME).cli(["thread", "suggest", source.threadId, `${project}/suggestion.json`]),
    );
    await t3.open(target);
    const row = screen.getByRole("button", /^Investigate streaming,/);
    await row.getByText("Try the nearby helper?").waitFor();
    const composer = screen.getByRole("textbox");
    await row.dragTo(composer);
    await app.screenshot("after-drop");
    await expect(composer.getByLabel("Thread, Investigate streaming")).toBeVisible();
  },
);
