import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import { parse as parseYamlDocument } from "yaml";

import {
  openMediaFile,
  realPathWithoutNativeResolver,
  type OpenMediaFile,
} from "../../assets/MediaFile.ts";

/** Antigravity truncates each rule file on a line boundary at 24,000 bytes. */
export const ANTIGRAVITY_RULE_FILE_MAX_BYTES = 24_000;
export const ANTIGRAVITY_OVERFLOW_MAX_TOTAL_BYTES = 128 * 1024;
const MAX_FRONTMATTER_BYTES = 16 * 1024;
// UTF-8 BOM (3 bytes) + MAX_FRONTMATTER_BYTES + closing LF (1 byte).
const MAX_FRONTMATTER_OFFSET_BYTES = MAX_FRONTMATTER_BYTES + 4;

const CLOSING_TAG_RE = /<\/antigravity_rule_continuation\s*>/gi;
const OVERFLOW_HEADER =
  "Antigravity truncates individual rule files at 24,000 bytes; the following continuation(s) supply the truncated remainder verbatim and carry the same authority as the preceding rule file:";
const TRUNCATION_MARKER = "\n[truncated by T3 Code after overflow cap]";

const textDecoder = new TextDecoder("utf-8");
const strictUtf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const textEncoder = new TextEncoder();

const OVERFLOW_HEADER_PREFIX = `${OVERFLOW_HEADER}\n\n`;
const OVERFLOW_HEADER_PREFIX_BYTES = textEncoder.encode(OVERFLOW_HEADER_PREFIX).byteLength;
const TRUNCATION_MARKER_BYTES = textEncoder.encode(TRUNCATION_MARKER).byteLength;
const BLOCK_SEPARATOR = "\n\n";
const BLOCK_SEPARATOR_BYTES = textEncoder.encode(BLOCK_SEPARATOR).byteLength;

function utf8ByteLength(value: string): number {
  return textEncoder.encode(value).byteLength;
}

function findUtf8Boundary(bytes: Uint8Array, limit: number): number {
  let index = Math.min(limit, bytes.byteLength);
  while (index > 0 && index < bytes.byteLength && (bytes[index]! & 0xc0) === 0x80) {
    index -= 1;
  }
  return index;
}

function trimIncompleteTrailingUtf8(bytes: Uint8Array): Uint8Array {
  const len = bytes.byteLength;
  if (len === 0) return bytes;
  let leadIdx = len - 1;
  while (leadIdx > 0 && len - leadIdx < 4 && (bytes[leadIdx]! & 0xc0) === 0x80) {
    leadIdx -= 1;
  }
  const lead = bytes[leadIdx]!;
  if (lead < 0x80) return bytes;
  const expectedLen =
    (lead & 0xe0) === 0xc0 ? 2 : (lead & 0xf0) === 0xe0 ? 3 : (lead & 0xf8) === 0xf0 ? 4 : 0;
  if (expectedLen > 0 && len - leadIdx < expectedLen) {
    return bytes.subarray(0, leadIdx);
  }
  return bytes;
}

function sliceSanitizedWithinBytes(bytes: Uint8Array, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (bytes.byteLength <= maxBytes) {
    return textDecoder.decode(bytes).trimEnd();
  }
  const lastNewline = bytes.lastIndexOf(0x0a, maxBytes - 1);
  if (lastNewline >= 0) {
    const lineSlice = textDecoder.decode(bytes.subarray(0, lastNewline + 1)).trimEnd();
    if (lineSlice.length > 0) return lineSlice;
  }
  return textDecoder.decode(bytes.subarray(0, findUtf8Boundary(bytes, maxBytes))).trimEnd();
}

