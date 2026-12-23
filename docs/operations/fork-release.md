# Fork releases (greaber/t3code)

> For this fork's maintainer. Upstream's process is in [Release](./release.md).

This fork publishes its own server builds so every machine runs the fork, not upstream. The
desktop app, `t3 service` self-update, `t3 update`, and `scripts/install.sh` all download from
`https://github.com/greaber/t3code/releases` (`CLI_RELEASE_REPOSITORY` in
`packages/shared/src/cliRelease.ts`). `T3CODE_RELEASE_BASE_URL` still overrides it.

## Where releases come from

`origin/grant/main` is the deployable fork branch. Merge current `upstream/main` into a topic branch based on it; a stable upstream tag or a particular bug fix is not a prerequisite. Review overlaps with the fork and run `vp run check:changed upstream/main` before promoting the merge. In particular, smoke-test the Mac app's SSH reconnect against an already running Linux server, rather than only checking that the app starts. Fast-forward `grant/main` to the tested commit and push it before cutting the release. Don't install binaries built from an uncommitted change or an unpushed commit.

## Versions

Fork versions are `<next upstream version>-grant.<n>`, for example `0.1.9-grant.1`:

- The core is the upstream release the base's nightlies preview (`0.1.9` while upstream ships
  `0.1.9-nightly.*`). It sorts above every upstream release the fork already contains, so hosts on
  those versions are offered an update.
- The `-grant.<n>` suffix keeps the version from colliding with an upstream build. Installed
  runtimes are cached by version in `~/.t3/runtime/versions/<version>`, so a shared version would
  be taken as already installed.
- Grant builds are the fork's stable track: `cliReleaseChannelOf` reads only `-nightly.` and
  `-preview.` as other tracks, and the version-skew check compares full versions between two grant
  builds, so `-grant.2` offers an update to a host on `-grant.1`.

To bump, edit the version in `apps/server/package.json`, `apps/desktop/package.json`,
`apps/web/package.json`, and `packages/contracts/package.json` (or run
`node scripts/update-release-package-versions.ts <version>`). Increment `<n>` for each fork
release; after rebasing onto upstream commits past a new upstream release, move the core to the
next upstream version and restart at `-grant.1`. The desktop app asks remote hosts for its own
version, so build the desktop app from the same commit as the release.

## Cutting a release

1. Commit the version bump and push the branch.
2. Tag and push: `git tag v<version> && git push origin v<version>`. Pushing the tag runs
   `.github/workflows/fork-release.yml`. Running the workflow by hand
   (`gh workflow run fork-release.yml --ref <branch> -R greaber/t3code`) releases the branch tip
   and creates the tag.
3. The workflow checks that the tag matches every package version, builds the JS bundle once, then
   builds and smoke-tests the CLI archives for `linux-x64`, `linux-arm64`, and `darwin-arm64` with
   the same scripts as upstream's `cli_archive` jobs (unsigned; macOS is signed ad hoc). It
   publishes release `v<version>` with the archives and `SHA256SUMS`, marked latest.

Upstream's `release.yml` also matches the tag, but its jobs are gated on `pingdotgg/t3code` and
skip. Upstream workflows that run on Blacksmith runners without such a gate (`ci.yml` and others
that use `blacksmith-*` runners) would sit queued on the fork, so disable them in the fork's
**Actions** settings (Actions → the workflow → **Disable workflow**).

## Desktop app

After the release publishes, build the app on the Mac from the same commit. This command checks the working tree, pushed branch, release tag, and Linux SSH helper assets before packaging:

```bash
bash scripts/build-fork-desktop.sh
```

The DMG lands in `release/`. A local build has no update feed, so the app's own auto-update is
off; install each new build by hand.

## Moving a host to the fork

A host whose service runs an upstream build downloads updates from upstream until told otherwise.
Once, on that host (Linux, systemd user service):

```bash
systemctl --user edit t3code.service
# add:
# [Service]
# Environment=T3CODE_RELEASE_BASE_URL=https://github.com/greaber/t3code/releases/download
systemctl --user restart t3code.service
```

Then click **Update** for that host in the desktop app. After it runs a fork build, the fork's
default points at this repository and the override can be removed.

On a new host, either connect over SSH from the desktop app, which installs its own version from
this repository, or install the service:

```bash
curl -fsSL https://raw.githubusercontent.com/greaber/t3code/v<version>/scripts/install.sh | sh
~/.local/bin/t3 service install
```

## Guarded activation on Grant’s Linux hosts

The [watcher](../../infra/t3-restart/t3-restart-when-idle) runs independently of the server
and the checkout, under the existing systemd user path unit. It needs the system Python 3
and its standard library. Run its tests separately with
`python3 -B infra/t3-restart/test_restart_when_idle.py`.

After publication, back up the installed watcher and `~/.t3/service.env` privately. Install the
watcher at `~/.local/bin/t3-restart-when-idle` and set both `T3CODE_DURABLE_CODEX=1` and
`T3CODE_RESTART_READINESS=1` in the owner-only service environment file (mode `0600`).

