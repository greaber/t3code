"""Opt-in Linux test of a whole guarded update, with a real service, launcher and watcher.

Needs T3_HANDOFF_CLI and a newer T3_HANDOFF_NEXT_CLI, T3_HANDOFF_CLAUDE and T3_HANDOFF_CODEX, and a
systemd user manager. Run it plainly:
  python3 -B infra/t3-restart/test_guarded_update.py
It starts itself again in a limited scope with a user manager of its own. The units there have T3's
real names, but the machine's own service, agents and watcher are in another manager.
"""
from contextlib import contextmanager, suppress
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import runpy
import select
import shlex
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import uuid

sys.path.insert(0, str(Path(__file__).parent))
from test_claude_handoff import MODEL, Lab, Model, alive  # noqa: E402

WATCHER = Path(__file__).with_name("t3-restart-when-idle")
# The last one that decided by itself. fork-release.md says how to go back to it.
OLD_WATCHER = "2e4f9398f59:infra/t3-restart/t3-restart-when-idle"
READY = all(os.getenv(f"T3_HANDOFF_{name}") for name in ("CLI", "NEXT_CLI", "CLAUDE", "CODEX"))
UNIT = "t3-guarded-update-test"


def enter():
    """Runs this file again inside a scope of its own, next to a private user manager."""
    limits = ("Delegate=yes", "TasksMax=900", "MemoryMax=12G", "RuntimeMaxSec=280")
    os.execvp("systemd-run", [
        "systemd-run", "--user", "--scope", "--quiet", "--collect", f"--unit={UNIT}-{os.getpid()}",
        *(part for limit in limits for part in ("-p", limit)),
        sys.executable, "-B", __file__, "--inside", *sys.argv[1:]])


@contextmanager
def user_manager():
    scope = Path("/sys/fs/cgroup" + Path("/proc/self/cgroup").read_text().strip()[3:])
    if UNIT not in scope.name:
        raise RuntimeError("Not in a scope of its own")
    # A delegated group keeps its processes in children.
    for name in ("test", "manager"):
        (scope / name).mkdir()
    (scope / "test/cgroup.procs").write_text(str(os.getpid()))
    with tempfile.TemporaryDirectory() as run:
        join = f"echo $$ > {shlex.quote(str(scope / 'manager/cgroup.procs'))}; exec /usr/lib/systemd/systemd --user --unit=basic.target"
        # systemd reads units from the home the test installs its service in.
        manager = subprocess.Popen(["/bin/sh", "-c", join], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                   env=dict(HOME=os.environ["T3_TEST_HOME"], XDG_RUNTIME_DIR=run, PATH="/usr/bin:/bin"))
        os.environ["XDG_RUNTIME_DIR"] = run
        os.environ.pop("DBUS_SESSION_BUS_ADDRESS", None)
        try:
            deadline = time.monotonic() + 20
            while systemctl("is-system-running", check=False) not in ("running", "degraded"):
                if time.monotonic() > deadline:
                    raise TimeoutError("The private user manager did not start")
                time.sleep(0.05)
            yield
        finally:
            systemctl("stop", "t3code.service", "app.slice", check=False)
            manager.terminate()
            manager.wait(20)


def systemctl(*args, check=True):
    return subprocess.run(["/usr/bin/systemctl", "--user", *args], capture_output=True, text=True, check=check, timeout=60).stdout.strip()


class CodexModel:
    """A Responses stub: each conversation runs one command, then answers."""

    def __init__(self, model):
        self.threads = []
        self.command = model.hold
        stub = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                outputs = [str(item["output"]) for item in body["input"] if item["type"] == "function_call_output"]
                running = re.search(r"session ID (\d+)", outputs[-1]) if outputs else None
                key = uuid.uuid4().hex
                if running:
                    # A command that outlasts the call goes on in the background of the same turn.
                    item = dict(type="function_call", id="fc_" + key, call_id="call_" + key, name="write_stdin",
                                arguments=json.dumps(dict(session_id=int(running[1]), chars="", yield_time_ms=30000)))
                elif outputs:
                    item = dict(type="message", role="assistant", id="msg_" + key, status="completed",
                                content=[dict(type="output_text", text="done", annotations=[])])
                else:
                    name = f"codex{len(stub.threads)}"
                    stub.threads.append(name)
                    item = dict(type="function_call", id="fc_" + key, call_id="call_" + key, name="exec_command",
                                arguments=json.dumps(dict(cmd=stub.command(name), yield_time_ms=30000)))
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.end_headers()
                response = dict(id="resp_" + key, object="response", status="in_progress", output=[])
                for kind, fields in (("response.created", dict(response=response)),
                                     ("response.output_item.added", dict(output_index=0, item=item)),
                                     ("response.output_item.done", dict(output_index=0, item=item)),
                                     ("response.completed", dict(response={**response, "status": "completed", "output": [item]}))):
                    with suppress(OSError):
                        self.wfile.write(f"event: {kind}\ndata: {json.dumps(dict(type=kind, **fields))}\n\n".encode())

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.daemon_threads = True
        threading.Thread(target=self.server.serve_forever, daemon=True).start()


