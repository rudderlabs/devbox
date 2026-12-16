"""The call of the ``security_poc`` hook, which fails closed.

Every other hook goes through ``PluginRegistry.invoke``: the task goes on when
it fails, and its budget stops while its agent runs. Here whatever is not a
verdict is a failure the caller sees, and the budget is wall-clock time.
"""

from __future__ import annotations

import contextvars
import dataclasses
import logging
import threading
import time
from collections.abc import Iterable
from typing import Any, Literal

from harness.plugins._agents import HookAgentClock
from harness.plugins._api import HOOKS, PocRepo, TaskInfo
from harness.plugins._registry import PluginRegistry, _call

_HOOK = "security_poc"

_log = logging.getLogger("harness.plugins")


def call_security_poc(
    registry: PluginRegistry | None,
    *,
    phase: Literal["before", "after"],
    task: str,
    repos: Iterable[PocRepo],
    info: TaskInfo,
) -> Literal["exploited", "refused"] | None:
    """Call the hook of the one plugin that provides it. Returns its verdict,
    or None for every failure.

    Never raises. A failure is logged, with an exception's type and not its
    text: that and what the hook returned can quote the ticket.

    A hook still running after its budget is abandoned, not stopped, and so
    is an agent it has running. It can start no agent once this has returned.

    ``task`` is the task's text, and ``info`` the round the hook runs for.
    """
    try:
        providers = registry.handlers(_HOOK) if registry is not None else []
        if len(providers) != 1:
            found = ", ".join(plugin.name for plugin in providers) or "none"
            _log.error("%s: needs exactly one plugin; found: %s", _HOOK, found)
            return None
        plugin = providers[0]
        budget = HOOKS[_HOOK].budget_seconds
        clock = HookAgentClock()
        # Without events: the plugin has no text for who follows the task, and
        # an abandoned hook must not post after the harness has.
        ctx = dataclasses.replace(
            registry.context(plugin, task=info), _agent_clock=clock, _hook=_HOOK
        )
        # Copies: the caller compares its own later.
        given = tuple(dataclasses.replace(repo) for repo in repos)
        outcome: list[tuple[bool, Any]] = []
        thread = threading.Thread(
            target=contextvars.copy_context().run,
            args=(_call, plugin.hooks[_HOOK], (ctx, phase, task, given), outcome),
            name=f"plugin-{plugin.name}-{_HOOK}",
            daemon=True,
        )
        deadline = time.monotonic() + budget
        thread.start()
        thread.join(deadline - time.monotonic())
        overran = thread.is_alive()
        # An agent of a thread the hook left is part of the call too.
        if not clock.close(deadline - time.monotonic()) or overran:
            _log.error(
                "plugin %s: %s is still running after %gs; abandoned",
                plugin.name,
                _HOOK,
                budget,
            )
            return None
        ok, value = outcome[0]
        if not ok:
            _log.error(
                "plugin %s: %s failed: %s", plugin.name, _HOOK, type(value).__name__
            )
            return None
        # The exact type: a subclass of str can run the plugin's code.
        if type(value) is str and value in ("exploited", "refused"):
            return value
        _log.error("plugin %s: %s returned no verdict", plugin.name, _HOOK)
    except Exception as exc:
        _log.error("%s: the call failed: %s", _HOOK, type(exc).__name__)
    return None
