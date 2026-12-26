import {
  CommandId,
  type OrchestrationV2Command,
  ThreadId,
  type OrchestrationV2ThreadShell,
  type PullRequestChecksState,
  type PullRequestDispatchedRun,
  PullRequestOperationError,
  type ThreadPullRequestWatch,
  type WatchedWorkflowRun,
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
import { workflowRunKey } from "../orchestration-v2/pullRequestWatch.ts";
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
      readonly runUrl?: string | undefined;
      readonly until?: PullRequestWatchUntil | undefined;
    }) => Effect.Effect<
      ResolvedTarget & {
        readonly watching: boolean;
        readonly wasWatching: boolean;
        readonly trackedRuns: ReadonlyArray<WatchedWorkflowRun>;
        readonly finishedRun?: PullRequestDispatchedRun;
        /** On an ended PR the watch can only follow workflow runs. */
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
      | PullRequestOperationError
      | PullRequestUnavailableError
    >;
  }
>()("t3/pullRequest/PullRequestWatchService") {}

export const trackedRuns = (watch: ThreadPullRequestWatch | undefined) =>
  (watch?.dispatchedRuns ?? []).flatMap(({ url, attempt, owed }) =>
    owed ? [{ url, attempt }] : [],
  );

function workflowRunUrl(target: ResolvedTarget, input: string) {
  const parsed = URL.parse(input);
  const match = parsed?.pathname.match(/^\/([^/]+\/[^/]+)\/actions\/runs\/([1-9]\d*)\/?$/);
  if (
    !parsed ||
    parsed.protocol !== "https:" ||
    parsed.username ||
    parsed.password ||
    parsed.host !== target.host ||
    match?.[1]?.toLowerCase() !== target.repository.toLowerCase()
  ) {
    return null;
  }
  return `${parsed.origin}/${match[1]}/actions/runs/${match[2]}`;
}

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
    readonly runUrl?: string | undefined;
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
    const reference = { projectId: thread.projectId, ...target };
    let run: (WatchedWorkflowRun & { readonly owed: boolean }) | undefined;
    let finishedRun: PullRequestDispatchedRun | undefined;
    if (watching && input.runUrl !== undefined) {
      const url = workflowRunUrl(target, input.runUrl);
      if (url === null) {
        return yield* new PullRequestOperationError({
          operation: "dispatchedRun",
          detail:
            "Pass a GitHub Actions run URL from the PR's repository, ending in /actions/runs/<id>.",
        });
      }
      const requested = yield* pullRequests.dispatchedRun({ ...reference, url });
      // If the watch already owes this result, leave delivery to the reactor, even if the run
      // finished between sweeps. Returning it here too would report the same result twice.
      const previous = before?.watch ?? before?.endedWatch;
      const owed =
        requested.status === "pending" ||
        previous?.dispatchedRuns?.some(
          (seen) => seen.owed && workflowRunKey(seen.url) === workflowRunKey(url),
        ) === true;
      run = { url: requested.url, attempt: requested.attempt, owed };
      if (!owed) finishedRun = requested;
    }
    const result = (watch: ThreadPullRequestWatch | undefined) => ({
      ...target,
      watching: watch !== undefined,
      wasWatching,
      trackedRuns: trackedRuns(watch),
      ...(finishedRun && { finishedRun }),
    });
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
            ...(run && { run }),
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
    const alreadyEnded = Effect.fnUntraced(function* (
      state: "merged" | "closed",
      summaryHead?: string,
    ) {
      const previous = before?.watch ?? before?.endedWatch;
      let headSha = summaryHead;
      let unread = false;
      if (!headSha) {
        const read = pullRequests.detail({ ...reference, allowStale: false });
        const ended = yield* read.pipe(
          // A detail cached before the PR ended can miss its last push.
          Effect.filterOrElse(
            (detail) => detail.state !== "open",
            () => pullRequests.invalidate({ reference }).pipe(Effect.andThen(read)),
          ),
          Effect.orElseSucceed(() => undefined),
        );
        headSha =
          ended?.headSha ?? (previous?.endedAt ? (previous.headSha ?? undefined) : undefined);
        unread = !ended && !headSha;
      }
      const listed = headSha
        ? yield* pullRequests
            .dispatchedRuns({ ...reference, headSha })
            .pipe(Effect.orElseSucceed(() => undefined))
        : [];
      const runs = (listed ?? []).flatMap(({ status, url, attempt }) => {
        if (status !== "pending") return [];
        // The list can lag the single-run read. A newer attempt is still pending.
        if (
          finishedRun &&
          workflowRunKey(finishedRun.url) === workflowRunKey(url) &&
          attempt <= finishedRun.attempt
        )
          return [];
        return [{ url, attempt }];
      });
      const runsUnread = unread || !listed;
      if ((run && (run.owed || wasWatching)) || runs.length > 0) {
        yield* setWatch({
          endedRuns: { headSha: headSha ?? null, runs, ...(runsUnread && { unlisted: true }) },
        });
      }
      return {
        ...result(watchedLink(yield* requireThread(thread.id))?.watch),
        state,
        ...(runsUnread && { runsUnread }),
      };
    });
    // A snapshot can precede the watch's merge pass. Let that pass deliver the merge and
    // scan the final head when an agent adds a run. A closed PR may have reopened.
    const active = wasWatching && before.watch?.endedAt === undefined;
    if (watching && before?.snapshot?.state === "merged" && !(active && input.runUrl))
      return yield* alreadyEnded("merged");
    // A pending rollup has no failure yet, so any failure the first read finds is news.
    let checksPendingAtStart: boolean | undefined;
    let checksStateAtStart: PullRequestChecksState | undefined;
    // A watch that outlived its PR says nothing about whether the PR reopened.
    if (watching && !active) {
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
        return yield* alreadyEnded(read.state, read.headSha);
      }
      if (read === undefined && before?.watch?.endedAt !== undefined) {
        if (run) yield* setWatch({ endedRuns: { headSha: before.watch.headSha, runs: [] } });
        return result(watchedLink(yield* requireThread(thread.id))?.watch);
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
      ...result(watchedLink(after)?.watch),
      ...(checksStateAtStart !== undefined && { checksState: checksStateAtStart }),
    };
  });

  return PullRequestWatchService.of({ setWatching });
});

export const layer = Layer.effect(PullRequestWatchService, make);
