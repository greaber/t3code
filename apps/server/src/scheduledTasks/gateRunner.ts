import {
  DEFAULT_SCHEDULED_TASK_GATE_TIMEOUT_SECONDS,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  type ScheduledTask,
  type ScheduledTaskGate,
  type ScheduledTaskGateOutcome,
  ThreadId,
} from "@t3tools/contracts";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Stream from "effect/Stream";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";

const GATE_STREAM_MAX_BYTES = 16 * 1024;
const GATE_STREAM_HEAD_BYTES = 4 * 1024;
const GATE_STREAM_TAIL_BYTES = GATE_STREAM_MAX_BYTES - GATE_STREAM_HEAD_BYTES;
const GATE_COMMAND_PROMPT_MAX_CHARS = 2_000;
const GATE_SUMMARY_MAX_CHARS = 400;
const GATE_FORCE_KILL_AFTER = Duration.seconds(2);
const GATE_POST_KILL_DRAIN_TIMEOUT = Duration.millis(500);

export interface GateRunResult {
  readonly outcome: ScheduledTaskGateOutcome;
  readonly exitCode: number | null;
  readonly durationMs: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly stdoutTruncated: boolean;
  readonly stderrTruncated: boolean;
  readonly errorMessage: string | null;
  readonly summary: string | null;
}

export interface GateRunInput {
  readonly task: Pick<ScheduledTask, "id" | "projectId" | "threadId" | "workspaceStrategy">;
  readonly gate: ScheduledTaskGate;
}

interface BoundedCapture {
  readonly text: string;
  readonly truncated: boolean;
  readonly totalBytes: number;
}

class BoundedByteBuffer {
  private readonly head: Uint8Array[] = [];
  private headBytes = 0;
  private tailChunks: Uint8Array[] = [];
  private tailBytes = 0;
  totalBytes = 0;
  truncated = false;

  push(chunk: Uint8Array): void {
    if (chunk.byteLength === 0) return;
    this.totalBytes += chunk.byteLength;
    if (!this.truncated) {
      if (this.headBytes + chunk.byteLength <= GATE_STREAM_MAX_BYTES) {
        this.head.push(chunk);
        this.headBytes += chunk.byteLength;
        return;
      }
      // First overflow: keep the first GATE_STREAM_HEAD_BYTES as head and roll the rest into tail.
      const combined = concatBytes([...this.head, chunk]);
      this.head.length = 0;
      this.head.push(combined.slice(0, GATE_STREAM_HEAD_BYTES));
      this.headBytes = GATE_STREAM_HEAD_BYTES;
      this.truncated = true;
      const tailSlice = combined.slice(
        Math.max(GATE_STREAM_HEAD_BYTES, combined.byteLength - GATE_STREAM_TAIL_BYTES),
      );
      this.tailChunks = tailSlice.byteLength > 0 ? [tailSlice] : [];
      this.tailBytes = tailSlice.byteLength;
      return;
    }
    this.tailChunks.push(chunk);
    this.tailBytes += chunk.byteLength;
    // Periodically compact tail so steady output never holds unbounded chunk arrays.
    if (this.tailBytes > GATE_STREAM_TAIL_BYTES * 2) {
      const merged = concatBytes(this.tailChunks);
      const kept = merged.slice(merged.byteLength - GATE_STREAM_TAIL_BYTES);
      this.tailChunks = [kept];
      this.tailBytes = kept.byteLength;
    }
  }

  finish(): BoundedCapture {
    const decoder = new TextDecoder("utf-8", { fatal: false });
    if (!this.truncated) {
      return {
        text: decoder.decode(concatBytes(this.head)),
        truncated: false,
        totalBytes: this.totalBytes,
      };
    }
    const headText = decoder.decode(concatBytes(this.head));
    const mergedTail = concatBytes(this.tailChunks);
    const tailBytes =
      mergedTail.byteLength > GATE_STREAM_TAIL_BYTES
        ? mergedTail.subarray(mergedTail.byteLength - GATE_STREAM_TAIL_BYTES)
        : mergedTail;
    const tailText = decoder.decode(tailBytes);
    const omitted = Math.max(0, this.totalBytes - this.headBytes - tailBytes.byteLength);
    return {
      text: `${headText}\n… [${omitted} bytes omitted] …\n${tailText}`,
      truncated: true,
      totalBytes: this.totalBytes,
    };
  }
}