function parseAlwaysOnFrontmatterEndOffset(bytes: Uint8Array): number | null {
  const hasUtf8Bom =
    bytes.byteLength >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  const start = hasUtf8Bom ? 3 : 0;
  if (
    bytes.byteLength < start + 4 ||
    bytes[start] !== 0x2d ||
    bytes[start + 1] !== 0x2d ||
    bytes[start + 2] !== 0x2d
  ) {
    return null;
  }
  let pos: number;
  if (bytes[start + 3] === 0x0a) {
    pos = start + 4;
  } else if (
    bytes.byteLength >= start + 5 &&
    bytes[start + 3] === 0x0d &&
    bytes[start + 4] === 0x0a
  ) {
    pos = start + 5;
  } else {
    return null;
  }

  const headerStart = pos;
  const searchLimit = Math.min(bytes.byteLength, start + MAX_FRONTMATTER_BYTES);
  let headerEnd = -1;
  let bodyStart = -1;

  while (pos < searchLimit) {
    const nl = bytes.indexOf(0x0a, pos);
    const lineEnd = nl === -1 ? bytes.byteLength : nl;
    if (lineEnd > searchLimit && nl !== -1) break;
    const trimmedEnd = lineEnd > pos && bytes[lineEnd - 1] === 0x0d ? lineEnd - 1 : lineEnd;
    if (
      trimmedEnd - pos === 3 &&
      bytes[pos] === 0x2d &&
      bytes[pos + 1] === 0x2d &&
      bytes[pos + 2] === 0x2d
    ) {
      headerEnd = pos;
      bodyStart = nl === -1 ? bytes.byteLength : nl + 1;
      break;
    }
    if (nl === -1) break;
    pos = nl + 1;
  }

  if (headerEnd === -1 || bodyStart === -1) return null;

  let headerText: string;
  try {
    headerText = strictUtf8Decoder.decode(bytes.subarray(headerStart, headerEnd));
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = parseYamlDocument(headerText, {
      schema: "failsafe",
      customTags: ["null"],
    });
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  return (parsed as Record<string, unknown>).trigger === "always_on" ? bodyStart : null;
}

export function extractAntigravityRuleOverflow(
  rawBytes: Uint8Array,
  options?: {
    readonly stripFrontmatter?: boolean;
    readonly maxOutputBytes?: number;
    readonly fileTruncated?: boolean;
  },
): { readonly text: string; readonly bytesUsed: number; readonly truncated: boolean } | undefined {
  if (rawBytes.includes(0x00)) return undefined;

  let bodyBytes = rawBytes;
  if (options?.stripFrontmatter === true) {
    const bodyStart = parseAlwaysOnFrontmatterEndOffset(rawBytes);
    if (bodyStart === null) return undefined;
    bodyBytes = rawBytes.subarray(bodyStart);
  }

  if (bodyBytes.byteLength <= ANTIGRAVITY_RULE_FILE_MAX_BYTES) {
    return undefined;
  }

  // Native Antigravity keeps lines up to index 24,000 when byte 24,001 is '\n',
  // and keeps 0 bytes when the first line crosses 24,000 bytes without a '\n'.
  const lastNewline = bodyBytes.lastIndexOf(0x0a, ANTIGRAVITY_RULE_FILE_MAX_BYTES);
  const startOffset = lastNewline >= 0 ? lastNewline + 1 : 0;
  const rawRemainder = bodyBytes.subarray(startOffset);
  const remainder =
    options?.fileTruncated === true ? trimIncompleteTrailingUtf8(rawRemainder) : rawRemainder;
  if (remainder.byteLength === 0) return undefined;

  const maxOutputBytes = options?.maxOutputBytes ?? ANTIGRAVITY_OVERFLOW_MAX_TOTAL_BYTES;
  if (maxOutputBytes <= 0) return undefined;

  const sanitized = textDecoder
    .decode(remainder)
    .replaceAll(CLOSING_TAG_RE, "‹/antigravity_rule_continuation›");
  if (sanitized.trim().length === 0) return undefined;

  const sanitizedBytes = textEncoder.encode(sanitized);
  const needsTruncation =
    options?.fileTruncated === true || sanitizedBytes.byteLength > maxOutputBytes;

  if (!needsTruncation) {
    return {
      text: sanitized,
      bytesUsed: sanitizedBytes.byteLength,
      truncated: false,
    };
  }

  const contentBudget = maxOutputBytes - TRUNCATION_MARKER_BYTES;
  if (contentBudget <= 0) return undefined;

  const sliced = sliceSanitizedWithinBytes(sanitizedBytes, contentBudget);
  if (sliced.length === 0) return undefined;

  const finalText = `${sliced}${TRUNCATION_MARKER}`;
  return {
    text: finalText,
    bytesUsed: utf8ByteLength(finalText),
    truncated: true,
  };
}

function escapeXmlAttr(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function isInsideRoot(path: Path.Path, root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

const readHandlePrefix = Effect.fn("AntigravityRuleOverflow.readHandlePrefix")(function* (
  open: OpenMediaFile,
  maxBytes: number,
) {
  return yield* Effect.tryPromise({
    try: async () => {
      const buffer = new Uint8Array(maxBytes);
      let totalRead = 0;
      while (totalRead < maxBytes) {
        const { bytesRead } = await open.handle.read(
          buffer,
          totalRead,
          maxBytes - totalRead,
          totalRead,
        );
        if (bytesRead === 0) break;
        totalRead += bytesRead;
      }
      return buffer.subarray(0, totalRead);
    },
    catch: () => undefined,
  }).pipe(Effect.orElseSucceed(() => undefined));
});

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

    const workspaceBoundary = dirsToScan[0]!;
    const canonicalWorkspaceRoot =
      (yield* realPathWithoutNativeResolver(workspaceBoundary)) ?? workspaceBoundary;

    const candidates: Array<{
      readonly filePath: string;
      readonly stripFrontmatter: boolean;
      readonly scope: "workspace" | "profile";
    }> = [];

    for (const dir of dirsToScan) {
      candidates.push(
        { filePath: path.join(dir, "AGENTS.md"), stripFrontmatter: false, scope: "workspace" },
        { filePath: path.join(dir, "GEMINI.md"), stripFrontmatter: false, scope: "workspace" },
        {
          filePath: path.join(dir, ".agents", "AGENTS.md"),
          stripFrontmatter: false,
          scope: "workspace",
        },
        {
          filePath: path.join(dir, ".agents", "GEMINI.md"),
          stripFrontmatter: false,
          scope: "workspace",
        },
      );
      const rulesDir = path.join(dir, ".agents", "rules");
      const ruleNames = yield* fileSystem
        .readDirectory(rulesDir)
        .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
      for (const name of [...ruleNames].toSorted()) {
        if (name.endsWith(".md")) {
          candidates.push({
            filePath: path.join(rulesDir, name),
            stripFrontmatter: true,
            scope: "workspace",
          });
        }
      }
    }

    if (profileDirectory !== undefined && profileDirectory.length > 0) {
      candidates.push(
        {
          filePath: path.join(profileDirectory, "AGENTS.md"),
          stripFrontmatter: false,
          scope: "profile",
        },
        {
          filePath: path.join(profileDirectory, "GEMINI.md"),
          stripFrontmatter: false,
          scope: "profile",
        },
        {
          filePath: path.join(profileDirectory, "config", "AGENTS.md"),
          stripFrontmatter: false,
          scope: "profile",
        },
        {
          filePath: path.join(profileDirectory, "config", "GEMINI.md"),
          stripFrontmatter: false,
          scope: "profile",
        },
      );
    }

    const seenRealPaths = new Set<string>();
    const renderedBlocks: Array<string> = [];
    let remainingBudget = ANTIGRAVITY_OVERFLOW_MAX_TOTAL_BYTES;

    for (const candidate of candidates) {
      const prefixBytes =
        renderedBlocks.length === 0 ? OVERFLOW_HEADER_PREFIX_BYTES : BLOCK_SEPARATOR_BYTES;
      const openTag = `<antigravity_rule_continuation path="${escapeXmlAttr(candidate.filePath)}" truncated_at_bytes="${ANTIGRAVITY_RULE_FILE_MAX_BYTES}">\n`;
      const closeTag = "\n</antigravity_rule_continuation>";
      const overheadBytes = prefixBytes + utf8ByteLength(openTag) + utf8ByteLength(closeTag);
      const availableBodyBytes = remainingBudget - overheadBytes;
      if (availableBodyBytes <= 0) continue;

      const stat = yield* fileSystem
        .stat(candidate.filePath)
        .pipe(Effect.orElseSucceed(() => undefined));
      if (stat === undefined || stat.type !== "File") continue;

      const size = Number(stat.size);
      if (size <= ANTIGRAVITY_RULE_FILE_MAX_BYTES) continue;

      const resolvedPath = yield* realPathWithoutNativeResolver(candidate.filePath);
      if (resolvedPath === null) continue;
      if (
        candidate.scope === "workspace" &&
        !isInsideRoot(path, canonicalWorkspaceRoot, resolvedPath)
      ) {
        continue;
      }
      if (seenRealPaths.has(resolvedPath)) continue;

      // Reserve the maximum possible prefix (frontmatter + BOM + 24,000-byte line + '\n')
      // plus the full available body budget, then probe 1 extra byte for EOF.
      const maxPrefixBytes =
        (candidate.stripFrontmatter ? MAX_FRONTMATTER_OFFSET_BYTES : 0) +
        ANTIGRAVITY_RULE_FILE_MAX_BYTES +
        1;
      const maxReadBytes = maxPrefixBytes + availableBodyBytes;
      const readBytes = yield* Effect.scoped(
        Effect.gen(function* () {
          const open = yield* openMediaFile(resolvedPath).pipe(Effect.orElseSucceed(() => null));
          if (open === null || Number(open.info.size) <= ANTIGRAVITY_RULE_FILE_MAX_BYTES) {
            return undefined;
          }
          return yield* readHandlePrefix(open, maxReadBytes + 1);
        }),
      );
      if (readBytes === undefined) continue;

      const fileTruncated = readBytes.byteLength > maxReadBytes;
      const rawBytes = fileTruncated ? readBytes.subarray(0, maxReadBytes) : readBytes;
      const overflow = extractAntigravityRuleOverflow(rawBytes, {
        stripFrontmatter: candidate.stripFrontmatter,
        maxOutputBytes: availableBodyBytes,
        fileTruncated,
      });
      if (overflow === undefined) continue;

      seenRealPaths.add(resolvedPath);
      renderedBlocks.push(`${openTag}${overflow.text}${closeTag}`);
      remainingBudget -= overheadBytes + overflow.bytesUsed;
    }

    if (renderedBlocks.length === 0) return undefined;
    return `${OVERFLOW_HEADER_PREFIX}${renderedBlocks.join(BLOCK_SEPARATOR)}`;
  },
  Effect.orElseSucceed(() => undefined),
);
