/// <reference lib="dom" />
import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "Scrolling up reaches older turns without a click",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("demo");
    await t3.open();
    await screen.getByText("demo", { exact: true }).first().waitFor();
    // Tool calls count toward the snapshot's row limit even when folded in the timeline.
    const messages = Array.from({ length: 7 }, (_, index) => `Check module ${index + 1}`);
    const thread = await t3.thread({
      project,
      title: "Check modules",
      messages,
      model: "bench-heavy",
    });
    await t3.open(thread);
    await screen.getByText("Check module 7", { exact: true }).waitFor();
    const point = await browser.evaluate(() => {
      const box = document.querySelector(".messages-timeline-scroll")!.getBoundingClientRect();
      return { x: box.left + box.width / 2, y: box.top + 180 };
    });
    await browser.mouse.move(point.x, point.y);
    await browser.mouse.wheel(0, -100_000);
    const first = screen.getByText("Check module 1", { exact: true });
    await expect(first).toBeAttached();
    await browser.mouse.wheel(0, -100_000);
    await expect(first).toBeVisible();
    await app.screenshot("earliest-turn");
  },
);
