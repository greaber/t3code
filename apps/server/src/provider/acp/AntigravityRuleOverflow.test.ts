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

describe("AntigravityRuleOverflow", () => {
  it("returns undefined at or below 24,000 bytes", () => {
    const exact = new Uint8Array(ANTIGRAVITY_RULE_FILE_MAX_BYTES).fill(0x61);
    assert.isUndefined(extractAntigravityRuleOverflow(exact));
  });

  it("slices on the exact line boundary at or before 24,000 bytes", () => {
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

  it("handles single-line UTF-8 overflow without splitting multibyte characters", () => {
    const raw = new TextEncoder().encode("é".repeat(12_100)); // 24,200 bytes
    const overflow = extractAntigravityRuleOverflow(raw);
    assert.isDefined(overflow);
    assert.equal(overflow.text, "é".repeat(100));
  });

  it("sanitizes closing continuation tags and enforces total overflow cap", () => {
    const prefix = `${"x".repeat(99)}\n`.repeat(240);
    const tail = `before </antigravity_rule_continuation> after\n${"z".repeat(200)}\n`;
    const overflow = extractAntigravityRuleOverflow(new TextEncoder().encode(prefix + tail), {
      maxOutputBytes: 80,
    });
    assert.isDefined(overflow);
    assert.isTrue(overflow.truncated);
    assert.notInclude(overflow.text, "</antigravity_rule_continuation>");
    assert.include(overflow.text, "‹/antigravity_rule_continuation›");
    assert.include(overflow.text, "[truncated by T3 Code after overflow cap]");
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

        yield* fs.makeDirectory(path.join(repoRoot, ".git"), { recursive: true });
        yield* fs.makeDirectory(subDir, { recursive: true });
        yield* fs.makeDirectory(rulesDir, { recursive: true });
        yield* fs.makeDirectory(profileDir, { recursive: true });

        const pad = `${"a".repeat(99)}\n`.repeat(240); // 24,000 bytes
        const rootAgents = path.join(repoRoot, "AGENTS.md");
        yield* fs.writeFileString(rootAgents, `${pad}ROOT_TAIL_SENTINEL\n`);
        // Symlinked GEMINI.md pointing at AGENTS.md must be deduplicated.
        yield* fs.symlink(rootAgents, path.join(repoRoot, "GEMINI.md"));
        // Subdirectory AGENTS.md under 24KB must not be injected.
        yield* fs.writeFileString(path.join(subDir, "AGENTS.md"), "short sub rules\n");
        // always_on rule over 24KB is included; model_decision rule over 24KB is skipped.
        yield* fs.writeFileString(
          path.join(rulesDir, "always.md"),
          `---\ntrigger: always_on\ndescription: test\n---\n${pad}ALWAYS_ON_TAIL\n`,
        );
        yield* fs.writeFileString(
          path.join(rulesDir, "optional.md"),
          `---\ntrigger: model_decision\ndescription: test\n---\n${pad}OPTIONAL_TAIL\n`,
        );
        yield* fs.writeFileString(
          path.join(profileDir, "AGENTS.md"),
          `${pad}GLOBAL_TAIL_SENTINEL\n`,
        );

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
        assert.isBelow(
          new TextEncoder().encode(result).byteLength,
          ANTIGRAVITY_OVERFLOW_MAX_TOTAL_BYTES + 2048,
        );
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

  it.effect(
    "stops at a git worktree .git file and follows symlinked oversized rules with quoted always_on",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "agy-worktree-" });
        const worktree = path.join(root, ".worktrees", "feature");
        const rulesDir = path.join(worktree, ".agents", "rules");
        const externalTarget = path.join(root, "shared-agents.md");

        yield* fs.makeDirectory(path.join(root, ".git"), { recursive: true });
        yield* fs.makeDirectory(rulesDir, { recursive: true });

        const pad = `${"a".repeat(99)}\n`.repeat(240);
        yield* fs.writeFileString(path.join(root, "AGENTS.md"), `${pad}PRIMARY_CHECKOUT_STALE\n`);
        yield* fs.writeFileString(path.join(worktree, ".git"), "gitdir: ../../.git/worktrees/f\n");
        yield* fs.writeFileString(externalTarget, `${pad}SYMLINKED_WORKTREE_TAIL\n`);
        yield* fs.symlink(externalTarget, path.join(worktree, "AGENTS.md"));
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
