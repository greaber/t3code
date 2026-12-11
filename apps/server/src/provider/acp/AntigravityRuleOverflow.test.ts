import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  ANTIGRAVITY_OVERFLOW_MAX_TOTAL_BYTES,
  ANTIGRAVITY_RULE_FILE_MAX_BYTES,
  buildAntigravityRuleOverflow,
  extractAntigravityRuleOverflow,
} from "./AntigravityRuleOverflow.ts";

const utf8Bytes = (value: string) => new TextEncoder().encode(value).byteLength;

describe("AntigravityRuleOverflow", () => {
  it("returns undefined at or below 24,000 bytes and when byte 24,001 is a final newline", () => {
    const exact = new Uint8Array(ANTIGRAVITY_RULE_FILE_MAX_BYTES).fill(0x61);
    assert.isUndefined(extractAntigravityRuleOverflow(exact));

    const exactLineWithTrailingNewline = new TextEncoder().encode(
      `${"a".repeat(ANTIGRAVITY_RULE_FILE_MAX_BYTES)}\n`,
    );
    assert.isUndefined(extractAntigravityRuleOverflow(exactLineWithTrailingNewline));
  });

  it("slices on the exact line boundary at or before index 24,000", () => {
    const line = `${"a".repeat(99)}\n`;
    const keptBlock = line.repeat(239); // 23,900 bytes
    const boundaryLine = `${"b".repeat(120)}\n`; // crosses 24,000 bytes
    const tailLine = "## Verification\nRun tests.\n";
    const full = new TextEncoder().encode(keptBlock + boundaryLine + tailLine);

    const overflow = extractAntigravityRuleOverflow(full);
    assert.isDefined(overflow);
    assert.equal(overflow.text, boundaryLine + tailLine);
    assert.isFalse(overflow.truncated);
  });

  it("keeps a line that ends at byte 24,001 (newline at index 24,000) without repeating it", () => {
    const lineThatFits = "a".repeat(ANTIGRAVITY_RULE_FILE_MAX_BYTES);
    const tail = "NEXT_LINE_ONLY\n";
    const raw = new TextEncoder().encode(`${lineThatFits}\n${tail}`);

    const overflow = extractAntigravityRuleOverflow(raw);
    assert.isDefined(overflow);
    assert.equal(overflow.text, tail);
    assert.isFalse(overflow.truncated);
  });

  it("recovers from byte 0 when the first line crosses 24,000 bytes without a newline", () => {
    const raw = new TextEncoder().encode("é".repeat(12_100)); // 24,200 bytes on line 1
    const overflow = extractAntigravityRuleOverflow(raw);
    assert.isDefined(overflow);
    assert.equal(overflow.text, "é".repeat(12_100));
    assert.isFalse(overflow.truncated);
  });

  it("sanitizes closing continuation tags with optional whitespace and enforces rendered output cap", () => {
    const prefix = `${"x".repeat(99)}\n`.repeat(240);
    const tail = `before </antigravity_rule_continuation> mid </antigravity_rule_continuation > end </antigravity_rule_continuation\n> after\n${"z".repeat(200)}\n`;
    const maxOutputBytes = 180;
    const overflow = extractAntigravityRuleOverflow(new TextEncoder().encode(prefix + tail), {
      maxOutputBytes,
    });
    assert.isDefined(overflow);
    assert.isTrue(overflow.truncated);
    assert.notMatch(overflow.text, /<\/antigravity_rule_continuation\s*>/i);
    assert.include(overflow.text, "‹/antigravity_rule_continuation›");
    assert.include(overflow.text, "[truncated by T3 Code after overflow cap]");
    assert.isAtMost(utf8Bytes(overflow.text), maxOutputBytes);
    assert.equal(overflow.bytesUsed, utf8Bytes(overflow.text));
  });

  it("uses YAML parsing for frontmatter trigger and handles a UTF-8 BOM without shifting body bytes", () => {
    const pad = `${"a".repeat(99)}\n`.repeat(240);

    // A manual rule whose YAML block scalar mentions trigger: always_on must NOT activate.
    const manualWithBlockScalar = [
      "---",
      "description: |",
      "  example frontmatter:",
      "  trigger: always_on",
      "trigger: manual",
      "---",
      `${pad}MANUAL_SHOULD_NOT_LOAD\n`,
    ].join("\n");
    assert.isUndefined(
      extractAntigravityRuleOverflow(new TextEncoder().encode(manualWithBlockScalar), {
        stripFrontmatter: true,
      }),
    );

    // UTF-8 BOM before frontmatter must not shift the body offset by 3 bytes.
    const bomBytes = new Uint8Array([0xef, 0xbb, 0xbf]);
    const exactFitLine = "b".repeat(ANTIGRAVITY_RULE_FILE_MAX_BYTES);
    const bomRuleBody = new TextEncoder().encode(
      `---\ntrigger: always_on\n---\n${exactFitLine}\nBOM_TAIL_ONLY\n`,
    );
    const withBom = new Uint8Array(bomBytes.byteLength + bomRuleBody.byteLength);
    withBom.set(bomBytes, 0);
    withBom.set(bomRuleBody, bomBytes.byteLength);

    const overflow = extractAntigravityRuleOverflow(withBom, { stripFrontmatter: true });
    assert.isDefined(overflow);
    assert.equal(overflow.text, "BOM_TAIL_ONLY\n");
  });

  it.effect(
    "walks from cwd up to git root, deduplicates symlinks, filters .agents/rules by always_on, and includes oversized global rules",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "agy-rule-overflow-" });
        const repoRoot = path.join(root, "repo");
        const subDir = path.join(repoRoot, "packages", "app");
        const rulesDir = path.join(repoRoot, ".agents", "rules");
        const profileDir = path.join(root, "gemini-home");
        const externalGlobalTarget = path.join(root, "global-target.md");

        yield* fs.makeDirectory(path.join(repoRoot, ".git"), { recursive: true });
        yield* fs.makeDirectory(subDir, { recursive: true });
        yield* fs.makeDirectory(rulesDir, { recursive: true });
        yield* fs.makeDirectory(profileDir, { recursive: true });

        const pad = `${"a".repeat(99)}\n`.repeat(240);
        const rootAgents = path.join(repoRoot, "AGENTS.md");
        yield* fs.writeFileString(rootAgents, `${pad}ROOT_TAIL_SENTINEL\n`);
        // Symlinked GEMINI.md pointing at AGENTS.md inside repo must be deduplicated.
        yield* fs.symlink(rootAgents, path.join(repoRoot, "GEMINI.md"));
        // Subdirectory AGENTS.md under 24KB must not be injected.
        yield* fs.writeFileString(path.join(subDir, "AGENTS.md"), "short sub rules\n");
        yield* fs.writeFileString(
          path.join(rulesDir, "always.md"),
          `---\ntrigger: always_on\ndescription: test\n---\n${pad}ALWAYS_ON_TAIL\n`,
        );
        yield* fs.writeFileString(
          path.join(rulesDir, "optional.md"),
          `---\ntrigger: model_decision\ndescription: test\n---\n${pad}OPTIONAL_TAIL\n`,
        );
        // Profile symlink pointing outside the repo (T3-managed ~/.gemini link) must be allowed.
        yield* fs.writeFileString(externalGlobalTarget, `${pad}GLOBAL_TAIL_SENTINEL\n`);
        yield* fs.symlink(externalGlobalTarget, path.join(profileDir, "AGENTS.md"));

        const result = yield* buildAntigravityRuleOverflow({
          fileSystem: fs,
          path,
          cwd: subDir,
          profileDirectory: profileDir,
        });

        assert.isDefined(result);
        assert.include(result, "ROOT_TAIL_SENTINEL");
        assert.include(result, "ALWAYS_ON_TAIL");
        assert.include(result, "GLOBAL_TAIL_SENTINEL");
        assert.notInclude(result, "OPTIONAL_TAIL");
        assert.notInclude(result, "short sub rules");
        assert.equal(result.split("ROOT_TAIL_SENTINEL").length - 1, 1);
        assert.isAtMost(utf8Bytes(result), ANTIGRAVITY_OVERFLOW_MAX_TOTAL_BYTES);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "rejects workspace symlinks escaping the repo root while allowing in-repo symlinks and un-suppressing skipped aliases",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "agy-symlink-scope-" });
        const repoRoot = path.join(root, "repo");
        const subDir = path.join(repoRoot, "sub");
        const rulesDir = path.join(repoRoot, ".agents", "rules");
        const outsideSecret = path.join(root, "outside-secret.md");
        const sharedInRepo = path.join(repoRoot, "docs", "shared.md");

        yield* fs.makeDirectory(path.join(repoRoot, ".git"), { recursive: true });
        yield* fs.makeDirectory(subDir, { recursive: true });
        yield* fs.makeDirectory(rulesDir, { recursive: true });
        yield* fs.makeDirectory(path.join(repoRoot, "docs"), { recursive: true });

        const pad = `${"a".repeat(99)}\n`.repeat(240);
        yield* fs.writeFileString(outsideSecret, `${pad}OUTSIDE_SECRET_LEAK\n`);
        yield* fs.symlink(outsideSecret, path.join(repoRoot, "AGENTS.md"));

        // Plain file without frontmatter: rejected via .agents/rules alias,
        // but must NOT poison deduplication for the later sub/AGENTS.md symlink.
        yield* fs.writeFileString(sharedInRepo, `${pad}IN_REPO_SHARED_TAIL\n`);
        yield* fs.symlink(sharedInRepo, path.join(rulesDir, "alias-no-fm.md"));
        yield* fs.symlink(sharedInRepo, path.join(subDir, "AGENTS.md"));

        const result = yield* buildAntigravityRuleOverflow({
          fileSystem: fs,
          path,
          cwd: subDir,
        });

        assert.isDefined(result);
        assert.notInclude(result, "OUTSIDE_SECRET_LEAK");
        assert.include(result, "IN_REPO_SHARED_TAIL");
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "strictly enforces the 128 KiB rendered cap across tag expansion and large (>512 KiB) rule files",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "agy-large-cap-" });
        yield* fs.makeDirectory(path.join(root, ".git"), { recursive: true });

        const pad = `${"a".repeat(99)}\n`.repeat(240);
        // 600 KiB file full of closing tags that expand in UTF-8 bytes when sanitized.
        const tagLine = `x </antigravity_rule_continuation> y\n`;
        const hugeTail = tagLine.repeat(17_000);
        yield* fs.writeFileString(path.join(root, "AGENTS.md"), `${pad}${hugeTail}`);

        const result = yield* buildAntigravityRuleOverflow({
          fileSystem: fs,
          path,
          cwd: root,
        });

        assert.isDefined(result);
        assert.include(result, "‹/antigravity_rule_continuation›");
        assert.include(result, "[truncated by T3 Code after overflow cap]");
        assert.isAtMost(utf8Bytes(result), ANTIGRAVITY_OVERFLOW_MAX_TOTAL_BYTES);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "does not falsely truncate a tail that fits the exact 128 KiB budget after a byte-24,001 newline or max frontmatter",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "agy-exact-fit-" });
        yield* fs.makeDirectory(path.join(root, ".git"), { recursive: true });

        const agentsPath = path.join(root, "AGENTS.md");
        const exactLinePrefix = `${"a".repeat(ANTIGRAVITY_RULE_FILE_MAX_BYTES)}\n`;
        yield* fs.writeFileString(agentsPath, `${exactLinePrefix}PROBE_TAIL`);
        const probe = yield* buildAntigravityRuleOverflow({
          fileSystem: fs,
          path,
          cwd: root,
        });
        assert.isDefined(probe);
        const overhead = utf8Bytes(probe) - utf8Bytes("PROBE_TAIL");
        const exactBodyBudget = ANTIGRAVITY_OVERFLOW_MAX_TOTAL_BYTES - overhead;
        const sentinel = "EXACT_END!";
        const exactTail = `${"b".repeat(exactBodyBudget - sentinel.length)}${sentinel}`;

        yield* fs.writeFileString(agentsPath, `${exactLinePrefix}${exactTail}`);
        const exactFit = yield* buildAntigravityRuleOverflow({
          fileSystem: fs,
          path,
          cwd: root,
        });
        assert.isDefined(exactFit);
        assert.include(exactFit, sentinel);
        assert.notInclude(exactFit, "[truncated by T3 Code after overflow cap]");
        assert.equal(utf8Bytes(exactFit), ANTIGRAVITY_OVERFLOW_MAX_TOTAL_BYTES);

        // One extra byte must trigger truncation while staying within the 128 KiB rendered cap.
        yield* fs.writeFileString(agentsPath, `${exactLinePrefix}${exactTail}X`);
        const oneOver = yield* buildAntigravityRuleOverflow({
          fileSystem: fs,
          path,
          cwd: root,
        });
        assert.isDefined(oneOver);
        assert.include(oneOver, "[truncated by T3 Code after overflow cap]");
        assert.isAtMost(utf8Bytes(oneOver), ANTIGRAVITY_OVERFLOW_MAX_TOTAL_BYTES);

        // Also verify exact-fit with UTF-8 BOM + near-maximum frontmatter in .agents/rules/.
        yield* fs.remove(agentsPath);
        const rulesDir = path.join(root, ".agents", "rules");
        yield* fs.makeDirectory(rulesDir, { recursive: true });
        const fmPath = path.join(rulesDir, "max-fm.md");
        const fmHeaderStart = "---\ntrigger: always_on\n";
        const fmClosing = "\n---\n";
        // Fill frontmatter right up to MAX_FRONTMATTER_BYTES (16 KiB) with a YAML comment.
        const commentPadLen = 16 * 1024 - fmHeaderStart.length - fmClosing.length + 1 - 2;
        const maxFmPrefix = `\uFEFF${fmHeaderStart}# ${"c".repeat(commentPadLen)}${fmClosing}`;

        yield* fs.writeFileString(fmPath, `${maxFmPrefix}${exactLinePrefix}PROBE_FM`);
        const fmProbe = yield* buildAntigravityRuleOverflow({
          fileSystem: fs,
          path,
          cwd: root,
        });
        assert.isDefined(fmProbe);
        const fmOverhead = utf8Bytes(fmProbe) - utf8Bytes("PROBE_FM");
        const fmExactBudget = ANTIGRAVITY_OVERFLOW_MAX_TOTAL_BYTES - fmOverhead;
        const fmSentinel = "FM_EXACT!!";
        const fmExactTail = `${"d".repeat(fmExactBudget - fmSentinel.length)}${fmSentinel}`;

        yield* fs.writeFileString(fmPath, `${maxFmPrefix}${exactLinePrefix}${fmExactTail}`);
        const fmExactFit = yield* buildAntigravityRuleOverflow({
          fileSystem: fs,
          path,
          cwd: root,
        });
        assert.isDefined(fmExactFit);
        assert.include(fmExactFit, fmSentinel);
        assert.notInclude(fmExactFit, "[truncated by T3 Code after overflow cap]");
        assert.equal(utf8Bytes(fmExactFit), ANTIGRAVITY_OVERFLOW_MAX_TOTAL_BYTES);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("does not walk above cwd when no .git ancestor exists", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "agy-no-git-" });
      const child = path.join(root, "child");
      yield* fs.makeDirectory(child, { recursive: true });

      const pad = `${"a".repeat(99)}\n`.repeat(240);
      yield* fs.writeFileString(path.join(root, "AGENTS.md"), `${pad}PARENT_SHOULD_NOT_LOAD\n`);
      yield* fs.writeFileString(path.join(child, "AGENTS.md"), "short child\n");

      const result = yield* buildAntigravityRuleOverflow({
        fileSystem: fs,
        path,
        cwd: child,
      });
      assert.isUndefined(result);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("stops at a git worktree .git file and supports quoted always_on frontmatter", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "agy-worktree-" });
      const worktree = path.join(root, ".worktrees", "feature");
      const rulesDir = path.join(worktree, ".agents", "rules");
      const inWorktreeTarget = path.join(worktree, "docs", "shared-agents.md");

      yield* fs.makeDirectory(path.join(root, ".git"), { recursive: true });
      yield* fs.makeDirectory(rulesDir, { recursive: true });
      yield* fs.makeDirectory(path.join(worktree, "docs"), { recursive: true });

      const pad = `${"a".repeat(99)}\n`.repeat(240);
      yield* fs.writeFileString(path.join(root, "AGENTS.md"), `${pad}PRIMARY_CHECKOUT_STALE\n`);
      yield* fs.writeFileString(path.join(worktree, ".git"), "gitdir: ../../.git/worktrees/f\n");
      yield* fs.writeFileString(inWorktreeTarget, `${pad}SYMLINKED_WORKTREE_TAIL\n`);
      yield* fs.symlink(inWorktreeTarget, path.join(worktree, "AGENTS.md"));
      yield* fs.writeFileString(
        path.join(rulesDir, "quoted.md"),
        `---\ntrigger: "always_on"\n---\n${pad}QUOTED_ALWAYS_ON_TAIL\n`,
      );

      const result = yield* buildAntigravityRuleOverflow({
        fileSystem: fs,
        path,
        cwd: worktree,
      });

      assert.isDefined(result);
      assert.include(result, "SYMLINKED_WORKTREE_TAIL");
      assert.include(result, "QUOTED_ALWAYS_ON_TAIL");
      assert.notInclude(result, "PRIMARY_CHECKOUT_STALE");
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
