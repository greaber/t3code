import * as Effect from "effect/Effect";
import type * as VcsProcess from "./VcsProcess.ts";

// Status can hide edits to assume-unchanged and skip-worktree paths. Inspect the
// whole index even when the project root is a subdirectory of the checkout.
export const gitIndexHidesEdits = Effect.fn("gitIndexHidesEdits")(function* (
  vcsProcess: VcsProcess.VcsProcess["Service"],
  cwd: string,
  operation: string,
) {
  let flagged = false;
  let recordStart = true;
  yield* vcsProcess.run({
    operation,
    command: "git",
    cwd,
    args: ["ls-files", "-v", "-z", "--", ":/"],
    maxOutputBytes: 1,
    outputMode: "truncate",
    // Only each record's leading tag matters; scan NUL-delimited records.
    onStdoutChunk: (chunk) => {
      let start = 0;
      while (start < chunk.length && !flagged) {
        if (recordStart) {
          const tag = chunk[start]!;
          flagged = (tag >= 97 && tag <= 122) || tag === 83;
        }
        const end = chunk.indexOf(0, start);
        recordStart = end !== -1;
        if (!recordStart) break;
        start = end + 1;
      }
    },
  });
  return flagged;
});
