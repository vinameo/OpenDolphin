#!/usr/bin/env python3
"""End-to-end simulation of one change on the real Docker Compose stack.

Two fake MCP clients (Worker and Reviewer) drive the real server through the same steps as the
kit skills, using the real scripts/dolphin/dolphin.py and two temporary git checkouts whose
origin is a local bare repository served on loopback by `git daemon`.

It checks the five acceptance criteria of ticket 15:
  1. the full change path, with each turn change waking `dolphin.py wait`;
  2. the Worker restarted in the middle of a round resumes the same work without `drift`;
  3. the Worker dying after pushing but before handoff still hands the turn to the Reviewer;
  4. a SHA that is not on `origin` makes the receiver BLOCK and wait for the owner;
  5. the final session history is complete and in order.

Run it with:
  pnpm simulate:change

Environment:
  SIM_PORT            host port for the simulation stack, default 18789
  KEEP_STACK=1        leave the Compose stack running afterwards
  DOLPHIN_KIT_REPO    OpenSpec-Workflow-Kit checkout (default ../OpenSpec-Workflow-Kit)
"""
from __future__ import annotations

import base64
import hashlib
import json
import os
import secrets
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DOLPHIN = ROOT / "scripts" / "dolphin" / "dolphin.py"
REDIRECT_URI = "https://antigravity.google/oauth-callback"
PASSWORD = "simulation-password-123"
VERIFIER = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"

PROPOSAL = "# greet-staff\n\n**Risk:** 3/10\n**Approved:** 2026-01-01\n"
VERIFY_1 = "# Verification\n\n## Round 1\n\nBuild done.\n"
VERIFY_2 = "\n## Round 2\n\nReview fix done.\n"
VERIFY_3 = "\n## Round 3\n\nUAT feedback fixed.\n"
REVIEW_1_FIX = "# Review\n\n## Round 1\n\n**Status:** CHANGES_REQUESTED\n"
REVIEW_2_OK = "\n## Round 2\n\n**Status:** APPROVED\n"
REVIEW_3_OK = "\n## Round 3\n\n**Status:** APPROVED\n"
FEEDBACK_2 = "# Feedback\n\n## Round 2\n\nUAT found a layout issue.\n"

WORKFLOW = """[project]
name = "Demo"
base_branch = "main"
merge_branch = "develop"
remote = "origin"
owner = "Kai"

[agents.designer]
agent = "designer-a"
tool = "Designer"
folder = "~/Dev/Demo-Design"

[agents.coder]
agent = "coder-a"
tool = "Coder"
folder = "~/Dev/Demo"

[agents.reviewer]
agent = "reviewer-a"
tool = "Reviewer"
folder = "~/Dev/Demo-Review"

[dolphin]
enabled = false
"""


class SimulationError(RuntimeError):
    pass


def check(condition: bool, message: str) -> None:
    if not condition:
        raise SimulationError(message)


def find_kit_scripts() -> Path:
    configured = os.environ.get("DOLPHIN_KIT_REPO")
    kit = Path(configured).expanduser() if configured else ROOT.parent / "OpenSpec-Workflow-Kit"
    for rel in ("kit/openspec/scripts", "openspec/scripts"):
        candidate = kit / rel
        if (candidate / "wfconfig.py").is_file():
            return candidate
    raise SimulationError(f"wfconfig.py not found in {kit} (set DOLPHIN_KIT_REPO)")


KIT_SCRIPTS = find_kit_scripts()
SCRIPT_ENV = {
    **os.environ,
    "PYTHONPATH": str(KIT_SCRIPTS)
    + (os.pathsep + os.environ["PYTHONPATH"] if os.environ.get("PYTHONPATH") else ""),
}


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


OPENER = urllib.request.build_opener(NoRedirect)


def http(method: str, url: str, body: bytes | None = None, headers: dict[str, str] | None = None):
    request = urllib.request.Request(url, data=body, method=method, headers=headers or {})
    try:
        with OPENER.open(request, timeout=30) as response:
            return response.status, response.headers, response.read()
    except urllib.error.HTTPError as error:
        return error.code, error.headers, error.read()


def oauth_token(base: str, role: str) -> str:
    status, _, body = http(
        "POST",
        f"{base}/oauth/register",
        json.dumps({"client_name": f"simulation-{role}", "redirect_uris": [REDIRECT_URI]}).encode(),
        {"Content-Type": "application/json"},
    )
    check(status == 201, f"OAuth register failed for {role}: HTTP {status}")
    client_id = json.loads(body)["client_id"]
    challenge = base64.urlsafe_b64encode(hashlib.sha256(VERIFIER.encode()).digest()).rstrip(b"=").decode()
    params = urllib.parse.urlencode({
        "client_id": client_id,
        "redirect_uri": REDIRECT_URI,
        "response_type": "code",
        "code_challenge": challenge,
        "code_challenge_method": "S256",
        "state": f"simulation-{role}",
        "resource": f"{base}/{role}/mcp",
    })
    status, headers, _ = http("GET", f"{base}/oauth/authorize?{params}")
    check(status == 302, f"OAuth authorize failed for {role}: HTTP {status}")
    location = urllib.parse.urlsplit(headers["Location"])
    query = urllib.parse.parse_qs(location.query)
    req_id = (query.get("req_id") or query.get("reqId") or [""])[0]
    check(bool(req_id), f"OAuth authorize did not return a request id for {role}")

    status, headers, _ = http(
        "POST",
        f"{base}/oauth/login",
        json.dumps({"reqId": req_id, "username": "admin", "password": PASSWORD}).encode(),
        {"Content-Type": "application/json"},
    )
    check(status == 200, f"OAuth login failed for {role}: HTTP {status}")
    cookie = headers["Set-Cookie"].split(";")[0]

    status, _, body = http(
        "POST",
        f"{base}/oauth/consent",
        json.dumps({"reqId": req_id, "allow": True}).encode(),
        {"Content-Type": "application/json", "Cookie": cookie},
    )
    check(status == 200, f"OAuth consent failed for {role}: HTTP {status}")
    redirect = urllib.parse.urlsplit(json.loads(body)["redirectUrl"])
    code = urllib.parse.parse_qs(redirect.query)["code"][0]

    status, _, body = http(
        "POST",
        f"{base}/oauth/token",
        urllib.parse.urlencode({
            "grant_type": "authorization_code",
            "code": code,
            "client_id": client_id,
            "redirect_uri": REDIRECT_URI,
            "code_verifier": VERIFIER,
        }).encode(),
        {"Content-Type": "application/x-www-form-urlencoded"},
    )
    check(status == 200, f"OAuth token exchange failed for {role}: HTTP {status}")
    return json.loads(body)["access_token"]


