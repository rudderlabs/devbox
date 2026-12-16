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
from pathlib import Path
from typing import Any
from unittest.mock import MagicMock, patch

REPO_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO_ROOT))

from harness import daemon as daemon_module
from harness.daemon import DaemonState, process_one_inbox_file
from harness.events import GATE_FAILURE_EVENT_FIELD, iter_events
from harness.handlers import assignment as assignment_module
from harness.security.gates import gate_failed, stopped_by_gate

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
        self.first_stages = [
            self.enterContext(
                patch.object(assignment_module, name, side_effect=AssertionError(name))
            )
            for name in ("setup_workspace", "_run_planning_stage")
        ]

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

    def _redeliver(self) -> None:
        """Deliver to the real handler, which must not run a stage."""
        self._deliver()
        for stage in self.first_stages:
            stage.assert_not_called()

    def test_a_failed_gate_ends_the_round_for_good(self) -> None:
        self._deliver_to_gate(lambda: MESSAGE)
        self.later_stage.assert_not_called()
        self.assertEqual(self._events(), [_posted(MESSAGE), COMPLETED])

        self._redeliver()
        self.assertEqual(self._events(), [_posted(MESSAGE), COMPLETED])
        # Another round of the same task is free to run.
        self.assertFalse(gate_failed(self.state, "inbox-2"))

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
                self._redeliver()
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

    def test_a_shutdown_during_a_check_is_not_a_failure(self) -> None:
        with self.assertRaises(SystemExit):
            self._deliver_to_gate(MagicMock(side_effect=SystemExit(0)))
        self.assertEqual(self._events(), [])

    def test_an_empty_message_is_a_failure(self) -> None:
        self._deliver_to_gate(lambda: "")
        self.later_stage.assert_not_called()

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


if __name__ == "__main__":
    unittest.main()
