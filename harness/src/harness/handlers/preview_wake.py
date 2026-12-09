"""Handler for `kind='preview_wake'` inbox rows — bring a task's preview back.

The control plane queues one when someone opens a preview link whose services
are not running. In ``resume`` mode the sandbox was just made again from the
task's volume. In ``repair`` mode the sandbox is the same one and a service in
it has stopped answering.

No agent runs. The harness does not know what a preview is made of, so it
hands the wake to the plugins' ``preview_wake`` hook, which starts the
services again and reports them (``ctx.preview.ready`` or the command
``harness preview-ready``). The round is complete once the hooks have
returned: a stack takes minutes to come up, the plugin starts it in the
background, and the control plane waits for the ready report, not for this
round.

With no plugin that handles the hook the round completes all the same, and
the link keeps showing the preview as starting until its page gives up.
"""

from __future__ import annotations

import sys
from typing import TYPE_CHECKING, Any

from harness.handlers._common import require_task_key
from harness.plugins import round_plugins
from harness.util import new_run_id

if TYPE_CHECKING:
    from harness.daemon import DaemonState

MODES = ("resume", "repair")


def process_preview_wake(entry: dict[str, Any], state: DaemonState) -> None:
    inbox_id = entry["id"]

    # A daemon restart reads the file again; the hooks have already run.
    if state.has_event_for(inbox_id=inbox_id, type_="completed"):
        return

    payload = entry["payload"]
    task_key = require_task_key(payload, "preview_wake payload")
    mode = payload.get("mode")
    # Anything but a known mode is a resume: starting what is already up is
    # safe, restarting it is not.
    mode = mode if mode in MODES else "resume"
    target = payload.get("target_service")
    target_service = target if isinstance(target, str) and target else None

    # No reply targets: a wake has no thread to answer in.
    plugins = round_plugins(
        state.plugins,
        task_key=task_key,
        inbox_id=inbox_id,
        run_id=new_run_id(),
        events=None,
    )
    handled = plugins.preview_wake(mode, target_service) if plugins else 0
    print(
        f"daemon: preview_wake {inbox_id}: mode={mode} "
        f"target={target_service or '-'} plugins={handled}",
        file=sys.stderr,
    )
    state.append_event({"type": "completed", "inbox_id": inbox_id})
