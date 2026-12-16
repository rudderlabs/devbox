"""Unit + smoke tests for the inbox event-loop daemon."""

from __future__ import annotations

import contextlib
import dataclasses
import functools
import io
import json
import logging
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import unittest
from collections.abc import Callable
from pathlib import Path
from typing import ClassVar, NamedTuple
from unittest.mock import ANY, MagicMock, patch

REPO_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO_ROOT))

import harness.git as git_module
import harness.handlers.assignment as assignment_module
import harness.implementation as implementation_module
import harness.planning as planning_module
import harness.self_review as self_review_module
from harness import daemon as daemon_module
from harness import tracing
from harness.daemon import (
    DaemonState,
    acquire_flock,
    process_one_inbox_file,
    run_daemon,
)
from harness.deepagents.file_logging import LOGGER_NAME, setup_session_file_logging
from harness.events import (
    COMPLETION_MESSAGE_EVENT_FIELD,
    RETRYABLE_ASSIGNMENT_ERROR_EVENT_FIELD,
    RoundEvents,
    _scan_max_seq,
)
from harness.handlers import _common as common_module
from harness.plugins import HOOKS, Plugin, PocRepo, TaskInfo, hook
from harness.plugins.testing import registry_for
from harness.schemas import (
    OrientationOutput,
    PlanReviewOutput,
    RepoImplementationOutput,
    RepoPlanOutput,
    SecurityRepoImplementationOutput,
)
from harness.schemas.review import (
    MergedFindingsOutput,
    RepoReviewFixOutput,
    ReviewLensOutput,
)
from harness.security import gates as gates_module
from harness.security import poc as poc_module
from harness.security import redgreen as redgreen_module


class TestScanMaxSeq(unittest.TestCase):
    """events._scan_max_seq — seq recovery from the events.jsonl tail."""

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self._tmp.name)
        self.events = self.dir / "events.jsonl"

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_missing_file_seq_zero(self) -> None:
        self.assertEqual(_scan_max_seq(self.events), 0)

    def test_empty_file_seq_zero(self) -> None:
        self.events.write_text("", encoding="utf-8")
        self.assertEqual(_scan_max_seq(self.events), 0)

    def test_multiple_events_returns_max(self) -> None:
        lines = [
            json.dumps({"seq": 1, "type": "a"}),
            json.dumps({"seq": 2, "type": "b"}),
            json.dumps({"seq": 3, "type": "c"}),
        ]
        self.events.write_text("\n".join(lines) + "\n", encoding="utf-8")
        self.assertEqual(_scan_max_seq(self.events), 3)

    def test_torn_last_line_tolerated(self) -> None:
        good = json.dumps({"seq": 5, "type": "a"})
        self.events.write_text(good + '\n{"seq": 6, "ty', encoding="utf-8")
        self.assertEqual(_scan_max_seq(self.events), 5)

    def test_out_of_order_seqs_returns_max(self) -> None:
        lines = [
            json.dumps({"seq": 7, "type": "a"}),
            json.dumps({"seq": 2, "type": "b"}),
        ]
        self.events.write_text("\n".join(lines) + "\n", encoding="utf-8")
        self.assertEqual(_scan_max_seq(self.events), 7)

    def test_non_object_json_lines_tolerated(self) -> None:
        # A torn line truncating to valid non-object JSON is valid JSON but not
        # a dict — .get() on it would raise AttributeError.
        self.events.write_text(
            '{"seq": 4, "type": "a"}\n42\nnull\n"x"\n[1]\n', encoding="utf-8"
        )
        self.assertEqual(_scan_max_seq(self.events), 4)


class TestDaemonStateAppendEvent(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self._tmp.name)
        self.events = self.dir / "events.jsonl"
        self.processed = self.dir / ".processed"
        self.processed.mkdir()
        self.error = self.processed.parent / ".error"
        self.events_lock = self.dir / "events.lock"
        self.state = DaemonState(
            events_file=self.events,
            events_lock=self.events_lock,
            processed_dir=self.processed,
            error_dir=self.error,
        )

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_append_writes_seq_monotonic_lines(self) -> None:
        self.state.append_event({"type": "agent_action", "inbox_id": "x"})
        self.state.append_event({"type": "completed", "inbox_id": "x"})
        lines = self.events.read_text(encoding="utf-8").splitlines()
        self.assertEqual(len(lines), 2)
        e0 = json.loads(lines[0])
        e1 = json.loads(lines[1])
        self.assertEqual(e0["seq"], 1)
        self.assertEqual(e1["seq"], 2)
        self.assertEqual(e0["type"], "agent_action")
        self.assertIn("ts", e0)

    def test_append_continues_seq_after_restart(self) -> None:
        self.state.append_event({"type": "a", "inbox_id": "x"})
        self.state.append_event({"type": "b", "inbox_id": "x"})
        # Simulate daemon restart: new DaemonState recovers seq from tail.
        restarted = DaemonState(
            events_file=self.events,
            events_lock=self.events_lock,
            processed_dir=self.processed,
            error_dir=self.error,
        )
        restarted.append_event({"type": "c", "inbox_id": "x"})
        lines = self.events.read_text(encoding="utf-8").splitlines()
        self.assertEqual(json.loads(lines[-1])["seq"], 3)


class TestDaemonStateHasEventFor(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self._tmp.name)
        self.events = self.dir / "events.jsonl"
        self.processed = self.dir / ".processed"
        self.processed.mkdir()
        self.error = self.processed.parent / ".error"
        self.events_lock = self.dir / "events.lock"
        self.state = DaemonState(
            events_file=self.events,
            events_lock=self.events_lock,
            processed_dir=self.processed,
            error_dir=self.error,
        )

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_false_when_no_file(self) -> None:
        self.assertFalse(self.state.has_event_for(inbox_id="x", type_="completed"))

    def test_true_after_matching_append(self) -> None:
        self.state.append_event({
            "type": "completed",
            "inbox_id": "abc",
        })
        self.assertTrue(self.state.has_event_for(inbox_id="abc", type_="completed"))

    def test_false_on_type_mismatch(self) -> None:
        self.state.append_event({"type": "agent_action", "inbox_id": "abc"})
        self.assertFalse(self.state.has_event_for(inbox_id="abc", type_="completed"))

    def test_false_on_inbox_id_mismatch(self) -> None:
        self.state.append_event({
            "type": "completed",
            "inbox_id": "abc",
        })
        self.assertFalse(self.state.has_event_for(inbox_id="other", type_="completed"))


