"""Linux watcher tests. Only temporary files and in-process Unix sockets are used."""
from contextlib import ExitStack
from importlib.machinery import SourceFileLoader
from importlib.util import module_from_spec, spec_from_loader
import io
import json
import os
from pathlib import Path
import socket
import sqlite3
import struct
import subprocess
import tempfile
import threading
import time
import unittest
from unittest.mock import Mock, patch

loader = SourceFileLoader("watcher", str(Path(__file__).with_name("t3-restart-when-idle")))
watcher = module_from_spec(spec_from_loader(loader.name, loader))
loader.exec_module(watcher)
server_jobs, verify_restart = watcher.server_jobs, watcher.verify_restart

SCHEMA = """
CREATE TABLE orchestration_v2_projection_threads (thread_id, payload_json, deleted_at, archived_at);
CREATE TABLE orchestration_v2_projection_runs (run_id, status);
CREATE TABLE orchestration_v2_effect_outbox (status);
CREATE TABLE workflow_runs (status);
CREATE TABLE scheduled_task_webhook_pending (delivery_id);
INSERT INTO orchestration_v2_projection_runs VALUES ('r1','running'),('r2','completed'),('old','interrupted'),('next','queued');
"""
FREE = dict(allowed=True, moves=dict(codex=1, claudeAgent=2), waits={}, cuts=dict(antigravity=dict(running=0, continued=3)))
EFFECTS = "moving 2 Claude turns, 1 Codex turn; cutting and continuing 3 Antigravity turns"
OLD, NEW = "0.1.13-grant.37", "0.1.13-grant.38"


def refusal(*reasons, **fields):
    return dict(allowed=False, moves={}, waits=dict.fromkeys(reasons, 1), cuts={}, **fields)


class Server(threading.Thread):
    """Answers like restartReadiness.ts. Records what it was asked and whether a client committed."""

    def __init__(self, test, path):
        super().__init__(daemon=True)
        self.test, self.asked, self.commits, self.given_up = test, [], 0, 0
        self.answers = []
        self.answer = self.reserved = FREE
        self.before_ready = self.before_ack = lambda: None
        self.ack = b"requested\n"
        self.socket = socket.socket(socket.AF_UNIX)
        self.socket.bind(str(path))
        self.socket.listen()

    def run(self):
        while True:
            try:
                peer, _ = self.socket.accept()
            except OSError:
                return
            with peer, peer.makefile("rb") as lines:
                request = json.loads(lines.readline() or b"null")
                if request is None:
                    continue
                self.asked.append(request)
                if request["ask"] == "answer":
                    answer = self.answers.pop(0) if self.answers else self.answer
                    if answer is not None:
                        peer.sendall(json.dumps(answer).encode() + b"\n")
                    continue
                if self.reserved is None or not self.reserved["allowed"]:
                    if self.reserved:
                        peer.sendall(json.dumps(self.reserved).encode() + b"\n")
                    continue
                self.before_ready()
                peer.sendall(json.dumps({**self.reserved, "ready": ["r1", "r2"]}).encode() + b"\n")
                if lines.readline() != b"commit\n":
                    self.given_up += 1
                    continue
                self.commits += 1
                self.claimed = watcher.disposition(watcher.generation())
                self.before_ack()
                if self.ack:
                    peer.sendall(self.ack)

    @property
    def reservations(self):
        return sum(request["ask"] == "reserve" for request in self.asked)


