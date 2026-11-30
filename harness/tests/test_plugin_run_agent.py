"""Tests for ctx.run_agent: a plugin running an agent of its own.

The tests in ``RunAgentCallTests`` and ``RunAgentInHooksTests`` answer the
call with a function, the way a plugin's own tests do. The rest run the real
deepagents graph and SQLite checkpointer with a scripted model, so only
inference is replaced.
"""

from __future__ import annotations

import contextvars
import os
import tempfile
import threading
import time
import unittest
from collections.abc import Callable
from pathlib import Path
from typing import Any, ClassVar
from unittest.mock import patch

from pydantic import BaseModel, ValidationError

from harness.deepagents.checkpointer import _reset_checkpointer, init_checkpointer
from harness.deepagents.file_logging import setup_session_file_logging
from harness.deepagents.middleware.deadline import DeadlinePassed
from harness.deepagents.registry import _reset as _reset_registry
from harness.events import RoundEvents
from harness.plugins import (
    HOOKS,
    AgentOutput,
    HookSpec,
    Plugin,
    PluginContext,
    TaskInfo,
    hook,
    round_plugins,
)
from harness.plugins.testing import AgentRequest, registry_for

TASK = TaskInfo(task_key="ABC-1", inbox_id="inbox-1", run_id="run-1")


class Suites(AgentOutput):
    suites: list[str]


class PlainModel(BaseModel):
    suites: list[str]


class Chooser(Plugin):
    """Runs an agent after planning and returns its answer as data."""

    name = "acme.chooser"
    requires_api = 1
    errors: ClassVar[list[BaseException]] = []

    @hook("after_planning")
    def choose(self, ctx: PluginContext, plan: dict[str, Any]) -> Any:
        answer = ctx.run_agent(
            f"Choose the test suites for: {plan['task']}",
            name="choose",
            output=Suites,
            model_stage="planning",
        )
        return {"suites": answer.suites}

    @hook("after_implementation")
    def verify(
        self, ctx: PluginContext, plan: dict[str, Any], implementation: dict[str, Any]
    ) -> Any:
        try:
            return {"report": ctx.run_agent("Verify the change.", name="verify")}
        except BaseException as exc:
            Chooser.errors.append(exc)
            raise


def _plan() -> dict[str, Any]:
    return {"task": "Do the thing", "repos": [], "inbox_id": "inbox-1"}


