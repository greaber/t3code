"""Linux watcher tests. Only temporary files and in-process Unix sockets are used."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack, closing
from importlib.machinery import SourceFileLoader
from importlib.util import module_from_spec, spec_from_loader
import hashlib
import io
import json
import os
from pathlib import Path
import socket
import sqlite3
import struct
import subprocess
import tempfile
import unittest
from unittest.mock import patch

loader = SourceFileLoader("watcher", str(Path(__file__).with_name("t3-restart-when-idle")))
watcher = module_from_spec(spec_from_loader(loader.name, loader))
loader.exec_module(watcher)

# Only the columns read by the watcher. A named Codex instance can serve
# multiple app threads in one session.
SCHEMA = """
CREATE TABLE orchestration_v2_projection_threads (thread_id, payload_json, deleted_at, archived_at);
CREATE TABLE orchestration_v2_projection_runs
    (thread_id, run_id, provider_instance_id, provider_thread_id, status, requested_at, completed_at, payload_json);
CREATE TABLE orchestration_v2_projection_run_attempts
    (thread_id, run_id, attempt_id, root_node_id, provider_instance_id, provider_thread_id, status, payload_json);
CREATE TABLE orchestration_v2_projection_provider_threads
    (thread_id, provider_thread_id, provider_instance_id, driver, provider_session_id, status, payload_json);
CREATE TABLE orchestration_v2_projection_provider_sessions
    (provider_session_id, provider_instance_id, driver, status);
CREATE TABLE orchestration_v2_projection_provider_turns
    (thread_id, provider_thread_id, provider_turn_id, run_attempt_id, node_id, status, started_at, completed_at, payload_json);
CREATE TABLE orchestration_v2_projection_subagents
    (thread_id, run_id, child_thread_id, status, completion_delivery_state, updated_at,
     subagent_id, origin, driver, provider_instance_id, completed_at, payload_json);
CREATE TABLE orchestration_v2_projection_messages
    (thread_id, run_id, message_id, role, streaming, updated_at, payload_json);
CREATE TABLE orchestration_v2_projection_runtime_requests
    (runtime_request_id, thread_id, provider_turn_id, kind, status, resolved_at, payload_json);
CREATE TABLE orchestration_v2_projection_turn_items
    (thread_id, run_id, type, status, updated_at, provider_thread_id, provider_turn_id, payload_json,
     turn_item_id TEXT PRIMARY KEY);
CREATE TABLE orchestration_v2_effect_outbox (effect_id, thread_id, effect_type, status, payload_json);
CREATE TABLE orchestration_v2_thread_launch_workflows (status);
CREATE TABLE workflow_runs (status);
CREATE TABLE scheduled_task_webhook_pending (delivery_id);
CREATE TABLE scheduled_tasks (enabled, next_run_at);
INSERT INTO orchestration_v2_projection_provider_sessions VALUES ('session','custom','codex','running');
"""

TURN = """
INSERT INTO orchestration_v2_projection_threads VALUES ('t@','{}',NULL,NULL);
INSERT INTO orchestration_v2_projection_runs VALUES
    ('t@','r@','custom','p@','running','2025-01-01',NULL,'{"activeAttemptId":"a@","rootNodeId":"n@"}');
INSERT INTO orchestration_v2_projection_run_attempts VALUES
    ('t@','r@','a@','n@','custom','p@','running','{"nativeThreadId":"thread-@"}');
INSERT INTO orchestration_v2_projection_provider_threads VALUES
    ('t@','p@','custom','codex','session','active','{"nativeThreadRef":{"driver":"codex","nativeId":"thread-@"}}');
INSERT INTO orchestration_v2_projection_provider_turns VALUES
    ('t@','p@','turn@','a@','n@','running','2025-01-01',NULL,'{"nativeTurnRef":{"driver":"codex","nativeId":"turn-@"}}');
"""
EXTRAS = """
INSERT INTO orchestration_v2_projection_runtime_requests VALUES
    ('q','t1','turn1','user_input','pending',NULL,
    '{"responseCapability":{"type":"live","providerSessionId":"session"},"nativeRequestRef":{"driver":"codex","nativeId":"q"}}');
"""


RUNNING = TURN.replace("@", "2") + TURN.replace("@", "1") + EXTRAS
COMMAND = """
INSERT INTO orchestration_v2_projection_turn_items VALUES
    ('t1','r1','command_execution','running',NULL,'p1','turn1',
     '{"nativeItemRef":{"driver":"codex","nativeId":"cmd1"}}','item1');
"""

QUEUE = """
INSERT INTO orchestration_v2_projection_runs VALUES
    ('t1','queued','custom','p1','queued','2025-01-02',NULL,
     '{"activeAttemptId":"aq","rootNodeId":"nq","userMessageId":"mq","startedAt":null}');
INSERT INTO orchestration_v2_projection_run_attempts VALUES
    ('t1','queued','aq','nq','custom','p1','pending','{}');
INSERT INTO orchestration_v2_projection_messages VALUES
    ('t1','queued','mq','user',0,'2025-01-02','{}');
"""

NODES = """
ALTER TABLE orchestration_v2_projection_turn_items ADD COLUMN node_id;
ALTER TABLE orchestration_v2_projection_runtime_requests ADD COLUMN node_id;
"""

QUESTION = """
INSERT INTO orchestration_v2_projection_runtime_requests VALUES
    ('async','t2','turn2','user_input','pending',NULL,
     '{"responseCapability":{"type":"message"},"nativeRequestRef":{"driver":"codex","nativeId":"async:ask"}}','node');
INSERT INTO orchestration_v2_projection_turn_items VALUES
    ('t2','r2','user_input_request','waiting','2025-01-02','p2','turn2',
     '{"responseMode":"message","requestId":"async","questions":[{}],"nativeItemRef":{"driver":"codex","nativeId":"ask"}}',
     'question-card','node');
"""

DELEGATE = NODES + """
UPDATE orchestration_v2_projection_threads SET payload_json=
    '{"creationSource":"mcp","forkedFrom":{"type":"node","nodeId":"worker"},"lineage":{"relationshipToParent":"subagent","parentThreadId":"t1"}}'
    WHERE thread_id='t2';
INSERT INTO orchestration_v2_projection_subagents VALUES
    ('t1','r1','t2','running',NULL,'2025-01-01','worker','app_owned','codex','custom',NULL,
     '{"origin":"app_owned","status":"running","childThreadId":"t2","result":null}');
INSERT INTO orchestration_v2_projection_turn_items VALUES
    ('t1','r1','subagent','running','2025-01-01','p1','turn1',
     '{"subagentId":"worker","origin":"app_owned","childThreadId":"t2"}','card','worker');
"""

DELIVERY = """
INSERT INTO orchestration_v2_projection_runs VALUES
    ('t1','earlier','custom','p1','completed','2024-12-01','2024-12-02',
     '{"delegatedCompletion":{"disposition":"open","delivery":{"messageId":"wake","generation":1,"taskIds":["done"]}}}');
INSERT INTO orchestration_v2_projection_subagents VALUES
    ('t1','earlier','old','completed','claimed','2025-01-01','done','app_owned','antigravity','other',
     '2025-01-01','{"completionDelivery":{"state":"claimed"},"result":"saved"}');
INSERT INTO orchestration_v2_projection_messages VALUES
    ('t1','r1','wake','user',0,'2025-01-01',
     '{"delegatedCompletion":{"parentRunId":"earlier","generation":1,"taskIds":["already-read","done"]}}');
UPDATE orchestration_v2_projection_runs SET payload_json=json_set(payload_json,'$.userMessageId','wake')
    WHERE run_id='r1';
"""


SETTLED_LINK = """
INSERT INTO orchestration_v2_projection_threads VALUES
    ('old','{"settledOverride":"settled","settledAt":"2026-11-21T07:23:26Z"}',NULL,NULL);
INSERT INTO orchestration_v2_projection_runs
    (thread_id,run_id,provider_instance_id,provider_thread_id,status,completed_at) VALUES
    ('old','done','custom','p0','completed','2026-11-21T06:45:18Z');
INSERT INTO orchestration_v2_projection_run_attempts
    (thread_id,run_id,attempt_id,provider_instance_id,provider_thread_id,status,payload_json)
    VALUES ('old','done','attempt','custom','p0','completed','{"completedAt":"2026-11-21T06:45:18Z"}');
INSERT INTO orchestration_v2_projection_provider_turns
    (thread_id,provider_thread_id,provider_turn_id,run_attempt_id,status,completed_at)
    VALUES ('old','p0','past','attempt','completed','2026-11-21T06:45:17Z');
INSERT INTO orchestration_v2_projection_turn_items
    (thread_id,run_id,provider_thread_id,provider_turn_id,type,status,updated_at,payload_json,turn_item_id)
    VALUES ('old','done','p0','past','link_request','waiting','2026-11-21T06:45:13Z',
            '{"linkStatus":"pending"}','link');
