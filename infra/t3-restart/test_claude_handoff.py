"""Opt-in Linux integration test with a T3 CLI, the native Claude Code executable and a local Messages stub.

T3_HANDOFF_CLI and T3_HANDOFF_CLAUDE are required, and so is a systemd user manager: Claude is only
hosted in a scope of its own. T3_HANDOFF_NEXT_CLI is the build that takes over, or the same one.
Run it in a scope with task and memory limits, for example
  systemd-run --user --scope --unit=t3-handoff-test -p TasksMax=900 -p MemoryMax=12G \\
    python3 -B infra/t3-restart/test_claude_handoff.py
The agents it starts get their own limits and a slice of this test's own, which it stops at the end.
Only processes this test started are signalled, through descriptors that cannot name another process.
"""
from contextlib import closing, contextmanager, suppress
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import hashlib
import json
import os
from pathlib import Path
import re
import runpy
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
import urllib.request
import uuid

wait_for_write = runpy.run_path(str(Path(__file__).with_name("test_codex_handoff.py")))["wait_for_write"]
# T3 lists this one from the start. Others only follow once Claude has named its models.
MODEL = "claude-opus-5-5"


def alive(pid):
    with suppress(FileNotFoundError, ProcessLookupError):
        return Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[0] != "Z"
    return False


