"""Gates: checks that an assignment in security mode must pass to go on."""

from __future__ import annotations

import re
import sys
import unicodedata
from collections.abc import Callable, Mapping
from typing import TYPE_CHECKING, Any

from harness.env_flags import security_mode_enabled
from harness.events import GATE_FAILURE_EVENT_FIELD, iter_events
from harness.handlers._common import pr_branch

if TYPE_CHECKING:
    from harness.daemon import DaemonState

TICKET_QUOTED = (
    "❌ **Task failed.** The branch name, the commit message or the pull request "
    "text quotes the ticket, so nothing was committed."
)
DISCLOSURE_CHECK_ERROR = (
    "❌ **Task failed.** The commit message and the pull request text could not be "
    "checked, so nothing was committed."
)

# Unicode's Default_Ignorable_Code_Point, which `unicodedata` does not have, and
# the annotation marks U+FFF9 to U+FFFB.
_ZERO_WIDTH_RE = re.compile(
    r"[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f"
    r"\u202a-\u202e\u2060-\u206f\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb"
    r"\U0001bca0-\U0001bca3\U0001d173-\U0001d17a\U000e0000-\U000e0fff]"
)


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
    It does not name security mode or say that the change is a security fix. Only the
    messages of `poc.py` do say that. They go to the task's own thread, and there is
    no pull request then.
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


def _normalize(text: str) -> str:
    # Zero-width characters go first: one between a letter and its accent would
    # keep NFKC from joining the two.
    text = unicodedata.normalize("NFKC", _ZERO_WIDTH_RE.sub("", text))
    return " ".join(text.casefold().split())


def check_disclosure(
    payload: Mapping[str, Any],
    task_key: str,
    inbox_id: str,
    impl_data: Mapping[str, Any],
) -> str | None:
    """A gate's check: no text that the commit stage uses, in any repository,
    has the ticket's full URL or its whole title."""
    quotes = []
    if url := _normalize(payload.get("external_url") or ""):
        # `/issues/12` is not in `/issues/123`.
        quotes.append(re.escape(url) + r"(?!\d)")
    # From the first letter or digit to the last, at least 8 characters.
    if title := re.search(r"[^\W_].{6,}[^\W_]", _normalize(payload["title"])):
        # Not in the middle of a word. `\b` would miss the Markdown `_title_`.
        quotes.append(r"(?<![^\W_])" + re.escape(title[0]))

    for repo in impl_data["repos"]:
        for text in (
            pr_branch(task_key, str(repo.get("pr_title")), inbox_id),
            repo.get("commit_message"),
            repo.get("pr_title"),
            repo.get("pr_body"),
        ):
            # Also as written: `_normalize` can put a digit right after the URL,
            # for example from a footnote mark.
            forms = (str(text).casefold(), _normalize(str(text)))
            if any(re.search(quote, form) for quote in quotes for form in forms):
                return TICKET_QUOTED
    return None