class TestAcquireFlock(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.lock = Path(self._tmp.name) / "inbox.lock"

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_first_acquire_succeeds(self) -> None:
        fd = acquire_flock(self.lock)
        self.assertIsNotNone(fd)
        assert fd is not None
        os.close(fd)

    def test_second_acquire_blocked_while_held(self) -> None:
        fd1 = acquire_flock(self.lock)
        self.assertIsNotNone(fd1)
        fd2 = acquire_flock(self.lock)
        self.assertIsNone(fd2)
        assert fd1 is not None
        os.close(fd1)

    def test_reacquire_after_release(self) -> None:
        fd1 = acquire_flock(self.lock)
        assert fd1 is not None
        os.close(fd1)  # release
        fd2 = acquire_flock(self.lock)
        self.assertIsNotNone(fd2)
        assert fd2 is not None
        os.close(fd2)


class TestProcessOneInboxFile(unittest.TestCase):
    """Smoke-test process_one_inbox_file / process_assignment with stubbed stages."""

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self._tmp.name)
        self.inbox = self.dir / "inbox"
        self.inbox.mkdir()
        self.processed = self.inbox / ".processed"
        self.processed.mkdir()
        self.error = self.processed.parent / ".error"
        self.events_lock = self.dir / "events.lock"
        self.events = self.dir / "events.jsonl"
        self.state = DaemonState(
            events_file=self.events,
            events_lock=self.events_lock,
            processed_dir=self.processed,
            error_dir=self.error,
        )

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _write_inbox(self, entry: dict) -> Path:
        f = self.inbox / f"{entry['id']}.json"
        f.write_text(json.dumps(entry), encoding="utf-8")
        return f

    def _events(self) -> list[dict]:
        if not self.events.exists():
            return []
        return [
            json.loads(line)
            for line in self.events.read_text(encoding="utf-8").splitlines()
            if line.strip()
        ]

    def _run_full_assignment(self, source: str) -> Path:
        """Run one assignment through every stage (stubbed); assert stage wiring."""
        entry = {
            "id": "inbox-1",
            "kind": "assignment",
            "source": source,
            "payload": {
                "title": "Do the thing",
                "description": "details",
                "task_key": "ABC-1",
                "target_id": "sess-1",
            },
        }
        f = self._write_inbox(entry)

        plan_data = {"repos": [{"name": "repo-a", "path": "/tmp/repo-a"}]}
        impl_data = {"repos": []}
        commit_repos = [
            {
                "name": "repo-a",
                "pr_url": "https://example/pr/1",
                "pr_status": "opened",
                "branch": "devbox/ABC-1-x",
                "commit_sha": "abc123",
            }
        ]

        plan_md = self.dir / "plan.md"
        plan_md.write_text("# Plan\nbody", encoding="utf-8")
        plan_json = self.dir / "plan.json"
        order: list[str] = []

        def _review_side_effect(*_args, **_kwargs):
            order.append("review")
            return {}, impl_data

        def _distill_side_effect(*_args, **_kwargs):
            order.append("distill")

        def _commit_side_effect(*_args, **_kwargs):
            order.append("commit")
            return "completed", commit_repos

        with (
            patch.object(assignment_module, "setup_workspace"),
            patch.object(
                assignment_module, "_run_planning_stage", return_value=plan_data
            ) as mock_plan,
            patch.object(
                assignment_module,
                "_run_implementation_stage",
                return_value=impl_data,
            ) as mock_impl,
            patch.object(
                assignment_module,
                "run_self_review_loop",
                side_effect=_review_side_effect,
            ) as mock_review,
            patch.object(
                assignment_module,
                "_repo_names_with_implementation_changes",
                return_value=["repo-a"],
            ),
            patch.object(
                assignment_module,
                "run_distillation_stage",
                side_effect=_distill_side_effect,
            ) as mock_distill,
            patch.object(
                assignment_module,
                "run_commit_stage",
                side_effect=_commit_side_effect,
            ),
            patch.object(assignment_module, "PLAN_JSON", plan_json),
            patch.object(assignment_module, "PLAN_MD", plan_md),
        ):
            process_one_inbox_file(f, self.state)

        for stage_mock in (mock_plan, mock_impl, mock_review, mock_distill):
            round_events = stage_mock.call_args.kwargs["events"]
            self.assertIsInstance(round_events, RoundEvents)
            self.assertEqual(round_events.inbox_id, "inbox-1")
            self.assertEqual(round_events.target_id, "sess-1")
            self.assertNotIn("target_id", stage_mock.call_args.kwargs)
        self.assertEqual(mock_plan.call_args.args[1], "ABC-1")
        self.assertEqual(mock_impl.call_args.args[0], "ABC-1")
        self.assertEqual(order, ["review", "distill", "commit"])
        return f

    def test_linear_assignment_emits_ordered_events(self) -> None:
        f = self._run_full_assignment("linear")
        types = [e["type"] for e in self._events()]
        self.assertEqual(
            types,
            [
                "agent_action",  # Planning
                "agent_thought",  # plan.md
                "agent_action",  # Implementing
                "agent_action",  # Reviewing
                "agent_action",  # Distilling
                "agent_action",  # Committing
                "pr_opened",
                "agent_response",  # completion message
                "completed",  # bare terminal marker
            ],
        )
        actions = [e.get("body") for e in self._events() if e["type"] == "agent_action"]
        self.assertEqual(
            actions,
            [
                "Entered planning mode",
                "Entered implementation mode",
                "Reviewing",
                "Distilling",
                "Committing",
            ],
        )
        events = self._events()
        # The completion message rides on agent_response; the generic CP
        # forwarder relays it.
        response = events[-2]
        self.assertEqual(response["type"], "agent_response")
        self.assertIsInstance(response["body"], str)
        self.assertTrue(response["body"])
        self.assertIn("Task completed", response["body"])
        # completed is a bare terminal marker: status only, no body/error.
        marker = events[-1]
        self.assertEqual(marker["type"], "completed")
        self.assertEqual(marker["status"], "completed")
        self.assertNotIn("body", marker)
        self.assertNotIn("error", marker)
        # File moved to .processed/.
        self.assertFalse(f.exists())
        self.assertTrue((self.processed / f.name).exists())
        self.assertFalse((self.error / f.name).exists())

    def test_api_assignment_emits_same_events_as_linear(self) -> None:
        def _project(events: list[dict]) -> list[dict]:
            keys = ("type", "inbox_id", "target_id", "body")
            return [{k: e[k] for k in keys if k in e} for e in events]

        self._run_full_assignment("linear")
        linear = _project(self._events())
        # Fresh state so the second run is not skipped as already completed.
        self.events.unlink()
        self.state = DaemonState(
            events_file=self.events,
            events_lock=self.events_lock,
            processed_dir=self.processed,
            error_dir=self.error,
        )
        self._run_full_assignment("api")
        api = _project(self._events())

        self.assertEqual(len(api), 9)
        self.assertEqual(api, linear)
        self.assertEqual(
            [e["type"] for e in api],
            [
                "agent_action",  # Planning
                "agent_thought",  # plan.md
                "agent_action",  # Implementing
                "agent_action",  # Reviewing
                "agent_action",  # Distilling
                "agent_action",  # Committing
                "pr_opened",
                "agent_response",
                "completed",
            ],
        )
        self.assertEqual(
            [e.get("body") for e in api if e["type"] == "agent_action"],
            [
                "Entered planning mode",
                "Entered implementation mode",
                "Reviewing",
                "Distilling",
                "Committing",
            ],
        )

    def test_assignment_distillation_filters_to_non_knowledge_dirty_repos(
        self,
    ) -> None:
        entry = {
            "id": "inbox-filter-distill",
            "kind": "assignment",
            "source": "linear",
            "payload": {
                "title": "Implement only one repo",
                "description": "repo-b was discovery only",
                "task_key": "ABC-1",
                "target_id": "sess-1",
            },
        }
        f = self._write_inbox(entry)

        workspace = self.dir / "workspace"
        for name in ("repo-a", "repo-b", "repo-c"):
            (workspace / name).mkdir(parents=True)
        plan_data = {
            "repos": [
                {
                    "name": "repo-a",
                    "path": "/legacy/repo-a",
                    "goal": "implement",
                    "components": [{"name": "api", "path": "services/api"}],
                },
                {
                    "name": "repo-b",
                    "path": "/legacy/repo-b",
                    "goal": "discover",
                    "components": [{"name": "worker", "path": "workers/job"}],
                },
                {"name": "repo-c", "path": "/legacy/repo-c", "goal": "unchanged"},
                {"name": "repo-missing", "path": "/legacy/repo-missing"},
                {"name": "", "path": "/legacy/empty"},
                "not-a-repo-entry",
            ],
            "planning_notes": "preserve me",
            "extra": {"nested": True},
        }
        original_plan = json.loads(json.dumps(plan_data))
        impl_data = {"repos": []}
        plan_md = self.dir / "plan.md"
        plan_md.write_text("# Plan\nbody", encoding="utf-8")
        plan_json = self.dir / "plan.json"
        impl_json = self.dir / "implementation.json"
        review_json = self.dir / "review.json"
        distillation_json = self.dir / "distillation.json"

        def dirty_paths(repo_path: Path) -> list[str]:
            by_repo = {
                "repo-a": ["src/app.py", ".agents/knowledge/patterns.md"],
                "repo-b": [".agents/knowledge/patterns.md"],
                "repo-c": [],
            }
            return by_repo[repo_path.name]

        with (
            patch.object(assignment_module, "WORKSPACE", workspace),
            patch.object(assignment_module, "setup_workspace"),
            patch.object(
                assignment_module, "_run_planning_stage", return_value=plan_data
            ),
            patch.object(
                assignment_module, "_run_implementation_stage", return_value=impl_data
            ),
            patch.object(
                assignment_module, "run_self_review_loop", return_value=({}, impl_data)
            ),
            patch.object(assignment_module, "git_dirty_paths", side_effect=dirty_paths),
            # The malformed plan entries are for the distillation filter; a
            # real plan is validated before implementation looks at its names.
            patch("harness.implementation.implementation_started", return_value=False),
            patch.object(assignment_module, "run_distillation_stage") as distill,
            patch.object(
                assignment_module, "run_commit_stage", return_value=("completed", [])
            ) as commit,
            patch.object(assignment_module, "PLAN_MD", plan_md),
            patch.object(assignment_module, "PLAN_JSON", plan_json),
            patch.object(assignment_module, "IMPLEMENTATION_JSON", impl_json),
            patch.object(assignment_module, "REVIEW_JSON", review_json),
            patch.object(assignment_module, "DISTILLATION_JSON", distillation_json),
        ):
            process_one_inbox_file(f, self.state)

        distill.assert_called_once()
        self.assertEqual(distill.call_args.kwargs["inbox_id"], "inbox-filter-distill")
        distill_plan = distill.call_args.args[3]
        self.assertEqual(distill_plan["planning_notes"], "preserve me")
        self.assertEqual(distill_plan["extra"], {"nested": True})
        self.assertEqual(len(distill_plan["repos"]), 1)
        self.assertEqual(
            distill_plan["repos"][0],
            {
                "name": "repo-a",
                "path": "/legacy/repo-a",
                "goal": "implement",
                "components": [{"name": "api", "path": "services/api"}],
            },
        )
        self.assertEqual(plan_data, original_plan)
        commit.assert_called_once()

    def _run_assignment_with_distillation_artifact(
        self, artifact_inbox_id: str
    ) -> tuple[MagicMock, Path]:
        entry = {
            "id": "inbox-resume-distill",
            "kind": "assignment",
            "source": "linear",
            "payload": {
                "title": "Resume after distillation",
                "description": "d",
                "task_key": "ENG-1",
                "target_id": "sess-1",
            },
        }
        f = self._write_inbox(entry)
        workspace = self.dir / "workspace"
        (workspace / "repo-a").mkdir(parents=True)
        plan_data = {"repos": [{"name": "repo-a", "path": "/legacy/repo-a"}]}
        impl_data = {"repos": []}
        plan_md = self.dir / "plan.md"
        plan_md.write_text("# Plan\nbody", encoding="utf-8")
        distillation_json = self.dir / "distillation.json"
        distillation_json.write_text(
            json.dumps({"stage": "distillation", "inbox_id": artifact_inbox_id}),
            encoding="utf-8",
        )

        with (
            patch.object(assignment_module, "WORKSPACE", workspace),
            patch.object(assignment_module, "setup_workspace"),
            patch.object(
                assignment_module, "_run_planning_stage", return_value=plan_data
            ),
            patch.object(
                assignment_module, "_run_implementation_stage", return_value=impl_data
            ),
            patch.object(
                assignment_module, "run_self_review_loop", return_value=({}, impl_data)
            ),
            patch.object(
                assignment_module, "git_dirty_paths", return_value=["src/app.py"]
            ),
            patch("harness.implementation.implementation_started", return_value=False),
            patch.object(assignment_module, "run_distillation_stage") as distill,
            patch.object(
                assignment_module, "run_commit_stage", return_value=("completed", [])
            ) as commit,
            patch.object(assignment_module, "PLAN_MD", plan_md),
            patch.object(assignment_module, "PLAN_JSON", self.dir / "plan.json"),
            patch.object(
                assignment_module, "IMPLEMENTATION_JSON", self.dir / "impl.json"
            ),
            patch.object(assignment_module, "REVIEW_JSON", self.dir / "review.json"),
            patch.object(assignment_module, "DISTILLATION_JSON", distillation_json),
        ):
            process_one_inbox_file(f, self.state)

        commit.assert_called_once()
        return distill, distillation_json

    def test_assignment_resume_reuses_distillation_artifact_for_same_inbox(
        self,
    ) -> None:
        distill, distillation_json = self._run_assignment_with_distillation_artifact(
            "inbox-resume-distill"
        )

        distill.assert_not_called()
        self.assertTrue(distillation_json.exists())

    def test_assignment_reruns_distillation_for_artifact_from_other_inbox(
        self,
    ) -> None:
        distill, distillation_json = self._run_assignment_with_distillation_artifact(
            "inbox-previous-task"
        )

        distill.assert_called_once()
        self.assertEqual(distill.call_args.kwargs["inbox_id"], "inbox-resume-distill")
        self.assertFalse(distillation_json.exists())

    def test_assignment_skips_distillation_when_only_knowledge_paths_dirty(
        self,
    ) -> None:
        entry = {
            "id": "inbox-skip-distill",
            "kind": "assignment",
            "source": "linear",
            "payload": {
                "title": "No implementation changes",
                "task_key": "ABC-1",
                "target_id": "sess-1",
            },
        }
        f = self._write_inbox(entry)

        workspace = self.dir / "workspace-skip"
        for name in ("repo-a", "repo-b"):
            (workspace / name).mkdir(parents=True)
        plan_data = {
            "repos": [
                {"name": "repo-a", "path": "/legacy/repo-a"},
                {
                    "name": "repo-b",
                    "path": "/legacy/repo-b",
                    "components": [{"name": "api", "path": "services/api"}],
                },
                {"name": "repo-missing", "path": "/legacy/repo-missing"},
            ]
        }
        impl_data = {"repos": []}
        plan_md = self.dir / "plan.md"
        plan_md.write_text("# Plan\nbody", encoding="utf-8")
        plan_json = self.dir / "plan.json"
        impl_json = self.dir / "implementation.json"
        review_json = self.dir / "review.json"
        distillation_json = self.dir / "distillation.json"

        def dirty_paths(repo_path: Path) -> list[str]:
            by_repo = {
                "repo-a": [],
                "repo-b": [
                    ".agents/knowledge/patterns.md",
                    "services/api/.agents/knowledge/feedback.md",
                ],
            }
            return by_repo[repo_path.name]

        with (
            patch.object(assignment_module, "WORKSPACE", workspace),
            patch.object(assignment_module, "setup_workspace"),
            patch.object(
                assignment_module, "_run_planning_stage", return_value=plan_data
            ),
            patch.object(
                assignment_module, "_run_implementation_stage", return_value=impl_data
            ),
            patch.object(
                assignment_module, "run_self_review_loop", return_value=({}, impl_data)
            ),
            patch.object(assignment_module, "git_dirty_paths", side_effect=dirty_paths),
            patch.object(assignment_module, "run_distillation_stage") as distill,
            patch.object(
                assignment_module, "run_commit_stage", return_value=("completed", [])
            ) as commit,
            patch.object(assignment_module, "PLAN_MD", plan_md),
            patch.object(assignment_module, "PLAN_JSON", plan_json),
            patch.object(assignment_module, "IMPLEMENTATION_JSON", impl_json),
            patch.object(assignment_module, "REVIEW_JSON", review_json),
            patch.object(assignment_module, "DISTILLATION_JSON", distillation_json),
        ):
            process_one_inbox_file(f, self.state)

        distill.assert_not_called()
        commit.assert_called_once()
        actions = [e.get("body") for e in self._events() if e["type"] == "agent_action"]
        self.assertNotIn("Distilling", actions)

    def test_restart_does_not_reemit_late_stage_announcements(self) -> None:
        # A mid-pipeline restart re-enters process_assignment (no `completed`
        # event yet). The Reviewing/Distilling/Committing announcements must not
        # be re-posted to the user — they are guarded on already-emitted bodies.
        entry = {
            "id": "inbox-1",
            "kind": "assignment",
            "source": "linear",
            "payload": {
                "title": "Do the thing",
                "description": "details",
                "task_key": "ABC-1",
                "target_id": "sess-1",
            },
        }
        f = self._write_inbox(entry)

        # Simulate the prior (crashed) attempt having already announced all three.
        for body in ("Reviewing", "Distilling", "Committing"):
            self.state.append_event({
                "type": "agent_action",
                "inbox_id": "inbox-1",
                "target_id": "sess-1",
                "body": body,
            })

        plan_data = {"repos": [{"name": "repo-a", "path": "/tmp/repo-a"}]}
        impl_data = {"repos": []}
        commit_repos = [
            {
                "name": "repo-a",
                "pr_url": "https://example/pr/1",
                "pr_status": "opened",
                "branch": "devbox/ABC-1-x",
                "commit_sha": "abc123",
            }
        ]
        plan_md = self.dir / "plan.md"
        plan_md.write_text("# Plan\nbody", encoding="utf-8")

        with (
            patch.object(assignment_module, "setup_workspace"),
            patch.object(
                assignment_module, "_run_planning_stage", return_value=plan_data
            ),
            patch.object(
                assignment_module, "_run_implementation_stage", return_value=impl_data
            ),
            patch.object(
                assignment_module, "run_self_review_loop", return_value=({}, impl_data)
            ),
            patch.object(assignment_module, "run_distillation_stage"),
            patch.object(
                assignment_module,
                "run_commit_stage",
                return_value=("completed", commit_repos),
            ),
            patch.object(assignment_module, "PLAN_MD", plan_md),
        ):
            process_one_inbox_file(f, self.state)

        actions = [e.get("body") for e in self._events() if e["type"] == "agent_action"]
        for body in ("Reviewing", "Distilling", "Committing"):
            self.assertEqual(
                actions.count(body), 1, f"{body} should not be re-emitted on restart"
            )

    def test_no_action_path(self) -> None:
        entry = {
            "id": "inbox-2",
            "kind": "assignment",
            "source": "linear",
            "payload": {
                "title": "Nothing to do",
                "task_key": "ABC-2",
                "target_id": "sess-2",
            },
        }
        f = self._write_inbox(entry)

        with (
            patch.object(assignment_module, "setup_workspace"),
            patch.object(
                assignment_module,
                "_run_planning_stage",
                return_value={"repos": []},
            ),
        ):
            process_one_inbox_file(f, self.state)

        events = self._events()
        # No-action message rides on agent_response; marker is bare.
        self.assertEqual(events[-2]["type"], "agent_response")
        self.assertIn("No action needed", events[-2]["body"])
        self.assertEqual(events[-1]["type"], "completed")
        self.assertEqual(events[-1]["status"], "no_action")
        self.assertNotIn("body", events[-1])
        self.assertNotIn("error", events[-1])

    def test_stage_exception_emits_error_and_exits_for_assignment_retry(self) -> None:
        entry = {
            "id": "inbox-3",
            "kind": "assignment",
            "source": "linear",
            "payload": {
                "title": "Boom",
                "task_key": "ABC-3",
                "target_id": "sess-3",
            },
        }
        f = self._write_inbox(entry)

        with (
            patch(
                "harness.daemon.process_assignment",
                side_effect=RuntimeError("planning blew up"),
            ),
            self.assertRaises(SystemExit) as ctx,
        ):
            process_one_inbox_file(f, self.state)

        self.assertEqual(ctx.exception.code, 1)
        events = self._events()
        self.assertEqual(len(events), 1)
        # Assignment failure emits only agent_error; no completed marker, because
        # CP must leave the inbox row retryable when the daemon exits non-zero.
        self.assertEqual(events[0]["type"], "agent_error")
        self.assertIn("planning blew up", events[0]["body"])
        self.assertIs(events[0][RETRYABLE_ASSIGNMENT_ERROR_EVENT_FIELD], True)
        # CP's validateHarnessEvent drops any agent_error missing target_id;
        # the round-failure emit must carry it so the body reaches the user.
        self.assertEqual(events[0]["target_id"], "sess-3")
        # The inbox file stays pending for the restarted daemon to re-read.
        self.assertTrue(f.exists())
        self.assertFalse((self.error / f.name).exists())
        self.assertFalse((self.processed / f.name).exists())

    def test_comment_round_failure_emits_agent_error_not_response(self) -> None:
        # Round-failure messages ride on agent_error, not agent_response — CP
        # labels it a round failure (Linear shows it as a structured error
        # block) rather than a normal targeted reply.
        entry = {
            "id": "inbox-cf",
            "kind": "comment",
            "source": "linear",
            "payload": {
                "target_id": "sess-cf",
                "body": "please review",
                "task_key": "ABC-CF",
            },
        }
        f = self._write_inbox(entry)

        with patch(
            "harness.daemon.process_comment",
            side_effect=RuntimeError("comment dispatch blew up"),
        ):
            process_one_inbox_file(f, self.state)

        events = self._events()
        # Failure body must ride on agent_error with target_id, terminal is bare.
        self.assertEqual(events[-2]["type"], "agent_error")
        self.assertEqual(events[-2]["target_id"], "sess-cf")
        self.assertIn("comment dispatch blew up", events[-2]["body"])
        self.assertEqual(events[-1]["type"], "completed")
        self.assertNotIn("body", events[-1])
        # File routes to .error/, not .processed/.
        self.assertFalse(f.exists())
        self.assertTrue((self.error / f.name).exists())

    def test_review_round_failure_emits_agent_error_and_archives(self) -> None:
        entry = {
            "id": "inbox-rf",
            "kind": "review",
            "source": "github",
            "payload": {
                "review_body": {"target_id": "sess-rf"},
                "comments": [],
            },
        }
        f = self._write_inbox(entry)

        with patch(
            "harness.daemon.process_user_review",
            side_effect=RuntimeError("review dispatch blew up"),
        ):
            process_one_inbox_file(f, self.state)

        events = self._events()
        self.assertEqual(events[-2]["type"], "agent_error")
        self.assertEqual(events[-2]["target_id"], "sess-rf")
        self.assertIn("review dispatch blew up", events[-2]["body"])
        self.assertEqual(events[-1]["type"], "completed")
        self.assertFalse(f.exists())
        self.assertTrue((self.error / f.name).exists())
        self.assertFalse((self.processed / f.name).exists())

    def test_unsupported_kind_exits_the_daemon(self) -> None:
        # An unexpected kind is unrecoverable (daemon image skewed behind CP):
        # the daemon logs and exits. CP's sandbox-liveness reaper fails the
        # task. No events emitted; the file is left in place (not archived).
        entry = {
            "id": "inbox-4",
            "kind": "totally-unknown-kind",
            "source": "github",
            "payload": {},
        }
        f = self._write_inbox(entry)
        with self.assertRaises(SystemExit) as ctx:
            process_one_inbox_file(f, self.state)
        self.assertEqual(ctx.exception.code, 1)
        self.assertEqual(self._events(), [])
        self.assertTrue(f.exists())

    def test_duplicate_assignment_skipped(self) -> None:
        entry = {
            "id": "inbox-5",
            "kind": "assignment",
            "source": "linear",
            "payload": {
                "title": "Once",
                "task_key": "ABC-5",
                "target_id": "sess-5",
            },
        }
        f = self._write_inbox(entry)

        with (
            patch.object(assignment_module, "setup_workspace"),
            patch.object(
                assignment_module,
                "_run_planning_stage",
                return_value={"repos": []},
            ),
        ):
            process_one_inbox_file(f, self.state)

        completed_first = sum(1 for e in self._events() if e["type"] == "completed")
        self.assertEqual(completed_first, 1)

        # Restore the inbox file and reprocess — has_event_for must skip it.
        f.write_text(json.dumps(entry), encoding="utf-8")
        with patch.object(
            assignment_module,
            "_run_planning_stage",
            side_effect=AssertionError("should not re-run"),
        ):
            process_one_inbox_file(f, self.state)

        completed_after = sum(1 for e in self._events() if e["type"] == "completed")
        self.assertEqual(completed_after, 1)
        self.assertFalse(f.exists())
        self.assertTrue((self.processed / f.name).exists())
        self.assertFalse((self.error / f.name).exists())

    def test_system_exit_during_dispatch_leaves_inbox_file_for_resume(self) -> None:
        entry = {
            "id": "inbox-exit",
            "kind": "assignment",
            "source": "linear",
            "payload": {
                "title": "Interrupted",
                "task_key": "ABC-EXIT",
                "target_id": "sess-exit",
            },
        }
        f = self._write_inbox(entry)

        with (
            patch(
                "harness.daemon.process_assignment",
                side_effect=SystemExit(0),
            ),
            self.assertRaises(SystemExit) as ctx,
        ):
            process_one_inbox_file(f, self.state)

        self.assertEqual(ctx.exception.code, 0)
        self.assertTrue(f.exists())
        self.assertFalse((self.processed / f.name).exists())
        self.assertFalse((self.error / f.name).exists())
        self.assertEqual(self._events(), [])

    def test_keyboard_interrupt_during_dispatch_leaves_inbox_file_for_resume(
        self,
    ) -> None:
        entry = {
            "id": "inbox-keyboard",
            "kind": "comment",
            "source": "linear",
            "payload": {
                "body": "Interrupted",
                "task_key": "ABC-KEY",
                "target_id": "sess-key",
            },
        }
        f = self._write_inbox(entry)

        with (
            patch(
                "harness.daemon.process_comment",
                side_effect=KeyboardInterrupt(),
            ),
            self.assertRaises(KeyboardInterrupt),
        ):
            process_one_inbox_file(f, self.state)

        self.assertTrue(f.exists())
        self.assertFalse((self.processed / f.name).exists())
        self.assertFalse((self.error / f.name).exists())
        self.assertEqual(self._events(), [])

    def test_malformed_json_inbox_file_archived_not_crashed(self) -> None:
        f = self.inbox / "bad.json"
        f.write_text("{not valid json", encoding="utf-8")
        # Must not raise — a bad file crashing the loop would CrashLoopBackOff.
        process_one_inbox_file(f, self.state)
        self.assertFalse(f.exists())
        # Malformed → routed to .error/, not .processed/.
        self.assertTrue((self.error / "bad.json").exists())
        self.assertFalse((self.processed / "bad.json").exists())
        self.assertEqual(self._events(), [])

    def test_inbox_file_missing_required_keys_archived_not_crashed(self) -> None:
        f = self.inbox / "nokeys.json"
        f.write_text(json.dumps({"payload": {}}), encoding="utf-8")  # no id / kind
        process_one_inbox_file(f, self.state)
        self.assertFalse(f.exists())
        self.assertTrue((self.error / "nokeys.json").exists())
        self.assertFalse((self.processed / "nokeys.json").exists())
        self.assertEqual(self._events(), [])

    def test_github_source_skips_agent_emits(self) -> None:
        entry = {
            "id": "inbox-6",
            "kind": "assignment",
            "source": "github",
            "payload": {
                "title": "GH task",
                "target_id": "sess-gh-6",
                "task_key": "ABC-6",
            },
        }
        f = self._write_inbox(entry)

        plan_data = {"repos": [{"name": "r", "path": "/tmp/r"}]}
        plan_md = self.dir / "plan.md"
        plan_md.write_text("# Plan", encoding="utf-8")
        with (
            patch.object(assignment_module, "setup_workspace"),
            patch.object(
                assignment_module, "_run_planning_stage", return_value=plan_data
            ),
            patch.object(
                assignment_module,
                "_run_implementation_stage",
                return_value={"repos": []},
            ),
            patch.object(
                assignment_module,
                "run_self_review_loop",
                return_value=({}, {"repos": []}),
            ),
            patch.object(assignment_module, "run_distillation_stage"),
            patch.object(
                assignment_module,
                "run_commit_stage",
                return_value=("completed", []),
            ),
            patch.object(assignment_module, "PLAN_MD", plan_md),
        ):
            process_one_inbox_file(f, self.state)

        types = [e["type"] for e in self._events()]
        # GH-source: no agent_action / agent_thought emits. The completion
        # message (agent_response) and bare marker (completed) are
        # emitted unconditionally — CP's forwarder decides per source.
        self.assertEqual(types, ["agent_response", "completed"])

    def test_assignment_reads_task_key(self) -> None:
        entry = {
            "id": "inbox-tk",
            "kind": "assignment",
            "source": "api",
            "payload": {
                "title": "API task",
                "target_id": "task-uuid-1",
                "task_key": "DBX-API-42",
                "task_id": "task-uuid-1",
            },
        }
        f = self._write_inbox(entry)
        plan_md = self.dir / "plan.md"
        plan_md.write_text("# Plan", encoding="utf-8")
        with (
            patch.object(assignment_module, "setup_workspace") as mock_setup,
            patch.object(
                assignment_module,
                "_run_planning_stage",
                return_value={"repos": [{"name": "r", "path": "/tmp/r"}]},
            ) as mock_plan,
            patch.object(
                assignment_module,
                "_run_implementation_stage",
                return_value={"repos": []},
            ) as mock_impl,
            patch.object(
                assignment_module,
                "run_self_review_loop",
                return_value=({}, {"repos": []}),
            ),
            patch.object(assignment_module, "run_distillation_stage"),
            patch.object(
                assignment_module, "run_commit_stage", return_value=("completed", [])
            ),
            patch.object(assignment_module, "PLAN_MD", plan_md),
        ):
            process_one_inbox_file(f, self.state)

        self.assertEqual(mock_setup.call_args.args[0], "DBX-API-42")
        self.assertEqual(mock_plan.call_args.args[1], "DBX-API-42")
        self.assertEqual(mock_impl.call_args.args[0], "DBX-API-42")
        self.assertTrue((self.processed / f.name).exists())


