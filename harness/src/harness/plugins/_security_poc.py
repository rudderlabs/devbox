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
from collections.abc import Callable, Iterable
from typing import Any, Literal

from harness.plugins._agents import HookAgentClock
from harness.plugins._api import HOOKS, PocRepo, TaskInfo
from harness.plugins._registry import PluginRegistry

_HOOK = "security_poc"
_VERDICTS = ("exploited", "refused")

_log = logging.getLogger("harness.plugins")


def _run(
    handler: Callable[..., Any], args: tuple[Any, ...], outcome: list[str]
) -> None:
    """Thread body: adds the verdict, or what the hook did instead.

    Only a plain string leaves this thread: even to read or free what the hook
    raised or returned can run the plugin's code.
    """
    try:
        value = handler(*args)
        # The exact type: a subclass of str can run the plugin's code.
        ok = type(value) is str and value in _VERDICTS
        outcome.append(value if ok else "returned no verdict")
    except BaseException as exc:
        outcome.append(f"failed: {type(exc).__name__}")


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
        outcome: list[str] = []
        thread = threading.Thread(
            target=contextvars.copy_context().run,
            args=(_run, plugin.hooks[_HOOK], (ctx, phase, task, tuple(repos)), outcome),
            name=f"plugin-{plugin.name}-{_HOOK}",
            daemon=True,
        )
        deadline = time.monotonic() + budget
        thread.start()
        thread.join(deadline - time.monotonic())
        # An agent of a thread the hook left is part of the call too.
        idle = clock.close(deadline - time.monotonic())
        # The time too: a hook that kept the interpreter lock past the deadline
        # can have ended by now.
        if not idle or thread.is_alive() or time.monotonic() > deadline:
            _log.error(
                "plugin %s: %s took longer than %gs; abandoned",
                plugin.name,
                _HOOK,
                budget,
            )
            return None
        if outcome[0] in _VERDICTS:
            return outcome[0]
        _log.error("plugin %s: %s %s", plugin.name, _HOOK, outcome[0])
    except Exception as exc:
        _log.error("%s: the call failed: %s", _HOOK, type(exc).__name__)
    return None
