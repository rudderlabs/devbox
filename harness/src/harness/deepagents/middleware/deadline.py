"""Stop an agent once a point in time has passed.

A plugin's agent runs inside a hook, and a hook has a time budget. When the
budget is used up the daemon moves on to the next stage. An agent has a shell
in the workspace, so one that kept working then would change files under the
stage that follows. This middleware ends it instead: its next model call or
tool call raises. A call already in flight finishes first.
"""

from __future__ import annotations

import time
from collections.abc import Awaitable, Callable
from typing import Any

from langchain.agents.middleware.types import (
    AgentMiddleware,
    ModelRequest,
    ModelResponse,
)
from langchain.tools.tool_node import ToolCallRequest
from langchain_core.messages import ToolMessage
from langgraph.types import Command


class DeadlinePassed(RuntimeError):
    """The agent's deadline passed, so its next step was not taken."""


class DeadlineMiddleware(AgentMiddleware[Any, Any, Any]):
    """Raises ``DeadlinePassed`` from the first model call or tool call that
    would start at or after ``deadline``, a ``time.monotonic()`` value."""

    def __init__(self, *, deadline: float, what: str) -> None:
        self.deadline = deadline
        self.what = what

    def check(self) -> None:
        if time.monotonic() >= self.deadline:
            raise DeadlinePassed(f"{self.what} is out of time; stopped")

    def wrap_model_call(
        self,
        request: ModelRequest[Any],
        handler: Callable[[ModelRequest[Any]], ModelResponse[Any]],
    ) -> ModelResponse[Any]:
        self.check()
        return handler(request)

    async def awrap_model_call(
        self,
        request: ModelRequest[Any],
        handler: Callable[[ModelRequest[Any]], Awaitable[ModelResponse[Any]]],
    ) -> ModelResponse[Any]:
        self.check()
        return await handler(request)

    def wrap_tool_call(
        self,
        request: ToolCallRequest,
        handler: Callable[[ToolCallRequest], ToolMessage | Command[Any]],
    ) -> ToolMessage | Command[Any]:
        self.check()
        return handler(request)

    async def awrap_tool_call(
        self,
        request: ToolCallRequest,
        handler: Callable[[ToolCallRequest], Awaitable[ToolMessage | Command[Any]]],
    ) -> ToolMessage | Command[Any]:
        self.check()
        return await handler(request)
