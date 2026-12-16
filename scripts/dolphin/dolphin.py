#!/usr/bin/env python3
"""Git side of OpenDolphin for a repository that uses openspec-workflow-kit.

  dolphin.py info                      who and where this checkout is (arguments of dolphin_register)
  dolphin.py state <name>              what git says about the change now (gitState of dolphin_register)
  dolphin.py acquire <name> --sha SHA  take the change branch at the commit the server announced
  dolphin.py handoff <name>            read from git what was just handed over (arguments of dolphin_handoff)
  dolphin.py wait --url U --ticket T   block until it is our turn (both values come from dolphin_wait). Run it as a
                                       background command: the agent sleeps and is woken when it exits

It prints one JSON object on stdout and errors on stderr. It never commits, pushes, resets or forces: the kit's
skills commit and push, `gate.py` judges the work, this script only moves to a branch and reports what git says.
Place it in openspec/scripts/ next to wfconfig.py. Standard library only, Python 3.11+ like the kit.

Exit codes: 1 usage or configuration, 2 git state (dirty, diverged, not pushed), 3 wrong role or wrong files,
4 wait ticket expired or replaced, 5 server unreachable for 30 minutes.
"""
from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
import time
import tomllib
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

import wfconfig

REVIEWER_FILES = ("review.md", "tasks.md", "checks.txt", "evidence/")
CHANGE_NAME_RE = re.compile(r"^[a-z0-9]+(-[a-z0-9]+)*$")
ALLOWED = {
    "coder": {"READY_FOR_REVIEW"},
    "reviewer": {"CHANGES_REQUESTED", "APPROVED", "MERGED_FOR_UAT", "OWNER_FEEDBACK", "RELEASE_PR", "DONE"},
    "designer": {"SPEC_APPROVED", "OWNER_FEEDBACK", "RELEASE_PR", "DONE"},
}

HOLD_SEC = 50            # one request; below the 60 s that proxies usually allow
GIVE_UP_SEC = 30 * 60    # of uninterrupted failures


def die(code: int, text: str) -> None:
    print(f"ERROR: {text}", file=sys.stderr)
    raise SystemExit(code)


def run(*args: str) -> subprocess.CompletedProcess:
    return subprocess.run(["git", *args], capture_output=True, text=True, encoding="utf-8")


def git(*args: str) -> str:
    p = run(*args)
    if p.returncode:
        die(2, f"git {' '.join(args)}: {p.stderr.strip()}")
    return p.stdout.strip()


def show(ref: str, path: str) -> str:
    p = run("show", f"{ref}:{path}")
    return p.stdout if p.returncode == 0 else ""


def rounds(text: str) -> dict[int, str]:
    parts = re.split(r"^## Round (\d+)\b[^\n]*\n", text, flags=re.MULTILINE)
    return {int(parts[i]): parts[i + 1] for i in range(1, len(parts) - 1, 2)}


def field(text: str, label: str) -> str:
    m = re.search(rf"^\*\*{re.escape(label)}:\*\*\s*(.+)$", text, flags=re.MULTILINE)
    return m.group(1).strip() if m else ""


def is_ancestor(a: str, b: str) -> bool:
    return run("merge-base", "--is-ancestor", a, b).returncode == 0


def role_of(cfg) -> str:
    role = cfg.role_here()
    if not role:
        die(3, f"{cfg.root} is not the folder of any agent in openspec/workflow.toml (gate.py info)")
    return role


def remote_branch(remote: str, name: str) -> str:
    """change/NNNN-<name>; several numbers for one name means the owner has to choose."""
    out = git("for-each-ref", "--format=%(refname:lstrip=3)", f"refs/remotes/{remote}/change/")
    found = [b for b in out.splitlines() if re.fullmatch(rf"change/\d{{4}}-{re.escape(name)}", b)]
    if len(found) != 1:
        die(2, f"expected one branch {remote}/change/NNNN-{name}, found: {', '.join(found) or 'none'}")
    return found[0]


def archive_dir(ref: str, name: str) -> str:
    names = run("ls-tree", "--name-only", ref, "openspec/changes/archive/").stdout.splitlines()
    hit = [n for n in names if re.fullmatch(rf"\d{{4}}-\d\d-\d\d-{re.escape(name)}", n.rsplit("/", 1)[-1])]
    return hit[-1] if hit else ""


