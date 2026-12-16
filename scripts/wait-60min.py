#!/usr/bin/env python3
"""Manual 60-minute wait test through Nginx and a server restart.

Runs the real Docker Compose stack on its own port, creates a Worker and a Reviewer, starts
`dolphin.py wait` through Nginx, restarts the server in the middle, then wakes the Worker with a
handoff and checks that the script stayed silent, survived the restart and exited within 2 seconds.

This is deliberately NOT part of `pnpm test` or the gate (it takes an hour). Run it directly:
  python3 scripts/wait-60min.py

Environment:
  WAIT_MINUTES         total wait time, default 60
  RESTART_AT_MINUTES   when to restart the server, default half of WAIT_MINUTES
  APP_PORT             host port for the test stack, default 18788
  KEEP_STACK=1         leave the Compose stack running after the test
  DOLPHIN_KIT_REPO     OpenSpec-Workflow-Kit checkout (default ../OpenSpec-Workflow-Kit)
"""
from __future__ import annotations

import base64
import hashlib
import json
import os
import secrets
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
PASSWORD = "wait-60min-password-123"
VERIFIER = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"


def find_kit_scripts() -> Path:
    configured = os.environ.get("DOLPHIN_KIT_REPO")
    kit = Path(configured).expanduser() if configured else ROOT.parent / "OpenSpec-Workflow-Kit"
    for rel in ("kit/openspec/scripts", "openspec/scripts"):
        candidate = kit / rel
        if (candidate / "wfconfig.py").is_file():
            return candidate
    raise RuntimeError(f"wfconfig.py not found in {kit} (set DOLPHIN_KIT_REPO)")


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
        json.dumps({"client_name": "wait-60min", "redirect_uris": [REDIRECT_URI]}).encode(),
        {"Content-Type": "application/json"},
    )
    if status != 201:
        raise RuntimeError(f"register failed: {status} {body!r}")
    client_id = json.loads(body)["client_id"]
    challenge = base64.urlsafe_b64encode(hashlib.sha256(VERIFIER.encode()).digest()).rstrip(b"=").decode()
    params = urllib.parse.urlencode({
        "client_id": client_id,
        "redirect_uri": REDIRECT_URI,
        "response_type": "code",
        "code_challenge": challenge,
        "code_challenge_method": "S256",
        "state": "wait-60min",
        "resource": f"{base}/{role}/mcp",
    })
    status, headers, _ = http("GET", f"{base}/oauth/authorize?{params}")
    if status != 302:
        raise RuntimeError(f"authorize failed: {status}")
    location = urllib.parse.urlsplit(headers["Location"])
    query = urllib.parse.parse_qs(location.query)
    req_id = (query.get("req_id") or query.get("reqId") or [""])[0]

    status, headers, body = http(
        "POST",
        f"{base}/oauth/login",
        json.dumps({"reqId": req_id, "username": "admin", "password": PASSWORD}).encode(),
        {"Content-Type": "application/json"},
    )
    if status != 200:
        raise RuntimeError(f"login failed: {status} {body!r}")
    cookie = headers["Set-Cookie"].split(";")[0]

    status, _, body = http(
        "POST",
        f"{base}/oauth/consent",
        json.dumps({"reqId": req_id, "allow": True}).encode(),
        {"Content-Type": "application/json", "Cookie": cookie},
    )
    if status != 200:
        raise RuntimeError(f"consent failed: {status} {body!r}")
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
    if status != 200:
        raise RuntimeError(f"token failed: {status} {body!r}")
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
        if not events:
            raise RuntimeError(f"empty MCP event stream: {body!r}")
        return events[-1]
    return json.loads(body)


_MCP_ID = 0


