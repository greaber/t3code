import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as CheckpointCaptureIndex from "../../vcs/checkpointCaptureIndex.ts";
import { branchNameFromHeadRef } from "../../vcs/gitRefs.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";

/** A bundle larger than one upload can carry is refused; push the branch first. */
export const MAX_HANDOFF_BUNDLE_BYTES = 50 * 1024 * 1024;

/** The work a thread hands off: its branch tip and the working tree on top of it. */
export interface HandoffPackage {
  /** The git bundle: commits not on any remote, plus the snapshot commit. */
  readonly bundlePath: string;
  readonly bundleBytes: number;
  /** The branch the work is on, or null for a detached checkout. */
  readonly branch: string | null;
  /** The branch tip. The thread's committed work ends here. */
  readonly tip: string;
  /** A commit on top of `tip` holding the working tree, untracked files included. */
  readonly snapshot: string;
  /** The remote commit the bundle builds on, for a peer to fetch when it lacks it. */
  readonly baseRemoteUrl: string | null;
}

interface PackInput {
  readonly cwd: string;
  readonly handoffId: string;
  readonly outDir: string;
}

interface PreparedPack {
  readonly fingerprint: string;
  readonly pack: (outDir: string) => Effect.Effect<HandoffPackage, HandoffGitError>;
}

/** `cwd` has no commit to hand off. */
export class HandoffNotARepositoryError extends Schema.TaggedError<HandoffNotARepositoryError>()(
  "HandoffNotARepositoryError",
  { cwd: Schema.String },
) {
  override get message(): string {
    return `${this.cwd} is not a git checkout with a commit.`;
  }
}

/** The unpushed work is more than one upload carries. */
export class HandoffTooLargeError extends Schema.TaggedError<HandoffTooLargeError>()(
  "HandoffTooLargeError",
  { bundleBytes: Schema.Number },
) {
  override get message(): string {
    return `The unpushed work is ${Math.ceil(this.bundleBytes / 1024 / 1024)} MiB, over the ${MAX_HANDOFF_BUNDLE_BYTES / 1024 / 1024} MiB a handoff carries. Push the branch, then hand off again.`;
  }
}

/** The checkout here lacks the commits the bundle builds on, even after fetching. */
export class HandoffMissingBaseError extends Schema.TaggedError<HandoffMissingBaseError>()(
  "HandoffMissingBaseError",
  {},
) {
  override get message(): string {
    return "This checkout lacks the commits the handoff builds on, even after fetching. Push the branch where it came from, then hand off again.";
  }
}

/** The branch is checked out in another worktree here, at another commit. */
export class HandoffBranchCheckedOutError extends Schema.TaggedError<HandoffBranchCheckedOutError>()(
  "HandoffBranchCheckedOutError",
  { branch: Schema.String },
) {
  override get message(): string {
    return `${this.branch} is checked out in another worktree here and differs. Switch that checkout off it, then hand off again.`;
  }
}

/** The branch here has commits the handed-off work lacks. */
export class HandoffBranchDivergedError extends Schema.TaggedError<HandoffBranchDivergedError>()(
  "HandoffBranchDivergedError",
  { branch: Schema.String },
) {
  override get message(): string {
    return `${this.branch} here has commits the handed-off work lacks. Reconcile the branches, then hand off again.`;
  }
}

/**
 * A git step failed, or left something other than what the handoff needs.
 * `step` says which; the git failure, when there is one, is the cause.
 */
export class HandoffGitStepError extends Schema.TaggedError<HandoffGitStepError>()(
  "HandoffGitStepError",
  {
    step: Schema.String,
    detail: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail ?? `git ${this.step} failed.`;
  }
}

export type HandoffGitError =
  | HandoffNotARepositoryError
  | HandoffTooLargeError
  | HandoffMissingBaseError
  | HandoffBranchCheckedOutError
  | HandoffBranchDivergedError
  | HandoffGitStepError;

/**
 * Moves a thread's git work as one bundle: commits no remote has, plus a snapshot commit of
 * the working tree. Applying it touches only the checkout it creates, moves an existing
 * branch only forward, and undoes what it did when a step fails.
 */
