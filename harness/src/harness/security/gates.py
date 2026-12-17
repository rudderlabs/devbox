"""Gates: checks that an assignment in security mode must pass to go on."""

from __future__ import annotations

import sys
from collections.abc import Callable
from typing import TYPE_CHECKING

from harness.env_flags import security_mode_enabled
from harness.events import GATE_FAILURE_EVENT_FIELD, iter_events

if TYPE_CHECKING:
    from harness.daemon import DaemonState


def stopped_by_gate(
    state: DaemonState,
    inbox_id: str,
    target_id: str,
    check: Callable[[], str | None],
    *,
    error_message: str,
) -> bool:
    """Run one gate; when it fails, post its message and end the round as failed.

    On True the round is over, and the caller returns from `process_assignment`.
    Outside security mode the gate does not run.

    `check` returns None when the gate passes, else the message to post. An error
    in `check` fails the gate with `error_message`. It is not raised, as the
    control plane would then run the assignment again.

    Every message is a short constant: no text from the ticket, a model or an error.
    It does not name security mode or say that the change is a security fix.
    """
    if not security_mode_enabled():
        return False
    try:
        message = check()
    except Exception as exc:
        # Only the type: an error's text can quote the ticket.
        print(
            f"daemon: gate of assignment {inbox_id} failed: {type(exc).__name__}",
            file=sys.stderr,
        )
        message = error_message
    if message is None:
        return False
    state.append_event({
        "type": "agent_error",
        "inbox_id": inbox_id,
        "target_id": target_id,
        # The control plane shows nothing for an empty body.
        "body": message or error_message,
        GATE_FAILURE_EVENT_FIELD: True,
    })
    state.append_event({"type": "completed", "inbox_id": inbox_id, "status": "failed"})
    return True


def gate_failure_posted(state: DaemonState, inbox_id: str) -> bool:
    """Whether the message of a failed gate is already posted for this round."""
    return any(
        e.get("inbox_id") == inbox_id and e.get(GATE_FAILURE_EVENT_FIELD)
        for e in iter_events(state.events_file)
    )
