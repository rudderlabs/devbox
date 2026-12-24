"""Running an agent of a plugin's own: what ``ctx.run_agent`` asks for and
how the harness runs it.

``AgentRequest`` is plain data, so a plugin's tests can answer one without a
model. ``run_agent_request`` is the real thing: a DeepAgents session with the
harness's model settings, retries, checkpoints and logs. It imports the model
stack only when it is called, so loading plugins does not. ``HookAgentClock``
is how the registry knows a hook is waiting for its agent.
"""

from __future__ import annotations

import logging
import threading
import time
import uuid
from collections.abc import Mapping
from dataclasses import dataclass, field
from pathlib import Path
from typing import TYPE_CHECKING, Any

from harness.schemas.common import StrictOutputModel

if TYPE_CHECKING:
    from harness.events import RoundEvents

_log = logging.getLogger("harness.plugins")

# The stages whose model settings a plugin's agent can run with:
# ``HARNESS_<STAGE>_MODEL`` and ``HARNESS_<STAGE>_REASONING_EFFORT``.
MODEL_STAGES = (
    "orientation",
    "planning",
    "plan_review",
    "implementation",
    "distillation",
    "review",
    "followup",
)


class AgentOutput(StrictOutputModel):
    """Base class of the answer a plugin asks its agent for.

    A pydantic model. Extend it for the answer and for every model nested in
    the answer: it gives the model provider the closed schema, with every
    field required, that a structured answer needs. A field that may be
    absent is ``X | None``; a default is not sent to the model.
    """


@dataclass(frozen=True)
class AgentRequest:
    """One ``ctx.run_agent`` call, as the harness runs it."""

    plugin: str
    name: str
    prompt: str
    system_prompt: str | None
    # The class the agent's answer must fit, or None for text.
    output: type[AgentOutput] | None
    model_stage: str
    # Each replaces that stage's setting when it is not None.
    model: str | None
    reasoning_effort: str | None
    resume: bool
    subagents: bool
    shell_env: Mapping[str, str]
    # Names the agent's conversation: its checkpoints and its log file.
    thread_id: str
    workspace: Path
    events: RoundEvents | None = field(default=None, repr=False)


def agent_thread_id(
    plugin: str, name: str, inbox_id: str, *, resume: bool, hook: str | None = None
) -> str:
    """The name of the conversation one ``ctx.run_agent`` call uses.

    With ``resume`` it is the same for every call a plugin makes under
    ``name`` from one hook in one round, so a call after a restart finds the
    conversation the one before it left. Without it, each call gets a name of
    its own: its conversation is still saved, so a retry after a model error
    goes on from where it stopped, and no later call ever finds it.

    ``hook`` is the hook the call is made from. It is part of the name, so
    two hooks that use one ``name`` in a round never share a conversation: a
    later hook would otherwise continue the earlier hook's finished one and
    never send its own prompt. None is a context no hook call was made with.
    """
    scope = f"{hook}:{name}" if hook else name
    stable = f"plugin:{plugin}:{scope}:{inbox_id}"
    return stable if resume else f"{stable}:{uuid.uuid4().hex}"


class HookAgentClock:
    """The time one hook call spends inside ``ctx.run_agent``.

    The harness waits for a plugin's agent as it waits for its own stages'
    agents, so that time is not the hook's own: a hook's budget covers the
    plugin's code, and stops while an agent of the plugin runs. The registry
    reads this to know when to wait and how much budget is left.

    When a hook call ends, the registry closes the clock, whether the hook
    returned or was given up on. A thread the hook left running can then
    start no agent, so none works in the workspace while a later stage does.

    The budget of ``security_poc`` does not stop for an agent. Its call uses
    only ``close``.
    """

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._idle = threading.Event()
        self._idle.set()
        self._running = 0
        self._since = 0.0
        self._spent = 0.0
        self._closed = False

    def enter(self) -> None:
        """An agent starts. Raises once the hook call is over."""
        with self._lock:
            if self._closed:
                raise RuntimeError(
                    "run_agent: the hook call is over, because the hook "
                    "returned or its budget is used up; no agent is started"
                )
            if self._running == 0:
                self._since = time.monotonic()
                self._idle.clear()
            self._running += 1

    def exit(self) -> None:
        """An agent has returned or raised."""
        with self._lock:
            self._running -= 1
            if self._running == 0:
                self._spent += time.monotonic() - self._since
                self._idle.set()

    def spent(self) -> float:
        """Seconds with at least one agent running, so far."""
        with self._lock:
            running = time.monotonic() - self._since if self._running else 0.0
            return self._spent + running

    def running(self) -> bool:
        """Whether an agent of the hook is running now."""
        with self._lock:
            return self._running > 0

    def wait_until_idle(self) -> None:
        """Block until no agent of the hook is running."""
        self._idle.wait()

    def close_if_idle(self) -> bool:
        """Close the clock unless an agent is running. Returns whether it is
        closed now."""
        with self._lock:
            if self._running:
                return False
            self._closed = True
            return True

    def close(self, timeout: float) -> bool:
        """Close the clock once no agent is running, or after ``timeout``
        seconds in any case. Returns whether no agent was left running."""
        deadline = time.monotonic() + timeout
        while self._idle.wait(deadline - time.monotonic()):
            # Another agent can start between the wait and this.
            if self.close_if_idle():
                return True
        with self._lock:
            self._closed = True
        return False