export class HandoffGit extends Context.Service<
  HandoffGit,
  {
    /** Packages `cwd`'s branch and working tree into a bundle in `outDir`. */
    readonly pack: (input: PackInput) => Effect.Effect<HandoffPackage, HandoffGitError>;
    /** Capture once so the mirror compares exactly the tree it will send. */
    readonly prepare: (
      input: Omit<PackInput, "outDir">,
    ) => Effect.Effect<PreparedPack, HandoffGitError>;
    /**
     * Applies a package in `repoRoot`: a new worktree at `worktreePath` on its
     * branch, with the working tree as it was. Nothing is left behind on failure.
     */
    readonly apply: (input: {
      readonly repoRoot: string;
      readonly worktreePath: string;
      /** The mirror stores only the snapshot object ID. */
      readonly handoffId: string | null;
      readonly bundlePath: string;
      readonly branch: string | null;
      readonly tip: string;
      readonly snapshot: string;
    }) => Effect.Effect<
      /** `undo` takes the checkout and the branch change back out, for a caller that fails later. */
      { readonly branch: string | null; readonly undo: Effect.Effect<void> },
      HandoffGitError
    >;
  }
>()("t3/peer/handoff/HandoffGit") {}

const IDENTITY = {
  GIT_AUTHOR_NAME: "T3 Code",
  GIT_AUTHOR_EMAIL: "t3code@users.noreply.github.com",
  GIT_COMMITTER_NAME: "T3 Code",
  GIT_COMMITTER_EMAIL: "t3code@users.noreply.github.com",
};

const handoffRef = (handoffId: string, name: string) => `refs/t3code/handoff/${handoffId}/${name}`;

/**
 * The checkout holds what another machine sent, and a repository can keep its hooks in the
 * working tree (a relative `core.hooksPath`), so no hook may run on it.
 */
const NO_HOOKS = ["-c", "core.hooksPath=/dev/null"];