class TestAgentErrorContract(unittest.TestCase):
    """The two non-retryable agent_error formats the control plane routes on.

    The control plane's labelAgentEmit relies on them: on an assignment row
    the body is the user-safe summary (shown on public channels as is); on a
    comment, review or CI row it is exception text (shown only on private
    channels). Changing either format requires changing that routing.
    """

    setUp = TestProcessOneInboxFile.setUp
    tearDown = TestProcessOneInboxFile.tearDown
    _write_inbox = TestProcessOneInboxFile._write_inbox
    _events = TestProcessOneInboxFile._events

    def test_failed_assignment_is_the_summary_without_exception_text(self) -> None:
        entry = {
            "id": "inbox-f",
            "kind": "assignment",
            "source": "linear",
            "payload": {"title": "T", "task_key": "ABC-9", "target_id": "sess-9"},
        }
        f = self._write_inbox(entry)
        plan_data = {"repos": [{"name": "repo-a", "path": "/tmp/repo-a", "goal": "g"}]}
        impl_data = {"repos": []}
        # Exception text the commit stage might carry must not reach the body.
        commit_repos = [
            {
                "name": "repo-a",
                "pr_url": None,
                "pr_status": "push_failed",
                "error": "RuntimeError: push rejected for token=abc",
            }
        ]
        plan_md = self.dir / "plan.md"
        plan_md.write_text("# Plan", encoding="utf-8")

        with (
            patch.object(assignment_module, "setup_workspace"),
            patch.object(
                assignment_module, "_run_planning_stage", return_value=plan_data
            ),
            patch.object(
                assignment_module, "_run_implementation_stage", return_value=impl_data
            ),
            patch.object(
                assignment_module, "run_self_review_loop", return_value=({}, impl_data)
            ),
            patch.object(assignment_module, "run_distillation_stage"),
            patch.object(
                assignment_module,
                "run_commit_stage",
                return_value=("failed", commit_repos),
            ),
            patch.object(assignment_module, "PLAN_MD", plan_md),
        ):
            process_one_inbox_file(f, self.state)

        errors = [e for e in self._events() if e["type"] == "agent_error"]
        self.assertEqual(len(errors), 1)
        self.assertNotIn(RETRYABLE_ASSIGNMENT_ERROR_EVENT_FIELD, errors[0])
        self.assertEqual(
            errors[0]["body"],
            assignment_module._format_completion_body(
                commit_repos, plan_data, impl_data, {}, "failed"
            ),
        )
        self.assertNotIn("RuntimeError", errors[0]["body"])

    def test_round_crash_carries_the_exception_text(self) -> None:
        entry = {
            "id": "inbox-c",
            "kind": "comment",
            "source": "github",
            "payload": {"target_id": "555", "body": "fix it", "task_key": "ABC-9"},
        }
        f = self._write_inbox(entry)

        with patch(
            "harness.daemon.process_comment",
            side_effect=RuntimeError("tool call blew up"),
        ):
            process_one_inbox_file(f, self.state)

        errors = [e for e in self._events() if e["type"] == "agent_error"]
        self.assertEqual(len(errors), 1)
        self.assertNotIn(RETRYABLE_ASSIGNMENT_ERROR_EVENT_FIELD, errors[0])
        self.assertEqual(
            errors[0]["body"],
            "⚠ Something went wrong — RuntimeError: tool call blew up",
        )

    def test_round_crash_drops_the_exception_text_only_in_security_mode(self) -> None:
        for flag, crashes_in, body, logged in (
            ("false", "process_comment", "RuntimeError: Do the thing", "Do the thing"),
            ("true", "_refuse_follow_up", "RuntimeError", "RuntimeError"),
        ):
            f = self._write_inbox({
                "id": f"inbox-{flag}",
                "kind": "comment",
                "source": "linear",
                "payload": {"target_id": "sess-1", "body": "b", "task_key": "ABC-1"},
            })
            with (
                self.subTest(flag),
                patch.dict(os.environ, {"HARNESS_EXP_SECURITY": flag}),
                patch.object(
                    daemon_module, crashes_in, side_effect=RuntimeError("Do the thing")
                ),
                contextlib.redirect_stderr(io.StringIO()) as stderr,
            ):
                process_one_inbox_file(f, self.state)
                self.assertEqual(
                    stderr.getvalue(),
                    f"daemon: process {f.stem} (comment) failed: {logged}\n",
                )
                error, completed = self._events()[-2:]
                self.assertEqual(
                    (error["type"], error["body"]),
                    ("agent_error", f"⚠ Something went wrong — {body}"),
                )
                self.assertEqual(completed["type"], "completed")
                self.assertTrue((self.error / f.name).exists())


class TestSecurityModeRefusesFollowUps(unittest.TestCase):
    """Comment, review and CI-result rounds, with their handlers replaced.

    Only those three handlers start a follow-up agent. That an assignment still
    runs in security mode is covered by TestSecurityModePublishesNothing.
    """

    tearDown = TestProcessOneInboxFile.tearDown
    _write_inbox = TestProcessOneInboxFile._write_inbox

    # Per kind: its handler, the target of a message about the whole round, and a
    # payload with only its targets and texts.
    FOLLOW_UPS: ClassVar[dict[str, tuple[str, str, dict]]] = {
        "comment": (
            "process_comment",
            "501",
            {"target_id": "501", "body": "Do the thing"},
        ),
        "review": (
            "process_user_review",
            "601",
            {
                "review_body": {"target_id": "601", "body": "Do the thing"},
                "inline_comments": [{"target_id": "602", "body": "Why?"}],
            },
        ),
        "ci_result": ("process_ci_result", "701", {"target_id": "701"}),
    }

    def setUp(self) -> None:
        TestProcessOneInboxFile.setUp(self)
        self.handled: list[str] = []
        for name in (
            "process_comment",
            "process_user_review",
            "process_ci_result",
            "process_preview_wake",
        ):
            patcher = patch.object(
                daemon_module,
                name,
                side_effect=lambda _entry, _state, name=name: self.handled.append(name),
            )
            patcher.start()
            self.addCleanup(patcher.stop)

    def _process(self, kind: str, payload: dict, *, flag: str = "true") -> Path:
        f = self._write_inbox({
            "id": f"inbox-{kind}",
            "kind": kind,
            "source": "github",
            "payload": payload,
        })
        with patch.dict(os.environ, {"HARNESS_EXP_SECURITY": flag}):
            process_one_inbox_file(f, self.state)
        return f

    def _events(self, kind: str) -> list[dict]:
        """The events of this kind's round, without `seq` and `ts`."""
        return [
            {k: v for k, v in event.items() if k not in ("seq", "ts")}
            for event in TestProcessOneInboxFile._events(self)
            if event["inbox_id"] == f"inbox-{kind}"
        ]

    def _refusal(self, kind: str) -> dict:
        _, target_id, _ = self.FOLLOW_UPS[kind]
        return {
            "type": "agent_response",
            "inbox_id": f"inbox-{kind}",
            "target_id": target_id,
            "body": daemon_module.FOLLOW_UP_REFUSAL,
        }

    def _completed(self, kind: str) -> dict:
        return {"type": "completed", "inbox_id": f"inbox-{kind}"}

    def test_one_fixed_refusal_and_no_handler(self) -> None:
        for kind, (_, _, payload) in self.FOLLOW_UPS.items():
            with self.subTest(kind):
                f = self._process(kind, payload)
                self.assertEqual(
                    self._events(kind), [self._refusal(kind), self._completed(kind)]
                )
                self.assertTrue((self.processed / f.name).exists())
        self.assertEqual(self.handled, [])

    def test_a_restart_adds_only_what_the_round_still_lacks(self) -> None:
        _, _, payload = self.FOLLOW_UPS["review"]
        refusal, completed = self._refusal("review"), self._completed("review")
        failure = {**refusal, "type": "agent_error", "body": "Earlier"}
        # From an agent, before the task got the flag.
        inline_reply = {**refusal, "target_id": "602", "body": "Earlier"}
        for name, earlier, added in (
            ("after the refusal", [refusal], [completed]),
            ("after completed, before the archiving", [refusal, completed], []),
            ("after a failure message", [failure], [completed]),
            ("after an inline reply", [inline_reply], [refusal, completed]),
        ):
            with self.subTest(name):
                self.events.unlink(missing_ok=True)
                for event in earlier:
                    self.state.append_event(event)
                self._process("review", payload)
                self.assertEqual(self._events("review"), earlier + added)
        self.assertEqual(self.handled, [])

    def test_a_round_without_a_target_only_completes(self) -> None:
        for kind in self.FOLLOW_UPS:
            with self.subTest(kind):
                self._process(kind, {"task_key": "ABC-1"})
                self.assertEqual(self._events(kind), [self._completed(kind)])
        self.assertEqual(self.handled, [])

    def test_a_preview_wake_still_reaches_its_handler(self) -> None:
        self._process("preview_wake", {"task_key": "ABC-1", "mode": "resume"})
        self.assertEqual(self.handled, ["process_preview_wake"])
        self.assertEqual(self._events("preview_wake"), [])

    def test_without_the_flag_each_round_reaches_its_handler(self) -> None:
        for kind, (handler, _, payload) in self.FOLLOW_UPS.items():
            with self.subTest(kind):
                self.handled.clear()
                self._process(kind, payload, flag="false")
                self.assertEqual(self.handled, [handler])
                self.assertEqual(self._events(kind), [])


_FINDING = {
    "severity": "medium",
    "confidence": 0.7,
    "title": "t",
    "body": "b",
    "recommendation": "r",
}
# A declined finding with its reason, and a finding without a file.
_UNRESOLVED = [
    {
        **_FINDING,
        "repo": "repo-a",
        "severity": "high",
        "title": "no length check",
        "file": "app.py",
        "line_start": 7,
        "disposition": "declined",
        "decline_reason": "the caller checks it",
    },
    {
        **_FINDING,
        "repo": "repo-a",
        "title": "no test",
        "disposition": "not_attempted",
    },
]
_UNRESOLVED_LINES = (
    "- _Unresolved review findings:_\n"
    "  - **high**: no length check — `app.py:7`"
    " — *implementer declined:* the caller checks it\n"
    "  - **medium**: no test — *not auto-fixed (iteration budget exhausted)*"
)


def _review_data(unresolved: list[dict]) -> dict:
    data = self_review_module._disabled_review_data(
        run_id="r1", task="T", task_key="ABC-9", max_iterations=2
    )
    return {**data, "unresolved_findings": unresolved}


# A regression test that fails on a repository's seed, where app.py is "old", and
# passes on its change. In a file that the change adds.
_REGRESSION_TEST = "fix_test.sh"
_REGRESSION_TEST_FIELDS = {
    "regression_tests": [_REGRESSION_TEST],
    "regression_test_command": f"sh {_REGRESSION_TEST}",
}


def _change_with_regression_test(repo: Path) -> None:
    (repo / "app.py").write_text("new\n", encoding="utf-8")
    (repo / _REGRESSION_TEST).write_text("grep -q new app.py\n", encoding="utf-8")


# What the distillation of TestSecurityModePublishesNothing writes.
_KNOWLEDGE_FILE = ".agents/knowledge/patterns.md"


class _PocCall(NamedTuple):
    phase: str
    task: str
    repos: tuple[PocRepo, ...]
    info: TaskInfo


class _PocPluginMixin:
    """A plugin with the `security_poc` hook, for a test case with `self.state`."""

    def _set_up_poc(self) -> None:
        """Load one that answers as for a fix that works, and drop the events, so that
        a subtest can run the assignment again."""
        self.events.unlink(missing_ok=True)
        self.poc_calls: list[_PocCall] = []
        # A phase's answer, or a function that the hook calls for it.
        self.poc_answers: dict[str, object] = {
            "before": "exploited",
            "after": "refused",
        }
        self._load_poc_plugins("acme.poc")

    def _load_poc_plugins(self, *names: str) -> None:
        test = self

        def plugin(plugin_name: str) -> type[Plugin]:
            class Poc(Plugin):
                name = plugin_name
                requires_api = 1

                @hook("security_poc")
                def poc(self, ctx, phase, task, repos):
                    test.poc_calls.append(_PocCall(phase, task, repos, ctx.task))
                    answer = test.poc_answers[phase]
                    return answer() if callable(answer) else answer

            return Poc

        self.state.plugins = registry_for(
            [plugin(name) for name in names], root=self.dir / "plugins"
        )

    def _poc_phases(self) -> list[str]:
        return [call.phase for call in self.poc_calls]

    def _poc_failures(self) -> dict[str, Callable[[], object]]:
        """Each way in which a call can fail, with what makes the next one fail so.
        Changes HOOKS."""
        release = threading.Event()
        self.addCleanup(release.set)

        def answer(value: object) -> None:
            self.poc_answers = dict.fromkeys(self.poc_answers, value)

        def crash() -> None:
            raise RuntimeError("boom")

        def overrun() -> None:
            HOOKS["security_poc"] = dataclasses.replace(
                HOOKS["security_poc"], budget_seconds=0.05
            )
            # The right answer, but too late.
            self.poc_answers = {
                "before": lambda: release.wait(1) or "exploited",
                "after": lambda: release.wait(1) or "refused",
            }

        return {
            "no plugins": lambda: setattr(self.state, "plugins", None),
            "no plugin with the hook": self._load_poc_plugins,
            "two plugins": lambda: self._load_poc_plugins("acme.one", "acme.two"),
            "an exception": lambda: answer(crash),
            "no verdict": lambda: answer("yes"),
            "over the budget": overrun,
        }