def event_at(ref: str, name: str, merge_ref: str, base_ref: str) -> dict:
    """What the files at `ref` say: same reading order as board.py classify()."""
    base = f"openspec/changes/{name}"
    proposal = show(ref, f"{base}/proposal.md")
    if not proposal:
        folder = archive_dir(ref, name)
        if not folder:
            die(2, f"no openspec/changes/{name}/proposal.md at {ref}")
        last = max(rounds(show(ref, f"{folder}/review.md")), default=0)
        event = "DONE" if archive_dir(base_ref, name) else "RELEASE_PR"
        return {"event": event, "round": last, "reportFile": f"{folder}/review.md"}
    ver = max(rounds(show(ref, f"{base}/verification.md")), default=0)
    reviews = rounds(show(ref, f"{base}/review.md"))
    rev = max(reviews, default=0)
    if ver == 0:
        if not re.match(r"\d{4}-\d\d-\d\d", field(proposal, "Approved")):
            die(2, "proposal.md has no **Approved:** date yet")
        return {"event": "SPEC_APPROVED", "round": 1, "reportFile": f"{base}/proposal.md"}
    if ver > rev:
        return {"event": "READY_FOR_REVIEW", "round": ver, "reportFile": f"{base}/verification.md"}
    m = re.search(r"CHANGES_REQUESTED|APPROVED", field(reviews[rev], "Status"))
    if not m:
        die(2, f"review.md round {rev} has no clear **Status:**")
    if m.group() == "CHANGES_REQUESTED":
        return {"event": "CHANGES_REQUESTED", "round": rev, "reportFile": f"{base}/review.md"}
    if rev in rounds(show(ref, f"{base}/feedback.md")):
        return {"event": "OWNER_FEEDBACK", "round": rev, "reportFile": f"{base}/feedback.md"}
    merged = run("rev-parse", "--verify", "--quiet", merge_ref).returncode == 0 and is_ancestor(ref, merge_ref)
    return {"event": "MERGED_FOR_UAT" if merged else "APPROVED", "round": rev, "reportFile": f"{base}/review.md"}


def validate_change_name(name: str) -> None:
    if not name or len(name) > 100 or not CHANGE_NAME_RE.fullmatch(name):
        die(1, f"invalid change name: {name}")


def acquired_sha(name: str) -> str:
    """Commit the reviewer acquired, recorded by `acquire`; empty when not recorded."""
    p = run("config", "--local", "--get", f"dolphin.acquired.{name}")
    return p.stdout.strip() if p.returncode == 0 else ""


def coder_handoff_commit(ref: str, name: str, base_ref: str, rev: int) -> str:
    """Oldest commit on base_ref..ref where verification.md reached round `rev` before review.md did."""
    base = f"openspec/changes/{name}"
    for sha in git("rev-list", "--first-parent", "--reverse", ref, f"^{base_ref}").splitlines():
        ver_at = max(rounds(show(sha, f"{base}/verification.md")), default=0)
        rev_at = max(rounds(show(sha, f"{base}/review.md")), default=0)
        if ver_at == rev and rev_at < rev:
            return sha
    return ""


def outside_reviewer_scope(ref: str, name: str, base_ref: str, rev: int) -> list[str]:
    """Files a review round may not touch, changed by the commits after the coder's hand-in.
    Commits that came in cleanly by merging the base branch are not the reviewer's work."""
    base = f"openspec/changes/{name}/"
    since = acquired_sha(name)
    if not since or not is_ancestor(since, ref):
        since = coder_handoff_commit(ref, name, base_ref, rev)
    if not since:
        die(3, f"no coder hand-in commit found before review round {rev}")
    out = git("log", "--no-merges", "--format=", "--name-only", "-z", ref, f"^{since}", f"^{base_ref}")
    raw_files = set(out.split("\0"))
    for merge_sha in git("rev-list", "--merges", ref, f"^{since}", f"^{base_ref}").splitlines():
        combined = git("diff-tree", "--cc", "--name-only", "-z", merge_sha)
        raw_files.update(combined.split("\0"))
    files = sorted({f.strip("\n") for f in raw_files if f.strip("\n")})
    return [f for f in files if f != "openspec/lessons.md"
            and not any(f == base + a or (a.endswith("/") and f.startswith(base + a)) for a in REVIEWER_FILES)]


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):  # the ticket goes to the server it was issued by, nowhere else
        return None


