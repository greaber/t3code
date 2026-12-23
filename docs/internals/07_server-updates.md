# Server updates

## Launcher ownership and compatibility

A [stable launcher](../../apps/server/src/serviceLauncher.ts) owns the runtime selected by systemd,
launchd, or Task Scheduler and is the only runtime writer of durable service state. Server children
request updates over inherited IPC and never rewrite their service definition. Foreground CLI
processes do not self-update.

Remote updates replace only the server child, not the launcher, so every existing background service
lags behind after a launcher-protocol bump. Keep new server runtimes compatible with the previous
launcher protocol unless impossible, and validate protocol compatibility during preflight.

Installations use exact versions and stage/preflight before publishing an immutable runtime so
restarts never depend on npm cache eviction or a moving tag.

## Commit boundary and database rollback

1. Record the pending update durably (atomic rename + fsync) before stopping the old child.
2. Refuse the update if a database snapshot will not fit on disk. Keep a SQLite read transaction
   open until both the main file and the final WAL have been copied. Even after the server
   stops, a CLI reader can checkpoint and delete the WAL. Let SQLite rebuild the shared memory
   index because its checkpoint position may be ahead of the copy. Never replace a completed
   snapshot on retry. Files outside SQLite (such as attachments)
   are outside this rollback boundary.
3. Start the new runtime as a trial. It must finish migrations, acquire fallible dependencies, bind
   HTTP, and hold long-running roots at the activation gate before reporting `prepared`.
4. Only after the launcher commits the new version durably and replies `committed` may the child
   release activation gates and accept work. A failed or timed-out trial stops and restores the
   snapshot before booting the old version. A CLI process may still hold the trial database.
   If SQLite reports it busy, fold the saved WAL into a separate file and rename it into place
   under lock so the old connection cannot checkpoint stale pages into the restored database.

## Client acknowledgement

An accepted update RPC is only pending. Clients correlate the launcher's update ID with the
reconnected ready state to distinguish commit from rollback. Desktop updates use a two-phase handoff
(prepare token while connected, commit after receiving it) because installing stops the bundled
backend.

## Recovering interrupted threads

- On startup, retire effects tied to the lost process before admitting new work.
- Persist restart-continuation intent in the durable outbox and wait for activation before running
  it so slow providers never delay readiness or the launcher's commit boundary.
- Cap consecutive crash recoveries per unfinished turn so a crashing turn cannot loop forever.
- Never auto-continue a turn that is archived, settled, snoozed, user-stopped, or waiting on a
  blocking user action (approval, question, or secret).

### Live Codex turns on Linux

With `T3CODE_DURABLE_CODEX=1`, new locally authenticated Codex sessions run under a separate
host. Only a planned service restart or launcher update can leave that host running. A normal stop
or unexpected loss of the server closes the host. Existing stdio sessions cannot be converted in
place. The setting does not schedule an update or override an operator's idle checks.

On managed Linux hosts the [idle watcher](../../infra/t3-restart/t3-restart-when-idle) can also request
a handoff when both `T3CODE_DURABLE_CODEX=1` and `T3CODE_RESTART_READINESS=1` were loaded from
`service.env`. The watcher accounts for work outside the provider, including terminals and upcoming
jobs. Only the serving process knows whether it can preserve every live turn and tool connection.
It must reserve every participating host and pause dispatches, terminal launches and settings
writes together. The same pause protects an explicit idle reservation. The server verifies
that no provider work has started even if there are no Codex turns eligible for handoff.
A refusal or abandonment before commit releases the reservations. After commit only the launcher
that owns this server can act on its time-limited request. The launcher checks systemd will start
the staged executable on exit. The watcher only verifies the result, since a delayed restart by
service name could stop a different server. Rejoining still depends on timely startup and compatible
configuration. Older launchers and helpers require ordinary idle activation.

Treat all threads sharing one Codex process as a single handoff. The host can keep the native
turns and MCP connections alive, but the outgoing server owns the callbacks and credentials.
Reserve the original runs before reconciliation, wait for launcher commit before claiming the host,
then bind fresh per-thread credentials and callbacks before opening command admission. Otherwise
a failed trial can steal the rollback server's session or a reply can reach a missing callback.

A native foreground command belongs to the surviving Codex process. Reattach to its
original item and process handle. If it finished during the outage, recover its result
from paged history. A single multi-day turn can exceed a socket frame. Settled transport
retries must carry their earlier turn IDs and remaining retry budget across updates.

Reading every page of a long turn can exhaust the shared startup deadline and lose the live
process. A completed tool can bound the scan only when earlier items had finished, its completion
is durable and the same native turn confirms it. Account for every outstanding command even if
the live stream and the saved history disagree. Defer automatic handoff if too many items would
need replay.

Never replay a tool call on transport failure. A busy tool relay, a pending provider control, native
child work, managed authentication or a disabled continuation preference can prevent handoff.
Those cases retain ordinary shutdown recovery. After a failed claim, T3 reconciles the affected
runs and preserves eligible questions as messages even if the old host might still be running.
If T3 cannot confirm that the host stopped, it skips automatic continuation for that session.
The next attempt to open it must confirm shutdown before starting a replacement. A pending question
or approval also blocks automatic continuation. An unclaimed host expires even if the server never returns.

### Live Claude turns on Linux

`T3CODE_DURABLE_CLAUDE=1` runs new Claude sessions under the same kind of host, independently of
the Codex setting. The rules above apply, with these differences:

- **Stdio.** Claude serves no socket, so the [host bridges its stdio](../../apps/server/src/process/claudeBridge.ts)
  and a server detaches at an exact line. Each server initializes Claude again. That request must
  repeat the original setup, or the conversation loses its instructions and its prompt cache.
  Claude then lists its open approvals and questions again, but not an MCP server's.
- **A saved session, not a replay.** Replaying Claude's output from the start of the turn cannot
  rebuild work an earlier turn started, and it sends every old update again. The adapter saves its
  own state instead, so a change to that state is a new
  [format](../../apps/server/src/orchestration-v2/Adapters/ClaudeHandoff.ts). A test pins the fields.
- **Idle sessions move too.** One with background work rejoins as its last run, already ended, so
  late results still reach their cards.
- **Snoozed threads move too.** Recovery never continues a snoozed thread, so a turn left behind
  would stay cut off.
- **Several runs can listen.** A subagent's updates belong to the run that launched it, even after a
  later run starts. Each such run rejoins as a listener, and all of them subscribe before the session
  repeats its open updates. Subagents have their own thread rows, which recovery must leave alone.
- **Startup order.** The model check and `/mcp` open only after handoffs finish. A rejoin that waits
  for either one deadlocks until its deadline.
- **Tool calls.** Closing the routes fails a running T3 tool call, though it may have taken effect. A
  planned restart therefore holds new calls and waits briefly for running ones first. A session
  whose call outlasts that wait takes ordinary recovery.
- **Same settings, same permissions.** Launch settings are part of the host's identity, and the
  turn's saved permissions must match what the thread resolves to now. A mismatch stops Claude.
- **Stopping.** Claude and everything it starts live in a child of the host's own systemd scope, and
  the kernel ends that group at once. The host takes a scope only if it was created for its own
  launch. A matching name proves nothing: a T3 server that an agent starts runs inside that agent's
  scope. Without such a scope Claude is not hosted, and a restart interrupts it as before. Force
  stop kills only that child group, so the host holds the session until Claude is gone.
- **Older releases.** One without this handoff can't see a parked Claude and would start a second.
  A server that knows an older version comes next does not park.

The idle watcher does not move Claude sessions yet. It still waits for their turns and background work.
