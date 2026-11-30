"""Running an agent of a plugin's own: what ``ctx.run_agent`` asks for and
how the harness runs it.

``AgentRequest`` is plain data, so a plugin's tests can answer one without a
model. ``run_agent_request`` is the real thing: a DeepAgents session with the
harness's model settings, retries, checkpoints and logs. It imports the model
stack only when it is called, so loading plugins does not.
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass, field
from pathlib import Path
from typing import TYPE_CHECKING, Any

from harness.schemas.common import StrictOutputModel

if TYPE_CHECKING:
    from harness.events import RoundEvents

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
    # A ``time.monotonic()`` value past which the agent takes no further
    # step, or None for no limit.
    deadline: float | None = None
    events: RoundEvents | None = field(default=None, repr=False)


def agent_thread_id(plugin: str, name: str, inbox_id: str) -> str:
    """The same for every call a plugin makes under ``name`` in one round, so
    a call after a restart finds the conversation the one before it left."""
    return f"plugin:{plugin}:{name}:{inbox_id}"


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

    Raises what the agent raises once the harness's retries are used up, and
    ``DeadlinePassed`` when ``request.deadline`` passes first.
    """
    from harness.deepagents import retry
    from harness.deepagents.middleware.deadline import DeadlineMiddleware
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
    deadline = None
    if request.deadline is not None:
        deadline = DeadlineMiddleware(deadline=request.deadline, what=what)
        middleware.append(deadline)
    if not request.subagents:
        middleware.append(ToolExclusionMiddleware(excluded=frozenset({"task"})))

    def build_agent() -> DeepAgentSession[Any]:
        if deadline is not None:
            # Before a session exists, so an agent that is out of time claims
            # no thread. Each retry comes here again, after its sleep.
            deadline.check()
        return DeepAgentSession(
            events=request.events,
            model=model,
            thread_id=request.thread_id,
            workspace_dir=request.workspace,
            system_prompt=request.system_prompt,
            middleware=middleware or None,
            response_format=request.output,
            durable=request.resume,
            shell_env=dict(request.shell_env) or None,
        )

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
            # A saved conversation is one a restart interrupted: go on with
            # it, and do not send the prompt on top of what it already did.
            resume_prior_state=request.resume,
        )
    return result if request.output is not None else _final_text(result)
