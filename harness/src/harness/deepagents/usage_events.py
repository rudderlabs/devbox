"""UsageEventsHandler — one structured stdout event per model call and tool call.

A LangChain callback handler that ``DeepAgentSession.run`` puts in the run
config. LangChain calls it for the main agent and, because the run config
propagates into the graphs the ``task`` tool invokes, for every subagent too.
Each model call ends in one ``harness.model_usage`` line and each tool call in
one ``harness.tool_duration`` line, rendered by :mod:`harness.obs` with the
identity of the enclosing ``timed_stage`` block, so log queries can sum tokens
by stage, agent and task the same way they sum stage durations.

The ``LoggingMiddleware`` ``usage:`` line is unchanged: it is the readable
session log, and it sees only the main agent. This handler is the queryable
one. It never alters the run: every hook swallows its own errors, and LangChain
would log and continue even if one escaped (``raise_error`` is false).
"""

from __future__ import annotations

import threading
import time
from collections.abc import Mapping
from typing import Any
from uuid import UUID

from langchain_core.callbacks import BaseCallbackHandler

from harness import obs

_MAIN_AGENT = "main"


def _usage_fields(response: Any) -> dict[str, int]:
    """Sum ``usage_metadata`` over the response's generations.

    Returns ``{}`` when no generation carries usage, so the event says nothing
    about tokens rather than reporting zeros for a call whose usage the provider
    did not return.
    """
    totals: dict[str, int] = {}
    found = False
    for generations in getattr(response, "generations", None) or []:
        for generation in generations:
            message = getattr(generation, "message", None)
            usage = getattr(message, "usage_metadata", None)
            if not isinstance(usage, Mapping):
                continue
            found = True
            for key in ("input_tokens", "output_tokens", "total_tokens"):
                totals[key] = totals.get(key, 0) + int(usage.get(key) or 0)
            input_details = usage.get("input_token_details") or {}
            output_details = usage.get("output_token_details") or {}
            for key, details, name in (
                ("cache_read_tokens", input_details, "cache_read"),
                ("cache_creation_tokens", input_details, "cache_creation"),
                ("reasoning_tokens", output_details, "reasoning"),
            ):
                value = details.get(name) if isinstance(details, Mapping) else None
                if value is not None:
                    totals[key] = totals.get(key, 0) + int(value)
    return totals if found else {}


def _model_name(response: Any, started: Mapping[str, Any]) -> str:
    for generations in getattr(response, "generations", None) or []:
        for generation in generations:
            message = getattr(generation, "message", None)
            metadata = getattr(message, "response_metadata", None) or {}
            name = metadata.get("model_name") or metadata.get("model")
            if name:
                return str(name)
    llm_output = getattr(response, "llm_output", None) or {}
    return str(llm_output.get("model_name") or started.get("model") or "")