class Model:
    """A Messages API stub. Each conversation follows the script its first prompt names."""

    def __init__(self):
        self.changed = threading.Condition()
        self.started = []  # (name, pid) of every command that ran
        self.released = set()
        self.watched = set()  # processes that must be gone before their conversation continues
        self.overlaps = []
        self.prompts = {}  # script -> distinct system prompts and tool lists
        self.requests = []  # (script, results, all messages as JSON)
        model = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *_):
                pass

            def reply(self, body, kind="application/json"):
                self.send_response(200)
                self.send_header("Content-Type", kind)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_HEAD(self):
                self.reply(b"")

            def do_GET(self):
                match = re.fullmatch(r"/hold/([\w-]+)/(\d+)", self.path)
                if not match:
                    return self.reply(b"{}")
                name = match[1]
                with model.changed:
                    model.started.append((name, int(match[2])))
                    model.changed.notify_all()
                    model.changed.wait_for(lambda: name in model.released, timeout=90)
                with suppress(OSError):
                    self.reply(f"{name} finished".encode(), "text/plain")

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                if not self.path.startswith("/v1/messages") or "count_tokens" in self.path:
                    return self.reply(b'{"input_tokens": 10}')
                with suppress(OSError):
                    self.send_response(200)
                    self.send_header("Content-Type", "text/event-stream")
                    self.send_header("Connection", "close")
                    self.end_headers()
                    model.answer(body, lambda event: (self.wfile.write(event), self.wfile.flush()))
                    self.close_connection = True

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.daemon_threads = True
        self.origin = f"http://127.0.0.1:{self.server.server_port}"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def hold(self, name):
        code = (f"import os, urllib.request as u; "
                f"print(u.urlopen('{self.origin}/hold/{name}/' + str(os.getpid()), timeout=100).read().decode())")
        return shlex.join(["python3", "-c", code])

    def detach(self, name):
        """The same command, left running by a shell that returns at once."""
        return f"setsid -f {self.hold(name)} </dev/null >/dev/null 2>&1"

    def release(self, *names):
        with self.changed:
            self.released.update(names)
            self.changed.notify_all()

    def wait(self, condition, what, timeout=40):
        with self.changed:
            if not self.changed.wait_for(condition, timeout=timeout):
                raise TimeoutError(f"Timed out waiting for {what}: {self.started} {self.requests[-6:]}")

    def runs(self, name):
        return [pid for started, pid in self.started if started == name]

    def steps(self, script, results, texts):
        agent = lambda child: ("Agent", dict(description=child, prompt=f"script: {child}", run_in_background=True,
                                             subagent_type="general-purpose"))
        bash = lambda name, **extra: ("Bash", dict(command=self.hold(name), description=name, timeout=100000, **extra))
        t3 = lambda tool, **args: (f"mcp__t3-code__{tool}", args)
        done = len(results)
        woken = any("task-notification" in text or "<task-id>" in text for text in texts)
        return {
            "main": [bash("main-bg", run_in_background=True),
                     agent("child"), bash("main-fg"), t3("t3_environment_read")],
            "child": [bash("child-fg")],
            # A subagent whose launching run is over: with a later run running, one that ended, or none.
            **{f"launch{n}": [agent(f"kid{n}")] for n in "123"},
            **{f"kid{n}": [bash(f"kid{n}-fg")] for n in "123"},
            "follow1": [bash("follow1-fg")],
            # Its subagent starts one of its own while the thread is idle.
            "nest": [agent("outer")],
            "outer": [bash("outer-fg"), agent("inner")],
            "inner": [bash("inner-fg")],
            "idle": [bash("idle-bg", run_in_background=True)],
            "nap": [bash("nap-bg", run_in_background=True)],
            "question": [("AskUserQuestion", dict(questions=[dict(
                question="Which branch?", header="Branch", multiSelect=False,
                options=[dict(label="Alpha", description="A"), dict(label="Beta", description="B")])]))],
            "approval": [bash("approved")],
            "late": [bash("late-fg")],
            "fall": [bash("fall-fg"), bash("fall-next")],
            "gap": [bash("gap-fg"), t3("t3_environment_read")],
            "back": [bash("back-bg", run_in_background=True), bash("back-fg"), bash("back-next")],
            "ending": [bash("ending-fg")],
            "leave": [("Bash", dict(command=self.detach("claude-left"), description="leave"))],
            "steer": [bash("steer-fg"), bash("steer-next")],
            "tool": [self.tool],
            "blocked": [t3("t3_thread_wait", threadId=self.blocked_on, timeoutMs=60000)],
        }.get(script, [])[done:done + 1] or f"{script} done{' after wake' if woken else ''}: {' | '.join(results)[-300:]}"

    blocked_on = None
    tool = None

    def answer(self, body, write):
        texts, results, script = [], [], "none"
        for message in body["messages"]:
            content = message["content"]
            for block in [dict(type="text", text=content)] if isinstance(content, str) else content:
                if message["role"] == "user" and block["type"] == "text":
                    texts.append(block["text"])
                    if named := re.search(r"^script: (\w+)", block["text"], re.M):
                        script, results = named[1], []
                elif block["type"] == "tool_result":
                    value = block.get("content", "")
                    results.append(value if isinstance(value, str) else
                                   " ".join(part.get("text", "") for part in value))
        step = self.steps(script, results, texts) if body.get("tools") else "title"
        if script == "stream" and body.get("tools"):
            step = "One |two |three…| four| five."
        with self.changed:
            if "Continue where you left off" in texts[-1]:
                self.overlaps += filter(alive, self.watched)
            if body.get("tools"):
                stable = json.dumps([[part for part in body["system"] if "billing-header" not in part["text"]], body["tools"]])
                self.prompts.setdefault(script, set()).add(stable)
            self.requests.append((script, results, json.dumps(body["messages"])))
            self.changed.notify_all()
            if script == "late" and body.get("tools") and not results:
                self.changed.wait_for(lambda: "late" in self.released, timeout=90)

        def send(kind, **fields):
            write(f"event: {kind}\ndata: {json.dumps(dict(type=kind, **fields))}\n\n".encode())

        usage = dict(input_tokens=100, output_tokens=5, cache_read_input_tokens=0, cache_creation_input_tokens=0)
        send("message_start", message=dict(id="msg_" + uuid.uuid4().hex, type="message", role="assistant",
                                           model=MODEL, content=[], stop_reason=None, stop_sequence=None, usage=usage))
        if isinstance(step, str):
            send("content_block_start", index=0, content_block=dict(type="text", text=""))
            for word in step.split("|") if script == "stream" else [step]:
                send("content_block_delta", index=0, delta=dict(type="text_delta", text=word))
                if word.endswith("…"):
                    with self.changed:
                        self.started.append(("stream-pause", os.getpid()))
                        self.changed.notify_all()
                        self.changed.wait_for(lambda: "stream-pause" in self.released, timeout=90)
            reason = "end_turn"
        else:
            name, args = step[0]
            send("content_block_start", index=0,
                 content_block=dict(type="tool_use", id="toolu_" + uuid.uuid4().hex, name=name, input={}))
            send("content_block_delta", index=0, delta=dict(type="input_json_delta", partial_json=json.dumps(args)))
            reason = "tool_use"
        send("content_block_stop", index=0)
        send("message_delta", delta=dict(stop_reason=reason, stop_sequence=None), usage=dict(output_tokens=5))
        send("message_stop")


