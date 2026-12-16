#!/usr/bin/env python3
"""Tests for dolphin.py: git commands on throw-away repositories and the wait loop against a fake server.

Standard library only. wfconfig.py is read from an OpenSpec-Workflow-Kit checkout at test time
(DOLPHIN_KIT_REPO, default: the sibling ../OpenSpec-Workflow-Kit), never copied into this repo.
The full-history test runs only when DOLPHIN_HISTORY_REPO points at a SoHocVu clone.
"""
from __future__ import annotations

import contextlib
import io
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]
DOLPHIN = ROOT / "scripts" / "dolphin" / "dolphin.py"


def find_kit_scripts() -> Path:
    configured = os.environ.get("DOLPHIN_KIT_REPO")
    kit = Path(configured).expanduser() if configured else ROOT.parent / "OpenSpec-Workflow-Kit"
    for rel in ("kit/openspec/scripts", "openspec/scripts"):
        candidate = kit / rel
        if (candidate / "wfconfig.py").is_file():
            return candidate
    raise RuntimeError(f"wfconfig.py not found in {kit} (set DOLPHIN_KIT_REPO to the kit checkout)")


KIT_SCRIPTS = find_kit_scripts()
sys.path.insert(0, str(KIT_SCRIPTS))
sys.path.insert(0, str(Path(__file__).resolve().parent))
import dolphin  # noqa: E402


def git(cwd: Path, *args: str, check: bool = True) -> subprocess.CompletedProcess:
    p = subprocess.run(["git", *args], cwd=cwd, capture_output=True, text=True, encoding="utf-8")
    if check and p.returncode != 0:
        raise AssertionError(f"git {' '.join(args)} failed: {p.stderr.strip()}")
    return p


def git_out(cwd: Path, *args: str) -> str:
    return git(cwd, *args).stdout.strip()


def write_file(repo: Path, rel: str, text: str) -> None:
    path = repo / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


def add_commit(repo: Path, message: str) -> str:
    git(repo, "add", "-A")
    git(repo, "commit", "-q", "-m", message)
    return git_out(repo, "rev-parse", "HEAD")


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

PROPOSAL = "# greet-staff\n\n**Risk:** 3/10\n**Approved:** 2026-01-01\n"
VERIFY_1 = "# Verification\n\n## Round 1\n\nAll checks pass.\n"
REVIEW_1_FIX = "# Review\n\n## Round 1\n\n**Status:** CHANGES_REQUESTED\n"
REVIEW_1_OK = "# Review\n\n## Round 1\n\n**Status:** APPROVED\n"
VERIFY_2 = "\n## Round 2\n\nFixed and re-verified.\n"
REVIEW_2_OK = "\n## Round 2\n\n**Status:** APPROVED\n"
FEEDBACK_2 = "# Feedback\n\n## Round 2\n\nA UAT issue.\n"


class Project:
    def __init__(self, tmp: Path):
        self.tmp = tmp
        self.remote = tmp / "remote.git"
        git(tmp, "init", "-q", "--bare", "-b", "main", str(self.remote))
        seed = tmp / "seed"
        git(tmp, "clone", "-q", str(self.remote), str(seed))
        self.configure(seed)
        write_file(seed, "openspec/workflow.toml", WORKFLOW)
        write_file(seed, "openspec/scripts/dolphin.py", "#!/usr/bin/env python3\n")
        add_commit(seed, "install kit config")
        git(seed, "push", "-q", "origin", "main")
        git(seed, "push", "-q", "origin", "main:refs/heads/develop")
        self.seed = seed
        self.coder = self.clone("Demo")
        self.reviewer = self.clone("Demo-Review")
        self.designer = self.clone("Demo-Design")

    @staticmethod
    def configure(repo: Path) -> None:
        git(repo, "config", "user.name", "Test")
        git(repo, "config", "user.email", "test@example.com")
        git(repo, "config", "commit.gpgsign", "false")

    def clone(self, name: str) -> Path:
        repo = self.tmp / name
        git(self.tmp, "clone", "-q", str(self.remote), str(repo))
        self.configure(repo)
        return repo

    def branch(self, repo: Path, name: str, files: dict[str, str], message: str, numbered: str = "0001") -> str:
        branch = f"change/{numbered}-{name}"
        git(repo, "fetch", "-q", "origin")
        git(repo, "switch", "-q", "-c", branch, "origin/main")
        for rel, text in files.items():
            write_file(repo, rel, text)
        add_commit(repo, message)
        git(repo, "push", "-q", "origin", branch)
        return branch

    def push_commit(self, repo: Path, branch: str, files: dict[str, str], message: str) -> str:
        for rel, text in files.items():
            write_file(repo, rel, text)
        sha = add_commit(repo, message)
        git(repo, "push", "-q", "origin", branch)
        return sha

    def checkout(self, repo: Path, branch: str) -> None:
        git(repo, "fetch", "-q", "origin")
        if git(repo, "rev-parse", "--verify", "--quiet", f"refs/heads/{branch}", check=False).returncode == 0:
            git(repo, "switch", "-q", branch)
        else:
            git(repo, "switch", "-q", "-c", branch, f"origin/{branch}")


