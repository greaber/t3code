import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import { MessageId, type ScopedThreadRef } from "@t3tools/contracts";

import { PROMPT_LINK_MAX_PROMPT_LENGTH, sanitizeLinkedPrompt } from "./promptLinks.ts";
import { parseThreadLinkHref } from "./threadLinks.ts";

/** The fenced code block language that suggests a message to another thread. */
export const SUGGESTED_MESSAGE_LANGUAGE = "t3-message";
export const SUGGESTED_MESSAGE_MAX_LENGTH = PROMPT_LINK_MAX_PROMPT_LENGTH;

export interface SuggestedMessage {
  readonly target: ScopedThreadRef;
  /** The reply's own words for the suggestion, never the target's title. */
  readonly label: string | null;
  readonly text: string;
  readonly hiddenCharacters: number;
}

const attribute = (meta: string, name: "to" | "label") =>
  new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(meta)?.[1];

/** Null when the block names no thread or holds no message, so it stays an ordinary code block. */
export function parseSuggestedMessage(
  meta: string | undefined,
  code: string,
): SuggestedMessage | null {
  const link = parseThreadLinkHref(attribute(meta ?? "", "to") ?? "");
  // A link without an environment could mean a different thread on each device.
  if (link === null || link.environmentId === null) return null;
  const message = sanitizeLinkedPrompt(code);
  if (message.text === "") return null;
  const label = sanitizeLinkedPrompt(attribute(meta ?? "", "label") ?? "");
  return {
    target: { environmentId: link.environmentId, threadId: link.threadId },
    label: label.text || null,
    text: message.text,
    hiddenCharacters: message.hiddenCharacters + label.hiddenCharacters,
  };
}

/**
 * The id a suggestion is sent under. Every client derives the same one, so the target's server
 * accepts it once whichever device sends it. It names the suggestion by its content instead of
 * its position, which parsers can count differently, and ignores spacing they can treat differently.
 * `SuggestedMessage.kt` holds the Android copy.
 */
export function suggestedMessageId(
  sourceMessageId: MessageId,
  { target, text }: Pick<SuggestedMessage, "target" | "text">,
): MessageId {
  const key = [
    sourceMessageId,
    target.environmentId,
    target.threadId,
    text.replace(/[ \t\n]+/g, " "),
  ].join("\n");
  return MessageId.make(`suggested-message:${bytesToHex(sha256(utf8ToBytes(key)))}`);
}