function concatBytes(chunks: ReadonlyArray<Uint8Array>): Uint8Array {
  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0]!;
  let total = 0;
  for (const chunk of chunks) total += chunk.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function truncateChars(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  if (maxChars <= 1) return "…".slice(0, maxChars);
  const cut = maxChars - 1;
  const end = splitsSurrogatePair(value, cut) ? cut - 1 : cut;
  return `${value.slice(0, Math.max(0, end))}…`;
}

function firstNonEmptyLine(text: string): string | null {
  for (const raw of text.split(/\r?\n/)) {
    const trimmed = raw.trim();
    if (trimmed.length > 0) return trimmed;
  }
  return null;
}

function summarizeGateResult(input: {
  readonly outcome: ScheduledTaskGateOutcome;
  readonly exitCode: number | null;
  readonly timeoutSeconds: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly errorMessage: string | null;
}): string | null {
  const snippet = firstNonEmptyLine(input.stderr) ?? firstNonEmptyLine(input.stdout);
  if (input.outcome === "passed") {
    return snippet === null ? null : truncateChars(snippet, GATE_SUMMARY_MAX_CHARS);
  }
  if (input.outcome === "timed_out") {
    const prefix = `Timed out after ${input.timeoutSeconds}s`;
    return truncateChars(
      snippet === null ? prefix : `${prefix}: ${snippet}`,
      GATE_SUMMARY_MAX_CHARS,
    );
  }
  if (input.outcome === "error") {
    return truncateChars(input.errorMessage ?? "Pre-check failed to run.", GATE_SUMMARY_MAX_CHARS);
  }
  const prefix = input.exitCode === null ? "Exited without code" : `Exit ${input.exitCode}`;
  return truncateChars(snippet === null ? prefix : `${prefix}: ${snippet}`, GATE_SUMMARY_MAX_CHARS);
}

