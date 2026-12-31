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
   If a restore runs out of space, the launcher keeps the rollback pending and retries in process.
   Hold the serving and server ownership locks through the wait so a reconnect cannot write to
   the database about to be replaced. If a different server already owns the home on recovery,
   mark the old snapshot as superseded before moving it aside for manual recovery. Use an
   existing backup entry because there may be no free inodes. A crash before the parent
   directory sync can undo the move, and the other server may be gone by the next start.
   If the volume refuses the marker change, still try the move. Neither operation needs
   the full startup margin.
   Exiting on a full disk could exhaust the service manager’s restart limit.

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
- Never auto-continue a turn that is archived, snoozed, user-stopped, or waiting on a blocking user
  action (approval, question, or secret). A settled thread continues like any other.

### Live Codex turns on Linux

With `T3CODE_DURABLE_CODEX=1`, new locally authenticated Codex sessions run under a separate
host. Only a planned service restart or launcher update can leave that host running. A normal stop
or unexpected loss of the server closes the host. Existing stdio sessions cannot be converted in
place. The setting does not schedule an update or override an operator's idle checks.

On managed Linux hosts the [watcher](../../infra/t3-restart/t3-restart-when-idle) can also request
a handoff when both `T3CODE_DURABLE_CODEX=1` and `T3CODE_RESTART_READINESS=1` were loaded from
`service.env`. Only the serving process knows whether it can preserve every live turn and tool connection.
It must reserve every participating host and pause dispatches, terminal launches and settings
writes together. The same pause protects an explicit idle reservation. The server verifies
that no provider work has started even if there are no Codex turns eligible for handoff.
A refusal or abandonment before commit releases the reservations. After commit only the launcher
that owns this server can act on its time-limited request. The launcher checks systemd will start
the staged executable on exit. The watcher only verifies the result, since a delayed restart by
service name could stop a different server. Rejoining still depends on timely startup and compatible
configuration. Without a reservation the watcher waits until nothing is open at all.

Treat all threads sharing one Codex process as a single handoff. The host can keep the native
turns and MCP connections alive, but the outgoing server owns the callbacks and credentials.
Reserve the original runs before reconciliation, wait for launcher commit before claiming the host,
then bind fresh per-thread credentials and callbacks before opening command admission. Otherwise
a failed trial can steal the rollback server's session or a reply can reach a missing callback.

A native foreground command belongs to the surviving Codex process. Reattach to its
original item and process handle. If it finished during the outage, recover its result
from paged history. A single multi-day turn can exceed a socket frame. Settled transport
retries must carry their earlier turn IDs and remaining retry budget across updates.

A completed tool can bound the scan only when its completion is durable and the same native
turn confirms it. Waiting for all items to close at once can leave replay days behind. A
checkpoint can also advance once the items open at that completion are durably finished.
An older item can finish later and appear on an earlier page, so check the saved results
before skipping those pages. Account for every outstanding command even if the live stream
and the saved history disagree.

Each turn gets its own inactivity timeout when it starts rejoining. Reading history
pages and applying missed items renew it, so a long scan can finish while a stuck session times out.
Command admission stays closed for the whole replay. A tool call can wait for its own thread to
register and then for other threads to finish before `/mcp` answers. Give the relay the agents'
tool timeout at both steps. Already running hosts keep their original, shorter timeouts.

Never replay a tool call on transport failure. A busy tool relay, a pending provider control, native
child work, managed authentication or a disabled continuation preference can prevent handoff.
Those cases retain ordinary shutdown recovery. After a failed claim, T3 reconciles the affected
runs and preserves eligible questions as messages even if the old host might still be running.
If T3 cannot confirm that the host stopped, it skips automatic continuation for that session.
The next attempt to open it must confirm shutdown before starting a replacement. A pending question
or approval also blocks automatic continuation. An unclaimed host expires after ten minutes, even if
the server never returns. That is time to repair a failed update, because this path has no rollback.
A server that does start claims or retires every host at once.

#### Asking the server

The watcher lets the server decide, over the same private socket. `{"ask":"answer"}` pauses
nothing and returns what a restart would move, wait for and cut. `{"ask":"reserve"}` holds every
session at once if the [rule](../../apps/server/src/orchestration-v2/RestartAnswer.ts) allows the
restart, and names the turns it holds. Closing the socket releases them, and a commit checks
everything again. The older request, which names the turns itself, stays for the watcher before this one.
The watcher adds only what the server can't know about itself: what systemd runs and will start, and
programs that the server runs outside any thread, such as a clone.

Codex and Claude always have to move. Agents without a host of their own, such as Antigravity,
can't. Such a turn may be cut only if nothing it started is running and recovery continues it, so it
loses no more than its current step. Records alone can't prove that, so T3 also counts the programs
in the agent's scope. An Antigravity turn's own open question doesn't hold it back: the question
stays, and the answer starts the next turn. That is only safe if the answer comes next. So another
open question, a queued message, a subagent that works or whose result is not delivered, or a parent
or workflow that waits for the turn blocks. An agent without a scope of its own blocks the restart.
A command it starts after the last check, in the seconds before the server stops, is cut with it.
Freezing the scope would prevent that, but then the agent can't end cleanly.

A program that an idle agent left behind blocks the restart too, because it would end with the agent.
An MCP server is not such a program. T3 tells the two apart by stdin and stdout: agents talk to their
helpers over both and give no command a pipe on both. Only that one process is a helper, or the one it
hands its own pipes on to, as `npx` does. Everything else counts as a program, also what an MCP server
starts, because the opposite mistake would lose a job.

T3 tool calls get a moment to finish before a reservation, and new ones wait for its end. So do
terminal input, an open split paste, MCP app calls, MCP sign-ins and stops of a single task. All Codex
threads share one process, so one of them can hold back the rest.

A reservation also stops reading Codex and Claude, so what the commit was allowed for is what moves. If
it is given up, the server reads on, but not once its shutdown has begun: the tool endpoint closes
before the sessions are parked, so a tool call that is let go then would fail. Claude repeats its open
permission and hook requests only to a new server, so the host keeps them for the old one. A host from
`0.1.13-grant.36` drops them, so its session can't be reserved while it has work. A planned restart
without a reservation still moves it. A wake that a reservation refuses is not lost either. It waits
for the end, and is then decided anew. One that is queued behind a running turn moves along. Its
message keeps its ID, so the next server's request for the same wake finds the run that exists.

After a crash, or if the next server can't take the session over, a queued report is lost with the
session that held its output, and nothing starts to replace it. Sending it again would need its own
rules for stopped threads, delegated work, queued messages and further crashes. Instead, the note
about lost background work says that it may have finished. A report whose job isn't in that note is
lost without a word.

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
- **The next version.** One that can't take over a parked Claude would start a second. Each version's
  preflight reports the handoff numbers it accepts, and the installer saves them in `handoff.json`
  beside it. A server parks Claude only for a version that saved its own number.