"""


class WatcherTest(unittest.TestCase):
    def setUp(self):
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        self.base = Path(self.stack.enter_context(tempfile.TemporaryDirectory()))
        data = self.base / "userdata"
        data.mkdir(mode=0o700)
        self.db = sqlite3.connect(data / "statev2.sqlite", check_same_thread=False)
        self.addCleanup(self.db.close)
        self.db.executescript(SCHEMA)
        self.identity = ("a" * 32, str(os.getpid()), "0.1.13-grant.25", "0.1.13-grant.26")
        self.marker = self.base / ".restart-pending"
        self.marker.write_text(self.identity[3])
        self.command = self.base / "versions" / self.identity[3] / "t3"
        self.command.parent.mkdir(parents=True)
        self.command.touch()
        self.address = data / f"restart-{os.getpid()}.sock"
        self.stack.enter_context(patch.multiple(watcher, DATA=data, RT=self.base, STATE=self.base / "state",
                                         MARKER=self.marker, BASE=self.base))
        self.snapshot = self.stack.enter_context(patch.object(watcher, "snapshot", return_value=(self.identity, None, 1)))
        self.lookup = watcher.session_host
        self.host = self.stack.enter_context(patch.object(
            watcher, "session_host", return_value=watcher.Host(self.base / "scope", 42, "100")))
        self.activity = self.stack.enter_context(patch.object(watcher, "local_activity", return_value={}))
        self.log = self.stack.enter_context(patch("sys.stdout", new_callable=io.StringIO))
        self.key = watcher.generation()
        self.now = 0
        self.activated = []
        self.verified = []
        self.preflight = self.stack.enter_context(patch.object(watcher, "output", return_value=json.dumps({
            "status": "ready", "version": self.identity[3], "launcherProtocol": 4, "codexHandoff": 1,
        })))

    def turns(self):
        self.db.executescript(RUNNING)
        self.listen()

    def listen(self):
        self.listener = self.stack.enter_context(socket.socket(socket.AF_UNIX))
        self.listener.bind(str(self.address))
        self.listener.listen()
        self.listener.settimeout(3)

    def follow(self, until, step=lambda: None):
        def pause(seconds):
            self.now += seconds
            step()
            if self.now > until:
                self.marker.unlink(missing_ok=True)

        def activate(identity):
            self.assertEqual(self.identity, identity)
            self.assertEqual("attempted", watcher.disposition(watcher.generation()))
            self.activated.append(self.now)

        watcher.follow(activate=activate, verify=lambda identity: self.verified.append(self.now), pause=pause, clock=lambda: self.now)

    def exchange(self, *, idle=False, ready=b"ready\n", accepted=b"requested\n", before_ready=lambda: None,
                 before_ack=lambda: None):
        conn, _ = self.listener.accept()
        conn.settimeout(3)
        with conn, conn.makefile("rb") as reader:
            line = reader.readline()
            if not line:
                return None
            expected = {"pid": os.getpid(), "targetVersion": self.identity[3]}
            expected.update({"runIds": [], "idle": True} if idle else {"runIds": ["r1", "r2"]})
            self.assertEqual(expected, json.loads(line))
            self.assertIsNone(watcher.disposition(self.key))
            before_ready()
            conn.sendall(ready)
            commit = reader.readline()
            if commit:
                self.assertEqual(b"commit\n", commit)
                self.assertEqual("attempted", watcher.disposition(self.key))
                self.assertFalse(self.activated)
                before_ack()
                conn.sendall(accepted)
            return commit

    def guarded(self, until=0, step=lambda: None, **options):
        with ThreadPoolExecutor(max_workers=1) as pool:
            result = pool.submit(self.exchange, **options)
            self.follow(until, step)
            return result.result()

    def test_transition_to_new_launch_identity_requires_idle(self):
        self.turns()
        self.identity = (*self.identity[:2], "0.1.13-grant.26", "0.1.13-grant.27")
        self.snapshot.return_value = (self.identity, None, 1)
        self.assertEqual(2, watcher.check(self.identity, allow_handoff=True)["agent runs"])
        self.assertFalse(self.host.called)

    def checkpoint_servers(self, current="0.1.13-grant.32"):
        self.identity = (*self.identity[:2], current, "0.1.13-grant.33")
        self.snapshot.return_value = (self.identity, None, 1)
        self.marker.write_text(self.identity[3])
        self.key = watcher.generation()
        command = self.base / "versions" / self.identity[3] / "t3"
        command.parent.mkdir()
        command.touch()
        self.preflight.return_value = json.dumps({
            "status": "ready", "version": self.identity[3], "launcherProtocol": 4, "codexHandoff": 2,
        })

    def test_reserves_only_the_two_live_turns_with_durable_work(self):
        self.turns()
        self.db.executescript(COMMAND + QUEUE + DELEGATE + DELIVERY)
        self.assertIn("subagents or deliveries", watcher.check(self.identity, allow_handoff=True))
        self.identity = (*self.identity[:2], "0.1.13-grant.28", "0.1.13-grant.31")
        self.snapshot.return_value = (self.identity, None, 1)
        self.assertIn("subagents or deliveries", watcher.check(self.identity, allow_handoff=True))
        self.checkpoint_servers()
        self.assertIn("agent runs", watcher.check(self.identity))
        self.assertEqual(b"commit\n", self.guarded())

    def assert_requires_question_retry(self, reason):
        for minor in (29, 30, 31):
            with self.subTest(minor=minor):
                self.identity = (*self.identity[:2], f"0.1.13-grant.{minor}", "0.1.13-grant.32")
                self.snapshot.return_value = (self.identity, None, 1)
                self.assertIn(reason, watcher.check(self.identity, allow_handoff=True))
                self.host.assert_not_called()
        self.checkpoint_servers()
        self.assertEqual(b"commit\n", self.guarded())

    def test_local_worker_requires_question_retry_on_the_outgoing_server(self):
        self.turns()
        self.db.executescript(DELEGATE)
        self.assert_requires_question_retry("subagents or deliveries")

    def test_queued_input_alone_does_not_expand_reservations_on_older_servers(self):
        self.turns()
        self.db.executescript(QUEUE)
        self.assert_requires_question_retry("agent runs")

    def test_child_starting_during_preflight_does_not_pause_admission(self):
        self.turns()
        self.checkpoint_servers("0.1.13-grant.31")
        def preflight(*args, **kwargs):
            self.db.executescript(DELEGATE)
            return self.preflight.return_value
        self.preflight.side_effect = preflight
        with patch.object(socket.socket, "connect") as connect:
            self.follow(0)
        self.preflight.assert_called_once()
        connect.assert_not_called()
        self.assertIsNone(watcher.disposition(self.key))

    def test_rechecks_queued_messages_and_delegated_tasks_under_reservation(self):
        self.turns()
        self.checkpoint_servers()
        self.db.executescript(QUEUE + DELEGATE + DELIVERY)
        def change():
            self.db.executescript("""
                UPDATE orchestration_v2_projection_messages SET message_id='new' WHERE message_id='mq';
                UPDATE orchestration_v2_projection_runs SET payload_json=json_set(payload_json,'$.userMessageId','new')
                    WHERE run_id='queued';
            """)
        self.assertEqual(b"", self.guarded(before_ready=change))
        self.assertIsNone(watcher.disposition(self.key))

    def test_buffered_provider_notifications_need_the_original_server(self):
        self.turns()
        self.checkpoint_servers()
        self.db.executescript(QUEUE + """
            UPDATE orchestration_v2_projection_messages SET payload_json=
                '{"createdBy":"agent","creationSource":"provider","notification":{}}';
        """)
        self.assertIn("agent runs", watcher.check(self.identity, allow_handoff=True))
        self.db.executescript("""
            UPDATE orchestration_v2_projection_messages
                SET payload_json=json_set(payload_json,'$.creationSource','server');
        """)
        self.assertEqual(b"commit\n", self.guarded())

    def test_rechecks_worker_identity_even_if_the_work_count_is_unchanged(self):
        self.turns()
        self.checkpoint_servers()
        self.db.executescript(DELEGATE)
        def change():
            self.db.executescript("""
                UPDATE orchestration_v2_projection_subagents SET subagent_id='replacement';
                UPDATE orchestration_v2_projection_turn_items SET node_id='replacement',
                    payload_json=json_set(payload_json,'$.subagentId','replacement');
            """)
        self.assertEqual(b"", self.guarded(before_ready=change))
        self.assertIsNone(watcher.disposition(self.key))

    def test_claim_can_target_an_unstarted_follow_up_on_a_preserved_thread(self):
        self.turns()
        self.checkpoint_servers()
        self.db.executescript(NODES + QUEUE + DELIVERY + """
            DELETE FROM orchestration_v2_projection_messages WHERE message_id='mq';
            UPDATE orchestration_v2_projection_runs SET payload_json=json_remove(payload_json,'$.userMessageId')
                WHERE run_id='r1';
            UPDATE orchestration_v2_projection_runs SET payload_json=json_set(payload_json,'$.userMessageId','wake')
                WHERE run_id='queued';
            UPDATE orchestration_v2_projection_messages SET run_id='queued' WHERE message_id='wake';
        """)
        self.assertEqual(b"commit\n", self.guarded())

    def test_follow_up_must_be_named_by_the_running_child(self):
        self.turns()
        self.checkpoint_servers()
        self.db.executescript(DELEGATE + """
            UPDATE orchestration_v2_projection_threads
                SET payload_json=json_set(payload_json,'$.forkedFrom.nodeId','earlier') WHERE thread_id='t2';
            UPDATE orchestration_v2_projection_subagents SET completion_delivery_state='pending',
                payload_json=json_set(payload_json,'$.completionDelivery.state','pending');
        """)
        self.assertIn("subagents or deliveries", watcher.check(self.identity, allow_handoff=True))
        self.db.executescript("""
            UPDATE orchestration_v2_projection_runs
                SET payload_json=json_set(payload_json,'$.delegatedTaskId','worker') WHERE run_id='r2';
        """)
        self.db.executescript("""
            UPDATE orchestration_v2_projection_threads
                SET payload_json=json_remove(payload_json,'$.forkedFrom.type') WHERE thread_id='t2';
        """)
        self.assertIn("subagents or deliveries", watcher.check(self.identity, allow_handoff=True))
        self.db.executescript("""
            UPDATE orchestration_v2_projection_threads
                SET payload_json=json_set(payload_json,'$.forkedFrom.type','node') WHERE thread_id='t2';
        """)
        self.assertEqual(b"commit\n", self.guarded())

    def test_only_a_recorded_remote_run_can_be_followed_after_restart(self):
        self.turns()
        self.checkpoint_servers()
        self.db.executescript(DELEGATE + """
            UPDATE orchestration_v2_projection_subagents
               SET driver='remote', child_thread_id=NULL, payload_json=
                '{"origin":"app_owned","status":"running","childThreadId":null,"result":null,"remoteChild":{"environmentId":"e","threadId":"t","runId":"r"}}';
            UPDATE orchestration_v2_projection_turn_items SET payload_json=
                '{"origin":"app_owned","subagentId":"worker","childThreadId":null,"remoteChild":{"environmentId":"e","threadId":"t","runId":"r"}}';
        """)
        self.assertIsInstance(watcher.check(self.identity, allow_handoff=True), watcher.Handoff)
        self.db.executescript("""UPDATE orchestration_v2_projection_turn_items
            SET payload_json=json_set(payload_json,'$.remoteChild.runId','different')""")
        self.assertIn("subagents or deliveries", watcher.check(self.identity, allow_handoff=True))
        self.db.executescript("""
            UPDATE orchestration_v2_projection_subagents SET payload_json=json_remove(payload_json,'$.remoteChild.runId');
            UPDATE orchestration_v2_projection_turn_items SET payload_json=json_remove(payload_json,'$.remoteChild.runId');
        """)
        self.assertIn("subagents or deliveries", watcher.check(self.identity, allow_handoff=True))

    def test_unproven_queue_or_worker_ownership_blocks_reservation(self):
        self.turns()
        self.checkpoint_servers()
        self.db.executescript(QUEUE + DELEGATE + DELIVERY)
        self.assertIsInstance(watcher.check(self.identity, allow_handoff=True), watcher.Handoff)
        for change in (
            "UPDATE orchestration_v2_projection_run_attempts SET status='running' WHERE attempt_id='aq'",
            "DELETE FROM orchestration_v2_projection_messages WHERE message_id='mq'",
            "UPDATE orchestration_v2_projection_runs SET thread_id='unrelated' WHERE run_id='queued'",
            "UPDATE orchestration_v2_projection_runs SET payload_json=json_set(payload_json,'$.steerWhenReadyRunId','r1') WHERE run_id='queued'",
            "INSERT INTO orchestration_v2_projection_provider_turns (run_attempt_id,status) VALUES ('aq','completed')",
            "UPDATE orchestration_v2_projection_subagents SET origin='provider_native' WHERE subagent_id='worker'",
            "UPDATE orchestration_v2_projection_subagents SET child_thread_id=NULL WHERE subagent_id='worker'",
            "UPDATE orchestration_v2_projection_subagents SET provider_instance_id='other' WHERE subagent_id='worker'",
            "UPDATE orchestration_v2_projection_threads SET payload_json='{}' WHERE thread_id='t2'",
            "UPDATE orchestration_v2_projection_threads SET payload_json=json_set(payload_json,'$.forkedFrom.nodeId','other') WHERE thread_id='t2'",
            "UPDATE orchestration_v2_projection_provider_threads SET driver='antigravity' WHERE thread_id='t2'",
            "DELETE FROM orchestration_v2_projection_turn_items WHERE type='subagent'",
            "UPDATE orchestration_v2_projection_turn_items SET payload_json='{}' WHERE type='subagent'",
            "UPDATE orchestration_v2_projection_subagents SET completion_delivery_state='pending' WHERE subagent_id='done'",
            "UPDATE orchestration_v2_projection_messages SET run_id='r2' WHERE message_id='wake'",
            "UPDATE orchestration_v2_projection_messages SET payload_json='{}' WHERE message_id='wake'",
            "UPDATE orchestration_v2_projection_messages SET payload_json=json_set(payload_json,'$.delegatedCompletion.generation',2) WHERE message_id='wake'",
            "UPDATE orchestration_v2_projection_runs SET payload_json=json_set(payload_json,'$.delegatedCompletion.delivery.taskIds',json('[\"other\"]')) WHERE run_id='earlier'",
        ):
            with self.subTest(change=change), closing(sqlite3.connect(":memory:")) as db:
                db.executescript(SCHEMA + RUNNING + QUEUE + DELEGATE + DELIVERY + change)
                self.assertIsNone(watcher.handoff(db, watcher.work(db), current=watcher.grant_version(self.identity[2])))

    def test_only_durable_async_questions_on_active_turns_can_wait(self):
        self.turns()
        self.db.executescript(NODES + QUESTION)
        self.assertIn("pending requests", watcher.check(self.identity, allow_handoff=True))
        self.checkpoint_servers()
        self.assertEqual(b"commit\n", self.guarded())
        for change in (
            "DELETE FROM orchestration_v2_projection_turn_items",
            "UPDATE orchestration_v2_projection_turn_items SET node_id='other'",
            "UPDATE orchestration_v2_projection_turn_items SET provider_thread_id='p1'",
            "UPDATE orchestration_v2_projection_turn_items SET payload_json=json_set(payload_json,'$.responseMode','live')",
            "UPDATE orchestration_v2_projection_turn_items SET payload_json=json_set(payload_json,'$.nativeItemRef.nativeId','other')",
            "UPDATE orchestration_v2_projection_runtime_requests SET kind='command' WHERE runtime_request_id='async'",
            "UPDATE orchestration_v2_projection_runtime_requests SET resolved_at='now' WHERE runtime_request_id='async'",
        ):
            with self.subTest(change=change), closing(sqlite3.connect(":memory:")) as db:
                db.executescript(SCHEMA + RUNNING + NODES + QUESTION + change)
                self.assertIsNone(watcher.handoff(db, watcher.work(db), current=watcher.grant_version(self.identity[2])))

    def test_saved_question_can_outlive_its_turn_during_a_live_update(self):
        finished = """
            UPDATE orchestration_v2_projection_runs SET status='completed', completed_at='2025-01-03'
                WHERE run_id='r2';
            UPDATE orchestration_v2_projection_run_attempts SET status='completed',
                payload_json=json_set(payload_json,'$.completedAt','2025-01-03') WHERE run_id='r2';
            UPDATE orchestration_v2_projection_provider_turns SET status='completed', completed_at='2025-01-03'
                WHERE provider_turn_id='turn2';
            UPDATE orchestration_v2_projection_provider_threads SET status='idle' WHERE thread_id='t2';
        """
        fixture = SCHEMA + RUNNING + NODES + QUESTION + finished
        with closing(sqlite3.connect(":memory:")) as db:
            db.executescript(fixture)
            busy = watcher.work(db)
            self.assertEqual(busy["pending requests"], 2)
            self.assertIsNone(watcher.handoff(db, busy.copy()))
            candidate = watcher.handoff(db, busy, current=watcher.grant_version("0.1.13-grant.32"))
            self.assertIsNotNone(candidate)
            self.assertEqual(len(candidate.questions), 1)
            self.assertEqual(len(candidate.requests), 1)
            self.assertEqual(len(candidate.turns), 1)
        for change in (
            "UPDATE orchestration_v2_projection_runs SET completed_at=NULL WHERE run_id='r2'",
            "UPDATE orchestration_v2_projection_run_attempts SET status='failed' WHERE run_id='r2'",
            "UPDATE orchestration_v2_projection_provider_turns SET run_attempt_id='a1' WHERE thread_id='t2'",
            "UPDATE orchestration_v2_projection_runtime_requests SET payload_json=json_set(payload_json,'$.responseCapability.type','live') WHERE runtime_request_id='async'",
            "UPDATE orchestration_v2_projection_turn_items SET node_id='other'",
        ):
            with self.subTest(change=change), closing(sqlite3.connect(":memory:")) as db:
                db.executescript(fixture + change)
                self.assertIsNone(watcher.handoff(db, watcher.work(db), current=watcher.grant_version("0.1.13-grant.32")))

    def test_async_child_question_needs_its_saved_parent_notification(self):
        self.turns()
        self.checkpoint_servers()
        self.db.executescript(DELEGATE + QUESTION)
        self.assertIn("pending requests", watcher.check(self.identity, allow_handoff=True))
        self.db.executescript("""
            INSERT INTO orchestration_v2_projection_messages VALUES
                ('t1','r1','message:delegated-task-question:t1:other','user',0,'2025-01-02',
                '{"creationSource":"server","notification":{"source":{"kind":"delegated_task"}}}');
        """)
        self.assertIn("pending requests", watcher.check(self.identity, allow_handoff=True))
        self.db.executescript("""
            UPDATE orchestration_v2_projection_messages SET message_id='message:delegated-task-question:t1:async';
        """)
        self.assertEqual(b"commit\n", self.guarded())

    def test_live_child_question_rechecks_the_parent_notification(self):
        self.turns()
        self.checkpoint_servers()
        self.db.executescript(DELEGATE + """
            UPDATE orchestration_v2_projection_runtime_requests SET thread_id='t2', provider_turn_id='turn2';
            UPDATE orchestration_v2_projection_subagents
                SET payload_json=json_set(payload_json,'$.completionWake','always');
        """)
        self.assertIn("pending requests", watcher.check(self.identity, allow_handoff=True))
        self.db.executescript("""
            INSERT INTO orchestration_v2_projection_messages VALUES
                ('t1','r1','message:delegated-task-question:t1:q','user',0,'2025-01-02',
                '{"creationSource":"server","notification":{"source":{"kind":"delegated_task"}}}');
        """)
        self.assertEqual(b"", self.guarded(before_ready=lambda: self.db.executescript(
            "DELETE FROM orchestration_v2_projection_messages")))
        self.assertIsNone(watcher.disposition(self.key))

    def test_blocking_wait_does_not_prove_delivery_of_a_child_question(self):
        self.turns()
        self.checkpoint_servers()
        self.db.executescript(DELEGATE + """
            UPDATE orchestration_v2_projection_runtime_requests SET thread_id='t2', provider_turn_id='turn2';
            UPDATE orchestration_v2_projection_subagents
                SET payload_json=json_set(payload_json,'$.completionWake','settled_only');
        """)
        self.assertIn("pending requests", watcher.check(self.identity, allow_handoff=True))
        # Returning the live question upgrades the wake policy without saving a message.
        self.db.executescript("""
            UPDATE orchestration_v2_projection_subagents
                SET payload_json=json_set(payload_json,'$.completionWake','always');
        """)
        self.assertIn("pending requests", watcher.check(self.identity, allow_handoff=True))
        self.db.executescript("""
            UPDATE orchestration_v2_projection_runtime_requests SET status='resolved', resolved_at='2025-01-03';
        """)
        self.assertEqual(b"commit\n", self.guarded())

    def test_matching_new_runtime_verifies_both_original_turns(self):
        self.turns()
        self.identity = (*self.identity[:2], "0.1.13-grant.27", "0.1.13-grant.28")
        self.snapshot.return_value = (self.identity, None, 1)
        self.marker.write_text(self.identity[3])
        self.key = watcher.generation()
        command = self.base / "versions" / self.identity[3] / "t3"
        command.parent.mkdir()
        command.touch()
        self.preflight.return_value = json.dumps({
            "status": "ready", "version": self.identity[3], "launcherProtocol": 4, "codexHandoff": 2,
        })
        watcher.record(self.key, "notify", "coordinator")
        with patch("subprocess.run") as send:
            self.assertEqual(b"commit\n", self.guarded(before_ack=self.marker.unlink))
            send.assert_called_once()
            self.assertIn("activated successfully", send.call_args.args[0][-1])
        self.assertIn("Confirmed 2 original provider turns", self.log.getvalue())

    def test_replaced_turn_does_not_count_as_successful_handoff(self):
        self.turns()
        watcher.record(self.key, "notify", "thread")
        def cancel():
            self.db.execute("UPDATE orchestration_v2_projection_runs SET status='cancelled' WHERE run_id='r1'")
            self.db.commit()
            self.marker.unlink()
        with patch("subprocess.run") as send:
            self.assertEqual(b"commit\n", self.guarded(before_ack=cancel))
            send.assert_called_once()
            notice = send.call_args.args[0][-1]
            self.assertIn("original turns unconfirmed", notice)
            self.assertNotIn("successfully", notice)
        self.assertIn("Could not confirm all original turns", self.log.getvalue())

    def test_unavailable_turn_database_warns_the_coordinator_after_activation(self):
        self.turns()
        watcher.record(self.key, "notify", "thread")
        def unavailable():
            self.marker.unlink()
            self.stack.enter_context(patch("sqlite3.connect", side_effect=sqlite3.OperationalError("private")))
        with patch("subprocess.run") as send:
            self.assertEqual(b"commit\n", self.guarded(before_ack=unavailable))
            self.assertEqual(self.verified, [0])
            send.assert_called_once()
            notice = send.call_args.args[0][-1]
            self.assertIn("original turns unconfirmed", notice)
            self.assertIn("Check recovery before resuming", notice)
            self.assertNotIn("private", notice)
            self.assertEqual("attempted", watcher.disposition(self.key))

    def test_notice_rejects_unsendable_threads_without_locking_out_a_correction(self):
        self.db.executemany("INSERT INTO orchestration_v2_projection_threads VALUES (?,?,?,?)", [
            ("archived", "{}", None, "then"),
            ("deleted", "{}", "then", None),
            ("moving", '{"handoff":{"state":"departing"}}', None, None),
            ("moved", '{"handoff":{"state":"departed"}}', None, None),
            ("native", '{"creationSource":"provider","lineage":{"relationshipToParent":"subagent"}}', None, None),
            ("local", '{"creationSource":"mcp"}', None, None),
        ])
        self.db.commit()
        for thread in ("absent", "archived", "deleted", "moving", "moved", "native"):
            with self.subTest(thread=thread), patch("sys.stderr", new_callable=io.StringIO), \
                    patch("sys.argv", ["watcher", "--notify-thread", self.identity[3], thread]):
                with self.assertRaises(SystemExit) as exc:
                    watcher.main()
                self.assertEqual(2, exc.exception.code)
                self.assertIsNone(watcher.notification(self.key))
        with patch("sys.argv", ["watcher", "--notify-thread", self.identity[3], "local"]):
            watcher.main()
        self.assertEqual("local", watcher.notification(self.key))

    def test_notice_follows_verified_idle_activation_only(self):
        self.listen()
        thread = "thread:project:mcp%3A123:456"
        self.db.execute("INSERT INTO orchestration_v2_projection_threads VALUES (?,'{}',NULL,NULL)", (thread,))
        self.db.commit()
        with patch("sys.argv", ["watcher", "--notify-thread", self.identity[3], thread]):
            watcher.main()
        with patch("subprocess.run") as send:
            send.side_effect = lambda *a, **kw: self.assertEqual([0], self.verified)
            self.guarded(idle=True, before_ack=self.marker.unlink)
            send.assert_called_once()
            args = send.call_args.args[0]
            self.assertEqual([self.command, "thread", "send", "--base-dir", self.base, "--json", thread], args[:-1])
            self.assertIn(self.identity[3], args[-1])
            self.assertIn("No additional approval", args[-1])
            self.assertIn("Activation notice sent", self.log.getvalue())

    def test_same_version_replaced_and_consumed_during_restart_suppresses_notice(self):
        self.listen()
        for replace in (True, False):
            with self.subTest(replace=replace):
                self.marker.write_text(self.identity[3])
                self.key = watcher.generation()
                watcher.record(self.key, "notify", "previous")
                self.now = 0
                self.verified.clear()

                def restage():
                    new = self.marker.with_suffix(".new") if replace else self.marker
                    new.write_text(self.identity[3])
                    if replace:
                        new.replace(self.marker)
                    self.marker.unlink()

                with patch("subprocess.run") as send:
                    self.assertEqual(b"commit\n", self.guarded(idle=True, before_ack=restage))
                    self.assertEqual(self.verified, [0])
                    send.assert_not_called()
                self.assertEqual(watcher.disposition(self.key), "attempted")

    def test_unavailable_staging_watch_suppresses_only_the_notice(self):
        self.listen()
        watcher.record(self.key, "notify", "waiting")
        with patch("ctypes.CDLL") as libc, patch("subprocess.run") as send:
            libc.return_value.inotify_init1.return_value = -1
            self.assertEqual(b"commit\n", self.guarded(idle=True, before_ack=self.marker.unlink))
            self.assertEqual(self.verified, [0])
            self.assertEqual(watcher.disposition(self.key), "attempted")
            self.assertIn("notice suppressed", self.log.getvalue())
            send.assert_not_called()

    def test_ordinary_idle_activation_with_unrelated_runtime_writes_delivers_notice(self):
        watcher.record(self.key, "notify", "waiting")
        def restart(_):
            (self.base / "other").write_text("active")
            self.marker.unlink()
        with patch("subprocess.run") as send:
            watcher.follow(probe=lambda _: {}, activate=restart, clock=lambda: self.now,
                           pause=lambda seconds: setattr(self, "now", self.now + seconds))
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
        new.write_text(self.identity[3])
        new.replace(self.marker)
        key = watcher.generation()
        self.assertNotEqual(self.key, key)
        self.assertIsNone(watcher.notification(key))
        with self.assertRaises(watcher.Cancel):
            watcher.record(key, "notify", "--help")

    def test_failed_activation_never_sends_or_retries(self):
        watcher.record(self.key, "notify", "thread")
        def fail(_):
            self.activated.append(self.now)
            raise RuntimeError("failed verification")
        def pause(seconds):
            self.now += seconds
            if self.now >= 3 * watcher.WINDOW:
                self.marker.unlink()
        with patch("subprocess.run") as send:
            watcher.follow(probe=lambda _: {}, activate=fail, clock=lambda: self.now, pause=pause)
            send.assert_not_called()
            self.assertEqual([watcher.WINDOW], self.activated)
            self.assertEqual("attempted", watcher.disposition(self.key))

    def test_notice_timeout_leaves_the_update_claimed(self):
        self.listen()
        watcher.record(self.key, "notify", "thread")
        with patch("subprocess.run", side_effect=subprocess.TimeoutExpired("send", 30)) as send:
            self.guarded(idle=True, before_ack=self.marker.unlink)
            send.assert_called_once()
        self.assertEqual("attempted", watcher.disposition(self.key))
        self.assertIn("Activated, but follow-up failed", self.log.getvalue())

    def test_idle_without_socket_still_rechecks_and_claims_once(self):
        self.follow(2 * watcher.WINDOW)
        self.assertEqual([300], self.activated)
        self.preflight.assert_not_called()

    def test_idle_server_reserves_immediately_even_after_a_recent_completion(self):
        self.listen()
        self.db.executescript("""
            INSERT INTO orchestration_v2_projection_runs (status, completed_at)
            VALUES ('completed', strftime('%Y-%m-%dT%H:%M:%fZ','now'));
        """)
        self.assertEqual(b"commit\n", self.guarded(idle=True))
        self.assertEqual([0], self.verified)
        self.assertFalse(self.activated)

    def test_idle_reservation_is_abandoned_if_runnable_work_appears(self):
        self.listen()
        self.assertEqual(b"", self.guarded(idle=True, before_ready=lambda: self.db.executescript(RUNNING)))
        self.assertIsNone(watcher.disposition(self.key))
        self.assertFalse(self.activated)
        self.assertFalse(self.verified)

    def test_idle_guard_refusal_never_falls_through_to_an_ordinary_restart(self):
        self.listen()
        self.assertEqual(b"commit\n", self.guarded(idle=True, accepted=b"declined\n"))
        self.assertFalse(self.activated)
        self.assertIsNone(watcher.disposition(self.key))
        self.assertFalse(self.verified)

    def test_recent_codex_turn_reserves_on_first_sample(self):
        self.turns()
        self.identity = (*self.identity[:2], "0.1.13-grant.24", self.identity[3])
        self.snapshot.return_value = (self.identity, None, 1)
        self.db.executescript("""
            UPDATE orchestration_v2_projection_runs SET requested_at=strftime('%Y-%m-%dT%H:%M:%fZ','now');
        """)
        self.assertEqual(b"commit\n", self.guarded())
        self.assertEqual([0], self.verified)
        self.assertFalse(self.activated)

    def test_idle_older_server_with_socket_keeps_recent_and_quiet_windows(self):
        self.listen()
        self.identity = (*self.identity[:2], "0.1.13-grant.24", self.identity[3])
        self.snapshot.return_value = (self.identity, None, 1)
        self.db.executescript("""
            INSERT INTO orchestration_v2_projection_runs (status, completed_at)
            VALUES ('completed', strftime('%Y-%m-%dT%H:%M:%fZ','now'));
        """)

        def step():
            if self.now == 60:
                self.db.executescript("DELETE FROM orchestration_v2_projection_runs")

        self.follow(360, step)
        self.assertEqual([360], self.activated)
        self.preflight.assert_not_called()

    def test_idle_saved_cards_on_a_completed_run_survive_the_update(self):
        self.listen()
        self.db.executescript(SETTLED_LINK)
        self.db.executescript("UPDATE orchestration_v2_projection_threads SET payload_json='{}'")
        for kind in ("feedback", "handoff", "link"):
            with self.subTest(kind=kind):
                self.db.execute("""UPDATE orchestration_v2_projection_turn_items
                    SET type=?, run_id='done', payload_json=?""",
                    (kind + "_request", json.dumps({kind + "Status": "pending"})))
                self.db.commit()
                self.assertEqual(watcher.Handoff((), ()), watcher.check(self.identity, allow_handoff=True))
        self.db.executescript(EXTRAS)
        self.assertIn("pending requests", watcher.check(self.identity, allow_handoff=True))

    def test_idle_preflight_does_not_require_live_turn_compatibility(self):
        self.listen()
        result = json.loads(self.preflight.return_value)
        result.pop("codexHandoff")
        self.preflight.return_value = json.dumps(result)
        self.assertEqual(b"commit\n", self.guarded(idle=True))
        self.assertEqual([0], self.verified)
        self.assertEqual(180, self.preflight.call_args.kwargs["timeout"])

    def test_idle_preflight_still_requires_a_compatible_launcher(self):
        self.listen()
        self.preflight.return_value = json.dumps({"status": "ready", "version": self.identity[3],
                                                  "launcherProtocol": 3, "codexHandoff": 1})
        self.follow(60)
        self.assertIsNone(watcher.disposition(self.key))
        self.assertFalse(self.activated)
        self.assertFalse(self.verified)
        self.assertEqual(1, self.log.getvalue().count("Staged runtime is not ready"))

    def test_live_preflight_still_requires_compatible_handoff(self):
        self.turns()
        result = json.loads(self.preflight.return_value)
        result["codexHandoff"] = 2
        self.preflight.return_value = json.dumps(result)
        self.follow(60)
        self.assertIsNone(watcher.disposition(self.key))
        self.assertFalse(self.activated)
        self.assertFalse(self.verified)
        self.assertEqual(1, self.log.getvalue().count("Staged runtime did not confirm Codex handoff"))

    def test_idle_guard_withdrawal_after_refusal_requires_the_full_quiet_window(self):
        self.listen()
        with ThreadPoolExecutor(max_workers=1) as pool:
            declined = pool.submit(self.exchange, idle=True, ready=b"busy\n", before_ready=self.address.unlink)
            self.follow(330)
            self.assertEqual(b"", declined.result())
        self.assertEqual([330], self.activated)
        self.assertFalse(self.verified)
        self.preflight.assert_called_once()

    def test_idle_guard_refuses_imminent_schedule(self):
        self.listen()
        self.db.executescript("""
            INSERT INTO scheduled_tasks VALUES (1, datetime('now','+4 minutes'));
        """)
        self.assertIn("tasks due soon", watcher.check(self.identity, allow_handoff=True))
        self.follow(600)
        self.preflight.assert_not_called()
        self.assertFalse(self.activated)

    def test_idle_after_withdrawal_rechecks_restart_intent_on_the_final_sample(self):
        self.listen()
        intent = self.base / "desktop-update-restart"
        samples = 0

        def activity(*args):
            nonlocal samples
            if self.now == 330:
                samples += 1
                if samples == 2:
                    intent.touch(mode=0o600)
            if self.now == 360:
                os.utime(intent, (1, 1))
            return {}

        self.activity.side_effect = activity
        with ThreadPoolExecutor(max_workers=1) as pool:
            declined = pool.submit(self.exchange, idle=True, ready=b"busy\n", before_ready=self.address.unlink)
            self.follow(660)
            self.assertEqual(b"", declined.result())
        self.assertEqual(2, samples)
        self.assertEqual([660], self.activated)
        self.assertEqual(1, intent.stat().st_mtime)
        self.assertFalse(self.verified)

    def test_settled_historical_link_does_not_veto_other_threads(self):
        self.turns()
        self.db.executescript(SETTLED_LINK)
        self.assertIsInstance(watcher.check(self.identity, allow_handoff=True), watcher.Handoff)
        self.assertEqual(b"commit\n", self.guarded())
        self.assertEqual([0], self.verified)
        self.assertEqual(("waiting",), self.db.execute(
            "SELECT status FROM orchestration_v2_projection_turn_items WHERE turn_item_id='link'").fetchone())

    def test_auto_settlement_uses_last_completion_time_but_must_follow_link_update(self):
        self.turns()
        self.db.executescript(SETTLED_LINK + """
            UPDATE orchestration_v2_projection_threads SET payload_json=json_set(
                payload_json,'$.settledAt','2026-11-21T06:45:18Z') WHERE thread_id='old';
            UPDATE orchestration_v2_projection_provider_turns SET completed_at='2026-11-21T06:45:18Z'
                WHERE thread_id='old';
        """)
        self.assertIsInstance(watcher.check(self.identity, allow_handoff=True), watcher.Handoff)
        self.db.execute("UPDATE orchestration_v2_projection_turn_items SET updated_at='2026-11-21T06:45:18Z'")
        self.db.commit()
        self.assertIn("blocking link request", watcher.check(self.identity, allow_handoff=True))

    def test_unsettled_or_ambiguous_link_and_other_requests_still_block(self):
        for change in (
            "UPDATE orchestration_v2_projection_threads SET payload_json='{}' WHERE thread_id='old'",
            """UPDATE orchestration_v2_projection_threads SET payload_json=json_set(
                payload_json,'$.settledOverride','active') WHERE thread_id='old'""",
            """UPDATE orchestration_v2_projection_threads SET payload_json=json_set(
                payload_json,'$.unsettledAt','2026-11-22T00:00:00Z') WHERE thread_id='old'""",
            "UPDATE orchestration_v2_projection_turn_items SET updated_at='2026-11-22T00:00:00Z'",
            "UPDATE orchestration_v2_projection_turn_items SET run_id=NULL",
            "UPDATE orchestration_v2_projection_turn_items SET provider_turn_id='missing'",
            "UPDATE orchestration_v2_projection_run_attempts SET run_id='other' WHERE thread_id='old'",
            "UPDATE orchestration_v2_projection_run_attempts SET provider_thread_id='other' WHERE thread_id='old'",
            "UPDATE orchestration_v2_projection_runs SET provider_instance_id='other' WHERE run_id='done'",
            """UPDATE orchestration_v2_projection_run_attempts SET payload_json=json_set(
                payload_json,'$.completedAt','2026-11-22') WHERE thread_id='old'""",
            "UPDATE orchestration_v2_projection_run_attempts SET payload_json='{}' WHERE thread_id='old'",
            "UPDATE orchestration_v2_projection_runs SET completed_at='2026-11-22' WHERE run_id='done'",
            "UPDATE orchestration_v2_projection_turn_items SET payload_json='{}'",
            "UPDATE orchestration_v2_projection_runs SET completed_at=NULL WHERE run_id='done'",
            "UPDATE orchestration_v2_projection_runs SET status='cancelled' WHERE run_id='done'",
            "UPDATE orchestration_v2_projection_run_attempts SET status='failed' WHERE thread_id='old'",
            "UPDATE orchestration_v2_projection_provider_turns SET status='interrupted' WHERE provider_turn_id='past'",
            "UPDATE orchestration_v2_projection_provider_turns SET status='running' WHERE provider_turn_id='past'",
            "UPDATE orchestration_v2_projection_turn_items SET status='running'",
            "UPDATE orchestration_v2_projection_turn_items SET type='secret_request'",
            "UPDATE orchestration_v2_projection_turn_items SET type='handoff_request'",
        ):
            with self.subTest(change=change), closing(sqlite3.connect(":memory:")) as db:
                db.executescript(SCHEMA + RUNNING + SETTLED_LINK + change)
                self.assertIsNone(watcher.handoff(db, watcher.work(db)))

    def test_reopening_link_thread_before_commit_cancels_the_restart(self):
        self.turns()
        self.db.executescript(SETTLED_LINK)

        def reopen():
            self.db.execute("UPDATE orchestration_v2_projection_threads SET payload_json='{}' WHERE thread_id='old'")
            self.db.commit()

        self.assertEqual(b"", self.guarded(before_ready=reopen))
        self.assertIsNone(watcher.disposition(self.key))

    def test_status_reports_handoff_and_real_link_blocker_without_reserving(self):
        self.turns()
        self.db.executescript(SETTLED_LINK)
        with patch("sys.argv", ["t3-restart-when-idle"]):
            watcher.main()
            self.assertIn("eligible for guarded handoff", self.log.getvalue())
            self.db.execute("UPDATE orchestration_v2_projection_threads SET payload_json='{}' WHERE thread_id='old'")
            self.db.commit()
            watcher.main()
            self.assertIn("1 blocking link request", self.log.getvalue())
        self.assertIsNone(watcher.disposition(self.key))
        self.assertEqual(["systemctl", "systemctl"], [c.args[0] for c in self.preflight.call_args_list])

    def test_native_command_without_a_live_owner_still_blocks_ordinary_idle(self):
        self.db.executescript(COMMAND)

        def step():
            if self.now == 360:
                self.db.executescript("UPDATE orchestration_v2_projection_turn_items SET status='completed'")

        self.follow(660, step)
        self.assertEqual([660], self.activated)
        self.preflight.assert_not_called()

    def test_cli_can_cancel_and_resume_but_cannot_rearm_an_attempt(self):
        self.preflight.return_value = "active"
        with patch("sys.argv", ["watcher", "--cancel"]):
            watcher.main()
            self.assertEqual("skipped", watcher.disposition(self.key))
        with patch("sys.argv", ["watcher", "--arm"]):
            watcher.main()
            self.assertIsNone(watcher.disposition(self.key))
            watcher.record(self.key, "attempted")
            with self.assertRaises(watcher.Cancel):
                watcher.main()

    def test_idle_requires_fresh_window_after_final_race_and_probe_gap(self):
        samples_at_boundary = iter(({}, {"terminal": 1}))

        def probe(_):
            return next(samples_at_boundary) if self.now == 300 else {}

        def pause(seconds):
            self.now += 3 * seconds if self.now == 420 else seconds
            self.assertLess(self.now, 900)

        watcher.watch(self.identity, probe=probe, activate=lambda _: self.activated.append(self.now),
                      clock=lambda: self.now, pause=pause)
        self.assertEqual([810], self.activated)

    def test_first_safe_sample_after_other_activity_uses_current_native_turn(self):
        self.turns()
        self.activity.return_value = {"agent child processes": 1}

        def step():
            if self.now == 30:
                self.activity.return_value = {}
                self.db.execute("""UPDATE orchestration_v2_projection_provider_turns
                    SET payload_json=json_set(payload_json,'$.nativeTurnRef.nativeId','replacement')
                    WHERE thread_id='t2'""")
                self.db.commit()

        self.assertEqual(b"commit\n", self.guarded(30, step))
        self.assertEqual([30], self.verified)
        self.assertFalse(self.activated)
        self.preflight.assert_called_once_with(self.command, "__service-preflight", "--database-path",
                                               watcher.DATA / "statev2.sqlite", "--launcher-protocol", "4", timeout=180)

    def test_busy_retries_on_next_sample(self):
        self.turns()
        with ThreadPoolExecutor(max_workers=1) as pool:
            first = pool.submit(self.exchange, ready=b"busy\n")
            second = pool.submit(self.exchange)
            self.follow(30)
            self.assertEqual(b"", first.result())
            self.assertEqual(b"commit\n", second.result())
        self.assertEqual([30], self.verified)
        self.assertFalse(self.activated)

    def test_missing_private_endpoint_does_not_count_toward_idle(self):
        self.turns()
        watcher.DATA.chmod(0o755)
        self.assertIsNone(watcher.guard_socket(self.identity[1]))
        watcher.DATA.chmod(0o700)
        self.address.unlink()
        self.address.touch()
        self.assertIsNone(watcher.guard_socket(self.identity[1]))
        self.address.unlink()

        def step():
            if self.now == 360:
                for table in ("runs", "provider_turns", "provider_threads", "runtime_requests"):
                    self.db.execute("DELETE FROM orchestration_v2_projection_" + table)
                self.db.execute("DELETE FROM orchestration_v2_effect_outbox")
                self.db.commit()

        self.follow(660, step)
        self.assertEqual([660], self.activated)
        self.preflight.assert_not_called()

    def test_staged_preflight_must_explicitly_support_handoff(self):
        self.turns()
        valid = json.loads(self.preflight.return_value)
        for change in ({"version": "other"}, {"launcherProtocol": 3}, {"status": "blocked"},
                       {"codexHandoff": True}, {"codexHandoff": 2}, {}):
            with self.subTest(change=change):
                result = valid | change
                if not change:
                    del result["codexHandoff"]
                self.preflight.return_value = json.dumps(result)
                self.now = 0
                self.marker.write_text(self.identity[3])
                with patch.object(socket.socket, "connect", side_effect=AssertionError):
                    self.follow(300)
                self.assertFalse(self.activated)
                self.assertFalse((watcher.STATE / "last").exists())

    def test_downgrade_only_uses_idle_path(self):
        self.turns()
        self.identity = (*self.identity[:2], "1.0.0-grant.10", "1.0.0-grant.2")
        self.marker.write_text(self.identity[3])
        self.snapshot.return_value = (self.identity, None, 1)
        self.assertEqual(2, watcher.check(self.identity, allow_handoff=True)["agent runs"])
        self.follow(330)
        self.assertFalse(self.activated)
        self.preflight.assert_not_called()

    def test_peer_must_match_both_pid_and_uid_before_sending(self):
        self.turns()
        for pid, uid in ((os.getpid() + 1, os.getuid()), (os.getpid(), os.getuid() + 1)):
            with self.subTest(pid=pid, uid=uid):
                self.now = 0
                self.marker.write_text(self.identity[3])
                creds = struct.pack("iII", pid, uid, os.getgid())
                with patch.object(socket.socket, "getsockopt", return_value=creds):
                    self.assertIsNone(self.guarded())
                self.assertFalse(self.activated)

    def test_ready_rechecks_db_os_target_identity_marker_and_cancellation(self):
        self.turns()

        def new_work():
            self.db.execute("INSERT INTO workflow_runs VALUES ('running')")
            self.db.commit()

        def restage():
            new = self.marker.with_suffix(".new")
            new.write_text(self.identity[3])
            new.replace(self.marker)

        def replacement_turn():
            self.db.executescript("""UPDATE orchestration_v2_projection_provider_turns
                SET payload_json=json_set(payload_json,'$.nativeTurnRef.nativeId','replacement')
                WHERE thread_id='t2';""")

        for change in (new_work, replacement_turn, lambda: setattr(self.activity, "return_value", {"terminal": 1}),
                       lambda: self.command.write_text("changed"),
                       lambda: setattr(self.snapshot, "return_value", (("b" * 32, *self.identity[1:]), None, 1)),
                       restage, lambda: watcher.record(self.key, "skipped")):
            with self.subTest(change=change):
                self.now = 0
                self.marker.write_text(self.identity[3])
                self.key = watcher.generation()
                self.db.execute("DELETE FROM workflow_runs")
                self.db.commit()
                self.activity.return_value = {}
                self.snapshot.return_value = (self.identity, None, 1)
                self.assertEqual(b"", self.guarded(before_ready=change))
                self.assertFalse(self.activated)
                self.assertNotEqual("attempted", watcher.disposition(self.key))

    def test_deadline_includes_reservation(self):
        self.turns()
        self.assertEqual(b"", self.guarded(before_ready=lambda: setattr(self, "now", 9)))
        self.assertIsNone(watcher.disposition(self.key))
        self.assertFalse(self.activated)

    def test_slow_final_check_abandons_reservation_before_claim(self):
        self.turns()

        def delayed(*_):
            self.now += 6
            return {}

        self.assertEqual(b"", self.guarded(before_ready=lambda: setattr(self.activity, "side_effect", delayed)))
        self.assertIsNone(watcher.disposition(self.key))
        self.assertFalse(self.activated)

    def test_explicit_refusal_permits_a_later_attempt(self):
        self.turns()
        self.assertEqual(b"commit\n", self.guarded(accepted=b"declined\n"))
        self.assertIsNone(watcher.disposition(self.key))
        self.assertFalse(self.verified)
        self.assertFalse(self.activated)

    def test_late_explicit_refusal_permits_a_later_attempt(self):
        self.turns()
        self.assertEqual(b"commit\n", self.guarded(accepted=b"declined\n",
                                                   before_ack=lambda: setattr(self, "now", 6)))
        self.assertIsNone(watcher.disposition(self.key))
        self.assertFalse(self.verified)
        self.assertFalse(self.activated)

    def test_lost_commit_ack_never_retries_this_staging(self):
        self.turns()
        self.assertEqual(b"commit\n", self.guarded(1000, accepted=b""))
        self.assertEqual([0], self.verified)
        self.assertEqual("attempted", watcher.disposition(self.key))
        self.assertFalse(self.activated)
        self.preflight.assert_called_once()

    def test_stale_ack_does_not_restart(self):
        self.turns()
        self.assertEqual(b"commit\n", self.guarded(before_ack=lambda: setattr(self, "now", 31)))
        self.assertEqual([31], self.verified)
        self.assertEqual("attempted", watcher.disposition(self.key))
        self.assertFalse(self.activated)

    def test_notice_after_verified_activation_even_if_commit_ack_is_late_or_lost(self):
        self.listen()
        for ack, delay in ((b"", 0), (b"requested\n", 6)):
            with self.subTest(ack=ack):
                self.marker.write_text(self.identity[3])
                self.key = watcher.generation()
                watcher.record(self.key, "notify", "coordinator")
                self.now = 0
                self.verified.clear()

                def activated():
                    self.now = delay
                    self.marker.unlink()

                with patch("subprocess.run") as send:
                    self.assertEqual(b"commit\n", self.guarded(idle=True, accepted=ack, before_ack=activated))
                    self.assertEqual([delay], self.verified)
                    send.assert_called_once()
                self.assertEqual("attempted", watcher.disposition(self.key))
                self.assertFalse(self.activated)

    def test_refused_connection_and_preflight_timeout_do_not_claim(self):
        self.turns()
        self.listener.close()
        self.preflight.side_effect = [subprocess.TimeoutExpired("preflight", 8), self.preflight.return_value]
        self.follow(30)
        self.assertEqual(2, self.preflight.call_count)
        self.assertFalse(self.activated)
        self.assertIsNone(watcher.disposition(self.key))

    def test_socket_read_timeout_never_claims_before_ready(self):
        self.turns()
        with patch.object(socket.socket, "recv", side_effect=TimeoutError) as receive:
            self.follow(0)
        receive.assert_called_once()
        self.assertFalse(self.activated)
        self.assertIsNone(watcher.disposition(self.key))

    def test_older_helper_requires_its_exact_private_entrypoint_and_scope(self):
        with tempfile.TemporaryDirectory() as root:
            proc = Path(root)
            scope = proc / "app-t3code-agents.slice" / "t3code-codex-deadbeef.scope"
            exe = watcher.RT / "versions" / "0.1.13-grant.17" / "t3"
            cmdline = proc / "cmdline"
            cmdline.write_bytes(b"t3\0__codex-host\0")
            self.assertTrue(watcher.continuing_host(proc, exe, scope))
            self.assertTrue(watcher.continuing_host(proc, exe.with_name("t3 (deleted)"), scope))
            self.assertFalse(watcher.continuing_host(proc, exe.with_name("other (deleted)"), scope))
            self.assertFalse(watcher.continuing_host(proc, exe, proc))
            self.assertFalse(watcher.continuing_host(proc, proc / "t3", scope))
            cmdline.write_bytes(b"t3\0serve\0")
            self.assertFalse(watcher.continuing_host(proc, exe, scope))

    def test_frequent_commands_use_the_first_gap(self):
        self.turns()
        self.db.execute("""INSERT INTO orchestration_v2_projection_turn_items VALUES
            ('t1','r1','command_execution','running',NULL,'p1','turn1','{}','item1')""")
        self.db.commit()

        def step():
            if self.now <= 90:
                self.assertFalse(self.verified)
                self.preflight.assert_not_called()
            self.db.execute("UPDATE orchestration_v2_projection_turn_items SET status=?",
                            ("completed" if self.now == 90 else "running",))
            self.db.commit()

        self.assertEqual(b"commit\n", self.guarded(90, step))
        self.assertEqual([90], self.verified)
        self.assertFalse(self.activated)
        self.assertEqual(1, self.log.getvalue().count("Waiting for a gap between commands."))

    def test_native_commands_can_change_until_reservation_and_keep_running(self):
        self.turns()
        self.identity = (*self.identity[:2], "0.1.13-grant.19", self.identity[3])
        self.snapshot.return_value = (self.identity, None, 1)
        self.db.executescript(COMMAND)
        self.assertEqual(1, watcher.check(self.identity)["unfinished tools"])
        self.activity.return_value = {"terminal": 1}

        def step():
            if self.now == 270:
                self.db.executescript(COMMAND.replace("cmd1", "cmd2").replace("item1", "item2"))
            if self.now == 300:
                self.activity.return_value = {}
                self.db.executescript("""UPDATE orchestration_v2_projection_turn_items
                    SET payload_json=json_set(payload_json,'$.nativeItemRef.nativeId','cmd3')
                    WHERE turn_item_id='item1'""")

        def progress():
            self.db.executescript("UPDATE orchestration_v2_projection_turn_items SET updated_at='later'")

        self.assertEqual(b"commit\n", self.guarded(300, step, before_ready=progress))
        self.assertNotIn("Waiting for a gap", self.log.getvalue())
        self.assertEqual([300], self.verified)
        self.assertFalse(self.activated)

    def test_older_server_can_reserve_at_the_first_gap(self):
        self.turns()
        self.identity = (*self.identity[:2], "0.1.13-grant.18", self.identity[3])
        self.snapshot.return_value = (self.identity, None, 1)
        self.db.executescript(COMMAND)

        def step():
            if self.now == 360:
                self.preflight.assert_not_called()
                self.db.executescript("UPDATE orchestration_v2_projection_turn_items SET status='completed'")

        self.assertEqual(b"commit\n", self.guarded(360, step))
        self.assertEqual([360], self.verified)

    def test_server_can_still_decline_running_commands(self):
        self.turns()
        self.db.executescript(COMMAND)
        self.assertEqual(b"", self.guarded(ready=b"busy\n"))
        self.preflight.assert_called_once()
        self.assertIsNone(watcher.disposition(self.key))
        self.assertFalse(self.verified)
        self.assertFalse(self.activated)

    def test_same_owner_mcp_tool_needs_a_gap_even_alongside_a_native_command(self):
        self.turns()
        self.db.executescript(COMMAND + """
            INSERT INTO orchestration_v2_projection_turn_items VALUES
                ('t1','r1','dynamic_tool','running',NULL,'p1','turn1',
                 '{"nativeItemRef":{"driver":"codex","nativeId":"mcp"}}','tool');
        """)

        def step():
            if self.now == 360:
                self.activity.return_value = {"terminal": 1}
            if self.now == 390:
                self.activity.return_value = {}
            if self.now == 750:
                self.preflight.assert_not_called()
                self.db.executescript("""UPDATE orchestration_v2_projection_turn_items
                    SET status='completed' WHERE type='dynamic_tool'""")

        self.assertEqual(b"commit\n", self.guarded(750, step))
        self.assertEqual([750], self.verified)
        self.assertEqual(2, self.log.getvalue().count("Waiting for a gap between commands."))

    def test_unidentified_and_ambiguous_commands_do_not_reserve(self):
        self.turns()
        self.preflight.side_effect = AssertionError("Unexpected reservation")
        change_id = """UPDATE orchestration_v2_projection_turn_items
            SET payload_json=json_set(payload_json,'$.nativeItemRef.nativeId',{})"""
        for change in (
            "UPDATE orchestration_v2_projection_turn_items SET payload_json='{}'",
            """UPDATE orchestration_v2_projection_turn_items SET payload_json=
                json_set(payload_json,'$.nativeItemRef.driver','other')""",
            *(change_id.format(value) for value in ("NULL", "''", "'  '", "42", "json('[]')")),
            COMMAND.replace("item1", "duplicate"),
            "UPDATE orchestration_v2_projection_turn_items SET provider_thread_id='p2'",
            "UPDATE orchestration_v2_projection_turn_items SET provider_turn_id='turn2'",
            "UPDATE orchestration_v2_projection_turn_items SET run_id='r2'",
            "UPDATE orchestration_v2_projection_turn_items SET thread_id='t2'",
        ):
            with self.subTest(change=change):
                self.now = 0
                self.marker.write_text(self.identity[3])
                self.db.executescript("DELETE FROM orchestration_v2_projection_turn_items;" + COMMAND + change)
                self.follow(330)
                self.preflight.assert_not_called()
                self.assertFalse(self.activated)

    def test_unsupported_host_logs_once_and_recovery_reserves_immediately(self):
        self.turns()
        self.host.side_effect = watcher.Cancel("Codex host is outside its durable scope.")

        def step():
            if self.now == 360:
                self.host.side_effect = None

        self.assertEqual(b"commit\n", self.guarded(360, step))
        self.assertEqual([360], self.verified)
        log = self.log.getvalue()
        self.assertEqual(1, log.count("Codex host is outside its durable scope."))
        self.assertEqual(1, log.count(f"Watching {self.identity[2]} ->"))

    def test_distinct_sessions_need_distinct_host_scopes(self):
        self.turns()
        self.db.executescript("""
            INSERT INTO orchestration_v2_projection_provider_sessions VALUES ('session2','custom','codex','running');
            UPDATE orchestration_v2_projection_provider_threads SET provider_session_id='session2' WHERE thread_id='t2';
        """)
        with self.assertRaisesRegex(watcher.Cancel, "Shared Codex host scope"):
            watcher.check(self.identity, allow_handoff=True)
        hosts = (self.host.return_value, watcher.Host(self.base / "scope2", 73, "200"))
        self.host.side_effect = hosts
        self.assertEqual(hosts, watcher.check(self.identity, allow_handoff=True).hosts)

    def test_command_during_reservation_blocks_commit(self):
        self.turns()

        def command():
            self.db.execute("""INSERT INTO orchestration_v2_projection_turn_items VALUES
                ('t1','r1','command_execution','running',NULL,'p1','turn1','{}','item1')""")
            self.db.commit()

        self.assertEqual(b"", self.guarded(before_ready=command))
        self.assertIsNone(watcher.disposition(self.key))
        self.assertFalse(self.verified)

    def test_native_command_identities_are_pinned_until_commit(self):
        self.turns()
        for initial, change in (
            ("", COMMAND),
            (COMMAND, COMMAND.replace("cmd1", "cmd2").replace("item1", "item2")),
            (COMMAND, "UPDATE orchestration_v2_projection_turn_items SET status='completed'"),
            (COMMAND, "UPDATE orchestration_v2_projection_turn_items SET turn_item_id='replacement'"),
            (COMMAND, """UPDATE orchestration_v2_projection_turn_items
                SET payload_json=json_set(payload_json,'$.nativeItemRef.nativeId','replacement')"""),
            (COMMAND, """UPDATE orchestration_v2_projection_turn_items
                SET thread_id='t2',run_id='r2',provider_thread_id='p2',provider_turn_id='turn2'"""),
            (COMMAND, "UPDATE orchestration_v2_projection_turn_items SET type='dynamic_tool'"),
        ):
            with self.subTest(change=change):
                self.now = 0
                self.marker.write_text(self.identity[3])
                self.key = watcher.generation()
                self.db.executescript("DELETE FROM orchestration_v2_projection_turn_items;" + initial)
                self.assertEqual(b"", self.guarded(before_ready=lambda: self.db.executescript(change)))
                self.assertIsNone(watcher.disposition(self.key))
                self.assertFalse(self.verified)
                self.assertFalse(self.activated)

    def test_unlinked_monitor_must_still_match_this_server_and_installed_bytes(self):
        runtime = self.base / "versions" / self.identity[2]
        binary = runtime / "resource-monitor/linux-x64/t3-resource-monitor"
        binary.parent.mkdir(parents=True)
        binary.write_bytes(b"monitor")
        # Keep a reference to the original inode, as /proc/<pid>/exe does.
        original = self.stack.enter_context(binary.open("rb"))
        binary.unlink()
        binary.write_bytes(b"monitor")
        binary.chmod(0o700)
        proc, parent = self.base / "13", self.base / "12"
        proc.mkdir()
        parent.mkdir()
        (proc / "exe").symlink_to(f"/proc/self/fd/{original.fileno()}")
        (proc / "cmdline").write_bytes(os.fsencode(binary) + b"\0")
        (parent / "exe").symlink_to(runtime / "t3")
        (parent / "cmdline").write_bytes(os.fsencode(runtime / "t3") + b"\0__process-launcher\0")
        (parent / "stat").write_text("12 (launcher) S 11 0")
        def known():
            return watcher.reinstalled_monitor(proc, Path(f"{binary} (deleted)"), runtime, "12", "11")
        self.assertTrue(known())
        (parent / "stat").write_text("12 (launcher) S 14 0")
        self.assertFalse(known())
        (parent / "stat").write_text("12 (launcher) S 11 0")
        (proc / "cmdline").write_bytes(os.fsencode(binary) + b"\0extra\0")
        self.assertFalse(known())
        (proc / "cmdline").write_bytes(os.fsencode(binary) + b"\0")
        for mode in (0o600, 0o720, 0o702):
            binary.chmod(mode)
            self.assertFalse(known())
        binary.chmod(0o700)
        linked = binary.rename(binary.with_name(binary.name + " (deleted)"))
        binary.symlink_to(linked)
        self.assertFalse(known())
        binary.unlink()
        binary.write_bytes(b"monitor")
        binary.chmod(0o700)
        self.assertTrue(known())
        (proc / "exe").unlink()
        (proc / "exe").symlink_to(linked)
        self.assertFalse(known())
        (proc / "exe").unlink()
        (proc / "exe").symlink_to(f"/proc/self/fd/{original.fileno()}")
        binary.write_bytes(b"changed")
        self.assertFalse(known())
        binary.unlink()
        self.assertFalse(known())

    def preview_tree(self, server):
        proc = self.base / "proc"
        groups = self.base / "cgroups"
        self.stack.enter_context(patch.object(watcher, "CGROUPS", groups))
        moved = groups / "app.slice/app-org.chromium.Chromium-71.scope/cgroup.procs"
        moved.parent.mkdir(parents=True)
        moved.write_text("71\n")
        exe = self.base / "tools/chrome-headless-shell/linux64/158.0.8127.88/chrome-headless-shell"
        profile = watcher.DATA / "server-browser/profiles/default"
        flags = f"--remote-debugging-pipe --user-data-dir={profile}"

        def process(pid, parent, args, children="", executable=exe):
            root = proc / pid
            task = root / "task" / pid
            task.mkdir(parents=True, exist_ok=True)
            (task / "children").write_text(children)
            (root / "exe").unlink(missing_ok=True)
            (root / "exe").symlink_to(executable)
            (root / "cgroup").write_text("0::/app.slice/app-org.chromium.Chromium-71.scope\n")
            (root / "stat").write_text(f"{pid} (chrome-headless) S {parent} 1 1 0")
            (root / "cmdline").write_bytes(f"{executable} --headless {args}\0".encode())

        process("71", server, flags, "72 73")
        process("72", "71", "--type=zygote", "74")
        process("73", "71", "--type=utility --utility-sub-type=network.mojom.NetworkService")
        process("74", "72", "--type=gpu-process")
        return proc, moved, profile, flags, process

    def test_only_an_empty_server_owned_preview_browser_can_be_idle(self):
        server = "70"
        proc, moved, profile, flags, process = self.preview_tree(server)
        # Chromium can move just the browser process into its own systemd scope.
        helpers = {"72", "73", "74"}
        self.preflight.return_value = ""
        self.assertTrue(watcher.warm_preview(server, helpers, proc))
        self.assertTrue(watcher.warm_preview(server, helpers | {"71"}, proc))
        self.assertFalse(watcher.warm_preview("99", helpers, proc))
        self.assertFalse(watcher.warm_preview(server, helpers | {"75"}, proc))
        self.preflight.return_value = 'tcp ESTAB 0 0 local remote users:(("chrome",pid=73,fd=8))'
        self.assertFalse(watcher.warm_preview(server, helpers, proc))
        # A relaunched network helper inherits the browser's new scope.
        original = helpers - {"73"}
        moved.write_text("71\n73\n")
        # A concurrent exit can make /proc omit another, still active child.
        (proc / "71/task/71/children").write_text("72")
        self.assertFalse(watcher.warm_preview(server, original, proc))
        (proc / "71/task/71/children").write_text("72 73")
        self.assertFalse(watcher.warm_preview(server, original, proc))
        self.preflight.return_value = ""
        self.assertTrue(watcher.warm_preview(server, original, proc))

        def replace_during_socket_scan(*args):
            moved.write_text("71\n75\n")
            return 'tcp ESTAB 0 0 local remote users:(("chrome",pid=75,fd=8))'

        with patch.object(watcher, "output", side_effect=replace_during_socket_scan) as scan:
            self.assertFalse(watcher.warm_preview(server, original, proc))
            scan.assert_called_once_with("ss", "-Hntaup")
        moved.write_text("71\n73\n")
        (proc / "73/cgroup").write_text("0::/app.slice/other.scope\n")
        self.assertFalse(watcher.warm_preview(server, original, proc))
        (proc / "73/cgroup").write_text("0::/app.slice/app-org.chromium.Chromium-71.scope\n")
        moved.write_text("71\n")
        # An active page on another browser thread must block even outside this scope.
        extra = proc / "71/task/80"
        extra.mkdir()
        (extra / "children").write_text("75")
        process("75", "71", "--type=renderer")
        self.assertFalse(watcher.warm_preview(server, helpers, proc))
        self.assertFalse(watcher.warm_preview(server, helpers | {"75"}, proc))
        (extra / "children").write_text("")
        for args in ("--type=renderer", "--type=utility", "--type=unknown", ""):
            process("74", "72", args)
            self.assertFalse(watcher.warm_preview(server, helpers, proc))
        process("74", "72", "--type=gpu-process", executable=self.base / "other")
        self.assertFalse(watcher.warm_preview(server, helpers, proc))
        process("74", "72", "--type=gpu-process")
        for args in (flags + " --single-process", "--user-data-dir=/tmp/unrelated --remote-debugging-pipe",
                     "--remote-debugging-pipe", f"--user-data-dir={profile}"):
            process("71", server, args, "72 73")
            self.assertFalse(watcher.warm_preview(server, helpers, proc))

    def test_preview_audio_requires_idle_browser_connections_and_no_audio_device(self):
        server = "70"
        proc, moved, _, flags, process = self.preview_tree(server)
        exe = (proc / "71/exe").readlink()
        helpers = {"72", "73", "74"}
        # A persistent profile can launch audio after Chromium moved to its own scope.
        moved.write_text("71\n75\n")
        process("71", server, flags, "72 73 75")
        audio = "--type=utility --utility-sub-type=audio.mojom.AudioService"
        process("75", "71", audio)
        for pid in helpers:
            (proc / pid / "fd").mkdir()

        def link(pid, fd, target):
            entry = proc / pid / "fd" / str(fd)
            entry.parent.mkdir(exist_ok=True)
            entry.unlink(missing_ok=True)
            entry.symlink_to(target)
            return entry

        for pid in ("71", "75"):
            link(pid, 0, "/dev/null")
            link(pid, 1, "socket:[10]")
            link(pid, 2, "socket:[20]")
        link("71", 6, "socket:[30]")
        link("75", 5, "socket:[31]")
        link("75", 7, exe.parent / "icudtl.dat")
        link("75", 8, "anon_inode:[eventpoll]")
        link("75", 9, "pipe:[40]")
        link("75", 10, "pipe:[40]")
        logs = "u_str ESTAB 0 0 * 10 * 11\nu_str ESTAB 0 0 * 20 * 21\n"
        ipc = "u_str ESTAB 0 0 * 31 * 30\nu_str ESTAB 0 0 * 30 * 31\n"

        def idle(unix=logs + ipc, network=""):
            def scan(command, flags):
                self.assertEqual(command, "ss")
                return {"-Hnxa": unix, "-Hntaup": network}[flags]
            with patch.object(watcher, "output", side_effect=scan):
                return watcher.warm_preview(server, helpers, proc)

        self.assertTrue(idle())
        self.assertFalse(idle(network='tcp ESTAB 0 0 local remote users:(("chrome",pid=73,fd=8))'))
        self.assertFalse(idle(logs))
        self.assertFalse(idle(logs + ipc.replace("* 31 * 30", "* 31 * 99")))
        self.assertFalse(idle(logs + ipc.replace("0 0 * 31", "1 0 * 31")))
        self.assertFalse(idle(logs + ipc.replace("0 0 * 30", "0 1 * 30")))
        self.assertFalse(idle(logs + ipc.replace("* 31 * 30", "* 31 /run/user/1/pulse/native 30")))
        self.assertFalse(idle(logs + ipc.replace("* 30 * 31", "/run/user/1/pulse/native 30 * 31")))
        link("71", 1, "socket:[12]")
        self.assertFalse(idle())
        link("71", 1, "socket:[10]")
        for target in ("/dev/snd/pcmC0D0p", "/dev/snd/pcmC0D0c", "/memfd:pipewire (deleted)",
                       "pipe:[50]", "socket:[60]", "/tmp/capture.raw"):
            with self.subTest(target=target):
                extra = link("75", 11, target)
                self.assertFalse(idle())
                extra.unlink()
        process("75", "71", audio + " --utility-sub-type=network.mojom.NetworkService")
        self.assertFalse(idle())
        process("71", server, flags, "72 73")
        process("72", "71", "--type=zygote", "74 75")
        process("75", "72", audio)
        self.assertFalse(idle())
        process("72", "71", "--type=zygote", "74")
        process("71", server, flags, "72 73 75 76")
        process("75", "71", audio)
        process("76", "71", audio)
        (proc / "76/fd").symlink_to(proc / "75/fd")
        moved.write_text("71\n75\n76\n")
        self.assertFalse(idle())
        process("76", "71", "--type=renderer")
        self.assertFalse(idle())
        process("71", server, flags, "72 73 75")
        moved.write_text("71\n75\n")
        self.assertTrue(idle())
        (proc / "75/fd").rename(proc / "75/missing")
        self.assertFalse(idle())
        (proc / "75/missing").rename(proc / "75/fd")

        for stage in ("-Hnxa", "-Hntaup"):
            def open_during_scan(command, flags):
                if flags == stage:
                    link("75", 11, "/dev/snd/pcmC0D0p")
                return logs + ipc if flags == "-Hnxa" else ""

            with self.subTest(stage=stage), patch.object(watcher, "output", side_effect=open_during_scan):
                self.assertFalse(watcher.warm_preview(server, helpers, proc))
            (proc / "75/fd/11").unlink()

        # A download can resume on the existing network process during the audio check.
        downloading = False

        def resume_during_scan(command, flags):
            nonlocal downloading
            if flags == "-Hnxa":
                downloading = True
                return logs + ipc
            return 'tcp ESTAB 0 0 local remote users:(("chrome",pid=73,fd=8))' if downloading else ""

        with patch.object(watcher, "output", side_effect=resume_during_scan):
            self.assertFalse(watcher.warm_preview(server, helpers, proc))

        # Activity can also start on an existing IPC socket without changing any fd.
        network_checked = False

        def enqueue_during_network_scan(command, flags):
            nonlocal network_checked
            if flags == "-Hntaup":
                network_checked = True
                return ""
            return logs + (ipc.replace("0 0 * 31", "1 0 * 31") if network_checked else ipc)

        with patch.object(watcher, "output", side_effect=enqueue_during_network_scan):
            self.assertFalse(watcher.warm_preview(server, helpers, proc))

        def connect_after_network_scan(command, flags):
            if flags == "-Hntaup":
                link("73", 12, "socket:[80]")
                return ""
            return logs + ipc

        with patch.object(watcher, "output", side_effect=connect_after_network_scan):
            self.assertFalse(watcher.warm_preview(server, helpers, proc))

    def test_preview_scope_must_stay_stable_during_inspection(self):
        service = self.base / "t3code.service"
        scope = self.base / "app-t3code.slice/app-t3code-agents.slice/t3code-preview-browser-deadbeef.scope"
        scope.mkdir(parents=True)
        members = scope / "cgroup.procs"
        members.write_text("123\n")

        def join_during_scan(server, pids):
            members.write_text("123\n456\n")
            return True

        with patch.object(watcher, "warm_preview", side_effect=join_during_scan):
            self.assertEqual({"active or unverified preview": 1}, watcher.agent_children(service, self.identity[2]))

    def test_new_preview_activity_at_reservation_blocks_the_commit(self):
        self.turns()
        service = self.base / "t3code.service"
        scope = self.base / "app-t3code.slice/app-t3code-agents.slice/t3code-preview-browser-deadbeef.scope"
        scope.mkdir(parents=True)
        (scope / "cgroup.procs").write_text("123\n")

        def activity(group, port, current, hosts, server):
            self.assertEqual(self.identity[1], server)
            return watcher.agent_children(service, current, (), server)

        self.activity.side_effect = activity
        with patch.object(watcher, "warm_preview", return_value=True) as warm:
            self.assertEqual(b"", self.guarded(before_ready=lambda: setattr(warm, "return_value", False)))
        self.assertIn("Work changed during reservation", self.log.getvalue())
        self.assertIsNone(watcher.disposition(self.key))

    def test_status_shows_preview_and_unresolved_link_together(self):
        self.turns()
        self.db.executescript(SETTLED_LINK + """
            UPDATE orchestration_v2_projection_threads SET payload_json='{}' WHERE thread_id='old';
        """)
        service = self.base / "t3code.service"
        scope = self.base / "app-t3code.slice/app-t3code-agents.slice/t3code-preview-browser-deadbeef.scope"
        scope.mkdir(parents=True)
        (scope / "cgroup.procs").write_text("123\n")
        self.activity.side_effect = lambda group, port, current, hosts, server: watcher.agent_children(
            service, current, (), server)
        with patch.object(watcher, "warm_preview", return_value=False), patch("sys.argv", ["t3-restart-when-idle"]):
            watcher.main()
            self.follow(2 * watcher.WINDOW)
        sample = next(line for line in self.log.getvalue().splitlines() if line.startswith("Current sample"))
        self.assertIn("1 blocking link request", sample)
        self.assertIn("1 active or unverified preview", sample)
        self.assertFalse(self.activated)
        self.assertIsNone(watcher.disposition(self.key))

    def test_only_verified_durable_scope_can_carry_terminal_workers(self):
        service = self.base / "t3code.service"
        root = self.base / "app-t3code.slice" / "app-t3code-agents.slice"
        scope = root / "t3code-codex-deadbeef.scope"
        scope.mkdir(parents=True)
        members = scope / "cgroup.procs"
        members.write_text(f"{os.getpid()}\n")
        # Use our test process as a busy member, with its actual executable and stat.
        self.assertEqual({"agent child processes": 1}, watcher.agent_children(service, self.identity[2]))
        host = watcher.Host(scope, os.getpid(), "123")
        self.assertEqual({}, watcher.agent_children(service, self.identity[2], (host,)))
        for parent in (root, root / "app-t3code-agents-abc123.slice"):
            other = parent / "t3code-codex-01234567.scope"
            other.mkdir(parents=True)
            (other / "cgroup.procs").write_text(f"{os.getpid()}\n")
            self.assertEqual({"agent child processes": 1}, watcher.agent_children(service, self.identity[2], (host,)))
            (other / "cgroup.procs").unlink()
        members.write_text("")
        with self.assertRaises(watcher.Cancel):
            watcher.agent_children(service, self.identity[2], (host,))

    def test_session_lock_owner_must_be_the_durable_host(self):
        service = Path("/sys/fs/cgroup/app.slice/t3code.service")
        scope = service.parent / "app-t3code.slice/app-t3code-agents.slice/t3code-codex-deadbeef.scope"
        session = "provider-session:custom:shared"
        key = hashlib.sha256(f'["{watcher.DATA.resolve()}","{session}"]'.encode()).hexdigest()
        listener = self.stack.enter_context(socket.socket(socket.AF_UNIX))
        listener.bind(f"\0/tmp/t3-codex-{os.getuid()}-{key[:40]}")
        listener.listen(8)
        proc = self.base / str(os.getpid())
        proc.mkdir()
        (proc / "stat").write_text(f"{os.getpid()} (host) S " + "0 " * 18 + "12345")
        (proc / "exe").symlink_to(watcher.RT / "versions" / self.identity[2] / "t3")
        (proc / "cmdline").write_bytes(b"t3\0__codex-host\0")
        (proc / "cgroup").write_text("0::/" + str(scope.relative_to("/sys/fs/cgroup")))
        self.assertEqual(self.lookup(service, session, self.base), watcher.Host(scope, os.getpid(), "12345"))
        with self.assertRaises(OSError):
            self.lookup(service, session + "-other", self.base)
        (proc / "cmdline").write_bytes(b"t3\0serve\0")
        with self.assertRaises(watcher.Cancel):
            self.lookup(service, session, self.base)
        (proc / "cmdline").write_bytes(b"t3\0__codex-host\0")
        (proc / "cgroup").write_text("0::/app.slice/app-t3code.slice/app-t3code-agents.slice/"
                                      "app-t3code-agents-abc123.slice/t3code-codex-deadbeef.scope")
        with self.assertRaises(watcher.Cancel):
            self.lookup(service, session, self.base)

    def test_replaced_host_cancels_final_check(self):
        self.turns()

        def change():
            self.host.return_value = self.host.return_value._replace(start=str(self.now))

        self.assertEqual(b"", self.guarded(before_ready=change))
        self.assertEqual(0, self.now - watcher.SAMPLE)
        self.assertIsNone(watcher.disposition(self.key))
        self.assertFalse(self.verified)

    def test_only_stable_accepted_turns_can_handoff(self):
        self.turns()
        self.assertTrue(watcher.check(self.identity))
        for kind in ("user_input", "command", "file-change", "permission"):
            self.db.execute("UPDATE orchestration_v2_projection_runtime_requests SET kind=?", (kind,))
            self.db.commit()
            self.assertIsInstance(watcher.check(self.identity, allow_handoff=True), watcher.Handoff)
        self.db.execute("""INSERT INTO orchestration_v2_projection_turn_items VALUES
            ('t1','r1','approval_request','waiting',NULL,'p1','turn1','{"requestId":"q"}','item1')""")
        self.db.commit()
        self.assertIsInstance(watcher.check(self.identity, allow_handoff=True), watcher.Handoff)
        self.db.execute("DELETE FROM orchestration_v2_projection_turn_items")
        self.db.execute("DELETE FROM orchestration_v2_projection_runtime_requests")
        self.db.execute("DELETE FROM orchestration_v2_effect_outbox")
        self.db.commit()
        self.assertIsInstance(watcher.check(self.identity, allow_handoff=True), watcher.Handoff)

    def test_unmatched_and_unrelated_work_blocks_handoff(self):
        for sql in (
            "UPDATE orchestration_v2_projection_runs SET status='starting' WHERE run_id='r2'",
            "UPDATE orchestration_v2_projection_runs SET payload_json='{}' WHERE run_id='r2'",
            "UPDATE orchestration_v2_projection_run_attempts SET status='superseded'",
            "UPDATE orchestration_v2_projection_provider_turns SET payload_json='{}'",
            "UPDATE orchestration_v2_projection_provider_turns SET payload_json=json_set(payload_json,'$.promptDropped',1)",
            "UPDATE orchestration_v2_projection_provider_turns SET run_attempt_id='a1' WHERE thread_id='t2'",
            COMMAND + """UPDATE orchestration_v2_projection_provider_turns SET payload_json=
                json_set(payload_json,'$.nativeTurnRef.nativeId','turn-1') WHERE thread_id='t2'""",
            "UPDATE orchestration_v2_projection_provider_threads SET driver='claude' WHERE thread_id='t2'",
            "UPDATE orchestration_v2_projection_provider_threads SET payload_json=json_set(payload_json,'$.pendingBackgroundTasks',json('[1]'))",
            "UPDATE orchestration_v2_projection_provider_sessions SET status='stopped'",
            "INSERT INTO orchestration_v2_projection_provider_turns SELECT * FROM orchestration_v2_projection_provider_turns LIMIT 1",
            "INSERT INTO orchestration_v2_projection_provider_threads (status,payload_json) VALUES ('active','{}')",
            "UPDATE orchestration_v2_projection_runtime_requests SET kind='dynamic_tool_call'",
            "UPDATE orchestration_v2_projection_runtime_requests SET provider_turn_id='turn2'",
            "UPDATE orchestration_v2_projection_runtime_requests SET payload_json=json_set(payload_json,'$.responseCapability.type','message')",
            "UPDATE orchestration_v2_projection_runtime_requests SET payload_json=json_set(payload_json,'$.responseCapability.providerSessionId','other')",
            "INSERT INTO orchestration_v2_effect_outbox VALUES ('start','t1','provider-turn.start','running','{}')",
            "INSERT INTO orchestration_v2_effect_outbox VALUES ('steer','t2','provider-turn.steer','pending','{}')",
            "INSERT INTO orchestration_v2_projection_subagents (status) VALUES ('running')",
            "INSERT INTO orchestration_v2_projection_turn_items (type,status) VALUES ('dynamic_tool','pending')",
            "INSERT INTO orchestration_v2_projection_turn_items (type,status) VALUES ('command_execution','waiting')",
            "INSERT INTO orchestration_v2_projection_turn_items VALUES ('t1','r2','command_execution','running',NULL,'p1','turn1','{}','item1')",
            "INSERT INTO orchestration_v2_projection_turn_items VALUES ('t1','r1','dynamic_tool','running',NULL,'p1','turn2','{}','item1')",
            "UPDATE orchestration_v2_projection_threads SET archived_at='now' WHERE thread_id='t2'",
            "UPDATE orchestration_v2_projection_threads SET deleted_at='now' WHERE thread_id='t2'",
            "UPDATE orchestration_v2_projection_threads SET payload_json=json_object('snoozedUntil','later')",
            "UPDATE orchestration_v2_projection_threads SET payload_json=json_object('settledAt','now')",
            "UPDATE orchestration_v2_projection_threads SET payload_json=json_object('creationSource','provider','lineage',json_object('relationshipToParent','subagent'))",
            "INSERT INTO orchestration_v2_projection_turn_items (thread_id, run_id, type, status) VALUES ('t2','r2','run_interrupt_request','completed')",
            "INSERT INTO orchestration_v2_projection_turn_items (type,status) VALUES ('compaction','running')",
            "INSERT INTO orchestration_v2_projection_turn_items (type,status) VALUES ('web_search','running')",
            "INSERT INTO orchestration_v2_projection_turn_items (type,status) VALUES ('approval_request','waiting')",
            "INSERT INTO orchestration_v2_thread_launch_workflows VALUES ('running')",
            "INSERT INTO workflow_runs VALUES ('running')",
            "INSERT INTO scheduled_task_webhook_pending VALUES ('event')",
            "INSERT INTO scheduled_tasks VALUES (1, datetime('now','+1 minute'))",
        ):
            with self.subTest(sql=sql):
                with closing(sqlite3.connect(":memory:")) as db:
                    db.executescript(SCHEMA + RUNNING + sql)
                    self.assertIsNone(watcher.handoff(db, watcher.work(db)))


if __name__ == "__main__":
    unittest.main()