def mcp_response_json(headers, body: bytes):
    content_type = headers.get("Content-Type", "")
    if "text/event-stream" in content_type:
        events: list[dict] = []
        data: list[str] = []
        for line in body.decode().splitlines() + [""]:
            if line.startswith("data:"):
                data.append(line[5:].strip())
            elif not line.strip() and data:
                try:
                    events.append(json.loads("\n".join(data)))
                except json.JSONDecodeError:
                    pass
                data = []
        check(bool(events), "empty MCP event stream")
        return events[-1]
    return json.loads(body)


class McpClient:
    def __init__(self, base: str, role: str, token: str):
        self.base = base
        self.role = role
        self._token = token
        self._id = 0
        self._open()

    def _call(self, method: str, params: dict | None = None, *, notify: bool = False):
        payload: dict[str, object] = {"jsonrpc": "2.0", "method": method}
        if not notify:
            self._id += 1
            payload["id"] = self._id
        if params is not None:
            payload["params"] = params
        status, headers, body = http(
            "POST",
            f"{self.base}/{self.role}/mcp",
            json.dumps(payload).encode(),
            {
                "Content-Type": "application/json",
                "Accept": "application/json, text/event-stream",
                "Authorization": f"Bearer {self._token}",
            },
        )
        check(status in (200, 202), f"MCP {method} failed: HTTP {status}")
        if status == 202 or not body.strip():
            return None
        message = mcp_response_json(headers, body)
        if "error" in message:
            raise SimulationError(f"MCP {method} error: {message['error']}")
        return message.get("result")

    def _open(self) -> None:
        self._call("initialize", {
            "protocolVersion": "2025-03-26",
            "capabilities": {},
            "clientInfo": {"name": "simulate-change", "version": "1.0.0"},
        })
        self._call("notifications/initialized", notify=True)

    def tool(self, name: str, arguments: dict) -> dict:
        result = self._call("tools/call", {"name": name, "arguments": arguments})
        check(result is not None, f"empty tool result for {name}")
        text = result["content"][0]["text"]
        if result.get("isError"):
            raise SimulationError(f"{name} failed: {text}")
        return json.loads(text)


def git(cwd: Path, *args: str, check_return: bool = True) -> str:
    completed = subprocess.run(
        ["git", *args], cwd=cwd, capture_output=True, text=True, encoding="utf-8"
    )
    if check_return and completed.returncode != 0:
        raise SimulationError(f"git {' '.join(args)} failed: {completed.stderr.strip()}")
    return completed.stdout.strip()


def write_file(repo: Path, rel: str, text: str) -> None:
    path = repo / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


def configure_repo(repo: Path) -> None:
    git(repo, "config", "user.name", "Simulation")
    git(repo, "config", "user.email", "simulation@example.com")
    git(repo, "config", "commit.gpgsign", "false")


def commit_and_push(repo: Path, branch: str, message: str) -> str:
    git(repo, "add", "-A")
    git(repo, "commit", "-q", "-m", message)
    sha = git(repo, "rev-parse", "HEAD")
    git(repo, "push", "-q", "origin", f"HEAD:{branch}")
    return sha


def dolphin(checkout: Path, *args: str, timeout: float = 30.0) -> subprocess.CompletedProcess:
    return subprocess.run(
        [sys.executable, str(DOLPHIN), *args],
        cwd=checkout,
        env=SCRIPT_ENV,
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=timeout,
    )


def dolphin_json(checkout: Path, *args: str) -> dict:
    completed = dolphin(checkout, *args)
    if completed.returncode != 0:
        raise SimulationError(
            f"dolphin.py {args[0]} exited {completed.returncode}: {completed.stderr.strip()}"
        )
    return json.loads(completed.stdout)


def free_port() -> int:
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    sock.close()
    return port