def mcp_call(base: str, role: str, token: str, method: str, params: dict | None = None, *, notify=False):
    global _MCP_ID
    payload = {"jsonrpc": "2.0", "method": method}
    if not notify:
        _MCP_ID += 1
        payload["id"] = _MCP_ID
    if params is not None:
        payload["params"] = params
    status, headers, body = http(
        "POST",
        f"{base}/{role}/mcp",
        json.dumps(payload).encode(),
        {
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
            "Authorization": f"Bearer {token}",
        },
    )
    if status not in (200, 202):
        raise RuntimeError(f"MCP {method} failed: {status} {body!r}")
    if status == 202 or not body.strip():
        return None
    message = mcp_response_json(headers, body)
    if "error" in message:
        raise RuntimeError(f"MCP {method} error: {message['error']}")
    return message.get("result")


def open_mcp(base: str, role: str, token: str) -> None:
    mcp_call(base, role, token, "initialize", {
        "protocolVersion": "2025-03-26",
        "capabilities": {},
        "clientInfo": {"name": "wait-60min", "version": "1.0.0"},
    })
    mcp_call(base, role, token, "notifications/initialized", notify=True)


def tool(base: str, role: str, token: str, name: str, arguments: dict) -> dict:
    result = mcp_call(base, role, token, "tools/call", {"name": name, "arguments": arguments})
    if result is None:
        raise RuntimeError(f"empty tool result for {name}")
    text = result["content"][0]["text"]
    if result.get("isError"):
        raise RuntimeError(f"{name} failed: {text}")
    return json.loads(text)