def wait(url: str, ticket: str) -> int:
    """Long-poll the server. Silent until there is an answer, so the agent's context gets one line."""
    u = urllib.parse.urlsplit(url)
    if u.path != "/api/turn" or not (u.scheme == "https" or (u.scheme == "http" and u.hostname in ("localhost", "127.0.0.1"))):
        die(1, f"not a turn URL: {url}")
    opener = urllib.request.build_opener(NoRedirect)
    request = urllib.request.Request(f"{url}?hold={HOLD_SEC}", headers={"Authorization": f"Bearer {ticket}"})
    pause, failing_since, problem = 2, None, ""
    while True:
        try:
            with opener.open(request, timeout=HOLD_SEC + 20) as response:
                answer = json.load(response)
            if answer["status"] != "WAIT":
                print(json.dumps(answer, ensure_ascii=False))
                return 0
            pause, failing_since = 2, None
            continue
        except urllib.error.HTTPError as e:
            if e.code == 401:
                die(4, "wait ticket expired or replaced: call dolphin_wait again")
            problem = f"HTTP {e.code}"
        except (OSError, ValueError, KeyError, TypeError) as e:  # refused, reset, timed out, not our JSON
            problem = str(e) or type(e).__name__
        now = time.monotonic()
        failing_since = failing_since or now
        if now - failing_since > GIVE_UP_SEC:
            die(5, f"server unreachable for {GIVE_UP_SEC // 60} minutes: {problem}")
        time.sleep(pause)
        pause = min(pause * 2, 30)


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("info")
    p = sub.add_parser("state")
    p.add_argument("name")
    p = sub.add_parser("acquire")
    p.add_argument("name")
    p.add_argument("--sha", required=True, help="expectedSha returned by dolphin_acquire")
    p = sub.add_parser("handoff")
    p.add_argument("name")
    p = sub.add_parser("wait")
    p.add_argument("--url", required=True, help="turnUrl returned by dolphin_wait")
    p.add_argument("--ticket", required=True, help="ticket returned by dolphin_wait")
    args = ap.parse_args()
    if args.cmd == "wait":   # no git, no workflow.toml: the checkout is not touched while waiting
        return wait(args.url, args.ticket)

    root = Path(git("rev-parse", "--show-toplevel"))
    try:
        cfg = wfconfig.load(root)
    except wfconfig.ConfigError as e:
        die(1, str(e))
    role = role_of(cfg)
    if args.cmd == "info":
        print(json.dumps({"repoUrl": git("remote", "get-url", cfg.remote), "role": role, "hostname": wfconfig.hostname(),
                          "workspace": str(root), "baseBranch": cfg.base, "mergeBranch": cfg.merge_into}))
        return 0

    if args.cmd in ("state", "acquire", "handoff"):
        validate_change_name(args.name)

    if args.cmd == "state":   # read only: safe in any checkout, dirty or not
        git("fetch", "--quiet", cfg.remote)
        branch = remote_branch(cfg.remote, args.name)
        ref = f"{cfg.remote}/{branch}"
        found = event_at(ref, args.name, f"{cfg.remote}/{cfg.merge_into}", f"{cfg.remote}/{cfg.base}")
        print(json.dumps({"changeName": args.name, "branch": branch, "commitSha": git("rev-parse", ref), **found},
                         ensure_ascii=False))
        return 0

    if git("status", "--porcelain"):
        die(2, "uncommitted changes: commit them on the change branch, or ask the owner. Nothing was touched")
    git("fetch", "--quiet", cfg.remote)
    branch = remote_branch(cfg.remote, args.name)
    upstream = f"{cfg.remote}/{branch}"
    tip = git("rev-parse", upstream)

    if args.cmd == "acquire":
        if not re.fullmatch(r"[0-9a-f]{40}", args.sha):
            die(1, "--sha must be a full 40-character commit id")
        if run("cat-file", "-e", f"{args.sha}^{{commit}}").returncode or not is_ancestor(args.sha, upstream):
            die(2, f"{args.sha[:8]} is not in {upstream}: the branch was rewritten or the server is wrong. Stop")
        missing = []
        if run("cat-file", "-e", f"{upstream}:openspec/scripts/dolphin.py").returncode != 0:
            missing.append("openspec/scripts/dolphin.py")
        toml = show(upstream, "openspec/workflow.toml")
        try:
            if not toml or "dolphin" not in tomllib.loads(toml):
                missing.append("[dolphin] in openspec/workflow.toml")
        except tomllib.TOMLDecodeError:
            missing.append("[dolphin] in openspec/workflow.toml")
        if missing:
            die(2, f"{upstream} is missing the OpenDolphin kit: {', '.join(missing)}. "
                   f"Merge {cfg.remote}/{cfg.base} into {branch}, push {branch}, then run dolphin.py acquire again. "
                   "Nothing was touched")
        git("switch", "--quiet", branch)
        git("merge", "--quiet", "--ff-only", upstream)
        if git("rev-parse", "HEAD") != tip:
            die(2, f"{branch} has local commits that are not on {cfg.remote}: push them first. Nothing was discarded")
        git("config", "--local", f"dolphin.acquired.{args.name}", args.sha)
        newer = git("log", "--format=%h %s", f"{args.sha}..{tip}").splitlines()
        print(json.dumps({"branch": branch, "sha": tip, "newerCommits": newer}, ensure_ascii=False))
        return 0

    if not git("for-each-ref", "--contains", "HEAD", "--format=%(refname)", f"refs/remotes/{cfg.remote}/"):
        die(2, f"HEAD has commits that are not on {cfg.remote}: push them and run gate.py sync {args.name} first")
    local = run("rev-parse", "--verify", "--quiet", f"refs/heads/{branch}").stdout.strip()
    if local and not is_ancestor(local, tip):
        die(2, f"local {branch} has commits that are not on {upstream}: push them and run gate.py sync {args.name}")
    found = event_at(upstream, args.name, f"{cfg.remote}/{cfg.merge_into}", f"{cfg.remote}/{cfg.base}")
    if found["event"] not in ALLOWED[role]:
        die(3, f"git says {found['event']} (round {found['round']}), which the {role} does not hand over")
    if role == "reviewer" and found["event"] in ("CHANGES_REQUESTED", "APPROVED"):
        wrong = outside_reviewer_scope(upstream, args.name, f"{cfg.remote}/{cfg.base}", found["round"])
        if wrong:
            die(3, "a review round may not change: " + ", ".join(wrong))
    git("switch", "--quiet", "--detach")
    print(json.dumps({"changeName": args.name, "branch": branch, "commitSha": tip, **found}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
