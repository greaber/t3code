import { SUGGESTED_MESSAGE_MAX_LENGTH } from "@t3tools/shared/suggestedMessages";
import { CommandId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  suggestedMessageDispatchMode,
  suggestedMessageProblem,
  suggestedMessageTextProblem,
} from "./SuggestedMessageCard.logic";

const environment = { saved: true, connected: true, denied: false, supported: true };
const state = {
  title: "Target",
  blocked: null,
  delivery: "start",
  commandId: CommandId.make("suggested-message:1:0"),
  sent: null,
} as const;

describe("suggestedMessageProblem", () => {
  it.each([
    ["a finished block for an open thread", {}, null],
    ["a thread it is still asking about", { state: undefined }, null],
    ["a reply that is still streaming", { block: "writing" }, "writing"],
    ["a block the reply never closed", { block: "incomplete" }, "incomplete"],
    [
      "an environment this client does not know",
      { environment: { ...environment, saved: false, connected: false } },
      "unknown-environment",
    ],
    [
      "an offline environment, over what it last said",
      { environment: { ...environment, connected: false }, state: null },
      "disconnected",
    ],
    [
      "a session that may only read",
      { environment: { ...environment, denied: true } },
      "not-permitted",
    ],
    [
      "a server that cannot reject a second delivery",
      { environment: { ...environment, supported: false }, state: undefined },
      "unsupported",
    ],
    ["a deleted thread", { state: null }, "missing"],
    ["an archived thread", { state: { ...state, blocked: "archived" } }, "archived"],
  ] as const)("reports %s", (_name, change, expected) => {
    expect(suggestedMessageProblem({ block: "complete", environment, state, ...change })).toBe(
      expected,
    );
  });
});

describe("suggestedMessageDispatchMode", () => {
  it.each([
    ["start", "queue", "Hello", "auto"],
    ["steer", "steer", "Hello", "steer"],
    ["steer", "queue", "Hello", "queue"],
    ["queue", "steer", "Hello", "queue"],
    ["steer", "steer", "/compact", "queue"],
  ] as const)("%s with a %s setting sends %j as %s", (delivery, followUpBehavior, text, mode) => {
    expect(suggestedMessageDispatchMode({ delivery, followUpBehavior, text })).toBe(mode);
  });
});

it("refuses an edit that is empty or too long to send", () => {
  expect(suggestedMessageTextProblem(" \n")).toBe("empty");
  expect(suggestedMessageTextProblem("a".repeat(SUGGESTED_MESSAGE_MAX_LENGTH))).toBeNull();
  expect(suggestedMessageTextProblem("a".repeat(SUGGESTED_MESSAGE_MAX_LENGTH + 1))).toBe(
    "too-long",
  );
});