def main() -> int:
    wait_minutes = float(os.environ.get("WAIT_MINUTES", "60"))
    restart_minutes = float(os.environ.get("RESTART_AT_MINUTES", str(wait_minutes / 2)))
    port = int(os.environ.get("APP_PORT", "18788"))
    project = os.environ.get("COMPOSE_PROJECT_NAME", "opendolphin-wait60")
    base = f"http://localhost:{port}"
    compose_env = {
        **os.environ,
        "COMPOSE_PROJECT_NAME": project,
        "COMPOSE_DISABLE_ENV_FILE": "1",
        "APP_PORT": str(port),
        "PUBLIC_BASE_URL": base,
        "JWT_SECRET": secrets.token_hex(32),
    }

    def compose(*args: str, timeout: float | None = None):
        return subprocess.run(
            ["docker", "compose", *args],
            cwd=ROOT,
            env=compose_env,
            capture_output=True,
            text=True,
            timeout=timeout,
        )

    def must(args: list[str], **kwargs) -> subprocess.CompletedProcess:
        result = subprocess.run(args, cwd=ROOT, env=compose_env, capture_output=True, text=True, **kwargs)
        if result.returncode != 0:
            raise RuntimeError(f"{' '.join(args)} failed:\n{result.stdout}\n{result.stderr}")
        return result

    compose("down", "--volumes", "--remove-orphans")
    try:
        result = compose("up", "--detach", "--build", "--wait", timeout=600)
        if result.returncode != 0:
            raise RuntimeError(f"compose up failed:\n{result.stdout}\n{result.stderr}")
        must(
            ["docker", "compose", "exec", "-T", "server", "node", "dist/cli.js", "user:set", "admin"],
            input=PASSWORD + "\n",
        )

        worker_token = oauth_token(base, "worker")
        reviewer_token = oauth_token(base, "reviewer")
        open_mcp(base, "worker", worker_token)
        open_mcp(base, "reviewer", reviewer_token)

        change = "wait-sixty"
        worker = tool(base, "worker", worker_token, "dolphin_register", {
            "repoUrl": "https://github.com/Org/Wait60.git",
            "hostname": "wait60-host",
            "workspace": "/checkouts/wait60-worker",
            "baseBranch": "main",
            "mergeBranch": "develop",
            "gitState": {
                "changeName": change,
                "branch": f"change/0001-{change}",
                "commitSha": "a" * 40,
                "event": "READY_FOR_REVIEW",
                "round": 1,
                "reportFile": f"openspec/changes/{change}/verification.md",
            },
        })
        reviewer = tool(base, "reviewer", reviewer_token, "dolphin_register", {
            "repoUrl": "https://github.com/Org/Wait60.git",
            "hostname": "wait60-host",
            "workspace": "/checkouts/wait60-reviewer",
            "baseBranch": "main",
            "mergeBranch": "develop",
        })

        waiting = tool(base, "worker", worker_token, "dolphin_wait", {
            "agentId": worker["agentId"],
            "changeName": change,
        })
        if waiting["status"] != "WAIT":
            raise RuntimeError(f"expected WAIT, got {waiting}")

        script_env = {**os.environ, "PYTHONPATH": str(find_kit_scripts())}
        out_file = tempfile.TemporaryFile(mode="w+b")
        err_file = tempfile.TemporaryFile(mode="w+b")
        child = subprocess.Popen(
            [sys.executable, str(DOLPHIN), "wait", "--url", waiting["turnUrl"], "--ticket", waiting["ticket"]],
            cwd=ROOT,
            env=script_env,
            stdout=out_file,
            stderr=err_file,
        )
        started = time.monotonic()
        try:
            restarted = False
            while time.monotonic() - started < wait_minutes * 60:
                if child.poll() is not None:
                    out_file.seek(0)
                    err_file.seek(0)
                    raise RuntimeError(
                        f"wait script exited early with {child.returncode}: "
                        f"stdout={out_file.read()!r} stderr={err_file.read()!r}"
                    )
                if os.fstat(out_file.fileno()).st_size or os.fstat(err_file.fileno()).st_size:
                    raise RuntimeError("wait script printed output while waiting")
                if not restarted and time.monotonic() - started >= restart_minutes * 60:
                    restarted = True
                    result = compose("restart", "server")
                    if result.returncode != 0:
                        raise RuntimeError(f"restart failed:\n{result.stdout}\n{result.stderr}")
                time.sleep(0.5)
            if child.poll() is not None:
                raise RuntimeError("wait script exited before the handoff")
            out_file.seek(0)
            err_file.seek(0)
            if out_file.read() or err_file.read():
                raise RuntimeError("wait script printed output while waiting")

            tool(base, "reviewer", reviewer_token, "dolphin_acquire", {
                "agentId": reviewer["agentId"],
                "changeName": change,
            })
            woke_at = time.monotonic()
            tool(base, "reviewer", reviewer_token, "dolphin_handoff", {
                "agentId": reviewer["agentId"],
                "changeName": change,
                "branch": f"change/0001-{change}",
                "commitSha": "b" * 40,
                "event": "CHANGES_REQUESTED",
                "round": 1,
                "reportFile": f"openspec/changes/{change}/review.md",
                "summary": "Wake the waiting Worker after the 60 minute test",
            })
            try:
                code = child.wait(timeout=2)
            except subprocess.TimeoutExpired:
                child.kill()
                raise RuntimeError("wait script did not exit within 2 seconds of handoff")
            elapsed = time.monotonic() - woke_at
            out_file.seek(0)
            err_file.seek(0)
            stdout = out_file.read().decode()
            stderr = err_file.read().decode()
            if code != 0:
                raise RuntimeError(f"wait script exited {code}: {stderr}")
            lines = stdout.strip().splitlines()
            if len(lines) != 1 or json.loads(lines[0])["status"] != "ACTION_REQUIRED":
                raise RuntimeError(f"unexpected wait output: {stdout!r} stderr={stderr!r}")
            print(f"PASS: waited {wait_minutes:g} minutes, restarted server, woke in {elapsed:.2f}s")
            return 0
        finally:
            if child.poll() is None:
                child.kill()
                child.wait()
            out_file.close()
            err_file.close()
    finally:
        if os.environ.get("KEEP_STACK") != "1":
            compose("down", "--volumes", "--remove-orphans", "--rmi", "local")


if __name__ == "__main__":
    sys.exit(main())
