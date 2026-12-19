"""Helpers for testing a plugin without installing it or starting a daemon.

    registry = registry_for([MyPlugin], root=tmp_path, env={...})
    registry.run("daemon_start")

``root`` holds everything the plugin may write: its state under
``root/state/<name>``, its runtime files under ``root/runtime/<name>`` and the
workspace at ``root/workspace``. The harness's own directory is
``root/harness``: a test that wants previews on writes
``root/harness/preview-config.json``, and reads what the plugin reported from
``root/harness/events.jsonl``.

A plugin that calls ``ctx.run_agent`` is tested with ``agents``, a function
that stands in for the model:

    def answer(request: AgentRequest):
        return {"suites": ["unit"]}

    registry = registry_for([MyPlugin], root=tmp_path, agents=answer)

The ``security_poc`` hook is tested with ``call_security_poc``, the harness's
own call, which returns the verdict, or None for every failure. It calls the
hook only with ``HARNESS_EXP_SECURITY=true`` in ``os.environ``; ``env`` above
does not set it.
"""

from __future__ import annotations

from collections.abc import Callable, Mapping, Sequence
from pathlib import Path
from typing import Any

from harness.plugins._agents import AgentRequest
from harness.plugins._api import Plugin
from harness.plugins._registry import (
    PluginProblem,
    PluginRegistry,
    _load_on_thread,
    _overlap_message,
    name_error,
    settings_overlaps,
)
from harness.plugins._security_poc import call_security_poc

__all__ = ["AgentRequest", "call_security_poc", "registry_for"]


def _no_agents(request: AgentRequest) -> Any:
    raise RuntimeError(
        f"run_agent: no agent runner in this test; pass agents= to registry_for "
        f"to answer agent {request.name!r}"
    )


def registry_for(
    plugin_classes: Sequence[type[Plugin]],
    *,
    root: Path,
    env: Mapping[str, str] | None = None,
    agents: Callable[[AgentRequest], Any] | None = None,
) -> PluginRegistry:
    """A registry of ``plugin_classes``, checked the way the loader checks.

    Raises ``ValueError`` when a class would not load, so a test fails on the
    same mistakes ``harness plugins check`` reports.

    ``agents`` answers every ``ctx.run_agent`` call in place of a model. It
    gets the call as an ``AgentRequest`` and returns the agent's answer: text,
    or for a call with ``output`` a mapping or an instance that fits it. What
    it raises, the call raises. Without it, a ``ctx.run_agent`` call raises,
    so a test never reaches a real model by accident.
    """
    registry = PluginRegistry(
        env=dict(env or {}),
        state_root=root / "state",
        runtime_root=root / "runtime",
        workspace=root / "workspace",
        harness_dir=root / "harness",
        agent_runner=agents if agents is not None else _no_agents,
    )
    for cls in plugin_classes:
        if (error := name_error(cls.name)) is not None:
            registry.problems.append(PluginProblem(str(cls.name), error))
            continue
        plugin, errors = _load_on_thread(cls.name, lambda cls=cls: cls)
        registry.problems.extend(PluginProblem(cls.name, error) for error in errors)
        if plugin is not None:
            registry.plugins.append(plugin)
    overlaps = settings_overlaps(plugin.name for plugin in registry.plugins)
    for name, other in overlaps.items():
        registry.problems.append(PluginProblem(name, _overlap_message(other)))
    if registry.problems:
        raise ValueError("; ".join(str(problem) for problem in registry.problems))
    return registry
