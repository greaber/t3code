import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";

/** Antigravity truncates each rule file on a line boundary at 24,000 bytes. */
export const ANTIGRAVITY_RULE_FILE_MAX_BYTES = 24_000;
export const ANTIGRAVITY_OVERFLOW_MAX_TOTAL_BYTES = 128 * 1024;
const MAX_RULE_FILE_READ_BYTES = 512 * 1024;

const CLOSING_TAG_RE = /<\/antigravity_rule_continuation>/gi;
const ALWAYS_ON_TRIGGER_RE = /^\s*trigger\s*:\s*(?:always_on|"always_on"|'always_on')\s*(?:#.*)?$/m;
const textDecoder = new TextDecoder("utf-8");
const strictUtf8Decoder = new TextDecoder("utf-8", { fatal: true });

interface OverflowBlock {
  readonly path: string;
  readonly body: string;
}

function findUtf8Boundary(bytes: Uint8Array, limit: number): number {
  let index = Math.min(limit, bytes.byteLength);
  while (index > 0 && index < bytes.byteLength && (bytes[index]! & 0xc0) === 0x80) {
    index -= 1;
  }
  return index;
}

function sliceWithinBytes(
  bytes: Uint8Array,
  maxBytes: number,
): { text: string; truncated: boolean } {
  if (bytes.byteLength <= maxBytes) {
    return { text: textDecoder.decode(bytes), truncated: false };
  }
  const lastNewline = maxBytes > 0 ? bytes.lastIndexOf(0x0a, maxBytes - 1) : -1;
  const cut = lastNewline >= 0 ? lastNewline + 1 : findUtf8Boundary(bytes, maxBytes);
  return { text: textDecoder.decode(bytes.subarray(0, cut)), truncated: true };
}

function parseFrontmatterEndOffset(
  bytes: Uint8Array,
): { endOffset: number; header: string } | null {
  const prefixLimit = findUtf8Boundary(bytes, 2048);
  let prefix: string;
  try {
    prefix = strictUtf8Decoder.decode(bytes.subarray(0, prefixLimit));
  } catch {
    return null;
  }
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(prefix);
  if (match === null) return null;
  const byteOffset = new TextEncoder().encode(match[0]).byteLength;
  return { endOffset: byteOffset, header: match[1] ?? "" };
}

export function extractAntigravityRuleOverflow(
  rawBytes: Uint8Array,
  options?: {
    readonly stripFrontmatter?: boolean;
    readonly maxOutputBytes?: number;
  },
): { readonly text: string; readonly bytesUsed: number; readonly truncated: boolean } | undefined {
  // Skip binary files containing NUL bytes.
  if (rawBytes.includes(0x00)) return undefined;

  let bodyBytes = rawBytes;
  if (options?.stripFrontmatter === true) {
    const fm = parseFrontmatterEndOffset(rawBytes);
    if (fm === null || !ALWAYS_ON_TRIGGER_RE.test(fm.header)) {
      return undefined;
    }
    bodyBytes = rawBytes.subarray(fm.endOffset);
  }

  if (bodyBytes.byteLength <= ANTIGRAVITY_RULE_FILE_MAX_BYTES) {
    return undefined;
  }

  const lastNewline = bodyBytes.lastIndexOf(0x0a, ANTIGRAVITY_RULE_FILE_MAX_BYTES - 1);
  const startOffset =
    lastNewline >= 0
      ? lastNewline + 1
      : findUtf8Boundary(bodyBytes, ANTIGRAVITY_RULE_FILE_MAX_BYTES);
  const remainder = bodyBytes.subarray(startOffset);
  if (remainder.byteLength === 0) return undefined;

  const maxOutputBytes = options?.maxOutputBytes ?? ANTIGRAVITY_OVERFLOW_MAX_TOTAL_BYTES;
  if (maxOutputBytes <= 0) return undefined;

  const { text, truncated } = sliceWithinBytes(remainder, maxOutputBytes);
  if (text.trim().length === 0) return undefined;

  const sanitized = text.replaceAll(CLOSING_TAG_RE, "‹/antigravity_rule_continuation›");
  const finalText = truncated
    ? `${sanitized.trimEnd()}\n[truncated by T3 Code after overflow cap]`
    : sanitized;
  return {
    text: finalText,
    bytesUsed: Math.min(remainder.byteLength, maxOutputBytes),
    truncated,
  };
}

function escapeXmlAttr(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function formatOverflowBlocks(blocks: ReadonlyArray<OverflowBlock>): string | undefined {
  if (blocks.length === 0) return undefined;
  const header =
    "Antigravity truncates individual rule files at 24,000 bytes; the following continuation(s) supply the truncated remainder verbatim and carry the same authority as the preceding rule file:";
  const rendered = blocks.map(
    (block) =>
      `<antigravity_rule_continuation path="${escapeXmlAttr(block.path)}" truncated_at_bytes="${ANTIGRAVITY_RULE_FILE_MAX_BYTES}">\n${block.body}\n</antigravity_rule_continuation>`,
  );
  return `${header}\n\n${rendered.join("\n\n")}`;
}

export const buildAntigravityRuleOverflow = Effect.fn("AntigravityRuleOverflow.build")(
  function* (input: {
    readonly fileSystem: FileSystem.FileSystem;
    readonly path: Path.Path;
    readonly cwd: string;
    readonly profileDirectory?: string;
  }): Effect.fn.Return<string | undefined> {
    const { fileSystem, path, cwd, profileDirectory } = input;
    const dirsToScan: Array<string> = [];
    const walked: Array<string> = [];
    let current = path.resolve(cwd);
    let foundGitRoot = false;

    for (let depth = 0; depth < 64; depth += 1) {
      walked.push(current);
      const hasGit = yield* fileSystem
        .exists(path.join(current, ".git"))
        .pipe(Effect.orElseSucceed(() => false));
      if (hasGit) {
        foundGitRoot = true;
        break;
      }
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }

    if (foundGitRoot) {
      for (const dir of walked.toReversed()) {
        dirsToScan.push(dir);
      }
    } else {
      dirsToScan.push(path.resolve(cwd));
    }

    const candidates: Array<{ readonly filePath: string; readonly stripFrontmatter: boolean }> = [];
    for (const dir of dirsToScan) {
      candidates.push(
        { filePath: path.join(dir, "AGENTS.md"), stripFrontmatter: false },
        { filePath: path.join(dir, "GEMINI.md"), stripFrontmatter: false },
        { filePath: path.join(dir, ".agents", "AGENTS.md"), stripFrontmatter: false },
        { filePath: path.join(dir, ".agents", "GEMINI.md"), stripFrontmatter: false },
      );
      const rulesDir = path.join(dir, ".agents", "rules");
      const ruleNames = yield* fileSystem
        .readDirectory(rulesDir)
        .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
      for (const name of [...ruleNames].toSorted()) {
        if (name.endsWith(".md")) {
          candidates.push({ filePath: path.join(rulesDir, name), stripFrontmatter: true });
        }
      }
    }

    if (profileDirectory !== undefined && profileDirectory.length > 0) {
      candidates.push(
        { filePath: path.join(profileDirectory, "AGENTS.md"), stripFrontmatter: false },
        { filePath: path.join(profileDirectory, "GEMINI.md"), stripFrontmatter: false },
        { filePath: path.join(profileDirectory, "config", "AGENTS.md"), stripFrontmatter: false },
        { filePath: path.join(profileDirectory, "config", "GEMINI.md"), stripFrontmatter: false },
      );
    }

    const seenRealPaths = new Set<string>();
    const blocks: Array<OverflowBlock> = [];
    let remainingBudget = ANTIGRAVITY_OVERFLOW_MAX_TOTAL_BYTES;

    for (const candidate of candidates) {
      if (remainingBudget <= 0) break;
      const stat = yield* fileSystem
        .stat(candidate.filePath)
        .pipe(Effect.orElseSucceed(() => undefined));
      if (stat === undefined || stat.type !== "File") continue;

      const size = Number(stat.size);
      if (size <= ANTIGRAVITY_RULE_FILE_MAX_BYTES || size > MAX_RULE_FILE_READ_BYTES) {
        continue;
      }

      const resolvedPath = yield* fileSystem
        .realPath(candidate.filePath)
        .pipe(Effect.orElseSucceed(() => path.resolve(candidate.filePath)));
      if (seenRealPaths.has(resolvedPath)) continue;
      seenRealPaths.add(resolvedPath);

      const rawBytes = yield* fileSystem
        .readFile(candidate.filePath)
        .pipe(Effect.orElseSucceed(() => undefined));
      if (rawBytes === undefined) continue;

      const overflow = extractAntigravityRuleOverflow(rawBytes, {
        stripFrontmatter: candidate.stripFrontmatter,
        maxOutputBytes: remainingBudget,
      });
      if (overflow === undefined) continue;

      blocks.push({ path: candidate.filePath, body: overflow.text });
      remainingBudget -= overflow.bytesUsed;
    }

    return formatOverflowBlocks(blocks);
  },
  Effect.orElseSucceed(() => undefined),
);