class WaitHandle:
    def __init__(self, agent: "FakeAgent", change: str, response: dict):
        self.agent = agent
        self.change = change
        self._out = tempfile.TemporaryFile(mode="w+b")
        self._err = tempfile.TemporaryFile(mode="w+b")
        self._proc = subprocess.Popen(
            [
                sys.executable,
                str(DOLPHIN),
                "wait",
                "--url",
                response["turnUrl"],
                "--ticket",
                response["ticket"],
            ],
            cwd=agent.checkout,
            env=SCRIPT_ENV,
            stdout=self._out,
            stderr=self._err,
        )
        agent.sim._handles.add(self)

    def _read(self) -> tuple[str, str]:
        self._out.seek(0)
        self._err.seek(0)
        return (
            self._out.read().decode("utf-8", "replace"),
            self._err.read().decode("utf-8", "replace"),
        )

    def settle(self) -> None:
        time.sleep(0.15)
        if self._proc.poll() is not None:
            stdout, stderr = self._read()
            raise SimulationError(
                f"wait for {self.change} exited early with {self._proc.returncode}: "
                f"stdout={stdout!r} stderr={stderr!r}"
            )

    def assert_alive(self, label: str) -> None:
        if self._proc.poll() is not None:
            stdout, stderr = self._read()
            raise SimulationError(
                f"wait for {self.change} exited during {label} with {self._proc.returncode}: "
                f"stdout={stdout!r} stderr={stderr!r}"
            )

    def collect(self, *, status: str, state: str | None = None, round: int | None = None,
                timeout: float = 5.0) -> dict:
        try:
            code = self._proc.wait(timeout=timeout)
        except subprocess.TimeoutExpired as error:
            self.close()
            raise SimulationError(f"dolphin.py wait for {self.change} did not exit") from error
        stdout, stderr = self._read()
        self.close()
        check(code == 0, f"dolphin.py wait for {self.change} exited {code}: {stderr.strip()}")
        check(stderr == "", f"dolphin.py wait wrote stderr while answering {self.change}: {stderr!r}")
        lines = stdout.strip().splitlines()
        check(len(lines) == 1, f"expected one JSON line from wait, got: {stdout!r}")
        answer = json.loads(lines[0])
        check(answer.get("status") == status,
              f"expected wait status {status} for {self.change}, got {answer.get('status')}")
        if state is not None:
            check(answer.get("state") == state,
                  f"expected wait state {state} for {self.change}, got {answer.get('state')}")
        if round is not None:
            check(answer.get("round") == round,
                  f"expected wait round {round} for {self.change}, got {answer.get('round')}")
        check("ticket" not in answer, "wait answer contained a ticket")
        return answer

    def close(self) -> None:
        if self._proc.poll() is None:
            self._proc.kill()
            self._proc.wait()
        if self.agent.sim._handles.discard(self):
            self._out.close()
            self._err.close()


class FakeAgent:
    def __init__(self, sim: "Simulation", role: str, token: str, checkout: Path):
        self.sim = sim
        self.role = role
        self.checkout = checkout
        self.client = McpClient(sim.base, role, token)
        self.agent_id: str | None = None
        self.change: str | None = None

    def info(self) -> dict:
        return dolphin_json(self.checkout, "info")

    def state(self, change: str) -> dict:
        return dolphin_json(self.checkout, "state", change)

    def register(self, change: str, *, with_state: bool = True) -> dict:
        info = self.info()
        expected_role = "coder" if self.role == "worker" else "reviewer"
        check(info.get("role") == expected_role,
              f"checkout {self.checkout.name} resolved to {info.get('role')}, expected {expected_role}")
        arguments = {
            "repoUrl": info["repoUrl"],
            "hostname": info["hostname"],
            "workspace": info["workspace"],
            "baseBranch": info["baseBranch"],
            "mergeBranch": info["mergeBranch"],
        }
        if with_state:
            arguments["gitState"] = self.state(change)
        response = self.client.tool("dolphin_register", arguments)
        check(isinstance(response.get("agentId"), str), "register did not return agentId")
        self.agent_id = response["agentId"]
        self.change = change
        return response

    def restart(self, change: str, *, with_state: bool = True) -> dict:
        self.agent_id = None
        return self.register(change, with_state=with_state)

    def wait_now(self, change: str) -> dict:
        check(self.agent_id is not None, "agent is not registered")
        return self.client.tool("dolphin_wait", {"agentId": self.agent_id, "changeName": change})

    def start_wait(self, change: str) -> "WaitHandle | dict":
        response = self.wait_now(change)
        if response.get("status") != "WAIT":
            return response
        check(isinstance(response.get("ticket"), str), "WAIT response has no ticket")
        check(isinstance(response.get("turnUrl"), str), "WAIT response has no turnUrl")
        check(isinstance(response.get("checkAfterSec"), int), "WAIT response has no checkAfterSec")
        handle = WaitHandle(self, change, response)
        handle.settle()
        return handle

    def acquire(self, change: str) -> dict:
        check(self.agent_id is not None, "agent is not registered")
        response = self.client.tool("dolphin_acquire", {"agentId": self.agent_id, "changeName": change})
        return response

    def dolphin_acquire(self, change: str, sha: str) -> subprocess.CompletedProcess:
        return dolphin(self.checkout, "acquire", change, "--sha", sha)

    def handoff(self, change: str, summary: str) -> tuple[dict, dict]:
        check(self.agent_id is not None, "agent is not registered")
        git_result = dolphin_json(self.checkout, "handoff", change)
        result = self.client.tool(
            "dolphin_handoff",
            {**git_result, "agentId": self.agent_id, "summary": summary},
        )
        return git_result, result

    def status(self, change: str, *, history: bool = False) -> dict:
        check(self.agent_id is not None, "agent is not registered")
        return self.client.tool(
            "dolphin_status",
            {"agentId": self.agent_id, "changeName": change, "history": history},
        )