class DolphinCase(unittest.TestCase):
    def project(self) -> Project:
        tmp = tempfile.TemporaryDirectory(prefix="dolphin-test-")
        self.addCleanup(tmp.cleanup)
        return Project(Path(tmp.name))

    def run_dolphin(self, repo: Path, *args: str) -> subprocess.CompletedProcess:
        env = os.environ.copy()
        env["PYTHONPATH"] = str(KIT_SCRIPTS) + (os.pathsep + env["PYTHONPATH"] if env.get("PYTHONPATH") else "")
        return subprocess.run([sys.executable, str(DOLPHIN), *args], cwd=repo, capture_output=True, text=True,
                              encoding="utf-8", env=env)

    def ok(self, repo: Path, *args: str) -> dict:
        p = self.run_dolphin(repo, *args)
        if p.returncode != 0:
            self.fail(f"dolphin.py {' '.join(args)} exited {p.returncode}\nstdout: {p.stdout}\nstderr: {p.stderr}")
        return json.loads(p.stdout)

    def change_files(self, **extra: str) -> dict[str, str]:
        base = {
            "openspec/changes/greet-staff/proposal.md": PROPOSAL,
            "openspec/changes/greet-staff/verification.md": VERIFY_1,
        }
        for key, value in extra.items():
            base[key.replace("_", "/")] = value
        return base