Stage the latest published fork release approved for the host using the noninteractive
command below. Leave activation to the watcher. The first activation after enabling
these settings waits for ordinary idle. Only subsequent updates can reserve live turns.

### Replacing a pending release

If an older release is staged, replace it so the host can skip the intermediate restart.

1. Use one coordinator. Run the watcher without arguments and check its journal
   and `~/.t3/runtime/service-state.json` for an in-flight `update`. Wait for any
   activation to finish. If status says `skipped`, leave the hold in place. If it
   says `attempted`, verify the outcome before proceeding. Neither state carries
   over to a new marker.
2. Privately record the version, inode and modification time in nanoseconds of
   `~/.t3/runtime/.restart-pending`. If a notice is armed, save the recipient on line two of
   `~/.local/state/t3-restart-when-idle/notify` after matching line one to
   `version:inode:mtime_ns`.
3. Before downloading the replacement, run `~/.local/bin/t3-restart-when-idle --cancel`
   for the older pending release. Require `Skipped this update.` and confirm the same
   marker is now skipped. Otherwise recheck the journal and running server first.
4. Keep the safeguards required by the **running** server. The standard watcher
   picks up a new marker automatically. Inspect the user unit with
   `systemctl --user cat t3-restart-when-idle.service`. If a temporary `ExecStart`
   wrapper pins the target, change only its target. Verify the running watcher
   has loaded any wrapper changes and supports the required checks and notices.
   Replacing a file on disk does not update a running process.
5. Stage the new version without forcing a restart. Immediately re-register any
   notice with `--notify-thread` for the original recipient. Each staging allows one
   recipient. Verify the registration, selection, marker and watcher's journal
   against the new target. Allow about a minute for the watcher to notice the change.

If staging fails, recheck the selection and marker. If both are unchanged and you
skipped that update yourself, restore any wrapper's old target, run
`~/.local/bin/t3-restart-when-idle --arm` and restore any notice.

After either staging or re-arming, activation can start before registration.
If the watcher refuses the notice, verify the running server and journal directly.
If no notice was registered for that activation, relay the verified outcome to
the original recipient.

### Verifying activation and live handoff

After activation, verify the running version, the private `restart-<pid>.sock` in the state
directory and the active `t3-restart-when-idle.path` unit.

A detached benchmark started by Codex can stay in its durable systemd scope through
a guarded update. The watcher
matches the session’s host lock, PID, start time and scope before and during the
reservation. Starting with an outgoing `0.1.13-grant.19` server, a native Codex command
can keep running if the watcher and server verify its identity and owner through
commit. Earlier servers need a gap between commands. In-flight MCP calls and dynamic
tools still have to finish. Ordinary idle restarts still wait for all benchmark workers
to exit. Workers launched before durable hosting was enabled need to finish or reach a
checkpoint before that first restart.

The **running** server must already be `0.1.13-grant.32` or later to transfer
turns with the additional work described below. An earlier server can lose
a child's question notification even if the restart is cancelled. Starting with
this release, T3 rechecks the question when the server accepts messages again
and picks up questions saved while the new server is reconnecting sessions.

A queued follow-up must still be unsent on a transferring thread.
Provider notifications with buffered output and deferred steers must finish
first. A linked worker needs a saved remote run that T3 can follow again.
A local delegated worker needs its own transferable Codex turn tied to the
original task or its follow-up.
A claimed result must belong to a saved message on a transferring or queued run.
An asynchronous question can outlive its turn. A delegated question needs a
saved parent notification. A blocking wait can return a live question directly
without saving a notification. In that case the update waits for the question
to be answered or dismissed. The watcher checks the same identities again
after preflight and while admission is paused. Missing records or a change
during either check defer the update.

If a reinstall unlinks the running resource monitor, the watcher checks the
server's launcher, arguments and installed bytes before accepting the old process.
A different or missing binary still blocks activation.

Running `~/.local/bin/t3-restart-when-idle` without arguments gives a read-only sample of
the same checks the watcher uses. The watcher requests a reservation on the first
eligible sample, including just after a turn starts or finishes. The running server
pauses new work while both sides recheck. A request that arrives during the pause
may need a retry. Tasks due in the next five minutes still block activation.

An idle server can grant this reservation starting with a **running** version of
`0.1.13-grant.25`. An older idle server or a server without a guard still requires
a minute free of recent turns followed by five quiet minutes and a final check.
Saved feedback, thread-move and environment-link cards survive idle updates.
Pending runtime requests still block idle activation. Only transferring a live
turn requires the incoming runtime to support the current Codex handoff format. The
first upgrade from an earlier release to `0.1.13-grant.27` or later waits for idle.
Older Codex hosts can include the Claude SDK probe in their launch identity.
For compatible live updates the watcher also checks the original runs, attempts
and provider turns after activation.

