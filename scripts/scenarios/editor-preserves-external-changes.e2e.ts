/// <reference lib="dom" />
// The DOM lib types the functions this scenario runs in the page.
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { openNotesThread } from "./notesThread.ts";
import { runPromise, test, WEB } from "./t3.ts";

test(
  "Autosave keeps the draft and the concurrent edit until the user chooses",
  WEB,
  async ({ t3, app, browser, screen }) => {
    await browser.addInitScript(() => {
      const save = { answered: false, send: null as (() => void) | null };
      Object.assign(window, { save });
      const send = WebSocket.prototype.send;
      WebSocket.prototype.send = function (data) {
        if (typeof data === "string" && !save.send) {
          const write = [JSON.parse(data)]
            .flat()
            .find((message) => message?._tag === "Request" && message.tag === "projects.writeFile");
          if (write) {
            save.send = () => send.call(this, data);
            this.addEventListener("message", (event) => {
              if (typeof event.data !== "string") return;
              for (const message of [JSON.parse(event.data)].flat()) {
                if (message?._tag === "Exit" && String(message.requestId) === String(write.id))
                  save.answered = true;
              }
            });
            return;
          }
        }
        return send.call(this, data);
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
    type Held = typeof window & { save: { send: () => void; answered: boolean } };
    await expect.poll(() => browser.evaluate(() => Boolean((window as Held).save.send))).toBe(true);
    await runPromise(
      Effect.flatMap(FileSystem.FileSystem, (fs) => fs.writeFileString(notes, "agent edit")),
    );
    await browser.evaluate(() => {
      (window as Held).save.send();
      return true;
    });
    await expect.poll(() => browser.evaluate(() => (window as Held).save.answered)).toBe(true);
    await app.screenshot("save-conflict");
    const onDisk = () =>
      runPromise(Effect.flatMap(FileSystem.FileSystem, (fs) => fs.readFileString(notes)));
    expect(await onDisk()).toBe("agent edit");
    await expect.poll(editorText).toContain("my draft");
    await screen.getByRole("button", "Load the file and drop my changes").tap();
    await expect.poll(editorText).toContain("agent edit");
    expect(await onDisk()).toBe("agent edit");
  },
);