class GitCommandTests(DolphinCase):
    def test_info_reports_role_and_workflow_settings(self):
        project = self.project()
        for repo, role in ((project.coder, "coder"), (project.reviewer, "reviewer"),
                           (project.designer, "designer")):
            info = self.ok(repo, "info")
            self.assertEqual(info["role"], role)
            self.assertEqual(info["baseBranch"], "main")
            self.assertEqual(info["mergeBranch"], "develop")
            self.assertEqual(Path(info["workspace"]).resolve(), repo.resolve())
            self.assertEqual(Path(info["repoUrl"]).resolve(), project.remote.resolve())
            self.assertEqual(info["hostname"], socket.gethostname())

    def test_state_reads_every_event_from_git(self):
        project = self.project()
        branch = "change/0001-greet-staff"
        files = {
            "openspec/changes/greet-staff/proposal.md": PROPOSAL,
        }
        project.branch(project.coder, "greet-staff", files, "greet-staff: approved")

        def state() -> dict:
            data = self.ok(project.coder, "state", "greet-staff")
            self.assertEqual(data["changeName"], "greet-staff")
            self.assertEqual(data["branch"], branch)
            return data

        data = state()
        self.assertEqual((data["event"], data["round"]), ("SPEC_APPROVED", 1))
        self.assertEqual(data["reportFile"], "openspec/changes/greet-staff/proposal.md")

        project.push_commit(project.coder, branch,
                            {"openspec/changes/greet-staff/verification.md": VERIFY_1},
                            "greet-staff: round 1 ready for review")
        data = state()
        self.assertEqual((data["event"], data["round"]), ("READY_FOR_REVIEW", 1))
        self.assertEqual(data["reportFile"], "openspec/changes/greet-staff/verification.md")

        project.push_commit(project.coder, branch,
                            {"openspec/changes/greet-staff/review.md": REVIEW_1_FIX},
                            "greet-staff: review round 1 (CHANGES_REQUESTED)")
        data = state()
        self.assertEqual((data["event"], data["round"]), ("CHANGES_REQUESTED", 1))

        project.push_commit(project.coder, branch,
                            {"openspec/changes/greet-staff/verification.md": VERIFY_1 + VERIFY_2},
                            "greet-staff: round 2 ready for review")
        data = state()
        self.assertEqual((data["event"], data["round"]), ("READY_FOR_REVIEW", 2))

        project.push_commit(project.coder, branch,
                            {"openspec/changes/greet-staff/review.md": REVIEW_1_FIX + REVIEW_2_OK},
                            "greet-staff: review round 2 (APPROVED)")
        data = state()
        self.assertEqual((data["event"], data["round"]), ("APPROVED", 2))

        project.checkout(project.reviewer, "develop")
        git(project.reviewer, "merge", "-q", "--no-ff", f"origin/{branch}", "-m", "UAT merge")
        git(project.reviewer, "push", "-q", "origin", "develop")
        data = state()
        self.assertEqual((data["event"], data["round"]), ("MERGED_FOR_UAT", 2))

        project.push_commit(project.coder, branch,
                            {"openspec/changes/greet-staff/feedback.md": FEEDBACK_2},
                            "greet-staff: owner feedback round 2")
        data = state()
        self.assertEqual((data["event"], data["round"]), ("OWNER_FEEDBACK", 2))
        self.assertEqual(data["reportFile"], "openspec/changes/greet-staff/feedback.md")

        change_dir = project.coder / "openspec/changes/greet-staff"
        archive_dir = project.coder / "openspec/changes/archive/2026-01-01-greet-staff"
        archive_dir.parent.mkdir(parents=True, exist_ok=True)
        shutil.move(str(change_dir), str(archive_dir))
        add_commit(project.coder, "greet-staff: archive")
        git(project.coder, "push", "-q", "origin", branch)
        data = state()
        self.assertEqual((data["event"], data["round"]), ("RELEASE_PR", 2))
        self.assertEqual(data["reportFile"], "openspec/changes/archive/2026-01-01-greet-staff/review.md")

        git(project.reviewer, "fetch", "-q", "origin")
        git(project.reviewer, "switch", "-q", "main")
        git(project.reviewer, "merge", "-q", "--ff-only", f"origin/{branch}")
        git(project.reviewer, "push", "-q", "origin", "main")
        data = state()
        self.assertEqual((data["event"], data["round"]), ("DONE", 2))

    def test_acquire_switches_to_branch_and_handoff_detaches(self):
        project = self.project()
        branch = project.branch(project.coder, "greet-staff", self.change_files(), "round 1 ready for review")
        tip = git_out(project.coder, "rev-parse", f"origin/{branch}")
        git(project.coder, "switch", "-q", "main")
        acquired = self.ok(project.coder, "acquire", "greet-staff", "--sha", tip)
        self.assertEqual(acquired["branch"], branch)
        self.assertEqual(acquired["sha"], tip)
        self.assertEqual(acquired["newerCommits"], [])
        self.assertEqual(git_out(project.coder, "rev-parse", "--abbrev-ref", "HEAD"), branch)
        self.assertEqual(git_out(project.coder, "rev-parse", "HEAD"), tip)

        handed = self.ok(project.coder, "handoff", "greet-staff")
        self.assertEqual(handed["commitSha"], tip)
        self.assertEqual(handed["event"], "READY_FOR_REVIEW")
        self.assertEqual(git_out(project.coder, "rev-parse", "--abbrev-ref", "HEAD"), "HEAD")

    def test_handoff_for_reviewer_and_designer_and_wrong_role(self):
        project = self.project()
        project.checkout(project.designer, project.branch(project.designer, "design-greet",
                                                          {"openspec/changes/design-greet/proposal.md": PROPOSAL},
                                                          "design-greet: approved"))
        handed = self.ok(project.designer, "handoff", "design-greet")
        self.assertEqual((handed["event"], handed["round"]), ("SPEC_APPROVED", 1))

        branch = project.branch(project.coder, "greet-staff", self.change_files(), "round 1 ready for review")
        project.checkout(project.reviewer, branch)
        project.push_commit(project.reviewer, branch,
                            {"openspec/changes/greet-staff/review.md": REVIEW_1_OK},
                            "greet-staff: review round 1 (APPROVED)")
        handed = self.ok(project.reviewer, "handoff", "greet-staff")
        self.assertEqual((handed["event"], handed["round"]), ("APPROVED", 1))

        project.checkout(project.coder, "change/0001-design-greet")
        p = self.run_dolphin(project.coder, "handoff", "design-greet")
        self.assertEqual(p.returncode, 3)
        self.assertIn("which the coder does not hand over", p.stderr)

    def test_acquire_rejects_branch_missing_script_before_switching(self):
        project = self.project()
        branch = "change/0001-greet-staff"
        project.checkout(project.coder, "main")
        git(project.coder, "switch", "-q", "-c", branch, "origin/main")
        git(project.coder, "rm", "-q", "openspec/scripts/dolphin.py")
        add_commit(project.coder, "greet-staff: branch from before the kit")
        git(project.coder, "push", "-q", "origin", branch)
        tip = git_out(project.coder, "rev-parse", f"origin/{branch}")
        git(project.coder, "switch", "-q", "main")

        p = self.run_dolphin(project.coder, "acquire", "greet-staff", "--sha", tip)
        self.assertEqual(p.returncode, 2)
        self.assertIn("openspec/scripts/dolphin.py", p.stderr)
        self.assertNotIn("[dolphin]", p.stderr)
        self.assertIn("origin/main", p.stderr)
        self.assertIn("push", p.stderr)
        self.assertIn("acquire", p.stderr)
        self.assertEqual(git_out(project.coder, "rev-parse", "--abbrev-ref", "HEAD"), "main")

    def test_acquire_rejects_branch_missing_dolphin_section_before_switching(self):
        project = self.project()
        branch = "change/0001-greet-staff"
        project.checkout(project.coder, "main")
        git(project.coder, "switch", "-q", "-c", branch, "origin/main")
        write_file(project.coder, "openspec/workflow.toml", WORKFLOW.replace("[dolphin]\nenabled = false\n", ""))
        add_commit(project.coder, "greet-staff: branch without [dolphin]")
        git(project.coder, "push", "-q", "origin", branch)
        tip = git_out(project.coder, "rev-parse", f"origin/{branch}")
        git(project.coder, "switch", "-q", "main")

        p = self.run_dolphin(project.coder, "acquire", "greet-staff", "--sha", tip)
        self.assertEqual(p.returncode, 2)
        self.assertIn("[dolphin] in openspec/workflow.toml", p.stderr)
        self.assertNotIn("openspec/scripts/dolphin.py", p.stderr)
        self.assertIn("origin/main", p.stderr)
        self.assertIn("push", p.stderr)
        self.assertIn("acquire", p.stderr)
        self.assertEqual(git_out(project.coder, "rev-parse", "--abbrev-ref", "HEAD"), "main")

    def test_unpushed_commit_is_rejected_and_kept_on_acquire(self):
        project = self.project()
        branch = project.branch(project.coder, "greet-staff", self.change_files(), "round 1 ready for review")
        tip = git_out(project.coder, "rev-parse", f"origin/{branch}")
        project.checkout(project.coder, branch)
        write_file(project.coder, "openspec/changes/greet-staff/notes.md", "local work\n")
        local_sha = add_commit(project.coder, "local work")
        self.assertNotEqual(local_sha, tip)

        p = self.run_dolphin(project.coder, "acquire", "greet-staff", "--sha", tip)
        self.assertEqual(p.returncode, 2)
        self.assertIn("local commits that are not on", p.stderr)
        self.assertEqual(git_out(project.coder, "rev-parse", branch), local_sha)

    def test_detached_head_commit_is_rejected_by_handoff(self):
        project = self.project()
        branch = project.branch(project.coder, "greet-staff", self.change_files(), "round 1 ready for review")
        git(project.coder, "fetch", "-q", "origin")
        git(project.coder, "switch", "-q", "--detach", f"origin/{branch}")
        write_file(project.coder, "server/app.py", "greet = 'hi'\n")
        local_sha = add_commit(project.coder, "unpushed on detached head")
        p = self.run_dolphin(project.coder, "handoff", "greet-staff")
        self.assertEqual(p.returncode, 2)
        self.assertIn("HEAD has commits that are not on", p.stderr)
        self.assertEqual(git_out(project.coder, "rev-parse", "HEAD"), local_sha)

    def test_reviewer_code_edit_is_rejected_with_filename(self):
        project = self.project()
        branch = project.branch(project.coder, "greet-staff", self.change_files(), "round 1 ready for review")
        project.checkout(project.reviewer, branch)
        project.push_commit(project.reviewer, branch,
                            {"openspec/changes/greet-staff/review.md": REVIEW_1_OK,
                             "server/app.py": "greet = 'changed'\n"},
                            "greet-staff: review round 1 (APPROVED)")
        p = self.run_dolphin(project.reviewer, "handoff", "greet-staff")
        self.assertEqual(p.returncode, 3)
        self.assertIn("a review round may not change: server/app.py", p.stderr)

    def test_reviewer_scope_handles_vietnamese_filename(self):
        project = self.project()
        branch = project.branch(project.coder, "greet-staff", self.change_files(), "round 1 ready for review")
        project.checkout(project.reviewer, branch)
        path = "server/hóa_đơn.py"
        project.push_commit(project.reviewer, branch,
                            {"openspec/changes/greet-staff/review.md": REVIEW_1_OK, path: "print('xin chào')\n"},
                            "greet-staff: review round 1 (APPROVED)")
        p = self.run_dolphin(project.reviewer, "handoff", "greet-staff")
        self.assertEqual(p.returncode, 3)
        self.assertIn(path, p.stderr)
        self.assertNotIn("\\303", p.stderr)

    def test_reviewer_acquire_tracks_coder_resubmission_in_same_round(self):
        project = self.project()
        branch = project.branch(project.coder, "greet-staff", self.change_files(), "round 1 ready for review")
        hand_in = project.push_commit(
            project.coder,
            branch,
            {
                "openspec/changes/greet-staff/verification.md": VERIFY_1 + "\nRe-checked.\n",
                "server/app.py": "greet = 'hello'\n",
            },
            "greet-staff: round 1 ready for review (resubmission)",
        )
        project.checkout(project.reviewer, branch)
        acquired = self.ok(project.reviewer, "acquire", "greet-staff", "--sha", hand_in)
        self.assertEqual(acquired["sha"], hand_in)
        project.push_commit(
            project.reviewer,
            branch,
            {"openspec/changes/greet-staff/review.md": REVIEW_1_OK},
            "greet-staff: review round 1 (APPROVED)",
        )
        handed = self.ok(project.reviewer, "handoff", "greet-staff")
        self.assertEqual(handed["event"], "APPROVED")

    def test_reviewer_code_edit_after_acquire_is_rejected(self):
        project = self.project()
        branch = project.branch(project.coder, "greet-staff", self.change_files(), "round 1 ready for review")
        hand_in = git_out(project.coder, "rev-parse", f"origin/{branch}")
        project.checkout(project.reviewer, branch)
        self.ok(project.reviewer, "acquire", "greet-staff", "--sha", hand_in)
        project.push_commit(
            project.reviewer,
            branch,
            {
                "openspec/changes/greet-staff/review.md": REVIEW_1_OK,
                "server/app.py": "greet = 'edited by reviewer'\n",
            },
            "greet-staff: review round 1 (APPROVED)",
        )
        p = self.run_dolphin(project.reviewer, "handoff", "greet-staff")
        self.assertEqual(p.returncode, 3)
        self.assertIn("server/app.py", p.stderr)

    def test_reviewer_tampering_verification_md_cannot_bypass_scope_check(self):
        project = self.project()
        branch = project.branch(project.coder, "greet-staff", self.change_files(), "round 1 ready for review")
        project.checkout(project.reviewer, branch)
        project.push_commit(
            project.reviewer,
            branch,
            {
                "openspec/changes/greet-staff/review.md": REVIEW_1_OK,
                "openspec/changes/greet-staff/verification.md": VERIFY_1 + "\nTampered.\n",
                "server/app.py": "greet = 'bypass'\n",
            },
            "greet-staff: review round 1 (APPROVED)",
        )
        p = self.run_dolphin(project.reviewer, "handoff", "greet-staff")
        self.assertEqual(p.returncode, 3)
        self.assertIn("server/app.py", p.stderr)
        self.assertIn("openspec/changes/greet-staff/verification.md", p.stderr)

    def test_reviewer_own_out_of_scope_commit_cannot_bypass_scope_check(self):
        project = self.project()
        branch = project.branch(project.coder, "greet-staff", self.change_files(), "round 1 ready for review")
        project.checkout(project.reviewer, branch)
        project.push_commit(
            project.reviewer,
            branch,
            {"server/app.py": "greet = 'bypass'\n"},
            "greet-staff: unrelated edit before review",
        )
        project.push_commit(
            project.reviewer,
            branch,
            {"openspec/changes/greet-staff/review.md": REVIEW_1_OK},
            "greet-staff: review round 1 (APPROVED)",
        )
        p = self.run_dolphin(project.reviewer, "handoff", "greet-staff")
        self.assertEqual(p.returncode, 3)
        self.assertIn("server/app.py", p.stderr)

    def test_reviewer_later_verification_md_commit_is_rejected(self):
        project = self.project()
        branch = project.branch(project.coder, "greet-staff", self.change_files(), "round 1 ready for review")
        project.checkout(project.reviewer, branch)
        project.push_commit(
            project.reviewer,
            branch,
            {"openspec/changes/greet-staff/verification.md": VERIFY_1 + "\nTampered.\n"},
            "greet-staff: touch verification",
        )
        project.push_commit(
            project.reviewer,
            branch,
            {"openspec/changes/greet-staff/review.md": REVIEW_1_OK},
            "greet-staff: review round 1 (APPROVED)",
        )
        p = self.run_dolphin(project.reviewer, "handoff", "greet-staff")
        self.assertEqual(p.returncode, 3)
        self.assertIn("openspec/changes/greet-staff/verification.md", p.stderr)

    def test_reviewer_merge_commit_cannot_bypass_scope_check(self):
        project = self.project()
        branch = project.branch(project.coder, "greet-staff", self.change_files(), "round 1 ready for review")
        project.checkout(project.reviewer, branch)
        tip = git_out(project.reviewer, "rev-parse", "HEAD")
        git(project.reviewer, "switch", "-q", "-c", "review-side", tip)
        write_file(project.reviewer, "server/app.py", "greet = 'merged in'\n")
        add_commit(project.reviewer, "side change")
        git(project.reviewer, "switch", "-q", branch)
        write_file(project.reviewer, "openspec/changes/greet-staff/review.md", REVIEW_1_OK)
        add_commit(project.reviewer, "greet-staff: review round 1 (APPROVED)")
        git(project.reviewer, "merge", "-q", "--no-ff", "review-side", "-m", "merge side change")
        git(project.reviewer, "push", "-q", "origin", branch)
        p = self.run_dolphin(project.reviewer, "handoff", "greet-staff")
        self.assertEqual(p.returncode, 3)
        self.assertIn("server/app.py", p.stderr)

    def test_invalid_change_name_is_rejected_early(self):
        project = self.project()
        for bad in ("--bad-flag", "UpperCase", "../escape", "bad/name"):
            with self.subTest(bad=bad):
                p = self.run_dolphin(project.coder, "state", "--", bad)
                self.assertEqual(p.returncode, 1)
                self.assertIn("invalid change name", p.stderr)

    def test_short_or_unknown_sha_is_rejected(self):
        project = self.project()
        branch = project.branch(project.coder, "greet-staff", self.change_files(), "round 1 ready for review")
        tip = git_out(project.coder, "rev-parse", f"origin/{branch}")

        p = self.run_dolphin(project.coder, "acquire", "greet-staff", "--sha", tip[:8])
        self.assertEqual(p.returncode, 1)
        self.assertIn("full 40-character commit id", p.stderr)

        git(project.coder, "switch", "-q", "-c", "scratch", "origin/main")
        write_file(project.coder, "scratch.txt", "not on origin\n")
        local_only = add_commit(project.coder, "local only")
        git(project.coder, "switch", "-q", "main")
        p = self.run_dolphin(project.coder, "acquire", "greet-staff", "--sha", local_only)
        self.assertEqual(p.returncode, 2)
        self.assertIn("is not in origin/", p.stderr)

        p = self.run_dolphin(project.coder, "acquire", "greet-staff", "--sha", "0" * 40)
        self.assertEqual(p.returncode, 2)
        self.assertIn("is not in origin/", p.stderr)

    def test_designer_push_after_handoff_lists_newer_commits(self):
        project = self.project()
        branch = project.branch(project.coder, "greet-staff", self.change_files(), "round 1 ready for review")
        old_sha = git_out(project.coder, "rev-parse", f"origin/{branch}")
        project.checkout(project.designer, branch)
        new_sha = project.push_commit(project.designer, branch,
                                      {"openspec/changes/greet-staff/designer-note.md": "extra note\n"},
                                      "designer extra note")
        acquired = self.ok(project.coder, "acquire", "greet-staff", "--sha", old_sha)
        self.assertEqual(acquired["sha"], new_sha)
        self.assertEqual(len(acquired["newerCommits"]), 1)
        self.assertIn("designer extra note", acquired["newerCommits"][0])
        self.assertEqual(git_out(project.coder, "rev-parse", "HEAD"), new_sha)