function fencedBlock(content: string): string {
  let maxRun = 2;
  for (const match of content.matchAll(/`+/g)) {
    if (match[0].length > maxRun) maxRun = match[0].length;
  }
  const fence = "`".repeat(maxRun + 1);
  return `${fence}\n${content}\n${fence}`;
}

function formatDuration(durationMs: number): string {
  if (durationMs < 1_000) return `${durationMs}ms`;
  return `${(durationMs / 1_000).toFixed(1)}s`;
}

export function formatGatedPrompt(
  prompt: string,
  gate: ScheduledTaskGate,
  result: GateRunResult,
): string {
  const timeoutSeconds = gate.timeoutSeconds ?? DEFAULT_SCHEDULED_TASK_GATE_TIMEOUT_SECONDS;
  const headerLine =
    result.outcome === "timed_out"
      ? `[Scheduled task pre-check timed out after ${timeoutSeconds}s]`
      : result.outcome === "error"
        ? `[Scheduled task pre-check error (${formatDuration(result.durationMs)})]`
        : result.exitCode === null
          ? `[Scheduled task pre-check failed (terminated without exit code, ${formatDuration(result.durationMs)})]`
          : `[Scheduled task pre-check failed (exit code ${result.exitCode}, ${formatDuration(result.durationMs)})]`;

  const buildHeader = (stdoutText: string, stderrText: string, includeCommand: boolean): string => {
    const sections: string[] = [headerLine];
    if (result.errorMessage !== null) {
      sections.push(`Error: ${result.errorMessage}`);
    }
    if (includeCommand) {
      sections.push(
        `Command:\n${fencedBlock(truncateChars(gate.command, GATE_COMMAND_PROMPT_MAX_CHARS))}`,
      );
    }
    if (stdoutText.length > 0) {
      sections.push(
        `${result.stdoutTruncated ? "Stdout (truncated):" : "Stdout:"}\n${fencedBlock(stdoutText)}`,
      );
    }
    if (stderrText.length > 0) {
      sections.push(
        `${result.stderrTruncated ? "Stderr (truncated):" : "Stderr:"}\n${fencedBlock(stderrText)}`,
      );
    }
    if (stdoutText.length === 0 && stderrText.length === 0 && result.errorMessage === null) {
      sections.push("Output: (empty)");
    }
    return sections.join("\n\n");
  };

  const stdout = result.stdout.trimEnd();
  const stderr = result.stderr.trimEnd();
  const separator = "\n\n";
  const full = `${buildHeader(stdout, stderr, true)}${separator}${prompt}`;
  if (full.length <= PROVIDER_SEND_TURN_MAX_INPUT_CHARS) return full;

  // Preserve the user's prompt intact; shrink gate command/output to fit the provider budget.
  const budget = PROVIDER_SEND_TURN_MAX_INPUT_CHARS - prompt.length - separator.length;
  if (budget <= headerLine.length) {
    return `${headerLine}${separator}${prompt}`;
  }
  const overhead = buildHeader("", "", false).length + 80;
  const outputBudget = Math.max(0, budget - overhead);
  const half = Math.floor(outputBudget / 2);
  const trimmedStdout = stdout.length > 0 ? truncateChars(stdout, half) : "";
  const remaining = Math.max(0, outputBudget - trimmedStdout.length);
  const trimmedStderr = stderr.length > 0 ? truncateChars(stderr, remaining) : "";
  const compact = `${buildHeader(trimmedStdout, trimmedStderr, false)}${separator}${prompt}`;
  if (compact.length <= PROVIDER_SEND_TURN_MAX_INPUT_CHARS) return compact;
  return `${headerLine}${separator}${prompt}`;
}

export class ScheduledTaskGateRunner extends Context.Reference<{
  readonly run: (input: GateRunInput) => Effect.Effect<GateRunResult>;
}>("t3/scheduledTasks/ScheduledTaskGateRunner", {
  defaultValue: () => ({
    run: () =>
      Effect.succeed({
        outcome: "error",
        exitCode: null,
        durationMs: 0,
        stdout: "",
        stderr: "",
        stdoutTruncated: false,
        stderrTruncated: false,
        errorMessage: "Scheduled task pre-check runner is unavailable.",
        summary: "Scheduled task pre-check runner is unavailable.",
      }),
  }),
}) {}

const make = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const projectService = yield* ProjectService.ProjectService;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const platform = yield* HostProcess.Platform;
  const hostEnv = yield* HostProcess.Environment;

  const existingDirectory = (candidate: string | null | undefined) =>
    candidate == null || candidate.trim() === ""
      ? Effect.succeed<string | null>(null)
      : fileSystem.stat(candidate).pipe(
          Effect.map((info) => (info.type === "Directory" ? candidate : null)),
          Effect.orElseSucceed(() => null),
        );

  const resolveContext = Effect.fnUntraced(function* (task: GateRunInput["task"]) {
    const project = yield* projectService.getById(task.projectId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    );
    const projectRoot = project?.workspaceRoot ?? null;

    if (task.threadId !== null) {
      const shell = yield* threadManagement
        .getThreadShell(ThreadId.make(task.threadId))
        .pipe(Effect.orElseSucceed(() => null));
      const threadDir = yield* existingDirectory(shell?.worktreePath);
      if (threadDir !== null) return { cwd: threadDir, projectRoot };
    }
    if (task.workspaceStrategy.type === "existing_worktree") {
      const strategyDir = yield* existingDirectory(task.workspaceStrategy.worktreePath);
      if (strategyDir !== null) return { cwd: strategyDir, projectRoot };
    }
    const rootDir = yield* existingDirectory(projectRoot);
    return { cwd: rootDir, projectRoot };
  });

  const resolveShell = Effect.fnUntraced(function* (command: string) {
    if (platform === "win32") {
      return {
        executable: hostEnv.ComSpec ?? "cmd.exe",
        args: ["/d", "/s", "/c", command] as const,
      };
    }
    const hasBash = yield* fileSystem.exists("/bin/bash").pipe(Effect.orElseSucceed(() => false));
    return {
      executable: hasBash ? "/bin/bash" : "/bin/sh",
      args: ["-c", command] as const,
    };
  });

  const run = Effect.fn("ScheduledTaskGateRunner.run")(function* (input: GateRunInput) {
    const startedMs = yield* Clock.currentTimeMillis;
    const timeoutSeconds = input.gate.timeoutSeconds ?? DEFAULT_SCHEDULED_TASK_GATE_TIMEOUT_SECONDS;
    const { cwd, projectRoot } = yield* resolveContext(input.task);
    if (cwd === null) {
      const durationMs = Math.max(0, (yield* Clock.currentTimeMillis) - startedMs);
      const errorMessage = "Gate working directory was not found.";
      return {
        outcome: "error" as const,
        exitCode: null,
        durationMs,
        stdout: "",
        stderr: "",
        stdoutTruncated: false,
        stderrTruncated: false,
        errorMessage,
        summary: errorMessage,
      };
    }

    const shell = yield* resolveShell(input.gate.command);
    const env: Record<string, string | undefined> = {
      ...hostEnv,
      NO_COLOR: "1",
      TERM: "dumb",
      T3CODE_SCHEDULED_TASK_ID: input.task.id,
      T3CODE_PROJECT_ID: input.task.projectId,
      ...(projectRoot === null ? {} : { T3CODE_PROJECT_ROOT: projectRoot }),
    };

    const command = ChildProcess.make(shell.executable, [...shell.args], {
      cwd,
      env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      forceKillAfter: GATE_FORCE_KILL_AFTER,
    });

    const stdoutBuffer = new BoundedByteBuffer();
    const stderrBuffer = new BoundedByteBuffer();

    return yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(command);
        const stdoutFiber = yield* handle.stdout.pipe(
          Stream.runForEach((chunk) => Effect.sync(() => stdoutBuffer.push(chunk))),
          Effect.ignore,
          Effect.forkScoped,
        );
        const stderrFiber = yield* handle.stderr.pipe(
          Stream.runForEach((chunk) => Effect.sync(() => stderrBuffer.push(chunk))),
          Effect.ignore,
          Effect.forkScoped,
        );

        const waitAll = Effect.all(
          [handle.exitCode, Fiber.join(stdoutFiber), Fiber.join(stderrFiber)],
          { concurrency: "unbounded" },
        ).pipe(Effect.map(([code]) => Number(code)));

        const completed = yield* waitAll.pipe(
          Effect.timeoutOption(Duration.seconds(timeoutSeconds)),
        );

        if (Option.isNone(completed)) {
          yield* handle.kill({ forceKillAfter: GATE_FORCE_KILL_AFTER }).pipe(Effect.ignore);
          yield* Effect.all([Fiber.join(stdoutFiber), Fiber.join(stderrFiber)], {
            concurrency: "unbounded",
          }).pipe(Effect.timeoutOption(GATE_POST_KILL_DRAIN_TIMEOUT), Effect.ignore);
          const durationMs = Math.max(0, (yield* Clock.currentTimeMillis) - startedMs);
          const stdout = stdoutBuffer.finish();
          const stderr = stderrBuffer.finish();
          const errorMessage = `Pre-check timed out after ${timeoutSeconds}s.`;
          return {
            outcome: "timed_out" as const,
            exitCode: null,
            durationMs,
            stdout: stdout.text,
            stderr: stderr.text,
            stdoutTruncated: stdout.truncated,
            stderrTruncated: stderr.truncated,
            errorMessage,
            summary: summarizeGateResult({
              outcome: "timed_out",
              exitCode: null,
              timeoutSeconds,
              stdout: stdout.text,
              stderr: stderr.text,
              errorMessage,
            }),
          };
        }

        const exitCode = Number.isFinite(completed.value) ? completed.value : null;
        const outcome: ScheduledTaskGateOutcome = exitCode === 0 ? "passed" : "failed";
        const durationMs = Math.max(0, (yield* Clock.currentTimeMillis) - startedMs);
        const stdout = stdoutBuffer.finish();
        const stderr = stderrBuffer.finish();
        return {
          outcome,
          exitCode,
          durationMs,
          stdout: stdout.text,
          stderr: stderr.text,
          stdoutTruncated: stdout.truncated,
          stderrTruncated: stderr.truncated,
          errorMessage: null,
          summary: summarizeGateResult({
            outcome,
            exitCode,
            timeoutSeconds,
            stdout: stdout.text,
            stderr: stderr.text,
            errorMessage: null,
          }),
        };
      }),
    ).pipe(
      Effect.catch((error) =>
        Effect.gen(function* () {
          const durationMs = Math.max(0, (yield* Clock.currentTimeMillis) - startedMs);
          const stdout = stdoutBuffer.finish();
          const stderr = stderrBuffer.finish();
          const errorMessage =
            error instanceof Error && error.message.length > 0
              ? truncateChars(error.message, GATE_SUMMARY_MAX_CHARS)
              : "Pre-check process failed to start.";
          return {
            outcome: "error" as const,
            exitCode: null,
            durationMs,
            stdout: stdout.text,
            stderr: stderr.text,
            stdoutTruncated: stdout.truncated,
            stderrTruncated: stderr.truncated,
            errorMessage,
            summary: summarizeGateResult({
              outcome: "error",
              exitCode: null,
              timeoutSeconds,
              stdout: stdout.text,
              stderr: stderr.text,
              errorMessage,
            }),
          };
        }),
      ),
    );
  });

  return { run };
});

export const layer = Layer.effect(ScheduledTaskGateRunner, make);
