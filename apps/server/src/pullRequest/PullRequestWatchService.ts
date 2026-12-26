import {
  CommandId,
  type OrchestrationV2Command,
  ThreadId,
  type OrchestrationV2ThreadShell,
  type PullRequestChecksState,
  type PullRequestUnavailableError,
  type PullRequestWatchUntil,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { ownHeadBranch, withoutLaterRuns } from "../orchestration-v2/pullRequestWatch.ts";
import * as PullRequestService from "./PullRequestService.ts";
import {
  resolveTarget,
  type PullRequestTarget,
  type PullRequestTargetError,
  type ResolvedTarget,
} from "./pullRequestTarget.ts";
import {
  threadPullRequestKeysEqual,
  threadPullRequestsOf,
} from "../sourceControl/threadPullRequests.ts";

export class PullRequestWatchFailedError extends Schema.TaggedError<PullRequestWatchFailedError>()(
  "PullRequestWatchFailedError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not change whether the pull request is watched.";
  }
}

export class PullRequestWatchFromSubagentError extends Schema.TaggedError<PullRequestWatchFromSubagentError>()(
  "PullRequestWatchFromSubagentError",
  {},
) {
  override get message(): string {
    return "This thread is a subagent, so it cannot watch pull requests. Its parent thread owns the pull request: finish your task and report back instead.";
  }
}

export class PullRequestWatchThreadNotFoundError extends Schema.TaggedError<PullRequestWatchThreadNotFoundError>()(
  "PullRequestWatchThreadNotFoundError",
  { threadId: ThreadId },
) {
  override get message(): string {
    return `Thread ${this.threadId} was not found.`;
  }
}

export class PullRequestWatchService extends Context.Service<
  PullRequestWatchService,
  {
    readonly setWatching: (input: {
      readonly threadId: ThreadId;
      readonly target: PullRequestTarget;
      readonly watching: boolean;
      readonly until?: PullRequestWatchUntil | undefined;
    }) => Effect.Effect<
      ResolvedTarget & {
        readonly watching: boolean;
        readonly wasWatching: boolean;
        /** Set when the PR already ended, so no watch was registered. */
        readonly state?: "merged" | "closed";
        /** The ended PR's runs could not be read, so one may still be running unwatched. */
        readonly runsUnread?: boolean;
        /** CI as the start read saw it. Checks that already passed never wake the watch. */
        readonly checksState?: PullRequestChecksState;
      },
      | PullRequestWatchFailedError
      | PullRequestWatchFromSubagentError
      | PullRequestWatchThreadNotFoundError
      | PullRequestTargetError
      | PullRequestUnavailableError
    >;
  }