class FakeTime:
    def __init__(self) -> None:
        self.now = 0.0
        self.sleeps: list[float] = []

    def monotonic(self) -> float:
        return self.now

    def sleep(self, seconds: float) -> None:
        self.sleeps.append(seconds)
        self.now += seconds


class TurnServer:
    def __init__(self, behaviors):
        self.behaviors = list(behaviors)
        self.requests: list[dict[str, str]] = []
        self.lock = threading.Lock()
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, fmt, *args):
                pass

            def do_GET(self):
                outer.handle(self)

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()

    @property
    def base_url(self) -> str:
        return f"http://127.0.0.1:{self.httpd.server_address[1]}"

    def turn_url(self) -> str:
        return f"{self.base_url}/api/turn"

    def handle(self, handler: BaseHTTPRequestHandler) -> None:
        with self.lock:
            index = len(self.requests)
            self.requests.append({"path": handler.path, "authorization": handler.headers.get("Authorization", "")})
        behavior = self.behaviors[min(index, len(self.behaviors) - 1)]
        if behavior == "drop":
            handler.close_connection = True
            try:
                handler.connection.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            handler.connection.close()
            return
        status, headers, body = behavior
        handler.send_response(status)
        for key, value in headers.items():
            handler.send_header(key, value)
        handler.send_header("Content-Length", str(len(body)))
        handler.end_headers()
        if body:
            handler.wfile.write(body)

    def close(self) -> None:
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join(timeout=5)


