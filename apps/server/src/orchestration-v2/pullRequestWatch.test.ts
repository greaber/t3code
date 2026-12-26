import {
  type PullRequestCheck,
  type PullRequestDispatchedRun,
  PullRequestComment,
  ThreadPullRequestWatch,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";

import {
  PULL_REQUEST_WATCH_WAKE_LIMIT,
  evaluateEndedPullRequestWatch,
  evaluatePullRequestWatch as evaluate,
  owedRunsLeftOut,
  ownHeadBranch,
  pullRequestWatchEndMessage,
  pullRequestWatchMessage,
  withoutLaterRuns,
} from "./pullRequestWatch.ts";

// These cases read the head once or at one moment, so the no-checks notice never comes due.
const evaluatePullRequestWatch = (
  ...args: Parameters<typeof evaluate> extends [...infer Head, number, unknown?, unknown?]
    ? Head
    : never
) => evaluate(...args, 0);

const STARTED = "2026-10-02T12:00:00.000Z";

const watch = (overrides: Partial<ThreadPullRequestWatch> = {}): ThreadPullRequestWatch => ({
  startedAt: STARTED,
  headSha: null,
  failedChecks: [],
  passed: false,
  passedChecks: [],
  remarksThrough: STARTED,
  remarkIds: [],
  conflicting: false,
  wakes: 0,
  runsSince: STARTED,
  ...overrides,
});

const run = (id: number) => `https://github.com/o/r/actions/runs/${id}`;

const check = (name: string, status: PullRequestCheck["status"]): PullRequestCheck => ({
  name,
  status,
  description: null,
  url: `https://ci.example/${name}`,
});

type Detail = Parameters<typeof evaluatePullRequestWatch>[1];

const capabilities = (checksAlwaysReport: boolean): Detail["capabilities"] => ({
  diff: true,
  comment: true,
  actions: [],
  mergeMethods: [],
  search: false,
  review: { inlineComment: false, reply: false, resolve: false, verdicts: [] },
  reviewers: { request: false, listCandidates: false },
  checksAlwaysReport,
});

const detail = (overrides: Partial<Detail> = {}): Detail => ({
  capabilities: capabilities(true),
  headSha: "aaaaaaaaaa",
  checks: [check("lint", "success"), check("test", "pending")],
  mergeability: "mergeable",
  viewer: "agent-user",
  author: { login: "agent-user", name: null, avatarUrl: null },
  ...overrides,
});

const remark = (
  login: string,
  createdAt: string,
  body = "Please rename this.",
): PullRequestComment => ({
  id: `${login}-${createdAt}`,
  kind: "review-comment",
  author: { login, name: null, avatarUrl: null },
  body,
  createdAt,
  url: `https://github.com/o/r/pull/1#${login}`,
  path: "src/index.ts",
  reviewState: null,
});

const noRemarks: ReadonlyArray<PullRequestComment> = [];

const codeRabbitReply = (status: string, action = "Action performed") =>
  `<!-- coderabbit-ai-generated:v1 -->

<!-- This is an auto-generated reply by CodeRabbit -->
<!-- CodeRabbit review command invocation: test -->
<details>
<summary>${action}</summary>
<dl>
<dd>
<br>

${status}

> Note: CodeRabbit is an incremental review system and does not re-review already reviewed commits.

</dd>
</dl>
</details>`;

describe("evaluatePullRequestWatch", () => {
  it.each(["pending", "success"] as const)(
    "reports a required rebase once with %s CI",
    (status) => {
      const blocked = detail({
        mergeability: "unknown",
        rebaseRequired: true,
        checks: [check("test", status)],
      });
      const first = evaluatePullRequestWatch(watch(), blocked, noRemarks);
      assert.include(
        first.changes.map((change) => change.kind),
        "needs-rebase",
      );
      assert.deepEqual(evaluatePullRequestWatch(first.next, blocked, noRemarks).changes, []);
      const unknown = evaluatePullRequestWatch(
        first.next,
        { ...blocked, rebaseRequired: undefined },
        noRemarks,
      );
      assert.deepEqual(evaluatePullRequestWatch(unknown.next, blocked, noRemarks).changes, []);
      const clean = evaluatePullRequestWatch(
        first.next,
        { ...blocked, rebaseRequired: false },
        noRemarks,
      );
      assert.deepEqual(evaluatePullRequestWatch(clean.next, blocked, noRemarks).changes, [
        { kind: "needs-rebase" },
      ]);
      assert.include(
        evaluatePullRequestWatch(
          first.next,
          { ...blocked, headSha: "bbbbbbbbbb" },
          noRemarks,
        ).changes.map((change) => change.kind),
        "needs-rebase",
      );
    },
  );

  it.each([false, true])("baselines already-passed checks (required: %s)", (required) => {
    const green = detail({ checks: [{ ...check("test", "success"), required }] });
    const baseline = evaluatePullRequestWatch(watch({ awaitingBaseline: "all" }), green, noRemarks);
    assert.deepEqual(baseline.changes, []);
    assert.equal(baseline.next.headSha, green.headSha);
    assert.isTrue(baseline.next.passed);
    assert.deepEqual(baseline.next.passedChecks, ["test"]);
    assert.isFalse(baseline.exhausted);
    assert.deepEqual(evaluatePullRequestWatch(baseline.next, green, noRemarks).changes, []);

    const pending = evaluatePullRequestWatch(
      baseline.next,
      detail({ checks: [{ ...check("test", "pending"), required }] }),
      noRemarks,
    );
    assert.deepEqual(pending.changes, []);
    const failed = evaluatePullRequestWatch(
      pending.next,
      detail({ checks: [{ ...check("test", "failure"), required }] }),
      noRemarks,
    );
    assert.equal(failed.changes[0]?.kind, "checks-failed");
    const passed = evaluatePullRequestWatch(failed.next, green, noRemarks);
    assert.deepEqual(passed.changes, [{ kind: "checks-passed", count: 1, required }]);
    assert.deepEqual(
      evaluatePullRequestWatch(passed.next, { ...green, headSha: "bbbbbbbbbb" }, noRemarks).changes,
      [{ kind: "checks-passed", count: 1, required }],
    );
  });

  it.each([false, true])(
    "reports CI that passes during registration once (required: %s)",
    (required) => {
      const green = detail({ checks: [{ ...check("test", "success"), required }] });
      for (const awaitingBaseline of ["all", "checks"] as const) {
        const first = evaluatePullRequestWatch(
          watch({ awaitingBaseline, checksPending: true }),
          green,
          noRemarks,
        );
        assert.deepEqual(first.changes, [{ kind: "checks-passed", count: 1, required }]);
        assert.isFalse(first.next.checksPending);
        assert.deepEqual(evaluatePullRequestWatch(first.next, green, noRemarks).changes, []);
      }
    },
  );

  it("does not announce an unchanged required gate while optional CI still runs", () => {
    const pending = detail({
      checks: [{ ...check("test", "success"), required: true }, check("advisory", "pending")],
    });
    const first = evaluatePullRequestWatch(
      watch({ awaitingBaseline: "all", checksPending: true }),
      pending,
      noRemarks,
    );
    assert.deepEqual(first.changes, []);
    const green = {
      ...pending,
      checks: pending.checks.map((check) => ({ ...check, status: "success" as const })),
    };
    const finished = evaluatePullRequestWatch(first.next, green, noRemarks);
    assert.deepEqual(finished.changes, [{ kind: "checks-passed", count: 2, required: false }]);
    assert.deepEqual(evaluatePullRequestWatch(finished.next, green, noRemarks).changes, []);
  });

  it("baselines existing failures and conflicts, then reports new ones", () => {
    const broken = detail({
      checks: [check("lint", "failure"), check("test", "pending")],
      mergeability: "conflicting",
      rebaseRequired: true,
    });
    const baseline = evaluatePullRequestWatch(
      watch({ awaitingBaseline: "all" }),
      broken,
      noRemarks,
    );
    assert.deepEqual(baseline.changes, []);
    assert.deepEqual(baseline.next.failedChecks, ["lint"]);
    assert.isFalse(baseline.next.passed);
    assert.isTrue(baseline.next.conflicting);
    assert.isTrue(baseline.next.rebaseRequired);
    assert.deepEqual(evaluatePullRequestWatch(baseline.next, broken, noRemarks).changes, []);

    const failed = evaluatePullRequestWatch(
      baseline.next,
      { ...broken, checks: [check("lint", "failure"), check("test", "failure")] },
      noRemarks,
    );
    assert.deepEqual(failed.changes, [
      { kind: "checks-failed", failed: [check("test", "failure")] },
      {
        kind: "checks-finished",
        passed: 0,
        failing: [check("lint", "failure"), check("test", "failure")],
      },
    ]);
    const clean = evaluatePullRequestWatch(
      failed.next,
      detail({ rebaseRequired: false }),
      noRemarks,
    );
    assert.deepEqual(clean.changes, []);
    assert.deepEqual(evaluatePullRequestWatch(clean.next, broken, noRemarks).changes, [
      { kind: "checks-failed", failed: [check("lint", "failure")] },
      { kind: "conflicting" },
      { kind: "needs-rebase" },
    ]);
  });

  it("reports failures on the first read only when CI was pending at the start", () => {
    const red = detail({ checks: [check("lint", "failure"), check("test", "pending")] });
    const pending = evaluatePullRequestWatch(
      watch({ awaitingBaseline: "all", checksPending: true }),
      red,
      noRemarks,
    );
    assert.deepEqual(pending.changes, [
      { kind: "checks-failed", failed: [check("lint", "failure")] },
    ]);
    assert.deepEqual(
      evaluatePullRequestWatch(
        pending.next,
        detail({ checks: [check("lint", "failure"), check("test", "success")] }),
        noRemarks,
      ).changes,
      [{ kind: "checks-finished", passed: 1, failing: [check("lint", "failure")] }],
    );
    assert.deepEqual(
      evaluatePullRequestWatch(
        watch({ awaitingBaseline: "all", checksPending: false }),
        red,
        noRemarks,
      ).changes,
      [],
    );

    // A read the host could not finish keeps the baseline and must keep the seed with it.
    const placeholder = { ...check("Workflow approval status", "pending"), placeholder: true };
    const incomplete = evaluatePullRequestWatch(
      watch({ awaitingBaseline: "all", checksPending: true }),
      detail({ checks: [check("lint", "success"), placeholder] }),
      noRemarks,
    );
    assert.deepEqual(incomplete.changes, []);
    assert.deepEqual(
      evaluatePullRequestWatch(
        incomplete.next,
        detail({ checks: [check("lint", "success"), check("gated", "failure")] }),
        noRemarks,
      ).changes,
      [
        { kind: "checks-failed", failed: [check("gated", "failure")] },
        { kind: "checks-finished", passed: 1, failing: [check("gated", "failure")] },
      ],
    );
  });

  it("baselines checks already awaiting approval", () => {
    const gated = detail({ checks: [{ ...check("CI", "action-required"), url: run(1) }] });
    const baseline = evaluatePullRequestWatch(watch({ awaitingBaseline: "all" }), gated, noRemarks);
    assert.deepEqual(baseline.changes, []);
    assert.deepEqual(evaluatePullRequestWatch(baseline.next, gated, noRemarks).changes, []);
  });

  it("reports remarks after the watch started while baselining checks and conflicts", () => {
    const green = detail({
      checks: [check("test", "success")],
      mergeability: "conflicting",
    });
    const comments = [
      remark("reviewer", "2026-10-02T11:00:00Z"),
      remark("reviewer", "2026-10-02T12:06:00Z"),
    ];
    const baseline = evaluatePullRequestWatch(watch({ awaitingBaseline: "all" }), green, comments);
    assert.deepEqual(baseline.changes, [{ kind: "remarks", remarks: [comments[1]!] }]);
    assert.isTrue(baseline.next.passed);
    assert.isTrue(baseline.next.conflicting);
    assert.equal(baseline.next.wakes, 1);
    assert.deepEqual(evaluatePullRequestWatch(baseline.next, green, comments).changes, []);
  });

  it("reports a failure once the head SHA appears after a baseline without one", () => {
    const waiting = evaluatePullRequestWatch(
      watch({ awaitingBaseline: "all" }),
      detail({ headSha: undefined, checks: [check("test", "pending")] }),
      noRemarks,
    );
    assert.deepEqual(waiting.changes, []);
    const failed = evaluatePullRequestWatch(
      waiting.next,
      detail({ checks: [check("test", "failure")] }),
      noRemarks,
    );
    assert.deepEqual(failed.changes, [
      { kind: "checks-failed", failed: [check("test", "failure")] },
    ]);
  });

  it("keeps which earlier results still count through a read", () => {
    const resultsSince = "2026-10-01T12:00:00.000Z";
    const { next } = evaluatePullRequestWatch(watch({ resultsSince }), detail({}), []);
    assert.equal(next.resultsSince, resultsSince);
  });

  it("keeps a baseline taken without a head SHA once the SHA appears", () => {
    const green = detail({ checks: [check("test", "success")] });
    const baseline = evaluatePullRequestWatch(
      watch({ awaitingBaseline: "all" }),
      { ...green, headSha: undefined },
      noRemarks,
    );
    const known = evaluatePullRequestWatch(baseline.next, green, noRemarks);
    assert.deepEqual(known.changes, []);
    assert.equal(known.next.headSha, green.headSha);
    const unknown = evaluatePullRequestWatch(
      known.next,
      { ...green, headSha: undefined },
      noRemarks,
    );
    assert.equal(unknown.next.headSha, green.headSha);
    assert.deepEqual(
      evaluatePullRequestWatch(unknown.next, { ...green, headSha: "bbbbbbbbbb" }, noRemarks)
        .changes,
      [{ kind: "checks-passed", count: 1, required: false }],
    );
  });

  it.each(["success", "failure"] as const)(
    "reports %s on checks that appear after a first read without any",
    (status) => {
      const empty = evaluatePullRequestWatch(
        watch({ awaitingBaseline: "all" }),
        detail({ checks: [] }),
        noRemarks,
      );
      assert.deepEqual(empty.changes, []);
      assert.isUndefined(empty.next.awaitingBaseline);
      assert.isTrue(empty.next.checksPending);
      assert.deepEqual(
        evaluatePullRequestWatch(empty.next, detail({ checks: [check("test", status)] }), noRemarks)
          .changes,
        status === "success"
          ? [{ kind: "checks-passed", count: 1, required: false }]
          : [{ kind: "checks-failed", failed: [check("test", "failure")] }],
      );
    },
  );

  it("keeps the check baseline through a read whose approval lookup failed", () => {
    const bot = check("bot", "success");
    const unavailable = { ...check("Workflow approval status", "pending"), placeholder: true };
    const partial = evaluatePullRequestWatch(
      watch({ awaitingBaseline: "all" }),
      detail({ checks: [bot, unavailable] }),
      noRemarks,
    );
    assert.deepEqual(partial.changes, []);
    assert.equal(partial.next.awaitingBaseline, "checks");
    const approval = { ...check("CI", "action-required"), url: run(1) };
    for (const checks of [[bot], [bot, approval]]) {
      assert.deepEqual(
        evaluatePullRequestWatch(partial.next, detail({ checks }), noRemarks).changes,
        [],
      );
    }
  });

  it("reports pending advisory checks finishing after a required-check baseline", () => {
    const initial = detail({
      checks: [{ ...check("test", "success"), required: true }, check("bot", "pending")],
    });
    const baseline = evaluatePullRequestWatch(
      watch({ awaitingBaseline: "all" }),
      initial,
      noRemarks,
    );
    assert.deepEqual(baseline.changes, []);
    const settled = evaluatePullRequestWatch(
      baseline.next,
      {
        ...initial,
        checks: [initial.checks[0]!, check("bot", "success")],
      },
      noRemarks,
    );
    assert.deepEqual(settled.changes, [{ kind: "checks-passed", count: 2, required: false }]);
    assert.deepEqual(
      evaluatePullRequestWatch(
        settled.next,
        {
          ...initial,
          checks: [initial.checks[0]!, check("bot", "success")],
        },
        noRemarks,
      ).changes,
      [],
    );
  });

  it("waits for workflow approval once, through reads that miss it, until the run finishes", () => {
    const bot = check("bot", "success");
    const approval = { ...check("CI", "action-required"), url: run(1) };
    const gated = detail({ checks: [bot, approval] });
    const first = evaluatePullRequestWatch(watch(), gated, noRemarks);
    assert.deepEqual(first.changes, [{ kind: "checks-awaiting-approval", checks: [approval] }]);

    // GitHub's approval read can answer empty while the rest of the checks read fine.
    const missing = evaluatePullRequestWatch(first.next, detail({ checks: [bot] }), noRemarks);
    assert.deepEqual(missing.changes, []);
    assert.isFalse(missing.next.passed);
    assert.deepEqual(evaluatePullRequestWatch(missing.next, gated, noRemarks).changes, []);
    const later = { ...check("Preview", "action-required"), url: run(2) };
    assert.deepEqual(
      evaluatePullRequestWatch(missing.next, detail({ checks: [bot, approval, later] }), noRemarks)
        .changes,
      [],
    );
    const unnamed = { ...check("Docs", "action-required"), url: null };
    const named = detail({ checks: [bot, unnamed] });
    const alone = evaluatePullRequestWatch(watch(), named, noRemarks);
    assert.deepEqual(alone.changes, [{ kind: "checks-awaiting-approval", checks: [unnamed] }]);
    const placeholder = { ...unnamed, name: "Workflow approval status", placeholder: true };
    const unlisted = evaluatePullRequestWatch(
      alone.next,
      detail({ checks: [bot, placeholder] }),
      noRemarks,
    );
    assert.deepEqual(unlisted.changes, []);
    assert.isFalse(unlisted.next.passed);
    assert.deepEqual(evaluatePullRequestWatch(unlisted.next, named, noRemarks).changes, []);
    const dropped = evaluatePullRequestWatch(alone.next, detail({ checks: [bot] }), noRemarks);
    assert.deepEqual(dropped.changes, []);
    assert.isFalse(dropped.next.passed);
    assert.deepEqual(dropped.next.awaitingApproval, [unnamed.name]);
    assert.deepEqual(evaluatePullRequestWatch(dropped.next, named, noRemarks).changes, []);
    const namedPending = evaluatePullRequestWatch(
      dropped.next,
      detail({
        checks: [
          { ...bot, required: true },
          { ...unnamed, status: "pending" },
        ],
      }),
      noRemarks,
    );
    assert.deepEqual(namedPending.changes, []);
    assert.isFalse(namedPending.next.passed);
    const namedDone = detail({ checks: [bot, { ...unnamed, status: "success" }] });
    const namedFinished = evaluatePullRequestWatch(namedPending.next, namedDone, noRemarks);
    assert.deepEqual(namedFinished.changes, [{ kind: "checks-passed", count: 2, required: false }]);
    assert.deepEqual(namedFinished.next.awaitingApproval, []);
    assert.deepEqual(
      evaluatePullRequestWatch(namedFinished.next, namedDone, noRemarks).changes,
      [],
    );
    const pushed = detail({ headSha: "bbbbbbbbbb", checks: [bot] });
    assert.deepEqual(evaluatePullRequestWatch(missing.next, pushed, noRemarks).changes, [
      { kind: "checks-passed", count: 1, required: false },
    ]);

    // Approved, the run's jobs carry their own names under the run's URL.
    const job = { ...check("lint", "success"), url: `${run(1)}/job/7` };
    const pending = { ...check("test", "pending"), url: `${run(1)}/job/8` };
    const required = { ...bot, required: true };
    const running = evaluatePullRequestWatch(
      missing.next,
      detail({ checks: [required, job, pending] }),
      noRemarks,
    );
    assert.deepEqual(running.changes, []);
    assert.isFalse(running.next.passed);
    assert.deepEqual(running.next.awaitingApproval, [run(1)]);
    const overlap = evaluatePullRequestWatch(
      running.next,
      detail({ checks: [required, job, { ...pending, url: `${run(2)}/job/9` }] }),
      noRemarks,
    );
    assert.deepEqual(overlap.changes, []);
    assert.isFalse(overlap.next.passed);
    assert.deepEqual(overlap.next.awaitingApproval, [run(1)]);
    const unlinked = evaluatePullRequestWatch(
      overlap.next,
      detail({ checks: [required, job, { ...pending, url: null }] }),
      noRemarks,
    );
    assert.deepEqual(unlinked.changes, []);
    assert.isFalse(unlinked.next.passed);
    assert.deepEqual(unlinked.next.awaitingApproval, [run(1)]);
    const advisory = evaluatePullRequestWatch(
      unlinked.next,
      detail({ checks: [required, job, { ...pending, url: "https://ci.example/test" }] }),
      noRemarks,
    );
    assert.deepEqual(advisory.changes, [{ kind: "checks-passed", count: 1, required: true }]);
    assert.deepEqual(advisory.next.awaitingApproval, []);
    const completed = detail({ checks: [required, job, { ...pending, status: "success" }] });
    const finished = evaluatePullRequestWatch(unlinked.next, completed, noRemarks);
    assert.deepEqual(finished.changes, [{ kind: "checks-passed", count: 1, required: true }]);
    assert.deepEqual(finished.next.awaitingApproval, []);
    assert.deepEqual(evaluatePullRequestWatch(finished.next, completed, noRemarks).changes, []);

    const done = evaluatePullRequestWatch(missing.next, detail({ checks: [bot, job] }), noRemarks);
    assert.deepEqual(done.changes, [{ kind: "checks-passed", count: 2, required: false }]);
  });

  it("does not pass or fail while the host cannot tell whether workflows await approval", () => {
    const bot = check("bot", "success");
    const unknown = {
      ...check("Workflow approval status", "action-required"),
      url: null,
      placeholder: true,
    };
    const unread = evaluatePullRequestWatch(watch(), detail({ checks: [bot, unknown] }), noRemarks);
    assert.deepEqual(unread.changes, []);
    assert.isFalse(unread.next.passed);
    const read = evaluatePullRequestWatch(unread.next, detail({ checks: [bot] }), noRemarks);
    assert.deepEqual(read.changes, [{ kind: "checks-passed", count: 1, required: false }]);
    const blocked = evaluatePullRequestWatch(
      read.next,
      detail({ checks: [{ ...bot, status: "pending" }, unknown] }),
      noRemarks,
    );
    assert.isFalse(blocked.next.passed);
    assert.deepEqual(
      evaluatePullRequestWatch(blocked.next, detail({ checks: [bot] }), noRemarks).changes,
      [{ kind: "checks-passed", count: 1, required: false }],
    );
  });

  it("reports each failure at once, even while another check never finishes", () => {
    const bot = check("CodeRabbit", "pending");
    const first = detail({ checks: [check("lint", "failure"), check("test", "pending"), bot] });
    const lint = evaluatePullRequestWatch(watch(), first, noRemarks);
    assert.deepEqual(lint.changes, [{ kind: "checks-failed", failed: [check("lint", "failure")] }]);
    assert.deepEqual(evaluatePullRequestWatch(lint.next, first, noRemarks).changes, []);

    const second = detail({ checks: [check("lint", "failure"), check("test", "failure"), bot] });
    const test = evaluatePullRequestWatch(lint.next, second, noRemarks);
    assert.deepEqual(test.changes, [{ kind: "checks-failed", failed: [check("test", "failure")] }]);

    const rerun = evaluatePullRequestWatch(test.next, first, noRemarks);
    assert.equal(evaluatePullRequestWatch(rerun.next, second, noRemarks).changes.length, 1);

    const pushed = detail({ ...second, headSha: "bbbbbbbbbb" });
    assert.equal(evaluatePullRequestWatch(test.next, pushed, noRemarks).changes.length, 1);

    const approval = { ...check("CI", "action-required"), url: run(1) };
    const gated = detail({ checks: [approval, check("lint", "failure")] });
    assert.deepEqual(evaluatePullRequestWatch(watch(), gated, noRemarks).changes, [
      { kind: "checks-failed", failed: [check("lint", "failure")] },
      { kind: "checks-awaiting-approval", checks: [approval] },
    ]);
  });

  it("reports passed once the required checks pass, whatever the others do", () => {
    const required = (name: string, status: PullRequestCheck["status"]) => ({
      ...check(name, status),
      required: true,
    });
    const green = detail({
      checks: [required("test", "success"), required("lint", "success"), check("bot", "pending")],
    });
    const passed = evaluatePullRequestWatch(watch(), green, noRemarks);
    assert.deepEqual(passed.changes, [{ kind: "checks-passed", count: 2, required: true }]);
    assert.deepEqual(evaluatePullRequestWatch(passed.next, green, noRemarks).changes, []);

    const plain = detail({ checks: [check("test", "success"), check("bot", "pending")] });
    assert.deepEqual(evaluatePullRequestWatch(watch(), plain, noRemarks).changes, []);
  });

  it("reports passed again when a required check shows up already passed", () => {
    const required = (name: string, status: PullRequestCheck["status"]) => ({
      ...check(name, status),
      required: true,
    });
    const tests = detail({
      checks: [required("Tests", "success"), check("Smoke Tests", "pending")],
    });
    const first = evaluatePullRequestWatch(watch(), tests, noRemarks);
    assert.deepEqual(first.changes, [{ kind: "checks-passed", count: 1, required: true }]);

    const gated = detail({
      checks: [
        required("Tests", "success"),
        check("Smoke Tests", "success"),
        required("Smoke Tests Gate", "success"),
      ],
    });
    const second = evaluatePullRequestWatch(first.next, gated, noRemarks);
    assert.deepEqual(second.changes, [{ kind: "checks-passed", count: 2, required: true }]);
    assert.deepEqual(evaluatePullRequestWatch(second.next, gated, noRemarks).changes, []);

    const pending = detail({
      checks: [required("Tests", "success"), required("Smoke Tests Gate", "pending")],
    });
    const waiting = evaluatePullRequestWatch(first.next, pending, noRemarks);
    assert.deepEqual(waiting.changes, []);
    assert.deepEqual(evaluatePullRequestWatch(waiting.next, gated, noRemarks).changes, [
      { kind: "checks-passed", count: 2, required: true },
    ]);
  });

  // regression: #23712 required checks woke the agent early and the rest finishing never did
  it("wakes again when the other checks finish after the required ones passed", () => {
    const required = (name: string, status: PullRequestCheck["status"]) => ({
      ...check(name, status),
      required: true,
    });
    const early = detail({
      checks: [required("test", "success"), check("e2e", "pending")],
    });
    const first = evaluatePullRequestWatch(watch(), early, noRemarks);
    assert.deepEqual(first.changes, [{ kind: "checks-passed", count: 1, required: true }]);

    const done = detail({
      checks: [required("test", "success"), check("e2e", "success")],
    });
    const final = evaluatePullRequestWatch(first.next, done, noRemarks);
    assert.deepEqual(
      final.changes.map((change) => change.kind),
      ["checks-passed"],
    );
    assert.deepEqual(evaluatePullRequestWatch(final.next, done, noRemarks).changes, []);
    // A later advisory job running and passing is not more news.
    const botPending = detail({ checks: [...done.checks, check("bot", "pending")] });
    const churn = evaluatePullRequestWatch(final.next, botPending, noRemarks);
    assert.deepEqual(churn.changes, []);
    const botDone = detail({ checks: [...done.checks, check("bot", "success")] });
    assert.deepEqual(evaluatePullRequestWatch(churn.next, botDone, noRemarks).changes, []);

    // A pending check that turns required on the next read still finishes with one wake.
    const promoted = detail({
      checks: [required("test", "success"), required("e2e", "success")],
    });
    const gated = evaluatePullRequestWatch(first.next, promoted, noRemarks);
    assert.deepEqual(gated.changes, [{ kind: "checks-passed", count: 2, required: true }]);
    assert.deepEqual(evaluatePullRequestWatch(gated.next, promoted, noRemarks).changes, []);

    // Nothing else was pending when the required ones passed, so nothing more is owed.
    const green = evaluatePullRequestWatch(watch(), done, noRemarks);
    assert.deepEqual(green.changes, [{ kind: "checks-passed", count: 1, required: true }]);
    assert.deepEqual(evaluatePullRequestWatch(green.next, botDone, noRemarks).changes, []);
  });

  it("reports an owed non-required failure once after the required notice", () => {
    const required = { ...check("test", "success"), required: true };
    const early = detail({ checks: [required, check("e2e", "pending")] });
    const first = evaluatePullRequestWatch(watch(), early, noRemarks);
    assert.deepEqual(first.changes, [{ kind: "checks-passed", count: 1, required: true }]);
    const failed = detail({ checks: [required, check("e2e", "failure")] });
    const failure = evaluatePullRequestWatch(first.next, failed, noRemarks);
    assert.deepEqual(failure.changes, [
      { kind: "checks-failed", failed: [check("e2e", "failure")] },
    ]);
    const repeated = evaluatePullRequestWatch(failure.next, failed, noRemarks);
    assert.deepEqual(repeated.changes, []);
    const recovered = detail({ checks: [required, check("e2e", "success")] });
    const final = evaluatePullRequestWatch(repeated.next, recovered, noRemarks);
    assert.deepEqual(final.changes, [{ kind: "checks-passed", count: 2, required: false }]);
    assert.deepEqual(evaluatePullRequestWatch(final.next, recovered, noRemarks).changes, []);
  });

  describe("runs started by hand", () => {
    const dispatchedRun = (
      id: number,
      status: PullRequestCheck["status"],
      attempt = 1,
      headSha = "aaaaaaaaaa",
    ): PullRequestDispatchedRun => ({
      name: `suite ${id}`,
      status,
      url: run(id),
      attempt,
      headSha,
    });
    const waits = (current: ThreadPullRequestWatch) =>
      current.checksPending === true || current.dispatchedRuns?.some((seen) => seen.owed) === true;
    const gate = (status: PullRequestCheck["status"]) => ({
      ...check("gate", status),
      required: true,
    });
    type Read = Partial<Detail> & {
      readonly followed?: Parameters<typeof evaluate>[4];
      readonly complete?: boolean;
    };
    /** Each read's news in turn, from one watch. */
    const follow = (reads: ReadonlyArray<Read>, started = watch()) => {
      let current = started;
      const told = reads.map(({ followed, complete, ...read }) => {
        const report = evaluate(
          current,
          detail({ checks: [gate("success")], ...read }),
          noRemarks,
          Date.parse("2026-10-02T13:00:00.000Z"),
          followed,
          complete,
        );
        current = report.next;
        return report.changes.flatMap((change) =>
          change.kind === "runs-finished"
            ? [
                ...change.finished.map((done) => `${done.name} ${done.status}`),
                ...change.gone.map(() => "gone"),
              ]
            : [change.kind],
        );
      });
      return { told, last: current };
    };
    const wakeOf = (report: ReturnType<typeof evaluate>) =>
      pullRequestWatchMessage({
        number: 1,
        url: "https://github.com/o/r/pull/1",
        baseBranch: "main",
        headSha: report.next.headSha,
        report,
      });

    // regression: a finished run left the checks, and the wake owed for it went with it
    it("tells how each ended after the required checks passed", () => {
      const { told, last } = follow([
        {
          // The host's pending entry for an unfinished run is the same run, not another check.
          checks: [gate("success"), { ...check("suite 1", "pending"), url: run(1) }],
          dispatchedRuns: [dispatchedRun(1, "pending"), dispatchedRun(2, "pending")],
        },
        { dispatchedRuns: [dispatchedRun(1, "success"), dispatchedRun(2, "pending")] },
        { dispatchedRuns: [dispatchedRun(1, "success"), dispatchedRun(2, "cancelled")] },
        { dispatchedRuns: [dispatchedRun(1, "success"), dispatchedRun(2, "cancelled")] },
      ]);
      assert.deepEqual(told, [["checks-passed"], ["suite 1 success"], ["suite 2 cancelled"], []]);
      assert.isFalse(waits(last));
    });

    it("keeps a run owed, and its thread waiting, through reads that miss it", () => {
      const missed = follow([
        { dispatchedRuns: [dispatchedRun(1, "pending")] },
        { dispatchedRuns: [] },
        { dispatchedRuns: null },
      ]);
      assert.deepEqual(missed.told, [["checks-passed"], [], []]);
      assert.isTrue(waits(missed.last));
      assert.deepEqual(owedRunsLeftOut(missed.last, { dispatchedRuns: [] }), [run(1)]);
      assert.deepEqual(
        follow([{ dispatchedRuns: [dispatchedRun(1, "success")] }], missed.last).told,
        [["suite 1 success"]],
      );
    });

    it("follows a run past a push, but not a cancelled one the new head runs again", () => {
      const again = { ...dispatchedRun(3, "pending", 1, "bbbbbbbbbb"), name: "suite 2" };
      const pushed = {
        headSha: "bbbbbbbbbb",
        checks: [gate("pending")],
        dispatchedRuns: [again],
      };
      const { told, last } = follow([
        { dispatchedRuns: [1, 2, 4].map((id) => dispatchedRun(id, "pending")) },
        {
          ...pushed,
          followed: {
            runs: [
              dispatchedRun(1, "pending"),
              dispatchedRun(2, "cancelled"),
              // Nothing replaced this one: it ran out of time.
              dispatchedRun(4, "cancelled"),
            ],
            gone: [],
          },
        },
        { ...pushed, followed: { runs: [dispatchedRun(1, "failure")], gone: [] } },
      ]);
      assert.deepEqual(told, [["checks-passed"], ["suite 4 cancelled"], ["suite 1 failure"]]);
      assert.deepEqual(owedRunsLeftOut(last, pushed), []);
    });

    it("knows a run's commit even when the head's list leaves the run out", () => {
      const missed = follow([{ dispatchedRuns: [dispatchedRun(1, "pending")] }]).last;
      const report = evaluate(missed, detail({ dispatchedRuns: [] }), noRemarks, 0, {
        runs: [dispatchedRun(1, "cancelled")],
        gone: [],
      });
      assert.include(wakeOf(report).text, `  - suite 1: cancelled ${run(1)}`);
    });

    it("stops waiting for a run the host no longer has", () => {
      const { told, last } = follow([
        { dispatchedRuns: [dispatchedRun(1, "pending")] },
        { dispatchedRuns: [], followed: { runs: [], gone: [run(1)] } },
      ]);
      assert.deepEqual(told, [["checks-passed"], ["gone"]]);
      assert.isFalse(waits(last));
    });

    it("tells every failure, whatever other runs of the workflow or later attempts do", () => {
      const { told } = follow([
        { dispatchedRuns: [dispatchedRun(1, "pending"), dispatchedRun(2, "pending")] },
        { dispatchedRuns: [dispatchedRun(1, "failure"), dispatchedRun(2, "pending")] },
        { dispatchedRuns: [dispatchedRun(1, "failure"), dispatchedRun(2, "failure")] },
        { dispatchedRuns: [dispatchedRun(1, "pending", 2), dispatchedRun(2, "failure")] },
        { dispatchedRuns: [dispatchedRun(1, "failure", 2), dispatchedRun(2, "failure")] },
        // A lagging read of an earlier attempt is not news.
        { dispatchedRuns: [dispatchedRun(1, "failure"), dispatchedRun(2, "failure")] },
        { dispatchedRuns: [dispatchedRun(1, "failure", 2), dispatchedRun(2, "failure")] },
      ]);
      assert.deepEqual(told, [
        ["checks-passed"],
        ["suite 1 failure"],
        ["suite 2 failure"],
        [],
        ["suite 1 failure"],
        [],
        [],
      ]);
    });

    it("tells of a run started while a required check fails", () => {
      const { told } = follow([
        { checks: [gate("failure")], dispatchedRuns: [] },
        { checks: [gate("failure")], dispatchedRuns: [dispatchedRun(1, "pending")] },
        { checks: [gate("failure")], dispatchedRuns: [dispatchedRun(1, "success")] },
      ]);
      assert.deepEqual(told, [["checks-failed"], [], ["suite 1 success"]]);
    });

    it("takes runs that finished before its first read as old news, but not a new head's", () => {
      const { told } = follow([
        { dispatchedRuns: [dispatchedRun(1, "failure")] },
        { headSha: "bbbbbbbbbb", dispatchedRuns: [dispatchedRun(2, "failure", 1, "bbbbbbbbbb")] },
      ]);
      assert.deepEqual(told, [["checks-passed"], ["checks-passed", "suite 2 failure"]]);
    });

    const ended = (id: number, finishedAt: string, headSha?: string) => ({
      ...dispatchedRun(id, "failure", 1, headSha),
      finishedAt,
    });

    it("tells runs on earlier commits once, unless they ended before it started", () => {
      const before = "2026-10-02T11:59:59Z";
      const since = "2026-10-02T12:01:00Z";
      const next = { headSha: "bbbbbbbbbb" };
      const old = [ended(1, before), ended(2, since), ended(3, since, next.headSha)];
      const all = [...old, ended(4, since), ended(5, since)];
      const { told, last } = follow([
        { ...next, dispatchedRuns: [...old, dispatchedRun(4, "pending")] },
        // Suite 5 was started and ended between two reads.
        { ...next, dispatchedRuns: all },
        // Neither a push, nor a list that lacks them for a while, brings any up again.
        { headSha: "cccccccccc", dispatchedRuns: [], complete: false },
        { headSha: "dddddddddd", dispatchedRuns: null },
        { headSha: "eeeeeeeeee", dispatchedRuns: all },
      ]);
      assert.deepEqual(told, [
        ["checks-passed", "suite 2 failure", "suite 3 failure"],
        ["suite 4 failure", "suite 5 failure"],
        ["checks-passed"],
        ["checks-passed"],
        ["checks-passed"],
      ]);
      assert.isFalse(waits(last));
      // What the host no longer lists need not be kept.
      const gone = follow([{ headSha: "ffffffffff", dispatchedRuns: [] }], last);
      assert.deepEqual(gone.last.dispatchedRuns, []);
    });

    it("tells what ended before the first read of a watch started again", () => {
      const again = watch({ startedAt: "2026-10-02T12:30:00.500Z", dispatchedRuns: [] });
      const { told } = follow(
        [
          {
            headSha: "bbbbbbbbbb",
            dispatchedRuns: [ended(1, "2026-10-02T12:29:59Z"), ended(2, "2026-10-02T12:30:00Z")],
          },
        ],
        { ...again, runsSince: again.startedAt },
      );
      assert.deepEqual(told, [["checks-passed", "suite 2 failure"]]);
    });

    it("does not repeat to a watch saved earlier what it may have told", () => {
      const { runsSince: _, ...saved } = watch({ headSha: "bbbbbbbbbb", dispatchedRuns: [] });
      const old = ended(1, "2026-10-02T12:30:00Z");
      const { told, last } = follow([{ headSha: "bbbbbbbbbb", dispatchedRuns: [old] }], saved);
      assert.deepEqual(told, [["checks-passed"]]);
      assert.equal(last.runsSince, "2026-10-02T13:00:00.000Z");
    });

    it("leaves out what started on the branch after the pull request ended", () => {
      const at = (id: number, createdAt: string, headSha?: string) => ({
        ...dispatchedRun(id, "pending", 1, headSha),
        createdAt,
      });
      const runs = [
        at(1, "2026-10-02T11:00:00Z", "older"),
        at(2, "2026-10-02T13:00:00Z", "later"),
        at(3, "2026-10-02T13:00:00Z", "head"),
      ];
      const names = (mergedAt: string | null, closedAt: string | null) =>
        withoutLaterRuns(runs, { headSha: "head", mergedAt, closedAt }).map((each) => each.name);
      assert.deepEqual(names("2026-10-02T12:00:00Z", null), ["suite 1", "suite 3"]);
      assert.deepEqual(names(null, "2026-10-02T12:00:00Z"), ["suite 1", "suite 3"]);
      assert.lengthOf(names(null, null), 3);
    });

    it("tells a cancellation unless the head itself has the workflow again", () => {
      const again = { ...dispatchedRun(2, "pending"), name: "suite 1" };
      const pushed = { headSha: "bbbbbbbbbb", dispatchedRuns: [again] };
      const { told } = follow([
        { dispatchedRuns: [dispatchedRun(1, "pending"), again] },
        { ...pushed, followed: { runs: [dispatchedRun(1, "cancelled")], gone: [] } },
      ]);
      assert.deepEqual(told, [["checks-passed"], ["checks-passed", "suite 1 cancelled"]]);
    });

    it("leaves out a branch that a fork has, whose name can be another one here", () => {
      const headBranch = "fix";
      const own = { headBranch, headRepositoryNameWithOwner: "Acme/web" };
      assert.equal(ownHeadBranch(own, "acme/web"), headBranch);
      const fork = { headBranch, headRepositoryNameWithOwner: "someone/web" };
      assert.isUndefined(ownHeadBranch(fork, "acme/web"));
      assert.isUndefined(ownHeadBranch({ headBranch }, "acme/web"));
    });

    it("tells what a watch saved before it followed runs still owed", () => {
      const saved = watch({
        headSha: "aaaaaaaaaa",
        passed: true,
        passedChecks: ["gate"],
        owedChecks: ["suite 1"],
        checksPending: true,
      });
      const { told } = follow(
        [{ dispatchedRuns: [dispatchedRun(1, "success"), dispatchedRun(2, "success")] }],
        saved,
      );
      assert.deepEqual(told, [["suite 1 success"]]);
    });

    it.each(["success", "failure"] as const)(
      "keeps what a saved watch owes by name until runs can be listed (gate: %s)",
      (status) => {
        const saved = watch({
          headSha: "aaaaaaaaaa",
          passed: true,
          passedChecks: ["gate"],
          owedChecks: ["suite 1", "lint"],
          checksPending: true,
        });
        const settled = { checks: [gate(status), check("lint", "success")] };
        const unlisted = follow(
          Array.from({ length: 3 }, () => ({ ...settled, dispatchedRuns: null })),
          saved,
        );
        // The checks are told once, however often the list fails.
        assert.deepEqual(unlisted.told, [
          status === "success" ? ["checks-passed"] : ["checks-failed", "checks-finished"],
          [],
          [],
        ]);
        assert.isTrue(waits(unlisted.last));
        const listed = follow(
          [{ ...settled, dispatchedRuns: [dispatchedRun(1, "success")] }],
          unlisted.last,
        );
        assert.deepEqual(listed.told, [["suite 1 success"]]);
        assert.isFalse(waits(listed.last));
      },
    );

    it("keeps a required check that links to such a run", () => {
      const { told } = follow([
        {
          checks: [gate("success"), { ...gate("failure"), name: "suites", url: run(1) }],
          dispatchedRuns: [dispatchedRun(1, "failure")],
        },
      ]);
      assert.deepEqual(told, [["checks-failed", "checks-finished"]]);
    });

    it("keeps a thread waiting for its checks through an empty read beside a finished run", () => {
      const { last } = follow([
        { checks: [gate("pending")], dispatchedRuns: [dispatchedRun(1, "success")] },
        { checks: [], dispatchedRuns: [dispatchedRun(1, "success")] },
      ]);
      assert.isTrue(last.checksPending);
    });

    it("keeps a thread waiting for a required check when the run beside it finishes", () => {
      const { last } = follow([
        { checks: [gate("pending")], dispatchedRuns: [dispatchedRun(1, "pending")] },
        { checks: [], dispatchedRuns: [dispatchedRun(1, "success")] },
      ]);
      assert.isTrue(last.checksPending);
    });

    it("never says the checks are done without naming what still runs", () => {
      const report = evaluate(
        watch(),
        detail({
          checks: [check("lint", "success")],
          dispatchedRuns: [dispatchedRun(1, "pending"), dispatchedRun(2, "pending")],
        }),
        noRemarks,
        0,
      );
      assert.include(
        wakeOf(report).text,
        "- All 1 check passed on aaaaaaa.\n- Still running: 2 workflow runs started by hand.",
      );

      const later = evaluate(
        report.next,
        detail({
          headSha: "bbbbbbbbbb",
          checks: [check("lint", "pending")],
          dispatchedRuns: [],
        }),
        noRemarks,
        0,
        { runs: [dispatchedRun(1, "success"), dispatchedRun(2, "failure")], gone: [] },
      );
      const wake = wakeOf(later);
      assert.include(
        wake.text,
        `finished:\n  - suite 2: failure (on an earlier commit) ${run(2)}\n  - suite 1: success (on an earlier commit) ${run(1)}`,
      );
      assert.equal(wake.notification.outcome, "failed");
    });
  });

  it("clears old-head owed checks when a new head is pushed", () => {
    const required = { ...check("test", "success"), required: true };
    const early = detail({ checks: [required, check("e2e", "pending")] });
    const first = evaluatePullRequestWatch(watch(), early, noRemarks);
    assert.deepEqual(first.next.owedChecks, ["e2e"]);
    const unreadHead = detail({ headSha: "bbbbbbbbbb", checks: [] });
    const unread = evaluatePullRequestWatch(first.next, unreadHead, noRemarks);
    assert.deepEqual(unread.changes, []);
    assert.deepEqual(unread.next.owedChecks, []);
    const pushed = detail({ ...unreadHead, checks: [required] });
    const newHead = evaluatePullRequestWatch(unread.next, pushed, noRemarks);
    assert.deepEqual(newHead.changes, [{ kind: "checks-passed", count: 1, required: true }]);
    assert.deepEqual(newHead.next.owedChecks, []);
    const lateResult = detail({ ...pushed, checks: [required, check("e2e", "success")] });
    const final = evaluatePullRequestWatch(newHead.next, lateResult, noRemarks);
    assert.deepEqual(final.changes, []);
    assert.deepEqual(evaluatePullRequestWatch(final.next, lateResult, noRemarks).changes, []);
  });

  // regression: #30530 a failure told while other checks ran left the agent waiting for them forever
  it.each([true, false])(
    "wakes once when the other checks finish after one failed (required: %s)",
    (required) => {
      const gated = (name: string, status: PullRequestCheck["status"]) => ({
        ...check(name, status),
        required,
      });
      const labels = gated("labels", "failure");
      const running = detail({
        checks: [labels, gated("test", "pending"), gated("docs", "pending")],
      });
      const failure = evaluatePullRequestWatch(watch(), running, noRemarks);
      assert.deepEqual(failure.changes, [{ kind: "checks-failed", failed: [labels] }]);
      assert.deepEqual(evaluatePullRequestWatch(failure.next, running, noRemarks).changes, []);

      const done = detail({ checks: [labels, gated("test", "success"), gated("docs", "skipped")] });
      const finished = evaluatePullRequestWatch(failure.next, done, noRemarks);
      assert.deepEqual(finished.changes, [
        { kind: "checks-finished", passed: 1, failing: [labels] },
      ]);
      assert.equal(
        pullRequestWatchMessage({
          number: 1,
          url: "https://github.com/o/r/pull/1",
          baseBranch: "main",
          headSha: finished.next.headSha,
          report: finished,
        }).notification.outcome,
        "failed",
      );
      assert.deepEqual(evaluatePullRequestWatch(finished.next, done, noRemarks).changes, []);

      // A later job running and passing is not more news.
      const botPending = detail({ checks: [...done.checks, check("bot", "pending")] });
      const churn = evaluatePullRequestWatch(finished.next, botPending, noRemarks);
      assert.deepEqual(churn.changes, []);
      const botDone = detail({ checks: [...done.checks, check("bot", "success")] });
      assert.deepEqual(evaluatePullRequestWatch(churn.next, botDone, noRemarks).changes, []);

      // A watch started after the failure is still owed the news that the rest finished.
      const late = evaluatePullRequestWatch(watch({ awaitingBaseline: "all" }), running, noRemarks);
      assert.deepEqual(late.changes, []);
      assert.deepEqual(
        evaluatePullRequestWatch(late.next, done, noRemarks).changes,
        finished.changes,
      );
    },
  );

  // regression: #46387 a failure first seen after every check finished never said CI was done
  it.each([true, false])(
    "says the checks finished when a failure is first seen with nothing running (required: %s)",
    (required) => {
      const gated = (name: string, status: PullRequestCheck["status"]) => ({
        ...check(name, status),
        required,
      });
      const macos = gated("macos", "failure");
      const running = evaluatePullRequestWatch(
        watch(),
        detail({ checks: [gated("macos", "pending"), gated("windows", "pending")] }),
        noRemarks,
      );
      assert.deepEqual(running.changes, []);

      const done = detail({ checks: [macos, gated("windows", "success")] });
      const finished = evaluatePullRequestWatch(running.next, done, noRemarks);
      assert.deepEqual(finished.changes, [
        { kind: "checks-failed", failed: [macos] },
        { kind: "checks-finished", passed: 1, failing: [macos] },
      ]);
    },
  );

  it("says the checks finished only once every check has, a maintainer's approval included", () => {
    const required = (name: string, status: PullRequestCheck["status"]) => ({
      ...check(name, status),
      required: true,
    });
    const lint = required("lint", "failure");
    const unit = required("unit", "success");
    const failure = evaluatePullRequestWatch(
      watch(),
      detail({ checks: [lint, required("unit", "pending"), check("e2e", "pending")] }),
      noRemarks,
    );
    assert.deepEqual(failure.changes, [{ kind: "checks-failed", failed: [lint] }]);

    const advisory = detail({ checks: [lint, unit, check("e2e", "pending")] });
    const waiting = evaluatePullRequestWatch(failure.next, advisory, noRemarks);
    assert.deepEqual(waiting.changes, []);

    const approval = { ...check("deploy", "action-required"), url: run(1) };
    const held = detail({ checks: [lint, unit, check("e2e", "success"), approval] });
    const holding = evaluatePullRequestWatch(waiting.next, held, noRemarks);
    assert.deepEqual(holding.changes, [{ kind: "checks-awaiting-approval", checks: [approval] }]);

    const unknown = {
      ...check("Workflow approval status", "action-required"),
      url: null,
      placeholder: true,
    };
    const deployed = { ...approval, status: "success" as const };
    const e2e = check("e2e", "failure");
    const unread = evaluatePullRequestWatch(
      holding.next,
      detail({ checks: [lint, unit, check("e2e", "success"), deployed, unknown] }),
      noRemarks,
    );
    assert.deepEqual(unread.changes, []);

    // A failure that arrives with the last result shares its wake.
    const done = detail({ checks: [lint, unit, e2e, deployed] });
    const finished = evaluatePullRequestWatch(unread.next, done, noRemarks);
    assert.deepEqual(finished.changes, [
      { kind: "checks-failed", failed: [e2e] },
      { kind: "checks-finished", passed: 2, failing: [lint, e2e] },
    ]);
    assert.deepEqual(evaluatePullRequestWatch(finished.next, done, noRemarks).changes, []);

    // The wake is owed just the same when only an approval the read omits is outstanding.
    const gated = { ...check("deploy", "action-required"), url: run(2) };
    const asked = evaluatePullRequestWatch(
      watch(),
      detail({ checks: [required("lint", "pending"), gated] }),
      noRemarks,
    );
    const omitted = evaluatePullRequestWatch(asked.next, detail({ checks: [lint] }), noRemarks);
    assert.deepEqual(omitted.changes, [{ kind: "checks-failed", failed: [lint] }]);
    const job = { ...check("deploy-job", "success"), url: `${run(2)}/job/1` };
    assert.deepEqual(
      evaluatePullRequestWatch(omitted.next, detail({ checks: [lint, job] }), noRemarks).changes,
      [{ kind: "checks-finished", passed: 1, failing: [lint] }],
    );
  });

  it("wakes when a rerun finishes while another failure still blocks the checks", () => {
    const labels = check("labels", "failure");
    const test = check("test", "failure");
    const both = detail({ checks: [labels, test] });
    // Nothing else ran when these failed, so their own wake is the last word.
    const failed = evaluatePullRequestWatch(watch(), both, noRemarks);
    assert.deepEqual(failed.changes, [{ kind: "checks-failed", failed: [labels, test] }]);
    assert.deepEqual(evaluatePullRequestWatch(failed.next, both, noRemarks).changes, []);

    const rerun = evaluatePullRequestWatch(
      failed.next,
      detail({ checks: [labels, check("test", "pending")] }),
      noRemarks,
    );
    assert.deepEqual(rerun.changes, []);
    const recovered = detail({ checks: [labels, check("test", "success")] });
    assert.deepEqual(evaluatePullRequestWatch(rerun.next, recovered, noRemarks).changes, [
      { kind: "checks-finished", passed: 1, failing: [labels] },
    ]);

    // A rerun that starts and ends between two reads is the same news.
    assert.deepEqual(evaluatePullRequestWatch(failed.next, recovered, noRemarks).changes, [
      { kind: "checks-finished", passed: 1, failing: [labels] },
    ]);

    const pushed = detail({ ...recovered, headSha: "bbbbbbbbbb" });
    assert.deepEqual(evaluatePullRequestWatch(rerun.next, pushed, noRemarks).changes, [
      { kind: "checks-failed", failed: [labels] },
      { kind: "checks-finished", passed: 1, failing: [labels] },
    ]);
  });

  // A check that started and finished between reads left the agent waiting on a watch that never woke.
  it("reports passed once more for a check that shows up already passed where none is required", () => {
    const first = evaluatePullRequestWatch(
      watch(),
      detail({ checks: [check("test", "success")] }),
      noRemarks,
    );
    assert.deepEqual(first.changes, [{ kind: "checks-passed", count: 1, required: false }]);
    const both = detail({ checks: [check("test", "success"), check("e2e", "success")] });
    const second = evaluatePullRequestWatch(first.next, both, noRemarks);
    assert.deepEqual(second.changes, [{ kind: "checks-passed", count: 2, required: false }]);
    // regression: #16208 a check list that varies between reads must not wake again and again
    const flipped = evaluatePullRequestWatch(
      second.next,
      detail({ checks: [check("test", "success")] }),
      noRemarks,
    );
    assert.deepEqual(flipped.changes, []);
    assert.deepEqual(evaluatePullRequestWatch(flipped.next, both, noRemarks).changes, []);

    // Advisory names told earlier do not hide a check that later turns required.
    const required = (name: string) => ({ ...check(name, "success"), required: true });
    const promoted = evaluatePullRequestWatch(
      second.next,
      detail({ checks: [required("test"), check("e2e", "success")] }),
      noRemarks,
    );
    assert.deepEqual(promoted.changes, []);
    const gated = detail({
      checks: [required("test"), required("e2e"), check("deploy", "pending")],
    });
    assert.deepEqual(evaluatePullRequestWatch(promoted.next, gated, noRemarks).changes, [
      { kind: "checks-passed", count: 2, required: true },
    ]);
  });

  it("does not wake a watch saved before passed checks were recorded", () => {
    const green = detail({ checks: [{ ...check("test", "success"), required: true }] });
    const told = watch({ headSha: "aaaaaaaaaa", passed: true });
    const saved = evaluatePullRequestWatch(told, green, noRemarks);
    assert.deepEqual(saved.changes, []);
    assert.deepEqual(saved.next.passedChecks, ["test"]);
  });

  it("keeps remarks for a later pass when the conversation was not read whole", () => {
    const comments = [remark("reviewer", "2026-10-02T12:06:00Z")];
    const partial = evaluatePullRequestWatch(watch(), detail(), null);
    assert.deepEqual(partial.changes, []);
    assert.equal(
      evaluatePullRequestWatch(partial.next, detail(), comments).changes[0]?.kind,
      "remarks",
    );
  });

  it("reports a remark that shows up late with the same time as a reported one", () => {
    const first = remark("reviewer", "2026-10-02T12:06:00Z");
    const late = { ...remark("bot", "2026-10-02T12:06:00Z"), id: "late" };
    const reported = evaluatePullRequestWatch(watch(), detail(), [first]);
    const again = evaluatePullRequestWatch(reported.next, detail(), [first, late]);
    assert.deepEqual(again.changes, [{ kind: "remarks", remarks: [late] }]);
    assert.deepEqual(again.next.remarkIds, [first.id, "late"]);
  });

  it("reports edits after the watermark once and counts them toward the wake limit", () => {
    const old = remark("greptile[bot]", "2026-10-02T11:00:00Z");
    const watching = watch({
      headSha: "aaaaaaaaaa",
      remarkIds: [old.id],
      wakes: PULL_REQUEST_WATCH_WAKE_LIMIT - 1,
    });
    assert.deepEqual(evaluatePullRequestWatch(watching, detail(), [old]).changes, []);
    const edited = { ...old, editedAt: "2026-10-02T12:06:00Z" };
    const report = evaluatePullRequestWatch(watching, detail(), [edited]);
    assert.deepEqual(report.changes, [{ kind: "remarks", remarks: [edited] }]);
    assert.equal(report.next.remarksThrough, edited.editedAt);
    assert.deepEqual(report.next.remarkIds, [old.id]);
    assert.isTrue(report.exhausted);
    assert.deepEqual(evaluatePullRequestWatch(report.next, detail(), [edited]).changes, []);
    const late = { ...edited, id: "late" };
    assert.deepEqual(evaluatePullRequestWatch(report.next, detail(), [edited, late]).changes, [
      { kind: "remarks", remarks: [late] },
    ]);
  });

  it("wakes once per edit of a remark seen at the watermark, never for the agent's own", () => {
    const seen = remark("ci-bot", "2026-10-10T19:52:40.000Z");
    const watching = watch({
      headSha: "aaaaaaaaaa",
      remarksThrough: seen.createdAt,
      remarkIds: [seen.id],
      wakes: 2,
    });
    assert.deepEqual(evaluatePullRequestWatch(watching, detail(), [seen]).changes, []);
    const edited = { ...seen, editedAt: "2026-10-10T20:04:50.000Z" };
    const first = evaluatePullRequestWatch(watching, detail(), [edited]);
    assert.deepEqual(first.changes, [{ kind: "remarks", remarks: [edited] }]);
    assert.strictEqual(first.next.remarksThrough, edited.editedAt);
    assert.deepEqual(evaluatePullRequestWatch(first.next, detail(), [edited]).changes, []);
    const again = { ...seen, editedAt: "2026-10-10T20:05:50.000Z" };
    const second = evaluatePullRequestWatch(first.next, detail(), [again]);
    assert.deepEqual(second.changes, [{ kind: "remarks", remarks: [again] }]);
    assert.deepEqual(evaluatePullRequestWatch(second.next, detail(), [again]).changes, []);
    const own = { ...edited, author: { login: "agent-user", name: null, avatarUrl: null } };
    assert.deepEqual(evaluatePullRequestWatch(watching, detail(), [own]).changes, []);
  });

  it("does not treat a failed check read as a rerun", () => {
    const failed = detail({ checks: [check("lint", "failure")] });
    const reported = evaluatePullRequestWatch(watch(), failed, noRemarks);
    assert.equal(reported.changes.length, 1);
    const unreadable = evaluatePullRequestWatch(reported.next, detail({ checks: [] }), noRemarks);
    assert.deepEqual(evaluatePullRequestWatch(unreadable.next, failed, noRemarks).changes, []);
  });

  it("wakes for the pull request's author when the agent is someone else", () => {
    const contributor = detail({ author: { login: "contributor", name: null, avatarUrl: null } });
    const reply = remark("contributor", "2026-10-02T12:06:00Z");
    assert.deepEqual(evaluatePullRequestWatch(watch(), contributor, [reply]).changes, [
      { kind: "remarks", remarks: [reply] },
    ]);
    const noViewer = detail({ viewer: undefined, author: contributor.author });
    assert.deepEqual(evaluatePullRequestWatch(watch(), noViewer, [reply]).changes, []);
  });

  it("reports remarks from others once and never the agent's own", () => {
    const comments = [
      remark("agent-user", "2026-10-02T12:05:00Z", "Fixed in the latest push."),
      remark("macroscope-app[bot]", "2026-10-02T12:06:00Z"),
      remark("reviewer", "2026-10-02T11:00:00Z", "Older than the watch."),
    ];
    const report = evaluatePullRequestWatch(watch(), detail(), comments);
    assert.deepEqual(report.changes, [{ kind: "remarks", remarks: [comments[1]!] }]);
    assert.equal(report.next.remarksThrough, "2026-10-02T12:06:00Z");
    assert.deepEqual(evaluatePullRequestWatch(report.next, detail(), comments).changes, []);
  });

  it("skips CodeRabbit review acknowledgements and wakes once for their outcome edits", () => {
    const current = `<!-- This is an auto-generated reply by CodeRabbit -->
<details>
<summary>✅ Actions performed</summary>

Review triggered.

</details>`;
    // GitHub's GraphQL API names bots without the "[bot]" suffix that its REST API adds.
    for (const [login, acknowledgement] of [
      ["coderabbitai[bot]", codeRabbitReply("Review triggered.")],
      ["coderabbitai[bot]", codeRabbitReply("Full review triggered.")],
      ["coderabbitai[bot]", current],
      ["coderabbitai", current],
    ] as const) {
      const queued = {
        ...remark(login, "2026-10-02T12:06:00Z", acknowledgement),
        kind: "issue-comment" as const,
        path: null,
      };
      const watching = watch({ headSha: "aaaaaaaaaa", wakes: 2 });
      const progress = evaluatePullRequestWatch(watching, detail(), [queued]);
      assert.deepEqual(progress.changes, []);
      assert.equal(progress.next.remarksThrough, queued.createdAt);
      assert.deepEqual(progress.next.remarkIds, [queued.id]);
      assert.equal(progress.next.wakes, 2);
      assert.isFalse(progress.exhausted);
      assert.deepEqual(evaluatePullRequestWatch(progress.next, detail(), [queued]).changes, []);

      const outcome = {
        ...queued,
        body: codeRabbitReply("Review finished."),
        editedAt: "2026-10-02T12:07:00Z",
      };
      const finished = evaluatePullRequestWatch(progress.next, detail(), [outcome]);
      assert.deepEqual(finished.changes, [{ kind: "remarks", remarks: [outcome] }]);
      assert.equal(finished.next.wakes, 3);
      assert.deepEqual(evaluatePullRequestWatch(finished.next, detail(), [outcome]).changes, []);

      const late = remark("reviewer", queued.createdAt);
      const mixed = evaluatePullRequestWatch(watching, detail(), [queued, late]);
      assert.deepEqual(mixed.changes, [{ kind: "remarks", remarks: [late] }]);
      assert.deepEqual(mixed.next.remarkIds, [queued.id, late.id]);
    }
  });

  it("keeps other replies and outcomes actionable beside CodeRabbit review progress", () => {
    const bodies = [
      codeRabbitReply("Full review triggered.", "Actions performed"),
      codeRabbitReply("Unable to review.", "Action not completed"),
      codeRabbitReply("Here is the answer to your question."),
      "Review triggered.",
      codeRabbitReply("Review triggered.").replace(
        "<!-- This is an auto-generated reply by CodeRabbit -->",
        "",
      ),
    ];
    const comments = [
      ...bodies.map((body, index) => ({
        ...remark("coderabbitai[bot]", "2026-10-02T12:06:00Z", body),
        id: `coderabbit-${index}`,
      })),
      remark("other-bot[bot]", "2026-10-02T12:06:00Z", bodies[0]),
      remark("reviewer", "2026-10-02T12:06:00Z", bodies[0]),
    ];
    const report = evaluatePullRequestWatch(watch(), detail(), comments);
    assert.deepEqual(report.changes, [{ kind: "remarks", remarks: comments.slice(1) }]);
    assert.deepEqual(evaluatePullRequestWatch(report.next, detail(), comments).changes, []);
  });

  it("cuts a long remark in the wake message without splitting an emoji", () => {
    const body = `${"x".repeat(196)}🚀 and more`;
    const report = evaluatePullRequestWatch(watch(), detail(), [
      remark("reviewer", "2026-10-02T12:06:00Z", body),
    ]);
    const { text } = pullRequestWatchMessage({
      number: 1,
      url: "https://github.com/o/r/pull/1",
      baseBranch: "main",
      headSha: null,
      report,
    });
    assert.isTrue(text.isWellFormed());
    assert.include(text, `"${"x".repeat(196)}..."`);
  });

  it.each([
    [
      "a bot's leading badge",
      '<a href="https://app.coderabbit.ai/change-stack/o/r/pull/1?cs_source=review_comment"><picture><source media="(prefers-color-scheme: dark)" srcset="https://coderabbit.ai/badge-dark.svg"><img alt="Severity > `Minor`" src="https://coderabbit.ai/badge.svg"></picture></a>\r\n\r\n_⚠️ Potential issue_ | _🟠 Major_\r\n\r\n**Guard the empty list.**',
      "_⚠️ Potential issue_ | _🟠 Major_ **Guard the empty list.**",
    ],
    [
      "tags in prose and a hidden comment",
      "<!-- state -->\n<details>\n<summary>Why</summary>\n\n<p>Guard this</p>, then <br/>retry.\n</details>",
      "Why Guard this , then retry.",
    ],
    [
      "type arguments",
      "Return Promise<void>, not Promise<A> or Vec<code>.",
      "Return Promise<void>, not Promise<A> or Vec<code>.",
    ],
    [
      "code spans and fences",
      "Replace `<div>` with ``<span>``:\n~~~html\n<p>Done</p>\n~~~\r\nor\r\n```html\r\n<b>Done</b>\r\n    ```\r\n<div>KEEP</div>\r\n   ```\r\n<i>after</i>",
      "Replace `<div>` with ``<span>``: ~~~html <p>Done</p> ~~~ or ```html <b>Done</b> ``` <div>KEEP</div> ``` after",
    ],
    [
      "indented code",
      "Use this replacement:\n\n    <div>\n      <span>Ready</span>\n    </div>\n\nKeep the <b>wrapper</b>.",
      "Use this replacement: <div> <span>Ready</span> </div> Keep the wrapper .",
    ],
    ["an indented continuation of an HTML block", "<div>\n    <span>Ready</span>\n</div>", "Ready"],
  ])("quotes a remark's text without its HTML tags: %s", (_name, body, quoted) => {
    const report = evaluatePullRequestWatch(watch(), detail(), [
      remark("reviewer", "2026-10-02T12:06:00Z", body),
    ]);
    const { text } = pullRequestWatchMessage({
      number: 1,
      url: "https://github.com/o/r/pull/1",
      baseBranch: "main",
      headSha: null,
      report,
    });
    assert.include(text, `: "${quoted}" `);
  });

  it("reports a conflict once, until the branch is clean again", () => {
    const conflicting = detail({ mergeability: "conflicting" });
    const first = evaluatePullRequestWatch(watch(), conflicting, noRemarks);
    assert.deepEqual(first.changes, [{ kind: "conflicting" }]);
    const { headSha: _unreadHead, ...headUnread } = conflicting;
    const unread = evaluatePullRequestWatch(first.next, headUnread, noRemarks);
    assert.deepEqual(unread.changes, []);
    assert.deepEqual(evaluatePullRequestWatch(unread.next, conflicting, noRemarks).changes, []);
    const recomputing = evaluatePullRequestWatch(
      first.next,
      detail({ mergeability: "unknown" }),
      noRemarks,
    );
    assert.deepEqual(
      evaluatePullRequestWatch(recomputing.next, conflicting, noRemarks).changes,
      [],
    );
    const clean = evaluatePullRequestWatch(first.next, detail(), noRemarks);
    assert.deepEqual(evaluatePullRequestWatch(clean.next, conflicting, noRemarks).changes, [
      { kind: "conflicting" },
    ]);
    const pushed = { headSha: "bbbbbbbbbb" };
    const recomputed = evaluatePullRequestWatch(
      first.next,
      detail({ ...pushed, mergeability: "unknown" }),
      noRemarks,
    );
    assert.deepEqual(
      evaluatePullRequestWatch(
        recomputed.next,
        detail({ ...pushed, mergeability: "conflicting" }),
        noRemarks,
      ).changes,
      [{ kind: "conflicting" }],
    );
  });

  it("reports each merge queue removal once while the head checks stay green", () => {
    const green = detail({ checks: [check("test", "success")] });
    const watching = evaluatePullRequestWatch(watch(), green, noRemarks).next;
    const removed = (id: string, removedAt: string) =>
      detail({ ...green, mergeQueueRemoval: { id, removedAt, reason: "Merge conflict" } });

    const dropped = removed("first", "2026-10-02T12:10:00Z");
    const first = evaluatePullRequestWatch(watching, dropped, noRemarks);
    assert.deepEqual(first.changes, [{ kind: "merge-queue-removed", reason: "Merge conflict" }]);
    const wake = pullRequestWatchMessage({
      number: 1,
      url: "https://github.com/o/r/pull/1",
      baseBranch: "main",
      headSha: first.next.headSha,
      report: first,
    });
    assert.deepEqual(wake.notification, {
      source: { kind: "monitor" },
      outcome: "failed",
      summary: "#1: removed from merge queue",
    });
    assert.deepEqual(evaluatePullRequestWatch(first.next, dropped, noRemarks).changes, []);
    // A read without queue news keeps the removal already told.
    const quiet = evaluatePullRequestWatch(first.next, green, noRemarks);
    assert.deepEqual(evaluatePullRequestWatch(quiet.next, dropped, noRemarks).changes, []);

    const again = removed("second", "2026-10-02T12:20:00Z");
    assert.equal(evaluatePullRequestWatch(first.next, again, noRemarks).changes.length, 1);
    const before = removed("before", "2026-10-02T11:00:00Z");
    const baseline = evaluatePullRequestWatch(
      watch({ headSha: watching.headSha, passed: true, passedChecks: watching.passedChecks }),
      before,
      noRemarks,
    );
    assert.deepEqual(baseline.changes, []);
    for (const prior of [watching, baseline.next]) {
      const skewed = evaluatePullRequestWatch(
        prior,
        removed("new", "2026-10-02T11:59:58Z"),
        noRemarks,
      );
      assert.deepEqual(skewed.changes, [{ kind: "merge-queue-removed", reason: "Merge conflict" }]);
      assert.deepEqual(
        evaluatePullRequestWatch(skewed.next, removed("new", "2026-10-02T11:59:58Z"), noRemarks)
          .changes,
        [],
      );
    }
  });

  it("reports a merge queue removal stamped in the second the watch started", () => {
    const watching = watch({ startedAt: "2026-10-02T12:00:00.500Z" });
    const removed = (removedAt: string) =>
      detail({ mergeQueueRemoval: { id: "first", removedAt, reason: "CI failed" } });
    assert.deepEqual(
      evaluatePullRequestWatch(watching, removed("2026-10-02T12:00:00Z"), noRemarks).changes,
      [{ kind: "merge-queue-removed", reason: "CI failed" }],
    );
    assert.deepEqual(
      evaluatePullRequestWatch(watching, removed("2026-10-02T11:59:59Z"), noRemarks).changes,
      [],
    );
  });

  it("stays quiet when the queue lets go of a pull request by merging it", () => {
    const watching = evaluatePullRequestWatch(watch(), detail(), noRemarks).next;
    const merging = detail({
      mergeQueueRemoval: { id: "landed", removedAt: "2026-10-02T12:10:00Z", reason: "merged" },
    });
    const read = evaluatePullRequestWatch(watching, merging, noRemarks);
    assert.deepEqual(read.changes, []);
    assert.equal(read.next.mergeQueueRemovalId, "landed");
  });

  it("does not spend the comment wake limit on check results", () => {
    const tired = watch({ headSha: "aaaaaaaaaa", wakes: PULL_REQUEST_WATCH_WAKE_LIMIT - 1 });
    const result = evaluatePullRequestWatch(
      tired,
      detail({ checks: [check("lint", "failure")] }),
      noRemarks,
    );
    assert.isFalse(result.exhausted);
    assert.equal(result.next.wakes, 0);
  });

  it("stops after the wake limit unless the head moves", () => {
    const comments = [remark("reviewer", "2026-10-02T12:10:00Z")];
    const tired = watch({ headSha: "aaaaaaaaaa", wakes: PULL_REQUEST_WATCH_WAKE_LIMIT - 1 });
    assert.isTrue(evaluatePullRequestWatch(tired, detail(), comments).exhausted);
    const pushed = evaluatePullRequestWatch(tired, detail({ headSha: "cccccccccc" }), comments);
    assert.isFalse(pushed.exhausted);
    assert.equal(pushed.next.wakes, 1);
  });

  const anHourLater = (
    first: ThreadPullRequestWatch,
    read: Detail,
  ): ReadonlyArray<ReadonlyArray<string>> => {
    const kinds: Array<ReadonlyArray<string>> = [];
    let current = first;
    for (let minute = 0; minute <= 60; minute += 10) {
      const { changes, next } = evaluate(current, read, noRemarks, minute * 60_000);
      kinds.push(changes.map((change) => change.kind));
      current = next;
    }
    return kinds;
  };

  it("does not tell a watch saved before the no-checks clock that its seen head has none", () => {
    // Such a watch may have seen this head's checks pending, which records nothing.
    const legacy = watch({ headSha: "aaaaaaaaaa" });
    assert.isTrue(anHourLater(legacy, detail({ checks: [] })).every((kinds) => kinds.length === 0));
    const pushed = anHourLater(legacy, detail({ headSha: "bbbbbbbbbb", checks: [] }));
    assert.deepEqual(pushed.flat(), ["no-checks"]);
    const unknown = detail({
      checks: [{ ...check("Workflow approval status", "action-required"), placeholder: true }],
    });
    const fresh = watch({ awaitingBaseline: "all" });
    assert.deepEqual(anHourLater(fresh, unknown).flat(), []);
    const unread = evaluate(fresh, unknown, noRemarks, 0);
    assert.deepEqual(
      evaluate(unread.next, detail({ checks: [] }), noRemarks, 60 * 60_000).changes,
      [{ kind: "no-checks", minutes: 60 }],
    );
  });

  it("starts the no-checks clock while a fresh watch awaits its baseline", () => {
    assert.deepEqual(
      anHourLater(watch({ awaitingBaseline: "all" }), detail({ checks: [] })).flat(),
      ["no-checks"],
    );
  });

  it("never reports missing checks on a host where an empty list says nothing", () => {
    const silent = detail({ capabilities: capabilities(false), checks: [] });
    assert.isTrue(anHourLater(watch(), silent).every((kinds) => kinds.length === 0));
  });

  it("counts checks as pending until every one, a review bot's included, has finished", () => {
    const pending = (checks: ReadonlyArray<PullRequestCheck>, from = watch()) =>
      evaluatePullRequestWatch(from, detail({ checks }), noRemarks).next.checksPending;
    const ci = { ...check("test", "success"), required: true };
    assert.isTrue(pending([ci, check("CodeRabbit", "pending")]));
    assert.isFalse(pending([ci, check("CodeRabbit", "success")]));
    assert.isFalse(pending([ci, check("CodeRabbit", "failure")]));
    assert.isFalse(pending([ci, check("deploy", "action-required")]));
    // A failed read keeps the last answer, as does one with only an unreadable approval check.
    assert.isFalse(pending([], watch({ headSha: "aaaaaaaaaa", checksPending: false })));
    const unreadable = { ...check("approvals", "action-required"), placeholder: true };
    assert.isTrue(pending([unreadable], watch({ headSha: "aaaaaaaaaa", checksPending: true })));
  });

  it("waits a while for a new head's checks on every host", () => {
    const pushed = (checksAlwaysReport: boolean) =>
      evaluatePullRequestWatch(
        watch({ headSha: "aaaaaaaaaa", checksPending: false }),
        detail({
          headSha: "bbbbbbbbbb",
          capabilities: capabilities(checksAlwaysReport),
          checks: [],
        }),
        noRemarks,
      ).next.checksPending;
    assert.isTrue(pushed(true));
    assert.isTrue(pushed(false));

    // Once the no-checks window passes, the watch stops waiting for them.
    for (const checksAlwaysReport of [true, false]) {
      let current = watch({ headSha: "aaaaaaaaaa" });
      for (const minute of [0, 20]) {
        current = evaluate(
          current,
          detail({
            headSha: "bbbbbbbbbb",
            capabilities: capabilities(checksAlwaysReport),
            checks: [],
          }),
          noRemarks,
          minute * 60_000,
        ).next;
      }
      assert.isFalse(current.checksPending);
    }

    // A watch with no answer waits on an empty list only while the no-checks clock runs.
    const unanswered = (checksAwaitedSince: string | null) =>
      evaluatePullRequestWatch(
        watch({ headSha: "bbbbbbbbbb", checksAwaitedSince }),
        detail({ headSha: "bbbbbbbbbb", checks: [] }),
        noRemarks,
      ).next.checksPending;
    assert.isFalse(unanswered(null));
    assert.isTrue(unanswered(STARTED));
  });
});

describe("pullRequestWatchEndMessage", () => {
  const url = "https://git.cafe/pingdotgg/t3code/pull/7";
  type Ending = NonNullable<Parameters<typeof pullRequestWatchEndMessage>[0]["ending"]>;
  const end = (overrides: Partial<Ending>) =>
    pullRequestWatchEndMessage({
      number: 7,
      url,
      ending: { state: "merged", baseBranch: "main", ...overrides },
      report: { change: null, waiting: 0, expired: false, done: true },
    })!;
  const mergeCommitSha = "3b2f958603a51d8c42c4ede02eee7b8cb310b2d9";

  it("says how the pull request ended, with the merge commit and merger the host reports", () => {
    const merged = end({
      mergeCommitSha,
      mergedBy: { login: "juliusmarminge", name: null, avatarUrl: null },
    });
    assert.equal(
      merged.text,
      `Pull request #7 (${url}) was merged into main by juliusmarminge as 3b2f958, so T3 Code stopped watching it.`,
    );
    assert.deepEqual(merged.notification, {
      source: { kind: "monitor" },
      outcome: "completed",
      summary: "#7: merged, stopped watching",
    });
    // GitCafe reports a merge made on GitHub without who made it.
    assert.equal(
      end({ mergeCommitSha }).text,
      `Pull request #7 (${url}) was merged into main as 3b2f958, so T3 Code stopped watching it.`,
    );

    const closed = end({ state: "closed" });
    assert.equal(
      closed.text,
      `Pull request #7 (${url}) was closed without merging, so T3 Code stopped watching it. If it is reopened, call watch_pull_request to watch it again.`,
    );
    assert.equal(closed.notification.summary, "#7: closed, stopped watching");
  });

  describe("with runs still owed", () => {
    const suite = (id: number, status: PullRequestCheck["status"]): PullRequestDispatchedRun => ({
      name: `suite ${id}`,
      status,
      url: run(id),
      attempt: 1,
      headSha: "aaaaaaaaaa",
    });
    const owing = (ids: ReadonlyArray<number>, overrides: Partial<ThreadPullRequestWatch> = {}) =>
      watch({
        headSha: "aaaaaaaaaa",
        checksPending: true,
        dispatchedRuns: ids.map((id) => ({ url: run(id), attempt: 1, owed: true })),
        ...overrides,
      });
    const tell = (
      report: ReturnType<typeof evaluateEndedPullRequestWatch>,
      ending: Ending | null,
    ) => pullRequestWatchEndMessage({ number: 7, url, ending, report });

    const pass = (
      current: ThreadPullRequestWatch,
      runs: ReadonlyArray<PullRequestDispatchedRun>,
      now: number,
      listed?: ReadonlyArray<PullRequestDispatchedRun> | null,
    ) =>
      evaluateEndedPullRequestWatch(
        current,
        { headSha: "aaaaaaaaaa", listed, complete: true, followed: { runs, gone: [] } },
        now,
      );

    it("keeps following them, tells each result, then stops", () => {
      // Suite 3 was started just before the merge, so no earlier read had seen it.
      const merged = pass(owing([1, 2]), [suite(2, "pending")], 0, [
        suite(1, "success"),
        suite(3, "pending"),
      ]);
      assert.equal(merged.waiting, 2);
      assert.isFalse(merged.done);
      assert.isFalse(merged.next.checksPending);
      const wake = tell(merged, { state: "merged", baseBranch: "main" })!;
      assert.include(wake.text, "was merged into main. 2 workflow runs started by hand are still");
      assert.include(wake.text, `suite 1: success ${run(1)}`);
      assert.equal(wake.notification.summary, "#7: merged, workflow runs finished");

      // The agent merged it, so nothing changed for it until a run ends.
      const quiet = pass(merged.next, [suite(2, "pending"), suite(3, "pending")], 60_000);
      assert.isNull(tell(quiet, null));
      assert.equal(quiet.next.endedAt, merged.next.endedAt);

      const last = pass(quiet.next, [suite(2, "failure"), suite(3, "cancelled")], 120_000);
      assert.isTrue(last.done);
      const final = tell(last, null)!;
      assert.include(final.text, "has ended, so T3 Code stopped watching it.");
      assert.include(final.text, `suite 2: failure ${run(2)}`);
      assert.include(final.text, `suite 3: cancelled ${run(3)}`);
      assert.equal(final.notification.outcome, "failed");
    });

    it("retries a failed list for a while, since it may hide a run", () => {
      const minute = 60_000;
      const failed = pass(owing([]), [], 0, null);
      assert.isFalse(failed.done);
      const found = pass(failed.next, [], minute, [suite(1, "pending")]);
      assert.equal(found.waiting, 1);
      assert.isUndefined(found.next.runsUnlisted);
      assert.isTrue(pass(failed.next, [], minute, []).done);
      assert.isTrue(pass(failed.next, [], 10 * minute, null).done);
      // A run it does know keeps the watch on, but not the retries.
      const other = pass(owing([1]), [suite(1, "pending")], 0, null);
      assert.isTrue(other.next.runsUnlisted);
      const later = pass(other.next, [suite(1, "pending")], 10 * minute, null);
      assert.isFalse(later.done);
      assert.isUndefined(later.next.runsUnlisted);

      const wake = tell(failed, { state: "merged", baseBranch: "main" })!;
      assert.include(wake.text, "was merged into main. T3 Code could not list its workflow runs.");
      assert.equal(wake.notification.summary, "#7: merged");
    });

    it("gives up a day after the merge on a run it still sees unfinished", () => {
      const day = 24 * 60 * 60_000;
      const stuck = owing([1], { endedAt: "1970-01-01T00:00:00.000Z" });
      assert.isFalse(pass(stuck, [suite(1, "pending")], day - 1).expired);
      // One failed read, as after a laptop wakes, says nothing about the run.
      assert.isFalse(pass(stuck, [], day).expired);
      assert.isTrue(pass(stuck, [], 2 * day).expired);
      const report = pass(stuck, [suite(1, "pending")], day);
      assert.isTrue(report.expired);
      const wake = tell(report, null)!;
      assert.include(wake.text, "stopped waiting for 1 workflow run started by hand");
      assert.equal(wake.notification.outcome, "failed");
    });
  });
});