>()("t3/pullRequest/PullRequestWatchService") {}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const pullRequests = yield* PullRequestService.PullRequestService;
  const random = yield* SecureRandom.SecureRandom;

  const requireThread = Effect.fn("PullRequestWatchService.requireThread")(function* (
    threadId: ThreadId,
  ) {
    const thread = yield* engine
      .getThreadShell(threadId)
      .pipe(Effect.mapError((cause) => new PullRequestWatchFailedError({ cause })));
    if (thread === null || thread.deletedAt !== null) {
      return yield* new PullRequestWatchThreadNotFoundError({ threadId });
    }
    return thread;
  });

  // Keep the registration span stable across the service extraction.
  const setWatching = Effect.fn("PullRequestsToolkit.setWatching")(function* (input: {
    readonly threadId: ThreadId;
    readonly target: PullRequestTarget;
    readonly watching: boolean;
    readonly until?: PullRequestWatchUntil | undefined;
  }) {
    const { watching } = input;
    const thread = yield* requireThread(input.threadId);
    const project = yield* pullRequests
      .addressedProject(thread.projectId)
      .pipe(Effect.mapError((cause) => new PullRequestWatchFailedError({ cause })));
    const target = yield* resolveTarget(input.target, project);
    const watchedLink = (shell: OrchestrationV2ThreadShell) =>
      threadPullRequestsOf(shell).find(
        (link) => link.source !== "stack-dismissed" && threadPullRequestKeysEqual(link, target),
      );
    if (watching && thread.lineage.relationshipToParent === "subagent") {
      return yield* new PullRequestWatchFromSubagentError();
    }
    const before = watchedLink(thread);
    const wasWatching = before?.watch !== undefined;
    const setWatch = (
      extra: Partial<Extract<OrchestrationV2Command, { type: "thread.pull-request.watch" }>>,
    ) =>
      random.uuidV4().pipe(
        Effect.orDie,
        Effect.flatMap((uuid) =>
          engine.dispatch({
            type: "thread.pull-request.watch",
            commandId: CommandId.make(`server:mcp-pr-watch:${thread.id}:${uuid}`),
            threadId: thread.id,
            host: target.host,
            repository: target.repository,
            number: target.number,
            watching,
            ...(watching ? { link: { url: target.url, source: "agent" as const } } : {}),
            ...extra,
          }),
        ),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.failCause(cause as Cause.Cause<never>)
            : Effect.fail(new PullRequestWatchFailedError({ cause })),
        ),
      );
    // A watch on an ended PR has only its unfinished runs left to report.
    const alreadyEnded = Effect.fnUntraced(function* (state: "merged" | "closed") {
      const reference = { projectId: thread.projectId, ...target };
      const read = pullRequests.detail({ ...reference, allowStale: false });
      const ended = yield* read.pipe(
        // A detail cached before the PR ended can miss its last push.
        Effect.filterOrElse(
          (detail) => detail.state !== "open",
          () => pullRequests.invalidate({ reference }).pipe(Effect.andThen(read)),
        ),
        Effect.flatMap((detail) => {
          const { headSha } = detail;
          if (headSha == null) return Effect.succeed(null);
          const headBranch = ownHeadBranch(detail, target.repository);
          return pullRequests.dispatchedRuns({ ...reference, headSha, headBranch }).pipe(
            Effect.map((runs) => ({
              headSha,
              runs: withoutLaterRuns(runs, detail)
                .filter((run) => run.status === "pending")
                .map(({ url, attempt }) => ({ url, attempt })),
            })),
          );
        }),
        Effect.orElseSucceed(() => undefined),
      );
      const follows = ended != null && ended.runs.length > 0;
      if (follows) yield* setWatch({ endedRuns: ended });
      return {
        ...target,
        watching: wasWatching || follows,
        wasWatching,
        state,
        ...(ended === undefined && { runsUnread: true }),
      };
    });
    // A closed snapshot still gets a read below, since the PR may have reopened.
    if (watching && before?.snapshot?.state === "merged") return yield* alreadyEnded("merged");
    // A pending rollup has no failure yet, so any failure the first read finds is news.
    let checksPendingAtStart: boolean | undefined;
    let checksStateAtStart: PullRequestChecksState | undefined;
    // A watch that outlived its PR says nothing about whether the PR reopened.
    if (watching && (!wasWatching || before.watch?.endedAt !== undefined)) {
      const read = yield* pullRequests
        .summary(
          {
            projectId: thread.projectId,
            host: target.host,
            repository: target.repository,
            number: target.number,
            allowStale: false,
          },
          { recoverTransientFailure: false, bypassCache: true },
        )
        .pipe(
          Effect.catchTags({
            // Host and transport errors can recover while the watch is active.
            // A failed read leaves the seed to the link's last sync.
            PullRequestOperationError: () => Effect.undefined,
          }),
        );
      if (read?.state === "merged" || read?.state === "closed") {
        return yield* alreadyEnded(read.state);
      }
      if (read === undefined && before?.watch?.endedAt !== undefined) {
        return { ...target, watching: true, wasWatching };
      }
      checksPendingAtStart = read === undefined ? undefined : read.checksState === "pending";
      checksStateAtStart = read?.checksState ?? undefined;
    }
    yield* setWatch({
      ...(watching && input.until !== undefined && { until: input.until }),
      ...(watching && checksPendingAtStart !== undefined
        ? { checksPending: checksPendingAtStart }
        : {}),
    });
    const after = yield* requireThread(thread.id);
    return {
      ...target,
      watching: watchedLink(after)?.watch !== undefined,
      wasWatching,
      ...(checksStateAtStart !== undefined && { checksState: checksStateAtStart }),
    };
  });

  return PullRequestWatchService.of({ setWatching });
});

export const layer = Layer.effect(PullRequestWatchService, make);