# An Antigravity CLI: one process that thinks, runs a command and thinks again. Told to continue, it answers.
AGY = """#!/usr/bin/python3 -I
import json, os, signal, subprocess, sys, threading, urllib.request

# Real agents clean up on SIGTERM, so one that can't run code then doesn't end by it.
def ended(*_):
    with open(HOME + "/agy-ended", "a") as log:
        log.write(f"{os.getpid()}\\n")
    os._exit(0)

signal.signal(signal.SIGTERM, ended)

def send(**message):
    os.write(1, json.dumps(dict(jsonrpc="2.0", **message)).encode() + b"\\n")

def update(session, change, **fields):
    send(method="session/update", params=dict(sessionId=session, update=dict(sessionUpdate=change, **fields)))

def prompt(id, session, text):
    with open(HOME + "/prompts.jsonl", "a") as log:
        log.write(json.dumps([os.getpid(), session, text]) + "\\n")
    if "script: agy" in text:
        call = dict(toolCallId="call", title="Run command", kind="execute", rawInput=dict(CommandLine="hold"))
        update(session, "tool_call", status="in_progress", **call)
        subprocess.run(["/bin/bash", "-c", COMMAND], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL)
        update(session, "tool_call_update", status="completed", **call)
        urllib.request.urlopen(f"{ORIGIN}/hold/agy-thought/{os.getpid()}", timeout=100).read()
    if "script: ask" in text:
        update(session, "tool_call", status="pending", toolCallId="call_ask", title="Run ask_question", kind="other", rawInput={})
        send(id="ask", method="elicitation/create", params=dict(sessionId=session, mode="form", message="1 question", requestedSchema=dict(
            type="object", properties=dict(q1=dict(type="string", title="Which branch?", oneOf=[dict(const="1", title="Alpha"), dict(const="2", title="Beta")]),
                                           q1_other=dict(type="string", title="Other")))))
        return
    update(session, "agent_message_chunk", content=dict(type="text", text="agy done"))
    send(id=id, result=dict(stopReason="end_turn"))

MODEL = dict(id="model", name="Model", category="model", type="select", currentValue="neon", options=[dict(value="neon", name="Neon")])
SESSION = dict(configOptions=[MODEL], modes=dict(currentModeId="default", availableModes=[dict(id="default", name="Default")]))
for line in sys.stdin:
    message = json.loads(line)
    method, params = message.get("method"), message.get("params") or {}
    if "id" not in message or method is None:
        continue
    if method == "session/prompt":
        text = " ".join(block.get("text", "") for block in params["prompt"])
        threading.Thread(target=prompt, args=(message["id"], params["sessionId"], text), daemon=True).start()
        continue
    send(id=message["id"], result={
        "initialize": dict(protocolVersion=1, agentInfo=dict(name="agy", version="1.5.8"),
                           agentCapabilities=dict(loadSession=True, sessionCapabilities=dict(resume={})),
                           authMethods=[dict(id="gemini-api-key", name="Key")]),
        "session/new": dict(sessionId=f"agy-{os.getpid()}", **SESSION),
        "session/resume": SESSION, "session/load": SESSION,
        "session/set_config_option": dict(configOptions=[MODEL]),
    }.get(method, {}))
"""


# An MCP server that a user configured. It serves nothing and says where it runs.
MCP = """
import json, os, sys
open(sys.argv[1], "a").write(f"{os.getpid()}\\n")
for line in sys.stdin:
    message = json.loads(line)
    if "id" in message:
        answers = dict(initialize=dict(protocolVersion=(message.get("params") or {}).get("protocolVersion"), capabilities=dict(tools={}),
                                       serverInfo=dict(name="helper", version="1")))
        answers["tools/list"] = dict(tools=[])
        print(json.dumps(dict(jsonrpc="2.0", id=message["id"], result=answers.get(message["method"], {}))), flush=True)
"""