class TestSecurityModePublishesNothing(_PocPluginMixin, unittest.TestCase):
    """An assignment with the real commit stage and real git, in security mode and,
    for comparison, without the flag."""

    tearDown = TestProcessOneInboxFile.tearDown
    _write_inbox = TestProcessOneInboxFile._write_inbox
    _events = TestProcessOneInboxFile._events

    def setUp(self) -> None:
        TestProcessOneInboxFile.setUp(self)
        self._set_up_poc()
        # Not in `_process`: its `with` has as many blocks as Python allows.
        self.enterContext(patch.object(poc_module, "WORKSPACE", self.dir / "workspace"))
        self.redgreen_json = self.dir / "redgreen" / "record.json"
        self.start_commits = self.dir / "start-commits.json"
        # `_process` stubs the implementation, so no agent leaves a marker.
        self.implemented = False
        self.enterContext(
            patch.object(
                implementation_module,
                "implementation_started",
                lambda **_kwargs: self.implemented,
            )
        )

    def _git(self, *args: str) -> str:
        return subprocess.run(
            ["git", "-C", str(self.repo), *args],
            check=True,
            capture_output=True,
            text=True,
        ).stdout.strip()

    def _make_changed_repo(self) -> None:
        """A checkout at `self.repo` with one uncommitted change, and a bare origin."""
        bare = self.dir / "remotes" / f"{self.repo.name}.git"
        subprocess.run(["git", "init", "--bare", "-q", str(bare)], check=True)
        subprocess.run(["git", "init", "-q", "-b", "main", self.repo], check=True)
        for key, value in (
            ("user.name", "t"),
            ("user.email", "t@example.com"),
            ("commit.gpgsign", "false"),
            ("remote.origin.url", f"https://github.com/acme/{bare.name}"),
            (f"url.{bare.parent}/.insteadOf", "https://github.com/acme/"),
        ):
            self._git("config", key, value)
        (self.repo / "app.py").write_text("old\n", encoding="utf-8")
        self._git("add", "-A")
        self._git("commit", "-q", "-m", "seed")
        _change_with_regression_test(self.repo)

    def _origin_ref(self, _owner: str, name: str, ref: str) -> str | None:
        bare = str(self.dir / "remotes" / f"{name}.git")
        return self._git("ls-remote", bare, f"refs/{ref}").partition("\t")[0] or None

    def _process(
        self,
        settings: dict[str, str],
        pr_bodies: tuple[str, ...] = ("body",),
        *,
        last_test_command: str = _REGRESSION_TEST_FIELDS["regression_test_command"],
        during_review: Callable[[], object] = lambda: None,
        last_planned: bool = True,
        last_implemented: bool = True,
    ) -> MagicMock:
        """Run the assignment with only these settings and a review that left
        findings. Returns the code host's client.

        There is one repository per PR body. A second call is a restart: it takes
        the repositories as the first one left them."""
        plan_data = {"repos": []}
        impl_data = {"repos": []}
        for name, pr_body in zip(("repo-a", "repo-b"), pr_bodies, strict=False):
            self.repo = self.dir / "workspace" / name
            if not self.repo.exists():
                self._make_changed_repo()
            repo = {"name": self.repo.name, "path": str(self.repo)}
            plan_data["repos"].append(repo)
            impl_data["repos"].append({
                **repo,
                "summary": "did it",
                "pr_title": "fix: thing",
                "commit_message": "fix: thing",
                "pr_body": pr_body,
                **_REGRESSION_TEST_FIELDS,
            })
        impl_data["repos"][-1]["regression_test_command"] = last_test_command
        if not last_planned:
            plan_data["repos"].pop()
        if not last_implemented:
            impl_data["repos"].pop()
        plan_md = self.dir / "plan.md"
        plan_md.write_text("# Plan", encoding="utf-8")
        # Answers as the code host of the bare origin would, so a run that does
        # publish gets all the way to a push and a pull request.
        client = MagicMock(spec=git_module.GitHubClient)
        client.get_ref_sha.side_effect = self._origin_ref
        client.get_default_branch.return_value = "main"
        client.find_open_pr_by_head.return_value = None
        client.create_pr.return_value = "https://github.com/acme/repo-a/pull/1"
        f = self._write_inbox({
            "id": "inbox-s",
            "kind": "assignment",
            "source": "linear",
            "payload": {
                "title": "T",
                "external_url": "https://tracker.example/ABC-9",
                "task_key": "ABC-9",
                "target_id": "sess-9",
            },
        })

        review_json = self.dir / "review.json"

        def implement(*_args, **_kwargs):
            self.implemented = True
            return impl_data

        def review(*_args, **_kwargs):
            during_review()
            data = _review_data(_UNRESOLVED)
            review_json.write_text(json.dumps(data), encoding="utf-8")
            return data, self_review_module._annotate_pr_bodies(impl_data, _UNRESOLVED)

        def distill(*_args, **_kwargs):
            knowledge = self.repo / _KNOWLEDGE_FILE
            knowledge.parent.mkdir(parents=True, exist_ok=True)
            knowledge.write_text("- What the ticket says.\n", encoding="utf-8")

        env = {k: v for k, v in os.environ.items() if not k.startswith("HARNESS_")}
        with (
            patch.dict(os.environ, env | settings, clear=True),
            # The real setup, with its sync of the repositories with origin.
            patch.object(assignment_module, "SYNC_REPOS_BEFORE_PLANNING", True),
            patch.object(assignment_module, "HARNESS_DIR", self.dir),
            patch.object(assignment_module, "MEMORY_DIR", self.dir / "memory"),
            patch.object(assignment_module, "setup_git_signing"),
            patch.object(assignment_module, "write_session"),
            patch.object(
                assignment_module, "_run_planning_stage", return_value=plan_data
            ),
            patch.object(
                assignment_module, "_run_implementation_stage", side_effect=implement
            ),
            patch.object(assignment_module, "run_self_review_loop", side_effect=review),
            patch.object(
                assignment_module, "run_distillation_stage", side_effect=distill
            ) as self.distillation,
            patch.object(assignment_module, "PLAN_MD", plan_md),
            patch.object(assignment_module, "REVIEW_JSON", review_json),
            patch.object(assignment_module, "GATES_JSON", self.dir / "gates.json"),
            patch.object(assignment_module, "WORKSPACE", self.repo.parent),
            patch.object(common_module, "WORKSPACE", self.repo.parent),
            patch.object(redgreen_module, "WORKSPACE", self.repo.parent),
            patch.object(redgreen_module, "REDGREEN_JSON", self.redgreen_json),
            patch.object(redgreen_module, "START_COMMITS_JSON", self.start_commits),
            patch.object(redgreen_module, "sleep"),
            patch.object(common_module, "ARTIFACTS_DIR", self.dir / "artifacts"),
            patch.object(common_module, "client_for_repo", return_value=client),
        ):
            process_one_inbox_file(f, self.state)
        return client

    def _check_nothing_published(self, dry_run_setting: dict[str, str]) -> None:
        client = self._process({"HARNESS_EXP_SECURITY": "true", **dry_run_setting})

        # Committed in the sandbox only, on a branch that does not name the task.
        self.assertEqual(self._git("branch", "--show-current"), "devbox/0efdad8a")
        self.assertEqual(self._git("log", "-1", "--format=%s"), "fix: thing")
        self.assertEqual(self._git("ls-remote", "--heads", "origin"), "")
        client.create_pr.assert_not_called()

        events = self._events()
        self.assertNotIn("pr_opened", [e["type"] for e in events])
        self.assertEqual(events[-1]["type"], "completed")
        self.assertEqual(events[-1]["status"], "completed")
        [response] = [e for e in events if e["type"] == "agent_response"]
        self.assertIn("\n\nNot pushed:\n\n- repo-a", response["body"])

        # The review findings are in the message, and not in the PR body.
        self.assertIn(
            f"**repo-a**\n- _Done:_ did it\n{_UNRESOLVED_LINES}\n\n", response["body"]
        )
        pr_body = self.dir / "artifacts" / "dry-run-pr-body-repo-a.md"
        self.assertEqual(pr_body.read_text(encoding="utf-8"), "body")

    def test_with_the_dry_run_setting_unset(self) -> None:
        self._check_nothing_published({})

    def test_the_dry_run_setting_cannot_turn_publishing_back_on(self) -> None:
        self._check_nothing_published({"HARNESS_DRY_RUN_PUBLISH": "false"})

    def test_a_review_json_damaged_after_the_review_loses_no_finding(self) -> None:
        commit = assignment_module.run_commit_stage

        def damage_and_commit(*args):
            (self.dir / "review.json").write_text("{", encoding="utf-8")
            return commit(*args)

        with patch.object(
            assignment_module, "run_commit_stage", side_effect=damage_and_commit
        ):
            self._process({"HARNESS_EXP_SECURITY": "true"})
        [response] = [e for e in self._events() if e["type"] == "agent_response"]
        self.assertIn(_UNRESOLVED_LINES, response["body"])

    def test_a_restart_after_the_review_has_its_findings_and_run_notes(self) -> None:
        iteration = {
            "verdict": "approve",
            "summary": "s",
            "findings": [],
            "next_steps": [],
            "generated_at": "2026-01-01T00:00:00Z",
        }
        saved = {
            **_review_data(_UNRESOLVED),
            "inbox_id": "inbox-s",
            "iterations": [iteration, {**iteration, "working_tree_mutated": True}],
            "termination_reason": "scope_lost",
        }
        (self.dir / "review.json").write_text(json.dumps(saved), encoding="utf-8")
        self._process({"HARNESS_EXP_SECURITY": "true"})
        [response] = [e for e in self._events() if e["type"] == "agent_response"]
        self.assertIn(
            f"{_UNRESOLVED_LINES}\n\n"
            "⚠️ Review lens agents modified the working tree in iteration(s) 2 — "
            "inspect the diff for reviewer-introduced changes.\n\n"
            "⚠️ A review or review-fix pass removed every change in at least one "
            "repository of this run; verify the diff is complete.\n\n"
            "Not pushed:",
            response["body"],
        )

    def test_without_the_flag_the_findings_are_in_the_pr_body_only(self) -> None:
        client = self._process({})
        pr = client.create_pr.call_args.kwargs
        self.assertEqual(pr["head"], "devbox/ABC-9-fix-thing-0efdad8a")
        for line in _UNRESOLVED_LINES.splitlines()[1:]:
            self.assertIn(f"\n{line.strip()}\n", pr["body"])
        [response] = [e for e in self._events() if e["type"] == "agent_response"]
        self.assertEqual(
            response["body"],
            "✅ **Task completed.**\n\n**repo-a**\n- _Done:_ did it\n\n"
            "**Pull requests:**\n\n- [repo-a](https://github.com/acme/repo-a/pull/1)",
        )

    def _check_distillation(self, settings: dict[str, str], *, runs: bool) -> None:
        self._process({"HARNESS_DISTILLATION_ENABLED": "true", **settings})
        self.assertEqual(self.distillation.called, runs)
        bodies = [event.get("body") for event in self._events()]
        self.assertEqual("Distilling" in bodies, runs)
        committed = self._git("show", "--name-only", "--format=").splitlines()
        self.assertIn("app.py", committed)
        self.assertEqual(_KNOWLEDGE_FILE in committed, runs)

    def test_no_distillation_even_when_its_setting_is_on(self) -> None:
        self._check_distillation({"HARNESS_EXP_SECURITY": "true"}, runs=False)

    def test_without_the_flag_distillation_is_announced_and_committed(self) -> None:
        self._check_distillation({}, runs=True)

    def _failed_run_error(self, settings: dict[str, str]) -> dict:
        with patch.object(
            common_module, "commit_one_repo", side_effect=RuntimeError("boom")
        ):
            self._process(settings)
        [error] = [e for e in self._events() if e["type"] == "agent_error"]
        self.assertNotIn("boom", error["body"])
        return error

    def test_a_failed_run_marks_its_completion_message(self) -> None:
        error = self._failed_run_error({"HARNESS_EXP_SECURITY": "true"})
        self.assertIs(error[COMPLETION_MESSAGE_EVENT_FIELD], True)
        self.assertIn(_UNRESOLVED_LINES, error["body"])

    def test_a_failed_run_without_the_flag_is_not_marked(self) -> None:
        error = self._failed_run_error({})
        self.assertNotIn(COMPLETION_MESSAGE_EVENT_FIELD, error)
        self.assertEqual(
            error["body"],
            "❌ **Task failed.** No pull requests were opened."
            "\n\nFailed:\n\n- repo-a (pr failed)",
        )

    # The second one quotes the ticket.
    _PR_BODIES = ("body", "See https://tracker.example/ABC-9.")

    def _git_in_both_repos(self, *args: str) -> list[str]:
        output = []
        for name in ("repo-a", "repo-b"):
            self.repo = self.dir / "workspace" / name
            output.append(self._git(*args))
        return output

    def _check_stopped_before_the_commit(
        self,
        message: str,
        pr_bodies: tuple[str, ...] = _PR_BODIES,
        *,
        gates_passed: bool = False,
        **kwargs: str,
    ) -> None:
        gates_json = self.dir / "gates.json"
        # An earlier round of this task passed its gates.
        gates_json.write_text('{"inbox_id": "inbox-r"}', encoding="utf-8")
        client = self._process({"HARNESS_EXP_SECURITY": "true"}, pr_bodies, **kwargs)

        self.assertEqual(
            self._git_in_both_repos("status", "--short"),
            [f"M  app.py\nA  {_REGRESSION_TEST}"] * 2,
        )
        self.assertEqual(
            self._git_in_both_repos("log", "--all", "--format=%D %s"),
            ["HEAD -> main seed", "HEAD -> main seed"],
        )
        self.assertEqual(self._git_in_both_repos("ls-remote", "origin"), ["", ""])
        client.create_pr.assert_not_called()
        self.assertEqual(gates_json.exists(), gates_passed)
        self._check_ended_by_gate(message)

    def _check_ended_by_gate(self, message: str) -> None:
        events = self._events()
        self.assertNotIn("Committing", [e.get("body") for e in events])
        self.assertEqual(
            [e["body"] for e in events if e["type"] == "agent_error"], [message]
        )
        self.assertEqual(
            [(e["type"], e.get("status")) for e in events[-2:]],
            [("agent_error", None), ("completed", "failed")],
        )

    def test_a_quote_in_the_second_repo_leaves_both_uncommitted(self) -> None:
        self._check_stopped_before_the_commit(gates_module.TICKET_QUOTED)

    def test_an_error_in_the_disclosure_check_leaves_both_uncommitted(self) -> None:
        with patch.object(
            assignment_module, "check_disclosure", side_effect=RuntimeError("boom")
        ):
            self._check_stopped_before_the_commit(gates_module.DISCLOSURE_CHECK_ERROR)

    def test_a_regression_test_in_the_second_repo_that_proves_nothing(self) -> None:
        self._check_stopped_before_the_commit(
            redgreen_module.TEST_PASSES_WITHOUT_FIX,
            ("body", "body"),
            last_test_command="true",
        )

    def test_without_the_flag_a_quote_does_not_stop_the_pull_requests(self) -> None:
        client = self._process({}, self._PR_BODIES)
        self.assertEqual(client.create_pr.call_count, 2)
        self.assertEqual(self._events()[-1]["status"], "completed")
        self.assertFalse((self.dir / "gates.json").exists())

    def _change_the_second_repo(self, *_args: object) -> None:
        (self.dir / "workspace" / "repo-b" / "app.py").write_text("newer\n", "utf-8")

    def test_a_tree_that_changes_after_the_tests_leaves_both_uncommitted(self) -> None:
        with patch.object(
            assignment_module,
            "check_disclosure",
            side_effect=self._change_the_second_repo,
        ):
            self._check_stopped_before_the_commit(
                redgreen_module.UNTESTED_CHANGE, ("body", "body"), gates_passed=True
            )

    def _after_the_tests(self, act: Callable[[], object]) -> object:
        """A patch that calls `act` once the regression tests have passed."""

        def check_redgreen(*args) -> str | None:
            message = redgreen_module.check_redgreen(*args)
            act()
            return message

        return patch.object(assignment_module, "check_redgreen", check_redgreen)

    def test_without_refused_after_the_tests_both_stay_uncommitted(self) -> None:
        cases = {
            "exploited": (
                lambda: self.poc_answers.update(after="exploited"),
                poc_module.STILL_EXPLOITABLE,
            ),
            **{
                name: (cause, poc_module.INCONCLUSIVE_AFTER)
                for name, cause in self._poc_failures().items()
            },
            # Last, as it also ends every later run.
            "an error in the check": (
                lambda: self.start_commits.write_text("[]", encoding="utf-8"),
                poc_module.INCONCLUSIVE_AFTER,
            ),
        }
        for name, (cause, message) in cases.items():
            with (
                self.subTest(name),
                patch.dict(HOOKS),
                self._after_the_tests(cause),
            ):
                self._set_up_poc()
                self._check_stopped_before_the_commit(message, ("body", "body"))

    def test_an_edit_by_the_plugin_after_the_tests_leaves_both_uncommitted(
        self,
    ) -> None:
        self.poc_answers["after"] = lambda: self._change_the_second_repo() or "refused"
        self._check_stopped_before_the_commit(
            redgreen_module.UNTESTED_CHANGE, ("body", "body"), gates_passed=True
        )

    def test_without_a_matching_record_the_plugin_is_not_called(self) -> None:
        for name, change in {
            "no record": dict.clear,
            "no second repository": lambda record: record["repos"].pop("repo-b"),
            "another commit": lambda record: record["repos"]["repo-b"].update(head="0"),
        }.items():

            def rewrite(change=change) -> None:
                record = json.loads(self.redgreen_json.read_text(encoding="utf-8"))
                change(record)
                self.redgreen_json.write_text(json.dumps(record), encoding="utf-8")

            with self.subTest(name), self._after_the_tests(rewrite):
                self._set_up_poc()
                self.implemented = False
                self._check_stopped_before_the_commit(
                    redgreen_module.UNTESTED_CHANGE, ("body", "body")
                )
                self.assertEqual(self._poc_phases(), ["before"])

    def _check_poc_repos(self, commits: list[str], trees: list[str]) -> None:
        """Each phase got both repositories, at these commits."""
        names = ("repo-a", "repo-b")
        paths = [(self.dir / "workspace" / name).resolve() for name in names]
        self.assertEqual(
            [(call.phase, call.repos) for call in self.poc_calls],
            [
                ("before", tuple(map(PocRepo, names, paths, commits))),
                ("after", tuple(map(PocRepo, names, paths, commits, trees))),
            ],
        )

    def test_the_plugin_gets_the_tested_commit_when_the_checkout_has_moved(
        self,
    ) -> None:
        def move_the_second_repo() -> None:
            self._git("update-ref", "HEAD", self._agents_commit_elsewhere())
            self._change_the_second_repo()
            self._git("add", "app.py")

        with self._after_the_tests(move_the_second_repo):
            self._process({"HARNESS_EXP_SECURITY": "true"}, ("body", "body"))
        record = json.loads(self.redgreen_json.read_text(encoding="utf-8"))
        self._check_poc_repos(
            # The first commit, where both started.
            self._git_in_both_repos("rev-list", "--max-parents=0", "HEAD"),
            [record["repos"][name]["tree"] for name in ("repo-a", "repo-b")],
        )
        self._check_ended_by_gate(redgreen_module.UNTESTED_CHANGE)

    def test_the_plugin_gets_an_unchanged_repo_that_the_output_lacks(self) -> None:
        self.repo = self.dir / "workspace" / "repo-b"
        self._make_changed_repo()
        self._git("reset", "-q", "--hard")
        self._git("clean", "-fdq")
        self._process(
            {"HARNESS_EXP_SECURITY": "true"}, ("body", "body"), last_implemented=False
        )
        self._check_poc_repos(
            self._git_in_both_repos("rev-parse", "main"),
            self._git_in_both_repos("rev-parse", "HEAD^{tree}"),
        )
        self.assertEqual(self._events()[-1]["status"], "completed")

    def test_the_plugin_gets_a_repo_that_only_the_output_has(self) -> None:
        self._process(
            {"HARNESS_EXP_SECURITY": "true"}, ("body", "body"), last_planned=False
        )
        self.assertEqual(
            [(c.phase, [repo.name for repo in c.repos]) for c in self.poc_calls],
            [("before", ["repo-a"]), ("after", ["repo-a", "repo-b"])],
        )
        self.assertEqual(
            [repo.tree for repo in self.poc_calls[1].repos],
            self._git_in_both_repos("rev-parse", "HEAD^{tree}"),
        )
        self.assertEqual(self._events()[-1]["status"], "completed")

    def test_an_error_in_the_tree_check_leaves_both_uncommitted(self) -> None:
        with patch.object(
            assignment_module, "check_tested_trees", side_effect=RuntimeError("boom")
        ):
            self._check_stopped_before_the_commit(
                redgreen_module.TREE_CHECK_ERROR, ("body", "body"), gates_passed=True
            )

    def _agent_commits_everything(self) -> None:
        self._git("add", "-A")
        self._git("commit", "-q", "-m", "agent")

    def _agent_commits_nothing(self) -> None:
        self._git("commit", "-q", "--allow-empty", "-m", "agent")

    def _check_an_agents_commit(
        self, agent: Callable[[], None], *, last_implemented: bool = True
    ) -> None:
        self._process(
            {"HARNESS_EXP_SECURITY": "true"},
            ("body", "body"),
            during_review=agent,
            last_implemented=last_implemented,
        )
        self.assertEqual(
            self._git_in_both_repos("log", "--all", "--format=%D %s"),
            ["HEAD -> main seed", "HEAD -> main agent\n seed"],
        )
        self._check_ended_by_gate(redgreen_module.UNTESTED_CHANGE)
        self.assertEqual(self._poc_phases(), ["before"])

    def test_an_agents_empty_commit_leaves_both_uncommitted(self) -> None:
        self._check_an_agents_commit(self._agent_commits_nothing)

    def test_an_agents_commit_of_the_whole_change_leaves_both_uncommitted(self) -> None:
        self._check_an_agents_commit(self._agent_commits_everything)

    def test_an_agents_commit_in_a_repo_that_the_output_lacks(self) -> None:
        self._check_an_agents_commit(
            self._agent_commits_everything, last_implemented=False
        )

    def _agents_commit_elsewhere(self) -> str:
        """A commit that is on no branch. Returns its hash."""
        return self._git("commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "agent")

    def test_an_agents_branch_with_the_rounds_name_is_replaced(self) -> None:
        self._process(
            {"HARNESS_EXP_SECURITY": "true"},
            ("body", "body"),
            during_review=lambda: self._git(
                "branch", "devbox/0efdad8a", self._agents_commit_elsewhere()
            ),
        )
        self.assertEqual(
            self._git_in_both_repos("log", "--all", "--format=%D %s"),
            ["HEAD -> devbox/0efdad8a fix: thing\nmain seed"] * 2,
        )
        self.assertEqual(self._events()[-1]["status"], "completed")

    def _stop_at_the_commit_of(self, name: str) -> None:
        """Run the assignment in two repositories, up to the commit of this one."""
        commit_one_repo = common_module.commit_one_repo

        def stop(repo: Path, **kwargs) -> dict[str, str]:
            if repo.name == name:
                raise SystemExit(0)
            return commit_one_repo(repo, **kwargs)

        with (
            patch.object(common_module, "commit_one_repo", stop),
            self.assertRaises(SystemExit),
        ):
            self._process({"HARNESS_EXP_SECURITY": "true"}, ("body", "body"))

    def _restart_without_new_tests(self) -> None:
        with patch.object(redgreen_module, "_run", side_effect=AssertionError) as run:
            self._process({"HARNESS_EXP_SECURITY": "true"}, ("body", "body"))
        run.assert_not_called()

    def _check_refused_after_a_restart(self, change: Callable[[], object]) -> None:
        self._stop_at_the_commit_of("repo-a")
        change()
        self._restart_without_new_tests()
        self.assertEqual(
            self._git_in_both_repos("log", "--all", "--format=%D %s"),
            ["HEAD -> main seed", "HEAD -> main seed"],
        )
        events = self._events()
        [error] = [e for e in events if e["type"] == "agent_error"]
        self.assertEqual(error["body"], redgreen_module.UNTESTED_CHANGE)
        self.assertEqual(events[-1]["status"], "failed")

    def test_a_restart_before_the_first_commit_compares_again(self) -> None:
        self._check_refused_after_a_restart(self._change_the_second_repo)

    def test_a_restart_after_the_gates_saves_no_start_commits(self) -> None:
        self._check_refused_after_a_restart(lambda: self.start_commits.unlink())

    def test_a_shutdown_while_the_change_is_compared(self) -> None:
        """The killed `git add` leaves the index locked, after the gates have passed."""
        self.addCleanup(signal.signal, signal.SIGTERM, signal.getsignal(signal.SIGTERM))
        signal.signal(signal.SIGTERM, daemon_module._on_sigterm)
        stop = f"kill -TERM {os.getpid()}; sleep 5"

        def stop_the_next_git_add(*_args: object) -> None:
            info = self.repo / ".git" / "info"
            info.mkdir(exist_ok=True)
            (info / "attributes").write_text("app.py filter=stop\n", encoding="utf-8")
            self._git("config", "filter.stop.clean", stop)
            # Git runs the filter only when the file looks changed.
            os.utime(self.repo / "app.py", (0, 0))

        with (
            patch.object(
                assignment_module, "check_disclosure", side_effect=stop_the_next_git_add
            ),
            self.assertRaises(SystemExit),
        ):
            self._process({"HARNESS_EXP_SECURITY": "true"}, ("body", "body"))
        self.assertTrue((self.dir / "gates.json").exists())
        self.assertTrue((self.repo / ".git" / "index.lock").exists())
        self._git("config", "--unset", "filter.stop.clean")

        self._restart_without_new_tests()
        self.assertEqual(
            self._git_in_both_repos("log", "-1", "--format=%s"),
            ["fix: thing", "fix: thing"],
        )
        self.assertEqual(self._events()[-1]["status"], "completed")

    def test_a_restart_after_the_first_commit_refuses_only_the_second(self) -> None:
        self._stop_at_the_commit_of("repo-b")
        committed = self._git_in_both_repos("rev-parse", "HEAD")
        self._change_the_second_repo()
        self._restart_without_new_tests()

        self.assertEqual(self._git_in_both_repos("rev-parse", "HEAD"), committed)
        self.assertEqual(
            self._git_in_both_repos("log", "-1", "--format=%s"), ["fix: thing", "seed"]
        )
        events = self._events()
        self.assertEqual(events[-1]["status"], "partial_failure")
        [response] = [e for e in events if e["type"] == "agent_response"]
        self.assertIn(
            "\n\nFailed:\n\n- repo-b (untested change)\n\nNot pushed:\n\n- repo-a",
            response["body"],
        )
        self.assertNotIn("nothing was committed", response["body"])

    def _process_with_publishing_on(self, **kwargs: Callable[[], object]) -> MagicMock:
        with (
            patch.object(git_module, "dry_run_publish_enabled", return_value=False),
            patch.object(common_module, "dry_run_publish_enabled", return_value=False),
        ):
            return self._process({"HARNESS_EXP_SECURITY": "true"}, **kwargs)

    def test_with_publishing_on_another_change_on_origin_is_refused(self) -> None:
        def push() -> None:
            branch = f"{self._agents_commit_elsewhere()}:refs/heads/devbox/0efdad8a"
            self._git("push", "-q", "origin", branch)
            self.on_origin = self._git("ls-remote", "origin")

        client = self._process_with_publishing_on(during_review=push)
        client.create_pr.assert_not_called()
        self.assertIn("refs/heads/devbox/0efdad8a", self.on_origin)
        self.assertEqual(self._git("ls-remote", "origin"), self.on_origin)
        self.assertEqual(
            self._git("log", "--all", "--format=%D %s"), "HEAD -> main seed"
        )
        events = self._events()
        self.assertEqual(events[-1]["status"], "failed")
        [error] = [e for e in events if e["type"] == "agent_error"]
        self.assertTrue(
            error["body"].endswith("\n\nFailed:\n\n- repo-a (untested change)")
        )
        self.assertNotIn("not the tested one", error["body"])

    def test_with_publishing_on_the_tested_change_is_pushed(self) -> None:
        client = self._process_with_publishing_on()
        client.create_pr.assert_called_once()
        self.assertEqual(
            self._git("ls-remote", "--heads", "origin").split(),
            [self._git("rev-parse", "HEAD"), "refs/heads/devbox/0efdad8a"],
        )
        self._check_committed_as_tested(self._git("rev-parse", "main"))

    def test_a_restart_between_two_commits_does_not_run_the_gates(self) -> None:
        self._stop_at_the_commit_of("repo-b")
        # With a quote now, so that gates that run again fail the round.
        self._process({"HARNESS_EXP_SECURITY": "true"}, self._PR_BODIES)

        self.assertEqual(
            self._git_in_both_repos("log", "-1", "--format=%s"),
            ["fix: thing", "fix: thing"],
        )
        self.assertEqual(
            [
                (e["type"], e.get("status"))
                for e in self._events()
                if e["type"] in ("agent_response", "agent_error", "completed")
            ],
            [("agent_response", None), ("completed", "completed")],
        )

    def _origin_commits(self, file: str) -> str:
        """Origin gets a commit on top of this repository's. Returns its hash."""
        clone = self.dir / "clone"
        shutil.copytree(self.repo, clone)
        git = functools.partial(self._git, "-C", str(clone))
        git("reset", "-q", "--hard")
        git("clean", "-fdq")
        (clone / file).write_text("from origin\n", encoding="utf-8")
        git("add", "-A")
        git("commit", "-q", "-m", "origin moved")
        git("push", "-q", "origin", "HEAD:main")
        return git("rev-parse", "HEAD")

    def _stop_and_restart(
        self, settings: dict[str, str], *stop_at: tuple[object, str], file: str
    ) -> tuple[str, str]:
        """Stop the assignment at a call of any of these functions. Then origin gets a
        commit that touches `file`, and the assignment starts again and commits.

        Returns the repository's commit and origin's from before the restart."""
        with contextlib.ExitStack() as stack, self.assertRaises(SystemExit):
            for module, name in stop_at:
                stack.enter_context(patch.object(module, name, side_effect=SystemExit))
            self._process(settings)
        seed = self._git("rev-parse", "HEAD")
        origin_head = self._origin_commits(file)
        self._process(settings)
        self.assertEqual(self._events()[-1]["status"], "completed")
        self.assertEqual(self._git("log", "-1", "--format=%s"), "fix: thing")
        self.assertEqual(self._git("show", "HEAD:app.py"), "new")
        return seed, origin_head

    def _check_committed_as_tested(self, parent: str) -> None:
        self.assertEqual(self._git("rev-parse", "HEAD^"), parent)
        record = redgreen_module.RedGreenRecord.model_validate_json(
            self.redgreen_json.read_bytes()
        )
        self.assertEqual(
            record.repos["repo-a"],
            redgreen_module.RepoRecord(
                head=parent,
                tree=self._git("rev-parse", "HEAD^{tree}"),
                red_exit_code=1,
                green_exit_code=0,
            ),
        )

    def test_a_restart_after_the_gates_commits_on_the_tested_commit(self) -> None:
        seed, _ = self._stop_and_restart(
            {"HARNESS_EXP_SECURITY": "true"},
            (common_module, "commit_one_repo"),
            file="other.py",
        )
        self._check_committed_as_tested(seed)

    def test_a_restart_before_the_gates_have_passed_does_not_sync(self) -> None:
        seed, _ = self._stop_and_restart(
            {"HARNESS_EXP_SECURITY": "true"},
            (assignment_module, "check_disclosure"),
            file="other.py",
        )
        self._check_committed_as_tested(seed)
        self.assertEqual(
            [(call.phase, call.repos[0].base_sha) for call in self.poc_calls],
            [("before", seed), ("after", seed), ("after", seed)],
        )

    def test_a_restart_brings_the_fix_back(self) -> None:
        seed, _ = self._stop_and_restart(
            {"HARNESS_EXP_SECURITY": "true"},
            (redgreen_module, "_run"),
            (redgreen_module, "_restore"),
            file="app.py",
        )
        self._check_committed_as_tested(seed)

    def test_a_restart_between_the_sync_and_the_start_commits_syncs(self) -> None:
        # What an earlier assignment of this task saved does not count.
        earlier = {"inbox_id": "inbox-r", "commits": {"repo-a": "0"}}
        self.start_commits.write_text(json.dumps(earlier), encoding="utf-8")
        _, origin_head = self._stop_and_restart(
            {"HARNESS_EXP_SECURITY": "true"},
            (assignment_module, "save_start_commits"),
            file="other.py",
        )
        self._check_committed_as_tested(origin_head)

    def _check_refused_after_a_restart_before_the_gates(
        self, agent: Callable[[], object]
    ) -> None:
        def act_and_stop() -> None:
            agent()
            raise SystemExit

        with self.assertRaises(SystemExit):
            self._process({"HARNESS_EXP_SECURITY": "true"}, during_review=act_and_stop)
        head = self._git("rev-parse", "HEAD")
        self._process({"HARNESS_EXP_SECURITY": "true"})
        self.assertEqual(self._git("rev-parse", "HEAD"), head)
        self._check_ended_by_gate(redgreen_module.UNTESTED_CHANGE)

    def test_an_agents_commit_that_is_on_origin_is_refused_after_a_restart(
        self,
    ) -> None:
        def commit_and_push() -> None:
            self._agent_commits_everything()
            self._git("push", "-q", "origin", "HEAD:main")

        self._check_refused_after_a_restart_before_the_gates(commit_and_push)

    def test_an_agents_pull_is_refused_after_a_restart(self) -> None:
        def pull() -> None:
            self._origin_commits("other.py")
            self._git("pull", "-q", "--ff-only", "origin", "main")

        self._check_refused_after_a_restart_before_the_gates(pull)

    def test_an_agents_checkout_is_refused_after_a_restart(self) -> None:
        self._check_refused_after_a_restart_before_the_gates(
            lambda: self._git("checkout", "-q", self._agents_commit_elsewhere())
        )

    def test_an_error_while_bringing_the_fix_back_ends_the_round(self) -> None:
        with patch.object(
            assignment_module, "restore_after_crash", side_effect=RuntimeError("boom")
        ):
            self._process({"HARNESS_EXP_SECURITY": "true"})
        # All events, so no stage ran.
        self.assertEqual(
            [(e["type"], e.get("body"), e.get("status")) for e in self._events()],
            [
                ("agent_error", redgreen_module.REDGREEN_CHECK_ERROR, None),
                ("completed", None, "failed"),
            ],
        )

    def test_without_the_flag_a_restart_syncs_and_no_test_runs(self) -> None:
        # As when the task had the flag and lost it.
        saved = json.dumps({"inbox_id": "inbox-s", "commits": {}})
        self.start_commits.write_text(saved, encoding="utf-8")
        with patch.object(common_module, "tested_change") as tested_change:
            _, origin_head = self._stop_and_restart(
                {}, (common_module, "commit_one_repo"), file="other.py"
            )
        tested_change.assert_not_called()
        self.assertEqual(self._git("rev-parse", "HEAD^"), origin_head)
        self.assertFalse(self.redgreen_json.parent.exists())
        self.assertEqual(self.start_commits.read_text(encoding="utf-8"), saved)


class TestWhereTheTaskTextGoes(_PocPluginMixin, unittest.TestCase):
    """The briefs, traces and errors of an assignment in two repositories. Only
    the agents' answers are stubbed, so the stages build the briefs."""

    tearDown = TestProcessOneInboxFile.tearDown
    _write_inbox = TestProcessOneInboxFile._write_inbox
    _events = TestProcessOneInboxFile._events
    _check_ended_by_gate = TestSecurityModePublishesNothing._check_ended_by_gate

    PLANNING: ClassVar[dict[str, object]] = {
        "DeepAgents orientation": OrientationOutput(
            repos=[
                {"name": "repo-a", "confidence": "high"},
                {"name": "repo-b", "confidence": "high"},
            ]
        ),
        "DeepAgents planning worker for repo-a": RepoPlanOutput(goal="g"),
        "DeepAgents planning worker for repo-b": RepoPlanOutput(goal="g"),
        "DeepAgents plan review": PlanReviewOutput(status="approved"),
    }
    IMPLEMENTATION: ClassVar[dict[str, object]] = {
        name: RepoImplementationOutput(
            name=name,
            path="",
            summary="s",
            commit_message="fix: thing",
            pr_title="fix: thing",
            pr_body="body",
        )
        for name in ("repo-a", "repo-b")
    }
    SECURITY_IMPLEMENTATION: ClassVar[dict[str, object]] = {
        name: SecurityRepoImplementationOutput(
            **output.model_dump(), **_REGRESSION_TEST_FIELDS
        )
        for name, output in IMPLEMENTATION.items()
    }
    REVIEW: ClassVar[dict[str, object]] = {
        "repo-a/code-review": ReviewLensOutput(findings=[_FINDING]),
        "repo-b/code-review": ReviewLensOutput(),
        "review/merge": MergedFindingsOutput(
            repos=[{"repo": "repo-a", "findings": [_FINDING]}]
        ),
        "repo-a/review-fix": RepoReviewFixOutput(),
    }
    # The lenses that security mode adds.
    SECURITY_REVIEW: ClassVar[dict[str, object]] = {
        f"{repo}/{lens}": ReviewLensOutput()
        for repo in ("repo-a", "repo-b")
        for lens in ("security", "over-engineering", "standards-spec")
    }

    def setUp(self) -> None:
        TestProcessOneInboxFile.setUp(self)
        self._set_up_poc()
        self.briefs: list[tuple[str, str]] = []
        self.answers = self.PLANNING | self.IMPLEMENTATION | self.REVIEW

        harness_dir = self.dir / "harness"
        harness_dir.mkdir()
        paths = {
            "WORKSPACE": self.dir / "workspace",
            "HARNESS_DIR": harness_dir,
            "REVIEW_SCRATCH_DIR": self.dir / "scratch",
        }
        for name in (
            "PLAN_JSON",
            "PLAN_MD",
            "PLAN_REVIEW_JSON",
            "IMPLEMENTATION_JSON",
            "REVIEW_JSON",
            "REVIEW_STATE_JSON",
            "DISTILLATION_JSON",
            "GATES_JSON",
        ):
            paths[name] = harness_dir / name
        paths["REDGREEN_JSON"] = harness_dir / "redgreen" / "record.json"
        paths["START_COMMITS_JSON"] = harness_dir / "start-commits.json"
        self.implementation_json = paths["IMPLEMENTATION_JSON"]
        self.start_commits = paths["START_COMMITS_JSON"]
        # Looks by default where the harness's own directory was at import.
        self.enterContext(
            patch.object(
                implementation_module,
                "implementation_started",
                functools.partial(
                    implementation_module.implementation_started,
                    markers_dir=harness_dir / implementation_module.MARKERS_DIR.name,
                ),
            )
        )
        self.repos = [paths["WORKSPACE"] / name for name in self.IMPLEMENTATION]
        for repo in self.repos:
            subprocess.run(["git", "init", "-q", repo], check=True)
            (repo / "app.py").write_text("old\n", encoding="utf-8")
            git = ["git", "-C", repo, "-c", "commit.gpgsign=false"]
            git += ["-c", "user.name=t", "-c", "user.email=t@example.com"]
            for args in (["add", "-A"], ["commit", "-q", "-m", "seed"]):
                subprocess.run([*git, *args], check=True)
            _change_with_regression_test(repo)

        env = {
            "HARNESS_LLM_API_KEY": "test",
            "HARNESS_LLM_BASE_URL": "https://llm.invalid/v1",
            "HARNESS_SKIP_COMMIT": "true",
        }
        patches = [
            patch.dict(os.environ, env),
            patch.object(assignment_module, "setup_workspace"),
            patch.object(assignment_module, "run_distillation_stage"),
            patch.object(self_review_module, "_forget_thread"),
            patch.object(redgreen_module, "sleep"),
            patch(
                "harness.deepagents.retry.run_agent_with_retries",
                side_effect=self._answer,
            ),
        ]
        for module in (
            assignment_module,
            git_module,
            implementation_module,
            planning_module,
            poc_module,
            redgreen_module,
            self_review_module,
        ):
            patches += [
                patch.object(module, name, path)
                for name, path in paths.items()
                if hasattr(module, name)
            ]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)

    def _turn_on_security_mode(self) -> None:
        os.environ["HARNESS_EXP_SECURITY"] = "true"
        self.answers |= self.SECURITY_IMPLEMENTATION | self.SECURITY_REVIEW

    def _answer(self, _build_agent, brief: str, *, label: str, **_kwargs):
        self.briefs.append((label, brief))
        answer = self.answers[label]
        if isinstance(answer, Exception):
            raise answer
        return answer() if callable(answer) else answer

    def _process(self) -> None:
        f = self._write_inbox({
            "id": "inbox-1",
            "kind": "assignment",
            "source": "linear",
            "payload": {
                "title": "Do the thing",
                "description": "details",
                "task_key": "ABC-1",
                "target_id": "sess-1",
            },
        })
        process_one_inbox_file(f, self.state)

    def _check_briefs(self, agents: dict[str, object], *, rules: int) -> None:
        """Exactly these agents got a brief, each with the rules this many times.

        The plan review's brief also has the draft plan as JSON, which repeats
        the task text. That copy has its line breaks escaped and is not counted.
        """
        self.assertEqual({label for label, _ in self.briefs}, set(agents))
        for label, brief in self.briefs:
            with self.subTest(label):
                self.assertIn("<task>Do the thing\n\ndetails", brief)
                self.assertEqual(brief.count(assignment_module.SECURITY_RULES), rules)

    def test_once_in_each_brief(self) -> None:
        self._turn_on_security_mode()
        self._process()
        self._check_briefs(self.answers, rules=1)
        # The messages are for people: the plan's has the task, none has the rules.
        messages = "\n".join(e.get("body", "") for e in self._events())
        self.assertIn("- **task**: Do the thing\n\ndetails\n- **task_key**", messages)
        self.assertNotIn("security_rules", messages)

    def test_once_in_each_brief_after_a_restart_that_reuses_the_plan(self) -> None:
        self._turn_on_security_mode()
        self.answers |= dict.fromkeys(self.IMPLEMENTATION, RuntimeError("pod died"))
        with self.assertRaises(SystemExit):
            self._process()
        self.briefs.clear()
        self.answers |= self.SECURITY_IMPLEMENTATION
        self._process()
        self._check_briefs(
            self.IMPLEMENTATION | self.REVIEW | self.SECURITY_REVIEW, rules=1
        )

    def test_absent_without_the_flag(self) -> None:
        self._process()
        self._check_briefs(self.answers, rules=0)
        self.assertEqual(self.poc_calls, [])

    def test_the_poc_plugin_gets_the_task_text_without_the_rules(self) -> None:
        self._turn_on_security_mode()
        self._process()
        info = TaskInfo(task_key="ABC-1", inbox_id="inbox-1", run_id=ANY)
        self.assertEqual(
            [(call.phase, call.task, call.info) for call in self.poc_calls],
            [(phase, "Do the thing\n\ndetails", info) for phase in ("before", "after")],
        )

    def test_the_proof_of_concept_is_tried_between_these_stages(self) -> None:
        self._turn_on_security_mode()
        steps = []
        self.poc_answers = {
            "before": lambda: steps.append("before") or "exploited",
            "after": lambda: steps.append("after") or "refused",
        }

        def noted(name: str) -> Callable[..., object]:
            stage = getattr(assignment_module, name)
            return lambda *args, **kwargs: steps.append(name) or stage(*args, **kwargs)

        for name in (
            "_run_planning_stage",
            "_run_implementation_stage",
            "run_self_review_loop",
            "check_redgreen",
            "run_commit_stage",
        ):
            self.enterContext(patch.object(assignment_module, name, noted(name)))
        self._process()
        self.assertEqual(
            steps,
            [
                "_run_planning_stage",
                "before",
                "_run_implementation_stage",
                "run_self_review_loop",
                "check_redgreen",
                "after",
                "run_commit_stage",
            ],
        )

    def test_without_exploited_the_implementation_does_not_start(self) -> None:
        self._turn_on_security_mode()

        def start_at(commits: dict[str, str]) -> None:
            data = {"inbox_id": "inbox-1", "commits": commits}
            self.start_commits.write_text(json.dumps(data), encoding="utf-8")

        head = ["git", "-C", self.repos[0], "update-ref", "-d", "HEAD"]
        inconclusive = poc_module.INCONCLUSIVE_BEFORE
        for name, cause, message in (
            # First, so that the plan is there before a checkout is broken.
            (
                "refused",
                lambda: self.poc_answers.update(before="refused"),
                poc_module.COULD_NOT_REPRODUCE,
            ),
            *(
                (name, cause, inconclusive)
                for name, cause in self._poc_failures().items()
            ),
            ("no start commit", lambda: start_at({}), inconclusive),
            (
                "another commit",
                lambda: start_at(dict.fromkeys(self.IMPLEMENTATION, "0")),
                redgreen_module.UNTESTED_CHANGE,
            ),
            ("no commit", lambda: subprocess.run(head, check=True), inconclusive),
            ("no checkout", lambda: shutil.rmtree(self.repos[0]), inconclusive),
        ):
            with self.subTest(name), patch.dict(HOOKS):
                self._set_up_poc()
                cause()
                self._process()
                self._check_ended_by_gate(message)
                self.assertNotIn(
                    "Entered implementation mode",
                    [event.get("body") for event in self._events()],
                )
        self.assertEqual({label for label, _ in self.briefs}, set(self.PLANNING))

    def test_a_restart_during_the_implementation_does_not_try_the_poc_again(
        self,
    ) -> None:
        app = self.repos[1] / "app.py"
        fix = app.read_text(encoding="utf-8")

        def stop() -> None:
            app.write_text("half a fix\n", encoding="utf-8")
            raise SystemExit

        def finish() -> object:
            app.write_text(fix, encoding="utf-8")
            return output

        self._turn_on_security_mode()
        output = self.answers["repo-b"]
        self.answers["repo-b"] = stop
        with self.assertRaises(SystemExit):
            self._process()
        self.assertEqual(self._poc_phases(), ["before"])

        self.answers["repo-b"] = finish
        self._process()
        self.assertEqual(self._poc_phases(), ["before", "after"])
        self.assertEqual(self._events()[-1]["status"], "completed")

    def test_a_restart_calls_the_poc_plugin_for_a_phase_that_is_not_over(self) -> None:
        self._turn_on_security_mode()
        for module, stop_at, phases in (
            (poc_module, "call_security_poc", []),
            (assignment_module, "_run_implementation_stage", ["before"]),
            # The implementation is complete from here on.
            (assignment_module, "check_redgreen", ["before"]),
            (poc_module, "call_security_poc", []),
            (assignment_module, "check_disclosure", ["after"]),
            # The gates have passed from here on.
            (assignment_module, "run_commit_stage", ["after"]),
        ):
            with self.subTest(stop_at, phases=phases):
                self.poc_calls.clear()
                with (
                    patch.object(module, stop_at, side_effect=SystemExit),
                    self.assertRaises(SystemExit),
                ):
                    self._process()
                self.assertEqual(self._poc_phases(), phases)
        self.poc_calls.clear()
        self._process()
        self.assertEqual(self._poc_phases(), [])
        self.assertEqual(self._events()[-1]["status"], "completed")

    def test_the_gate_gets_the_workers_regression_tests_after_a_review_fix(
        self,
    ) -> None:
        def fix() -> RepoReviewFixOutput:
            (self.repos[0] / "app.py").write_text("new, fixed\n", encoding="utf-8")
            return RepoReviewFixOutput(summary="fixed")

        self._turn_on_security_mode()
        self.answers["repo-a/review-fix"] = fix
        self._process()
        self.assertEqual(self._events()[-1]["status"], "completed")
        impl_data = json.loads(self.implementation_json.read_text(encoding="utf-8"))
        repo = impl_data["repos"][0]
        self.assertEqual(repo["summary"], "fixed")
        self.assertEqual(
            {key: repo[key] for key in _REGRESSION_TEST_FIELDS}, _REGRESSION_TEST_FIELDS
        )

    def _trace(self) -> MagicMock:
        """Turn tracing on, with a mock in place of the Langfuse SDK."""
        sdk = MagicMock()
        for name, value in {
            "_ENABLED": True,
            "_langfuse": sdk,
            "_propagate_attributes": sdk.propagate_attributes,
        }.items():
            p = patch.object(tracing, name, value)
            p.start()
            self.addCleanup(p.stop)
        return sdk

    def _check_traces(self, *, with_text: list[str]) -> None:
        """Only these calls to the SDK, by span name, carry the task's text."""
        sdk = self._trace()
        self._process()
        for text in ("Do the thing", "details"):
            with self.subTest(text):
                self.assertEqual(
                    [
                        call.kwargs.get("name", call[0])
                        for call in sdk.mock_calls
                        if text in str(call)
                    ],
                    with_text,
                )
        self.assertEqual(
            sdk.propagate_attributes.call_args.kwargs["tags"], ["devbox", "task:ABC-1"]
        )

    def test_security_mode_keeps_the_task_text_out_of_the_traces(self) -> None:
        self._turn_on_security_mode()
        self._check_traces(with_text=[])

    def test_traces_carry_the_task_text_without_the_flag(self) -> None:
        self._check_traces(
            with_text=["propagate_attributes", "devbox/ABC-1", "agent-exec"]
        )

    def test_security_mode_names_only_the_type_of_a_failed_assignments_error(
        self,
    ) -> None:
        self._turn_on_security_mode()
        sdk = self._trace()
        self.answers["DeepAgents orientation"] = RuntimeError("Do the thing")
        with (
            contextlib.redirect_stderr(io.StringIO()) as stderr,
            self.assertRaises(SystemExit) as exited,
        ):
            self._process()

        root = sdk.start_as_current_observation.return_value.__enter__.return_value
        root.update.assert_called_once_with(
            output={"status": "errored", "error": "RuntimeError"}
        )
        self.assertIn(
            "daemon: assignment inbox-1 failed; exiting for retry: RuntimeError\n",
            stderr.getvalue(),
        )
        self.assertNotIn("Do the thing", stderr.getvalue())
        # Still a retry: the marked error, no completed event, the file kept.
        last = self._events()[-1]
        self.assertEqual((last["type"], last["body"]), ("agent_error", "RuntimeError"))
        self.assertIs(last[RETRYABLE_ASSIGNMENT_ERROR_EVENT_FIELD], True)
        self.assertEqual(exited.exception.code, 1)
        self.assertTrue((self.inbox / "inbox-1.json").exists())