const make = Effect.gen(function* () {
  const processes = yield* VcsProcess.VcsProcess;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const git = (
    cwd: string,
    args: ReadonlyArray<string>,
    options: {
      readonly env?: NodeJS.ProcessEnv;
      readonly allowNonZeroExit?: boolean;
      readonly onStdoutChunk?: (chunk: Uint8Array) => void;
    } = {},
  ) =>
    processes
      .run({
        operation: "HandoffGit",
        command: "git",
        cwd,
        args,
        timeoutMs: 120_000,
        ...(options.env === undefined ? {} : { env: options.env }),
        ...(options.onStdoutChunk === undefined ? {} : { onStdoutChunk: options.onStdoutChunk }),
        ...(options.allowNonZeroExit === undefined
          ? {}
          : { allowNonZeroExit: options.allowNonZeroExit }),
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new HandoffGitStepError({
              step: args.find((arg, i) => i % 2 === 0 && arg !== "-c") ?? "git",
              cause,
            }),
        ),
        // The caller sees only the step; git's own reason goes to the log.
        Effect.tapError((error) =>
          Effect.logWarning("handoff-git.step-failed", { step: error.step, cause: error.cause }),
        ),
      );

  const out = (cwd: string, args: ReadonlyArray<string>) =>
    git(cwd, args).pipe(Effect.map((result) => result.stdout.trim()));

  const ok = (cwd: string, args: ReadonlyArray<string>) =>
    git(cwd, args, { allowNonZeroExit: true }).pipe(Effect.map((result) => result.exitCode === 0));

  const requirePortableTree = Effect.fn("HandoffGit.requirePortableTree")(function* (
    cwd: string,
    tree: string,
  ) {
    let hasSubmodule = false;
    let partial = "";
    yield* git(cwd, ["ls-tree", "-r", "--format=%(objectmode)", tree], {
      onStdoutChunk: (chunk) => {
        if (hasSubmodule) return;
        const modes = (partial + Buffer.from(chunk).toString("ascii")).split("\n");
        partial = modes.pop() ?? "";
        hasSubmodule = modes.includes("160000");
      },
    });
    if (hasSubmodule) {
      return yield* new HandoffGitStepError({
        step: "ls-tree",
        detail: "Thread moves do not support repositories with Git submodules.",
      });
    }
    const lfs = yield* git(
      cwd,
      [
        "grep",
        "--quiet",
        "--all-match",
        "--extended-regexp",
        "-e",
        "^version https://(git-lfs[.]github[.]com|hawser[.]github[.]com)/spec/v1$",
        "-e",
        "^oid sha256:[0-9a-f]{64}$",
        "-e",
        "^size [0-9]+$",
        tree,
        "--",
      ],
      { allowNonZeroExit: true },
    );
    if (lfs.exitCode !== 1) {
      return yield* new HandoffGitStepError({
        step: "grep",
        detail:
          lfs.exitCode === 0
            ? "Thread moves do not support repositories with Git LFS files."
            : "The checkout could not be checked for Git LFS files.",
      });
    }
  });

  const captureIndexes = CheckpointCaptureIndex.make(
    (input) => processes.run({ ...input, command: "git", timeoutMs: 120_000 }),
    fileSystem,
    path,
  );

  const prepare: HandoffGit["Service"]["prepare"] = Effect.fn("HandoffGit.prepare")(
    function* (input) {
      const head = yield* git(input.cwd, ["rev-parse", "--verify", "HEAD"], {
        allowNonZeroExit: true,
      });
      if (head.exitCode !== 0) return yield* new HandoffNotARepositoryError({ cwd: input.cwd });
      const tip = head.stdout.trim();
      const branchName = yield* git(input.cwd, ["symbolic-ref", "--quiet", "HEAD"], {
        allowNonZeroExit: true,
      });
      const branch = branchName.exitCode === 0 ? branchNameFromHeadRef(branchName.stdout) : null;
      const gitDir = yield* out(input.cwd, ["rev-parse", "--path-format=absolute", "--git-dir"]);
      const cwd = (yield* git(input.cwd, ["rev-parse", "--show-toplevel"])).stdout.replace(
        /\r?\n$/,
        "",
      );
      const indexPath = path.join(gitDir, `t3-handoff-index-${input.handoffId}`);
      const env = { GIT_INDEX_FILE: indexPath };
      const indexConfig = CheckpointCaptureIndex.indexConfig;
      const cleanup = Effect.forEach(
        [indexPath, `${indexPath}.lock`],
        (file) => fileSystem.remove(file, { force: true }).pipe(Effect.ignore),
        { discard: true },
      );
      const tree = yield* Effect.gen(function* () {
        const sparse = yield* git(cwd, ["config", "--bool", "core.sparseCheckout"], {
          allowNonZeroExit: true,
        });
        const sparseCheckout = sparse.stdout.trim() === "true";
        const seeded = yield* captureIndexes.seed({
          operation: "HandoffGit",
          vcsProcess: processes,
          cwd,
          indexPath: path.join(gitDir, "index"),
          tempIndexPath: indexPath,
          commitEnv: env,
          sparseCheckout,
          head: tip,
        });
        if (!seeded) {
          if (sparseCheckout)
            return yield* new HandoffGitStepError({
              step: "read-tree",
              detail: "Could not safely capture the sparse checkout.",
            });
          yield* cleanup;
          yield* git(cwd, [...indexConfig, "read-tree", tip], { env });
        }
        const add = [...indexConfig, "add", ...(sparseCheckout ? ["--sparse"] : [])];
        yield* git(cwd, [...add, "--all", "--", ":/"], { env });
        const writeTree = () =>
          git(cwd, [...indexConfig, "write-tree"], { env }).pipe(
            Effect.map((result) => result.stdout.trim()),
          );
        const captured = yield* writeTree();
        // Unchanged files can need new blobs under the snapshot's conversion rules.
        if (
          seeded &&
          (yield* captureIndexes
            .attributesChanged({ cwd, previousTree: tip, tree: captured, env })
            .pipe(
              Effect.mapError((cause) => new HandoffGitStepError({ step: "diff-tree", cause })),
            ))
        ) {
          // Ignore cone patterns for this pass but keep skip-worktree bits for absent files.
          // Adding --sparse to --renormalize would also try to read those omitted paths.
          yield* git(
            cwd,
            [...indexConfig, "-c", "core.sparseCheckout=false", "add", "--renormalize", "--", ":/"],
            { env },
          );
          return yield* writeTree();
        }
        return captured;
      }).pipe(Effect.ensuring(cleanup));
      return {
        fingerprint: [input.cwd, branch, tip, tree].join("\0"),
        pack: (outDir: string) => packTree({ ...input, outDir }, branch, tip, tree),
      };
    },
  );

  const packTree = Effect.fn("HandoffGit.packTree")(function* (
    input: PackInput,
    branch: string | null,
    tip: string,
    tree: string,
  ) {
    yield* requirePortableTree(input.cwd, tip);
    yield* requirePortableTree(input.cwd, tree);
    const snapshot = (yield* git(
      input.cwd,
      ["commit-tree", tree, "-p", tip, "-m", `T3 Code handoff ${input.handoffId}`],
      { env: IDENTITY },
    )).stdout.trim();
    const snapshotRef = handoffRef(input.handoffId, "snapshot");
    yield* git(input.cwd, ["update-ref", snapshotRef, snapshot]);
    const bundlePath = path.join(input.outDir, `${input.handoffId}.bundle`);
    // Only what `origin` lacks: that is the one remote the peer fetches the rest from.
    yield* git(input.cwd, [
      "bundle",
      "create",
      bundlePath,
      snapshotRef,
      "--not",
      "--remotes=origin",
    ]).pipe(Effect.ensuring(git(input.cwd, ["update-ref", "-d", snapshotRef]).pipe(Effect.ignore)));
    const bundleBytes = Number(
      (yield* fileSystem.stat(bundlePath).pipe(
        Effect.mapError(
          (cause) =>
            new HandoffGitStepError({
              step: "bundle",
              detail: "The bundle was not written.",
              cause,
            }),
        ),
      )).size,
    );
    if (bundleBytes > MAX_HANDOFF_BUNDLE_BYTES) {
      yield* fileSystem.remove(bundlePath, { force: true }).pipe(Effect.ignore);
      return yield* new HandoffTooLargeError({ bundleBytes });
    }
    const remote = yield* git(input.cwd, ["remote", "get-url", "origin"], {
      allowNonZeroExit: true,
    });
    return {
      bundlePath,
      bundleBytes,
      branch,
      tip,
      snapshot,
      baseRemoteUrl: remote.exitCode === 0 ? remote.stdout.trim() : null,
    };
  });

  const pack: HandoffGit["Service"]["pack"] = Effect.fn("HandoffGit.pack")(function* (input) {
    return yield* (yield* prepare(input)).pack(input.outDir);
  });

  // One apply at a time: two racing for a path would each see it free, and the loser's
  // forced cleanup would take the winner's checkout.
  const applying = yield* Semaphore.make(1);
  const apply: HandoffGit["Service"]["apply"] = Effect.fn("HandoffGit.apply")(function* (input) {
    if (input.handoffId === null && !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(input.snapshot)) {
      return yield* new HandoffGitStepError({
        step: "fetch",
        detail: "Invalid mirrored snapshot ID.",
      });
    }
    const fetched = handoffRef(input.handoffId ?? input.snapshot.slice(0, 16), "snapshot");
    const undo: Array<Effect.Effect<void>> = [];
    // Read when it runs: the steps are pushed as the apply goes.
    const rollback = Effect.suspend(() =>
      Effect.forEach(undo.toReversed(), (step) => step, { discard: true }),
    );
    return yield* Effect.gen(function* () {
      // The bundle builds on commits the remote has; fetch them if missing.
      if (!(yield* ok(input.repoRoot, ["bundle", "verify", input.bundlePath]))) {
        yield* git(input.repoRoot, ["fetch", "--quiet", "origin"], { allowNonZeroExit: true });
        if (!(yield* ok(input.repoRoot, ["bundle", "verify", input.bundlePath]))) {
          return yield* new HandoffMissingBaseError();
        }
      }
      yield* git(input.repoRoot, [
        "fetch",
        "--quiet",
        "--no-tags",
        input.bundlePath,
        `${input.handoffId === null ? input.snapshot : fetched}:${fetched}`,
      ]);
      undo.push(git(input.repoRoot, ["update-ref", "-d", fetched]).pipe(Effect.ignore));
      if ((yield* out(input.repoRoot, ["rev-parse", fetched])) !== input.snapshot) {
        return yield* new HandoffGitStepError({
          step: "fetch",
          detail: "The bundle does not hold the snapshot it was sent with.",
        });
      }
      // The snapshot is the working tree on top of the tip, and of nothing else.
      const lineage = yield* out(input.repoRoot, ["rev-list", "--parents", "-n", "1", fetched]);
      if (lineage !== `${input.snapshot} ${input.tip}`) {
        return yield* new HandoffGitStepError({
          step: "fetch",
          detail: "The snapshot was not made on the commit it was sent with.",
        });
      }
      yield* requirePortableTree(input.repoRoot, input.snapshot);
      // The branch here may only move forward to the tip, and only when no
      // checkout has it, so nobody's work is overwritten.
      let branch = input.branch;
      if (branch !== null) {
        const ref = `refs/heads/${branch}`;
        const existing = yield* git(input.repoRoot, ["rev-parse", "--verify", "--quiet", ref], {
          allowNonZeroExit: true,
        });
        if (existing.exitCode === 0) {
          const current = existing.stdout.trim();
          const worktrees = yield* git(input.repoRoot, ["worktree", "list", "--porcelain"]);
          const checkedOut = worktrees.stdout.split("\n").some((line) => line === `branch ${ref}`);
          if (checkedOut && current !== input.tip) {
            return yield* new HandoffBranchCheckedOutError({ branch });
          }
          if (current !== input.tip) {
            if (!(yield* ok(input.repoRoot, ["merge-base", "--is-ancestor", current, input.tip]))) {
              return yield* new HandoffBranchDivergedError({ branch });
            }
            // Compare-and-swap: fails if the branch moved since it was read.
            yield* git(input.repoRoot, ["update-ref", ref, input.tip, current]);
            undo.push(
              git(input.repoRoot, ["update-ref", ref, current, input.tip]).pipe(Effect.ignore),
            );
          }
          if (checkedOut) branch = null;
        } else {
          yield* git(input.repoRoot, ["update-ref", ref, input.tip, ""]);
          // Only while it is still the tip: a branch someone moved on since keeps their commits.
          undo.push(git(input.repoRoot, ["update-ref", "-d", ref, input.tip]).pipe(Effect.ignore));
        }
      }
      // The removal below is forced, so it must never meet a checkout that was already there.
      if (yield* fileSystem.exists(input.worktreePath).pipe(Effect.orElseSucceed(() => true))) {
        return yield* new HandoffGitStepError({
          step: "worktree",
          detail: "A checkout already sits where this one would go.",
        });
      }
      // Registered first: a failing post-checkout hook leaves the worktree behind.
      undo.push(
        git(input.repoRoot, ["worktree", "remove", "--force", input.worktreePath]).pipe(
          Effect.ignore,
        ),
      );
      yield* git(input.repoRoot, [
        ...NO_HOOKS,
        ...(branch === null
          ? ["worktree", "add", "--detach", input.worktreePath, input.tip]
          : ["worktree", "add", input.worktreePath, branch]),
      ]);
      // The working tree as it was, untracked files included, then the
      // index back on the tip so the changes show as uncommitted.
      // The branch may have moved between the check above and the checkout.
      if ((yield* out(input.worktreePath, ["rev-parse", "HEAD"])) !== input.tip) {
        return yield* new HandoffGitStepError({
          step: "worktree",
          detail: "The branch moved while the handed-off work was being checked out.",
        });
      }
      // A sparse checkout would otherwise leave out handed-off files outside its patterns.
      yield* git(input.worktreePath, [
        ...NO_HOOKS,
        "checkout",
        "--no-overlay",
        "--ignore-skip-worktree-bits",
        input.snapshot,
        "--",
        ".",
      ]);
      // By path, so the index is reset without writing the branch someone may have moved since.
      yield* git(input.worktreePath, [...NO_HOOKS, "reset", "--quiet", input.tip, "--", "."]);
      yield* git(input.repoRoot, ["update-ref", "-d", fetched]).pipe(Effect.ignore);
      return { branch, undo: rollback };
      // An interrupted apply is taken back like a failed one.
    }).pipe(
      Effect.onError(() => rollback),
      applying.withPermits(1),
    );
  });

  return HandoffGit.of({ prepare, pack, apply });
});

export const layer = Layer.effect(HandoffGit, make);
