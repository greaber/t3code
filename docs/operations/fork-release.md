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

The wrapper signs the outer app with the same private identity on every build so macOS can
recognize it across updates. It verifies the signature and designated requirement before
exporting artifacts. This identity is for local installs only. It has no system trust or
notarization. The first switch from ad hoc signing can prompt for microphone permission once.

Keep the Mac's private `~/.local/share/t3-fork-signing/` directory (mode 700) together with its
login Keychain item (service `nz.fri.t3code.mac-build`, account `greaber/t3code`). The directory
contains the password-protected `identity.p12`, its public certificate and `requirement.txt`,
and the pinned arm64 `rcodesign` 0.29.0 executable. If signing fails, restore the original
identity on this Mac. Generating a replacement would change the identity again.

For isolated Mac app checks, run `node scripts/smoke-desktop-app.ts --executable "<path to the test app’s executable>"` so the test uses a disposable profile and a mock Keychain.

The DMG lands in `release/`. A local build has no update feed, so the app's own auto-update is
off; install each new build by hand (Grant's installed app lives at
`/Users/grant/Applications/T3 Code (Beta).app`).

When building or installing from another host (such as `hetz`), run commands via `t3_node_exec`
with `target: "macbook"` (or the Mac's environment ID when known to the hub) over
[T3 Link](./t3-link.md) instead of forwarding tools or sessions to a linked T3 environment: with
Local environment disabled on the Mac, the Mac can be absent from `t3_environment_links` or fail
environment-forwarded calls with `environment_unreachable` even while its `t3-link` spoke is
online and accepting commands (and if the spoke is asleep, `t3_node_exec` registers a wake notice
per [T3 Link](./t3-link.md)).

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

The [watcher](../../infra/t3-restart/t3-restart-when-idle) activates a staged update as soon as the
running server says that nothing would be lost. It runs independently of the server and the checkout,
as the user unit `t3-restart-when-idle.service`, which a path unit starts for each staged update. It
needs the system Python 3 and its standard library. Run its tests separately with
`python3 -B infra/t3-restart/test_restart_when_idle.py`.

Stage the latest published fork release approved for the host using the noninteractive command below.
Leave activation to the watcher.

### Installing the watcher

Before deploying a server that starts Android devices in separate systemd scopes, update the
watcher. Older watchers count the device hub's Node process as a job that blocks activation
because the launcher now loads a module before the hub script.

Installing it needs no server restart and changes nothing by itself.

1. Keep the old watcher and install the new one:

   ```bash
   cp -pn ~/.local/bin/t3-restart-when-idle ~/.local/bin/t3-restart-when-idle.before
   install -m 755 infra/t3-restart/t3-restart-when-idle ~/.local/bin/t3-restart-when-idle
   systemctl --user try-restart t3-restart-when-idle.service
   ```

2. It only reports now. It never reserves or restarts anything, and an update stays staged. Compare
   its journal with what you know was running. Every two hours it says how often it could have
   restarted.
3. Let it act with `systemctl --user edit t3-restart-when-idle.service`:

   ```ini
   [Service]
   Environment=T3_RESTART_ACT=1
   ```

   Then run `systemctl --user try-restart t3-restart-when-idle.service`. Remove the line and do the
   same to go back to reporting. The first line of `t3-restart-when-idle` says which one it is.

To update while agents work, the server needs `T3CODE_DURABLE_CODEX=1`, `T3CODE_DURABLE_CLAUDE=1` and
`T3CODE_RESTART_READINESS=1` in `~/.t3/service.env` (mode `0600`). It reads them when it starts, and
sessions that are open at that moment can't be converted, so set them before a restart that happens
anyway. A later change to the file keeps running agents from moving until the next restart.

To go back to the previous watcher, put its file back and restart the unit. Both keep their records of
skipped and attempted updates in the same form, and servers still answer both. The unit's variable
means nothing to the old one, which acts by itself.

```bash
cp -p ~/.local/bin/t3-restart-when-idle.before ~/.local/bin/t3-restart-when-idle
systemctl --user try-restart t3-restart-when-idle.service
```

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

Run `~/.local/bin/t3-restart-when-idle` without arguments. It says whether the watcher may act, what the
update waits for right now and what the watcher itself said last. It changes nothing. The journal of
`t3-restart-when-idle.service` has the history.

- **Who decides.** The server answers what a restart would move, wait for and cut, and reserves it. See
  [What a restart would move](#what-a-restart-would-move). The watcher checks every 30 seconds, and
  asks for at most one reservation each time.
- **What the watcher adds.** It checks that systemd runs this server and will start the staged version,
  that this version is complete and passes its preflight, and that the server itself runs no program,
  such as a clone. It looks again while the restart is reserved. A program that runs for less than a
  few seconds, or starts in the last second, can be cut.
- **Afterwards.** It verifies the new server, and that every moved turn went on: the new server has to
  have taken over its session, and cancelled none of its background work. Otherwise it names the
  threads to check.
- **No restart after a request.** The launcher can refuse, and the same server goes on. The request held
  every agent for up to 30 seconds, so the next one waits ten minutes. After three in a row the watcher
  stops for this update. See why in `~/.t3/userdata/logs/boot-service.log`, then run it with `--arm`.
- **`attempted`.** The restart was requested, and the watcher doesn't know that it failed harmlessly. It
  never tries this staging again. If it says so and nothing about the outcome, it was itself stopped in
  between, and a notice is lost. Check by hand that `~/.t3/userdata/server-runtime.json` names the new
  version, that its process runs, and that no thread was left interrupted. Stage the release again if
  the old version still runs.
- **Without a reservation.** Servers before `0.1.13-grant.37`, a downgrade and a server that has
  `T3CODE_RESTART_READINESS` or `T3CODE_DURABLE_CODEX` switched off can't tell what a restart would
  interrupt. The watcher then waits until no agent, terminal, device tool or other work was open for
  five minutes, and restarts the service. An agent stays open for 30 minutes after its last turn.
- **Going below `0.1.13-grant.40`** needs a normal stop with no agent at work. Older servers accept a
  session that a newer one hands over, but can lose a finished job's report that was still waiting.
- **Preview pages never hold an update back.** An open page, a download or a recording in a preview can
  be lost. Waiting for every open one could hold updates for half an hour at a time.
- **A restart that never happened** can leave `~/.t3/runtime/desktop-update-restart` behind, which
  blocks every reservation. A watcher that may act removes it once it is a minute old.

To stage a release from an agent, with `version` set to it and the watcher active, run
`t3 update "$version" </dev/null`. If an unmarked shell inherited the service’s
launcher context, use `env -u T3_SERVICE_LAUNCHER_CONTEXT t3 update "$version" </dev/null`.
With input from `/dev/null` and no `--yes`, the CLI defers the restart to
the watcher.

When pausing work for an update, a local coordinator can register once after
staging and before ending its turn. For example, with the version and thread ID
in shell variables, run
`~/.local/bin/t3-restart-when-idle --notify-thread "$version" "$thread_id"`.
Registration checks that the thread is local and can receive messages. If the
check fails, correct the ID and try again. After verification the watcher
queues a fixed status message through `t3 thread send`.
If the server is back but the original turns cannot be confirmed, the notice
warns the coordinator to check recovery before resuming work. Cancelling or
replacing the staging invalidates the registration. If the same version is staged again during
the restart, the notice can be missing or come twice. Check the journal for delivery failures. An
ambiguous send is never retried automatically.

To exercise live transfer in isolation, set `T3_HANDOFF_CLI` to an unpacked
Linux `t3` executable from `0.1.13-grant.32` or later and `T3_HANDOFF_CODEX`
to the native Codex executable.
Run `python3 -B infra/t3-restart/test_codex_handoff.py`. It uses a local Responses
stub, temporary home and private launcher. It checks command results and MCP calls
across a restart, then takes a coordinator, its child, a saved question and a
queued follow-up through two consecutive restarts and checks result delivery.

Claude sessions survive a planned restart if `T3CODE_DURABLE_CLAUDE=1` is also set in the service
environment file. Sessions already open cannot be converted, so the restart that turns it on is an
ordinary one. In a restart started another way than by the watcher, a session with a T3 tool call that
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
to five programs that an idle agent left running. The log holds no text from threads and no arguments.

To exercise it in isolation, set `T3_HANDOFF_CLI` and optionally `T3_HANDOFF_NEXT_CLI` to two
unpacked Linux `t3` executables and `T3_HANDOFF_CLAUDE` to the native Claude Code executable. Run
`python3 -B infra/t3-restart/test_claude_handoff.py` in a scope with task and memory limits. It uses
a local model stub and no account. It needs a systemd user manager, and gives the agents it starts
limits and a slice of their own.

`python3 -B infra/t3-restart/test_guarded_update.py` runs whole updates with a real service, launcher
and watcher. Set `T3_HANDOFF_CODEX` too, and make `T3_HANDOFF_NEXT_CLI` the newer version. It starts
its own systemd user manager in a limited scope, so it never touches the machine's service or agents.