class TestArchiveMoveFailureDoesNotCrashLoop(unittest.TestCase):
    """An FS error from the post-dispatch archive move must not escape."""

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self._tmp.name)
        self.inbox = self.dir / "inbox"
        self.inbox.mkdir()
        self.processed = self.inbox / ".processed"
        self.processed.mkdir()
        self.error = self.processed.parent / ".error"
        self.events_lock = self.dir / "events.lock"
        self.events = self.dir / "events.jsonl"
        self.state = DaemonState(
            events_file=self.events,
            events_lock=self.events_lock,
            processed_dir=self.processed,
            error_dir=self.error,
        )

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_archive_move_oserror_does_not_propagate(self) -> None:
        entry = {
            "id": "inbox-hb1",
            "kind": "assignment",
            "source": "linear",
            "payload": {
                "title": "t",
                "target_id": "sess-hb1",
                "task_key": "ABC-HB1",
            },
        }
        f = self.inbox / f"{entry['id']}.json"
        f.write_text(json.dumps(entry), encoding="utf-8")

        with (
            # Stub process_assignment to a no-op so the test reaches the `finally`
            # archive move cheaply, without a real agent run.
            patch.object(
                daemon_module, "process_assignment", lambda entry, state: None
            ),
            patch.object(
                daemon_module.shutil, "move", side_effect=OSError("disk gone")
            ),
        ):
            # Must NOT raise — a propagating OSError would crash run_daemon's
            # loop into CrashLoopBackOff.
            process_one_inbox_file(f, self.state)

    def test_run_daemon_loop_survives_unexpected_error(self) -> None:
        # A file that makes process_one_inbox_file itself raise must not kill
        # the poll loop. We make iterdir raise after one pass to exit the loop.
        inbox = self.dir / "inbox2"
        inbox.mkdir()
        (inbox / "x.json").write_text("{}", encoding="utf-8")
        events = self.dir / "events2.jsonl"
        lock = self.dir / "inbox2.lock"

        calls = {"n": 0}

        def fake_process(file: Path, state: DaemonState) -> None:
            calls["n"] += 1
            raise RuntimeError("boom in processing")

        def fake_sleep(_seconds: float) -> None:
            # Break the loop after the failing file has been seen once.
            if calls["n"] >= 1:
                raise KeyboardInterrupt

        with (
            patch.object(daemon_module, "process_one_inbox_file", fake_process),
            patch.object(daemon_module, "setup_git_signing"),
            patch.object(daemon_module.time, "sleep", fake_sleep),
            self.assertRaises(KeyboardInterrupt),
        ):
            run_daemon(inbox_dir=inbox, events_file=events, lock_file=lock)
        # The loop reached the sleep-after-failure path instead of crashing out
        # with RuntimeError.
        self.assertGreaterEqual(calls["n"], 1)


