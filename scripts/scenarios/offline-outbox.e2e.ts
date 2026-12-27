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
      const send = XMLHttpRequest.prototype.send;
      XMLHttpRequest.prototype.send = function (body) {
        if (sessionStorage.failUpload && body instanceof File && body.name === "notes.txt") {
          sessionStorage.removeItem("failUpload");
          XMLHttpRequest.prototype.send = send;
          sessionStorage.failedUpload = "yes";
          this.dispatchEvent(new ProgressEvent("error"));
          return;
        }
        send.call(this, body);
      };
      // A local server can still be healthy when the OS reports no internet.
      Object.defineProperty(navigator, "onLine", { get: () => false });
      const NativeWebSocket = window.WebSocket;
      window.WebSocket = class extends NativeWebSocket {
        private dropReplyTo: string | null = null;
        override send(data: Parameters<WebSocket["send"]>[0]) {
          if (
            typeof data === "string" &&
            sessionStorage.dropCheck &&
            data.includes("assets.createUrl")
          ) {
            sessionStorage.removeItem("dropCheck");
            sessionStorage.holdConnection = "yes";
            this.close();
            return;
          }
          if (
            typeof data === "string" &&
            data.includes("Lost socket reply") &&
            data.includes("message.dispatch") &&
            !sessionStorage.dropped
          ) {
            sessionStorage.dropped = "yes";
            sessionStorage.holdConnection = "yes";
            this.close();
            return;
          }
          if (
            typeof data === "string" &&
            data.includes("message.dispatch") &&
            ((data.includes("Lost acknowledgement") && !sessionStorage.accepted) ||
              (data.includes("Lost refresh") && !sessionStorage.received))
          ) {
            this.dropReplyTo = String(JSON.parse(data).id);
          }
          super.send(data);
        }
        constructor(url: string | URL, protocols?: string | string[]) {
          const rpc = new URL(url, location.href).pathname === "/ws";
          if (rpc && sessionStorage.holdConnection) throw new Error("Offline");
          super(url, protocols);
          if (!rpc) return;
          window.addEventListener("disconnect", () => this.close(), { once: true });
          this.addEventListener("message", (event) => {
            if (this.dropReplyTo === null) return;
            const reply = [JSON.parse(String(event.data))]
              .flat()
              .find(
                (frame) => frame._tag === "Exit" && String(frame.requestId) === this.dropReplyTo,
              );
            if (!reply) return;
            if (sessionStorage.accepted) {
              sessionStorage.received = reply.exit._tag;
            } else {
              event.stopImmediatePropagation();
              sessionStorage.accepted = reply.exit._tag;
            }
            this.dropReplyTo = null;
            sessionStorage.holdConnection = "yes";
            this.close(4000, "Connection lost");
          });
        }
      };
    });
    await t3.open(thread);
    await expect(screen.getByText("first fixture turn complete", { exact: false })).toBeVisible();
    const composer = screen.getByRole("textbox");
    const fresh = screen.getByText("Your next message starts a fresh session");
    await composer.fill("/clear ");
    await composer.press("Enter");
    await expect(fresh).toBeVisible();
    await browser.evaluate(() => {
      sessionStorage.holdConnection = "yes";
      window.dispatchEvent(new Event("disconnect"));
      return null;
    });
    await expect(browser.locator('button[aria-label^="Send when "]')).toBeVisible();
    await composer.fill("Read this file");
    const pasteFile = () =>
      browser.evaluate(() => {
        const clipboardData = new DataTransfer();
        clipboardData.items.add(new File(["Hello"], "notes.txt", { type: "text/plain" }));
        document
          .querySelector('[contenteditable="true"]')!
          .dispatchEvent(
            new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
          );
        return null;
      });
    await pasteFile();
    await expect(screen.getByText("notes.txt", { exact: false }).first()).toBeVisible();
    await composer.press("Enter");
    const waiting = screen.getByRole("button", "Edit waiting message");
    await expect(waiting).toHaveCount(1);
    await app.screenshot("offline");
    await browser.reload();
    await expect(waiting).toHaveCount(1);
    await waiting.tap();
    await expect(waiting).toHaveCount(0);
    await expect(screen.getByText("notes.txt", { exact: false }).first()).toBeVisible();
    await browser.reload();
    await expect(fresh).toBeVisible();
    await expect(browser.locator('button[aria-label^="Send when "]')).toBeEnabled();
    await composer.press("Enter");
    await expect(waiting).toHaveCount(1);
    await expect(fresh).toHaveCount(0);
    await composer.fill("Next message");
    await composer.press("Enter");
    await expect(waiting).toHaveCount(2);
    await app.screenshot("after-reload");
    await browser.evaluate(() => {
      sessionStorage.failUpload = "yes";
      sessionStorage.removeItem("holdConnection");
      window.dispatchEvent(new Event("online"));
      return null;
    });
    const sent = browser.locator('[data-message-role="user"]');
    await expect(sent.nth(1)).toContainText("Read this file");
    await expect(sent.nth(1)).toContainText("notes.txt");
    expect(await browser.evaluate(() => sessionStorage.failedUpload)).toBe("yes");
    await expect(sent.nth(2)).toContainText("Next message");
    await expect(waiting).toHaveCount(0);
    await app.screenshot("connected");

    // The laptop can look connected until the first write exposes the dead socket.
    await expect(browser.locator('button[aria-label="Submit message"]')).toBeVisible();
    await composer.fill("Lost socket reply");
    await composer.press("Enter");
    await expect(waiting).toHaveCount(1);
    expect(await browser.evaluate(() => sessionStorage.dropped)).toBe("yes");
    await browser.reload();
    await expect(waiting).toHaveCount(1);
    await browser.evaluate(() => {
      sessionStorage.removeItem("holdConnection");
      window.dispatchEvent(new Event("online"));
      return null;
    });
    await expect(sent.nth(3)).toContainText("Lost socket reply");
    await expect(waiting).toHaveCount(0);
    await expect(sent).toHaveCount(4);

    // Now drop only the receipt, after the server has already accepted the command.
    await expect(browser.locator('button[aria-label="Submit message"]')).toBeVisible();
    await composer.fill("Lost acknowledgement");
    await composer.press("Enter");
    await expect(waiting).toBeDisabled();
    expect(await browser.evaluate(() => sessionStorage.accepted)).toBe("Success");
    await browser.reload();
    await expect(waiting).toBeDisabled();
    await expect(screen.getByRole("button", "Remove waiting message")).toBeDisabled();
    await browser.evaluate(() => {
      sessionStorage.removeItem("holdConnection");
      window.dispatchEvent(new Event("online"));
      return null;
    });
    await expect(sent.nth(4)).toContainText("Lost acknowledgement");
    await expect(waiting).toHaveCount(0);
    await expect(sent).toHaveCount(5);

    // Keep the receipt and drop the following thread refresh. The next reply can still queue.
    await expect(browser.locator('button[aria-label="Submit message"]')).toBeVisible();
    await composer.fill("Lost refresh");
    await composer.press("Enter");
    await expect(browser.locator('button[aria-label^="Send when "]')).toBeVisible();
    expect(await browser.evaluate(() => sessionStorage.received)).toBe("Success");
    await composer.fill("After receipt");
    await composer.press("Enter");
    await expect(waiting).toBeEnabled();
    await browser.evaluate(() => {
      sessionStorage.removeItem("holdConnection");
      window.dispatchEvent(new Event("online"));
      return null;
    });
    await expect(sent.nth(5)).toContainText("Lost refresh");
    await expect(sent.nth(6)).toContainText("After receipt");
    await expect(waiting).toHaveCount(0);
    await expect(sent).toHaveCount(7);

    // A live send can lose its connection while revalidating an already uploaded file.
    const submit = browser.locator('button[aria-label="Submit message"]');
    await expect(submit).toBeVisible();
    await composer.fill("Lost file check");
    await pasteFile();
    await expect(composer).toContainText("notes.txt");
    await expect(submit).toBeEnabled();
    await browser.evaluate(() => {
      sessionStorage.dropCheck = "yes";
      return null;
    });
    await composer.press("Enter");
    await expect(waiting).toBeEnabled();
    await browser.reload();
    await expect(waiting).toBeEnabled();
    await browser.evaluate(() => {
      sessionStorage.removeItem("holdConnection");
      window.dispatchEvent(new Event("online"));
      return null;
    });
    await expect(sent.nth(7)).toContainText("Lost file check");
    await expect(sent.nth(7)).toContainText("notes.txt");
    await expect(waiting).toHaveCount(0);
    await expect(sent).toHaveCount(8);
  },
);