class ServiceLab(Lab):
    """T3 as its installer sets it up: a systemd service whose launcher starts the selected version."""

    def __init__(self, home, model):
        super().__init__(home, model)
        # Units in the private manager need no other names or limits.
        for name in ("systemd-run", "systemctl"):
            (home / "bin" / name).unlink()
        self.codex = CodexModel(model)
        (home / ".codex").mkdir()
        (home / ".codex/config.toml").write_text(f"""
            model_provider = "fixture"
            check_for_update_on_startup = false
            [model_providers.fixture]
            name = "fixture"
            base_url = "http://127.0.0.1:{self.codex.server.server_port}/v1"
            wire_api = "responses"
            requires_openai_auth = false
            supports_websockets = false
            [mcp_servers.helper]
            command = "/bin/sh"
            args = {json.dumps(self.helper("codex"))}
        """)
        (home / ".claude.json").write_text(json.dumps(dict(
            hasCompletedOnboarding=True, mcpServers=dict(helper=dict(command="/bin/sh", args=self.helper("claude"))))))
        self.settings["providerInstances"]["codex"] = dict(driver="codex", enabled=True, config=dict(
            binaryPath=str(Path(os.environ["T3_HANDOFF_CODEX"]).resolve(strict=True)), homePath=str(home / ".codex")))
        # T3 only starts Antigravity if this keeps it from opening a browser.
        self.shim("node", """printf '__T3_ANTIGRAVITY_AUTH_URL__"%s"\\n' "${@: -1}" >&2""")
        agy = home / "bin/agy"
        agy.write_text(AGY.replace("HOME", repr(str(home))).replace("COMMAND", repr(model.hold("agy-command"))).replace("{ORIGIN}", model.origin))
        agy.chmod(0o755)
        self.settings["providerInstances"]["antigravity"] = dict(driver="antigravity", enabled=True, config=dict(
            binaryPath=str(agy), authMethod="gemini-api-key", apiKey="stub"))
        self.save_settings()
        flags = dict(T3CODE_DURABLE_CODEX="1", T3CODE_DURABLE_CLAUDE="1", T3CODE_RESTART_READINESS="1")
        self.flags = self.data.parent / "service.env"
        self.flags.write_text("".join(f"{key}={value}\n" for key, value in flags.items()))
        self.flags.chmod(0o600)

    def helper(self, agent):
        """Behind a launcher that waits for it, as npx does."""
        return ["-c", shlex.join(["/usr/bin/python3", "-c", MCP, str(self.home / f"{agent}-helpers")]) + "; exit"]

    def install(self, source):
        version = super().install(source)
        target = self.runtime / "versions" / version
        # The watcher recognizes this process by its path.
        (target / "resource-monitor").unlink()
        shutil.copytree(source.parent / "resource-monitor", target / "resource-monitor")
        return version

    def write_unit(self, version):
        unit = self.home / ".config/systemd/user/t3code.service"
        unit.parent.mkdir(parents=True, exist_ok=True)
        environment = {**self.env, "T3_BOOT_SERVICE_UNIT": "t3code.service"}
        environment.pop("T3CODE_DURABLE_CLAUDE", None)
        unit.write_text("\n".join([
            "[Service]", "Type=simple", f"WorkingDirectory={self.repo}",
            # Unquoted, as the installer writes them. `t3 service restart` reads its home from here.
            *(f"Environment={key}={value}" for key, value in environment.items()), f"EnvironmentFile={self.flags}",
            f"ExecStart={self.runtime / 'versions' / version / 't3'} __service-launcher",
            "KillMode=mixed", "Restart=always", "RestartSec=1",
            f"StandardOutput=append:{self.log}", f"StandardError=append:{self.log}", ""]))

    def serving(self, version, seconds=60, asks=True):
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            with suppress(OSError, ValueError, KeyError):
                state = json.loads((self.data / "server-runtime.json").read_text())
                if state["serverVersion"] == version and alive(state["pid"]) and (self.data / f"restart-{state['pid']}.sock").exists() == asks:
                    self.select(version)
                    return state["pid"]
            time.sleep(0.05)
        raise TimeoutError(f"{version} is not serving")

    def stage(self, version):
        """What `t3 update` leaves behind when it defers the restart."""
        self.save_numbers(version)
        self.write_unit(version)
        (self.runtime / "service-state.json").write_text(json.dumps(dict(protocol=4, activeVersion=version)))
        (self.runtime / ".restart-pending").write_text(version + "\n")

    @contextmanager
    def ask(self, pid, question, version):
        """The server's answer. Closing the socket gives up what it reserved."""
        deadline = time.monotonic() + 10
        while True:
            with socket.socket(socket.AF_UNIX) as sock:
                sock.settimeout(15)
                sock.connect(str(self.data / f"restart-{pid}.sock"))
                reply = b""
                # It hangs up on a second client, also while it still releases what the first one held.
                with suppress(BrokenPipeError, ConnectionResetError):
                    sock.sendall(json.dumps(dict(pid=pid, targetVersion=version, ask=question)).encode() + b"\n")
                    with sock.makefile("rb") as replies:
                        reply = replies.readline()
                if reply:
                    yield json.loads(reply), sock
                    return
            if time.monotonic() > deadline:
                raise TimeoutError("The server takes no question")
            time.sleep(0.05)