class TestNonObjectJsonLineTolerated(unittest.TestCase):
    """Valid-but-non-object JSON lines must not raise AttributeError."""

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self._tmp.name)
        self.events = self.dir / "events.jsonl"
        self.processed = self.dir / ".processed"
        self.processed.mkdir()
        self.error = self.processed.parent / ".error"
        self.events_lock = self.dir / "events.lock"

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_has_event_for_tolerates_non_object_json(self) -> None:
        self.events.write_text(
            '42\n{"inbox_id": "i", "type": "completed"}\nnull\n',
            encoding="utf-8",
        )
        state = DaemonState(
            events_file=self.events,
            events_lock=self.events_lock,
            processed_dir=self.processed,
            error_dir=self.error,
        )
        self.assertTrue(state.has_event_for(inbox_id="i", type_="completed"))
        self.assertFalse(state.has_event_for(inbox_id="missing", type_="completed"))


class TestAppendAfterTornLine(unittest.TestCase):
    """Appending after a torn last line must keep the file parseable."""

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self._tmp.name)
        self.events = self.dir / "events.jsonl"
        self.processed = self.dir / ".processed"
        self.processed.mkdir()
        self.error = self.processed.parent / ".error"
        self.events_lock = self.dir / "events.lock"

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_append_after_torn_line_does_not_fuse(self) -> None:
        # Simulate a crash leaving a torn last line with no trailing newline.
        self.events.write_text(
            '{"seq": 1, "type": "a"}\n{"seq": 2, "ty', encoding="utf-8"
        )
        state = DaemonState(
            events_file=self.events,
            events_lock=self.events_lock,
            processed_dir=self.processed,
            error_dir=self.error,
        )
        state.append_event({"type": "agent_action", "inbox_id": "x"})

        lines = self.events.read_text(encoding="utf-8").splitlines()
        # The torn fragment stays its own line; the new event is isolated and
        # fully parseable (not fused onto the fragment).
        self.assertEqual(lines[-2], '{"seq": 2, "ty')
        new_event = json.loads(lines[-1])
        self.assertEqual(new_event["type"], "agent_action")
        self.assertEqual(new_event["inbox_id"], "x")
        # Every non-torn line remains parseable.
        parseable = 0
        for line in lines:
            try:
                json.loads(line)
                parseable += 1
            except json.JSONDecodeError:
                pass
        self.assertEqual(parseable, 2)  # line 1 + the new event

    def test_append_to_clean_file_does_not_add_blank_line(self) -> None:
        self.events.write_text('{"seq": 1, "type": "a"}\n', encoding="utf-8")
        state = DaemonState(
            events_file=self.events,
            events_lock=self.events_lock,
            processed_dir=self.processed,
            error_dir=self.error,
        )
        state.append_event({"type": "b", "inbox_id": "x"})
        lines = self.events.read_text(encoding="utf-8").splitlines()
        # No spurious blank line inserted when the file already ended in \n.
        self.assertEqual(len(lines), 2)
        self.assertEqual(json.loads(lines[1])["type"], "b")


class TestInterruptedRoundResumes(unittest.TestCase):
    """Re-delivery after a mid-pipeline crash resumes the pipeline.

    TestAssignmentResumeOnRestart (below) covers the resume scenarios in
    detail; this class keeps a high-level integration check that verifies the
    old 'pr_opened already exists → do not double-emit' guard also works
    correctly through process_one_inbox_file.
    """

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self._tmp.name)
        self.inbox = self.dir / "inbox"
        self.inbox.mkdir()
        self.processed = self.inbox / ".processed"
        self.processed.mkdir()
        self.error = self.processed.parent / ".error"
        self.events_lock = self.dir / "events.lock"
        self.events = self.dir / "events.jsonl"
        self.state = DaemonState(
            events_file=self.events,
            events_lock=self.events_lock,
            processed_dir=self.processed,
            error_dir=self.error,
        )

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _events(self) -> list[dict]:
        if not self.events.exists():
            return []
        return [
            json.loads(line)
            for line in self.events.read_text(encoding="utf-8").splitlines()
            if line.strip()
        ]

    def test_partial_run_redelivery_resumes_and_does_not_double_pr(self) -> None:
        entry = {
            "id": "inbox-hb4b",
            "kind": "assignment",
            "source": "linear",
            "payload": {
                "title": "Task",
                "task_key": "ABC-9",
                "target_id": "sess-9",
            },
        }
        f = self.inbox / f"{entry['id']}.json"
        f.write_text(json.dumps(entry), encoding="utf-8")

        # Simulate a prior interrupted round: a pr_opened event already exists
        # for this inbox_id, but NO completed (the daemon crashed
        # between the two). The inbox file was never archived.
        self.state.append_event({
            "type": "pr_opened",
            "inbox_id": "inbox-hb4b",
            "repo": "repo-a",
            "pr_url": "https://example/pr/1",
            "branch": "devbox/ABC-9-x",
            "commit_sha": "abc",
        })

        plan_data = {"repos": [{"name": "repo-a", "path": "/tmp/repo-a"}]}
        impl_data = {"repos": []}
        commit_repos = [
            {
                "name": "repo-a",
                "pr_url": "https://example/pr/1",
                "pr_status": "opened",
                "branch": "devbox/ABC-9-x",
                "commit_sha": "abc",
            }
        ]
        plan_md = self.dir / "plan.md"
        plan_md.write_text("# Plan")
        plan_json = self.dir / "plan.json"
        impl_json = self.dir / "implementation.json"
        review_json = self.dir / "review.json"
        distillation_json = self.dir / "distillation.json"

        with (
            patch.object(assignment_module, "setup_workspace"),
            patch.object(
                assignment_module, "_run_planning_stage", return_value=plan_data
            ),
            patch.object(
                assignment_module, "_run_implementation_stage", return_value=impl_data
            ),
            patch.object(
                assignment_module, "run_self_review_loop", return_value=({}, impl_data)
            ),
            patch.object(assignment_module, "run_distillation_stage"),
            patch.object(
                assignment_module,
                "run_commit_stage",
                return_value=("completed", commit_repos),
            ),
            patch.object(assignment_module, "PLAN_MD", plan_md),
            patch.object(assignment_module, "PLAN_JSON", plan_json),
            patch.object(assignment_module, "IMPLEMENTATION_JSON", impl_json),
            patch.object(assignment_module, "REVIEW_JSON", review_json),
            patch.object(assignment_module, "DISTILLATION_JSON", distillation_json),
        ):
            process_one_inbox_file(f, self.state)

        events = self._events()
        # Exactly one pr_opened (the original, not re-emitted), one completed.
        self.assertEqual(sum(1 for e in events if e["type"] == "pr_opened"), 1)
        completed = [e for e in events if e["type"] == "completed"]
        self.assertEqual(len(completed), 1)
        self.assertEqual(completed[0]["status"], "completed")
        # No agent_error from the old fail-on-interrupt path.
        self.assertEqual(sum(1 for e in events if e["type"] == "agent_error"), 0)
        # File archived so the loop moves on.
        self.assertFalse(f.exists())
        self.assertTrue((self.processed / f.name).exists())


class TestStartupSigningFailureDoesNotCrashDaemon(unittest.TestCase):
    """A raising startup setup_git_signing must not crash run_daemon.

    Even with required=False, setup_git_signing can raise (partial signing env
    vars, missing/empty key file, a failing gpg/git subprocess). An unguarded
    raise escapes run_daemon -> the process exits -> CrashLoopBackOff. The
    startup call must be best-effort: log + swallow, then enter the poll loop.
    """

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self._tmp.name)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_run_daemon_enters_loop_when_startup_signing_raises(self) -> None:
        inbox = self.dir / "inbox"
        events = self.dir / "events.jsonl"
        lock = self.dir / "inbox.lock"

        entered_loop = {"yes": False}

        def fake_sleep(_seconds: float) -> None:
            # First sleep call means the empty-inbox poll loop was reached —
            # i.e. setup_git_signing raised but run_daemon did not crash out.
            entered_loop["yes"] = True
            raise KeyboardInterrupt

        with (
            patch.object(
                daemon_module,
                "setup_git_signing",
                side_effect=RuntimeError("partial signing env vars"),
            ),
            patch.object(daemon_module, "_maybe_init_checkpointer"),
            patch.object(daemon_module, "_maybe_configure_deepagents_logging"),
            patch.object(daemon_module.time, "sleep", fake_sleep),
            self.assertRaises(KeyboardInterrupt),
        ):
            run_daemon(inbox_dir=inbox, events_file=events, lock_file=lock)

        self.assertTrue(
            entered_loop["yes"],
            "run_daemon must reach its poll loop even when startup "
            "setup_git_signing raises",
        )


class TestPollIntervalConfig(unittest.TestCase):
    """HARNESS_POLL_INTERVAL_SECONDS override + fallback behavior."""

    def _interval(self, value: str | None) -> float:
        with patch.dict(os.environ, {}, clear=False):
            if value is None:
                os.environ.pop("HARNESS_POLL_INTERVAL_SECONDS", None)
            else:
                os.environ["HARNESS_POLL_INTERVAL_SECONDS"] = value
            return daemon_module._poll_interval_seconds()

    def test_unset_uses_default(self) -> None:
        self.assertEqual(self._interval(None), 1.0)

    def test_valid_override(self) -> None:
        self.assertEqual(self._interval("0.25"), 0.25)
        self.assertEqual(self._interval("5"), 5.0)

    def test_unparseable_falls_back(self) -> None:
        self.assertEqual(self._interval("fast"), 1.0)
        self.assertEqual(self._interval(""), 1.0)

    def test_non_positive_falls_back(self) -> None:
        self.assertEqual(self._interval("0"), 1.0)
        self.assertEqual(self._interval("-3"), 1.0)