def _final_text(messages: Any) -> str:
    """The text of the agent's last message."""
    if not messages:
        return ""
    content = getattr(messages[-1], "content", "")
    if isinstance(content, str):
        return content
    # A list of content blocks: the text ones, in order.
    parts = [
        block if isinstance(block, str) else str(block.get("text", ""))
        for block in content
        if isinstance(block, str)
        or (isinstance(block, Mapping) and block.get("type") == "text")
    ]
    return "".join(parts)


def run_agent_request(request: AgentRequest) -> Any:
    """Run the agent to its answer. Returns what the model gave for
    ``request.output``, or the text of its last message.

    Raises what the agent raises once the harness's retries are used up.
    """
    from harness.deepagents import retry
    from harness.deepagents.middleware.tool_exclusion import ToolExclusionMiddleware
    from harness.deepagents.model import (
        ModelStage,
        build_model,
        resolve_model,
        supported_reasoning_efforts,
    )
    from harness.deepagents.session import DeepAgentSession
    from harness.tracing import trace_span

    what = f"plugin {request.plugin}: agent {request.name}"
    choice = resolve_model(ModelStage[request.model_stage.upper()])
    effort = (request.reasoning_effort or choice.reasoning_effort).lower()
    if effort not in supported_reasoning_efforts():
        raise ValueError(
            f"reasoning_effort {effort!r} is not supported by the configured "
            f"provider; expected one of {sorted(supported_reasoning_efforts())}"
        )
    model = build_model(model=request.model or choice.model, reasoning_effort=effort)

    middleware: list[Any] = []
    if not request.subagents:
        middleware.append(ToolExclusionMiddleware(excluded=frozenset({"task"})))

    def build_agent() -> DeepAgentSession[Any]:
        return DeepAgentSession(
            events=request.events,
            model=model,
            thread_id=request.thread_id,
            workspace_dir=request.workspace,
            system_prompt=request.system_prompt,
            middleware=middleware or None,
            response_format=request.output,
            # Always saved: a retry after a model error then goes on from the
            # last step, and does not start the agent's work again.
            durable=True,
            shell_env=dict(request.shell_env) or None,
        )

    try:
        with trace_span(
            "agent-exec",
            as_type="generation",
            model=f"deepagents-plugin-{request.plugin}",
            input={"plugin": request.plugin, "agent": request.name},
        ):
            result = retry.run_agent_with_retries(
                build_agent,
                request.prompt,
                label=what,
                # With resume, a conversation found under this name is one a
                # restart interrupted: go on with it, and do not send the
                # prompt on top of what it already did. Without resume the
                # name is new, so there is nothing to find and the prompt is
                # sent.
                resume_prior_state=request.resume,
            )
    finally:
        if not request.resume:
            # Its name was made for this call, so no later call can find it.
            # It was kept only for this call's own retries.
            _forget_conversation(request.thread_id)
    return result if request.output is not None else _final_text(result)


def _forget_conversation(thread_id: str) -> None:
    """Delete a saved conversation. Never raises: a conversation that stays
    costs space on the task's volume, and nothing else."""
    try:
        from harness.deepagents.checkpointer import get_checkpointer

        get_checkpointer().delete_thread(thread_id)
    except Exception as exc:
        _log.warning(
            "could not delete the saved conversation %s: %s: %s",
            thread_id,
            type(exc).__name__,
            exc,
        )
