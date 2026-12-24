import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import { ChildProcess, type ChildProcessSpawner } from "effect/process";

/** The native Codex behind `pid`: a launcher becomes it or, like npm's, runs it as a child. */
const findCodexProgram = Effect.fn("CodexAdapter.findCodexProgram")(function* (
  pid: number,
  fileSystem: FileSystem.FileSystem,
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
) {
  const platform = yield* HostProcess.Platform;
  const programs: Array<string> = [];
  if (platform === "linux") {
    const children = yield* fileSystem
      .readFileString(`/proc/${pid}/task/${pid}/children`)
      .pipe(Effect.orElseSucceed(() => ""));
    for (const candidate of [pid, ...children.split(" ").filter(Boolean)]) {
      const link = yield* fileSystem
        .readLink(`/proc/${candidate}/exe`)
        .pipe(Effect.orElseSucceed(() => ""));
      programs.push(link);
    }
  } else if (platform === "darwin") {
    // Codex leads its own process group. `ps` can show a bare "codex" where lsof has the path.
    // The limit is for lsof, which closes every possible fd. The locale keeps non-ASCII paths readable.
    const files = yield* spawner
      .string(
        ChildProcess.make("/bin/sh", [
          "-c",
          'ulimit -n 256 2>/dev/null; LC_ALL=en_US.UTF-8 exec /usr/sbin/lsof "$@"',
          "lsof",
          "-nP",
          "-w",
          "-a",
          "-g",
          String(pid),
          "-d",
          "txt",
          "-Fn",
        ]),
      )
      .pipe(
        Effect.timeout("5 seconds"),
        Effect.orElseSucceed(() => ""),
      );
    for (const line of files.split("\n")) if (line.startsWith("n")) programs.push(line.slice(1));
  }
  const program = programs.find((path) =>
    /^\/(?:.*\/)?codex(?:-[^/]*)?(?: \(deleted\))?$/.test(path),
  );
  if (program === undefined) return undefined;
  return yield* fileSystem.realPath(program).pipe(Effect.orElseSucceed(() => program));
});

export const watchCodexProgram = Effect.fn("CodexAdapter.watchCodexProgram")(function* (
  pid: number,
  fileSystem: FileSystem.FileSystem,
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
) {
  const program = yield* findCodexProgram(pid, fileSystem, spawner);
  if (program === undefined) return Effect.succeed(false);
  const identify = fileSystem.stat(program).pipe(
    Effect.map(
      ({ ino, size, mtime }) =>
        `${Option.getOrUndefined(ino)}:${size}:${Option.getOrUndefined(mtime)?.getTime()}`,
    ),
    Effect.catch((error) => Effect.succeed(error.reason._tag === "NotFound" ? "gone" : undefined)),
  );
  const launched = yield* identify;
  const onLinux = (yield* HostProcess.Platform) === "linux";
  // Linux marks a deleted program. Asked last, or `launched` could already be the new program.
  if (onLinux && (yield* findCodexProgram(pid, fileSystem, spawner))?.endsWith(" (deleted)")) {
    return Effect.succeed(true);
  }
  // A path missing without that mark is inside a container.
  if (launched === "gone") return Effect.succeed(!onLinux);
  return identify.pipe(
    Effect.map(
      (current) => current !== undefined && launched !== undefined && current !== launched,
    ),
  );
});