class TestFormatCompletionBody(unittest.TestCase):
    """_format_completion_body builds the user-facing completion message."""

    def _format(self, summary_repos, plan_data, impl_data, status, review_data=None):
        return assignment_module._format_completion_body(
            summary_repos, plan_data, impl_data, review_data or {}, status
        )

    def test_completed_recap_before_pr_list(self) -> None:
        body = self._format(
            [
                {
                    "name": "repo-a",
                    "pr_url": "https://github.com/o/repo-a/pull/1",
                    "pr_status": "opened",
                }
            ],
            {"repos": [{"name": "repo-a", "goal": "add retry"}]},
            {"repos": [{"name": "repo-a", "summary": "backoff added"}]},
            "completed",
        )
        self.assertIn("Task completed", body)
        # Recap section.
        self.assertIn("_Planned:_ add retry", body)
        self.assertIn("_Done:_ backoff added", body)
        # PR list section.
        self.assertIn("Pull requests", body)
        self.assertIn("https://github.com/o/repo-a/pull/1", body)
        # Recap must appear before the Pull requests section.
        self.assertLess(body.index("_Planned:_"), body.index("Pull requests"))

    def test_partial_failure(self) -> None:
        body = self._format(
            [
                {
                    "name": "repo-ok",
                    "pr_url": "https://github.com/o/repo-ok/pull/1",
                    "pr_status": "opened",
                },
                {
                    "name": "repo-bad",
                    "pr_url": None,
                    "pr_status": "push_failed",
                },
            ],
            {"repos": [{"name": "repo-ok", "goal": "planned ok"}]},
            {"repos": [{"name": "repo-ok", "summary": "did ok"}]},
            "partial_failure",
        )
        self.assertIn("partially completed", body)
        # Recap of the opened repo.
        self.assertIn("_Planned:_ planned ok", body)
        self.assertIn("_Done:_ did ok", body)
        # Failed section.
        self.assertIn("Failed:", body)
        self.assertIn("repo-bad (push failed)", body)
        # PR list of the opened repo.
        self.assertIn("Pull requests", body)
        self.assertIn("https://github.com/o/repo-ok/pull/1", body)

    def test_completed_no_opened_repos(self) -> None:
        body = self._format([], {"repos": []}, {"repos": []}, "completed")
        self.assertIn("No pull requests were opened.", body)

    def test_failed_renders_failure_not_success(self) -> None:
        # status='failed' (every repo failed to open a PR) must NOT render the
        # ✅ completed message — it is a failure, surfaced via agent_error.
        body = self._format(
            [
                {"name": "repo-a", "pr_url": None, "pr_status": "push_failed"},
                {"name": "repo-b", "pr_url": None, "pr_status": "pr_failed"},
            ],
            {"repos": [{"name": "repo-a", "goal": "g"}]},
            {"repos": []},
            "failed",
        )
        self.assertIn("Task failed", body)
        self.assertNotIn("Task completed", body)
        self.assertNotIn("✅", body)
        self.assertIn("Failed:", body)
        self.assertIn("repo-a (push failed)", body)
        self.assertIn("repo-b (pr failed)", body)

    def test_failed_does_not_list_no_changes_as_failed(self) -> None:
        body = self._format(
            [
                {"name": "repo-a", "pr_url": None, "pr_status": "no_changes"},
                {"name": "repo-b", "pr_url": None, "pr_status": "push_failed"},
            ],
            {"repos": []},
            {"repos": []},
            "failed",
        )
        self.assertIn("Task failed", body)
        self.assertIn("repo-b (push failed)", body)
        self.assertNotIn("repo-a (no changes)", body)

    def test_not_pushed_repo_is_marked_and_not_listed_as_failed(self) -> None:
        body = self._format(
            [
                {"name": "repo-a", "pr_url": None, "pr_status": "not_pushed"},
                {"name": "repo-b", "pr_url": None, "pr_status": "push_failed"},
            ],
            {"repos": []},
            {"repos": []},
            "partial_failure",
        )
        self.assertIn("Failed:\n\n- repo-b (push failed)\n\n", body)
        self.assertIn("\n\nNot pushed:\n\n- repo-a", body)

    def test_repo_without_summary_dropped_from_recap(self) -> None:
        body = self._format(
            [
                {
                    "name": "repo-a",
                    "pr_url": "https://github.com/o/repo-a/pull/9",
                    "pr_status": "opened",
                }
            ],
            {"repos": []},
            {"repos": []},
            "completed",
        )
        self.assertIn("Task completed", body)
        # No recap lines.
        self.assertNotIn("_Planned:_", body)
        self.assertNotIn("_Done:_", body)
        # Still in the PR list.
        self.assertIn("Pull requests", body)
        self.assertIn("https://github.com/o/repo-a/pull/9", body)

    def _format_in_security_mode(
        self, findings: list[dict], status: str = "completed", done: str = "did a"
    ) -> str:
        """The message for repo-a and repo-b."""
        pr_statuses = {
            "completed": ("not_pushed", "no_changes"),
            "partial_failure": ("not_pushed", "push_failed"),
            "failed": ("push_failed", "pr_failed"),
        }[status]
        repos = [
            {"name": name, "pr_url": None, "pr_status": pr_status}
            for name, pr_status in zip(("repo-a", "repo-b"), pr_statuses, strict=True)
        ]
        plan = {"repos": [{"name": "repo-a", "goal": "plan a"}]}
        impl = {
            "repos": [
                {"name": "repo-a", "summary": done},
                {"name": "repo-b", "summary": "did b"},
            ]
        }
        with patch.dict(os.environ, {"HARNESS_EXP_SECURITY": "true"}):
            return self._format(repos, plan, impl, status, _review_data(findings))

    def test_security_mode_lists_every_repo_with_its_findings(self) -> None:
        for status in ("completed", "partial_failure", "failed"):
            with self.subTest(status):
                body = self._format_in_security_mode(_UNRESOLVED, status)
                self.assertIn(
                    "\n\n**repo-a**\n- _Planned:_ plan a\n- _Done:_ did a\n"
                    f"{_UNRESOLVED_LINES}\n\n**repo-b**\n- _Done:_ did b\n\n",
                    body,
                )

    def test_security_mode_with_the_review_turned_off(self) -> None:
        # _review_data([]) is what run_self_review_loop returns then.
        self.assertEqual(
            self._format_in_security_mode([]),
            "✅ **Task completed.** No pull requests were opened.\n\n"
            "**repo-a**\n- _Planned:_ plan a\n- _Done:_ did a\n\n"
            "**repo-b**\n- _Done:_ did b\n\nNot pushed:\n\n- repo-a",
        )

    def test_security_mode_keeps_a_repo_without_a_summary(self) -> None:
        body = self._format_in_security_mode([], done="")
        self.assertIn(
            "**repo-a**\n- _Planned:_ plan a\n- _Done:_ (no summary)\n\n", body
        )

    def test_security_mode_closes_agent_text_before_the_findings(self) -> None:
        for done, closed in (
            ("see\n```\ncode", "see\n  ```\n  code\n  ```"),
            ("see\n<!-- x", "see\n  <!-- x\n  -->"),
        ):
            with self.subTest(done):
                body = self._format_in_security_mode(_UNRESOLVED, done=done)
                self.assertIn(f"- _Done:_ {closed}\n{_UNRESOLVED_LINES}", body)


class TestRunCommitStageNoOpClassification(unittest.TestCase):
    def test_no_working_tree_change_is_not_a_failure(self) -> None:
        impl = {"repos": [{"name": "repo-a"}]}
        with (
            patch.object(
                assignment_module,
                "_commit_and_open_pr",
                side_effect=assignment_module.CommitPublishError(
                    "No working tree changes in /tmp/repo-a",
                    branch="devbox/repo-a",
                ),
            ),
        ):
            status, repos = assignment_module.run_commit_stage(None, "inbox-x", impl)

        self.assertEqual(status, "completed")
        self.assertEqual(
            repos,
            [
                {
                    "name": "repo-a",
                    "pr_url": None,
                    "pr_status": "no_changes",
                    "branch": "devbox/repo-a",
                    "commit_sha": None,
                }
            ],
        )

    def test_real_publish_failure_stays_failed(self) -> None:
        impl = {"repos": [{"name": "repo-a"}]}
        with (
            patch.object(
                assignment_module,
                "_commit_and_open_pr",
                side_effect=assignment_module.CommitPublishError(
                    "git push failed for /tmp/repo-a: auth denied",
                    branch="devbox/repo-a",
                ),
            ),
        ):
            status, repos = assignment_module.run_commit_stage(None, "inbox-x", impl)

        self.assertEqual(status, "failed")
        self.assertEqual(repos[0]["pr_status"], "push_failed")

    def test_legacy_ready_to_commit_false_still_publishes(self) -> None:
        impl = {"repos": [{"name": "repo-a", "ready_to_commit": False}]}
        with (
            patch.object(
                assignment_module,
                "_commit_and_open_pr",
                return_value={
                    "pr_url": "https://github.com/o/repo-a/pull/1",
                    "branch": "devbox/repo-a",
                    "commit_sha": "abc123",
                },
            ) as commit,
        ):
            status, repos = assignment_module.run_commit_stage(None, "inbox-x", impl)

        commit.assert_called_once()
        self.assertEqual(status, "completed")
        self.assertEqual(repos[0]["pr_status"], "opened")


class TestSyncTargetReposBeforeEdit(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.workspace = Path(self._tmp.name)
        self.repo_a = self.workspace / "repo-a"
        self.repo_b = self.workspace / "repo-b"
        for repo in (self.repo_a, self.repo_b):
            (repo / ".git").mkdir(parents=True)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_sync_failure_does_not_raise(self) -> None:
        def fake_parse(path: Path) -> tuple[str, str]:
            if path == self.repo_a:
                return ("acme", "widgets")
            if path == self.repo_b:
                return ("acme", "other-repo")
            raise RuntimeError("unexpected repo")

        with (
            patch.object(git_module, "WORKSPACE", self.workspace),
            patch.object(
                git_module,
                "parse_owner_repo_from_git_remote",
                side_effect=fake_parse,
            ),
            patch.object(
                git_module,
                "sync_current_branch_from_origin",
                side_effect=[RuntimeError("pull failed"), None],
            ) as sync_repo,
            patch("builtins.print") as mocked_print,
        ):
            git_module.sync_target_repos_before_edit([
                "acme/widgets",
                "other-repo",
            ])

        self.assertEqual(sync_repo.call_count, 2)
        mocked_print.assert_called_once()
        self.assertIn("sync failed", mocked_print.call_args.args[0])

    def test_no_matched_repo_still_raises(self) -> None:
        with (
            patch.object(git_module, "WORKSPACE", self.workspace),
            patch.object(
                git_module,
                "parse_owner_repo_from_git_remote",
                return_value=("acme", "unrelated"),
            ),
            self.assertRaises(RuntimeError),
        ):
            git_module.sync_target_repos_before_edit(["widgets"])


class TestFinalizeCommentRoundNoPublish(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self._tmp.name)
        self.events = self.dir / "events.jsonl"
        self.processed = self.dir / ".processed"
        self.processed.mkdir()
        self.error = self.dir / ".error"
        self.events_lock = self.dir / "events.lock"


class TestCiResultDispatch(unittest.TestCase):
    """ci_result inbox kind is dispatched to process_ci_result."""

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self._tmp.name)
        self.inbox = self.dir / "inbox"
        self.inbox.mkdir()
        self.processed = self.inbox / ".processed"
        self.processed.mkdir()
        self.error = self.inbox / ".error"
        self.error.mkdir()
        self.events_lock = self.dir / "events.lock"
        self.events = self.dir / "events.jsonl"
        self.state = DaemonState(
            events_file=self.events,
            events_lock=self.events_lock,
            processed_dir=self.processed,
            error_dir=self.error,
        )

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _write_inbox(self, entry: dict) -> Path:
        f = self.inbox / f"{entry['id']}.json"
        f.write_text(json.dumps(entry), encoding="utf-8")
        return f

    def _events(self) -> list[dict]:
        if not self.events.exists():
            return []
        return [
            json.loads(line)
            for line in self.events.read_text(encoding="utf-8").splitlines()
            if line.strip()
        ]

    def test_finalize_only_backfills_and_completes(self) -> None:
        common_module.fill_missed_replies_and_complete_round(
            self.state,
            "inbox-1",
            ordered_target_ids=["t1"],
        )

        events = self._events()
        self.assertEqual(events[-2]["type"], "agent_response")
        self.assertIn("didn't post a reply", events[-2]["body"])
        self.assertEqual(events[-1]["type"], "completed")

    def test_ci_result_dispatches_to_handler(self) -> None:
        entry = {
            "id": "inbox-ci-d1",
            "kind": "ci_result",
            "source": "github",
            "payload": {
                "target_id": "tgt-ci-d1",
                "workflow_name": "CI",
                "run_url": "https://github.com/owner/repo/actions/runs/99",
                "conclusion": "failure",
            },
        }
        f = self._write_inbox(entry)

        with patch(
            "harness.daemon.process_ci_result",
            lambda entry, state: state.append_event({
                "type": "completed",
                "inbox_id": entry["id"],
            }),
        ):
            process_one_inbox_file(f, self.state)

        events = self._events()
        self.assertEqual(len(events), 1)
        self.assertEqual(events[0]["type"], "completed")
        self.assertFalse(f.exists())
        self.assertTrue((self.processed / f.name).exists())

    def test_ci_result_round_failure_emits_agent_error(self) -> None:
        entry = {
            "id": "inbox-ci-d2",
            "kind": "ci_result",
            "source": "github",
            "payload": {
                "target_id": "tgt-ci-d2",
                "workflow_name": "CI",
                "run_url": "https://github.com/owner/repo/actions/runs/99",
                "conclusion": "failure",
            },
        }
        f = self._write_inbox(entry)

        with patch(
            "harness.daemon.process_ci_result",
            side_effect=RuntimeError("ci handler blew up"),
        ):
            process_one_inbox_file(f, self.state)

        events = self._events()
        self.assertEqual(events[-2]["type"], "agent_error")
        self.assertEqual(events[-2]["target_id"], "tgt-ci-d2")
        self.assertIn("ci handler blew up", events[-2]["body"])
        self.assertEqual(events[-1]["type"], "completed")
        self.assertFalse(f.exists())
        self.assertTrue((self.error / f.name).exists())


class TestOpenedRepoNames(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self._tmp.name)
        self.state = DaemonState(
            events_file=self.dir / "events.jsonl",
            events_lock=self.dir / "events.lock",
            processed_dir=self.dir / "p",
            error_dir=self.dir / "e",
        )

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_collects_pr_opened_repo_names_for_inbox(self) -> None:
        self.state.append_event({"type": "pr_opened", "inbox_id": "i1", "repo": "a"})
        self.state.append_event({"type": "pr_opened", "inbox_id": "i1", "repo": "b"})
        self.state.append_event({"type": "pr_opened", "inbox_id": "i2", "repo": "c"})
        self.assertEqual(self.state.opened_repo_names(inbox_id="i1"), {"a", "b"})

    def test_empty_when_no_events(self) -> None:
        self.assertEqual(self.state.opened_repo_names(inbox_id="i1"), set())


