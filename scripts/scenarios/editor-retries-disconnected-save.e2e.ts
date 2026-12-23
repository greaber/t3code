/// <reference lib="dom" />
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { openNotesThread } from "./notesThread.ts";
import { runPromise, test, WEB } from "./t3.ts";

test(
  "Autosave retries an interrupted write after reconnect without another keystroke",
  WEB,
  async ({ t3, app, browser, screen }) => {
    await browser.addInitScript(() => {
      const send = WebSocket.prototype.send;
      WebSocket.prototype.send = function (data) {
        if (typeof data === "string" && data.includes('"projects.writeFile"')) {
          WebSocket.prototype.send = send;
          Object.assign(window, { interruptedSave: true });
          this.close();
          return;
        }
        send.call(this, data);
      };
    });
    const { notes, openTreeRow, editorText } = await openNotesThread(t3, browser);
    await screen
      .getByText("first fixture turn complete", { exact: false })
      .waitFor({ timeout: 60_000 });
    await screen.getByRole("button", "Toggle right panel").tap();
    await screen.getByText("Files").tap();
    await expect.poll(() => openTreeRow("notes.txt")).toBe(true);
    await expect.poll(editorText).toContain("before save");

    await browser.keyboard.press("ControlOrMeta+a");
    await browser.keyboard.type("my draft");
    await expect.poll(() => browser.evaluate(() => "interruptedSave" in window)).toBe(true);
    const onDisk = () =>
      runPromise(Effect.flatMap(FileSystem.FileSystem, (fs) => fs.readFileString(notes)));
    try {
      await expect.poll(onDisk, { timeout: 15_000 }).toBe("my draft");
    } finally {
      await app.screenshot("reconnected-editor");
    }
  },
);