class WatcherTest(unittest.TestCase):
    def setUp(self):
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        self.base = Path(self.stack.enter_context(tempfile.TemporaryDirectory()))
        self.data = self.base / "userdata"
        self.data.mkdir(mode=0o700)
        self.db = sqlite3.connect(self.data / "statev2.sqlite", isolation_level=None)
        self.addCleanup(self.db.close)
        self.db.executescript(SCHEMA)
        self.group = self.base / "app.slice/t3code.service"
        self.group.mkdir(parents=True)
        self.proc = self.base / "proc"
        self.proc.mkdir()
        (self.group / "cgroup.procs").touch()
        self.identity = ("a" * 32, str(os.getpid()), OLD, NEW)
        self.marker = self.base / "runtime/.restart-pending"
        self.command = self.base / "runtime/versions" / NEW / "t3"
        self.command.parent.mkdir(parents=True)
        self.command.touch()
        self.marker.write_text(NEW)
        self.stack.enter_context(patch.multiple(
            watcher, BASE=self.base, DATA=self.data, RT=self.base / "runtime", STATE=self.base / "state", PROC=self.proc,
            MARKER=self.marker, RESTARTING=self.base / "runtime/desktop-update-restart", staged_for=lambda: self.now))
        self.snapshot = self.mock("snapshot", side_effect=lambda: (self.identity, self.group))
        self.jobs = self.mock("server_jobs", return_value=({}, 0))
        self.verify = self.mock("verify_restart", side_effect=self.serve)
        self.preflight = self.mock("output", return_value=json.dumps(dict(status="ready", version=NEW, launcherProtocol=4)))
        self.log = self.stack.enter_context(patch("sys.stdout", new_callable=io.StringIO))
        self.stack.enter_context(patch.dict(os.environ, {watcher.ACT: "1"}))
        self.key = watcher.generation()
        self.now = 0
        self.restarts = []

    def mock(self, name, **options):
        return self.stack.enter_context(patch.object(watcher, name, **options))

    def serve(self, *_):
        """The new version runs."""
        self.marker.unlink(missing_ok=True)
        self.restarts.append(self.now)
        return True

    def listen(self):
        server = Server(self, self.data / f"restart-{os.getpid()}.sock")
        self.addCleanup(server.socket.close)
        # A blocked accept only ends with the socket shut down.
        self.addCleanup(server.socket.shutdown, socket.SHUT_RDWR)
        server.start()
        return server

    def follow(self, until=0, step=lambda: None):
        """Runs the checks from now on for some seconds."""
        end = self.now + until

        def pause(seconds):
            self.now += seconds
            step()
            if self.now > end:
                raise StopIteration

        try:
            watcher.follow(pause=pause)
        except StopIteration:
            pass
        said = self.log.getvalue()
        self.log.seek(0)
        self.log.truncate()
        return said

    def cli(self, *args):
        with patch("sys.argv", ["watcher", *args]):
            watcher.main()
        said = self.log.getvalue()
        self.log.seek(0)
        self.log.truncate()
        return said

    # Reporting

    def test_only_reports_unless_told_to_act(self):
        self.db.execute("DELETE FROM orchestration_v2_projection_runs")
        for told in (None, "", "0", "true"):
            with self.subTest(told=told), patch.dict(os.environ, {watcher.ACT: told or ""}):
                if told is None:
                    del os.environ[watcher.ACT]
                said = self.follow(3600)
                self.assertIn("Would restart into 0.1.13-grant.38 now: nothing is open.", said)
        server = self.listen()
        with patch.dict(os.environ, {watcher.ACT: "0"}):
            said = self.follow(3600)
        self.assertIn(f"Only reporting. Set {watcher.ACT}=1 to let it restart.", said)
        self.assertEqual(said.count(f"Would restart into {NEW} now: {EFFECTS}."), 1)
        self.assertEqual({request["ask"] for request in server.asked}, {"answer"})
        self.assertEqual(server.asked[0], dict(pid=os.getpid(), targetVersion=NEW, ask="answer"))
        self.assertEqual((self.restarts, watcher.disposition(self.key)), ([], None))

    def test_names_what_the_server_waits_for_in_plain_words(self):
        answer = refusal("a turn is starting", "an idle agent left a program running", left=[
            dict(agent="claude", threadId="thread:1", programs=["bash", "bench"]), dict(agent="codex", programs=["sleep"])])
        answer["waits"].update({"codex: a web search is running": 2, "claudeAgent: a T3 tool call is running": 1})
        answer["cuts"] = dict(antigravity=dict(running=2, continued=1))
        self.assertEqual(watcher.reasons_of(answer), [
            "a turn is starting", "Codex: a web search is running (2 turns)", "Claude: a T3 tool call is running (1 turn)",
            "an idle Claude left bash, bench running in thread thread:1", "an idle Codex left sleep running",
            "Antigravity: 2 turns can't move and would lose something that runs"])
        self.assertEqual(watcher.reasons_of(refusal("an idle agent left a program running")), ["an idle agent left a program running"])
        self.assertEqual(watcher.reasons_of(refusal()), ["the server gives no reason"])
        self.assertEqual(watcher.reasons_of(FREE), [])

    def test_says_what_it_waits_for_when_that_changes_and_after_two_hours(self):
        server = self.listen()
        server.answer = refusal("the server is handling a request")
        tool = lambda n: dict(allowed=False, moves={}, waits={"claudeAgent: a T3 tool call is running": n}, cuts={})
        server.answers = [tool(1), tool(2), tool(3)]
        said = self.follow(2 * 3600 - 60)
        self.assertIn("Waiting: Claude: a T3 tool call is running (1 turn)\nWaiting: the server is handling a request\n", said)
        self.assertNotIn("(2 turns)", said)
        self.assertNotIn("Still staged", said)
        said = self.follow(3600)
        self.assertEqual(said.count("Still staged"), 1)
        self.assertRegex(said, r"Still staged after 2 h 0 min\. It could have restarted at 0% of \d+ checks\. Mostly it waited for: "
                               r"the server is handling a request \(100%\)\. Now: Waiting: the server is handling a request\n")

    def test_reports_how_often_it_could_have_restarted(self):
        server = self.listen()
        with patch.dict(os.environ, {watcher.ACT: "0"}):
            server.answers = [refusal("a turn is starting"), FREE, FREE, FREE] * 100
            said = self.follow(2 * 3600)
        self.assertRegex(said, r"It could have restarted at 7\d% of 24\d checks\. Mostly it waited for: a turn is starting \(2\d%\)")

    def test_status_names_what_it_waits_for_and_changes_nothing(self):
        server = self.listen()
        self.now = 3 * 3600 + 120
        self.preflight.side_effect = lambda *args, **_: "T3_RESTART_ACT=1" if "Environment" in args else "active"
        server.answer = refusal("a turn is starting")
        self.assertEqual(self.cli(), "Automatic restart: active\nRunning 0.1.13-grant.37. 0.1.13-grant.38 was staged 3 h 2 min ago.\n"
                                     "Waiting for:\n- a turn is starting\n")
        server.answer = FREE
        self.assertIn(f"Nothing holds it back: {EFFECTS}.", self.cli())
        self.preflight.side_effect = None
        self.preflight.return_value = ""
        self.assertIn(f"The watcher only reports. Set {watcher.ACT}=1 in t3-restart-when-idle.service to let it restart.", self.cli())
        self.assertEqual(server.reservations, 0)
        self.assertFalse((self.base / "state").exists())

    # Reservations

    def test_restarts_with_the_first_reservation_and_checks_that_the_turns_went_on(self):
        server = self.listen()
        said = self.follow()
        self.assertEqual([request["ask"] for request in server.asked], ["answer", "reserve"])
        self.assertEqual((server.commits, server.claimed, self.restarts), (1, "attempted", [0]))
        self.assertIn(f"Requested the restart into {NEW}: {EFFECTS}.\nAll 2 moved turns went on.", said)

    def test_a_turn_that_did_not_go_on_is_reported(self):
        self.listen()
        self.db.execute("UPDATE orchestration_v2_projection_runs SET status='interrupted' WHERE run_id='r1'")
        self.assertIn("Could not confirm that every moved turn went on. Check recovery.", self.follow())
        (self.data / "statev2.sqlite").unlink()
        self.assertFalse(watcher.went_on(["r1"]))

    def test_a_refused_reservation_is_tried_again_after_thirty_seconds(self):
        server = self.listen()
        for refused in (refusal("the server is handling a request"), None):
            with self.subTest(refused=refused):
                server.asked.clear()
                server.reserved = refused
                said = self.follow(90)
                self.assertEqual(server.reservations, 4)
                self.assertEqual((server.commits, self.restarts, watcher.disposition(self.key)), (0, [], None))
                self.assertIn("Waiting: not reserved: the server is handling a request" if refused else
                              "Waiting: the server is handling another restart request or an installation", said)
        server.reserved = FREE
        self.follow()
        self.assertEqual(server.commits, 1)

    def test_what_the_server_cannot_see_is_checked_again_while_it_is_reserved(self):
        server = self.listen()

        def another_service():
            self.identity = ("b" * 32, *self.identity[1:])

        def restaged():
            self.marker.write_text(NEW)
            os.utime(self.marker, ns=(1, 1))

        def replaced():
            self.command.unlink()
            self.command.touch()

        def cloning():
            self.jobs.return_value = ({"git": 1}, 0)

        for change, reason in ((another_service, "the service or the update changed"), (restaged, "the service or the update changed"),
                               (replaced, "the staged version changed"), (cloning, "the server itself runs git"),
                               (lambda: watcher.record(watcher.generation(), "skipped"), "this update was already skipped")):
            with self.subTest(reason=reason):
                self.jobs.return_value = ({}, 0)
                server.given_up = 0
                server.before_ready = change
                self.assertIn(f"Waiting: {reason}", self.follow())
                # Its socket closes, and that gives the reservation up.
                deadline = time.monotonic() + 3
                while not server.given_up and time.monotonic() < deadline:
                    time.sleep(0.01)
                self.assertEqual((server.given_up, server.commits, self.restarts), (1, 0, []))

    def test_only_a_restart_that_never_happened_is_tried_again(self):
        server = self.listen()
        for ack in (b"declined\n", b"requested\n", b""):
            with self.subTest(ack=ack):
                server.ack, server.commits = ack, 0
                # The launcher refused, or never heard of it. The same server still runs.
                self.verify.side_effect = lambda *_: False
                said = self.follow()
                self.assertEqual((server.commits, watcher.disposition(self.key)), (1, None))
                self.assertIn("the server declined at the last check" if ack == b"declined\n" else "the same server still runs", said)
        self.verify.side_effect = RuntimeError
        said = self.follow(3600)
        self.assertEqual((server.commits, watcher.disposition(self.key)), (2, "attempted"))
        self.assertIn("No retry for this staging.\nWaiting: this update was attempted. Waiting for another one", said)

    def test_a_lost_acknowledgement_still_counts_as_the_restart(self):
        server = self.listen()
        server.ack = b""
        self.assertIn("The server did not confirm the request. Checking what happened.\nAll 2 moved turns went on.", self.follow())
        self.assertEqual((server.commits, self.restarts), (1, [0]))

    def test_recognizes_the_new_server_and_the_old_one(self):
        paused = []
        runtime = self.data / "server-runtime.json"
        runtime.write_text(json.dumps(dict(serverVersion=OLD, pid=os.getpid(), serviceManaged=True)))
        self.assertFalse(verify_restart(self.identity, paused.append))
        # The launcher acts within 15 s, and stops a server within 20.
        self.assertGreaterEqual(sum(paused), 60)
        old, self.identity = self.identity, ("b" * 32, *self.identity[1:])
        with self.assertRaises(RuntimeError):
            verify_restart(old, lambda _: None)
        (self.proc / "77").mkdir()
        (self.proc / "77/exe").symlink_to(self.command)
        runtime.write_text(json.dumps(dict(serverVersion=NEW, pid=77, serviceManaged=True)))
        with self.assertRaises(RuntimeError):
            verify_restart(old, lambda _: None)
        self.marker.unlink()
        self.assertTrue(verify_restart(old, lambda _: None))

    def test_preflight_runs_once_for_each_staged_file(self):
        server = self.listen()
        server.answer = refusal("a turn is starting")
        self.follow(300)
        self.assertEqual(self.preflight.call_count, 1)
        self.preflight.return_value = json.dumps(dict(status="blocked", version=NEW, launcherProtocol=4))
        server.answer = FREE
        said = self.follow(60)
        self.assertIn("Waiting: the staged version is not ready for this launcher", said)
        self.assertEqual((server.reservations, self.restarts), (0, []))

    def test_peer_must_be_this_server_of_this_user(self):
        server = self.listen()
        for creds in ((os.getpid() + 1, os.getuid(), 0), (os.getpid(), os.getuid() + 1, 0)):
            with self.subTest(creds=creds), patch.object(watcher.struct, "unpack", return_value=creds):
                self.assertIn("Waiting: unexpected restart socket owner", self.follow())
        self.assertEqual(server.asked, [])
        self.data.chmod(0o755)
        self.assertIsNone(watcher.guard_socket(os.getpid()))

    # Server jobs

    def process(self, pid, exe, *args, terminal=0, name="name"):
        proc = self.proc / str(pid)
        proc.mkdir()
        (proc / "comm").write_text(name + "\n")
        (proc / "stat").write_text(f"{pid} (a) b) S 1 1 1 {terminal} 0")
        (proc / "cmdline").write_text("\0".join(["argv0", *args, ""]))
        (proc / "exe").symlink_to(exe)
        with (self.group / "cgroup.procs").open("a") as members:
            members.write(f"{pid}\n")

    def test_finds_what_the_server_itself_runs(self):
        runtime = self.base / "runtime/versions" / OLD
        self.process(1, runtime / "t3", "serve")
        self.process(10, f"{runtime}/t3 (deleted)", "__process-launcher")
        self.process(2, f"{runtime}/resource-monitor/linux-x64/t3-resource-monitor (deleted)")
        self.process(3, "/usr/bin/dash", "-c", "script", "t3-claude", "/repo")
        self.process(4, "/usr/bin/node", str(self.base / "tools/agent-device/1/daemon.js"))
        self.process(5, "/usr/bin/bash", terminal=34816)
        with (self.group / "cgroup.procs").open("a") as members:
            members.write("99\n")  # It just ended.
        self.assertEqual(watcher.jobs_now(self.group, OLD), ({}, 1))
        self.process(6, "/usr/bin/git", "clone", "url")
        self.process(7, "/usr/bin/git", "fetch")
        nested = self.group / "nested"
        nested.mkdir()
        self.process(8, "/usr/bin/node", "/work/tools/build.js")
        (nested / "cgroup.procs").write_text("8\n")
        jobs, _ = watcher.jobs_now(self.group, OLD)
        self.assertEqual(watcher.counted(jobs), "2 git, node")
        # Another user's program can't be looked at.
        self.process(9, "/usr/bin/sudo", name="sudo")
        real = Path.readlink
        with patch.object(Path, "readlink", lambda path: (_ for _ in ()).throw(PermissionError()) if path == self.proc / "9/exe" else real(path)):
            self.assertIn("sudo", watcher.jobs_now(self.group, OLD)[0])

    def test_only_a_job_that_outlasts_the_patience_counts(self):
        clock = [0.0]
        for lasts, counts in ((0, False), (1, False), (4.5, False), (60, True)):
            with self.subTest(lasts=lasts):
                clock[0] = 0.0
                fake = Mock(monotonic=lambda: clock[0], sleep=lambda s: clock.__setitem__(0, clock[0] + s))
                running = lambda *_: ({"git": 1} if clock[0] < lasts else {}, 0)
                with patch.multiple(watcher, time=fake, jobs_now=running):
                    self.assertEqual(bool(server_jobs(self.group, OLD, 5)[0]), counts)
                self.assertLess(clock[0], 5.3)

    def test_a_job_of_the_server_holds_the_update_back(self):
        server = self.listen()
        self.jobs.return_value = ({"git": 2, "codex": 1}, 0)
        self.assertIn("Waiting: the server itself runs codex, 2 git\n", self.follow(60))
        self.assertEqual(server.reservations, 0)
        self.jobs.return_value = ({}, 1)  # The server judges terminals.
        self.follow()
        self.assertEqual(server.commits, 1)

    # Restart markers

    def test_removes_the_marker_of_a_restart_that_never_happened_but_no_other(self):
        self.listen()
        marker = watcher.RESTARTING
        marker.touch(mode=0o600)
        self.assertIn("Waiting: another restart is under way", self.follow())
        os.utime(marker, (0, 0))
        with patch.dict(os.environ, {watcher.ACT: "0"}):
            self.assertIn("the marker of a restart that never happened is in the way", self.follow())
        marker.write_text("something else")
        os.utime(marker, (0, 0))
        self.assertIn("Waiting: another restart is under way", self.follow())
        self.assertEqual((marker.exists(), self.restarts), (True, []))
        marker.write_text("")
        os.utime(marker, (0, 0))
        self.assertIn("Removed the marker of a restart that never happened.", self.follow())
        self.assertEqual((marker.exists(), len(self.restarts)), (False, 1))

    # A server that takes no questions

    def ordinary(self):
        return self.stack.enter_context(patch.object(
            watcher, "restart", side_effect=lambda identity: self.assertEqual("attempted", watcher.disposition(self.key))))

    def test_without_a_socket_it_waits_until_nothing_was_open_for_a_while(self):
        restart = self.ordinary()
        self.db.execute("INSERT INTO orchestration_v2_effect_outbox VALUES ('running')")

        def step():
            if self.now == 60:
                self.db.execute("DELETE FROM orchestration_v2_effect_outbox")
            self.db.execute("UPDATE orchestration_v2_projection_runs SET status=? WHERE run_id='r1'",
                            ("running" if self.now == 300 else "completed",))

        said = self.follow(3600, step)
        self.assertIn("queued server work", said)
        self.assertEqual(self.restarts, [330 + watcher.CALM * watcher.SAMPLE])
        restart.assert_called_once()

    def test_an_older_server_and_a_downgrade_are_never_asked(self):
        self.ordinary()
        server = self.listen()
        for current, target in (("0.1.13-grant.36", NEW), ("0.1.13-grant.39", NEW)):
            with self.subTest(current=current):
                self.identity = (*self.identity[:2], current, target)
                self.assertIn("Waiting: a running turn", self.follow(3600))
        self.assertEqual((server.asked, self.restarts), ([], []))

    def test_everything_open_counts_on_a_server_that_takes_no_questions(self):
        self.db.execute("UPDATE orchestration_v2_projection_runs SET status='completed' WHERE run_id='r1'")
        self.assertEqual(watcher.open_work(self.group), [])
        agents = self.group.parent / "app-t3code.slice/app-t3code-agents.slice"
        for scope, pids in (("owned.slice/t3code-claude-01234567.scope", "1"), ("owned.slice/t3code-claude-11234567.scope", "2"),
                            ("t3code-codex-01234567.scope/child", "3"), ("owned.slice/t3code-acp-01234567.scope", ""),
                            ("owned.slice/t3code-preview-browser-01234567.scope", "4")):
            (agents / scope).mkdir(parents=True)
            (agents / scope / "cgroup.procs").write_text(pids)
        self.assertEqual(watcher.open_work(self.group), ["open agents: 2 claude, codex"])
        for table, found in (("orchestration_v2_effect_outbox VALUES ('pending')", "queued server work"),
                             ("workflow_runs VALUES ('running')", "a workflow"), ("scheduled_task_webhook_pending VALUES (1)", "a webhook")):
            self.db.execute(f"INSERT INTO {table}")
            self.assertEqual(watcher.open_work(self.group)[-1], found)
        self.jobs.return_value = ({}, 1)
        self.assertIn("an open terminal", watcher.look(self.identity, self.group)[0])

    # Notices and holds

    def test_notice_rejects_unsendable_threads_without_locking_out_a_correction(self):
        self.db.executemany("INSERT INTO orchestration_v2_projection_threads VALUES (?,?,?,?)", [
            ("archived", "{}", None, "then"),
            ("deleted", "{}", "then", None),
            ("moving", '{"handoff":{"state":"departing"}}', None, None),
            ("moved", '{"handoff":{"state":"departed"}}', None, None),
            ("native", '{"creationSource":"provider","lineage":{"relationshipToParent":"subagent"}}', None, None),
            ("local", '{"creationSource":"mcp"}', None, None),
        ])
        for thread in ("absent", "archived", "deleted", "moving", "moved", "native"):
            with self.subTest(thread=thread), patch("sys.stderr", new_callable=io.StringIO):
                with self.assertRaises(SystemExit) as exc:
                    self.cli("--notify-thread", NEW, thread)
                self.assertEqual(2, exc.exception.code)
                self.assertIsNone(watcher.notification(self.key))
        self.cli("--notify-thread", NEW, "local")
        self.assertEqual("local", watcher.notification(self.key))

    def test_notice_follows_a_verified_activation_only(self):
        self.listen()
        thread = "thread:project:mcp%3A123:456"
        watcher.record(self.key, "notify", thread)
        with patch("subprocess.run") as send:
            send.side_effect = lambda *a, **kw: self.assertEqual([0], self.restarts)
            self.assertIn("Activation notice sent", self.follow())
            send.assert_called_once()
            args = send.call_args.args[0]
            self.assertEqual([self.command, "thread", "send", "--base-dir", self.base, "--json", thread], args[:-1])
            self.assertIn(NEW, args[-1])
            self.assertIn("No additional approval", args[-1])

    def test_same_version_replaced_and_consumed_during_restart_suppresses_notice(self):
        self.listen()
        for replace in (True, False):
            with self.subTest(replace=replace):
                self.marker.write_text(NEW)
                key = watcher.generation()
                watcher.record(key, "notify", "previous")

                def restage(*_):
                    new = self.marker.with_suffix(".new") if replace else self.marker
                    new.write_text(NEW)
                    if replace:
                        new.replace(self.marker)
                    return self.serve()

                self.verify.side_effect = restage
                with patch("subprocess.run") as send:
                    self.follow()
                    send.assert_not_called()
                self.assertEqual(watcher.disposition(key), "attempted")
        self.assertEqual(len(self.restarts), 2)

    def test_unavailable_staging_watch_suppresses_only_the_notice(self):
        self.listen()
        watcher.record(self.key, "notify", "waiting")
        with patch("ctypes.CDLL") as libc, patch("subprocess.run") as send:
            libc.return_value.inotify_init1.return_value = -1
            self.assertIn("notice suppressed", self.follow())
            self.assertEqual(self.restarts, [0])
            self.assertEqual(watcher.disposition(self.key), "attempted")
            send.assert_not_called()

    def test_ordinary_activation_with_unrelated_runtime_writes_delivers_notice(self):
        self.db.execute("UPDATE orchestration_v2_projection_runs SET status='completed'")
        self.ordinary().side_effect = lambda _: (self.base / "runtime/other").write_text("active")
        watcher.record(self.key, "notify", "waiting")
        with patch("subprocess.run") as send:
            self.follow(3600)
            send.assert_called_once()

    def test_cancel_or_restage_invalidates_notice(self):
        watcher.record(self.key, "notify", "waiting")
        with self.assertRaises(watcher.Cancel):
            watcher.record(self.key, "notify", "other")
        watcher.record(self.key, "skipped")
        watcher.record(self.key, "arm")
        self.assertIsNone(watcher.notification(self.key))
        watcher.record(self.key, "notify", "waiting")
        new = self.marker.with_suffix(".new")
        new.write_text(NEW)
        new.replace(self.marker)
        key = watcher.generation()
        self.assertNotEqual(self.key, key)
        self.assertIsNone(watcher.notification(key))
        with self.assertRaises(watcher.Cancel):
            watcher.record(key, "notify", "--help")

    def test_failed_activation_never_sends_or_retries(self):
        server = self.listen()
        watcher.record(self.key, "notify", "thread")
        self.verify.side_effect = RuntimeError("failed verification")
        with patch("subprocess.run") as send:
            self.follow(3600)
            send.assert_not_called()
        self.assertEqual((server.commits, watcher.disposition(self.key)), (1, "attempted"))

    def test_notice_timeout_leaves_the_update_claimed(self):
        self.listen()
        watcher.record(self.key, "notify", "thread")
        with patch("subprocess.run", side_effect=subprocess.TimeoutExpired("send", 30)) as send:
            self.assertIn("Activated, but follow-up failed", self.follow())
            send.assert_called_once()
        self.assertEqual("attempted", watcher.disposition(self.key))

    def test_cli_can_cancel_and_resume_but_cannot_rearm_an_attempt(self):
        server = self.listen()
        self.cli("--cancel")
        self.assertIn("Waiting: this update was skipped", self.follow(120))
        self.assertEqual(server.asked, [])
        self.assertIn("This update was skipped.", self.cli())
        self.cli("--arm")
        watcher.record(self.key, "attempted")
        with self.assertRaises(watcher.Cancel):
            self.cli("--arm")


if __name__ == "__main__":
    unittest.main()