class Simulation:
    def __init__(self) -> None:
        self.port = int(os.environ.get("SIM_PORT", "18789"))
        self.base = f"http://localhost:{self.port}"
        self.project = os.environ.get("COMPOSE_PROJECT_NAME", "opendolphin-sim")
        self.compose_env = {
            **os.environ,
            "COMPOSE_PROJECT_NAME": self.project,
            "COMPOSE_DISABLE_ENV_FILE": "1",
            "APP_PORT": str(self.port),
            "PUBLIC_BASE_URL": self.base,
            "JWT_SECRET": secrets.token_hex(32),
        }
        self._handles: set[WaitHandle] = set()
        self._daemon: subprocess.Popen | None = None

    def compose(self, *args: str, timeout: float | None = None,
                check_return: bool = True) -> subprocess.CompletedProcess:
        result = subprocess.run(
            ["docker", "compose", *args],
            cwd=ROOT,
            env=self.compose_env,
            capture_output=True,
            text=True,
            timeout=timeout,
        )
        if check_return and result.returncode != 0:
            raise SimulationError(
                f"docker compose {' '.join(args)} failed:\n{result.stdout}\n{result.stderr}"
            )
        return result

    def start_stack(self) -> None:
        self.compose("down", "--volumes", "--remove-orphans", check_return=False)
        self.compose("up", "--detach", "--build", "--wait", timeout=600)
        result = subprocess.run(
            ["docker", "compose", "exec", "-T", "server", "node", "dist/cli.js", "user:set", "admin"],
            cwd=ROOT,
            env=self.compose_env,
            input=PASSWORD + "\n",
            capture_output=True,
            text=True,
            timeout=60,
        )
        if result.returncode != 0:
            raise SimulationError(f"user:set failed: {result.stdout}\n{result.stderr}")

    def stop_stack(self) -> None:
        if os.environ.get("KEEP_STACK") == "1":
            return
        self.compose("down", "--volumes", "--remove-orphans", "--rmi", "local", check_return=False)

    def start_git_server(self, tmp: Path) -> tuple[str, Path]:
        bare = tmp / "Demo.git"
        git(tmp, "init", "-q", "--bare", "-b", "main", str(bare))
        git(bare, "config", "daemon.receivepack", "true")
        port = free_port()
        self._daemon = subprocess.Popen(
            [
                "git", "daemon",
                "--listen=127.0.0.1",
                f"--port={port}",
                "--export-all",
                "--enable=receive-pack",
                f"--base-path={tmp}",
                str(tmp),
            ],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            if self._daemon.poll() is not None:
                raise SimulationError("git daemon exited before accepting connections")
            try:
                with socket.create_connection(("127.0.0.1", port), timeout=0.2):
                    break
            except OSError:
                time.sleep(0.05)
        else:
            raise SimulationError("git daemon did not start in time")
        return f"git://127.0.0.1:{port}/Demo.git", bare

    def close_git_server(self) -> None:
        if self._daemon is not None:
            self._daemon.terminate()
            try:
                self._daemon.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self._daemon.kill()
                self._daemon.wait()
            self._daemon = None

    def close_handles(self) -> None:
        for handle in list(self._handles):
            handle.close()


def make_workflow_commit(tmp: Path, url: str) -> None:
    seed = tmp / "seed"
    git(tmp, "clone", "-q", url, str(seed))
    configure_repo(seed)
    write_file(seed, "openspec/workflow.toml", WORKFLOW)
    write_file(seed, "openspec/scripts/dolphin.py", DOLPHIN.read_text(encoding="utf-8"))
    git(seed, "add", "-A")
    git(seed, "commit", "-q", "-m", "install kit config")
    git(seed, "push", "-q", "origin", "main")
    git(seed, "push", "-q", "origin", "main:refs/heads/develop")


def push_new_change(checkout: Path, branch: str, change: str, *, base: str = "origin/main") -> str:
    git(checkout, "fetch", "-q", "origin")
    git(checkout, "switch", "-q", "-C", branch, base)
    write_file(checkout, f"openspec/changes/{change}/proposal.md", PROPOSAL)
    sha = commit_and_push(checkout, branch, f"{change}: approved")
    return sha


def commit_work(agent: FakeAgent, change: str, branch: str, files: dict[str, str], message: str) -> str:
    for rel, text in files.items():
        write_file(agent.checkout, rel, text)
    return commit_and_push(agent.checkout, branch, message)


def acquire_and_checkout(agent: FakeAgent, change: str, sha: str) -> dict:
    acquired = agent.acquire(change)
    check(acquired.get("claimed") is True, f"agent did not claim {change}: {acquired.get('state')}")
    completed = agent.dolphin_acquire(change, sha)
    check(completed.returncode == 0,
          f"dolphin.py acquire {change} --sha {sha[:8]} exited {completed.returncode}: "
          f"{completed.stderr.strip()}")
    return acquired


def merge_into_develop(repo: Path, branch: str, message: str) -> None:
    git(repo, "fetch", "-q", "origin")
    git(repo, "switch", "-q", "-C", "develop", "origin/develop")
    git(repo, "merge", "-q", "--no-ff", f"origin/{branch}", "-m", message)
    git(repo, "push", "-q", "origin", "develop")


def merge_into_main(repo: Path, branch: str, message: str) -> None:
    git(repo, "fetch", "-q", "origin")
    git(repo, "switch", "-q", "-C", "main", "origin/main")
    git(repo, "merge", "-q", "--no-ff", f"origin/{branch}", "-m", message)
    git(repo, "push", "-q", "origin", "main")


def publish_feedback(repo: Path, branch: str, change: str, text: str) -> str:
    git(repo, "fetch", "-q", "origin")
    git(repo, "switch", "-q", branch)
    git(repo, "merge", "-q", "--ff-only", f"origin/{branch}")
    write_file(repo, f"openspec/changes/{change}/feedback.md", text)
    return commit_and_push(repo, branch, f"{change}: owner feedback round 2")


def archive_change(repo: Path, branch: str, change: str) -> str:
    git(repo, "fetch", "-q", "origin")
    git(repo, "switch", "-q", branch)
    git(repo, "merge", "-q", "--ff-only", f"origin/{branch}")
    source = repo / "openspec" / "changes" / change
    destination = repo / "openspec" / "changes" / "archive" / f"2026-01-01-{change}"
    destination.parent.mkdir(parents=True, exist_ok=True)
    shutil.move(str(source), str(destination))
    return commit_and_push(repo, branch, f"{change}: archive")


def run_simulation(sim: Simulation) -> None:
    change = "greet-staff"
    branch = "change/0001-greet-staff"

    with tempfile.TemporaryDirectory(prefix="opendolphin-sim-") as temp:
        tmp = Path(temp)
        url, _bare = sim.start_git_server(tmp)
        try:
            make_workflow_commit(tmp, url)

            # The approved spec branch already exists before either agent starts.
            seed = tmp / "seed"
            git(seed, "switch", "-q", "-c", branch, "main")
            write_file(seed, f"openspec/changes/{change}/proposal.md", PROPOSAL)
            p_sha = commit_and_push(seed, branch, f"{change}: approved")
            git(seed, "switch", "-q", "main")

            worker_dir = tmp / "Demo"
            reviewer_dir = tmp / "Demo-Review"
            git(tmp, "clone", "-q", url, str(worker_dir))
            git(tmp, "clone", "-q", url, str(reviewer_dir))
            configure_repo(worker_dir)
            configure_repo(reviewer_dir)

            sim.start_stack()
            worker_token = oauth_token(sim.base, "worker")
            reviewer_token = oauth_token(sim.base, "reviewer")

            worker = FakeAgent(sim, "worker", worker_token, worker_dir)
            reviewer = FakeAgent(sim, "reviewer", reviewer_token, reviewer_dir)

            # Both windows start from the top of the skill loop.
            worker_reg = worker.register(change)
            check(worker_reg.get("drift") is None, "first Worker register reported drift")
            check(worker_reg["session"]["state"] == "READY_TO_BUILD", "Worker did not create READY_TO_BUILD")
            worker_id = worker_reg["agentId"]
            reviewer_reg = reviewer.register(change)
            check(reviewer_reg.get("drift") is None, "first Reviewer register reported drift")
            check(isinstance(reviewer_reg.get("agentId"), str), "Reviewer register returned no agentId")
            check(reviewer_reg["session"]["state"] == "READY_TO_BUILD",
                  "Reviewer register changed READY_TO_BUILD")

            # Reviewer waits in the background from the beginning.
            reviewer_wait = reviewer.start_wait(change)
            check(isinstance(reviewer_wait, WaitHandle), "Reviewer did not start waiting in WAIT")

            # Worker's first turn is immediate; it acquires the change.
            worker_first = worker.wait_now(change)
            check(worker_first.get("status") == "ACTION_REQUIRED", "Worker was not told it was its turn")
            check(worker_first.get("state") == "READY_TO_BUILD", "Worker turn state was wrong")
            worker_acquired = worker.acquire(change)
            check(worker_acquired.get("claimed") is True, "Worker did not claim READY_TO_BUILD")
            check(worker_acquired.get("state") == "BUILDING", "Worker acquire did not enter BUILDING")
            check(worker_acquired.get("expectedSha") == p_sha, "acquire returned the wrong expectedSha")
            check(worker.dolphin_acquire(change, p_sha).returncode == 0, "dolphin.py acquire failed at first turn")
            check(git(worker_dir, "rev-parse", "--abbrev-ref", "HEAD") == branch,
                  "Worker checkout is not on the change branch")

            # Criterion 2: kill the fake Worker mid-round after a partial pushed commit, then restart the loop.
            partial = commit_work(
                worker, change, branch,
                {"src/feature.py": "def greet():\n    return 'hi'\n"},
                f"{change}: start code",
            )
            restarted = worker.restart(change)
            check(restarted.get("drift") is None, "restarted Worker got drift mid-round")
            check(restarted["agentId"] == worker_id, "restart created a different AgentInstance")
            check(restarted["session"]["state"] == "BUILDING", "restart lost the BUILDING state")
            check(restarted["session"]["round"] == 1, "restart changed the round")
            check(restarted["session"]["expectedSha"] == partial,
                  "restart did not pick up the pushed partial commit from git")
            resumed_wait = worker.wait_now(change)
            check(resumed_wait.get("status") == "ACTION_REQUIRED",
                  "restarted Worker was not still on turn")
            check(resumed_wait.get("state") == "BUILDING", "restarted Worker turn state changed")
            resumed = acquire_and_checkout(worker, change, partial)
            check(resumed.get("state") == "BUILDING", "restarted Worker acquire did not stay BUILDING")
            check(git(worker_dir, "rev-parse", "HEAD") == partial,
                  "restarted Worker checkout did not stay on the pushed commit")
            reviewer_wait.assert_alive("Worker restarted mid-round")

            # Criterion 3: Worker pushes the review commit and dies before handoff.
            q_sha = commit_work(
                worker, change, branch,
                {
                    f"openspec/changes/{change}/verification.md": VERIFY_1,
                    "src/feature.py": "def greet():\n    return 'hello'\n",
                },
                f"{change}: round 1 ready for review",
            )
            check(q_sha != partial, "round 1 commit did not change the branch")
            restarted_after_push = worker.restart(change)
            check(restarted_after_push.get("drift") is None,
                  "Worker restart after push reported drift")
            check(restarted_after_push["agentId"] == worker_id,
                  "Worker restart after push created a different AgentInstance")
            check(restarted_after_push["session"]["state"] == "READY_FOR_REVIEW",
                  "Worker restart after push did not sync to READY_FOR_REVIEW")
            check(restarted_after_push["session"]["expectedSha"] == q_sha,
                  "Worker restart after push did not sync to the new commit")
            check(restarted_after_push["session"]["holder"] is None,
                  "Worker restart after push left the old holder on the session")
            reviewer_woken = reviewer_wait.collect(
                status="ACTION_REQUIRED", state="READY_FOR_REVIEW", round=1
            )
            check(reviewer_woken["changeName"] == change, "Reviewer woke for the wrong change")

            worker_wait = worker.start_wait(change)
            check(isinstance(worker_wait, WaitHandle), "Worker did not wait for the Reviewer")

            # Reviewer round 1: request changes.
            rev_acquired = acquire_and_checkout(reviewer, change, q_sha)
            check(rev_acquired.get("state") == "REVIEWING", "Reviewer acquire did not enter REVIEWING")
            s_sha = commit_work(
                reviewer, change, branch,
                {f"openspec/changes/{change}/review.md": REVIEW_1_FIX},
                f"{change}: review round 1 (CHANGES_REQUESTED)",
            )
            git_res, mcp_res = reviewer.handoff(change, "Round 1: please fix the greeting")
            check(git_res["event"] == "CHANGES_REQUESTED", "Reviewer handoff event was not CHANGES_REQUESTED")
            check(mcp_res["state"] == "CHANGES_REQUESTED", "Server did not enter CHANGES_REQUESTED")
            check(mcp_res["nextTurn"] == "WORKER", "CHANGES_REQUESTED did not hand the turn to Worker")
            worker_woken = worker_wait.collect(
                status="ACTION_REQUIRED", state="CHANGES_REQUESTED", round=1
            )
            check(worker_woken["changeName"] == change, "Worker woke for the wrong change")

            reviewer_wait_2 = reviewer.start_wait(change)
            check(isinstance(reviewer_wait_2, WaitHandle), "Reviewer did not wait for round 2")

            # Worker round 2: fix and hand back.
            worker_acquired_2 = acquire_and_checkout(worker, change, s_sha)
            check(worker_acquired_2.get("state") == "FIXING", "Worker acquire did not enter FIXING")
            t_sha = commit_work(
                worker, change, branch,
                {
                    f"openspec/changes/{change}/verification.md": VERIFY_1 + VERIFY_2,
                    "src/feature.py": "def greet():\n    return 'hello there'\n",
                },
                f"{change}: round 2 ready for review",
            )
            git_res, mcp_res = worker.handoff(change, "Round 2: fixed the greeting")
            check(git_res["event"] == "READY_FOR_REVIEW", "Worker handoff event was not READY_FOR_REVIEW")
            check(mcp_res["state"] == "READY_FOR_REVIEW", "Server did not enter READY_FOR_REVIEW")
            check(mcp_res["nextTurn"] == "REVIEWER", "READY_FOR_REVIEW did not hand the turn to Reviewer")
            reviewer_wait_2.collect(status="ACTION_REQUIRED", state="READY_FOR_REVIEW", round=2)

            worker_wait_2 = worker.start_wait(change)
            check(isinstance(worker_wait_2, WaitHandle), "Worker did not wait during round 2 review")

            # Reviewer round 2: approve.
            rev_acquired_2 = acquire_and_checkout(reviewer, change, t_sha)
            check(rev_acquired_2.get("state") == "REVIEWING", "Reviewer acquire did not enter REVIEWING")
            u_sha = commit_work(
                reviewer, change, branch,
                {f"openspec/changes/{change}/review.md": REVIEW_1_FIX + REVIEW_2_OK},
                f"{change}: review round 2 (APPROVED)",
            )
            git_res, mcp_res = reviewer.handoff(change, "Round 2: approved")
            check(git_res["event"] == "APPROVED", "Reviewer handoff event was not APPROVED")
            check(mcp_res["state"] == "APPROVED", "Server did not enter APPROVED")
            check(mcp_res["nextTurn"] == "OWNER", "APPROVED did not hand the turn to the owner")
            worker_wait_2.assert_alive("APPROVED owner turn")

            reviewer_owner = reviewer.wait_now(change)
            check(reviewer_owner.get("status") == "OWNER_TURN", "Reviewer did not get OWNER_TURN at APPROVED")
            check(reviewer_owner.get("state") == "APPROVED", "OWNER_TURN state was wrong at APPROVED")

            # Owner agrees to UAT: Reviewer merges the change into develop and hands off MERGED_FOR_UAT.
            merge_into_develop(reviewer_dir, branch, "UAT merge round 2")
            git_res, mcp_res = reviewer.handoff(change, "Merged for UAT (round 2)")
            check(git_res["event"] == "MERGED_FOR_UAT", "Reviewer handoff event was not MERGED_FOR_UAT")
            check(mcp_res["state"] == "IN_UAT", "Server did not enter IN_UAT")
            check(mcp_res["nextTurn"] == "OWNER", "IN_UAT did not hand the turn to the owner")
            worker_wait_2.assert_alive("IN_UAT owner turn")

            reviewer_uat = reviewer.wait_now(change)
            check(reviewer_uat.get("status") == "OWNER_TURN", "Reviewer did not get OWNER_TURN in UAT")
            check(reviewer_uat.get("state") == "IN_UAT", "OWNER_TURN state was wrong in UAT")

            # Owner reports UAT feedback: Reviewer commits feedback.md and hands over OWNER_FEEDBACK.
            v_sha = publish_feedback(reviewer_dir, branch, change, FEEDBACK_2)
            git_res, mcp_res = reviewer.handoff(change, "Owner feedback from UAT (round 2)")
            check(git_res["event"] == "OWNER_FEEDBACK", "Reviewer handoff event was not OWNER_FEEDBACK")
            check(git_res["reportFile"] == f"openspec/changes/{change}/feedback.md",
                  "OWNER_FEEDBACK reportFile was wrong")
            check(mcp_res["state"] == "OWNER_FEEDBACK", "Server did not enter OWNER_FEEDBACK")
            check(mcp_res["nextTurn"] == "WORKER", "OWNER_FEEDBACK did not hand the turn to Worker")
            worker_woken = worker_wait_2.collect(
                status="ACTION_REQUIRED", state="OWNER_FEEDBACK", round=2
            )
            check(worker_woken["changeName"] == change, "Worker woke for the wrong change at UAT feedback")

            reviewer_wait_3 = reviewer.start_wait(change)
            check(isinstance(reviewer_wait_3, WaitHandle), "Reviewer did not wait for round 3")

            # Worker round 3: apply UAT feedback and hand back.
            worker_acquired_3 = acquire_and_checkout(worker, change, v_sha)
            check(worker_acquired_3.get("state") == "FIXING", "Worker acquire after feedback was not FIXING")
            w_sha = commit_work(
                worker, change, branch,
                {
                    f"openspec/changes/{change}/verification.md": VERIFY_1 + VERIFY_2 + VERIFY_3,
                    "src/feature.py": "def greet():\n    return 'hello, UAT fixed'\n",
                },
                f"{change}: round 3 ready for review",
            )
            git_res, mcp_res = worker.handoff(change, "Round 3: fixed UAT feedback")
            check(git_res["event"] == "READY_FOR_REVIEW", "Worker round 3 event was not READY_FOR_REVIEW")
            check(git_res["round"] == 3, "Worker round 3 event had the wrong round")
            check(mcp_res["state"] == "READY_FOR_REVIEW", "Server did not enter READY_FOR_REVIEW at round 3")
            reviewer_wait_3.collect(status="ACTION_REQUIRED", state="READY_FOR_REVIEW", round=3)

            worker_wait_3 = worker.start_wait(change)
            check(isinstance(worker_wait_3, WaitHandle), "Worker did not wait for the final review")

            # Reviewer round 3: approve.
            rev_acquired_3 = acquire_and_checkout(reviewer, change, w_sha)
            check(rev_acquired_3.get("state") == "REVIEWING", "Reviewer acquire did not enter REVIEWING at round 3")
            x_sha = commit_work(
                reviewer, change, branch,
                {f"openspec/changes/{change}/review.md": REVIEW_1_FIX + REVIEW_2_OK + REVIEW_3_OK},
                f"{change}: review round 3 (APPROVED)",
            )
            git_res, mcp_res = reviewer.handoff(change, "Round 3: approved after UAT fix")
            check(git_res["event"] == "APPROVED", "Reviewer round 3 event was not APPROVED")
            check(mcp_res["state"] == "APPROVED", "Server did not enter APPROVED at round 3")
            worker_wait_3.assert_alive("second APPROVED owner turn")

            merge_into_develop(reviewer_dir, branch, "UAT merge round 3")
            git_res, mcp_res = reviewer.handoff(change, "Merged for UAT (round 3)")
            check(git_res["event"] == "MERGED_FOR_UAT", "Round 3 MERGED_FOR_UAT event was wrong")
            check(mcp_res["state"] == "IN_UAT", "Server did not enter IN_UAT at round 3")
            worker_wait_3.assert_alive("second IN_UAT owner turn")

            # Owner asks for release: archive the change, hand off RELEASE_PR, merge to base and DONE.
            y_sha = archive_change(reviewer_dir, branch, change)
            git_res, mcp_res = reviewer.handoff(change, "Release PR ready")
            check(git_res["event"] == "RELEASE_PR", "Reviewer handoff event was not RELEASE_PR")
            check(git_res["reportFile"] == f"openspec/changes/archive/2026-01-01-{change}/review.md",
                  "RELEASE_PR reportFile was wrong")
            check(mcp_res["state"] == "RELEASE_PR", "Server did not enter RELEASE_PR")
            # The Worker is finished once the release PR is open; it does not wait for the owner's merge.
            worker_terminal = worker_wait_3.collect(status="TERMINAL", state="RELEASE_PR", round=3)
            check(worker_terminal["changeName"] == change, "Worker terminal wake had the wrong change")

            merge_into_main(reviewer_dir, branch, "Release merge")
            git_res, mcp_res = reviewer.handoff(change, "Released")
            check(git_res["event"] == "DONE", "Reviewer handoff event was not DONE")
            check(mcp_res["state"] == "DONE", "Server did not enter DONE")
            check(mcp_res["nextTurn"] == "NONE", "DONE did not finish the change")

            reviewer_terminal = reviewer.wait_now(change)
            check(reviewer_terminal.get("status") == "TERMINAL",
                  "Reviewer did not get TERMINAL after DONE")
            check(reviewer_terminal.get("state") == "DONE", "Reviewer terminal state was wrong")
            print("PASS 1: full change finished; every turn change woke dolphin.py wait")

            # Criterion 4: the announced SHA disappears from origin before the Reviewer acquires.
            change2 = "missing-sha"
            branch2 = "change/0002-missing-sha"
            git(worker_dir, "fetch", "-q", "origin")
            git(worker_dir, "switch", "-q", "-C", "main", "origin/main")
            p2_sha = push_new_change(worker_dir, branch2, change2)
            git(worker_dir, "switch", "-q", "main")

            worker_missing_reg = worker.restart(change2)
            check(worker_missing_reg.get("drift") is None, "Worker register for missing-sha reported drift")
            check(worker_missing_reg["session"]["state"] == "READY_TO_BUILD",
                  "missing-sha session was not READY_TO_BUILD")
            reviewer_missing_reg = reviewer.restart(change2)
            check(reviewer_missing_reg.get("drift") is None, "Reviewer register for missing-sha reported drift")

            reviewer_wait_4 = reviewer.start_wait(change2)
            check(isinstance(reviewer_wait_4, WaitHandle), "Reviewer did not wait for missing-sha")
            worker_missing_wait = worker.wait_now(change2)
            check(worker_missing_wait.get("status") == "ACTION_REQUIRED",
                  "Worker was not on turn for missing-sha")
            acquire_and_checkout(worker, change2, p2_sha)
            m_sha = commit_work(
                worker, change2, branch2,
                {f"openspec/changes/{change2}/verification.md": VERIFY_1},
                f"{change2}: round 1 ready for review",
            )
            git_res, mcp_res = worker.handoff(change2, "Round 1 ready for review")
            check(git_res["event"] == "READY_FOR_REVIEW", "missing-sha Worker handoff event was wrong")
            reviewer_wait_4.collect(status="ACTION_REQUIRED", state="READY_FOR_REVIEW", round=1)

            # Rewrite the branch on origin so the announced commit is no longer reachable there.
            parent_sha = git(worker_dir, "rev-parse", f"{m_sha}^")
            git(worker_dir, "push", "--force", "-q", "origin", f"{parent_sha}:refs/heads/{branch2}")

            reviewer_acquired_missing = reviewer.acquire(change2)
            check(reviewer_acquired_missing.get("claimed") is True,
                  "Reviewer did not claim missing-sha before checking git")
            check(reviewer_acquired_missing.get("expectedSha") == m_sha,
                  "Reviewer did not receive the announced SHA")
            attempt = reviewer.dolphin_acquire(change2, m_sha)
            check(attempt.returncode == 2,
                  f"dolphin.py acquire should reject a missing SHA with exit 2, got {attempt.returncode}")
            check("is not in origin/" in attempt.stderr,
                  f"dolphin.py acquire did not name the missing origin commit: {attempt.stderr.strip()}")
            reason = attempt.stderr.strip()[:1000]
            control = reviewer.client.tool(
                "dolphin_control",
                {"agentId": reviewer.agent_id, "changeName": change2, "action": "BLOCK", "reason": reason},
            )
            check(control.get("state") == "BLOCKED", "Reviewer BLOCK did not stop the change")

            missing_session = reviewer.status(change2)["session"]
            check(missing_session["state"] == "BLOCKED", "missing-sha session is not BLOCKED")
            check(missing_session["holder"] is None, "BLOCKED missing-sha kept a holder")
            check(missing_session["blockReason"]["text"].find("is not in origin/") >= 0,
                  "BLOCKED missing-sha lost the reason")
            reviewer_owner = reviewer.wait_now(change2)
            check(reviewer_owner.get("status") == "OWNER_TURN" and reviewer_owner.get("state") == "BLOCKED",
                  "Reviewer did not stop on OWNER_TURN after BLOCK")
            check(bool(reviewer_owner.get("ownerAction")), "OWNER_TURN after BLOCK had no ownerAction")
            worker_owner = worker.wait_now(change2)
            check(worker_owner.get("status") == "WAIT" and worker_owner.get("state") == "BLOCKED",
                  "Worker did not wait for the owner after BLOCK")
            check(bool(worker_owner.get("ownerAction")),
                  "Worker waiting on BLOCKED had no ownerAction")
            missing_history = reviewer.status(change2, history=True)["history"]
            last = missing_history[-1]
            check(
                (last["event"], last["fromState"], last["toState"], last["agentId"]) ==
                ("BLOCKED", "REVIEWING", "BLOCKED", reviewer.agent_id),
                "BLOCKED was not recorded as the Reviewer's last event",
            )
            print("PASS 2: Worker restarted mid-round without drift")
            print("PASS 3: Worker died after pushing; Reviewer was woken for READY_FOR_REVIEW")
            print("PASS 4: SHA missing from origin got BLOCK and stopped for the owner")

            # Criterion 5: exact final history of the completed change.
            history = reviewer.status(change, history=True)["history"]
            proposal = f"openspec/changes/{change}/proposal.md"
            verification = f"openspec/changes/{change}/verification.md"
            review = f"openspec/changes/{change}/review.md"
            feedback = f"openspec/changes/{change}/feedback.md"
            archived_review = f"openspec/changes/archive/2026-01-01-{change}/review.md"
            reviewer_id = reviewer.agent_id
            # reviewer_id currently belongs to the same AgentInstance across changes.
            worker_id = worker.agent_id
            expected = [
                ("SPEC_APPROVED", None, "READY_TO_BUILD", 1, p_sha, proposal, worker_id),
                ("ACQUIRED", "READY_TO_BUILD", "BUILDING", 1, p_sha, proposal, worker_id),
                ("SYNCED_FROM_GIT", "BUILDING", "READY_FOR_REVIEW", 1, q_sha, verification, worker_id),
                ("ACQUIRED", "READY_FOR_REVIEW", "REVIEWING", 1, q_sha, verification, reviewer_id),
                ("CHANGES_REQUESTED", "REVIEWING", "CHANGES_REQUESTED", 1, s_sha, review, reviewer_id),
                ("ACQUIRED", "CHANGES_REQUESTED", "FIXING", 1, s_sha, review, worker_id),
                ("READY_FOR_REVIEW", "FIXING", "READY_FOR_REVIEW", 2, t_sha, verification, worker_id),
                ("ACQUIRED", "READY_FOR_REVIEW", "REVIEWING", 2, t_sha, verification, reviewer_id),
                ("APPROVED", "REVIEWING", "APPROVED", 2, u_sha, review, reviewer_id),
                ("MERGED_FOR_UAT", "APPROVED", "IN_UAT", 2, u_sha, review, reviewer_id),
                ("OWNER_FEEDBACK", "IN_UAT", "OWNER_FEEDBACK", 2, v_sha, feedback, reviewer_id),
                ("ACQUIRED", "OWNER_FEEDBACK", "FIXING", 2, v_sha, feedback, worker_id),
                ("READY_FOR_REVIEW", "FIXING", "READY_FOR_REVIEW", 3, w_sha, verification, worker_id),
                ("ACQUIRED", "READY_FOR_REVIEW", "REVIEWING", 3, w_sha, verification, reviewer_id),
                ("APPROVED", "REVIEWING", "APPROVED", 3, x_sha, review, reviewer_id),
                ("MERGED_FOR_UAT", "APPROVED", "IN_UAT", 3, x_sha, review, reviewer_id),
                ("RELEASE_PR", "IN_UAT", "RELEASE_PR", 3, y_sha, archived_review, reviewer_id),
                ("DONE", "RELEASE_PR", "DONE", 3, y_sha, archived_review, reviewer_id),
            ]
            actual = [
                (
                    event["event"], event["fromState"], event["toState"], event["round"],
                    event["commitSha"], event["reportFile"], event["agentId"],
                )
                for event in history
            ]
            if actual != expected:
                for index, (want, got) in enumerate(zip(expected, actual)):
                    if want != got:
                        raise SimulationError(
                            f"history mismatch at index {index}: expected {want}, got {got}"
                        )
                raise SimulationError(
                    f"history length mismatch: expected {len(expected)}, got {len(actual)}"
                )
            print("PASS 5: final history is complete and in order")
        finally:
            sim.close_handles()
            sim.close_git_server()


def main() -> int:
    sim = Simulation()
    try:
        run_simulation(sim)
        return 0
    except SimulationError as error:
        print(f"FAIL: {error}", file=sys.stderr)
        return 1
    finally:
        sim.stop_stack()


if __name__ == "__main__":
    sys.exit(main())
