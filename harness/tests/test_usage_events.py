"""Unit tests for deepagents.usage_events.UsageEventsHandler — no real model calls.

The hooks read only ``usage_metadata``/``response_metadata`` off the
generations and the tool name off the serialized tool, so most tests call them
directly with fakes. Two tests drive the handler through LangChain's own fake
chat model and ``@tool`` to pin the callback signatures of the installed
``langchain-core``.
"""

from __future__ import annotations

import os
import unittest
from unittest.mock import patch
from uuid import uuid4

from langchain_core.language_models.fake_chat_models import (
    FakeMessagesListChatModel,
)
from langchain_core.messages import AIMessage, ToolMessage
from langchain_core.outputs import ChatGeneration, LLMResult
from langchain_core.tools import tool

from harness import obs
from harness.deepagents.usage_events import UsageEventsHandler
from harness.stages import Stage

USAGE = {
    "input_tokens": 26453,
    "output_tokens": 674,
    "total_tokens": 27127,
    "input_token_details": {"cache_read": 22159},
    "output_token_details": {"reasoning": 512},
}


def _result(*messages: AIMessage) -> LLMResult:
    return LLMResult(generations=[[ChatGeneration(message=m) for m in messages]])


class TestModelUsage(unittest.TestCase):
    def setUp(self) -> None:
        env = patch.dict(os.environ, {"SANDBOX_ID": "sbx-0"})
        env.start()
        self.addCleanup(env.stop)
        self.handler = UsageEventsHandler(thread_id="thread-1")
        logged = patch.object(obs, "log_event")
        self.log = logged.start()
        self.addCleanup(logged.stop)

    def _only_event(self) -> tuple[str, dict]:
        self.log.assert_called_once()
        return self.log.call_args.args[0], self.log.call_args.kwargs

    def test_emits_usage_with_stage_identity(self) -> None:
        run_id = uuid4()
        message = AIMessage(
            content="ok",
            usage_metadata=USAGE,
            response_metadata={"model_name": "gpt-test"},
        )
        with obs.timed_stage(Stage.PLANNING, run_id="r-1", task_key="ABC-1"):
            self.handler.on_chat_model_start(
                {}, [], run_id=run_id, metadata={"ls_model_name": "cfg-model"}
            )
            self.handler.on_llm_end(_result(message), run_id=run_id)
        self.log.reset_mock()  # drop the stage_duration call made on exit
        # Re-run the end inside the stage to capture only the usage event.
        with obs.timed_stage(Stage.PLANNING, run_id="r-1", task_key="ABC-1"):
            self.handler.on_chat_model_start({}, [], run_id=run_id, metadata={})
            self.handler.on_llm_end(_result(message), run_id=run_id)
            event, fields = self._only_event()
        self.assertEqual(event, obs.MODEL_USAGE_EVENT)
        self.assertEqual(event, "harness.model_usage")
        self.assertEqual(fields["harness_stage"], "planning")
        self.assertEqual(fields["harness_run_id"], "r-1")
        self.assertEqual(fields["harness_task_key"], "ABC-1")
        self.assertEqual(fields["harness_sandbox_id"], "sbx-0")
        self.assertEqual(fields["thread_id"], "thread-1")
        self.assertEqual(fields["agent"], "main")
        self.assertEqual(fields["model"], "gpt-test")
        self.assertEqual(fields["outcome"], "ok")
        self.assertEqual(fields["input_tokens"], 26453)
        self.assertEqual(fields["output_tokens"], 674)
        self.assertEqual(fields["total_tokens"], 27127)
        self.assertEqual(fields["cache_read_tokens"], 22159)
        self.assertEqual(fields["reasoning_tokens"], 512)
        self.assertNotIn("cache_creation_tokens", fields)
        self.assertGreaterEqual(fields["duration_ms"], 0.0)

    def test_subagent_name_comes_from_run_metadata(self) -> None:
        run_id = uuid4()
        self.handler.on_chat_model_start(
            {}, [], run_id=run_id, metadata={"lc_agent_name": "reviewer"}
        )
        self.handler.on_llm_end(
            _result(AIMessage(content="", usage_metadata=USAGE)), run_id=run_id
        )
        _event, fields = self._only_event()
        self.assertEqual(fields["agent"], "reviewer")

    def test_outside_a_stage_identity_fields_are_empty_strings(self) -> None:
        run_id = uuid4()
        self.handler.on_chat_model_start({}, [], run_id=run_id, metadata={})
        self.handler.on_llm_end(_result(AIMessage(content="")), run_id=run_id)
        _event, fields = self._only_event()
        self.assertEqual(fields["harness_stage"], "")
        self.assertEqual(fields["harness_run_id"], "")
        self.assertEqual(fields["harness_task_key"], "")

    def test_no_usage_metadata_emits_no_token_fields(self) -> None:
        run_id = uuid4()
        self.handler.on_chat_model_start({}, [], run_id=run_id, metadata={})
        self.handler.on_llm_end(_result(AIMessage(content="plain")), run_id=run_id)
        _event, fields = self._only_event()
        self.assertEqual(fields["outcome"], "ok")
        for key in ("input_tokens", "output_tokens", "total_tokens"):
            self.assertNotIn(key, fields)

    def test_model_falls_back_to_config_model_name(self) -> None:
        run_id = uuid4()
        self.handler.on_chat_model_start(
            {}, [], run_id=run_id, metadata={"ls_model_name": "cfg-model"}
        )
        self.handler.on_llm_end(_result(AIMessage(content="")), run_id=run_id)
        _event, fields = self._only_event()
        self.assertEqual(fields["model"], "cfg-model")

    def test_end_without_start_still_emits(self) -> None:
        self.handler.on_llm_end(
            _result(AIMessage(content="", usage_metadata=USAGE)), run_id=uuid4()
        )
        _event, fields = self._only_event()
        self.assertEqual(fields["agent"], "main")
        self.assertEqual(fields["duration_ms"], 0.0)
        self.assertEqual(fields["total_tokens"], 27127)

    def test_error_emits_outcome_error(self) -> None:
        run_id = uuid4()
        self.handler.on_chat_model_start(
            {}, [], run_id=run_id, metadata={"ls_model_name": "m"}
        )
        self.handler.on_llm_error(TimeoutError("slow"), run_id=run_id)
        event, fields = self._only_event()
        self.assertEqual(event, "harness.model_usage")
        self.assertEqual(fields["outcome"], "error")
        self.assertEqual(fields["error_type"], "TimeoutError")
        self.assertEqual(fields["model"], "m")
        self.assertNotIn("total_tokens", fields)

    def test_logging_failure_never_raises(self) -> None:
        self.log.side_effect = RuntimeError("sink down")
        run_id = uuid4()
        self.handler.on_chat_model_start({}, [], run_id=run_id, metadata={})
        self.handler.on_llm_end(_result(AIMessage(content="")), run_id=run_id)
        self.handler.on_llm_error(ValueError("x"), run_id=uuid4())
        self.handler.on_tool_start({"name": "shell"}, "", run_id=run_id)
        self.handler.on_tool_end("done", run_id=run_id)

    def test_real_chat_model_invocation_fires_the_hooks(self) -> None:
        model = FakeMessagesListChatModel(
            responses=[AIMessage(content="hi", usage_metadata=USAGE)]
        )
        model.invoke(
            "hello",
            config={
                "callbacks": [self.handler],
                "metadata": {"lc_agent_name": "planner"},
            },
        )
        event, fields = self._only_event()
        self.assertEqual(event, "harness.model_usage")
        self.assertEqual(fields["agent"], "planner")
        self.assertEqual(fields["total_tokens"], 27127)


