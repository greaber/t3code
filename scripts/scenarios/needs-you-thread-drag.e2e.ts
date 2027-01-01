/// <reference lib="dom" />
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { T3_HOME } from "../e2e.config.ts";
import { makeState, rpcClient, runPromise, test, WEB } from "./t3.ts";

test(
  "A thread with a suggestion can be dragged from Needs you into another composer",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("demo", {
      "suggestion.json": JSON.stringify({
        headline: "Try the nearby helper?",
        reason: "The last test finished.",
        drafts: [{ label: "Try it", text: "Run another test." }],
        order: 1,
      }),
    });
    // Replay advertises only "default" until it has loaded the recordings.
    await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(T3_HOME, app.baseUrl!);
        yield* client.subscribeServerConfig({}).pipe(
          Stream.filter((event) => {
            if (event.type !== "snapshot" && event.type !== "providerStatuses") return false;
            const { providers } = event.type === "snapshot" ? event.config : event.payload;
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
    const source = await t3.thread({ project, title: "Investigate streaming", messages: ["Test"] });
    const target = await t3.thread({ project, title: "Review work", messages: ["Review"] });
    await runPromise(
      makeState(T3_HOME).cli(["thread", "suggest", source.threadId, `${project}/suggestion.json`]),
    );
    await t3.open(target);
    const row = screen.getByRole("button", /^Investigate streaming,/);
    await row.getByText("Try the nearby helper?").waitFor({ timeout: 90_000 });
    const composer = screen.getByRole("textbox");
    await row.dragTo(composer);
    await app.screenshot("after-drop");
    await expect(composer.getByLabel("Thread, Investigate streaming")).toBeVisible();

    // A context drop must not restore its scroll position on the next change of layout.
    await browser.setViewport({ width: 1280, height: 300 });
    const scrollTop = (toEnd = false) =>
      browser.evaluate((toEnd) => {
        const viewport = document
          .querySelector('[data-sidebar-row="shelf:settled"]')!
          .closest('[data-slot="scroll-area-viewport"]')!;
        if (toEnd) viewport.scrollTop = viewport.scrollHeight;
        return viewport.scrollTop;
      }, toEnd);
    const before = await scrollTop(true);
    expect(before).toBeGreaterThan(0);
    await screen.getByTestId("sidebar-settled-shelf-toggle").tap();
    expect(await scrollTop()).toBe(before);
  },
);
