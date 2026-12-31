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
CREATE TABLE orchestration_v2_projection_runs (run_id, status, thread_id);
CREATE TABLE orchestration_events (sequence INTEGER PRIMARY KEY, aggregate_kind DEFAULT 'thread', stream_id, event_type);
CREATE TABLE orchestration_v2_effect_outbox (status);
CREATE TABLE workflow_runs (status);
CREATE TABLE scheduled_task_webhook_pending (delivery_id);
INSERT INTO orchestration_v2_projection_runs VALUES
    ('r1','running','t1'),('r2','completed','t2'),('old','interrupted','t3'),('next','queued','t1');
INSERT INTO orchestration_events (stream_id, event_type) VALUES
    ('t1','provider-session.attached'),('t1','run.background-work-cancelled'),('t2','provider-session.attached');
"""
FREE = dict(allowed=True, moves=dict(codex=1, claudeAgent=2), waits={}, cuts=dict(antigravity=dict(running=0, continued=3)))
EFFECTS = "2 Claude agents are not interrupted, 1 Codex agent is not interrupted, 3 Gemini agents are interrupted, then continued"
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
        # Retries wait by the wall clock.
        self.stack.enter_context(patch.object(watcher.time, "time", lambda: 1_800_000_000 + self.now))
        self.snapshot = self.mock("snapshot", side_effect=lambda: (self.identity, self.group))
        self.jobs = self.mock("server_jobs", return_value=({}, {}))
        self.verify = self.mock("verify_restart", side_effect=self.serve)
        # What systemd says about the watcher and T3, and the staged version about itself.
        self.unit = dict(path="active", environment=f"{watcher.ACT}=1", pid=0, starts=self.command)
        self.preflight = dict(status="ready", version=NEW, launcherProtocol=4)
        self.output = self.mock("output", side_effect=self.command_output)
        self.log = self.stack.enter_context(patch("sys.stdout", new_callable=io.StringIO))
        self.stack.enter_context(patch.dict(os.environ, {watcher.ACT: "1"}))
        self.key = watcher.generation()
        self.now = 0
        self.restarts = []

    def command_output(self, *args, **_):
        if args[0] != "systemctl":
            return json.dumps(self.preflight)
        return {"daemon-reload": "", "ActiveState": self.unit["path"], "ExecStart": f"{{ path={self.unit['starts']} ; argv[]=…",
                "Environment,MainPID": f"Environment={self.unit['environment']}\nMainPID={self.unit['pid']}"}[
                    next(arg for arg in args if arg in ("daemon-reload", "ActiveState", "ExecStart", "Environment,MainPID"))]

    def preflights(self):
        return sum(call.args[0] == self.command for call in self.output.call_args_list)

    def mock(self, name, **options):
        return self.stack.enter_context(patch.object(watcher, name, **options))

    def serve(self, *_):
        """The new version runs and has taken over every session."""
        self.marker.unlink(missing_ok=True)
        self.restarts.append(self.now)
        self.db.execute("INSERT INTO orchestration_events (stream_id, event_type) SELECT thread_id, 'provider-session.attached' FROM orchestration_v2_projection_runs")
        return os.getpid()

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
            watcher.follow(pause=pause, clock=lambda: self.now)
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
        self.assertIn("Automatic restart: off, only reporting what it would do\n", said)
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
            "an agent is about to start", "2 Codex agents are searching the web", "1 Claude agent is using a T3 tool",
            "a finished Claude agent left bash, bench running in thread thread:1", "a finished Codex agent left sleep running",
            "2 Gemini agents are in the middle of something that a restart would interrupt"])
        self.assertEqual(watcher.reasons_of(refusal("an idle agent left a program running")), ["a finished agent left a program running"])
        self.assertEqual(watcher.reasons_of(refusal()), ["the server gives no reason"])
        self.assertEqual(watcher.reasons_of(FREE), [])

    def test_says_what_it_waits_for_only_when_that_changes(self):
        server = self.listen()
        server.answer = refusal("the server is handling a request")
        cuts = lambda n: dict(allowed=False, moves={}, waits={}, cuts=dict(antigravity=dict(running=n, continued=0)))
        server.answers = [cuts(1), cuts(2), cuts(1)]
        said = self.follow(3600)
        self.assertEqual(said.count("Waiting: "), 2)
        self.assertIn("Waiting: 1 Gemini agent is in the middle of something that a restart would interrupt\n"
                      "Waiting: the server is handling a request\n", said)
        with patch.dict(os.environ, {watcher.ACT: "0"}):
            moves = lambda **moves: dict(allowed=True, moves=moves, waits={}, cuts={})
            server.answers = [moves(codex=1), moves(codex=2), moves(codex=2, claudeAgent=1), moves()] * 10
            self.assertEqual(self.follow(39 * 30 - 1).count("Would restart"), 1)

    def test_sums_up_after_two_hours_and_counts_only_moments_when_it_could_restart(self):
        server = self.listen()
        server.answer = dict(allowed=False, moves={}, waits={"codex: a web search is running": 2}, cuts={})
        self.assertNotIn("Still staged", self.follow(2 * 3600 - 60))
        said = self.follow(3600)
        self.assertEqual(said.count("Still staged"), 1)
        self.assertIn("Still staged after 2 h 0 min. Mostly it waited for: 2 Codex agents are searching the web (100%). "
                      "Now: Waiting: 2 Codex agents are searching the web\n", said)
        with patch.dict(os.environ, {watcher.ACT: "0"}):
            server.answers = [refusal("a turn is starting"), FREE, FREE, FREE] * 100
            self.now = 0
            self.assertRegex(self.follow(2 * 3600), r"It could have restarted at 7\d% of 24\d checks\. Mostly it waited for: an agent is about to start \(2\d%\)")
            # Without the server's word it takes five minutes of nothing open. Those don't count.
            (self.data / f"restart-{os.getpid()}.sock").unlink()
            self.db.execute("DELETE FROM orchestration_v2_projection_runs")
            self.now = 0
            self.jobs.side_effect = lambda *_: ({"git": 1} if self.now % 600 == 0 else {}, {})
            self.assertRegex(self.follow(2 * 3600), r"It could have restarted at 4\d% of 24\d checks\. Mostly it waited for: the server itself runs git \(5%\)")

    def test_status_says_whether_it_may_act_also_with_nothing_staged(self):
        self.marker.unlink()
        reports = "Automatic restart: off, only reporting what it would do\nNo update is staged.\n"
        self.assertEqual(self.cli(), "Automatic restart: on\nNo update is staged.\n")
        self.unit["environment"] = "A=1"
        # What the shell of the reader has set doesn't matter.
        self.assertEqual(self.cli(), reports)
        self.unit["environment"] = f"{watcher.ACT}=1"
        # A changed unit only counts once the watcher runs with it.
        self.unit["pid"] = 7
        (self.proc / "7").mkdir()
        (self.proc / "7/environ").write_text("A=1\0B=2\0")
        self.assertEqual(self.cli(), reports)
        # A running one counts even if nothing would start it again.
        self.unit["path"] = "inactive"
        self.assertEqual(self.cli(), reports)
        self.unit["pid"] = 0
        self.assertEqual(self.cli(), "Automatic restart: off, the watcher is not enabled\nNo update is staged.\n")

    def test_status_names_what_it_waits_for_and_what_the_watcher_said_and_changes_nothing(self):
        server = self.listen()
        self.now = 3 * 3600 + 120
        os.environ["TZ"] = "UTC"
        time.tzset()
        self.addCleanup(time.tzset)
        self.stack.callback(os.environ.pop, "TZ", None)
        self.unit["pid"] = 7
        (self.proc / "7").mkdir()
        (self.proc / "7/environ").write_text(f"{watcher.ACT}=1\0")
        server.answer = refusal("a turn is starting", left=[dict(agent="claude", threadId=thread, programs=["bench"]) for thread in ("thread:a%3Ab", "gone")])
        self.db.execute("INSERT INTO orchestration_v2_projection_threads VALUES ('thread:a%3Ab','{\"title\":\"Tune the parser\"}',NULL,NULL)")
        waits = ("Automatic restart: on\nRunning 0.1.13-grant.37. 0.1.13-grant.38 was staged 3 h 2 min ago.\n"
                 "It waits for:\n- an agent is about to start\n- a finished Claude agent left bench running in “Tune the parser”\n- a finished Claude agent left bench running in thread gone\n")
        watcher.RESTARTING.touch(mode=0o600)
        os.utime(watcher.RESTARTING, (0, 0))
        self.assertEqual(self.cli(), waits.replace("- an agent", "- a file left by a restart that never happened is in the way\n- an agent"))
        self.assertTrue(watcher.RESTARTING.exists())
        self.assertFalse((self.base / "state").exists())
        watcher.RESTARTING.unlink()
        self.assertEqual(self.cli(), waits)
        (self.proc / "7/environ").write_text("")
        self.assertEqual(self.cli(), waits.replace("restart: on", f"restart: {watcher.REPORTS}").replace("It waits", "It would wait"))
        (self.proc / "7/environ").write_text(f"{watcher.ACT}=1\0")
        # A free moment is no promise: what the watcher itself ran into comes with it.
        server.answer, server.reserved = FREE, refusal("the server is handling a request")
        self.follow()
        self.assertIn(f"Right now nothing would be lost: {EFFECTS}.\nThe watcher, 15 Jan 11:02: Waiting: not reserved: the server is handling a request\n", self.cli())
        self.preflight["status"] = "blocked"
        self.command.write_text("replaced")
        self.follow()
        self.assertIn("Waiting: the staged version is not ready for this launcher\n", self.cli())
        # The watcher can be asking at the same moment.
        server.answers = [None]
        self.assertRegex(self.cli(), "ago\\.\nThe server is handling another restart request or an installation\\.\nThe watcher, ")
        # What it said about an earlier update says nothing about this one.
        self.now = 10
        with patch.object(watcher.time, "time", lambda: 1_800_100_000):
            self.assertNotIn("The watcher,", self.cli())

    # Reservations

    def test_restarts_with_the_first_reservation_and_checks_that_the_turns_went_on(self):
        server = self.listen()
        said = self.follow()
        self.assertEqual([request["ask"] for request in server.asked], ["answer", "reserve"])
        self.assertEqual((server.commits, server.claimed, self.restarts), (1, "attempted", [0]))
        self.assertIn(f"Requested the restart into {NEW}: {EFFECTS}.\nEvery moved turn went on (2).", said)

    def test_a_moved_turn_needs_proof_that_it_went_on(self):
        event = lambda thread, kind: self.db.execute("INSERT INTO orchestration_events (stream_id, event_type) VALUES (?,?)", (thread, kind))
        end = lambda: self.db.execute("UPDATE orchestration_v2_projection_runs SET status='interrupted' WHERE run_id='r1'")
        attach = lambda: [event(thread, "provider-session.attached") for thread in ("t1", "t2")]
        # r1 was active and r2 had ended, with work in the background.
        for after, expected in (
                (lambda: attach(), (set(), set())),
                (lambda: None, (set(), {"thread t1", "thread t2"})),
                (lambda: event("t1", "provider-session.attached"), (set(), {"thread t2"})),
                (lambda: (attach(), event("t2", "run.background-work-cancelled")), ({"thread t2"}, set())),
                (lambda: (attach(), end()), ({"thread t1"}, set()))):
            with self.subTest(expected=expected):
                moved = watcher.held_runs(["r1", "r2"])
                self.assertEqual(moved[2], {"r1"})
                after()
                self.assertEqual(watcher.check_moved(*moved), expected)
        # One that the records don't hold can't have been confirmed.
        self.assertEqual(watcher.check_moved(["r2", "gone"], 0, set())[1], {"run gone"})

    def test_waits_for_the_new_server_to_take_every_session_over_before_it_checks(self):
        self.listen()
        started = 4242

        def starting(*_):
            self.marker.unlink()
            return started

        def step():
            if self.now == 6:
                self.serve()
                with socket.socket(socket.AF_UNIX) as taken_over:
                    taken_over.bind(str(self.data / f"restart-{started}.sock"))

        self.verify.side_effect = starting
        self.assertIn("Every moved turn went on (2).", self.follow(120, step))

    def test_turns_that_did_not_go_on_are_named(self):
        self.listen()

        def lost(*_):
            self.serve()
            self.db.execute("DELETE FROM orchestration_events WHERE sequence > 3 AND stream_id='t2'")
            self.db.execute("UPDATE orchestration_v2_projection_runs SET status='failed' WHERE run_id='r1'")
            return 4242  # A server that never opens its socket.

        self.verify.side_effect = lost
        with patch.object(watcher.time, "sleep"):
            said = self.follow(120)
        self.assertIn("Not every moved turn went on: cut in thread t1; not confirmed in thread t2. Check these threads.", said)
        self.assertIn("No update is staged.\nThe watcher, 15 Jan 08:01: Not every moved turn went on", self.cli())

    def test_turns_are_not_confirmed_without_a_database(self):
        self.listen()

        def unreadable(*_):
            (self.data / "statev2.sqlite").unlink()
            self.marker.unlink()
            return os.getpid()

        self.verify.side_effect = unreadable
        watcher.record(self.key, "notify", "thread")
        with patch("subprocess.run") as send:
            self.assertIn("Not every moved turn went on: not confirmed in any thread, because the database can't be read. Check these threads.", self.follow())
            self.assertIn("were cut or not confirmed", send.call_args.args[0][-1])
        # The notice comes later, and is not what matters.
        self.assertIn("Not every moved turn went on", self.cli())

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
        with patch.object(watcher, "reserve", side_effect=ConnectionRefusedError):
            said = self.follow()
            self.assertIn("Waiting: the state of the update can't be read (ConnectionRefusedError)", said)
            self.assertNotIn("No retry", said)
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
            self.jobs.return_value = ({"git": 1}, {})

        for change, reason in ((another_service, "the service or the update changed"), (restaged, "the service or the update changed"),
                               (replaced, "the staged version changed"), (cloning, "the server itself runs git"),
                               (lambda: watcher.record(watcher.generation(), "skipped"), "this update was already skipped")):
            with self.subTest(reason=reason):
                self.jobs.return_value = ({}, {})
                server.given_up = 0
                server.before_ready = change
                self.assertIn(f"Waiting: {reason}", self.follow())
                # Its socket closes, and that gives the reservation up.
                deadline = time.monotonic() + 3
                while not server.given_up and time.monotonic() < deadline:
                    time.sleep(0.01)
                self.assertEqual((server.given_up, server.commits, self.restarts), (1, 0, []))

    def test_a_skip_and_resume_at_the_last_moment_also_stops_the_request(self):
        def again():
            watcher.record(self.key, "skipped")
            watcher.record(self.key, "arm")

        server = self.listen()
        server.before_ready = again
        self.assertIn("Waiting: this update was skipped and resumed meanwhile\n", self.follow())
        self.assertEqual((server.commits, watcher.disposition(self.key)), (0, None))
        self.assertIsNone(watcher.ended(self.key))

    def test_a_declined_request_is_tried_again_at_the_next_check(self):
        server = self.listen()
        server.ack = b"declined\n"
        self.assertIn("Waiting: the server declined at the last check", self.follow(90))
        self.assertEqual((server.commits, watcher.disposition(self.key), self.verify.call_count), (4, None, 0))

    def test_a_request_that_leads_nowhere_waits_ten_minutes_and_stops_after_three(self):
        server = self.listen()
        # The launcher refused, or never heard of it. The same server still runs, and held every agent meanwhile.
        self.verify.side_effect = lambda *_: None
        for ack, tried in ((b"requested\n", 1), (b"", 2), (b"requested\n", 3)):
            server.ack = ack
            said = self.follow(540)
            self.assertEqual((server.commits, watcher.disposition(self.key)), (tried, None))
            self.assertIn("Waiting: the same server still runs, so nothing was restarted\n", said)
            self.assertIn("Waiting: the last request led to no restart. The next one can come in 10 min\n" if tried < 3 else
                          "\n3 requests in a row led to no restart, so this update is not tried again. Check the service", said)
            if tried < 3:
                self.assertIn("The last request led to no restart. The next one can come in 1 min.\nRight now nothing would be lost", self.cli())
            self.now += 60
        asked = len(server.asked)
        self.assertEqual(self.follow(24 * 3600).count("3 requests in a row"), 1)
        # It neither asks nor sums up any more.
        self.assertEqual((server.commits, len(server.asked)), (3, asked))
        self.assertIn("3 requests in a row led to no restart, so this update is not tried again. "
                      "Check the service, then run this with --arm.\nThe watcher, ", self.cli())
        watcher.tell("something ordinary")
        self.assertIn(": 3 requests in a row", self.cli())
        self.cli("--arm")
        self.assertNotIn("3 requests in a row", self.cli())
        self.follow()
        self.assertEqual(server.commits, 4)
        # Another staging starts anew.
        watcher.write("tries", f"{self.key}\n3\n0\n")
        self.marker.write_text(NEW)
        os.utime(self.marker, ns=(1, 1))
        self.follow()
        self.assertEqual(server.commits, 5)

    def test_an_unclear_restart_is_never_tried_again(self):
        server = self.listen()
        self.verify.side_effect = RuntimeError
        said = self.follow(24 * 3600)
        self.assertEqual((server.commits, watcher.disposition(self.key)), (1, "attempted"))
        self.assertIn(f"Restart or verification failed (RuntimeError). {watcher.DONE['attempted']}\n{watcher.DONE['attempted']}\n", said)
        # The plain line doesn't replace the one that says what went wrong.
        self.assertIn(f"\n{watcher.DONE['attempted']}\nThe watcher, 15 Jan 09:00: Restart or verification failed", self.cli())

    def test_gives_up_before_the_claim_if_too_little_of_the_reservation_is_left(self):
        server = self.listen()
        clock = [0.0]
        for took, commits in ((5.5, 1), (6.5, 0)):
            with self.subTest(took=took), patch.object(watcher.time, "monotonic", lambda: clock[0]):
                server.commits = server.given_up = 0
                self.verify.side_effect = RuntimeError if commits else None
                server.before_ready = lambda: clock.__setitem__(0, clock[0] + took)
                said = self.follow()
                self.assertEqual((server.commits, watcher.disposition(self.key)), (commits, "attempted" if commits else None))
                if commits:
                    (self.base / "state/last").unlink()
                else:
                    self.assertIn("Waiting: checking everything again took too long for one reservation", said)

    def test_a_lost_acknowledgement_still_counts_as_the_restart(self):
        server = self.listen()
        server.ack = b""
        self.assertIn("The server did not confirm the request. Checking what happened.\nEvery moved turn went on (2).", self.follow())
        self.assertEqual((server.commits, self.restarts), (1, [0]))

    def test_recognizes_the_new_server_and_the_old_one(self):
        paused = []
        runtime = self.data / "server-runtime.json"
        runtime.write_text(json.dumps(dict(serverVersion=OLD, pid=os.getpid(), serviceManaged=True)))
        self.assertIsNone(verify_restart(self.identity, paused.append))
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
        self.assertEqual(verify_restart(old, lambda _: None), 77)

    def starting_child(self):
        self.marker.unlink()
        self.snapshot.side_effect = watcher.Cancel
        self.output.side_effect = lambda *_: "76"
        launcher = self.proc / "76/task/76"
        launcher.mkdir(parents=True)
        (launcher / "children").write_text("77 ")
        (self.proc / "77").mkdir()
        (self.proc / "77/exe").symlink_to(self.command)
        return launcher / "children"

    def test_verifies_a_long_replay_despite_a_transient_systemd_timeout(self):
        self.starting_child()

        def launcher(*_):
            if self.now == 600:
                raise subprocess.TimeoutExpired("systemctl", 8)
            return "76"

        self.output.side_effect = launcher

        def replay(seconds):
            self.now += seconds
            if self.now == 1800:
                (self.data / "server-runtime.json").write_text(
                    json.dumps(dict(serverVersion=NEW, pid=77, serviceManaged=True)))
            self.assertLessEqual(self.now, 1800)

        self.assertEqual(verify_restart(self.identity, replay), 77)
        self.assertIn("still starting", self.log.getvalue())
        self.assertIn("Will check again", self.log.getvalue())

    def test_stops_verifying_a_dead_or_replaced_server(self):
        children = self.starting_child()
        (self.proc / "78").mkdir()
        (self.proc / "78/exe").symlink_to(self.command)
        for state in ("exited", "replaced", "stopped"):
            with self.subTest(state=state):
                self.now = 0
                children.write_text("77 ")
                self.output.side_effect = lambda *_: "76"

                def stop(seconds):
                    self.now += seconds
                    if self.now == 200:
                        if state == "stopped":
                            self.output.side_effect = lambda *_: "0"
                        else:
                            children.write_text("78 " if state == "replaced" else "")
                    self.assertLessEqual(self.now, 240)

                with self.assertRaises(RuntimeError):
                    verify_restart(self.identity, stop)

    def test_verification_alone_gives_up_on_an_unresponsive_server(self):
        self.starting_child()

        def stuck(seconds):
            self.now += seconds
            self.assertLessEqual(self.now, watcher.LONG_WAIT)

        with patch.object(watcher, "LONG_WAIT", 300), self.assertRaises(RuntimeError):
            verify_restart(self.identity, stuck)
        self.assertEqual(self.now, 300)
        self.assertEqual(self.restarts, [])

    def test_preflight_runs_once_for_each_staged_file(self):
        server = self.listen()
        server.answer = refusal("a turn is starting")
        self.follow(300)
        self.assertEqual(self.preflights(), 1)
        self.preflight["status"] = "blocked"
        self.command.write_text("another build")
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

    def process(self, pid, exe, *args, terminal=0, name="name", argv0="argv0"):
        proc = self.proc / str(pid)
        proc.mkdir()
        (proc / "comm").write_text(name + "\n")
        (proc / "stat").write_text(f"{pid} (a) b) S 1 1 1 {terminal} 0")
        (proc / "cmdline").write_text("\0".join([argv0, *args, ""]))
        (proc / "exe").symlink_to(exe)
        with (self.group / "cgroup.procs").open("a") as members:
            members.write(f"{pid}\n")

    def test_finds_what_the_server_itself_runs(self):
        runtime = self.base / "runtime/versions" / OLD
        self.process(1, runtime / "t3", "serve")
        self.process(10, f"{runtime}/t3 (deleted)", "__process-launcher")
        self.process(2, f"{runtime}/resource-monitor/linux-x64/t3-resource-monitor (deleted)")
        self.process(3, "/usr/bin/dash", "-c", "script", "t3-claude", "/repo", argv0="/bin/sh")
        self.process(4, "/usr/bin/node", str(self.base / "tools/agent-device/1/daemon.js"))
        hub = str(self.base / "tools/expo-device-hub/1/node_modules/expo-device-hub/dist/server/cli.mjs")
        self.process(17, "/usr/bin/node", hub, "--port", "1234")
        preload = ("--import", "data:text/javascript,import%20childProcess")
        self.process(14, "/usr/bin/node", *preload, hub, "--port", "1234")
        self.process(5, "/usr/bin/bash", terminal=34816)
        with (self.group / "cgroup.procs").open("a") as members:
            members.write("99\n")  # It just ended.
        self.assertEqual(watcher.jobs_now(self.group, OLD), ({}, {"terminal": 1, "device tool": 3}))
        self.process(15, "/usr/bin/node", *preload, "/repo/bench.mjs", hub)
        self.process(16, "/usr/bin/node", "bench.mjs", "--entry", hub)
        self.process(6, "/usr/bin/git", "clone", "url")
        self.process(7, "/usr/bin/git", "fetch")
        nested = self.group / "nested"
        nested.mkdir()
        self.process(8, "/usr/bin/node", "/work/tools/build.js")
        (nested / "cgroup.procs").write_text("8\n")
        # Only T3's device tools are its own, not whatever else is kept beside them.
        self.process(13, "/usr/bin/node", str(self.base / "tools/other/run.js"))
        # Naming the wrapper doesn't make a program one.
        self.process(11, "/work/bench", "--compare", "t3-claude")
        self.process(12, "/usr/bin/dash", "bench.sh", "all", "t3-claude", argv0="/bin/sh")
        jobs, _ = watcher.jobs_now(self.group, OLD)
        self.assertEqual(watcher.counted(jobs), "bench, dash, 2 git, 4 node")
        # Another user's program can't be looked at.
        self.process(9, "/usr/bin/sudo", name="sudo")
        for name, hidden in (("readlink", "exe"), ("read_text", "comm")):
            def refuse(path, *args, real=getattr(Path, name), hidden=hidden, **options):
                if path == self.proc / "9" / hidden:
                    raise PermissionError
                return real(path, *args, **options)

            with patch.object(Path, name, refuse):
                self.assertIn("unknown" if hidden == "comm" else "sudo", watcher.jobs_now(self.group, OLD)[0])

    def test_only_a_job_that_outlasts_the_patience_counts(self):
        clock = [0.0]
        for lasts, counts in ((0, False), (1, False), (4.5, False), (60, True)):
            with self.subTest(lasts=lasts):
                clock[0] = 0.0
                fake = Mock(monotonic=lambda: clock[0], sleep=lambda s: clock.__setitem__(0, clock[0] + s))
                running = lambda *_: ({"git": 1} if clock[0] < lasts else {}, {})
                with patch.multiple(watcher, time=fake, jobs_now=running):
                    self.assertEqual(bool(server_jobs(self.group, OLD, 5)[0]), counts)
                self.assertLess(clock[0], 5.3)

    def test_a_job_of_the_server_holds_the_update_back(self):
        server = self.listen()
        self.jobs.return_value = ({"git": 2, "codex": 1}, {})
        self.assertIn("Waiting: the server itself runs codex, 2 git\n", self.follow(60))
        self.assertEqual(server.reservations, 0)
        self.jobs.return_value = ({}, {"terminal": 1, "device tool": 2})  # The server answers for these.
        self.follow()
        self.assertEqual(server.commits, 1)

    # Restart markers

    def test_removes_the_marker_of_a_restart_that_never_happened_but_no_other(self):
        self.listen()
        marker = watcher.RESTARTING
        marker.touch(mode=0o600)
        os.utime(marker, (watcher.time.time() - 59,) * 2)
        self.assertIn("Waiting: another restart is under way", self.follow())
        os.utime(marker, (0, 0))
        with patch.dict(os.environ, {watcher.ACT: "0"}):
            self.assertIn("a file left by a restart that never happened is in the way", self.follow())
        marker.write_text("something else")
        os.utime(marker, (0, 0))
        self.assertIn("Waiting: another restart is under way", self.follow())
        self.assertEqual((marker.exists(), self.restarts), (True, []))
        marker.write_text("")
        os.utime(marker, (0, 0))
        self.assertIn("Removed the marker of a restart that never happened.", self.follow())
        self.assertEqual((marker.exists(), len(self.restarts)), (False, 1))

    # A server that can't tell what a restart would interrupt

    def ordinary(self):
        """Nothing is open but what a test opens."""
        self.db.execute("UPDATE orchestration_v2_projection_runs SET status='completed'")
        return self.stack.enter_context(patch.object(
            watcher, "restart", side_effect=lambda identity: self.assertEqual("attempted", watcher.disposition(self.key))))

    def test_without_a_socket_it_waits_until_nothing_was_open_for_five_minutes(self):
        restart = self.ordinary()
        self.db.execute("INSERT INTO orchestration_v2_effect_outbox VALUES ('running')")

        def step():
            if self.now == 60:
                self.db.execute("DELETE FROM orchestration_v2_effect_outbox")
            self.db.execute("UPDATE orchestration_v2_projection_runs SET status=? WHERE run_id='r1'",
                            ("running" if self.now == 300 else "completed",))

        said = self.follow(3600, step)
        self.assertIn("Waiting: unfinished work of T3 itself\nEverything is closed. It has to stay closed for 5 min.\nWaiting: an agent at work\n", said)
        self.assertEqual(self.restarts, [330 + 300])
        restart.assert_called_once()

    def test_the_five_minutes_start_again_whenever_something_could_have_been_open(self):
        def another_server():
            self.identity = ("b" * 32, *self.identity[1:])

        def restaged():
            self.marker.write_text(NEW)
            os.utime(self.marker, ns=(1, 1))
            self.key = watcher.generation()

        def slow():
            self.now += 120

        def unreadable():
            self.snapshot.side_effect = [OSError(), *[(self.identity, self.group)] * 100]

        def skipped():
            watcher.record(self.key, "skipped")

        def armed_again():
            watcher.record(self.key, "skipped")
            watcher.record(self.key, "arm")

        self.ordinary()
        for change, restarts in ((skipped, 300 + 300), (armed_again, 240 + 300), (another_server, 240 + 300), (restaged, 240 + 300), (slow, 240 + 120 + 300), (unreadable, 270 + 300)):
            with self.subTest(change=change.__name__):
                self.marker.write_text(NEW)
                self.key = watcher.generation()
                self.now, self.restarts = 0, []
                def step():
                    if self.now == 240:
                        change()
                    # Nobody looked meanwhile, and nothing says that all stayed closed.
                    if self.now == 300 and change is skipped:
                        watcher.record(self.key, "arm")

                self.follow(3600, step)
                self.assertEqual(self.restarts, [restarts])
                self.snapshot.side_effect = lambda: (self.identity, self.group)

    def test_looks_once_more_before_it_stops_a_server_that_cannot_tell(self):
        restart = self.ordinary()
        real, looks = watcher.look, []

        def last_look(change):
            def look(*args):
                found = real(*args)
                # The second one of a check is the last look.
                looks.append(self.now)
                if looks.count(self.now) == 2:
                    self.assertIn("ExecStart", [arg for call in self.output.call_args_list for arg in call.args])
                    change()
                    return real(*args)
                return found
            return look

        def opened():
            self.jobs.return_value = ({}, {"terminal": 1})

        def replaced():
            self.command.write_text(str(self.now))

        def another_server():
            self.identity = ("b" * 32, *self.identity[1:])

        def another_unit():
            self.unit["starts"] = "/usr/bin/other"

        for change, reason in ((opened, "something was opened at the last moment"), (replaced, "the staged version changed"),
                               (another_server, "the service or the update changed"), (another_unit, "systemd would not start the staged version")):
            with self.subTest(change=change.__name__):
                self.now += 10_000
                self.jobs.return_value = ({}, {})
                # Nothing slow comes after the last look, so systemd is asked before it.
                if change is another_unit:
                    change()
                with patch.object(watcher, "look", last_look(change)):
                    self.assertIn(f"Waiting: {reason}\n", self.follow(330))
        restart.assert_not_called()
        self.assertIsNone(watcher.disposition(self.key))

    def test_some_servers_are_never_asked(self):
        self.ordinary()
        self.db.execute("UPDATE orchestration_v2_projection_runs SET status='waiting' WHERE run_id='r1'")
        server = self.listen()
        # One that can lose requests, a downgrade, and one that isn't this fork's.
        for current in ("0.1.13-grant.36", "0.1.13-grant.39", "0.1.14", "0.1.14-nightly.20261223"):
            with self.subTest(current=current):
                self.identity = (*self.identity[:2], current, NEW)
                self.assertIn("Waiting: an agent at work", self.follow(3600))
        self.assertEqual((server.asked, self.restarts), ([], []))
        self.assertIn("This server can't tell what a restart would interrupt, so everything has to be closed first:\n- an agent at work\n", self.cli())
        self.db.execute("DELETE FROM orchestration_v2_projection_runs")
        self.assertIn("Everything is closed. It has to stay closed for 5 min.\n", self.cli())

    def test_everything_open_counts_on_a_server_that_cannot_tell(self):
        self.ordinary()
        self.assertEqual(watcher.open_work(self.group), [])
        agents = self.group.parent / "app-t3code.slice/app-t3code-agents.slice"
        for scope, pids in (("owned.slice/t3code-claude-01234567.scope", "1"), ("owned.slice/t3code-claude-11234567.scope", "2"),
                            ("t3code-codex-01234567.scope/child", "3"), ("owned.slice/t3code-acp-01234567.scope", ""),
                            ("owned.slice/t3code-preview-browser-01234567.scope", "4")):
            (agents / scope).mkdir(parents=True)
            (agents / scope / "cgroup.procs").write_text(pids)
        self.assertEqual(watcher.open_work(self.group), ["2 open Claude sessions", "1 open Codex session"])
        for table, found in (("orchestration_v2_effect_outbox VALUES ('pending')", "unfinished work of T3 itself"),
                             ("workflow_runs VALUES ('running')", "a workflow"), ("scheduled_task_webhook_pending VALUES (1)", "a webhook")):
            self.db.execute(f"INSERT INTO {table}")
            self.assertEqual(watcher.open_work(self.group)[-1], found)
        self.jobs.return_value = ({}, {"terminal": 1, "device tool": 2})
        self.assertEqual(watcher.look(self.identity, self.group)[0][:2], ["2 open device tools", "1 open terminal"])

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
        self.assertEqual(self.cli("--notify-thread", NEW, "local"),
                         f"Activation notice armed for this staging of {NEW}.\nAutomatic restart: on, but the watcher is not running\n")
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

    def test_ordinary_activation_with_unrelated_runtime_writes_delivers_notice(self):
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
            self.assertIn("The new version runs, but the notice may not have been sent (TimeoutExpired).", self.follow())
            send.assert_called_once()
        self.assertEqual("attempted", watcher.disposition(self.key))

    def test_cli_can_cancel_and_resume_but_cannot_rearm_an_attempt(self):
        server = self.listen()
        self.cli("--cancel")
        self.assertIn(watcher.DONE["skipped"], self.follow(120))
        self.assertEqual(server.asked, [])
        self.assertIn(watcher.DONE["skipped"], self.cli())
        self.unit["environment"] = "A=1"
        self.assertEqual(self.cli("--arm"), f"This update is no longer held back.\nAutomatic restart: {watcher.REPORTS}, but the watcher is not running\n")
        watcher.record(self.key, "attempted", armed=watcher.read("armed"))
        with self.assertRaises(watcher.Cancel):
            self.cli("--arm")


if __name__ == "__main__":
    unittest.main()