def reply(status: int, payload=None, headers: dict[str, str] | None = None):
    out_headers = dict(headers or {})
    if payload is None:
        body = b""
    else:
        body = payload if isinstance(payload, bytes) else json.dumps(payload, ensure_ascii=False).encode("utf-8")
        out_headers.setdefault("Content-Type", "application/json")
    return status, out_headers, body


class WaitTests(DolphinCase):
    def server(self, *behaviors) -> TurnServer:
        server = TurnServer(behaviors)
        self.addCleanup(server.close)
        return server

    def call_wait(self, url: str, ticket: str = "dt_test", give_up: float | None = None):
        fake_time = FakeTime()
        out, err = io.StringIO(), io.StringIO()
        with mock.patch.object(dolphin, "time", fake_time):
            with mock.patch.object(dolphin, "GIVE_UP_SEC", give_up if give_up is not None else dolphin.GIVE_UP_SEC):
                with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                    try:
                        code = dolphin.wait(url, ticket)
                    except SystemExit as exc:
                        code = exc.code if isinstance(exc.code, int) else 1
        return code, out.getvalue(), err.getvalue(), fake_time

    def test_wait_exit_0_prints_one_json_line_via_cli(self):
        server = self.server(reply(200, {"status": "WAIT"}), reply(200, {"status": "ACTION_REQUIRED", "changeName": "x"}))
        p = self.run_dolphin(self.coder_cwd(), "wait", "--url", server.turn_url(), "--ticket", "dt_ticket")
        self.assertEqual(p.returncode, 0, p.stderr)
        self.assertEqual(len(p.stdout.strip().splitlines()), 1)
        self.assertEqual(json.loads(p.stdout), {"status": "ACTION_REQUIRED", "changeName": "x"})
        self.assertEqual([r["path"] for r in server.requests], ["/api/turn?hold=50", "/api/turn?hold=50"])
        self.assertTrue(all(r["authorization"] == "Bearer dt_ticket" for r in server.requests))

    def test_wait_exit_4_on_401_via_cli(self):
        server = self.server(reply(401))
        p = self.run_dolphin(self.coder_cwd(), "wait", "--url", server.turn_url(), "--ticket", "dt_bad")
        self.assertEqual(p.returncode, 4)
        self.assertEqual(p.stdout, "")
        self.assertIn("wait ticket expired or replaced", p.stderr)
        self.assertEqual(len(server.requests), 1)

    def coder_cwd(self) -> Path:
        return ROOT

    def test_wait_exit_5_when_server_unreachable(self):
        sock = socket.socket()
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
        sock.close()
        url = f"http://127.0.0.1:{port}/api/turn"
        code, out, err, fake_time = self.call_wait(url, give_up=120)
        self.assertEqual(code, 5)
        self.assertEqual(out, "")
        self.assertIn("server unreachable", err)
        self.assertTrue(fake_time.sleeps)

    def test_wait_retries_after_502_and_prints_answer(self):
        server = self.server(reply(502, b"bad gateway"),
                             reply(200, {"status": "ACTION_REQUIRED", "changeName": "x"}))
        code, out, err, fake_time = self.call_wait(server.turn_url())
        self.assertEqual(code, 0, err)
        self.assertEqual(json.loads(out), {"status": "ACTION_REQUIRED", "changeName": "x"})
        self.assertEqual(len(server.requests), 2)
        self.assertEqual(fake_time.sleeps, [2])

    def test_wait_reconnects_after_connection_drop(self):
        server = self.server("drop", reply(200, {"status": "ACTION_REQUIRED", "changeName": "x"}))
        code, out, err, fake_time = self.call_wait(server.turn_url())
        self.assertEqual(code, 0, err)
        self.assertEqual(json.loads(out), {"status": "ACTION_REQUIRED", "changeName": "x"})
        self.assertEqual(len(server.requests), 2)
        self.assertEqual(fake_time.sleeps, [2])

    def test_wait_does_not_follow_redirect(self):
        server = self.server(
            reply(302, b"", {"Location": f"/elsewhere"}),
            reply(200, {"status": "ACTION_REQUIRED", "changeName": "x"}),
        )
        code, out, err, fake_time = self.call_wait(server.turn_url())
        self.assertEqual(code, 0, err)
        self.assertEqual(json.loads(out)["status"], "ACTION_REQUIRED")
        self.assertEqual([r["path"] for r in server.requests], ["/api/turn?hold=50", "/api/turn?hold=50"])
        self.assertFalse(any("/elsewhere" in r["path"] for r in server.requests))
        self.assertEqual(fake_time.sleeps, [2])

    def test_wait_rejects_strange_urls(self):
        for url in ("http://example.com/api/turn", "https://example.com/other",
                    "ftp://127.0.0.1/api/turn"):
            with self.subTest(url=url):
                p = self.run_dolphin(ROOT, "wait", "--url", url, "--ticket", "dt_ticket")
                self.assertEqual(p.returncode, 1)
                self.assertIn("not a turn URL", p.stderr)