class Lab:
    """One isolated T3 home. Nothing here reads real config, accounts or a provider."""

    def __init__(self, home, model, durable=True):
        self.home, self.model = home, model
        base = home / ".t3"
        self.data, self.runtime, self.repo = base / "userdata", base / "runtime", home / "project"
        for path in (self.repo, home / "tmp", home / "bin", self.data, self.runtime):
            path.mkdir(mode=0o700, parents=True)
        # Real scopes, but limited and outside every slice another T3 server uses or configures.
        self.slice = f"t3handofftest{os.getpid()}.slice"
        self.shim("systemd-run", f'''args=(); for a in "$@"; do args+=("${{a/#--slice=app-t3code-agents/--slice={self.slice[:-6]}}}"); done
exec /usr/bin/systemd-run "${{args[0]}}" -p TasksMax=200 -p MemoryMax=4G -p RuntimeMaxSec=300 "${{args[@]:1}}"''')
        self.shim("systemctl", '''case " $* " in *" set-property "*) exit 0;; esac
exec /usr/bin/systemctl "$@"''')
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            self.port = sock.getsockname()[1]
        self.log = home / "server.log"
        self.env = dict(
            HOME=str(home), PATH=f"{home / 'bin'}:/usr/bin:/bin", SHELL="/bin/bash", LANG="C.UTF-8", TMPDIR=str(home / "tmp"),
            XDG_RUNTIME_DIR=os.environ["XDG_RUNTIME_DIR"], T3CODE_HOME=str(base), T3CODE_HOST="127.0.0.1",
            T3CODE_PORT=str(self.port), T3CODE_NO_BROWSER="true", T3CODE_TELEMETRY_ENABLED="0",
            T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD="true", HTTP_PROXY="http://127.0.0.1:1",
            HTTPS_PROXY="http://127.0.0.1:1", NO_PROXY="localhost,127.0.0.1",
            ANTHROPIC_BASE_URL=model.origin, ANTHROPIC_API_KEY="stub", DISABLE_AUTOUPDATER="1",
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC="1", **(dict(T3CODE_DURABLE_CLAUDE="1") if durable else {}))
        self.versions = []
        for index, name in enumerate(("T3_HANDOFF_CLI", "T3_HANDOFF_NEXT_CLI")):
            if source := os.getenv(name):
                self.versions.append(self.install(Path(source).resolve(strict=True)))
        self.select(self.versions[0])
        native = Path(os.environ["T3_HANDOFF_CLAUDE"]).resolve(strict=True)
        self.settings = dict(
            continueThreadsAfterServerUpdate=True,
            providerInstances={"claudeAgent": dict(driver="claudeAgent", enabled=True,
                                                   config=dict(binaryPath=str(native)))})
        self.save_settings()
        git = lambda *args: subprocess.run(["git", *args], env=self.env, cwd=self.repo, check=True)
        git("init", "-q")
        git("-c", "user.email=test@example.invalid", "-c", "user.name=Fixture", "commit", "-qm", "root", "--allow-empty")
        self.seen = set()

    def shim(self, name, script):
        path = self.home / "bin" / name
        path.write_text("#!/bin/bash\n" + script + "\n")
        path.chmod(0o755)

    def scopes_left(self, seconds=3):
        """A scope outlives its last process by a moment."""
        deadline = time.monotonic() + seconds
        while (left := self.scopes()) and time.monotonic() < deadline:
            time.sleep(0.05)
        return left

    def scopes(self):
        listed = subprocess.run(["/usr/bin/systemctl", "--user", "show", "-p", "ControlGroup", "--value", self.slice],
                                capture_output=True, text=True).stdout.strip()
        return sorted(path.name for path in Path("/sys/fs/cgroup" + listed).rglob("*.scope")) if listed else []

    def close(self):
        subprocess.run(["/usr/bin/systemctl", "--user", "stop", self.slice], timeout=30)

    def save_settings(self):
        (self.data / "settings.json").write_text(json.dumps(self.settings))

    def install(self, source):
        version = subprocess.check_output([source, "--version"], env=self.env, text=True,
                                          timeout=30).strip().removeprefix("t3 v")
        target = self.runtime / "versions" / version
        target.mkdir(parents=True, exist_ok=True)
        shutil.copy2(source, target / "t3")
        for name in ("client", "lib", "node_modules", "resource-monitor"):
            if (source.parent / name).exists() and not (target / name).exists():
                (target / name).symlink_to(source.parent / name)
        (target / ".install-complete").write_text(version)
        return version

    def save_numbers(self, version, target=None):
        """What an update saves beside a version once its preflight passes: the agents it can take over."""
        report = json.loads(subprocess.check_output(
            [self.runtime / "versions" / version / "t3", "__service-preflight", "--database-path", self.data / "statev2.sqlite",
             "--launcher-protocol", "4"], env=self.env, timeout=60))
        (self.runtime / "versions" / (target or version) / "handoff.json").write_text(
            json.dumps({key: report[key] for key in ("codexHandoff", "claudeHandoff")}))

    def select(self, version):
        self.version = version
        self.cli = self.runtime / "versions" / version / "t3"
        (self.runtime / "service-state.json").write_text(json.dumps(dict(protocol=4, activeVersion=version)))

    @contextmanager
    def server(self, planned=False, bootstrap=False, crash=False, update=None):
        with self.log.open("ab") as log:
            proc = subprocess.Popen([self.cli] if bootstrap else [self.cli, "__service-launcher"],
                                    cwd=self.repo, env=self.env, stdout=log, stderr=log)

        child = None

        def published():
            with suppress(FileNotFoundError, ValueError):
                state = json.loads((self.data / "server-runtime.json").read_text())
                if state["pid"] not in self.seen and state["serverVersion"] == self.version:
                    return state["pid"]

        try:
            self.pid = wait_for_write(self.data, proc, published, 60)
            self.seen.add(self.pid)
            child = os.pidfd_open(self.pid)
            yield proc
            if planned:
                (self.runtime / "desktop-update-restart").touch()
            if update:
                # What the launcher records before it stops the old server and tries the new one.
                (self.runtime / "service-state.json").write_text(json.dumps(dict(
                    protocol=4, activeVersion=self.version, update=dict(
                        id=str(uuid.uuid4()), fromVersion=self.version, targetVersion=update,
                        dbPath=str(self.data / "statev2.sqlite"), status="pending"))))
            if crash:
                proc.kill()
                signal.pidfd_send_signal(child, signal.SIGKILL)
        finally:
            if child is not None:
                os.close(child)
            if proc.poll() is None:
                proc.send_signal(signal.SIGINT if bootstrap else signal.SIGTERM)
                try:
                    proc.wait(30)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait()
                    raise

    def t3(self, *args):
        result = subprocess.run([self.cli, *args], cwd=self.repo, env=self.env, text=True, timeout=60,
                                capture_output=True)
        if result.returncode:
            raise RuntimeError(result.stderr[-2000:])
        return result.stdout

    def start(self, script, project="."):
        return json.loads(self.t3("thread", "start", project, f"script: {script}", "--provider", "claudeAgent",
                                  "--model", MODEL, "--option", "effort=low", "--title", script, "--json"))["threadId"]

    def tool(self, name, **args):
        """Calls a T3 tool the way an agent does, from a thread of its own."""
        self.model.tool = (f"mcp__t3-code__{name}", args)
        seen = len(self.model.requests)
        self.start("tool")
        answered = lambda: [results[0] for script, results, _ in self.model.requests[seen:] if script == "tool" and results]
        self.model.wait(answered, f"{name} result")
        return answered()[0]

    def dispatch(self, **command):
        """Sends one client command over the WebSocket, for actions only a person can take."""
        token = self.t3("auth", "session", "issue", "--token-only", "--ttl", "5m").strip()
        payload = json.dumps(dict(_tag="Request", id="1", tag="orchestration.dispatchCommand", headers=[],
                                  payload=dict(commandId=f"test:{uuid.uuid4()}", **command))).encode()
        with socket.create_connection(("127.0.0.1", self.port), timeout=15) as sock, sock.makefile("rb") as reader:
            sock.sendall(f"GET /ws?orchestrationProtocol=2 HTTP/1.1\r\nHost: 127.0.0.1:{self.port}\r\nUpgrade: websocket\r\n"
                         f"Connection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: {'A' * 22}==\r\n"
                         f"Authorization: Bearer {token}\r\n\r\n".encode())
            status = reader.readline().decode()
            while reader.readline().strip():
                pass
            if " 101 " not in status:
                raise RuntimeError(status)
            # A zero mask leaves the payload as it is.
            sock.sendall(b"\x81" + bytes([0x80 | 126]) + len(payload).to_bytes(2, "big") + bytes(4) + payload)
            while True:
                size = reader.read(2)[1]
                size = int.from_bytes(reader.read({126: 2, 127: 8}[size]), "big") if size > 125 else size
                reply = json.loads(reader.read(size) or b"{}")
                if reply.get("_tag") == "Exit":
                    if reply["exit"]["_tag"] != "Success":
                        raise RuntimeError(json.dumps(reply)[:2000])
                    return reply["exit"].get("value")

    def pending(self, thread):
        return [request for request, in self.rows("""
            SELECT runtime_request_id FROM orchestration_v2_projection_runtime_requests
            WHERE thread_id=? AND status='pending'""", thread)]

    def rows(self, sql, *args):
        with closing(sqlite3.connect((self.data / "statev2.sqlite").as_uri() + "?mode=ro", uri=True)) as db:
            return db.execute(sql, args).fetchall()

    def runs(self, thread):
        return self.rows("SELECT run_id, status FROM orchestration_v2_projection_runs WHERE thread_id=? ORDER BY ordinal",
                         thread)

    def until(self, proc, condition, what, timeout=30):
        condition.__name__ = what
        return wait_for_write(self.data, proc, condition, timeout)

    def hosts(self):
        """Directories of this home's live hosts. Other T3 servers on the machine have their own."""
        keys = [hashlib.sha256(json.dumps([str(self.data.resolve()), session], separators=(",", ":")).encode()).hexdigest()
                for session, in self.rows("SELECT provider_session_id FROM orchestration_v2_projection_provider_sessions")]
        return [path for key in keys if (path := Path(f"/tmp/t3-codex-{os.getuid()}-{key[:40]}")).exists()]


