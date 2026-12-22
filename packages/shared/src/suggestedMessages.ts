import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

import { sanitizeLinkedPrompt, stripHiddenCharacters } from "./promptLinks.ts";
import { parseThreadLinkHref } from "./threadLinks.ts";

const LANGUAGE = "t3-message";
const MAX_LABEL_LENGTH = 120;
const MAX_PER_MESSAGE = 50;

const attribute = (meta: string, name: "id" | "to" | "label") =>
  new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(meta)?.[1];

/**
 * The suggestion a code block's opening line names, which is all a client reads from the block:
 * where to draw the card. What the card shows and sends comes from the server.
 */
export function suggestedMessageBlockId(
  language: string | null | undefined,
  meta: string | null | undefined,
): string | null {
  if (language !== LANGUAGE) return null;
  const id = attribute(meta ?? "", "id");
  return id !== undefined && /^[A-Za-z0-9_-]{1,40}$/.test(id) ? id : null;
}

export interface SuggestedMessageBlock {
  readonly id: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  /** The reply's own words for the suggestion, never the target's title. */
  readonly label: string | null;
  readonly text: string;
  readonly hiddenCharacters: number;
}

/**
 * The suggestions in a finished assistant message, for the server alone: clients parse Markdown
 * differently. Only closed top-level blocks count, so one quoted from another agent does not, and
 * neither do blocks that share an id.
 */
export function parseSuggestedMessages(markdown: string): ReadonlyArray<SuggestedMessageBlock> {
  if (!markdown.includes(LANGUAGE)) return [];
  const blocks: SuggestedMessageBlock[] = [];
  const seen = new Map<string, number>();
  for (const node of unified().use(remarkParse).use(remarkGfm).parse(markdown).children) {
    if (node.type !== "code") continue;
    const id = suggestedMessageBlockId(node.lang, node.meta);
    if (id === null) continue;
    seen.set(id, (seen.get(id) ?? 0) + 1);
    const source = markdown.slice(node.position!.start.offset, node.position!.end.offset);
    const fence = /^(?:`+|~+)/.exec(source)?.[0] ?? "";
    const closing = /[\r\n] {0,3}(`+|~+)[ \t]*$/.exec(source)?.[1];
    const link = parseThreadLinkHref(attribute(node.meta ?? "", "to") ?? "");
    const message = stripHiddenCharacters(node.value);
    if (!closing?.startsWith(fence) || !link?.environmentId || message.text.trim() === "") continue;
    const label = sanitizeLinkedPrompt(attribute(node.meta ?? "", "label") ?? "");
    blocks.push({
      id,
      environmentId: link.environmentId,
      threadId: link.threadId,
      label: Array.from(label.text).slice(0, MAX_LABEL_LENGTH).join("") || null,
      text: message.text,
      hiddenCharacters: message.hiddenCharacters + label.hiddenCharacters,
    });
  }
  return blocks.filter(({ id }) => seen.get(id) === 1).slice(0, MAX_PER_MESSAGE);
}
