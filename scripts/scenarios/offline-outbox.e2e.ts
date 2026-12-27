/// <reference lib="dom" />
import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "Messages with attachments wait through a reload and send in order on reconnect",
  WEB,
  async ({ t3, app, screen, browser }) => {
    const project = await t3.project("demo");
    await t3.open();
    await browser.locator("[data-chat-provider-model-picker-label]").first().tap();
    await expect(screen.getByRole("option", "Multi turn", { exact: false })).toBeVisible();
    await browser.keyboard.press("Escape");
    const thread = await t3.thread({
      project,
      title: "Offline delivery",
      messages: ["first"],
    });
    await browser.addInitScript(() => {
      const NativeWebSocket = window.WebSocket;
      window.WebSocket = class extends NativeWebSocket {
        constructor(url: string | URL, protocols?: string | string[]) {
          const rpc = new URL(url, location.href).pathname === "/ws";
          if (rpc && sessionStorage.holdConnection) throw new Error("Offline");
          super(url, protocols);
          if (rpc) window.addEventListener("disconnect", () => this.close(), { once: true });
        }
      };
    });
    await t3.open(thread);
    await expect(screen.getByText("first fixture turn complete", { exact: false })).toBeVisible();
    await browser.evaluate(() => {
      sessionStorage.holdConnection = "yes";
      window.dispatchEvent(new Event("disconnect"));
      return null;
    });
    const composer = screen.getByRole("textbox");
    await expect(browser.locator('button[aria-label^="Send when "]')).toBeVisible();
    await composer.fill("Read this file");
    await browser.evaluate(() => {
      const clipboardData = new DataTransfer();
      clipboardData.items.add(new File(["Hello"], "notes.txt", { type: "text/plain" }));
      document
        .querySelector('[contenteditable="true"]')!
        .dispatchEvent(
          new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
        );
      return null;
    });
    await expect(screen.getByText("notes.txt", { exact: false }).first()).toBeVisible();
    await composer.press("Enter");
    const waiting = screen.getByRole("button", "Edit waiting message");
    await expect(waiting).toHaveCount(1);
    await app.screenshot("offline");
    await browser.reload();
    await expect(waiting).toHaveCount(1);
    await composer.fill("Next message");
    await composer.press("Enter");
    await expect(waiting).toHaveCount(2);
    await app.screenshot("after-reload");
    await browser.evaluate(() => {
      sessionStorage.removeItem("holdConnection");
      window.dispatchEvent(new Event("online"));
      return null;
    });
    const sent = browser.locator('[data-message-role="user"]');
    await expect(sent.nth(1)).toContainText("Read this file");
    await expect(sent.nth(1)).toContainText("notes.txt");
    await expect(sent.nth(2)).toContainText("Next message");
    await expect(waiting).toHaveCount(0);
    await app.screenshot("connected");
  },
);