def has_user_scopes():
    return "XDG_RUNTIME_DIR" in os.environ and shutil.which("systemd-run") and not subprocess.run(
        ["systemd-run", "--user", "--scope", "--quiet", "--", "true"], capture_output=True).returncode


@unittest.skipUnless(os.getenv("T3_HANDOFF_CLI") and os.getenv("T3_HANDOFF_CLAUDE") and has_user_scopes(),
                     "requires a T3 CLI, the native Claude Code executable and a systemd user manager")
class LiveHandoff(unittest.TestCase):
    maxDiff = None

    @contextmanager
    def lab(self, **options):
        with tempfile.TemporaryDirectory() as tmp:
            model = Model()
            lab = Lab(Path(tmp), model, **options)
            try:
                with lab.server(bootstrap=True):
                    pass
                self.project, = lab.rows("SELECT project_id FROM projection_projects")[0]
                yield lab
            except BaseException:
                print(lab.log.read_text()[-12000:], model.started, *((r[0], r[1]) for r in model.requests), sep="\n")
                print(*lab.rows("""
                    SELECT t.payload_json->>'$.title', r.ordinal, r.status FROM orchestration_v2_projection_runs r
                    JOIN orchestration_v2_projection_threads t USING(thread_id) ORDER BY t.rowid, r.ordinal"""), sep="\n")
                print(*lab.rows("""
                    SELECT type, status, substr(payload_json, 1, 500) FROM orchestration_v2_projection_turn_items
                    WHERE status<>'completed'"""), sep="\n")
                raise
            finally:
                model.release(*{name for name, _ in model.started})
                model.server.shutdown()
                lab.close()

    def begin(self, lab, script, *commands):
        thread = lab.start(script)
        lab.model.wait(lambda: all(lab.model.runs(name) for name in commands), commands)
        return thread

    def replies(self, lab, thread):
        return [text for text, in lab.rows("""
            SELECT json_extract(payload_json, '$.text') FROM orchestration_v2_projection_turn_items
            WHERE thread_id=? AND type='assistant_message' ORDER BY rowid""", thread)]

    def test_work_and_questions_survive_two_planned_restarts(self):
        with self.lab() as lab:
            model = lab.model
            with lab.server(planned=True) as first:
                threads = {
                    "main": self.begin(lab, "main", "main-bg", "child-fg", "main-fg"),
                    "idle": self.begin(lab, "idle", "idle-bg"),
                    "nap": self.begin(lab, "nap", "nap-bg"),
                    "gap": self.begin(lab, "gap", "gap-fg"),
                    "ending": self.begin(lab, "ending", "ending-fg"),
                    "steer": self.begin(lab, "steer", "steer-fg"),
                    "stream": self.begin(lab, "stream", "stream-pause"),
                    **{f"launch{n}": self.begin(lab, f"launch{n}", f"kid{n}-fg") for n in "123"},
                    "nest": self.begin(lab, "nest", "outer-fg"),
                    "question": lab.start("question"),
                    "approval": json.loads(lab.tool(
                        "t3_thread_launch", projectId=self.project, title="approval", message="script: approval",
                        runtimeMode="approval-required",
                        modelSelection=dict(instanceId="claudeAgent", model=MODEL, options=dict(effort="low"))))["threadId"],
                }
                lab.tool("t3_thread_send", threadId=threads["steer"], message="steered words", mode="steer")
                ended = lambda: all(lab.runs(threads[name])[-1][1] == "completed" for name in ("launch1", "launch2", "launch3", "nest"))
                lab.until(first, ended, "launching runs")
                model.release("outer-fg")
                model.wait(lambda: model.runs("inner-fg"), "nested subagent")
                # Snoozing hides a thread that keeps working.
                until = time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime(time.time() + 86400))
                lab.dispatch(type="thread.snooze", threadId=threads["main"], snoozedUntil=until)
                snoozed = lambda: [value for value, in lab.rows("""
                    SELECT payload_json->>'$.snoozedUntil' FROM orchestration_v2_projection_threads WHERE thread_id=?""", threads["main"])]
                self.assertEqual(snoozed(), [until])
                for n in "12":
                    lab.t3("thread", "send", threads[f"launch{n}"], f"script: follow{n}")
                model.wait(lambda: model.runs("follow1-fg"), "later run")
                requests = lambda: [lab.pending(threads[name]) for name in ("question", "approval")]
                asked = lab.until(first, lambda: all(requests()) and requests(), "open requests")
                state = lambda: {name: lab.runs(thread) for name, thread in threads.items()}
                settled = lambda: all(state()[name][-1][1] == "completed" for name in ("idle", "nap", "nest", "launch2")) \
                    and len(state()["launch2"]) == 2 and state()
                before = lab.until(first, settled, "idle threads")
                working = {name: before[name][-1][1] for name in ("main", "gap", "ending", "steer", "stream", "launch1", "question", "approval")}
                self.assertEqual(set(working.values()), {"running"})
            jobs = dict(model.started)
            self.assertEqual(len(jobs), len(model.started))
            self.assertTrue(all(alive(pid) for name, pid in jobs.items() if name != "outer-fg"))
            # These finish while no server is running.
            model.release("gap-fg", "nap-bg", "ending-fg")
            # This turn gets its last answer, so Claude asks T3's Stop hook and nobody replies.
            model.wait(lambda: any(script == "ending" and results for script, results, _ in model.requests), "last answer")
            time.sleep(1)
            with lab.server(planned=True) as second:
                self.assertEqual(requests(), asked)
                lab.until(second, lambda: state()["gap"][-1][1] == "completed", "command from the gap")
                lab.until(second, lambda: len(state()["nap"]) == 2 and state()["nap"][-1][1] == "completed", "wake from the gap")
                lab.until(second, lambda: state()["ending"] == [(before["ending"][0][0], "completed")], "turn that ended in the gap")
                self.assertEqual(self.replies(lab, threads["ending"]), ["ending done: ending-fg finished"])
                self.assertEqual({k: v for k, v in state().items() if k not in ("gap", "nap", "ending")},
                                 {k: v for k, v in before.items() if k not in ("gap", "nap", "ending")})
                self.assertEqual(snoozed(), [until])
            lab.select(lab.versions[-1])
            with lab.server() as third:
                self.assertEqual(requests(), asked)
                self.assertEqual(snoozed(), [until])
                self.assertTrue(all(alive(jobs[name]) for name in jobs if name not in ("gap-fg", "nap-bg", "ending-fg", "outer-fg")))
                lab.dispatch(type="runtime-request.respond", threadId=threads["question"], requestId=asked[0][0],
                             answers={"Which branch?": "Beta"})
                lab.dispatch(type="runtime-request.respond", threadId=threads["approval"], requestId=asked[1][0],
                             decision="accept")
                model.wait(lambda: model.runs("approved"), "approved command")
                model.release(*jobs, "approved")
                model.wait(lambda: model.runs("steer-next"), "command after the steer")
                model.release("steer-next")

                cards = lambda: lab.rows("""
                    SELECT s.status, s.run_id, json_extract(s.payload_json, '$.result'),
                        (SELECT group_concat(i.status) FROM orchestration_v2_projection_turn_items i
                         WHERE i.thread_id=s.child_thread_id AND i.type='command_execution')
                    FROM orchestration_v2_projection_subagents s ORDER BY s.rowid""")

                def finished():
                    now = state()
                    return all(run[1] == "completed" for runs in now.values() for run in runs) \
                        and len(now["idle"]) == 2 and all(card[0] == "completed" for card in cards()) and now

                after = lab.until(third, finished, "finished")
                for name, runs in before.items():
                    self.assertEqual(after[name][0][0], runs[0][0])
                self.assertEqual({name: len(model.runs(name)) for name in {**jobs, "approved": 0, "steer-next": 0}},
                                 dict.fromkeys({**jobs, "approved": 0, "steer-next": 0}, 1))
                self.assertIn("Beta", self.replies(lab, threads["question"])[-1])
                self.assertIn("approved finished", self.replies(lab, threads["approval"])[-1])
                # Half of this was written before either restart.
                self.assertEqual(self.replies(lab, threads["stream"]), ["One two three… four five."])
                # The call made while no server was running reached the one that came back.
                self.assertTrue(any(lab.versions[0] in result for script, results, _ in model.requests
                                    if script == "gap" for result in results[1:]))
                steers = [raw.count("steered words") for script, _, raw in model.requests if script == "steer"]
                self.assertEqual(max(steers), 1)
                # A changed prompt would drop instructions and the prompt cache of a long conversation.
                self.assertEqual({name: len(model.prompts[name]) for name in before}, dict.fromkeys(before, 1))
                # Each card still belongs to the run that launched it and holds what its subagent said.
                # A subagent that started while its thread was idle appears at the next wake, in that run.
                self.assertEqual([(status, run, commands) for status, run, _, commands in cards()],
                                 [("completed", before[name][0][0], "completed") for name in ("main", "launch1", "launch2", "launch3", "nest")]
                                 + [("completed", after["nest"][1][0], "completed")])
                self.assertTrue(all(name in result for name, (_, _, result, _)
                                    in zip(("child", "kid1", "kid2", "kid3", "outer", "inner"), cards())))
                self.assertEqual(lab.rows("""
                    SELECT type, status FROM orchestration_v2_projection_turn_items
                    WHERE status NOT IN ('completed') AND type<>'user_message'"""), [])
            self.assertEqual((lab.hosts(), lab.scopes_left()), ([], []))


    def continued(self, lab, proc, *threads):
        """Each run was cut off once and one new run took over, with nothing left of the old agent."""
        runs = lambda: all(len(lab.runs(thread)) > self.count[thread] for thread in threads)
        lab.until(proc, runs, "continuations")
        lab.model.wait(lambda: sum("Continue where you left off" in raw for _, _, raw in lab.model.requests) >= len(threads),
                       "continued conversations")
        for thread in threads:
            self.count[thread] += 1
            self.assertEqual(len(lab.runs(thread)), self.count[thread])
        self.assertEqual(lab.model.overlaps, [])

    def test_every_failure_falls_back_to_an_interrupted_and_continued_turn(self):
        with self.lab() as lab:
            model = lab.model
            with lab.server(planned=True) as first:
                fall = self.begin(lab, "fall", "fall-fg")
                model.blocked_on = fall
                blocked = lab.start("blocked")
                self.count = {fall: 1, blocked: 1}
                calling = lambda: lab.rows("""
                    SELECT 1 FROM orchestration_v2_projection_turn_items
                    WHERE thread_id=? AND type='dynamic_tool' AND status='running'""", blocked)
                lab.until(first, calling, "T3 tool call")
                model.watched.update(model.runs("fall-fg"))
            # A tool call that outlives the drain keeps its session out of the handoff.
            self.assertEqual(len(lab.hosts()), 1)
            self.assertTrue(alive(model.runs("fall-fg")[0]))
            # Another account or launch setting must never take over a running agent.
            lab.env["CLAUDE_CODE_MAX_OUTPUT_TOKENS"] = "4096"
            with lab.server(crash=True) as second:
                self.continued(lab, second, fall, blocked)
                self.assertFalse(alive(model.runs("fall-fg")[0]))
                model.wait(lambda: model.runs("fall-next"), "continued command")
                model.watched.update(model.runs("fall-next"))
            # No server is left to stop it. The host does.
            self.assertEqual((lab.scopes_left(15), lab.hosts(), list(filter(alive, model.watched))), ([], [], []))
            with lab.server() as third:
                self.continued(lab, third, fall)
                last = self.begin(lab, "gap", "gap-fg")
            self.assertEqual((lab.hosts(), alive(model.runs("gap-fg")[0])), ([], False))
            self.assertEqual(lab.runs(last)[-1][1], "cancelled")

    def test_a_report_that_is_lost_with_its_agent_reaches_the_next_one(self):
        with self.lab() as lab:
            model = lab.model
            statuses = lambda: [status for _, status in lab.runs(back)]
            with lab.server(crash=True):
                back = self.begin(lab, "back", "back-bg", "back-fg")
            # Claude reports the lost job while its continued turn runs, so the report waits.
            with lab.server(planned=True) as second:
                model.wait(lambda: model.runs("back-next"), "continued command")
                lab.until(second, lambda: statuses() == ["cancelled", "running", "queued"], "queued report")
            self.assertEqual(len(lab.hosts()), 1)
            # Then the next server can't take the session over.
            lab.env["CLAUDE_CODE_MAX_OUTPUT_TOKENS"] = "4096"
            with lab.server() as third:
                model.release("back-next")
                # Claude names no job here, so T3's own words have to do.
                told = lambda: [raw for _, _, raw in model.requests if r"additional approval.]\n\nBackground task completed." in raw]
                model.wait(told, "report as a message")
                lab.until(third, lambda: statuses()[-1] == "completed", "answer to the report")
                self.assertEqual(statuses().count("completed"), 2)

    @unittest.skipUnless(os.getenv("T3_HANDOFF_NEXT_CLI"), "requires a second build")
    def test_a_turn_survives_an_update_that_rolls_back_and_one_that_commits(self):
        with self.lab() as lab:
            old, new = lab.versions
            broken = lab.runtime / "versions" / "0.1.13-grant.99999"
            broken.mkdir()
            (broken / "t3").write_text("#!/bin/sh\nexit 1\n")
            (broken / "t3").chmod(0o755)
            (broken / ".install-complete").write_text(broken.name)
            # It passed its preflight and fails only later.
            lab.save_numbers(new)
            lab.save_numbers(new, broken.name)
            with lab.server(planned=True, update=broken.name):
                fall = self.begin(lab, "fall", "fall-fg")
                before = lab.runs(fall)
            outcome = lambda: json.loads((lab.runtime / "service-state.json").read_text())["update"]["status"]
            with lab.server(planned=True, update=new):
                self.assertEqual(lab.version, old)
                self.assertIn(outcome(), ("rolled-back", "failed"))
                self.assertEqual(lab.runs(fall), before)
            lab.version = new
            with lab.server() as updated:
                self.assertEqual(outcome(), "committed")
                self.assertEqual(lab.runs(fall), before)
                lab.model.release("fall-fg", "fall-next")
                lab.until(updated, lambda: lab.runs(fall)[-1][1] == "completed", "finished")
                self.assertEqual(lab.runs(fall), [(before[0][0], "completed")])
                self.assertEqual(sorted(name for name, _ in lab.model.started), ["fall-fg", "fall-next"])

    def test_a_hung_agent_is_gone_before_its_turn_continues(self):
        with self.lab() as lab:
            with lab.server(planned=True):
                fall = self.begin(lab, "fall", "fall-fg")
                self.count = {fall: 1}
                job, = lab.model.runs("fall-fg")
                claude = int(Path(f"/proc/{job}/stat").read_text().rsplit(")", 1)[1].split()[1])
                while "claude" not in Path(f"/proc/{claude}/exe").readlink().as_posix():
                    claude = int(Path(f"/proc/{claude}/stat").read_text().rsplit(")", 1)[1].split()[1])
                lab.model.watched.update((job, claude))
                agent = os.pidfd_open(claude)
            signal.pidfd_send_signal(agent, signal.SIGSTOP)
            os.close(agent)
            with lab.server() as second:
                self.continued(lab, second, fall)

    def test_the_setting_is_off_by_default(self):
        with self.lab(durable=False) as lab:
            with lab.server(planned=True):
                fall = self.begin(lab, "fall", "fall-fg")
                self.count = {fall: 1}
                self.assertEqual(lab.hosts(), [])
                lab.model.watched.update(lab.model.runs("fall-fg"))
            with lab.server() as second:
                self.continued(lab, second, fall)
                self.assertEqual(lab.hosts(), [])


if __name__ == "__main__":
    unittest.main()
