/// <reference lib="dom" />
import type { Browser } from "@e2e-dev/web";
import type { T3 } from "./t3.ts";

export async function openNotesThread(t3: T3, browser: Browser) {
  // The file tree and editor render in shadow roots that locators do not reach.
  const openTreeRow = (path: string) =>
    browser.evaluate((path) => {
      for (const host of document.querySelectorAll("*")) {
        const row = host.shadowRoot?.querySelector<HTMLElement>(`[data-item-path="${path}"]`);
        if (row) {
          row.click();
          return true;
        }
      }
      return false;
    }, path);
  const editorText = () =>
    browser.evaluate(() => {
      for (const host of document.querySelectorAll("*")) {
        const content = host.shadowRoot?.querySelector("[data-content]");
        if (content) return content.textContent ?? "";
      }
      return null;
    });

  const project = await t3.project("demo", { "notes.txt": "before save" });
  const input = { project, title: "Notes", messages: ["first"] };
  // Replay advertises just "default" until it has discovered the named recordings. A rejected
  // model selection creates no thread, so only that startup failure can be retried.
  for (let attempt = 0; ; attempt++) {
    try {
      const thread = await t3.thread(input);
      await t3.open(thread);
      break;
    } catch (error) {
      if (
        attempt >= 3 ||
        !String(error).includes(
          "Model multi-turn is not advertised by provider devReplay. Advertised models: default.",
        )
      )
        throw error;
    }
  }
  return { notes: `${project}/notes.txt`, openTreeRow, editorText };
}
