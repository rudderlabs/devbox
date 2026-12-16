"""Tests for the gates of an assignment in security mode."""

from __future__ import annotations

import contextlib
import io
import json
import os
import sys
import tempfile
import unittest
from collections.abc import Callable
from functools import partial
from pathlib import Path
from typing import Any
from unittest.mock import MagicMock, patch

REPO_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO_ROOT))

from harness import daemon as daemon_module
from harness.daemon import DaemonState, process_one_inbox_file
from harness.events import GATE_FAILURE_EVENT_FIELD, iter_events
from harness.handlers import assignment as assignment_module
from harness.handlers._common import pr_branch
from harness.security.gates import (
    TICKET_QUOTED,
    check_disclosure,
    gate_failure_posted,
    stopped_by_gate,
)

MESSAGE = "The check did not pass, so I stopped."
ERROR_MESSAGE = "The check could not run, so I stopped."
ENTRY = {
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
COMPLETED = {"type": "completed", "inbox_id": "inbox-1", "status": "failed"}


def _posted(body: str) -> dict[str, Any]:
    return {
        "type": "agent_error",
        "inbox_id": "inbox-1",
        "target_id": "sess-1",
        "body": body,
        GATE_FAILURE_EVENT_FIELD: True,
    }


class TestSecurityGates(unittest.TestCase):
    def setUp(self) -> None:
        self.inbox = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.state = DaemonState(
            events_file=self.inbox / "events.jsonl",
            events_lock=self.inbox / "events.lock",
            processed_dir=self.inbox / ".processed",
            error_dir=self.inbox / ".error",
        )
        self.later_stage = MagicMock()
        self.enterContext(patch.dict(os.environ, HARNESS_EXP_SECURITY="true"))
        # The first stage of the real handler, so a restart that runs any stage
        # fails the test.
        self.enterContext(
            patch.object(
                assignment_module, "setup_workspace", side_effect=AssertionError
            )
        )

    def _events(self) -> list[dict[str, Any]]:
        return [
            {k: v for k, v in e.items() if k not in {"seq", "ts"}}
            for e in iter_events(self.state.events_file)
        ]

    def _deliver(self) -> None:
        f = self.inbox / "inbox-1.json"
        f.write_text(json.dumps(ENTRY), encoding="utf-8")
        process_one_inbox_file(f, self.state)
        self.assertFalse(f.exists())
        self.assertTrue((self.state.processed_dir / f.name).exists())

    def _deliver_to_gate(self, check: Callable[[], str | None]) -> None:
        """Deliver to a handler that has only a gate and a later stage."""

        def handler(entry: dict[str, Any], state: DaemonState) -> None:
            if stopped_by_gate(
                state,
                entry["id"],
                entry["payload"]["target_id"],
                check,
                error_message=ERROR_MESSAGE,
            ):
                return
            self.later_stage()

        with patch.object(daemon_module, "process_assignment", handler):
            self._deliver()

    def test_a_failed_gate_ends_the_round_for_good(self) -> None:
        self._deliver_to_gate(lambda: MESSAGE)
        self.later_stage.assert_not_called()
        self.assertEqual(self._events(), [_posted(MESSAGE), COMPLETED])

        self._deliver()
        self.assertEqual(self._events(), [_posted(MESSAGE), COMPLETED])
        # Another round of the same task is free to run.
        self.assertFalse(gate_failure_posted(self.state, "inbox-2"))

    def test_a_restart_after_the_message_only_completes_the_round(self) -> None:
        append_event = self.state.append_event

        def stop_at_completed(payload: dict[str, Any]) -> None:
            if payload["type"] == "completed":
                raise SystemExit(0)
            append_event(payload)

        for flag_after_restart in ("true", "false"):
            with self.subTest(flag_after_restart):
                self.state.events_file.unlink(missing_ok=True)
                os.environ["HARNESS_EXP_SECURITY"] = "true"
                with (
                    patch.object(self.state, "append_event", stop_at_completed),
                    self.assertRaises(SystemExit),
                ):
                    self._deliver_to_gate(lambda: MESSAGE)
                self.assertEqual(self._events(), [_posted(MESSAGE)])

                os.environ["HARNESS_EXP_SECURITY"] = flag_after_restart
                self._deliver()
                self.assertEqual(self._events(), [_posted(MESSAGE), COMPLETED])

    def test_the_text_of_an_error_is_neither_posted_nor_logged(self) -> None:
        check = MagicMock(side_effect=ValueError("token-123 Do the thing details"))
        with (
            contextlib.redirect_stdout(io.StringIO()) as stdout,
            contextlib.redirect_stderr(io.StringIO()) as stderr,
            self.assertNoLogs(level="DEBUG"),
        ):
            self._deliver_to_gate(check)
        self.later_stage.assert_not_called()
        # The whole output, so the error's text is nowhere in it.
        self.assertEqual(self._events(), [_posted(ERROR_MESSAGE), COMPLETED])
        self.assertEqual(stdout.getvalue(), "")
        self.assertEqual(
            stderr.getvalue(), "daemon: gate of assignment inbox-1 failed: ValueError\n"
        )

    def test_repos_that_the_disclosure_check_cannot_read_are_a_failure(self) -> None:
        for repos in (None, ["repo-a"]):
            with self.subTest(repos):
                self.state.events_file.unlink(missing_ok=True)
                self._deliver_to_gate(
                    partial(
                        check_disclosure,
                        ENTRY["payload"],
                        "ABC-1",
                        "inbox-1",
                        {"repos": repos},
                    )
                )
                self.later_stage.assert_not_called()
                self.assertEqual(self._events(), [_posted(ERROR_MESSAGE), COMPLETED])

    def test_a_shutdown_during_a_check_is_not_a_failure(self) -> None:
        with self.assertRaises(SystemExit):
            self._deliver_to_gate(MagicMock(side_effect=SystemExit(0)))
        self.assertEqual(self._events(), [])

    def test_an_empty_message_is_a_failure(self) -> None:
        self._deliver_to_gate(lambda: "")
        self.later_stage.assert_not_called()
        self.assertEqual(self._events(), [_posted(ERROR_MESSAGE), COMPLETED])

    def test_the_round_goes_on_after_a_gate_that_passes(self) -> None:
        self._deliver_to_gate(lambda: None)
        self.later_stage.assert_called_once()
        self.assertEqual(self._events(), [])

    def test_no_gate_runs_without_the_flag(self) -> None:
        os.environ["HARNESS_EXP_SECURITY"] = "false"
        check = MagicMock(return_value=MESSAGE)
        self._deliver_to_gate(check)
        check.assert_not_called()
        self.later_stage.assert_called_once()
        self.assertEqual(self._events(), [])


class TestDisclosureCheck(unittest.TestCase):
    """The check alone. test_daemon.py has it in an assignment."""

    TITLE = "Do the thing"
    URL = "https://tracker.example/acme/issues/12"

    def _check(self, repo: object, *, title: str = TITLE, url: object = URL) -> bool:
        message = check_disclosure(
            {"title": title, "external_url": url}, "ABC-1", "inbox-1", {"repos": [repo]}
        )
        self.assertIn(message, (None, TICKET_QUOTED))
        return message is not None

    def test_the_url(self) -> None:
        for text, hit in (
            (f"See {self.URL}.", True),
            (f"See {self.URL.upper()}", True),
            ("\u200b".join(self.URL), True),
            (f"{self.URL.upper()}\u00b9", True),
            (f"{self.URL}\u200b3 repos", True),
            (f"{self.URL}3", False),
            (f"{self.URL}\uff13", False),
            ("acme/issues/12", False),
        ):
            with self.subTest(text):
                self.assertEqual(self._check({"pr_body": text}, title=""), hit)

    def test_no_url_matches_nothing(self) -> None:
        for url in (None, "", " \n"):
            with self.subTest(url):
                self.assertFalse(self._check({"pr_body": "None, a  b"}, url=url))
        self.assertIsNone(
            check_disclosure({"title": "T"}, "ABC-1", "inbox-1", {"repos": [{}]})
        )

    def test_the_title(self) -> None:
        for title, text, hit in (
            (self.TITLE, "fix: DO THE Thing", True),
            (self.TITLE, "do  the\n\tthing", True),
            (self.TITLE, "\uff24\uff4f the thing", True),
            ("Caf\u00e9 menu", "Cafe\u200b\u0301 menu", True),
            ("[Do the thing!]", "do the thing", True),
            (self.TITLE, "_Do the thing_", True),
            (self.TITLE, "Do the things", True),
            (self.TITLE, "Redo the thing, do the thing", True),
            ("Fix bugs", "Fix bugs", True),
            (self.TITLE, "Do the", False),
            (self.TITLE, "Redo the thing", False),
            ("Fix bug", "Fix bug", False),
            ("(Fix bug)", "(Fix bug)", False),
            ("", "", False),
        ):
            with self.subTest(text, title=title):
                self.assertEqual(self._check({"pr_body": text}, title=title), hit)

    def test_the_title_with_a_zero_width_character_of_every_range(self) -> None:
        for code in (
            *(0xAD, 0x34F, 0x61C, 0x115F, 0x1160, 0x17B4, 0x17B5, 0x180B, 0x180F),
            *(0x200B, 0x200F, 0x202A, 0x202E, 0x2060, 0x206F, 0x3164, 0xFE00, 0xFE0F),
            *(0xFEFF, 0xFFA0, 0xFFF0, 0xFFFB, 0x1BCA0, 0x1BCA3, 0x1D173, 0x1D17A),
            *(0xE0000, 0xE0FFF),
        ):
            with self.subTest(hex(code)):
                self.assertTrue(self._check({"pr_body": f"Do t{chr(code)}he thing"}))

    def test_each_published_text(self) -> None:
        for key in ("commit_message", "pr_title", "pr_body"):
            with self.subTest(key):
                self.assertTrue(self._check({key: self.TITLE}))
        with self.subTest("branch"):
            branch = pr_branch("ABC-1", "fix", "inbox-1")
            self.assertTrue(self._check({"pr_title": "fix"}, title=branch))

    def test_a_text_that_is_no_string_is_not_an_error(self) -> None:
        for repo in ({}, {"pr_body": 5}):
            with self.subTest(repo):
                self.assertFalse(self._check(repo))


if __name__ == "__main__":
    unittest.main()
