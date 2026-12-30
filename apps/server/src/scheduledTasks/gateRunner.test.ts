import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  ProjectId,
  ScheduledTaskId,
  type ScheduledTaskGate,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as GateRunner from "./gateRunner.ts";

const makeLayer = (workspaceRoot: string | null) =>
  GateRunner.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeServices.layer,
        Layer.mock(ProjectService.ProjectService)({
          getById: (projectId) =>
            Effect.succeed(
              workspaceRoot === null
                ? Option.none()
                : Option.some({
                    id: projectId,
                    workspaceRoot,
                  } as never),
            ),
        }),
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadShell: () => Effect.succeed(null),
        }),
      ),
    ),
  );

const sampleTask = {
  id: ScheduledTaskId.make("scheduled-task:gate-test"),
  projectId: ProjectId.make("project:gate-test"),
  threadId: null,
  workspaceStrategy: { type: "root" as const },
};

it.live("runs a passing shell pre-check and captures stdout and env vars", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped();
    const result = yield* GateRunner.ScheduledTaskGateRunner.pipe(
      Effect.flatMap((runner) =>
        runner.run({
          task: sampleTask,
          gate: {
            command:
              'printf "ok task=%s project=%s root=%s\\n" "$T3CODE_SCHEDULED_TASK_ID" "$T3CODE_PROJECT_ID" "$T3CODE_PROJECT_ROOT"',
          },
        }),
      ),
      Effect.provide(makeLayer(dir)),
    );
    expect(result.outcome).toBe("passed");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(`task=${sampleTask.id}`);
    expect(result.stdout).toContain(`project=${sampleTask.projectId}`);
    expect(result.stdout).toContain(`root=${dir}`);
    expect(result.stdoutTruncated).toBe(false);
    expect(result.summary).toContain("ok task=");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("captures non-zero exit code, stdout, and stderr on failure", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped();
    const result = yield* GateRunner.ScheduledTaskGateRunner.pipe(
      Effect.flatMap((runner) =>
        runner.run({
          task: sampleTask,
          gate: {
            command: 'echo "run 123 failed"; echo "fatal: ci red" >&2; exit 2',
          },
        }),
      ),
      Effect.provide(makeLayer(dir)),
    );
    expect(result.outcome).toBe("failed");
    expect(result.exitCode).toBe(2);
    expect(result.stdout.trim()).toBe("run 123 failed");
    expect(result.stderr.trim()).toBe("fatal: ci red");
    expect(result.summary).toBe("Exit 2: fatal: ci red");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("bounds large output without deadlocking and keeps head and tail", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped();
    const result = yield* GateRunner.ScheduledTaskGateRunner.pipe(
      Effect.flatMap((runner) =>
        runner.run({
          task: sampleTask,
          gate: {
            command:
              'node -e \'process.stdout.write("HEAD_MARKER\\n" + "x".repeat(40000) + "\\nTAIL_MARKER\\n"); process.exit(1);\'',
          },
        }),
      ),
      Effect.provide(makeLayer(dir)),
    );
    expect(result.outcome).toBe("failed");
    expect(result.exitCode).toBe(1);
    expect(result.stdoutTruncated).toBe(true);
    expect(result.stdout).toContain("HEAD_MARKER");
    expect(result.stdout).toContain("TAIL_MARKER");
    expect(result.stdout).toContain("bytes omitted");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("kills timed-out commands and reports timed_out with partial output", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped();
    const result = yield* GateRunner.ScheduledTaskGateRunner.pipe(
      Effect.flatMap((runner) =>
        runner.run({
          task: sampleTask,
          gate: {
            command: 'echo "starting slow check"; sleep 30',
            timeoutSeconds: 1,
          },
        }),
      ),
      Effect.provide(makeLayer(dir)),
    );
    expect(result.outcome).toBe("timed_out");
    expect(result.exitCode).toBeNull();
    expect(result.errorMessage).toContain("timed out after 1s");
    expect(result.stdout).toContain("starting slow check");
    expect(result.summary).toContain("Timed out after 1s");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("reports an error when no working directory exists", () =>
  Effect.gen(function* () {
    const result = yield* GateRunner.ScheduledTaskGateRunner.pipe(
      Effect.flatMap((runner) =>
        runner.run({
          task: sampleTask,
          gate: { command: "echo hi" },
        }),
      ),
      Effect.provide(makeLayer("/nonexistent-gate-cwd-12345")),
    );
    expect(result.outcome).toBe("error");
    expect(result.exitCode).toBeNull();
    expect(result.errorMessage).toContain("working directory");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it("formats gated prompts with safe fences and preserves the user prompt under max length", () => {
  const gate: ScheduledTaskGate = { command: "echo ```fence```; exit 1", timeoutSeconds: 30 };
  const formatted = GateRunner.formatGatedPrompt("Fix the nightly failure.", gate, {
    outcome: "failed",
    exitCode: 1,
    durationMs: 1_250,
    stdout: "output with ``` backticks",
    stderr: "err line",
    stdoutTruncated: false,
    stderrTruncated: false,
    errorMessage: null,
    summary: "Exit 1: err line",
  });
  expect(formatted).toContain("[Scheduled task pre-check failed (exit code 1, 1.3s)]");
  expect(formatted).toContain("````\noutput with ``` backticks\n````");
  expect(formatted).toContain("Stderr:\n```\nerr line\n```");
  expect(formatted.endsWith("Fix the nightly failure.")).toBe(true);

  const hugePrompt = "P".repeat(PROVIDER_SEND_TURN_MAX_INPUT_CHARS - 120);
  const bounded = GateRunner.formatGatedPrompt(hugePrompt, gate, {
    outcome: "failed",
    exitCode: 1,
    durationMs: 500,
    stdout: "S".repeat(10_000),
    stderr: "E".repeat(10_000),
    stdoutTruncated: true,
    stderrTruncated: true,
    errorMessage: null,
    summary: "Exit 1",
  });
  expect(bounded.length).toBeLessThanOrEqual(PROVIDER_SEND_TURN_MAX_INPUT_CHARS);
  expect(bounded.endsWith(hugePrompt)).toBe(true);
});