class TestToolDuration(unittest.TestCase):
    def setUp(self) -> None:
        env = patch.dict(os.environ, {"SANDBOX_ID": "sbx-0"})
        env.start()
        self.addCleanup(env.stop)
        self.handler = UsageEventsHandler(thread_id="thread-1")
        logged = patch.object(obs, "log_event")
        self.log = logged.start()
        self.addCleanup(logged.stop)

    def _only_event(self) -> tuple[str, dict]:
        self.log.assert_called_once()
        return self.log.call_args.args[0], self.log.call_args.kwargs

    def test_emits_tool_name_agent_and_outcome(self) -> None:
        run_id = uuid4()
        self.handler.on_tool_start(
            {"name": "shell"},
            "ls",
            run_id=run_id,
            metadata={"lc_agent_name": "worker"},
        )
        self.handler.on_tool_end(
            ToolMessage(content="ok", tool_call_id="1"), run_id=run_id
        )
        event, fields = self._only_event()
        self.assertEqual(event, obs.TOOL_DURATION_EVENT)
        self.assertEqual(event, "harness.tool_duration")
        self.assertEqual(fields["tool"], "shell")
        self.assertEqual(fields["agent"], "worker")
        self.assertEqual(fields["outcome"], "ok")
        self.assertEqual(fields["thread_id"], "thread-1")
        self.assertNotIn("subagent", fields)
        self.assertGreaterEqual(fields["duration_ms"], 0.0)

    def test_task_tool_records_subagent_type(self) -> None:
        run_id = uuid4()
        self.handler.on_tool_start(
            {"name": "task"},
            "",
            run_id=run_id,
            inputs={"subagent_type": "reviewer", "description": "..."},
        )
        self.handler.on_tool_end(
            ToolMessage(content="done", tool_call_id="1"), run_id=run_id
        )
        _event, fields = self._only_event()
        self.assertEqual(fields["tool"], "task")
        self.assertEqual(fields["subagent"], "reviewer")

    def test_error_status_tool_message_is_an_error_outcome(self) -> None:
        run_id = uuid4()
        self.handler.on_tool_start({"name": "shell"}, "", run_id=run_id)
        self.handler.on_tool_end(
            ToolMessage(content="boom", tool_call_id="1", status="error"),
            run_id=run_id,
        )
        _event, fields = self._only_event()
        self.assertEqual(fields["outcome"], "error")

    def test_raised_tool_error_carries_error_type(self) -> None:
        run_id = uuid4()
        self.handler.on_tool_start({"name": "shell"}, "", run_id=run_id)
        self.handler.on_tool_error(PermissionError("no"), run_id=run_id)
        _event, fields = self._only_event()
        self.assertEqual(fields["outcome"], "error")
        self.assertEqual(fields["error_type"], "PermissionError")

    def test_real_tool_invocation_fires_the_hooks(self) -> None:
        @tool
        def echo(text: str) -> str:
            """Echo the text."""
            return text

        with obs.timed_stage(Stage.IMPLEMENTATION, run_id="r-9", task_key="T-9"):
            echo.invoke({"text": "x"}, config={"callbacks": [self.handler]})
            event, fields = self._only_event()
        self.assertEqual(event, "harness.tool_duration")
        self.assertEqual(fields["tool"], "echo")
        self.assertEqual(fields["harness_stage"], "implementation")
        self.assertEqual(fields["harness_task_key"], "T-9")


if __name__ == "__main__":
    unittest.main()