class UsageEventsHandler(BaseCallbackHandler):
    """Emit ``harness.model_usage`` and ``harness.tool_duration`` events."""

    # Not ``ignore_agent``: langchain-core gates tool callbacks on that flag.
    ignore_chain = True
    ignore_retriever = True
    ignore_retry = True
    ignore_custom_event = True

    def __init__(self, *, thread_id: str) -> None:
        self._thread_id = thread_id
        self._lock = threading.Lock()
        self._models: dict[UUID, dict[str, Any]] = {}
        self._tools: dict[UUID, dict[str, Any]] = {}

    # -- shared -----------------------------------------------------------

    def _identity(self) -> dict[str, str]:
        fields = {"harness_stage": "", "harness_run_id": "", "harness_task_key": ""}
        fields.update(obs.current_stage())
        fields["harness_sandbox_id"] = obs.sandbox_id()
        fields["thread_id"] = self._thread_id
        return fields

    def _start(
        self, table: dict[UUID, dict[str, Any]], run_id: UUID, **fields: Any
    ) -> None:
        with self._lock:
            table[run_id] = {"started": time.monotonic(), **fields}

    def _finish(
        self, table: dict[UUID, dict[str, Any]], run_id: UUID
    ) -> tuple[dict[str, Any], float]:
        with self._lock:
            started = table.pop(run_id, None)
        if started is None:
            return {}, 0.0
        return started, round((time.monotonic() - started["started"]) * 1000.0, 3)

    # -- model calls ------------------------------------------------------

    def on_chat_model_start(
        self,
        serialized: dict[str, Any] | None,
        messages: Any,
        *,
        run_id: UUID,
        parent_run_id: UUID | None = None,
        tags: list[str] | None = None,
        metadata: dict[str, Any] | None = None,
        **kwargs: Any,
    ) -> None:
        self._model_started(run_id, metadata)

    def on_llm_start(
        self,
        serialized: dict[str, Any] | None,
        prompts: list[str],
        *,
        run_id: UUID,
        parent_run_id: UUID | None = None,
        tags: list[str] | None = None,
        metadata: dict[str, Any] | None = None,
        **kwargs: Any,
    ) -> None:
        self._model_started(run_id, metadata)

    def _model_started(self, run_id: UUID, metadata: Mapping[str, Any] | None) -> None:
        try:
            metadata = metadata or {}
            self._start(
                self._models,
                run_id,
                agent=str(metadata.get("lc_agent_name") or _MAIN_AGENT),
                model=str(metadata.get("ls_model_name") or ""),
            )
        except Exception:  # noqa: S110 — telemetry never aborts the run
            pass

    def on_llm_end(
        self,
        response: Any,
        *,
        run_id: UUID,
        parent_run_id: UUID | None = None,
        **kwargs: Any,
    ) -> None:
        try:
            started, duration_ms = self._finish(self._models, run_id)
            obs.log_event(
                obs.MODEL_USAGE_EVENT,
                **self._identity(),
                agent=started.get("agent", _MAIN_AGENT),
                model=_model_name(response, started),
                outcome="ok",
                duration_ms=duration_ms,
                **_usage_fields(response),
            )
        except Exception:  # noqa: S110 — telemetry never aborts the run
            pass

    def on_llm_error(
        self,
        error: BaseException,
        *,
        run_id: UUID,
        parent_run_id: UUID | None = None,
        **kwargs: Any,
    ) -> None:
        try:
            started, duration_ms = self._finish(self._models, run_id)
            obs.log_event(
                obs.MODEL_USAGE_EVENT,
                **self._identity(),
                agent=started.get("agent", _MAIN_AGENT),
                model=str(started.get("model") or ""),
                outcome="error",
                error_type=type(error).__name__,
                duration_ms=duration_ms,
            )
        except Exception:  # noqa: S110 — telemetry never aborts the run
            pass

    # -- tool calls -------------------------------------------------------

    def on_tool_start(
        self,
        serialized: dict[str, Any] | None,
        input_str: str,
        *,
        run_id: UUID,
        parent_run_id: UUID | None = None,
        tags: list[str] | None = None,
        metadata: dict[str, Any] | None = None,
        inputs: dict[str, Any] | None = None,
        **kwargs: Any,
    ) -> None:
        try:
            metadata = metadata or {}
            name = str((serialized or {}).get("name") or kwargs.get("name") or "")
            fields: dict[str, Any] = {
                "tool": name,
                "agent": str(metadata.get("lc_agent_name") or _MAIN_AGENT),
            }
            if name == "task" and isinstance(inputs, Mapping):
                fields["subagent"] = str(inputs.get("subagent_type") or "")
            self._start(self._tools, run_id, **fields)
        except Exception:  # noqa: S110 — telemetry never aborts the run
            pass

    def on_tool_end(
        self,
        output: Any,
        *,
        run_id: UUID,
        parent_run_id: UUID | None = None,
        **kwargs: Any,
    ) -> None:
        try:
            started, duration_ms = self._finish(self._tools, run_id)
            status = getattr(output, "status", None)
            self._tool_event(
                started,
                duration_ms,
                outcome="error" if status == "error" else "ok",
            )
        except Exception:  # noqa: S110 — telemetry never aborts the run
            pass

    def on_tool_error(
        self,
        error: BaseException,
        *,
        run_id: UUID,
        parent_run_id: UUID | None = None,
        **kwargs: Any,
    ) -> None:
        try:
            started, duration_ms = self._finish(self._tools, run_id)
            self._tool_event(
                started,
                duration_ms,
                outcome="error",
                error_type=type(error).__name__,
            )
        except Exception:  # noqa: S110 — telemetry never aborts the run
            pass

    def _tool_event(
        self, started: Mapping[str, Any], duration_ms: float, **fields: Any
    ) -> None:
        event: dict[str, Any] = {
            **self._identity(),
            "tool": started.get("tool", ""),
            "agent": started.get("agent", _MAIN_AGENT),
            "duration_ms": duration_ms,
            **fields,
        }
        if "subagent" in started:
            event["subagent"] = started["subagent"]
        obs.log_event(obs.TOOL_DURATION_EVENT, **event)