HANDOFF_PATTERNS = [
    (re.compile(r"^(?P<name>[a-z0-9][a-z0-9-]*): approved$"), "SPEC_APPROVED"),
    (re.compile(r"^(?P<name>[a-z0-9][a-z0-9-]*): round (?P<round>\d+) ready for review$"), "READY_FOR_REVIEW"),
    (re.compile(r"^(?P<name>[a-z0-9][a-z0-9-]*): review round (?P<round>\d+)"
                r"(?: \((?P<status>CHANGES_REQUESTED|APPROVED)\))?$"), None),
    (re.compile(r"^(?P<name>[a-z0-9][a-z0-9-]*): owner feedback round (?P<round>\d+)$"), "OWNER_FEEDBACK"),
    (re.compile(r"^(?P<name>[a-z0-9][a-z0-9-]*): archive$"), "RELEASE_PR"),
]


def history_git(repo: Path, *args: str) -> subprocess.CompletedProcess:
    return subprocess.run(["git", "-C", str(repo), *args], capture_output=True, text=True, encoding="utf-8")


def review_status_at(repo: Path, sha: str, name: str, number: int) -> str | None:
    p = history_git(repo, "show", f"{sha}:openspec/changes/{name}/review.md")
    if p.returncode != 0:
        return None
    match = re.search(rf"^## Round {number}\b[^\n]*\n(.*?)(?=^## Round \d+\b|\Z)", p.stdout,
                      flags=re.MULTILINE | re.DOTALL)
    if not match:
        return None
    status = re.search(r"^\*\*Status:\*\*\s*(CHANGES_REQUESTED|APPROVED)\b", match.group(1), flags=re.MULTILINE)
    return status.group(1) if status else None


