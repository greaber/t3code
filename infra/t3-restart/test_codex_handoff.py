"""Opt-in Linux integration test with a packaged T3 CLI, native Codex and a local Responses stub."""
from contextlib import closing, contextmanager, suppress
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import ctypes
import json
import os
from pathlib import Path
import select
import shlex
import shutil
import signal
import socket
import sqlite3
import subprocess
import tempfile
import threading
import time
import unittest
import uuid


def wait_for_write(directory, proc, read, timeout):
    """The CLI and SQLite publish in another process. Subscribe before checking state."""
    libc = ctypes.CDLL(None, use_errno=True)
    fd = libc.inotify_init1(os.O_CLOEXEC | os.O_NONBLOCK)
    if fd < 0:
        raise OSError(ctypes.get_errno(), "inotify_init1")
    try:
        # IN_MODIFY (including WAL writes), IN_CLOSE_WRITE, IN_MOVED_TO, IN_CREATE.
        if libc.inotify_add_watch(fd, os.fsencode(directory), 0x002 | 0x008 | 0x080 | 0x100) < 0:
            raise OSError(ctypes.get_errno(), "inotify_add_watch")
        with os.fdopen(os.pidfd_open(proc.pid), "rb", buffering=0) as exited:
            deadline = time.monotonic() + timeout
            while proc.poll() is None:
                if result := read():
                    return result
                remaining = deadline - time.monotonic()
                if remaining <= 0 or not select.select([fd, exited], [], [], remaining)[0]:
                    raise TimeoutError(f"Timed out waiting for {read.__name__}")
                with suppress(BlockingIOError):
                    os.read(fd, 65536)
            raise RuntimeError(f"Server exited with {proc.returncode} waiting for {read.__name__}")
    finally:
        os.close(fd)


@unittest.skipUnless(os.getenv("T3_HANDOFF_CLI") and os.getenv("T3_HANDOFF_CODEX"),
                     "requires the packaged Linux CLI and native Codex")