Use the watcher for that first upgrade. On older Linux services with durable
Codex sessions, the app checks for active turns but cannot reserve the idle
window. While turns are active, the check blocks both Update and prefetch.
Agent commands carry a thread ID and can still stage the release. With the
watcher active and `version` set to the target release, run
`t3 update "$version" </dev/null`. If an unmarked shell inherited the service’s
launcher context, use `env -u T3_SERVICE_LAUNCHER_CONTEXT t3 update "$version" </dev/null`.
With input from `/dev/null` and no `--yes`, the CLI defers the restart to
the watcher. Verify the idle reservation in the journal before resuming work.

When pausing work for an update, a local coordinator can register once after
staging and before ending its turn. For example, with the version and thread ID
in shell variables, run
`~/.local/bin/t3-restart-when-idle --notify-thread "$version" "$thread_id"`.
Registration checks that the thread is local and can receive messages. If the
check fails, correct the ID and try again. After verification the watcher
queues a fixed status message through `t3 thread send`.
If the server is back but the original turns cannot be confirmed, the notice
warns the coordinator to check recovery before resuming work. Cancelling or
replacing the staging invalidates the registration. If Linux cannot confirm
that the original marker was removed without replacement, the watcher suppresses
the notice. Check the journal for suppression or delivery failures. An ambiguous
send is never retried automatically.

To exercise live transfer in isolation, set `T3_HANDOFF_CLI` to an unpacked
Linux `t3` executable from `0.1.13-grant.32` or later and `T3_HANDOFF_CODEX`
to the native Codex executable.
Run `python3 -B infra/t3-restart/test_codex_handoff.py`. It uses a local Responses
stub, temporary home and private launcher. It checks command results and MCP calls
across a restart, then takes a coordinator, its child, a saved question and a
queued follow-up through two consecutive restarts and checks result delivery.

Claude sessions survive a planned restart if `T3CODE_DURABLE_CLAUDE=1` is also set in the service
environment file. Sessions already open cannot be converted, so the restart that turns it on is an
ordinary one. The watcher still waits until no Claude turn or background task is running, so only a
restart or update started another way uses this handoff today. A session with a T3 tool call that
outlasts the restart, such as a long `t3_thread_wait`, is interrupted and continued. Claude is only
hosted where a systemd user manager gives each agent its own scope. Elsewhere the server log says
the session will not survive a restart.

Changing a thread's permissions while its background work runs ends that work at the next restart.

T3 parks Claude only for a version whose `handoff.json`, next to its executable in
`~/.t3/runtime/versions/<version>`, holds the same `claudeHandoff` number. `t3 update` and app updates
write that file from `0.1.13-grant.36` on. A version staged by an older release has none, so the
restart into it interrupts Claude. If you downgrade another way, for example by replacing files by
hand, stop the service normally first.

### What a restart would move

From `0.1.13-grant.36` a server with both restart flags logs `orchestration-v2.restart-answer` when
the answer changes, at most once a minute. `allowed` means that a restart loses nothing but steps that
are repeated. `moves` counts the turns that go on in the next version, and `waits` gives the reasons
to wait. `cuts` counts turns that can never move, such as Antigravity's: `running` ones block the
restart, and `continued` ones are cut and pick up by themselves. `left` names the thread and up
to five programs that an idle agent left running. The log holds no text from threads and no arguments. The
installed watcher doesn't use this yet.

To exercise it in isolation, set `T3_HANDOFF_CLI` and optionally `T3_HANDOFF_NEXT_CLI` to two
unpacked Linux `t3` executables and `T3_HANDOFF_CLAUDE` to the native Claude Code executable. Run
`python3 -B infra/t3-restart/test_claude_handoff.py` in a scope with task and memory limits. It uses
a local model stub and no account. It needs a systemd user manager, and gives the agents it starts
limits and a slice of their own.

`python3 -B infra/t3-restart/test_guarded_update.py` runs whole updates with a real service, launcher
and watcher. Set `T3_HANDOFF_CODEX` too, and make `T3_HANDOFF_NEXT_CLI` the newer version. It starts
its own systemd user manager in a limited scope, so it never touches the machine's service or agents.

An environment-link card can still say “waiting” after its thread settles. It stops
blocking handoff only if it predates settlement, the owning run, attempt and turn had
all finished by then, and the thread has no pending request.

A persistent preview profile can keep Chromium running after the last tab closes.
For both ordinary idle updates and guarded handoffs, the watcher verifies the browser
belongs to this server and checks its whole process tree and network activity.
Chromium’s audio helper can stay open if its only connections are inherited
log sockets and quiet streams to the browser. An open page, a download in
progress, an audio device, an external audio connection or an unrecognized
helper or file descriptor still blocks the update.

Check the user journal for
`t3-restart-when-idle.service`. After a refusal the watcher retries on the next
sample, normally 30 seconds later.
If the launch outcome is unknown, check the running server and staging before restaging.
To return to idle-only updates, remove `T3CODE_RESTART_READINESS` from the private
service environment file. On the next idle reservation the running server declines
and withdraws its socket. The watcher then requires the full ordinary idle window.
A change to the launch environment rules out live transfer. If both flags are still
enabled, the guard withdraws on an idle attempt. An expired restart marker also
requires the ordinary idle window. A fresh marker or an unverifiable environment
still blocks activation.