@unittest.skipUnless(os.environ.get("DOLPHIN_HISTORY_REPO"),
                     "set DOLPHIN_HISTORY_REPO to a clone of SoHocVu to replay its history")
class HistoryTests(unittest.TestCase):
    def test_every_handoff_commit_in_so_hoc_vu_history_yields_the_right_event(self):
        repo = Path(os.environ["DOLPHIN_HISTORY_REPO"]).expanduser()
        if not repo.exists():
            self.fail(f"DOLPHIN_HISTORY_REPO does not exist: {repo}")
        log = history_git(repo, "log", "--all", "--format=%H%x1f%s")
        if log.returncode != 0:
            self.fail(f"not a git repository: {repo}: {log.stderr.strip()}")
        roots = history_git(repo, "rev-list", "--max-parents=0", "--all").stdout.split()
        if not roots:
            self.fail(f"repository has no commits: {repo}")
        root = roots[0]

        failures: list[str] = []
        checked = 0
        for line in log.stdout.splitlines():
            if "\x1f" not in line:
                continue
            sha, subject = line.split("\x1f", 1)
            name = expected_event = number = None
            for pattern, event in HANDOFF_PATTERNS:
                match = pattern.match(subject)
                if not match:
                    continue
                name = match.group("name")
                number = int(match.groupdict().get("round") or 1)
                if event is not None:
                    expected_event = event
                else:
                    status = match.groupdict().get("status")
                    expected_event = status or review_status_at(repo, sha, name, number)
                if expected_event is None:
                    failures.append(f"{sha[:10]} {subject}: cannot tell the review status")
                break
            if name is None or expected_event is None:
                continue
            checked += 1
            err = io.StringIO()
            try:
                with contextlib.chdir(repo), contextlib.redirect_stderr(err):
                    found = dolphin.event_at(sha, name, root, root)
            except SystemExit as exc:
                failures.append(f"{sha[:10]} {subject}: exit {exc.code}: {err.getvalue().strip()}")
                continue
            if found["event"] != expected_event:
                failures.append(f"{sha[:10]} {subject}: expected {expected_event}, got {found['event']}")
            elif not subject.endswith(": archive") and found["round"] != number:
                failures.append(f"{sha[:10]} {subject}: expected round {number}, got {found['round']}")
        if checked == 0:
            self.fail(f"no handoff commits found in {repo}")
        if failures:
            self.fail(f"{len(failures)} of {checked} handoff commits did not match:\n" + "\n".join(failures[:20]))


if __name__ == "__main__":
    unittest.main()
