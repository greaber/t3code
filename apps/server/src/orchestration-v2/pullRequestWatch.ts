import type {
  OrchestrationV2Notification,
  PullRequestCheck,
  PullRequestComment,
  PullRequestDetail,
  PullRequestDispatchedRun,
  ThreadPullRequestWatch,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

/** Bounds consecutive comment-only wakes to stop bot reply loops; check, conflict, or push news resets it. */
export const PULL_REQUEST_WATCH_WAKE_LIMIT = 10;
/** How long a head may go without any check before the agent is told none reported. */
export const PULL_REQUEST_WATCH_NO_CHECKS_MS = 15 * 60_000;
/** A run can stay queued forever, and its watch must not hold a merged thread that long. */
const ENDED_RUNS_LIMIT_MS = 24 * 60 * 60_000;
/** A list that keeps failing is not worth holding the thread for longer. */
const UNLISTED_RUNS_LIMIT_MS = 10 * 60_000;
const LISTED_ITEMS = 10;
const SNIPPET_LENGTH = 200;

interface FinishedRun extends PullRequestDispatchedRun {
  readonly onHead: boolean;
}

export type PullRequestWatchChange =
  | { readonly kind: "checks-failed"; readonly failed: ReadonlyArray<PullRequestCheck> }
  | { readonly kind: "checks-passed"; readonly count: number; readonly required: boolean }
  | {
      readonly kind: "checks-finished";
      readonly passed: number;
      readonly failing: ReadonlyArray<PullRequestCheck>;
    }
  | {
      readonly kind: "runs-finished";
      readonly finished: ReadonlyArray<FinishedRun>;
      readonly gone: ReadonlyArray<string>;
    }
  | { readonly kind: "checks-awaiting-approval"; readonly checks: ReadonlyArray<PullRequestCheck> }
  | { readonly kind: "remarks"; readonly remarks: ReadonlyArray<PullRequestComment> }
  | { readonly kind: "no-checks"; readonly minutes: number }
  | { readonly kind: "conflicting" }
  | { readonly kind: "needs-rebase" }
  | { readonly kind: "merge-queue-removed"; readonly reason: string | null };

export interface PullRequestWatchReport {
  readonly changes: ReadonlyArray<PullRequestWatchChange>;
  readonly next: ThreadPullRequestWatch;
  /** Runs started by hand whose result is still owed. */
  readonly runsWaiting: number;
  readonly exhausted: boolean;
}

const isFailedCheck = (check: PullRequestCheck) =>
  check.status === "failure" || check.status === "cancelled";

// A GitHub Actions job's URL extends its workflow run's URL; their names need not match.
const workflowRunOf = (url: string | null) => url?.match(/^.*\/actions\/runs\/\d+/)?.[0] ?? null;
const approvalKey = (check: PullRequestCheck) => workflowRunOf(check.url) ?? check.name;

function isReviewAcknowledgement(remark: PullRequestComment): boolean {
  return (
    remark.author?.login.toLowerCase().replace(/\[bot\]$/, "") === "coderabbitai" &&
    /<!-- This is an auto-generated reply by CodeRabbit -->[\s\S]*?<summary>[^\p{L}<]*Actions? performed<\/summary>\s*(?:<dl>\s*<dd>\s*<br>\s*)?(?:Full review|Review) triggered\./u.test(
      remark.body.slice(0, 1_000),
    )
  );
}

type WatchedRuns = NonNullable<ThreadPullRequestWatch["dispatchedRuns"]>;

/** Owed runs the head's list left out, read one by one, and those that can no longer be read. */
export interface FollowedRuns {
  readonly runs: ReadonlyArray<PullRequestDispatchedRun>;
  readonly gone: ReadonlyArray<string>;
}

/** The head's branch, unless a fork has it: the repository's own branch of that name is unrelated. */
export const ownHeadBranch = (
  detail: Partial<Pick<PullRequestDetail, "headBranch" | "headRepositoryNameWithOwner">>,
  repository: string,
): string | undefined =>
  detail.headRepositoryNameWithOwner?.toLowerCase() === repository.toLowerCase()
    ? detail.headBranch
    : undefined;

/** A branch name can be used again, so what started on it after the pull request ended is not its. */
export const withoutLaterRuns = (
  runs: ReadonlyArray<PullRequestDispatchedRun>,
  detail: Pick<PullRequestDetail, "headSha" | "mergedAt" | "closedAt">,
): ReadonlyArray<PullRequestDispatchedRun> => {
  const endedAt = detail.mergedAt ?? detail.closedAt;
  return runs.filter(
    (run) =>
      run.headSha === detail.headSha ||
      endedAt === null ||
      run.createdAt === undefined ||
      Date.parse(run.createdAt) <= Date.parse(endedAt),
  );
};

export function owedRunsLeftOut(
  watch: ThreadPullRequestWatch,
  detail: Pick<PullRequestDetail, "dispatchedRuns">,
): ReadonlyArray<string> {
  return (watch.dispatchedRuns ?? [])
    .filter((run) => run.owed && !detail.dispatchedRuns?.some((listed) => listed.url === run.url))
    .map((run) => run.url);
}

/** A push does not settle what is owed: a suite is often run once per pull request. */
function evaluateDispatchedRuns(input: {
  readonly watch: ThreadPullRequestWatch;
  readonly headMoved: boolean;
  readonly headSha: string | null;
  readonly listed: ReadonlyArray<PullRequestDispatchedRun> | null;
  /** False when `listed` may lack runs on the branch's earlier commits. */
  readonly complete: boolean;
  readonly followed: FollowedRuns;
  readonly since: string;
}): {
  readonly next: WatchedRuns | undefined;
  readonly waiting: number;
  readonly change: Extract<PullRequestWatchChange, { readonly kind: "runs-finished" }> | null;
} {
  const { watch, headMoved, headSha, listed, complete, followed } = input;
  // GitHub's times are whole seconds.
  const since = Math.floor(Date.parse(input.since) / 1000) * 1000;
  const known = watch.dispatchedRuns;
  // A told run is kept while the host may list it, so that it is not told again.
  const kept = (run: WatchedRuns[number]) =>
    run.owed ||
    !headMoved ||
    listed === null ||
    !complete ||
    listed.some((found) => found.url === run.url);
  const next = new Map((known ?? []).filter(kept).map((run) => [run.url, run]));
  for (const url of followed.gone) next.delete(url);
  const finished: Array<FinishedRun> = [];
  const isOnHead = (run: PullRequestDispatchedRun) =>
    run.headSha === null || headSha === null || run.headSha === headSha;
  for (const found of [...(listed ?? []), ...followed.runs]) {
    const onHead = isOnHead(found);
    const run = { ...found, onHead };
    const { url, attempt } = run;
    const seen = next.get(url);
    if (seen !== undefined && attempt < seen.attempt) continue;
    const pending = run.status === "pending";
    const finishedSince = run.finishedAt !== undefined && Date.parse(run.finishedAt) >= since;
    if (seen === undefined && !onHead && !pending && !finishedSince) continue;
    const owed =
      seen?.attempt === attempt
        ? seen.owed
        : pending ||
          known !== undefined ||
          headMoved ||
          finishedSince ||
          // Finished before the watch started is old news, unless the watch owed it by name before
          // it followed runs.
          watch.owedChecks?.includes(run.name) === true;
    next.set(url, { url, attempt, owed: owed && pending });
    // The agent moved on to the new head's run of the same workflow. Any other cancellation is
    // news, as when the run hit its time limit.
    const replaced =
      run.status === "cancelled" &&
      !onHead &&
      listed?.some((other) => other.name === run.name && isOnHead(other));
    if (owed && !pending && !replaced) finished.push(run);
  }
  return {
    next: known === undefined && listed === null ? undefined : [...next.values()],
    waiting: [...next.values()].filter((run) => run.owed).length,
    change:
      finished.length === 0 && followed.gone.length === 0
        ? null
        : {
            kind: "runs-finished",
            finished: finished.toSorted(
              (left, right) =>
                Number(right.status === "failure") - Number(left.status === "failure"),
            ),
            gone: followed.gone,
          },
  };
}

type RunsFinished = Extract<PullRequestWatchChange, { readonly kind: "runs-finished" }>;

export interface EndedPullRequestReport {
  readonly next: ThreadPullRequestWatch;
  readonly change: RunsFinished | null;
  readonly waiting: number;
  /** The owed runs took too long, so the watch ends without them. */
  readonly expired: boolean;
  readonly done: boolean;
}

/** Once the pull request has merged or closed, only the runs its watch owes are news. */
export function evaluateEndedPullRequestWatch(
  watch: ThreadPullRequestWatch,
  read: {
    readonly headSha: string | null;
    /** The pull request's runs; null when the list failed, undefined when it was not due. */
    readonly listed: ReadonlyArray<PullRequestDispatchedRun> | null | undefined;
    /** False when `listed` may lack runs on the branch's earlier commits. */
    readonly complete: boolean;
    readonly followed: FollowedRuns;
  },
  now: number,
): EndedPullRequestReport {
  const headMoved = watch.headSha !== null && read.headSha !== watch.headSha;
  const listed = read.listed ?? null;
  const runsSince = watch.runsSince ?? DateTime.formatIso(DateTime.makeUnsafe(now));
  const { next, waiting, change } = evaluateDispatchedRuns({
    watch,
    headMoved,
    headSha: read.headSha,
    listed,
    complete: read.complete,
    followed: read.followed,
    since: runsSince,
  });
  const endedAt = watch.endedAt ?? DateTime.formatIso(DateTime.makeUnsafe(now));
  const age = now - Date.parse(endedAt);
  const runsUnlisted =
    age < UNLISTED_RUNS_LIMIT_MS &&
    (read.listed === undefined ? watch.runsUnlisted === true : listed === null || !read.complete);
  // A failed read says nothing about the run, so only a much older end gives up on one unread.
  const readUrls = new Set([...(listed ?? []), ...read.followed.runs].map((run) => run.url));
  const allRead = (next ?? []).every((run) => !run.owed || readUrls.has(run.url));
  const expired = waiting > 0 && age >= (allRead ? ENDED_RUNS_LIMIT_MS : 2 * ENDED_RUNS_LIMIT_MS);
  const { runsUnlisted: _, ...rest } = watch;
  return {
    next: {
      ...rest,
      ...(headMoved && { failedChecks: [], passed: false, passedChecks: [], conflicting: false }),
      headSha: read.headSha,
      endedAt,
      runsSince,
      owedChecks: [],
      checksAwaitedSince: null,
      checksPending: false,
      ...(next !== undefined && { dispatchedRuns: next }),
      ...(runsUnlisted && { runsUnlisted }),
    },
    change,
    waiting,
    expired,
    done: expired || (waiting === 0 && !runsUnlisted),
  };
}

export function evaluatePullRequestWatch(
  watch: ThreadPullRequestWatch,
  detail: Pick<
    PullRequestDetail,
    | "capabilities"
    | "headSha"
    | "checks"
    | "dispatchedRuns"
    | "mergeability"
    | "viewer"
    | "author"
    | "rebaseRequired"
    | "mergeQueueRemoval"
  >,
  remarks: ReadonlyArray<PullRequestComment> | null,
  now: number,
  followed: FollowedRuns = { runs: [], gone: [] },
  /** False when `detail.dispatchedRuns` may lack runs on the branch's earlier commits. */
  complete = true,
): PullRequestWatchReport {
  const changes: Array<PullRequestWatchChange> = [];
  // A read without a head says nothing about pushes, so it keeps the last known one.
  const headSha = detail.headSha ?? watch.headSha;
  const headMoved = watch.headSha !== null && headSha !== watch.headSha;
  const checksBaseline = watch.awaitingBaseline !== undefined && !headMoved;

  // Hosts can return no checks on read failure; preserve prior state.
  let failedChecks = headMoved ? [] : watch.failedChecks;
  let passed = headMoved ? false : watch.passed;
  let passedChecks = headMoved ? [] : watch.passedChecks;
  let owedChecks = headMoved ? [] : (watch.owedChecks ?? []);
  let awaitingApproval = headMoved ? [] : (watch.awaitingApproval ?? []);
  let approvalAnnounced = headMoved ? false : (watch.approvalAnnounced ?? false);
  // A watch with no answer (saved before the field, or since a push) waits only while the clock
  // below runs.
  let checksPending = headMoved ? false : (watch.checksPending ?? watch.checksAwaitedSince != null);
  // An unavailable approval read cannot establish success or that no checks exist.
  const unread = detail.checks.some((check) => check.placeholder === true);
  // Runs started by hand are followed one by one; names cannot tell two apart. A required check
  // can link to such a run and still be a check of its own.
  const headRuns = detail.dispatchedRuns ?? null;
  const runsSince = watch.runsSince ?? DateTime.formatIso(DateTime.makeUnsafe(now));
  const dispatched = evaluateDispatchedRuns({
    watch,
    headMoved,
    headSha,
    listed: headRuns,
    complete,
    followed,
    since: runsSince,
  });
  const checks = detail.checks.filter(
    (check) =>
      check.placeholder !== true &&
      !(
        check.status === "pending" &&
        check.required !== true &&
        headRuns?.some((run) => run.url === check.url)
      ),
  );
  // A watch saved before it followed runs owes them by name. A name the checks lack may be such a
  // run, so it stays owed until a list succeeds and counts for nothing else.
  const unlisted =
    detail.dispatchedRuns !== undefined && watch.dispatchedRuns === undefined
      ? owedChecks.filter((name) => !checks.some((check) => check.name === name))
      : [];
  const owedBefore = owedChecks.filter((name) => !unlisted.includes(name));
  const failed = checks.filter(isFailedCheck);
  const awaiting = checks.filter((check) => check.status === "action-required");
  const failedBefore = failedChecks;
  const newlyFailed = failed.filter((check) => !failedBefore.includes(check.name));
  let toldFailed = false;
  if (checks.length > 0) {
    // A run awaiting approval waits on a person, like a review, so only running checks count.
    // An unfinished baseline read keeps the seed below for the next one.
    checksPending =
      checks.some((check) => check.status === "pending") ||
      (checksBaseline && unread && watch.checksPending === true);
    // The baseline hides failures from before the watch, but CI running at the start can fail
    // before the first read.
    toldFailed = newlyFailed.length > 0 && (!checksBaseline || watch.checksPending === true);
    if (toldFailed) {
      changes.push({ kind: "checks-failed", failed: newlyFailed });
    }
    if (!approvalAnnounced && awaiting.length > 0) {
      if (!checksBaseline) changes.push({ kind: "checks-awaiting-approval", checks: awaiting });
      approvalAnnounced = true;
    }
    failedChecks = failed.map((check) => check.name);

    // Approval reads can omit gated runs. Keep each hold until its jobs finish.
    const awaitingNow = [...new Set(awaiting.map(approvalKey))];
    const nameUnfinished = (name: string) => {
      const matching = checks.filter((check) => check.name === name);
      return (
        matching.length === 0 ||
        matching.some((check) => check.status === "pending" || check.status === "action-required")
      );
    };
    // GitHub deduplicates jobs across runs, so a visible pending job may hide one in an awaited run.
    // A pending check without a URL could be such a job; one with another host's URL cannot.
    const jobsPending = checks.some(
      (check) =>
        check.status === "pending" && (check.url === null || workflowRunOf(check.url) !== null),
    );
    const finished = new Set(
      jobsPending
        ? []
        : checks
            .filter((check) => check.status !== "action-required" && check.status !== "pending")
            .map((check) => workflowRunOf(check.url)),
    );
    awaitingApproval = [
      ...awaitingNow,
      ...awaitingApproval.filter(
        (key) =>
          !awaitingNow.includes(key) &&
          (workflowRunOf(key) === key ? !finished.has(key) : nameUnfinished(key)),
      ),
    ];
  }
  const required = checks.filter((check) => check.required === true);
  const gate = required.length > 0 ? required : checks;
  const passedNow =
    awaitingApproval.length === 0 &&
    gate.every((check) => check.status !== "pending" && !isFailedCheck(check));
  if (checks.length > 0 && !(unread && passedNow)) {
    const gateNames = gate.map((check) => check.name);
    const told = passed && passedChecks.length === 0 ? gateNames : passedChecks;
    // Checks can start and finish between sweeps; a new name in the gate is news.
    const gateGrew = gateNames.some((name) => !told.includes(name));
    // Other checks still pending when required ones passed are owed one wake when all settle.
    // Only those are owed, so later advisory churn never wakes. One turned required is gate news.
    const owed =
      passedNow && passed
        ? checks
            .filter((check) => check.required !== true && owedChecks.includes(check.name))
            .map((check) => check.name)
        : [];
    const settled =
      failed.length === 0 &&
      awaitingApproval.length === 0 &&
      checks.every((check) => check.status !== "pending");
    owedChecks = owed;
    if (passedNow && (!passed || gateGrew)) {
      // CI running at the start that has since settled green is news. The start rollup can be
      // pending only on optional checks, so a passed gate alone is not.
      if (!checksBaseline || (watch.checksPending === true && settled)) {
        changes.push({ kind: "checks-passed", count: gate.length, required: required.length > 0 });
      }
      owedChecks =
        required.length > 0
          ? checks
              .filter((check) => check.required !== true && check.status === "pending")
              .map((check) => check.name)
          : [];
    } else if (settled && owed.length > 0) {
      changes.push({ kind: "checks-passed", count: checks.length, required: false });
      owedChecks = [];
    } else if (gate.some(isFailedCheck)) {
      // A failed gate never sends the passed wake. A failure seen while other checks run, or a
      // rerun, owes one wake once all have finished; one first told after the others finished gets
      // it now. When every check failed, the failed wake lists all of CI. Only emptiness of the
      // owed list matters, and the failed checks are never empty.
      const rerun = failedBefore.some((name) => !failedChecks.includes(name));
      const running =
        unread ||
        awaitingApproval.length > 0 ||
        checks.some((check) => check.status === "pending" || check.status === "action-required");
      if (running) {
        if (owedBefore.length > 0 || rerun || newlyFailed.length > 0) owedChecks = failedChecks;
      } else if (owedBefore.length > 0 || rerun || (toldFailed && failed.length < checks.length)) {
        changes.push({
          kind: "checks-finished",
          passed: checks.filter((check) => check.status === "success").length,
          failing: failed,
        });
      }
    }
    passed = passedNow;
    // Without required checks, told names add up, so a varying check list cannot wake twice.
    passedChecks = !passedNow
      ? []
      : required.length > 0
        ? gateNames
        : [...new Set([...told, ...gateNames])];
  }

  if (dispatched.change !== null) changes.push(dispatched.change);
  if (detail.dispatchedRuns === null && unlisted.length > 0) {
    owedChecks = [...new Set([...owedChecks, ...unlisted])];
    checksPending = true;
  }

  // Only a head never read with checks waits for them; a legacy watch's clock starts at its next
  // push. CI can register late on any host, so every host waits, but running out of time is news
  // only where a host always reports checks: elsewhere an empty list can mean there are none.
  const awaitedBefore =
    headMoved || watch.awaitingBaseline === "all"
      ? DateTime.formatIso(DateTime.makeUnsafe(now))
      : (watch.checksAwaitedSince ?? null);
  let checksAwaitedSince = checks.length > 0 ? null : awaitedBefore;
  const awaitedMs = checksAwaitedSince === null ? 0 : now - Date.parse(checksAwaitedSince);
  if (!unread && dispatched.waiting === 0 && awaitedMs >= PULL_REQUEST_WATCH_NO_CHECKS_MS) {
    if (detail.capabilities.checksAlwaysReport === true) {
      changes.push({ kind: "no-checks", minutes: Math.round(awaitedMs / 60_000) });
    }
    checksAwaitedSince = null;
    checksPending = false;
  } else if (checksAwaitedSince !== null) {
    checksPending = true;
  }

  const own = (detail.viewer ?? detail.author?.login)?.toLowerCase();
  const through = Date.parse(watch.remarksThrough);
  const activeAt = (remark: PullRequestComment) => remark.editedAt ?? remark.createdAt;
  // Hosts can stamp remarks to the second, so remarks at the boundary time are told apart by ID.
  const fresh = (remarks ?? []).filter((remark) => {
    const at = Date.parse(activeAt(remark));
    return (
      (at > through || (at === through && !watch.remarkIds.includes(remark.id))) &&
      remark.author?.login.toLowerCase() !== own
    );
  });
  const actionable = fresh.filter((remark) => !isReviewAcknowledgement(remark));
  if (actionable.length > 0) changes.push({ kind: "remarks", remarks: actionable });
  const latest = Math.max(through, ...fresh.map((remark) => Date.parse(activeAt(remark))));
  const atLatest = fresh.filter((remark) => Date.parse(activeAt(remark)) === latest);
  const remarksThrough = latest === through ? watch.remarksThrough : activeAt(atLatest[0]!);
  const remarkIds = [
    ...(latest === through ? watch.remarkIds : []),
    ...atLatest.map((remark) => remark.id),
  ];

  // Like a failed check, a conflict or rebase a push did not resolve is news for the new head.
  const toldConflict = !headMoved && watch.conflicting;
  if (watch.awaitingBaseline !== "all" && detail.mergeability === "conflicting" && !toldConflict) {
    changes.push({ kind: "conflicting" });
  }
  const toldRebase = !headMoved && watch.rebaseRequired === true;
  if (watch.awaitingBaseline !== "all" && detail.rebaseRequired === true && !toldRebase) {
    changes.push({ kind: "needs-rebase" });
  }
  const rebaseRequired = detail.rebaseRequired ?? watch.rebaseRequired;
  // "unknown" is a host still computing after a push; only a clean answer clears a conflict.
  const conflicting =
    detail.mergeability === "unknown" ? toldConflict : detail.mergeability === "conflicting";

  // The queue's checks run on a commit of its own, so its head can stay green after the queue
  // drops it. After the first read, IDs avoid comparing the server clock with the host clock.
  // The initial read uses whole seconds to exclude historical removals.
  const removal = detail.mergeQueueRemoval;
  if (
    removal !== undefined &&
    // Merging also records a removal, up to a second before the pull request reads as merged.
    removal.reason !== "merged" &&
    removal.id !== watch.mergeQueueRemovalId &&
    (watch.mergeQueueRemovalId !== undefined ||
      Date.parse(removal.removedAt) >= Math.floor(Date.parse(watch.startedAt) / 1000) * 1000)
  ) {
    changes.push({ kind: "merge-queue-removed", reason: removal.reason });
  }
  // Null records an empty baseline; historical IDs are saved without waking the watch.
  const mergeQueueRemovalId = removal?.id ?? watch.mergeQueueRemovalId ?? null;

  const commentsOnly = changes.length > 0 && changes.every((change) => change.kind === "remarks");
  const progress = headMoved || (changes.length > 0 && !commentsOnly);
  const wakes = (progress ? 0 : watch.wakes) + (commentsOnly ? 1 : 0);
  return {
    changes,
    next: {
      startedAt: watch.startedAt,
      ...(watch.resultsSince !== undefined && { resultsSince: watch.resultsSince }),
      runsSince,
      headSha,
      failedChecks,
      passed,
      passedChecks,
      owedChecks,
      awaitingApproval,
      approvalAnnounced,
      remarksThrough,
      remarkIds,
      conflicting,
      rebaseRequired,
      mergeQueueRemovalId,
      wakes,
      // Only a read that cannot be trusted to show the checks leaves the baseline to the next one.
      ...(checksBaseline &&
        (unread || (detail.headSha === undefined && checks.length === 0)) && {
          awaitingBaseline: "checks" as const,
        }),
      checksAwaitedSince,
      checksPending,
      ...(dispatched.next !== undefined && { dispatchedRuns: dispatched.next }),
      ...(watch.until !== undefined && { until: watch.until }),
    },
    runsWaiting: dispatched.waiting,
    exhausted: commentsOnly && wakes >= PULL_REQUEST_WATCH_WAKE_LIMIT,
  };
}

// GitHub renders these, so in a remark's prose they are presentation, not what the reviewer said.
// Lowercase only: `Promise<T>` is a type argument.
const TAG_NAMES =
  "a|abbr|b|blockquote|br|caption|cite|code|dd|del|details|div|dl|dt|em|h[1-6]|hr|i|img|ins|kbd|li|mark|ol|p|picture|pre|q|s|samp|small|source|span|strike|strong|sub|summary|sup|table|tbody|td|tfoot|th|thead|tr|tt|ul|var";
// A code span comes first so its tags stay literal; it cannot cross a blank line. A tag stops at
// the next `<`, which keeps unclosed openers from rescanning the rest of the body.
const PROSE_MARKUP = new RegExp(
  "(?<!`)(?<ticks>`+)(?!`)(?:(?!\\n[ \\t\\r]*\\n)[\\s\\S])*?(?<!`)\\k<ticks>(?!`)" +
    `|<(?<closing>/?)(?<name>${TAG_NAMES})(?=[\\s/>])(?:[^<>"']|"[^"]*"|'[^']*')*>`,
  "g",
);

function withoutTags(prose: string): string {
  // An opener glued to an identifier is a type argument (`Vec<code>`); it and its closer stay.
  const kept = new Map<string, number>();
  let text = "";
  let from = 0;
  for (const match of prose.matchAll(PROSE_MARKUP)) {
    const name = match.groups?.name;
    if (name === undefined) continue;
    const held = kept.get(name) ?? 0;
    if (match.groups?.closing === "/") {
      if (held > 0) {
        kept.set(name, held - 1);
        continue;
      }
    } else if (/\w/.test(prose.charAt(match.index - 1))) {
      kept.set(name, held + 1);
      continue;
    }
    text += `${prose.slice(from, match.index)} `;
    from = match.index + match[0].length;
  }
  return text + prose.slice(from);
}

// Drops HTML tags from Markdown prose. Fenced and indented code blocks pass through untouched.
function withoutMarkup(body: string): string {
  const parts: Array<string> = [];
  let prose: Array<string> = [];
  let fence: string | undefined;
  let afterText = false;
  const code = (line: string) => {
    if (prose.length > 0) parts.push(withoutTags(prose.join("\n")));
    prose = [];
    parts.push(line);
    afterText = false;
  };
  for (const line of body.split("\n")) {
    if (fence !== undefined) {
      const closer = /^ {0,3}(`{3,}|~{3,})[ \t]*\r?$/.exec(line)?.[1];
      if (
        closer !== undefined &&
        closer.charAt(0) === fence.charAt(0) &&
        closer.length >= fence.length
      ) {
        fence = undefined;
      }
      code(line);
      continue;
    }
    const opener = /^ {0,3}(`{3,}|~{3,})([\s\S]*)$/.exec(line);
    if (opener?.[1] !== undefined && !(opener[1].startsWith("`") && opener[2]?.includes("`"))) {
      fence = opener[1];
      code(line);
    } else if (!afterText && /^(?: {4}| {0,3}\t)\s*\S/.test(line)) {
      // Indented code needs a blank line before it; after text the indent is a continuation.
      code(line);
    } else {
      prose.push(line);
      afterText = line.trim() !== "";
    }
  }
  if (prose.length > 0) parts.push(withoutTags(prose.join("\n")));
  return parts.join("\n");
}

function snippet(body: string): string {
  const text = withoutMarkup(body.replaceAll(/<!--[\s\S]*?-->/g, " "))
    .replaceAll(/\s+/g, " ")
    .trim();
  if (text.length <= SNIPPET_LENGTH) return text;
  // Half an emoji serializes to a lone surrogate escape, which provider JSON parsers reject.
  const last = text.charCodeAt(SNIPPET_LENGTH - 4);
  const end = last >= 0xd800 && last <= 0xdbff ? SNIPPET_LENGTH - 4 : SNIPPET_LENGTH - 3;
  return `${text.slice(0, end)}...`;
}

function listed<T>(items: ReadonlyArray<T>, line: (item: T) => string): Array<string> {
  const lines = items.slice(0, LISTED_ITEMS).map(line);
  if (items.length > LISTED_ITEMS) lines.push(`  - and ${items.length - LISTED_ITEMS} more`);
  return lines;
}

const failedCheckLine = (check: PullRequestCheck) =>
  `  - ${check.name}${check.status === "failure" ? "" : ` (${check.status})`}${check.url ? ` ${check.url}` : ""}`;

const runsFinishedLines = (change: RunsFinished): Array<string> => [
  "- Workflow runs started by hand finished:",
  ...listed(
    change.finished,
    (run) =>
      `  - ${run.name}: ${run.status}${run.onHead ? "" : " (on an earlier commit)"} ${run.url}`,
  ),
  ...listed(change.gone, (url) => `  - can no longer be read: ${url}`),
];

const runCount = (count: number) => `${count} workflow ${count === 1 ? "run" : "runs"}`;

const runsSettled = ({ finished, gone }: RunsFinished) =>
  gone.length === 0 && finished.every((run) => run.status !== "action-required");

const runsFailed = ({ finished }: RunsFinished) =>
  finished.some((run) => run.status === "failure" || run.status === "cancelled");

function changeLines(
  change: PullRequestWatchChange,
  context: { readonly baseBranch: string; readonly commit: string },
): Array<string> {
  switch (change.kind) {
    case "checks-failed":
      return [`- Checks failed${context.commit}:`, ...listed(change.failed, failedCheckLine)];
    case "checks-finished":
      return [
        `- Every check has finished${context.commit}: ${change.passed} passed, ${change.failing.length} still failing:`,
        ...listed(change.failing, failedCheckLine),
      ];
    case "runs-finished":
      return runsFinishedLines(change);
    case "checks-awaiting-approval":
      return [
        `- Checks are waiting for approval or action from a maintainer${context.commit}:`,
        ...listed(change.checks, (check) => `  - ${check.name}${check.url ? ` ${check.url}` : ""}`),
      ];
    case "checks-passed":
      return [
        `- All ${change.count} ${change.required ? "required " : ""}${change.count === 1 ? "check" : "checks"} passed${context.commit}.`,
      ];
    case "remarks":
      return [
        `- ${change.remarks.length} new ${change.remarks.length === 1 ? "comment" : "comments"}:`,
        ...listed(change.remarks, (remark) => {
          const where = remark.path === null ? "" : ` on ${remark.path}`;
          const body = snippet(remark.body);
          const said = body.length === 0 ? (remark.reviewState ?? "reviewed") : `"${body}"`;
          return `  - ${remark.author?.login ?? "someone"}${where}: ${said}${remark.url ? ` ${remark.url}` : ""}`;
        }),
      ];
    case "no-checks":
      return [
        `- No checks have reported${context.commit} after ${change.minutes} minutes. None may be configured to run on this change.`,
      ];
    case "needs-rebase":
      return [`- The branch requires a rebase onto ${context.baseBranch}.`];
    case "conflicting":
      return [`- The branch now conflicts with ${context.baseBranch}.`];
    case "merge-queue-removed":
      return [
        `- It was removed from the merge queue without merging${change.reason === null ? "" : `: ${change.reason}`}.`,
      ];
  }
}

const SUMMARY: Record<PullRequestWatchChange["kind"], string> = {
  "checks-failed": "checks failed",
  "checks-passed": "checks passed",
  "runs-finished": "workflow runs finished",
  "checks-finished": "checks finished",
  "checks-awaiting-approval": "checks await approval",
  remarks: "new comments",
  "no-checks": "no checks reported",
  conflicting: "merge conflict",
  "needs-rebase": "rebase required",
  "merge-queue-removed": "removed from merge queue",
};

const WATCHING_CLOSING =
  "Look into each item and act on it as your task requires. This PR stays linked and watched, so do not link, watch, or list it again. End your turn when you are done, and T3 Code wakes you on the next change. When you hand the work back to the user, call unwatch_pull_request first so the thread returns to their inbox, unless you still wait for a workflow run you started by hand.";
const WATCHING_CLOSING_PLURAL =
  "Look into each item and act on it as your task requires. Each PR T3 Code still watches stays linked and watched, so do not link, watch, or list them again. End your turn when you are done, and T3 Code wakes you on the next change. When you hand the work back to the user, call unwatch_pull_request first for each on which you do not still wait for a workflow run you started by hand, so the thread returns to their inbox.";

export interface PullRequestWatchWake {
  readonly text: string;
  readonly notification: OrchestrationV2Notification;
}

/** One wake for news on several pull requests, with the closing instructions said once. */
export function combinePullRequestWatchWakes(
  wakes: readonly [PullRequestWatchWake, ...ReadonlyArray<PullRequestWatchWake>],
): PullRequestWatchWake {
  if (wakes.length === 1) return wakes[0];
  const closing = `\n\n${WATCHING_CLOSING}`;
  const watching = wakes.some((wake) => wake.text.endsWith(closing));
  const outcomes = wakes.map((wake) => wake.notification.outcome);
  return {
    text: [
      ...wakes.map((wake) =>
        wake.text.endsWith(closing) ? wake.text.slice(0, -closing.length) : wake.text,
      ),
      ...(watching ? [WATCHING_CLOSING_PLURAL] : []),
    ].join("\n\n"),
    notification: {
      source: { kind: "monitor" },
      outcome: outcomes.includes("failed")
        ? "failed"
        : outcomes.every((outcome) => outcome === "completed")
          ? "completed"
          : "updated",
      summary: wakes.map((wake) => wake.notification.summary).join("; "),
    },
  };
}

/** Null when the agent has nothing to hear: it ended the pull request itself and no run finished. */
export function pullRequestWatchEndMessage(input: {
  readonly number: number;
  readonly url: string;
  /** How the pull request ended, unless the agent knows. */
  readonly ending: Pick<
    PullRequestDetail,
    "state" | "baseBranch" | "mergeCommitSha" | "mergedBy"
  > | null;
  readonly report: Omit<EndedPullRequestReport, "next">;
}): PullRequestWatchWake | null {
  const { ending } = input;
  const { change, waiting, expired, done } = input.report;
  if (ending === null && change === null && !expired) return null;
  const merged = ending?.state === "merged";
  const how =
    ending === null
      ? "has ended"
      : merged
        ? [
            `was merged into ${ending.baseBranch}`,
            ending.mergedBy ? ` by ${ending.mergedBy.login}` : "",
            ending.mergeCommitSha ? ` as ${ending.mergeCommitSha.slice(0, 7)}` : "",
          ].join("")
        : "was closed without merging";
  const watching = expired
    ? `. T3 Code stopped waiting for ${runCount(waiting)} started by hand that had not finished a day later.`
    : waiting > 0
      ? `. ${runCount(waiting)} started by hand ${waiting === 1 ? "is" : "are"} still running, and T3 Code wakes you as each finishes. Call unwatch_pull_request if you do not need the results.`
      : done
        ? ", so T3 Code stopped watching it."
        : ". T3 Code could not list its workflow runs. It tries again for a few minutes, and wakes you if one started by hand finishes.";
  const failed = expired || (change !== null && runsFailed(change));
  return {
    text: [
      [
        `Pull request #${input.number} (${input.url}) ${how}${watching}`,
        ...(ending === null || merged
          ? []
          : ["If it is reopened, call watch_pull_request to watch it again."]),
      ].join(" "),
      ...(change === null ? [] : runsFinishedLines(change)),
    ].join("\n"),
    notification: {
      source: { kind: "monitor" },
      outcome: failed
        ? "failed"
        : ending?.state !== "closed" && (change === null || runsSettled(change))
          ? "completed"
          : "updated",
      summary: `#${input.number}: ${[
        ...(ending === null ? [] : [merged ? "merged" : "closed"]),
        ...(change === null ? [] : [SUMMARY["runs-finished"]]),
        ...(done ? ["stopped watching"] : []),
      ].join(", ")}`,
    },
  };
}

export function pullRequestWatchMessage(input: {
  readonly number: number;
  readonly url: string;
  readonly baseBranch: string;
  readonly headSha: string | null;
  readonly report: PullRequestWatchReport;
}): { readonly text: string; readonly notification: OrchestrationV2Notification } {
  const { changes, exhausted } = input.report;
  const context = {
    baseBranch: input.baseBranch,
    commit: input.headSha === null ? "" : ` on ${input.headSha.slice(0, 7)}`,
  };
  const { runsWaiting } = input.report;
  const text = [
    `Update on pull request #${input.number} (${input.url}), which T3 Code is watching for you:`,
    ...changes.flatMap((change) => changeLines(change, context)),
    ...(runsWaiting === 0 || exhausted
      ? []
      : [
          `- Still running: ${runCount(runsWaiting)} started by hand. T3 Code wakes you as each finishes, even after a merge, unless you unwatch.`,
        ]),
    "",
    exhausted
      ? `T3 Code stopped watching after ${PULL_REQUEST_WATCH_WAKE_LIMIT} comment-only updates in a row. Call watch_pull_request to watch it again.`
      : WATCHING_CLOSING,
  ].join("\n");
  const failed = changes.some(
    (change) =>
      change.kind === "checks-failed" ||
      change.kind === "checks-finished" ||
      (change.kind === "runs-finished" && runsFailed(change)) ||
      change.kind === "conflicting" ||
      change.kind === "needs-rebase" ||
      change.kind === "merge-queue-removed",
  );
  const summary = changes.map((change) => SUMMARY[change.kind]);
  if (exhausted) summary.push("stopped watching");
  return {
    text,
    notification: {
      source: { kind: "monitor" },
      outcome: failed
        ? "failed"
        : changes.every(
              (change) =>
                change.kind === "checks-passed" ||
                (change.kind === "runs-finished" && runsSettled(change)),
            )
          ? "completed"
          : "updated",
      summary: `#${input.number}: ${summary.join(", ")}`,
    },
  };
}