class RunAgentTestCase(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        (self.root / "workspace").mkdir()
        self.requests: list[AgentRequest] = []
        self.answer: Any = "done"
        Chooser.errors = []

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _answer(self, request: AgentRequest) -> Any:
        self.requests.append(request)
        if isinstance(self.answer, BaseException):
            raise self.answer
        return self.answer

    def ctx(self, *, task: TaskInfo | None = TASK, **fields: Any) -> PluginContext:
        registry = registry_for([Chooser], root=self.root, agents=self._answer)
        ctx = registry.context(registry.plugins[0], task=task)
        return ctx if not fields else _replace(ctx, **fields)


def _replace(ctx: PluginContext, **fields: Any) -> PluginContext:
    import dataclasses

    return dataclasses.replace(ctx, **fields)


class RunAgentCallTests(RunAgentTestCase):
    def test_returns_the_agents_text(self) -> None:
        self.answer = "All good."
        self.assertEqual(self.ctx().run_agent("Check it.", name="check"), "All good.")

    def test_the_request_names_the_plugin_the_agent_and_the_round(self) -> None:
        self.ctx().run_agent(
            "Check it.",
            name="check",
            system_prompt="You check things.",
            model_stage="review",
            model="some-model",
            reasoning_effort="low",
            resume=True,
            subagents=False,
            shell_env={"STACK_URL": "http://127.0.0.1:1"},
        )
        (request,) = self.requests
        self.assertEqual(request.plugin, "acme.chooser")
        self.assertEqual(request.name, "check")
        self.assertEqual(request.prompt, "Check it.")
        self.assertEqual(request.system_prompt, "You check things.")
        self.assertIsNone(request.output)
        self.assertEqual(request.model_stage, "review")
        self.assertEqual(request.model, "some-model")
        self.assertEqual(request.reasoning_effort, "low")
        self.assertTrue(request.resume)
        self.assertFalse(request.subagents)
        self.assertEqual(request.shell_env, {"STACK_URL": "http://127.0.0.1:1"})
        self.assertEqual(request.thread_id, "plugin:acme.chooser:check:inbox-1")
        self.assertEqual(request.workspace, self.root / "workspace")

    def test_defaults(self) -> None:
        self.ctx().run_agent("Check it.", name="check")
        (request,) = self.requests
        self.assertIsNone(request.system_prompt)
        self.assertEqual(request.model_stage, "implementation")
        self.assertIsNone(request.model)
        self.assertIsNone(request.reasoning_effort)
        self.assertFalse(request.resume)
        self.assertTrue(request.subagents)
        self.assertEqual(request.shell_env, {})
        # Not called through a hook, so no budget ends.
        self.assertIsNone(request.deadline)

    def test_an_answer_that_fits_output_comes_back_as_that_model(self) -> None:
        for answer in ({"suites": ["unit"]}, Suites(suites=["unit"])):
            with self.subTest(answer=type(answer).__name__):
                self.answer = answer
                result = self.ctx().run_agent("Choose.", name="choose", output=Suites)
                self.assertIsInstance(result, Suites)
                self.assertEqual(result.suites, ["unit"])

    def test_agent_output_gives_a_closed_schema_with_every_field_required(
        self,
    ) -> None:
        class Inner(AgentOutput):
            path: str
            note: str | None = None

        class Report(AgentOutput):
            passed: bool = False
            files: list[Inner]

        schema = Report.model_json_schema()
        self.assertEqual(schema["required"], ["passed", "files"])
        self.assertIs(schema["additionalProperties"], False)
        self.assertNotIn("default", schema["properties"]["passed"])
        inner = schema["$defs"]["Inner"]
        self.assertEqual(inner["required"], ["path", "note"])
        self.assertIs(inner["additionalProperties"], False)
        with self.assertRaises(ValidationError):
            Report.model_validate({"passed": True, "files": [], "extra": 1})

    def test_an_answer_that_does_not_fit_output_raises(self) -> None:
        self.answer = {"suites": "unit"}
        with self.assertRaises(ValidationError):
            self.ctx().run_agent("Choose.", name="choose", output=Suites)

    def test_an_answer_that_is_not_text_raises_without_output(self) -> None:
        self.answer = {"suites": ["unit"]}
        with self.assertRaisesRegex(TypeError, "not text"):
            self.ctx().run_agent("Choose.", name="choose")

    def test_what_the_agent_raises_the_call_raises(self) -> None:
        self.answer = RuntimeError("model is down")
        with self.assertRaisesRegex(RuntimeError, "model is down"):
            self.ctx().run_agent("Check it.", name="check")

    def test_outside_a_task_it_raises(self) -> None:
        with self.assertRaisesRegex(RuntimeError, "runs for a task"):
            self.ctx(task=None).run_agent("Check it.", name="check")
        self.assertEqual(self.requests, [])

    def test_bad_arguments_raise_before_any_agent_runs(self) -> None:
        ctx = self.ctx()
        bad: list[tuple[type[Exception], dict[str, Any]]] = [
            (ValueError, {"name": "../escape"}),
            (ValueError, {"name": "Has Spaces"}),
            (ValueError, {"name": "check", "prompt": "   "}),
            (TypeError, {"name": "check", "system_prompt": 3}),
            (TypeError, {"name": "check", "output": dict}),
            (TypeError, {"name": "check", "output": PlainModel}),
            (TypeError, {"name": "check", "output": Suites(suites=[])}),
            (ValueError, {"name": "check", "model_stage": "verification"}),
            (ValueError, {"name": "check", "model_stage": "PLANNING"}),
            (TypeError, {"name": "check", "shell_env": {"PORT": 8080}}),
        ]
        for error, kwargs in bad:
            with self.subTest(kwargs=kwargs):
                prompt = kwargs.pop("prompt", "Check it.")
                with self.assertRaises(error):
                    ctx.run_agent(prompt, **kwargs)
        self.assertEqual(self.requests, [])

    def test_without_agents_a_test_registry_runs_no_agent(self) -> None:
        registry = registry_for([Chooser], root=self.root)
        ctx = registry.context(registry.plugins[0], task=TASK)
        with self.assertRaisesRegex(RuntimeError, "pass agents= to registry_for"):
            ctx.run_agent("Check it.", name="check")


class RunAgentInHooksTests(RunAgentTestCase):
    def round(self):
        registry = registry_for([Chooser], root=self.root, agents=self._answer)
        return round_plugins(
            registry, task_key="ABC-1", inbox_id="inbox-1", run_id="run-1", events=None
        )

    def test_a_hook_returns_what_its_agent_answered(self) -> None:
        self.answer = {"suites": ["unit", "e2e"]}
        plan = self.round().after_planning(_plan())
        self.assertEqual(
            plan["extensions"], {"acme.chooser": {"suites": ["unit", "e2e"]}}
        )
        (request,) = self.requests
        self.assertEqual(request.prompt, "Choose the test suites for: Do the thing")
        self.assertIs(request.output, Suites)

    def test_the_request_carries_the_end_of_the_hooks_budget(self) -> None:
        self.answer = {"suites": []}
        before = time.monotonic()
        self.round().after_planning(_plan())
        (request,) = self.requests
        budget = HOOKS["after_planning"].budget_seconds
        self.assertGreaterEqual(request.deadline, before + budget)
        self.assertLessEqual(request.deadline, time.monotonic() + budget)

    def test_a_hook_runs_in_a_copy_of_the_callers_context(self) -> None:
        # A trace span is found through the context, so an agent's span
        # belongs to the stage that called the hook only if the hook's thread
        # has the caller's.
        var: contextvars.ContextVar[str] = contextvars.ContextVar("stage")
        var.set("planning")
        seen: list[str] = []

        def answer(request: AgentRequest) -> Any:
            seen.append(var.get("none"))
            var.set("changed in the hook")
            return {"suites": []}

        registry = registry_for([Chooser], root=self.root, agents=answer)
        round_plugins(
            registry, task_key="ABC-1", inbox_id="inbox-1", run_id="run-1", events=None
        ).after_planning(_plan())
        self.assertEqual(seen, ["planning"])
        self.assertEqual(var.get(), "planning")

    def test_a_failed_agent_fails_the_hook_and_not_the_round(self) -> None:
        self.answer = RuntimeError("model is down")
        with self.assertLogs("harness.plugins", level="ERROR") as logs:
            plan = self.round().after_planning(_plan())
        self.assertNotIn("extensions", plan)
        self.assertIn("after_planning failed (ignored)", "\n".join(logs.output))


class _Died(BaseException):
    """The daemon dying in the middle of an agent's work."""


def _tool_call(name: str, args: dict[str, Any], call_id: str = "call-1") -> Any:
    from langchain_core.messages import AIMessage

    return AIMessage(
        content="",
        tool_calls=[{"name": name, "args": args, "id": call_id, "type": "tool_call"}],
    )


def _scripted_model(
    script: Callable[[list[Any]], Any],
    *,
    seen: list[list[Any]],
    tools: list[list[str]],
    bound: list[dict[str, Any]],
) -> Any:
    """A model whose every answer is ``script(messages)``. Records each prompt
    it gets in ``seen`` and the names of the tools it is given in ``tools``."""
    from langchain_core.language_models import BaseChatModel
    from langchain_core.outputs import ChatGeneration, ChatResult

    class ScriptedModel(BaseChatModel):
        @property
        def _llm_type(self) -> str:
            return "scripted"

        def bind_tools(self, given, **kwargs):
            tools.append([
                t.get("name") if isinstance(t, dict) else getattr(t, "name", None)
                for t in given
            ])
            bound.append(kwargs)
            return self

        def _generate(self, messages, stop=None, run_manager=None, **kwargs):
            seen.append(list(messages))
            return ChatResult(generations=[ChatGeneration(message=script(messages))])

    return ScriptedModel()


class RealAgentTestCase(unittest.TestCase):
    """ctx.run_agent on the real graph, with a scripted model."""

    def setUp(self) -> None:
        _reset_registry()
        _reset_checkpointer()
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.workspace = self.root / "workspace"
        self.workspace.mkdir()
        init_checkpointer(self.root / "cp.db")
        self.seen: list[list[Any]] = []
        self.tools: list[list[str]] = []
        self.bound: list[dict[str, Any]] = []
        self.script: Callable[[list[Any]], Any] = lambda messages: _text("done")
        self.built: list[dict[str, Any]] = []
        Chooser.errors = []

        saved = {
            name: os.environ.pop(name)
            for name in list(os.environ)
            if name.startswith(("HARNESS_", "DEVBOX_"))
        }
        self.addCleanup(os.environ.update, saved)
        self.addCleanup(
            lambda: [
                os.environ.pop(name)
                for name in list(os.environ)
                if name.startswith(("HARNESS_", "DEVBOX_"))
            ]
        )

        def build_model(**kwargs: Any) -> Any:
            self.built.append(kwargs)
            return _scripted_model(
                lambda messages: self.script(messages),
                seen=self.seen,
                tools=self.tools,
                bound=self.bound,
            )

        for target, replacement in (
            ("harness.deepagents.model.build_model", build_model),
            (
                "harness.deepagents.session.setup_session_file_logging",
                lambda thread_id: setup_session_file_logging(
                    thread_id, self.root / "logs"
                ),
            ),
        ):
            patcher = patch(target, side_effect=replacement)
            patcher.start()
            self.addCleanup(patcher.stop)

        # The harness's own runner: no ``agents`` stand-in.
        self.registry = registry_for([Chooser], root=self.root)
        self.registry.agent_runner = None

    def tearDown(self) -> None:
        _reset_registry()
        _reset_checkpointer()
        self._tmp.cleanup()

    def ctx(self, *, deadline: float | None = None, events=None) -> PluginContext:
        ctx = self.registry.context(self.registry.plugins[0], task=TASK, events=events)
        return _replace(ctx, _deadline=deadline)

    def human_texts(self, messages: list[Any]) -> list[str]:
        return [m.content for m in messages if m.type == "human"]

    def system_text(self, messages: list[Any]) -> str:
        return "\n".join(
            m.content if isinstance(m.content, str) else str(m.content)
            for m in messages
            if m.type == "system"
        )


def _text(content: str) -> Any:
    from langchain_core.messages import AIMessage

    return AIMessage(content=content)


class RealAgentTests(RealAgentTestCase):
    def test_runs_the_prompt_and_returns_the_last_messages_text(self) -> None:
        self.script = lambda messages: _text("The change holds.")
        answer = self.ctx().run_agent(
            "Verify the change.", name="verify", system_prompt="You verify changes."
        )
        self.assertEqual(answer, "The change holds.")
        (messages,) = self.seen
        self.assertEqual(self.human_texts(messages), ["Verify the change."])
        self.assertIn("You verify changes.", self.system_text(messages))

    def test_text_in_content_blocks_is_joined(self) -> None:
        from langchain_core.messages import AIMessage

        self.script = lambda messages: AIMessage(
            content=[
                {"type": "reasoning", "summary": []},
                {"type": "text", "text": "It "},
                {"type": "text", "text": "holds."},
            ]
        )
        self.assertEqual(
            self.ctx().run_agent("Verify the change.", name="verify"), "It holds."
        )

    def test_output_comes_back_as_the_model_class(self) -> None:
        self.script = lambda messages: _text('{"suites": ["unit", "e2e"]}')
        answer = self.ctx().run_agent("Choose.", name="choose", output=Suites)
        self.assertEqual(answer, Suites(suites=["unit", "e2e"]))
        # The provider is asked for that structure, and to hold the model to it.
        response_format = self.bound[-1]["response_format"]
        self.assertIs(response_format["json_schema"]["strict"], True)
        self.assertEqual(
            response_format["json_schema"]["schema"]["required"], ["suites"]
        )

    def test_the_agent_works_in_the_workspace(self) -> None:
        target = self.workspace / "note.txt"

        def script(messages: list[Any]) -> Any:
            if any(m.type == "tool" for m in messages):
                return _text("written")
            return _tool_call(
                "write_file", {"file_path": str(target), "content": "from the agent"}
            )

        self.script = script
        self.assertEqual(self.ctx().run_agent("Write it.", name="write"), "written")
        self.assertEqual(target.read_text(), "from the agent")

    def test_model_settings_come_from_the_named_stage(self) -> None:
        os.environ["HARNESS_REVIEW_MODEL"] = "review-model"
        os.environ["HARNESS_REVIEW_REASONING_EFFORT"] = "low"
        self.ctx().run_agent("Check.", name="check", model_stage="review")
        self.assertEqual(
            self.built, [{"model": "review-model", "reasoning_effort": "low"}]
        )

    def test_model_and_effort_each_replace_the_stages_setting(self) -> None:
        os.environ["HARNESS_REVIEW_MODEL"] = "review-model"
        self.ctx().run_agent(
            "Check.", name="a", model_stage="review", reasoning_effort="MINIMAL"
        )
        self.ctx().run_agent("Check.", name="b", model_stage="review", model="other")
        self.assertEqual(
            self.built,
            [
                {"model": "review-model", "reasoning_effort": "minimal"},
                {"model": "other", "reasoning_effort": "high"},
            ],
        )

    def test_an_effort_the_provider_does_not_take_raises(self) -> None:
        with self.assertRaisesRegex(ValueError, "reasoning_effort 'max'"):
            self.ctx().run_agent("Check.", name="check", reasoning_effort="max")
        self.assertEqual(self.seen, [])

    def test_subagents_false_takes_the_task_tool_away(self) -> None:
        self.ctx().run_agent("Check.", name="with")
        self.assertIn("task", self.tools[-1])
        self.ctx().run_agent("Check.", name="without", subagents=False)
        self.assertNotIn("task", self.tools[-1])
        self.assertIn("execute", self.tools[-1])

    def test_the_agent_posts_progress_to_the_round(self) -> None:
        events = RoundEvents(
            events_file=self.root / "events.jsonl",
            events_lock=self.root / "events.lock",
            inbox_id="inbox-1",
            target_id="sess-1",
        )
        self.ctx(events=events).run_agent("Check.", name="check")
        self.assertIn("emit_progress", self.tools[-1])
        self.ctx().run_agent("Check.", name="quiet")
        self.assertNotIn("emit_progress", self.tools[-1])

    def test_shell_env_reaches_the_agents_commands(self) -> None:
        def script(messages: list[Any]) -> Any:
            results = [m for m in messages if m.type == "tool"]
            if results:
                return _text(str(results[-1].content))
            return _tool_call("execute", {"command": 'printf %s "$STACK_URL"'})

        self.script = script
        answer = self.ctx().run_agent(
            "Print it.", name="env", shell_env={"STACK_URL": "http://127.0.0.1:9"}
        )
        self.assertIn("http://127.0.0.1:9", answer)


class ResumeTests(RealAgentTestCase):
    def _die_after_one_step(self) -> None:
        """Run an agent that takes one step and then dies with the daemon."""

        def script(messages: list[Any]) -> Any:
            if any(m.type == "tool" for m in messages):
                raise _Died()
            return _tool_call("ls", {"path": str(self.workspace)})

        self.script = script

    def test_resume_continues_the_conversation_after_a_restart(self) -> None:
        self._die_after_one_step()
        with self.assertRaises(_Died):
            self.ctx().run_agent("Verify the change.", name="verify", resume=True)

        self.script = lambda messages: _text("verified")
        answer = self.ctx().run_agent("Verify the change.", name="verify", resume=True)

        self.assertEqual(answer, "verified")
        messages = self.seen[-1]
        humans = self.human_texts(messages)
        # The prompt once, from the first run, and then the harness's note.
        self.assertEqual(humans.count("Verify the change."), 1)
        self.assertIn("restarted", humans[-1])
        self.assertTrue(any(m.type == "tool" for m in messages))

    def test_without_resume_a_second_call_starts_from_nothing(self) -> None:
        self._die_after_one_step()
        with self.assertRaises(_Died):
            self.ctx().run_agent("Verify the change.", name="verify")

        self.script = lambda messages: _text("verified")
        self.ctx().run_agent("Verify the change.", name="verify")

        messages = self.seen[-1]
        self.assertEqual(self.human_texts(messages), ["Verify the change."])
        self.assertFalse(any(m.type == "tool" for m in messages))

    def test_two_names_are_two_conversations(self) -> None:
        self.script = lambda messages: _text("one")
        self.ctx().run_agent("First.", name="one", resume=True)
        self.script = lambda messages: _text("two")
        self.ctx().run_agent("Second.", name="two", resume=True)
        self.assertEqual(self.human_texts(self.seen[-1]), ["Second."])

    def test_a_name_in_use_cannot_run_twice_at_once(self) -> None:
        from harness.deepagents.registry import SessionConflictError

        started, release = threading.Event(), threading.Event()

        def script(messages: list[Any]) -> Any:
            started.set()
            release.wait(5)
            return _text("done")

        self.script = script
        first = threading.Thread(
            target=lambda: self.ctx().run_agent("Check.", name="check")
        )
        first.start()
        self.assertTrue(started.wait(5))
        try:
            with self.assertRaises(SessionConflictError):
                self.ctx().run_agent("Check.", name="check")
        finally:
            release.set()
            first.join(5)


class DeadlineTests(RealAgentTestCase):
    def test_an_agent_out_of_time_does_not_start(self) -> None:
        with self.assertRaises(DeadlinePassed):
            self.ctx(deadline=time.monotonic() - 1).run_agent("Check.", name="check")
        self.assertEqual(self.seen, [])
        # It claimed nothing: the same name runs once there is time.
        self.assertEqual(self.ctx().run_agent("Check.", name="check"), "done")

    def test_an_agent_stops_at_its_next_step_when_time_runs_out(self) -> None:
        target = self.workspace / "late.txt"
        deadline = time.monotonic() + 0.2

        def script(messages: list[Any]) -> Any:
            # The model answers after the deadline, asking for a write.
            while time.monotonic() < deadline:
                time.sleep(0.01)
            return _tool_call(
                "write_file", {"file_path": str(target), "content": "too late"}
            )

        self.script = script
        with self.assertRaisesRegex(DeadlinePassed, r"acme\.chooser: agent late"):
            self.ctx(deadline=deadline).run_agent("Write it.", name="late")
        self.assertFalse(target.exists())
        self.assertEqual(len(self.seen), 1)

    def test_a_hook_over_its_budget_leaves_no_agent_working(self) -> None:
        target = self.workspace / "late.txt"
        asked = threading.Event()

        def script(messages: list[Any]) -> Any:
            # Answer only once the hook's budget is over.
            time.sleep(0.3)
            asked.set()
            return _tool_call(
                "write_file", {"file_path": str(target), "content": "too late"}
            )

        self.script = script
        short = HookSpec(
            params=("ctx", "plan", "implementation"),
            budget_seconds=0.1,
            summary="",
            saves_result=True,
            pr_sections=True,
        )
        plugins = round_plugins(
            self.registry,
            task_key="ABC-1",
            inbox_id="inbox-1",
            run_id="run-1",
            events=None,
        )
        with (
            patch.dict(HOOKS, {"after_implementation": short}),
            self.assertLogs("harness.plugins", level="WARNING") as logs,
        ):
            merged = plugins.after_implementation(_plan(), {"repos": []})
            self.assertIn("still running", "\n".join(logs.output))
            self.assertNotIn("extensions", merged)
            # The hook's thread is left behind; its agent ends on its own.
            self.assertTrue(asked.wait(5))
            for _ in range(500):
                if Chooser.errors:
                    break
                time.sleep(0.01)
        self.assertEqual([type(e) for e in Chooser.errors], [DeadlinePassed])
        self.assertFalse(target.exists())


if __name__ == "__main__":
    unittest.main()