class LiveHandoff(unittest.TestCase):
    def test_running_turns_keep_commands_and_mcp(self):
        self.exercise(delegated=False)

    def test_coordinator_keeps_child_question_and_queued_input_across_two_restarts(self):
        self.exercise(delegated=True)

    def exercise(self, *, delegated):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            base = home / "t3"
            data, runtime = base / "userdata", base / "runtime"
            repo, codex = home / "project", home / ".codex"
            for path in (repo, codex, data, runtime, home / "run"):
                path.mkdir(mode=0o700, parents=True)
            with socket.socket() as sock:
                sock.bind(("127.0.0.1", 0))
                port = sock.getsockname()[1]
            # No real config, accounts or provider traffic. Both tools and the model use loopback.
            env = dict(HOME=tmp, PATH="/usr/bin:/bin", SHELL="/bin/bash", LANG="C.UTF-8",
                       XDG_RUNTIME_DIR=str(home / "run"), T3CODE_HOME=str(base),
                       T3CODE_HOST="127.0.0.1", T3CODE_PORT=str(port), T3CODE_NO_BROWSER="true",
                       T3CODE_DURABLE_CODEX="1", T3CODE_RESTART_READINESS="1", T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD="true",
                       T3CODE_TELEMETRY_ENABLED="0", HTTP_PROXY="http://127.0.0.1:1",
                       HTTPS_PROXY="http://127.0.0.1:1", NO_PROXY="localhost,127.0.0.1")
            source = Path(os.environ["T3_HANDOFF_CLI"]).resolve(strict=True)
            native = Path(os.environ["T3_HANDOFF_CODEX"]).resolve(strict=True)
            version = subprocess.check_output([source, "--version"], env=env, text=True,
                                              timeout=15).strip().removeprefix("t3 v")
            self.assertRegex(version, r"^\d+\.\d+\.\d+-grant\.\d+$")
            install = runtime / "versions" / version
            install.mkdir(parents=True)
            cli = install / "t3"
            shutil.copy2(source, cli)
            for name in ("client", "lib", "node_modules", "resource-monitor"):
                (install / name).symlink_to(source.parent / name)
            (install / ".install-complete").write_text(version)
            (runtime / "service-state.json").write_text(json.dumps(dict(protocol=4, activeVersion=version)))
            (data / "settings.json").write_text(json.dumps(dict(
                continueThreadsAfterServerUpdate=True,
                providerInstances={"codex": dict(driver="codex", enabled=True,
                                                  config=dict(binaryPath=str(native), homePath=str(codex)))})))
            subprocess.run(["git", "init", "-q"], env=env, cwd=repo, check=True)
            subprocess.run(["git", "-c", "user.email=test@example.invalid", "-c", "user.name=Fixture",
                            "commit", "-qm", "root", "--allow-empty"], env=env, cwd=repo, check=True)
            released = threading.Event()
            ready = threading.Condition()
            commands, replies = [], []
            coordinator = []

            class Responses(BaseHTTPRequestHandler):
                def log_message(self, *_):
                    pass

                def do_GET(self):
                    if not self.path.startswith("/hold/"):
                        return self.send_error(404)
                    with ready:
                        commands.append(self.path)
                        ready.notify_all()
                    self.send_response(200 if released.wait(30) else 408)
                    self.end_headers()
                    with suppress(BrokenPipeError, ConnectionResetError):
                        self.wfile.write(self.path.encode())

                def do_POST(self):
                    if not self.path.endswith("/responses"):
                        return self.send_error(404)
                    body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                    thread = str(uuid.UUID(body["prompt_cache_key"]))
                    outputs = [str(x["output"]) for x in body["input"]
                               if x["type"] in ("function_call_output", "custom_tool_call_output")]
                    self.send_response(200)
                    self.send_header("Content-Type", "text/event-stream")
                    self.end_headers()

                    def send(kind, **fields):
                        data = json.dumps(dict(type=kind, **fields))
                        self.wfile.write(f"event: {kind}\ndata: {data}\n\n".encode())

                    key = uuid.uuid4().hex
                    response = dict(id="resp_" + key, object="response", status="in_progress", output=[])
                    send("response.created", response=response)
                    if delegated and not outputs:
                        if not coordinator:
                            coordinator.append(thread)
                            target = dict(providerInstanceId="codex", model="gpt-6.3-astra",
                                          options=dict(reasoningEffort="xhigh"))
                            namespace, name = "mcp__t3_code_direct", "delegate_task"
                            arguments = dict(task="child", target=target)
                        else:
                            namespace, name = "functions", "request_user_input_async"
                            arguments = dict(questions=[dict(title="Which branch?", options=["A", "B"])])
                        item = dict(type="function_call", id="fc_" + key, call_id="call_" + key,
                                    namespace=namespace, name=name, arguments=json.dumps(arguments))
                        send("response.output_item.added", output_index=0, item={**item, "arguments": ""})
                    elif len(outputs) in (0, 2):
                        item = dict(type="custom_tool_call", id="ct_" + key, call_id="call_" + key,
                                    namespace="functions", name="exec",
                                    input="text((await tools.mcp__t3_code__t3_environment_read({})).structuredContent.serverVersion)")
                        send("response.output_item.added", output_index=0, item={**item, "input": ""})
                    elif len(outputs) == 1:
                        hold = (f'import os, urllib.request as u; url = "{origin}/hold/{thread}/" + str(os.getpid()); '
                                'print(u.urlopen(url, timeout=35).read().decode())')
                        command = shlex.join(["python3", "-c", hold])
                        item = dict(type="function_call", id="fc_" + key, call_id="call_" + key,
                                    name="exec_command", arguments=json.dumps(dict(cmd=command, yield_time_ms=30000)))
                        send("response.output_item.added", output_index=0, item={**item, "arguments": ""})
                    else:
                        replies.append((thread, outputs))
                        item = dict(type="message", role="assistant", id="msg_" + key, status="completed",
                                    content=[dict(type="output_text", text="done", annotations=[])])
                    send("response.output_item.done", output_index=0, item=item)
                    send("response.completed", response={**response, "status": "completed", "output": [item]})

            def read_database():
                return closing(sqlite3.connect((data / "statev2.sqlite").as_uri() + "?mode=ro", uri=True))

            def turns():
                with read_database() as db:
                    return db.execute("""
                        SELECT a.run_id, a.attempt_id, t.provider_turn_id,
                               json_extract(a.payload_json,'$.nativeThreadId'), i.turn_item_id,
                               r.status, a.status, t.status, i.status
                        FROM orchestration_v2_projection_runs r
                        LEFT JOIN orchestration_v2_projection_run_attempts a ON a.run_id=r.run_id
                        LEFT JOIN orchestration_v2_projection_provider_turns t ON t.run_attempt_id=a.attempt_id
                        LEFT JOIN orchestration_v2_projection_turn_items i ON i.provider_turn_id=t.provider_turn_id
                            AND i.type='command_execution'
                        ORDER BY r.run_id
                    """).fetchall()

            def started():
                """Without the queued follow-up."""
                return [row for row in turns() if row[4]]

            seen = set()

            def waiting_work():
                """What a restart has to keep beside the running turns: an open question and its notice, and a queued follow-up."""
                with read_database() as db:
                    questions = db.execute("""
                        SELECT q.runtime_request_id, m.message_id FROM orchestration_v2_projection_runtime_requests q
                        LEFT JOIN orchestration_v2_projection_messages m
                          ON m.message_id LIKE 'message:delegated-task-question:%:' || q.runtime_request_id
                        WHERE q.status='pending'
                    """).fetchall()
                    queued = db.execute("SELECT run_id FROM orchestration_v2_projection_runs WHERE status='queued'").fetchall()
                if len(questions) == len(queued) == 1 and all(questions[0]):
                    return questions[0], queued[0][0]

            def delivered():
                with read_database() as db:
                    tasks = db.execute("""
                        SELECT status, completion_delivery_state FROM orchestration_v2_projection_subagents
                    """).fetchall()
                    if tasks != [("completed", "delivered")]:
                        return False
                    rows = turns()
                    return rows if all(row[5:8] == ("completed",) * 3 for row in rows) else None

            @contextmanager
            def server(bootstrap=False, **extra):
                proc = subprocess.Popen([cli] if bootstrap else [cli, "__service-launcher"], cwd=repo, env={**env, **extra},
                                        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                def published():
                    try:
                        state = json.loads((data / "server-runtime.json").read_text())
                    except (FileNotFoundError, ValueError):
                        return None
                    if state["serverVersion"] == version and state["pid"] not in seen:
                        return state["pid"]

                try:
                    seen.add(wait_for_write(data, proc, published, 30))
                    yield proc
                finally:
                    if proc.poll() is None:
                        proc.send_signal(signal.SIGINT if bootstrap else signal.SIGTERM)
                        try:
                            proc.wait(25)
                        except subprocess.TimeoutExpired:
                            proc.kill()
                            proc.wait()
                            raise

            def app_preflight(previous_version):
                context = json.dumps(dict(protocol=4, childVersion=previous_version, stagedRestart=True))
                return json.loads(subprocess.check_output(
                    [cli, "__service-preflight", "--database-path", data / "statev2.sqlite",
                     "--launcher-protocol", "4"],
                    cwd=repo, env={**env, "T3_SERVICE_LAUNCHER_CONTEXT": context}, timeout=15))

            with ThreadingHTTPServer(("127.0.0.1", 0), Responses) as mock:
                origin = f"http://127.0.0.1:{mock.server_port}"
                threading.Thread(target=mock.serve_forever, daemon=True).start()
                (codex / "config.toml").write_text(f"""
                    model_provider = "fixture"
                    check_for_update_on_startup = false
                    [model_providers.fixture]
                    name = "fixture"
                    base_url = "{origin}/v1"
                    wire_api = "responses"
                    requires_openai_auth = false
                    supports_websockets = false
                    [projects."{repo}"]
                    trust_level = "trusted"
                """)
                try:
                    # Only a foreground CLI boot opens the project from its working directory.
                    with server(bootstrap=True):
                        pass
                    # The first process has already probed Claude. The replacement hasn't.
                    with server(CLAUDE_AGENT_SDK_VERSION="probe") as first:
                        for _ in range(1 if delegated else 2):
                            subprocess.run([cli, "thread", "start", ".", "test", "--provider", "codex",
                                            "--model", "gpt-6.3-astra", "--json"], cwd=repo, env=env,
                                           check=True, timeout=20, stdout=subprocess.DEVNULL)
                        with ready:
                            self.assertTrue(ready.wait_for(lambda: len(commands) == 2, timeout=15))
                        def commands_started():
                            rows = turns()
                            if len(rows) == 2 and all(r[4] and r[5:] == ("running",) * 4 for r in rows):
                                return rows

                        original = wait_for_write(data, first, commands_started, 5)
                        self.assertEqual(len({r[3] for r in original}), 2)
                        for row in original:
                            self.assertTrue(all(row[:5]))
                        if delegated:
                            with read_database() as db:
                                (parent,) = db.execute("""
                                    SELECT thread_id FROM orchestration_v2_projection_subagents WHERE status='running'
                                """).fetchone()
                            sent = json.loads(subprocess.check_output(
                                [cli, "thread", "send", "--json", parent, "follow-up"],
                                cwd=repo, env=env, timeout=15))
                            self.assertEqual(sent["delivery"], "queued")
                            saved = wait_for_write(data, first, waiting_work, 5)
                            (request, notice), queued = saved
                            self.assertEqual(queued, sent["runId"])
                            self.assertEqual(notice, f"message:delegated-task-question:{parent}:{request}")
                        # Old app updates run the incoming executable before the old
                        # launcher starts its trial. They do not use the watcher.
                        legacy = app_preflight("0.1.13-grant.26")
                        compatible = app_preflight(version)
                        (runtime / "desktop-update-restart").touch()
                    if delegated:
                        with server():
                            self.assertEqual((started(), waiting_work()), (original, saved))
                            (runtime / "desktop-update-restart").touch()
                    with server() as second:
                        if delegated:
                            self.assertEqual((started(), waiting_work()), (original, saved))
                            released.set()
                            final = wait_for_write(data, second, delivered, 20)
                            self.assertEqual(len(commands), 2)
                            self.assertEqual(sum(r[0] == sent["runId"] for r in final), 1)
                            with read_database() as db:
                                self.assertEqual(db.execute("""
                                    SELECT count(*) FROM orchestration_v2_projection_messages
                                    WHERE json_type(payload_json, '$.delegatedCompletion')='object'
                                """).fetchone(), (1,))
                            for row in original:
                                self.assertIn(row[:5] + ("completed",) * 4, final)
                                held, = [path for path in commands if path.startswith(f"/hold/{row[3]}/")]
                                self.assertTrue(any(thread == row[3] and held in result.splitlines()
                                                    and "Process exited with code 0" in result and version in after
                                                    for thread, (_, result, after) in replies))
                            return
                        self.assertEqual(turns(), original)
                        released.set()
                        expected = [r[:5] + ("completed",) * 4 for r in original]
                        wait_for_write(data, second, lambda: turns() == expected, 20)
                        self.assertEqual(turns(), expected)
                        self.assertEqual(len(commands), 2)
                        self.assertEqual(legacy["status"], "blocked")
                        self.assertIn("idle", legacy["reason"])
                        self.assertEqual(compatible["status"], "ready")
                        self.assertEqual(app_preflight("0.1.13-grant.26")["status"], "ready")
                        self.assertCountEqual([thread for thread, _ in replies], [r[3] for r in original])
                        for thread, (before, result, after) in replies:
                            self.assertIn(version, before)
                            self.assertIn(version, after)
                            self.assertIn("Process exited with code 0", result)
                            held, = [path for path in commands if path.startswith(f"/hold/{thread}/")]
                            self.assertIn(held, result.splitlines())
                finally:
                    released.set()
                    mock.shutdown()


if __name__ == "__main__":
    unittest.main()
