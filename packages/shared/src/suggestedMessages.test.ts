import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { parseSuggestedMessage, suggestedMessageId } from "./suggestedMessages.ts";

const TO = 'to="t3-thread://v2/env-1/thread:a%3Ab"';
const target = {
  environmentId: EnvironmentId.make("env-1"),
  threadId: ThreadId.make("thread:a%3Ab"),
};

describe("parseSuggestedMessage", () => {
  it("reads the target, label and message", () => {
    expect(
      parseSuggestedMessage(`${TO} label="Stop chasing timing"`, "Use p50.\n\n  - keep this\n"),
    ).toEqual({
      target,
      label: "Stop chasing timing",
      text: "Use p50.\n\n  - keep this",
      hiddenCharacters: 0,
    });
  });

  it("strips and counts characters a reader cannot see", () => {
    expect(
      parseSuggestedMessage(
        `${TO} label="Up\u200Bdate"`,
        "Ship\u202E it\u{E0041} \u{1F469}\u200D\u{1F4BB}",
      ),
    ).toEqual({
      target,
      label: "Update",
      text: "Ship it \u{1F469}\u200D\u{1F4BB}",
      hiddenCharacters: 3,
    });
  });

  it.each([
    ["no target", 'label="Hi"', "text"],
    ["no info string", undefined, "text"],
    ["a link without an environment", 'to="t3-thread://v1/thread-1"', "text"],
    ["another kind of link", 'to="https://example.com/env/thread"', "text"],
    ["an attribute that only ends in to", 'goto="t3-thread://v2/env-1/thread-1"', "text"],
    ["no message", TO, " \n\u200B"],
  ])("leaves a block with %s as code", (_name, meta, code) => {
    expect(parseSuggestedMessage(meta, code)).toBeNull();
  });
});

describe("suggestedMessageId", () => {
  const source = MessageId.make("message:overview");
  const id = suggestedMessageId(source, { target, text: "Use p50.\n\n  - keep this" });

  it("matches the id the Android client derives", () => {
    // SuggestedMessageTest.kt asserts the same value.
    expect(id).toBe(
      "suggested-message:248cf1d208dd9effdcf0ce9cd1b478ceb8502d4d0ab1db5eddcea1f7409b3b96",
    );
  });

  it("tells alternatives and hourly repeats apart, but not spacing", () => {
    expect(suggestedMessageId(source, { target, text: "Use p50. - keep this" })).toBe(id);
    expect(suggestedMessageId(source, { target, text: "Use p99." })).not.toBe(id);
    expect(
      suggestedMessageId(MessageId.make("message:next-hour"), {
        target,
        text: "Use p50.\n\n  - keep this",
      }),
    ).not.toBe(id);
  });
});