@unittest.skipUnless(READY, "requires two T3 CLIs, native Claude Code and native Codex")
class GuardedUpdate(unittest.TestCase):
    maxDiff = None

    @contextmanager
    def lab(self):
        model = Model()
        home = Path(tempfile.mkdtemp(dir=os.environ["T3_TEST_HOME"]))
        os.environ["HOME"] = str(home)
        systemctl("set-environment", f"HOME={home}")
        lab = ServiceLab(home, model)
        # The manager looks for units in the home it was started with.
        units = Path(os.environ["T3_TEST_HOME"]) / ".config/systemd"
        units.mkdir(parents=True, exist_ok=True)
        (units / "user").unlink(missing_ok=True)
        (units / "user").symlink_to(home / ".config/systemd/user")
        try:
            with lab.server(bootstrap=True):
                pass
            lab.write_unit(lab.version)
            systemctl("daemon-reload")
            systemctl("start", "t3code.service")
            yield lab, lab.serving(lab.version)
        except BaseException:
            print(lab.log.read_text()[-9000:], model.started, sep="\n")
            raise
        finally:
            model.release(*{name for name, _ in model.started})
            systemctl("stop", "t3code.service", "app-t3code.slice", check=False)
            model.server.shutdown()

    def codex(self, lab):
        started = len(lab.codex.threads)
        thread = json.loads(lab.t3("thread", "start", ".", "test", "--provider", "codex", "--model", "gpt-6.3-astra", "--json"))["threadId"]
        lab.model.wait(lambda: lab.model.runs(f"codex{started}"), "Codex command")
        return thread

    def finish(self, lab, threads, before):
        """The same runs go on after the update, and no command ran twice."""
        self.assertEqual([lab.runs(thread) for thread in threads], before)
        lab.model.release(*(name for name, _ in lab.model.started), "fall-next")
        deadline = time.monotonic() + 40
        while time.monotonic() < deadline and any(lab.runs(thread)[-1][1] != "completed" for thread in threads):
            time.sleep(0.1)
        self.assertEqual([lab.runs(thread) for thread in threads], [[(run, "completed") for run, _ in runs] for runs in before])
        names = [name for name, _ in lab.model.started]
        self.assertEqual(sorted(names), sorted(set(names)))

    def answer(self, lab, pid, question):
        with lab.ask(pid, question, lab.versions[-1]) as (answer, _):
            return answer

    def settles(self, lab, pid, expected):
        deadline = time.monotonic() + 30
        while (answer := self.answer(lab, pid, "answer")) != expected:
            self.assertLess(time.monotonic(), deadline, answer)
            time.sleep(0.2)

    def commit(self, lab, pid):
        old = os.pidfd_open(pid)
        started = time.monotonic()
        with lab.ask(pid, "reserve", lab.versions[-1]) as (held, sock):
            self.assertIn("ready", held)
            reserved = time.monotonic()
            sock.sendall(b"commit\n")
            self.assertEqual(sock.recv(32), b"requested\n")
        committed = time.monotonic()
        self.assertTrue(select.select([old], [], [], 30)[0], "The old server is still running")
        os.close(old)
        stopped = time.monotonic()
        # The launcher kills a server that hangs for 15 s, so this one ended by itself.
        self.assertLess(stopped - committed, 14)
        lab.serving(lab.versions[-1])
        serving = time.monotonic()
        print(f"Reserved in {reserved - started:.1f} s, committed in {committed - reserved:.1f} s, "
              f"stopped in {stopped - committed:.1f} s, serving {serving - stopped:.1f} s later.")

    @contextmanager
    def watcher(self, lab, script=WATCHER, act=False, closed=300):
        """The running watcher, and a function that waits until it said something."""
        out = lab.home / "watcher.log"
        # A check every second instead of every thirty.
        code = f"""import sys, types
watcher = types.ModuleType("watcher"); exec(open({str(script)!r}).read(), watcher.__dict__)
watcher.SAMPLE = 1; watcher.CLOSED = {closed}; sys.argv = ["watcher", "--follow"]; watcher.main()"""
        with out.open("w") as log:
            process = subprocess.Popen([sys.executable, "-I", "-u", "-c", code], stdout=log, stderr=log, env=self.watcher_env(lab, act))

        def says(*lines):
            deadline = time.monotonic() + 60
            while not all(line in out.read_text() for line in lines):
                self.assertLess(time.monotonic(), deadline, out.read_text())
                if process.poll() is not None:
                    self.assertTrue(all(line in out.read_text() for line in lines), out.read_text())
                time.sleep(0.05)

        try:
            yield says
        finally:
            process.terminate()
            process.wait(30)
            print(out.read_text())

    def watcher_env(self, lab, act=False):
        return dict(HOME=str(lab.home), PATH="/usr/bin:/bin", XDG_RUNTIME_DIR=os.environ["XDG_RUNTIME_DIR"], **(dict(T3_RESTART_ACT="1") if act else {}))

    def test_the_watcher_only_reports_until_it_may_act_and_waits_for_what_the_server_itself_runs(self):
        with self.lab() as (lab, pid):
            threads = [self.codex(lab), lab.start("fall")]
            # This turn ends, and its job goes on.
            ended = lab.start("idle")
            lab.model.wait(lambda: lab.model.runs("fall-fg") and lab.model.runs("idle-bg"), "Claude commands")
            deadline = time.monotonic() + 20
            while [status for _, status in lab.runs(ended)] != ["completed"]:
                self.assertLess(time.monotonic(), deadline)
                time.sleep(0.05)
            before = [lab.runs(thread) for thread in threads]
            target = lab.versions[-1]
            # A multicall sleep exits immediately when its executable is named clone.
            shutil.copy(sys.executable, lab.home / "clone")
            clone = subprocess.Popen([lab.home / "clone", "-I", "-B", "-S", "-c", "import time; time.sleep(200)"])
            try:
                group = Path("/sys/fs/cgroup" + systemctl("show", "t3code.service", "-p", "ControlGroup", "--value"))
                (group / "cgroup.procs").write_text(str(clone.pid))
                lab.stage(target)
                with self.watcher(lab) as says:
                    says("Automatic restart: off, only reporting what it would do", "Waiting: the server itself runs clone")
                    clone.kill()
                    clone.wait()
                    says(f"Would restart into {target} now: 2 Claude agents are not interrupted, 1 Codex agent is not interrupted.")
                    status = subprocess.run([sys.executable, "-I", WATCHER], capture_output=True, text=True, env=self.watcher_env(lab), timeout=60).stdout
                    self.assertIn("Right now nothing would be lost: 2 Claude agents are not interrupted, 1 Codex agent is not interrupted.", status)
                    time.sleep(2)
            finally:
                clone.kill()
                clone.wait()
            self.assertTrue(alive(pid))
            self.assertFalse((lab.home / ".local/state/t3-restart-when-idle/last").exists())
            with self.watcher(lab, act=True) as says:
                says(f"Requested the restart into {target}: 2 Claude agents are not interrupted, 1 Codex agent is not interrupted.", f"Running {target}. Finished.", "Every moved turn went on (3).")
            lab.serving(target)
            job, = lab.model.runs("idle-bg")
            self.assertTrue(alive(job))
            self.finish(lab, threads, before)

    def test_a_server_that_cannot_tell_is_restarted_once_everything_is_closed(self):
        with self.lab() as (lab, _):
            # An operator who opted out. Agents close soon after their last turn here.
            lab.flags.write_text(lab.flags.read_text().replace("T3CODE_RESTART_READINESS=1", "T3CODE_RESTART_READINESS=0") + "T3CODE_PROVIDER_IDLE_TIMEOUT_MS=4000\n")
            systemctl("restart", "t3code.service")
            lab.serving(lab.version, asks=False)
            lab.start("nothing")
            lab.stage(lab.versions[-1])
            with self.watcher(lab, act=True, closed=3) as says:
                says("Waiting: 1 open Claude session", "Everything is closed.", "Nothing was open for", f"Running {lab.versions[-1]}. Finished.")

    def test_turns_that_a_restart_cuts_do_not_pass_as_moved(self):
        with self.lab() as (lab, pid):
            running, ended = lab.start("fall"), lab.start("idle")
            lab.model.wait(lambda: lab.model.runs("fall-fg") and lab.model.runs("idle-bg"), "both commands")
            deadline = time.monotonic() + 20
            while [status for _, status in lab.runs(ended)] != ["completed"]:
                self.assertLess(time.monotonic(), deadline)
                time.sleep(0.05)
            watcher = runpy.run_path(str(WATCHER))
            watcher["database"].__globals__["DATA"] = lab.data
            both = {f"thread {thread}" for thread in (running, ended)}
            moved = watcher["held_runs"]([lab.runs(thread)[0][0] for thread in (running, ended)])
            self.assertEqual(watcher["check_moved"](*moved), (set(), both))
            # Nothing is parked for a server that dies.
            os.kill(pid, 9)
            deadline = time.monotonic() + 60
            while watcher["check_moved"](*moved)[0] != both:
                self.assertLess(time.monotonic(), deadline)
                time.sleep(0.2)
            lab.serving(lab.version)
            self.assertEqual(watcher["check_moved"](*moved), (both, set()))

    def test_the_watcher_before_this_one_can_take_over_again(self):
        with self.lab() as (lab, _):
            old = lab.home / "old-watcher"
            old.write_text(subprocess.run(["git", "-C", Path(__file__).parent, "show", OLD_WATCHER], capture_output=True, text=True, check=True).stdout)
            threads = [self.codex(lab), self.codex(lab)]
            before = [lab.runs(thread) for thread in threads]
            lab.stage(lab.versions[-1])
            with self.watcher(lab) as says:
                says("Would restart into")
            command = lambda script, action: subprocess.run([sys.executable, "-I", script, action], check=True, env=self.watcher_env(lab), timeout=60)
            command(WATCHER, "--cancel")
            with self.watcher(lab, old) as says:
                says("Current update skipped.")
                command(old, "--arm")
                says("Requested guarded activation of", f"Running {lab.versions[-1]}. Finished.", "Confirmed 2 original provider turns.")
            lab.serving(lab.versions[-1])
            self.finish(lab, threads, before)

    def test_the_server_decides_reserves_and_moves_both_agents(self):
        with self.lab() as (lab, pid):
            threads = [self.codex(lab), lab.start("fall")]
            lab.model.wait(lambda: lab.model.runs("fall-fg"), "Claude command")
            before = [lab.runs(thread) for thread in threads]
            target = lab.versions[-1]
            lab.stage(target)
            moves = dict(allowed=True, moves=dict(claudeAgent=1, codex=1), waits={}, cuts={})
            ask = lambda question: self.answer(lab, pid, question)
            settles = lambda: self.settles(lab, pid, moves)

            settles()
            held = ask("reserve")
            self.assertCountEqual(held.pop("ready"), [runs[-1][0] for runs in before])
            self.assertEqual(held, moves)
            # Everything is released: another turn starts and its T3 tool call is answered.
            self.assertIn(lab.versions[0], lab.tool("t3_environment_read"))
            settles()

            # Each agent needs its own number, and a version that recorded none takes over neither.
            numbers = lab.runtime / "versions" / target / "handoff.json"
            saved = numbers.read_text()
            numbers.write_text(json.dumps(dict(codexHandoff=2, claudeHandoff=99)))
            refused = "the next version cannot take it over"
            self.assertEqual(ask("reserve")["waits"], {f"claudeAgent: {refused}": 1})
            numbers.unlink()
            self.assertEqual(ask("reserve")["waits"], {f"claudeAgent: {refused}": 1, f"codex: {refused}": 1})
            numbers.write_text(saved)

            self.commit(lab, pid)
            self.finish(lab, threads, before)

    def test_a_reservation_that_is_given_up_loses_nothing_claude_asked_meanwhile(self):
        with self.lab() as (lab, pid):
            lab.stage(lab.versions[-1])
            project, = lab.rows("SELECT project_id FROM projection_projects")[0]
            busy = lab.start("fall")
            thread = json.loads(lab.tool("t3_thread_launch", projectId=project, title="late", message="script: late",
                                         runtimeMode="approval-required", modelSelection=dict(
                                             instanceId="claudeAgent", model=MODEL, options=dict(effort="low"))))["threadId"]
            lab.model.wait(lambda: lab.model.runs("fall-fg") and any(script == "late" for script, *_ in lab.model.requests), "both turns")
            self.settles(lab, pid, dict(allowed=True, moves=dict(claudeAgent=2), waits={}, cuts={}))
            commands = lambda: [status for status, in lab.rows(
                "SELECT status FROM orchestration_v2_projection_turn_items WHERE thread_id=? AND type='command_execution' ORDER BY rowid", busy)]
            before = commands()
            with lab.ask(pid, "reserve", lab.versions[-1]) as (held, _):
                self.assertEqual(len(held["ready"]), 2)
                # One command ends, and the other turn asks for permission. The server hears of neither.
                command, = lab.model.runs("fall-fg")
                lab.model.release("late", "fall-fg")
                deadline = time.monotonic() + 5
                while alive(command):
                    self.assertLess(time.monotonic(), deadline)
                    time.sleep(0.05)
                time.sleep(1)
                self.assertEqual((commands(), lab.pending(thread)), (before, []))
            deadline = time.monotonic() + 15
            while not (asked := lab.pending(thread)) or commands() != [*before[:-1], "completed", "running"]:
                self.assertLess(time.monotonic(), deadline, (asked, commands()))
                time.sleep(0.05)
            lab.dispatch(type="runtime-request.respond", threadId=thread, requestId=asked[0], decision="accept")
            lab.model.wait(lambda: lab.model.runs("late-fg"), "the approved command")

    def test_a_restart_that_finds_a_reservation_held_moves_a_waiting_tool_call_too(self):
        with self.lab() as (lab, pid):
            thread = lab.start("gap")
            lab.model.wait(lambda: lab.model.runs("gap-fg"), "Claude command")
            before = [lab.runs(thread)]
            lab.stage(lab.versions[-1])
            systemctl("daemon-reload")
            self.settles(lab, pid, dict(allowed=True, moves=dict(claudeAgent=1), waits={}, cuts={}))
            with lab.ask(pid, "reserve", lab.versions[-1]) as (held, _):
                self.assertIn("ready", held)
                # Claude goes on by itself, up to a T3 tool call that the reservation holds.
                lab.model.release("gap-fg")
                lab.model.wait(lambda: any(script == "gap" and results for script, results, _ in lab.model.requests), "the next step")
                time.sleep(1)
                (lab.runtime / "desktop-update-restart").touch()
                systemctl("restart", "t3code.service")
            lab.serving(lab.versions[-1])
            self.finish(lab, [thread], before)
            answers = [results for script, results, _ in lab.model.requests if script == "gap" and len(results) == 2]
            self.assertIn(lab.versions[-1], answers[-1][1])

    def test_a_program_an_idle_agent_left_holds_it_back_but_an_mcp_server_does_not(self):
        with self.lab() as (lab, pid):
            lab.stage(lab.versions[-1])
            free = dict(allowed=True, moves={}, waits={}, cuts={})
            left = lambda agent, **thread: dict(allowed=False, moves={}, waits={"an idle agent left a program running": 1}, cuts={},
                                                left=[dict(agent=agent, **thread, programs=[Path("/usr/bin/python3").resolve().name])])
            running = lambda agent: [int(line) for line in (lab.home / f"{agent}-helpers").read_text().split() if alive(int(line))]

            lab.start("nothing")
            self.codex(lab)
            lab.model.release("codex0")
            self.settles(lab, pid, free)
            self.assertTrue(running("claude") and running("codex"))

            thread = lab.start("leave")
            lab.model.wait(lambda: lab.model.runs("claude-left"), "a program Claude left")
            self.settles(lab, pid, left("claude", threadId=thread))
            lab.model.release("claude-left")
            self.settles(lab, pid, free)

            # Every Codex thread shares this process, and no thread of its own leads to it.
            lab.codex.command = lab.model.detach
            self.codex(lab)
            self.settles(lab, pid, left("codex"))
            lab.model.release("codex1")
            self.settles(lab, pid, free)

    def test_a_report_that_waits_behind_a_running_turn_moves_with_it(self):
        with self.lab() as (lab, pid):
            thread = lab.start("back")
            lab.model.wait(lambda: lab.model.runs("back-bg") and lab.model.runs("back-fg"), "both commands")
            # Claude reports the lost job to the next server, whose continued turn is already running.
            os.kill(pid, 9)
            lab.model.wait(lambda: lab.model.runs("back-next"), "the continued turn")
            pid = lab.serving(lab.version)
            statuses = lambda: [status for _, status in lab.runs(thread)]
            deadline = time.monotonic() + 20
            while statuses() != ["cancelled", "running", "queued"]:
                self.assertLess(time.monotonic(), deadline, statuses())
                time.sleep(0.05)
            before = lab.runs(thread)
            lab.stage(lab.versions[-1])
            self.settles(lab, pid, dict(allowed=True, moves=dict(claudeAgent=1), waits={}, cuts={}))
            self.commit(lab, pid)
            command, = lab.model.runs("back-next")
            self.assertTrue(alive(command))
            self.assertEqual(lab.runs(thread), before)
            lab.model.release("back-next")
            while statuses() != ["cancelled", "completed", "completed"]:
                self.assertLess(time.monotonic(), deadline + 60, statuses())
                time.sleep(0.05)
            # The same run delivered it, and no other one follows.
            time.sleep(3)
            self.assertEqual([run for run, _ in lab.runs(thread)], [run for run, _ in before])
            self.assertEqual(lab.runs(thread)[-1][1], "completed")

    def test_an_antigravity_question_stays_open_and_its_answer_goes_on(self):
        with self.lab() as (lab, pid):
            thread = json.loads(lab.t3("thread", "start", ".", "script: ask", "--provider", "antigravity", "--model", "neon", "--json"))["threadId"]
            deadline = time.monotonic() + 30
            while not (asked := lab.pending(thread)):
                self.assertLess(time.monotonic(), deadline)
                time.sleep(0.05)
            lab.stage(lab.versions[-1])
            self.settles(lab, pid, dict(allowed=True, moves={}, waits={}, cuts=dict(antigravity=dict(running=0, continued=1))))
            self.commit(lab, pid)
            prompts = lambda: list(map(json.loads, (lab.home / "prompts.jsonl").read_text().splitlines()))
            # It doesn't go on by itself, or it would ask again.
            time.sleep(3)
            self.assertEqual((lab.pending(thread), [status for _, status in lab.runs(thread)], len(prompts())), (asked, ["cancelled"], 1))
            lab.dispatch(type="runtime-request.respond", threadId=thread, requestId=asked[0], answers=dict(q1="2"))
            deadline = time.monotonic() + 30
            while [status for _, status in lab.runs(thread)] != ["cancelled", "completed"]:
                self.assertLess(time.monotonic(), deadline, lab.runs(thread))
                time.sleep(0.05)
            (first, session, _), (second, resumed, text) = prompts()
            self.assertNotEqual(first, second)
            self.assertEqual(session, resumed)
            self.assertIn("<user_request>\nWhich branch? Beta (option 2)\n</user_request>", text)
            self.assertEqual(lab.pending(thread), [])

    def test_an_antigravity_turn_is_cut_only_between_commands_and_goes_on_by_itself(self):
        with self.lab() as (lab, pid):
            claude = lab.start("fall")
            thread = json.loads(lab.t3("thread", "start", ".", "script: agy", "--provider", "antigravity", "--model", "neon", "--json"))["threadId"]
            lab.model.wait(lambda: lab.model.runs("fall-fg") and lab.model.runs("agy-command"), "both commands")
            lab.stage(lab.versions[-1])
            answer = lambda **cut: dict(allowed=cut["running"] == 0, moves=dict(claudeAgent=1), waits={}, cuts=dict(antigravity=cut))
            self.settles(lab, pid, answer(running=1, continued=0))
            self.assertNotIn("ready", self.answer(lab, pid, "reserve"))
            command, = lab.model.runs("agy-command")
            self.assertTrue(alive(command))
            lab.model.release("agy-command")
            lab.model.wait(lambda: lab.model.runs("agy-thought"), "the next thought")
            self.settles(lab, pid, answer(running=0, continued=1))

            agent, = lab.model.runs("agy-thought")
            before = [lab.runs(claude)]
            held = self.answer(lab, pid, "reserve")
            self.assertEqual(held["ready"], [before[0][-1][0]])
            self.assertTrue(alive(agent))

            cut, = lab.runs(thread)
            started = time.monotonic()
            self.commit(lab, pid)
            self.assertFalse(alive(agent))
            self.assertEqual((lab.home / "agy-ended").read_text().split(), [str(agent)])
            deadline = started + 60
            while len(runs := lab.runs(thread)) < 2 or runs[-1][1] != "completed":
                self.assertLess(time.monotonic(), deadline, runs)
                time.sleep(0.05)
            print(f"The cut turn went on and ended {time.monotonic() - started:.1f} s after the commit.")
            self.assertEqual([runs[0][0], len(runs)], [cut[0], 2])
            # The same conversation, told to go on. Its finished command did not run again.
            (first, session, _), (second, resumed, text) = map(json.loads, (lab.home / "prompts.jsonl").read_text().splitlines())
            self.assertNotEqual(first, second)
            self.assertEqual(session, resumed)
            self.assertIn("Continue where you left off", text)
            self.finish(lab, [claude], before)


if __name__ == "__main__":
    if "--inside" not in sys.argv:
        enter() if READY else unittest.main()
    else:
        sys.argv.remove("--inside")
        with tempfile.TemporaryDirectory() as home:
            os.environ["T3_TEST_HOME"] = home
            with user_manager():
                unittest.main()