class TestStageDriverSelfSkip(unittest.TestCase):
    # Minimal plan fixture that satisfies validate_plan.
    _PLAN_DATA: ClassVar[dict] = {
        "stage": "planning",
        "run_id": "run-1",
        "task": "task",
        "status": "completed",
        "repos": [],
        "planning_notes": "",
        "generated_at": "2026-01-01T00:00:00Z",
        "task_key": "ABC-1",
    }

    # Minimal implementation fixture that satisfies validate_implementation.
    _IMPL_DATA: ClassVar[dict] = {
        "stage": "implementation",
        "run_id": "run-1",
        "task": "task",
        "status": "completed",
        "repos": [],
        "generated_at": "2026-01-01T00:00:00Z",
        "task_key": "ABC-1",
    }

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self._tmp.name)
        self.plan = self.dir / "plan.json"
        self.impl = self.dir / "implementation.json"
        self.review = self.dir / "review.json"
        self.distillation = self.dir / "distillation.json"

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _planning_model(self, **updates):
        from harness.schemas import Plan

        return Plan.model_validate({**self._PLAN_DATA, **updates})

    def test_planning_skips_when_plan_json_present(self) -> None:
        plan_data = self._PLAN_DATA.copy()
        plan_data["inbox_id"] = "inbox-1"
        self.plan.write_text(json.dumps(plan_data), encoding="utf-8")
        with (
            patch.object(assignment_module, "PLAN_JSON", self.plan),
            patch("harness.planning.run_planning") as run_planning,
        ):
            out = assignment_module._run_planning_stage(
                "task",
                "ABC-1",
                "run-1",
                "inbox-1",
                events=None,
            )
        run_planning.assert_not_called()
        self.assertEqual(out, plan_data)

    def test_planning_runs_when_plan_json_absent(self) -> None:
        plan = self._planning_model(planning_notes="deepagents plan")
        with (
            patch.object(assignment_module, "PLAN_JSON", self.plan),
            patch.object(assignment_module, "PLAN_MD", self.dir / "plan.md"),
            patch("harness.planning.run_planning", return_value=plan) as run_planning,
            patch.object(
                assignment_module,
                "timed_stage",
                wraps=assignment_module.timed_stage,
            ) as timed_stage,
        ):
            out = assignment_module._run_planning_stage(
                "task",
                "ABC-1",
                "run-1",
                "inbox-da",
                events=None,
            )

        run_planning.assert_called_once_with(
            task="task",
            task_key="ABC-1",
            run_id="run-1",
            events=None,
            plugin_prompt=None,
            orientation_plugin_prompt=None,
        )
        timed_stage.assert_called_once_with(
            assignment_module.Stage.PLANNING, run_id="run-1", task_key="ABC-1"
        )
        self.assertEqual(out["inbox_id"], "inbox-da")
        on_disk = json.loads(self.plan.read_text(encoding="utf-8"))
        self.assertEqual(on_disk["inbox_id"], "inbox-da")
        self.assertIn(
            "deepagents plan", (self.dir / "plan.md").read_text(encoding="utf-8")
        )

    def test_planning_stamps_inbox_id_on_fresh_run(self) -> None:
        plan = self._planning_model()

        with (
            patch.object(assignment_module, "PLAN_JSON", self.plan),
            patch.object(assignment_module, "PLAN_MD", self.dir / "plan.md"),
            patch("harness.planning.run_planning", return_value=plan),
        ):
            assignment_module._run_planning_stage(
                "task",
                "ABC-1",
                "run-1",
                "inbox-42",
                events=None,
            )
        on_disk = json.loads(self.plan.read_text(encoding="utf-8"))
        self.assertEqual(on_disk["inbox_id"], "inbox-42")

    def test_planning_runs_fresh_on_inbox_id_mismatch(self) -> None:
        old_plan_data = self._PLAN_DATA.copy()
        old_plan_data["inbox_id"] = "inbox-old"
        self.plan.write_text(json.dumps(old_plan_data), encoding="utf-8")
        self.impl.write_text("stale implementation", encoding="utf-8")
        self.review.write_text("stale review", encoding="utf-8")
        self.distillation.write_text("stale distillation", encoding="utf-8")

        plan = self._planning_model()

        buf = io.StringIO()
        with (
            patch.object(assignment_module, "PLAN_JSON", self.plan),
            patch.object(assignment_module, "PLAN_MD", self.dir / "plan.md"),
            patch.object(assignment_module, "IMPLEMENTATION_JSON", self.impl),
            patch.object(assignment_module, "REVIEW_JSON", self.review),
            patch.object(assignment_module, "DISTILLATION_JSON", self.distillation),
            patch("harness.planning.run_planning", return_value=plan) as run_planning,
            contextlib.redirect_stderr(buf),
        ):
            out = assignment_module._run_planning_stage(
                "task",
                "ABC-1",
                "run-1",
                "inbox-new",
                events=None,
            )
        run_planning.assert_called_once()
        self.assertEqual(out["inbox_id"], "inbox-new")
        self.assertEqual(
            {k: v for k, v in out.items() if k != "inbox_id"}, self._PLAN_DATA
        )
        captured = buf.getvalue()
        self.assertIn("ignoring stale plan.json", captured)
        self.assertIn("inbox-old", captured)
        self.assertIn("inbox-new", captured)
        self.assertFalse(self.impl.exists())
        self.assertFalse(self.review.exists())
        self.assertFalse(self.distillation.exists())

    def test_planning_reruns_when_unstamped(self) -> None:
        plan_data = self._PLAN_DATA.copy()  # no inbox_id key
        self.plan.write_text(json.dumps(plan_data), encoding="utf-8")

        plan = self._planning_model()

        buf = io.StringIO()
        with (
            patch.object(assignment_module, "PLAN_JSON", self.plan),
            patch.object(assignment_module, "PLAN_MD", self.dir / "plan.md"),
            patch.object(assignment_module, "IMPLEMENTATION_JSON", self.impl),
            patch.object(assignment_module, "REVIEW_JSON", self.review),
            patch.object(assignment_module, "DISTILLATION_JSON", self.distillation),
            patch("harness.planning.run_planning", return_value=plan) as run_planning,
            contextlib.redirect_stderr(buf),
        ):
            out = assignment_module._run_planning_stage(
                "task",
                "ABC-1",
                "run-1",
                "inbox-new",
                events=None,
            )
        run_planning.assert_called_once()
        self.assertEqual(out["inbox_id"], "inbox-new")
        self.assertIn("ignoring stale plan.json", buf.getvalue())

    def test_implementation_stamps_inbox_id_on_fresh_run(self) -> None:
        impl_data = self._IMPL_DATA.copy()

        def fake_stage(*a, **k):
            self.impl.write_text(json.dumps(impl_data), encoding="utf-8")

        with (
            patch.object(assignment_module, "IMPLEMENTATION_JSON", self.impl),
            patch("harness.implementation.run_implementation", side_effect=fake_stage),
        ):
            assignment_module._run_implementation_stage(
                "ABC-1",
                "run-1",
                "inbox-42",
                self._PLAN_DATA.copy(),
                events=None,
            )
        on_disk = json.loads(self.impl.read_text(encoding="utf-8"))
        self.assertEqual(on_disk["inbox_id"], "inbox-42")

    def test_unstamped_implementation_runs_fresh_and_keeps_the_workers_output(
        self,
    ) -> None:
        self.impl.write_text(json.dumps(self._IMPL_DATA.copy()), encoding="utf-8")

        def fake_stage(*a, **k):
            self.impl.write_text(json.dumps(self._IMPL_DATA.copy()), encoding="utf-8")

        with (
            patch.object(assignment_module, "IMPLEMENTATION_JSON", self.impl),
            patch(
                "harness.implementation.run_implementation", side_effect=fake_stage
            ) as run_impl,
        ):
            out = assignment_module._run_implementation_stage(
                "ABC-1",
                "run-1",
                "inbox-42",
                self._PLAN_DATA.copy(),
                events=None,
            )

        run_impl.assert_called_once()
        self.assertEqual(run_impl.call_args.kwargs["inbox_id"], "inbox-42")
        self.assertEqual(run_impl.call_args.kwargs["plan"].run_id, "run-1")
        # The workers' implementation.json is final: no coordinator pass runs
        # after them, so the stage only stamps the inbox id.
        expected = {**self._IMPL_DATA, "inbox_id": "inbox-42"}
        self.assertEqual(out, expected)
        self.assertEqual(json.loads(self.impl.read_text(encoding="utf-8")), expected)

    def test_implementation_runs_fresh_on_inbox_id_mismatch(self) -> None:
        old_impl_data = self._IMPL_DATA.copy()
        old_impl_data["inbox_id"] = "inbox-old"
        self.impl.write_text(json.dumps(old_impl_data), encoding="utf-8")
        self.review.write_text("stale review", encoding="utf-8")
        self.distillation.write_text("stale distillation", encoding="utf-8")

        new_impl_data = self._IMPL_DATA.copy()

        def fake_stage(*a, **k):
            self.impl.write_text(json.dumps(new_impl_data), encoding="utf-8")

        buf = io.StringIO()
        with (
            patch.object(assignment_module, "IMPLEMENTATION_JSON", self.impl),
            patch.object(assignment_module, "REVIEW_JSON", self.review),
            patch.object(assignment_module, "DISTILLATION_JSON", self.distillation),
            patch(
                "harness.implementation.run_implementation", side_effect=fake_stage
            ) as run_impl,
            contextlib.redirect_stderr(buf),
        ):
            out = assignment_module._run_implementation_stage(
                "ABC-1",
                "run-1",
                "inbox-new",
                self._PLAN_DATA.copy(),
                events=None,
            )
        run_impl.assert_called_once()
        self.assertEqual(out["inbox_id"], "inbox-new")
        self.assertEqual(
            {k: v for k, v in out.items() if k != "inbox_id"}, self._IMPL_DATA
        )
        captured = buf.getvalue()
        self.assertIn("ignoring stale implementation.json", captured)
        self.assertIn("inbox-old", captured)
        self.assertIn("inbox-new", captured)
        self.assertFalse(self.review.exists())
        self.assertFalse(self.distillation.exists())


class TestAssignmentResumeOnRestart(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self._tmp.name)
        self.inbox = self.dir / "inbox"
        self.inbox.mkdir()
        self.processed = self.inbox / ".processed"
        self.processed.mkdir()
        self.error = self.inbox / ".error"
        self.events = self.dir / "events.jsonl"
        self.state = DaemonState(
            events_file=self.events,
            events_lock=self.dir / "events.lock",
            processed_dir=self.processed,
            error_dir=self.error,
        )

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _entry(self) -> dict:
        return {
            "id": "inbox-1",
            "kind": "assignment",
            "source": "linear",
            "payload": {
                "title": "T",
                "description": "d",
                "task_key": "ABC-1",
                "target_id": "sess-1",
            },
        }

    def _events(self) -> list[dict]:
        if not self.events.exists():
            return []
        return [
            json.loads(l) for l in self.events.read_text().splitlines() if l.strip()
        ]

    def test_interrupted_round_resumes_and_completes(self) -> None:
        # A prior attempt emitted progress and a retryable daemon error, but no
        # `completed`. The eventual terminal success response must still post.
        self.state.append_event({
            "type": "agent_action",
            "inbox_id": "inbox-1",
            "target_id": "sess-1",
            "body": "Entered planning mode",
        })
        self.state.append_event({
            "type": "agent_error",
            "inbox_id": "inbox-1",
            "target_id": "sess-1",
            "body": "RuntimeError: transient model outage",
            RETRYABLE_ASSIGNMENT_ERROR_EVENT_FIELD: True,
        })
        f = self.inbox / "inbox-1.json"
        f.write_text(json.dumps(self._entry()))

        plan_data = {"repos": [{"name": "r", "path": "/tmp/r"}]}
        impl_data = {"repos": []}
        commit_repos = [
            {
                "name": "r",
                "pr_url": "https://e/pr/1",
                "pr_status": "opened",
                "branch": "b",
                "commit_sha": "s",
            }
        ]
        plan_md = self.dir / "plan.md"
        plan_md.write_text("# Plan")
        plan_json = self.dir / "plan.json"
        impl_json = self.dir / "implementation.json"
        review_json = self.dir / "review.json"
        distillation_json = self.dir / "distillation.json"

        with (
            patch.object(assignment_module, "setup_workspace"),
            patch.object(
                assignment_module, "_run_planning_stage", return_value=plan_data
            ),
            patch.object(
                assignment_module, "_run_implementation_stage", return_value=impl_data
            ),
            patch.object(
                assignment_module, "run_self_review_loop", return_value=({}, impl_data)
            ),
            patch.object(assignment_module, "run_distillation_stage"),
            patch.object(
                assignment_module,
                "run_commit_stage",
                return_value=("completed", commit_repos),
            ),
            patch.object(assignment_module, "PLAN_MD", plan_md),
            patch.object(assignment_module, "PLAN_JSON", plan_json),
            patch.object(assignment_module, "IMPLEMENTATION_JSON", impl_json),
            patch.object(assignment_module, "REVIEW_JSON", review_json),
            patch.object(assignment_module, "DISTILLATION_JSON", distillation_json),
        ):
            process_one_inbox_file(f, self.state)

        types = [e["type"] for e in self._events()]
        # Resumed to completion with one retryable error, one success response,
        # and exactly one terminal marker.
        self.assertEqual(types[-1], "completed")
        responses = [e for e in self._events() if e["type"] == "agent_response"]
        self.assertEqual(len(responses), 1)
        self.assertIn("Task completed", responses[0]["body"])
        self.assertEqual(sum(1 for t in types if t == "agent_error"), 1)
        self.assertEqual(
            next(e for e in self._events() if e["type"] == "completed")["status"],
            "completed",
        )
        self.assertEqual(sum(1 for t in types if t == "completed"), 1)

    def test_pr_opened_not_re_emitted_when_already_recorded(self) -> None:
        # Prior attempt already opened the PR for repo "r".
        self.state.append_event({
            "type": "pr_opened",
            "inbox_id": "inbox-1",
            "repo": "r",
            "pr_url": "https://e/pr/1",
        })
        f = self.inbox / "inbox-1.json"
        f.write_text(json.dumps(self._entry()))

        plan_data = {"repos": [{"name": "r", "path": "/tmp/r"}]}
        impl_data = {"repos": []}
        commit_repos = [
            {
                "name": "r",
                "pr_url": "https://e/pr/1",
                "pr_status": "opened",
                "branch": "b",
                "commit_sha": "s",
            }
        ]
        plan_md = self.dir / "plan.md"
        plan_md.write_text("# Plan")

        with (
            patch.object(assignment_module, "setup_workspace"),
            patch.object(
                assignment_module, "_run_planning_stage", return_value=plan_data
            ),
            patch.object(
                assignment_module, "_run_implementation_stage", return_value=impl_data
            ),
            patch.object(
                assignment_module, "run_self_review_loop", return_value=({}, impl_data)
            ),
            patch.object(assignment_module, "run_distillation_stage"),
            patch.object(
                assignment_module,
                "run_commit_stage",
                return_value=("completed", commit_repos),
            ),
            patch.object(assignment_module, "PLAN_MD", plan_md),
        ):
            process_one_inbox_file(f, self.state)

        pr_events = [e for e in self._events() if e["type"] == "pr_opened"]
        self.assertEqual(len(pr_events), 1)  # the pre-existing one only

    def test_completed_assignment_still_skipped(self) -> None:
        self.state.append_event({
            "type": "completed",
            "inbox_id": "inbox-1",
            "status": "completed",
        })
        f = self.inbox / "inbox-1.json"
        f.write_text(json.dumps(self._entry()))
        with patch.object(assignment_module, "setup_workspace") as setup:
            process_one_inbox_file(f, self.state)
        setup.assert_not_called()
        self.assertFalse(f.exists())
        self.assertTrue((self.processed / f.name).exists())
        self.assertFalse((self.error / f.name).exists())


class TestMaybeInitCheckpointer(unittest.TestCase):
    """daemon._maybe_init_checkpointer — always-on DeepAgents startup."""

    @patch.dict(os.environ, {}, clear=True)
    @patch("harness.deepagents.checkpointer.init_checkpointer")
    def test_initializes_with_checkpoints_db(self, mock_init: MagicMock) -> None:
        from harness.paths import CHECKPOINTS_DB

        daemon_module._maybe_init_checkpointer()
        mock_init.assert_called_once_with(CHECKPOINTS_DB)

    @patch(
        "harness.deepagents.checkpointer.init_checkpointer",
        side_effect=RuntimeError("boom"),
    )
    def test_failure_propagates(self, mock_init: MagicMock) -> None:
        with self.assertRaises(RuntimeError):
            daemon_module._maybe_init_checkpointer()


class TestMaybeConfigureDeepagentsLogging(unittest.TestCase):
    """daemon._maybe_configure_deepagents_logging — always-on DeepAgents startup."""

    @patch.dict(os.environ, {}, clear=True)
    @patch.object(daemon_module.logging, "getLogger")
    @patch.object(daemon_module.logging, "basicConfig")
    def test_configures_info_logging(
        self, mock_basic_config: MagicMock, mock_get_logger: MagicMock
    ) -> None:
        import logging

        daemon_module._maybe_configure_deepagents_logging()
        mock_basic_config.assert_called_once()
        self.assertEqual(mock_basic_config.call_args.kwargs["level"], logging.INFO)
        # httpx is quieted to WARNING to keep request-line noise out of the log.
        mock_get_logger.assert_called_once_with("httpx")
        mock_get_logger.return_value.setLevel.assert_called_once_with(logging.WARNING)

    def _log(self, settings: dict[str, str]) -> tuple[str, str]:
        """Set logging up with these settings, then log as the harness and as an
        agent. Returns what reached stderr and the session's log file."""
        root, agents = logging.getLogger(), logging.getLogger("deepagents")
        for logger in (root, logging.getLogger("httpx")):
            self.addCleanup(logger.setLevel, logger.level)
        with (
            tempfile.TemporaryDirectory() as logs_dir,
            patch.dict(os.environ, settings, clear=True),
            patch.object(root, "handlers", []),
            patch.object(agents, "handlers", []),
            patch.object(agents, "propagate", True),
            patch.object(logging, "raiseExceptions", True),
            contextlib.redirect_stderr(io.StringIO()) as stderr,
        ):
            daemon_module._maybe_configure_deepagents_logging()
            logging.getLogger("harness.test").warning("from the harness")
            with setup_session_file_logging("thread-1", Path(logs_dir)) as session:
                session.logger.info("agent: in a session")
                # The log file is UTF-8, which cannot encode this character.
                session.logger.info("unwritable \udcff")
            # These meet no log file: the session is closed, or there is none.
            session.logger.error("agent: after its session")
            logging.getLogger(LOGGER_NAME).error("agent: without a session")
            # Where the library's file tools log a bad glob, for example.
            logging.getLogger("deepagents.backends.filesystem").warning("agent: tool")
            return stderr.getvalue(), session.path.read_text(encoding="utf-8")

    def test_agent_logs_reach_stderr_and_the_session_file(self) -> None:
        stderr, log_file = self._log({})
        self.assertIn("from the harness", stderr)
        self.assertEqual(stderr.count("agent: "), 4)
        self.assertIn("agent: in a session", log_file)

    def test_security_mode_keeps_agent_logs_off_stderr(self) -> None:
        stderr, log_file = self._log({"HARNESS_EXP_SECURITY": "true"})
        self.assertIn("from the harness", stderr)
        self.assertNotIn("agent: ", stderr)
        # Python reports a failed log write on stderr, with the record in it.
        self.assertNotIn("unwritable", stderr)
        self.assertIn("agent: in a session", log_file)


class TestRunDaemonStartPlugins(unittest.TestCase):
    """daemon._run_daemon_start_plugins — best-effort plugin startup."""

    def _run(self) -> tuple[str, str]:
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            daemon_module._run_daemon_start_plugins()
        return out.getvalue(), err.getvalue()

    def test_runs_daemon_start_and_reports_what_loaded(self) -> None:
        from harness.plugins import LoadedPlugin, Plugin, PluginProblem

        registry = MagicMock()
        registry.plugins = [
            LoadedPlugin(name="acme.alpha", instance=Plugin(), hooks={})
        ]
        registry.problems = [PluginProblem("acme.beta", "import failed")]
        with patch("harness.plugins.load_plugins", return_value=registry):
            out, err = self._run()
        registry.run.assert_called_once_with("daemon_start")
        self.assertIn("daemon: plugins loaded: acme.alpha", out)
        self.assertIn("daemon: plugin not loaded: acme.beta: import failed", err)

    def test_says_nothing_without_plugins(self) -> None:
        with patch("harness.plugins._registry.metadata.entry_points", return_value=[]):
            out, err = self._run()
        self.assertEqual((out, err), ("", ""))

    def test_a_loader_failure_never_stops_the_daemon(self) -> None:
        with patch("harness.plugins.load_plugins", side_effect=RuntimeError("boom")):
            _out, err = self._run()
        self.assertIn("plugin startup failed (ignored): RuntimeError: boom", err)


class TestImplementationAnnouncement(unittest.TestCase):
    """Plan thought + "Entered implementation mode" once per implementation."""

    setUp = TestProcessOneInboxFile.setUp
    tearDown = TestProcessOneInboxFile.tearDown
    _write_inbox = TestProcessOneInboxFile._write_inbox
    _events = TestProcessOneInboxFile._events

    _ENTRY: ClassVar[dict] = {
        "id": "inbox-1",
        "kind": "assignment",
        "source": "linear",
        "payload": {
            "title": "Do the thing",
            "description": "details",
            "task_key": "ABC-1",
            "target_id": "sess-1",
        },
    }

    def _run(self, *, started, impl_effect):
        """Process the entry twice; return the implementation_started mock."""
        plan_md = self.dir / "plan.md"
        plan_md.write_text("# Plan\nbody", encoding="utf-8")
        plan_data = {"repos": [{"name": "repo-a", "path": "/tmp/repo-a"}]}
        with (
            patch.object(assignment_module, "setup_workspace"),
            patch.object(
                assignment_module, "_run_planning_stage", return_value=plan_data
            ),
            patch.object(
                assignment_module, "_run_implementation_stage", side_effect=impl_effect
            ),
            patch.object(
                assignment_module,
                "run_self_review_loop",
                return_value=({}, {"repos": []}),
            ),
            patch.object(
                assignment_module,
                "_repo_names_with_implementation_changes",
                return_value=[],
            ),
            patch.object(assignment_module, "run_distillation_stage"),
            patch.object(
                assignment_module, "run_commit_stage", return_value=("completed", [])
            ),
            patch.object(assignment_module, "PLAN_JSON", self.dir / "plan.json"),
            patch.object(assignment_module, "PLAN_MD", plan_md),
            patch(
                "harness.implementation.implementation_started", side_effect=started
            ) as impl_started,
        ):
            for _ in range(2):
                f = self._write_inbox(self._ENTRY)
                # A failed stage (dead pod) makes the daemon exit(1); the
                # supervisor then re-queues the same entry.
                with contextlib.suppress(SystemExit):
                    process_one_inbox_file(f, self.state)
        return impl_started

    def _announcements(self) -> tuple[int, int]:
        events = self._events()
        thoughts = [
            e
            for e in events
            if e["type"] == "agent_thought" and e["body"] == "# Plan\nbody"
        ]
        entered = [
            e
            for e in events
            if e["type"] == "agent_action"
            and e["body"] == "Entered implementation mode"
        ]
        return len(thoughts), len(entered)

    def test_announces_plan_once_across_worker_restart(self) -> None:
        impl_started = self._run(
            started=[False, True],
            impl_effect=[RuntimeError("pod died"), {"repos": []}],
        )
        self.assertEqual(impl_started.call_count, 2)
        self.assertEqual(
            impl_started.call_args.kwargs,
            {"inbox_id": "inbox-1", "repo_names": ["repo-a"]},
        )
        self.assertEqual(self._announcements(), (1, 1))


if __name__ == "__main__":
    unittest.main()
