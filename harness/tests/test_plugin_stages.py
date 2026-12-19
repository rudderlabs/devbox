"""Tests for the stage hooks: saved results, extensions and PR sections."""

from __future__ import annotations

import contextlib
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from collections.abc import Mapping
from pathlib import Path
from typing import Any, ClassVar
from unittest.mock import patch

import harness.handlers.assignment as assignment_module
from harness.daemon import DaemonState, process_one_inbox_file
from harness.events import RoundEvents
from harness.plugins import (
    HOOKS,
    HookResult,
    HookSpec,
    Plugin,
    PluginContext,
    PrSection,
    RoundPlugins,
    TaskInfo,
    call_security_poc,
    hook,
    round_plugins,
)
from harness.plugins.testing import registry_for


def _plan() -> dict[str, Any]:
    return {
        "stage": "planning",
        "run_id": "run-1",
        "task": "Do the thing",
        "status": "completed",
        "task_key": "ABC-1",
        "repos": [],
        "planning_notes": "",
        "generated_at": "2026-01-01T00:00:00Z",
        "inbox_id": "inbox-1",
    }


def _impl() -> dict[str, Any]:
    return {
        "stage": "implementation",
        "run_id": "run-1",
        "task": "Do the thing",
        "status": "completed",
        "task_key": "ABC-1",
        "generated_at": "2026-01-01T00:00:00Z",
        "inbox_id": "inbox-1",
        "repos": [
            {
                "name": "repo-a",
                "path": "/workspace/repo-a",
                "changed_files": ["a.py"],
                "summary": "s",
                "commit_message": "feat: a",
                "pr_title": "A",
                "pr_body": "Body of the change.\n",
            }
        ],
    }


class Recorder(Plugin):
    """Handles every stage hook and records each call."""

    name = "acme.recorder"
    requires_api = 1
    calls: ClassVar[list[tuple[str, Any]]] = []
    before_planning_error: ClassVar[BaseException | None] = None
    planning_result: ClassVar[Any] = None
    implementation_result: ClassVar[Any] = None
    commit_result: ClassVar[Any] = None

    @hook("before_planning")
    def planning(self, ctx: PluginContext, task: str) -> None:
        Recorder.calls.append(("before_planning", (task, ctx.task)))
        if isinstance(Recorder.before_planning_error, BaseException):
            raise Recorder.before_planning_error

    @hook("after_planning")
    def planned(self, ctx: PluginContext, plan: dict[str, Any]) -> Any:
        Recorder.calls.append(("after_planning", ctx.task))
        plan["repos"].append("changed by the plugin")
        if isinstance(Recorder.planning_result, BaseException):
            raise Recorder.planning_result
        return Recorder.planning_result

    @hook("before_implementation")
    def starting(self, ctx: PluginContext, plan: dict[str, Any]) -> None:
        Recorder.calls.append(("before_implementation", plan.get("extensions")))

    @hook("after_implementation")
    def implemented(
        self, ctx: PluginContext, plan: dict[str, Any], implementation: dict[str, Any]
    ) -> Any:
        Recorder.calls.append(("after_implementation", plan.get("extensions")))
        ctx.say("  Checking the change  ")
        return Recorder.implementation_result

    @hook("before_commit")
    def committing(
        self, ctx: PluginContext, plan: dict[str, Any], implementation: dict[str, Any]
    ) -> Any:
        # The pull request body the hook was shown.
        Recorder.calls.append(("before_commit", implementation["repos"][0]["pr_body"]))
        if isinstance(Recorder.commit_result, BaseException):
            raise Recorder.commit_result
        return Recorder.commit_result


class FollowUps(Plugin):
    name = "acme.followups"
    requires_api = 1
    calls: ClassVar[list[tuple[str, Any]]] = []

    @hook("followup_start")
    def starting(self, ctx: PluginContext, kind: str) -> None:
        FollowUps.calls.append((kind, ctx.task))
        ctx.say("Getting ready")


class Second(Plugin):
    name = "acme.second"
    requires_api = 1

    @hook("after_planning")
    def planned(self, ctx: PluginContext, plan: dict[str, Any]) -> Any:
        return {"from": "second"}


class StageTestCase(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        Recorder.calls = []
        Recorder.before_planning_error = None
        Recorder.planning_result = None
        Recorder.implementation_result = None
        Recorder.commit_result = None
        self.registry = registry_for([Recorder, Second], root=self.root)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def round(self, inbox_id: str = "inbox-1", events=None) -> RoundPlugins:
        plugins = round_plugins(
            self.registry,
            task_key="ABC-1",
            inbox_id=inbox_id,
            run_id="run-1",
            events=events,
        )
        assert plugins is not None
        return plugins

    def called(self, hook_name: str) -> int:
        return sum(1 for name, _ in Recorder.calls if name == hook_name)


class TestBeforePlanning(StageTestCase):
    def test_the_hook_gets_the_task_text_every_time(self) -> None:
        task = TaskInfo(task_key="ABC-1", inbox_id="inbox-1", run_id="run-1")
        self.round().before_planning("Do the thing\n\nThe details.")
        self.round().before_planning("Do the thing\n\nThe details.")
        self.assertEqual(
            Recorder.calls,
            [("before_planning", ("Do the thing\n\nThe details.", task))] * 2,
        )
        # Nothing is saved for it: a restart calls it again.
        self.assertFalse((self.root / "state" / "_results").exists())

    def test_a_raising_hook_is_logged_and_planning_goes_on(self) -> None:
        Recorder.before_planning_error = RuntimeError("boom")
        with self.assertLogs("harness.plugins", level="ERROR"):
            self.round().before_planning("Do the thing")
        self.assertEqual(self.called("before_planning"), 1)


class TestAfterPlanning(StageTestCase):
    def test_data_lands_under_the_plugins_name(self) -> None:
        Recorder.planning_result = {"services": ["api"]}
        plan = _plan()
        merged = self.round().after_planning(plan)
        self.assertEqual(
            merged["extensions"],
            {"acme.recorder": {"services": ["api"]}, "acme.second": {"from": "second"}},
        )
        # The hook changed its copy; the harness's plan is untouched.
        self.assertEqual(plan, _plan())
        self.assertEqual(merged["repos"], [])

    def test_the_hook_gets_the_task(self) -> None:
        self.round().after_planning(_plan())
        self.assertEqual(
            Recorder.calls[0][1],
            TaskInfo(task_key="ABC-1", inbox_id="inbox-1", run_id="run-1"),
        )

    def test_no_data_leaves_the_plan_equal(self) -> None:
        registry = registry_for([Recorder], root=self.root / "alone")
        plugins = round_plugins(
            registry, task_key="ABC-1", inbox_id="inbox-1", run_id="r", events=None
        )
        self.assertEqual(plugins.after_planning(_plan()), _plan())

    def test_a_saved_result_is_reused_and_the_hook_not_called_again(self) -> None:
        Recorder.planning_result = {"n": 1}
        first = self.round().after_planning(_plan())
        Recorder.planning_result = {"n": 2}
        # A restarted daemon: a new registry over the same state directory.
        self.registry = registry_for([Recorder, Second], root=self.root)
        second = self.round().after_planning(first)
        self.assertEqual(self.called("after_planning"), 1)
        self.assertEqual(second["extensions"]["acme.recorder"], {"n": 1})
        self.assertEqual(second, first)

    def test_a_none_result_is_saved_too(self) -> None:
        self.round().after_planning(_plan())
        self.round().after_planning(_plan())
        self.assertEqual(self.called("after_planning"), 1)

    def test_another_assignment_calls_the_hook_again(self) -> None:
        Recorder.planning_result = {"n": 1}
        self.round("inbox-1").after_planning(_plan())
        self.round("inbox-2").after_planning(_plan())
        self.assertEqual(self.called("after_planning"), 2)

    def test_a_raising_hook_saves_nothing_and_runs_again(self) -> None:
        Recorder.planning_result = RuntimeError("boom")
        with self.assertLogs("harness.plugins", level="ERROR"):
            merged = self.round().after_planning(_plan())
        # The other plugin's data is still there.
        self.assertEqual(merged["extensions"], {"acme.second": {"from": "second"}})
        Recorder.planning_result = {"n": 1}
        merged = self.round().after_planning(merged)
        self.assertEqual(self.called("after_planning"), 2)
        self.assertEqual(merged["extensions"]["acme.recorder"], {"n": 1})

    def test_a_hook_that_exits_fails_only_itself(self) -> None:
        Recorder.planning_result = SystemExit(3)
        with self.assertLogs("harness.plugins", level="ERROR") as logs:
            merged = self.round().after_planning(_plan())
        self.assertIn("after_planning failed", logs.output[0])
        self.assertEqual(merged["extensions"], {"acme.second": {"from": "second"}})

    def test_a_plugins_own_files_cannot_block_its_saved_results(self) -> None:
        # Everything under state_dir is the plugin's, a file named "results"
        # included, as ctx.spawn(..., log="results") would leave.
        state_dir = self.root / "state" / "acme.recorder"
        state_dir.mkdir(parents=True)
        (state_dir / "results").write_text("a log\n", encoding="utf-8")
        Recorder.planning_result = {"n": 1}
        merged = self.round().after_planning(_plan())
        self.assertEqual(merged["extensions"]["acme.recorder"], {"n": 1})
        self.round().after_planning(_plan())
        self.assertEqual(self.called("after_planning"), 1)
        saved = self.root / "state" / "_results" / "acme.recorder"
        self.assertEqual(
            [p.name for p in saved.iterdir()], ["after_planning-inbox-1.json"]
        )

    def test_results_a_hook_may_not_return_are_dropped(self) -> None:
        bad = {
            "not json": {"when": object()},
            "not a mapping": ["a", "list"],
            "nan": {"rate": float("nan")},
            "infinity": {"nested": [{"rate": float("-inf")}]},
            "pr sections here": HookResult(
                pr_sections=[PrSection(repo="repo-a", title="T", body="b")]
            ),
        }
        for label, value in bad.items():
            with self.subTest(label):
                Recorder.planning_result = value
                with self.assertLogs("harness.plugins", level="ERROR") as logs:
                    merged = self.round(label).after_planning(_plan())
                self.assertNotIn("acme.recorder", merged["extensions"])
                self.assertIn("after_planning result dropped", logs.output[0])

    def test_a_result_that_runs_plugin_code_when_read_cannot_stop_the_daemon(
        self,
    ) -> None:
        class Exits(Mapping):
            def __getitem__(self, key):
                sys.exit(9)

            def __iter__(self):
                return iter(["a"])

            def __len__(self):
                return 1

        class ExitsOnStrip(str):
            def strip(self, *args):
                sys.exit(9)

        def exits_while_listing():
            sys.exit(9)
            yield

        bad = {
            "mapping": (Exits(), "after_planning"),
            "sections": (
                HookResult(pr_sections=exits_while_listing()),
                "after_implementation",
            ),
            "text": (
                HookResult(
                    pr_sections=[
                        PrSection(repo="repo-a", title="T", body=ExitsOnStrip("b"))
                    ]
                ),
                "after_implementation",
            ),
        }
        for label, (value, hook_name) in bad.items():
            with self.subTest(label):
                Recorder.planning_result = Recorder.implementation_result = value
                with self.assertLogs("harness.plugins", level="ERROR") as logs:
                    if hook_name == "after_planning":
                        merged = self.round(label).after_planning(_plan())
                    else:
                        merged = self.round(label).after_implementation(
                            _plan(), _impl()
                        )
                self.assertNotIn("acme.recorder", merged.get("extensions", {}))
                self.assertIn(f"{hook_name} result dropped: SystemExit", logs.output[0])

    def test_reading_a_result_counts_against_the_hooks_budget(self) -> None:
        release = threading.Event()
        self.addCleanup(release.set)

        def slow_sections():
            release.wait(30)
            yield PrSection(repo="repo-a", title="T", body="b")

        Recorder.implementation_result = HookResult(pr_sections=slow_sections())
        short = HookSpec(
            params=("ctx", "plan", "implementation"),
            budget_seconds=0.05,
            summary="",
            saves_result=True,
            pr_sections=True,
        )
        started = time.monotonic()
        with (
            patch.dict(HOOKS, {"after_implementation": short}),
            self.assertLogs("harness.plugins", level="WARNING") as logs,
        ):
            merged = self.round().after_implementation(_plan(), _impl())
        self.assertLess(time.monotonic() - started, 5)
        self.assertEqual(merged, _impl())
        self.assertIn("still running", logs.output[0])

    def test_a_section_is_appended_once_however_often_results_are_replayed(
        self,
    ) -> None:
        Recorder.implementation_result = HookResult(
            pr_sections=[
                PrSection(repo="repo-a", title="First", body="Ends in spaces.   \n"),
                PrSection(repo="repo-a", title="Second", body="    indented\n\n"),
            ]
        )
        impl = _impl()
        for _ in range(3):
            impl = self.round().after_implementation(_plan(), impl)
            # What the review's annotation does to the body it adds to.
            impl["repos"][0]["pr_body"] = impl["repos"][0]["pr_body"].rstrip()
        body = impl["repos"][0]["pr_body"]
        self.assertEqual(body.count("## First"), 1)
        self.assertEqual(body.count("## Second"), 1)
        self.assertIn("## Second\n\n    indented", body)

    def test_a_section_that_only_starts_like_another_is_still_appended(self) -> None:
        Recorder.implementation_result = HookResult(
            pr_sections=[
                PrSection(repo="repo-a", title="Checks", body="All passed, mostly."),
                PrSection(repo="repo-a", title="Checks", body="All passed"),
            ]
        )
        body = self.round().after_implementation(_plan(), _impl())["repos"][0][
            "pr_body"
        ]
        self.assertEqual(body.count("## Checks"), 2)

    def test_a_saved_result_of_another_inbox_id_is_not_reused(self) -> None:
        # "a/b" and "a-b" share a file name; the stored id tells them apart.
        Recorder.planning_result = {"n": 1}
        self.round("a/b").after_planning(_plan())
        self.round("a-b").after_planning(_plan())
        self.assertEqual(self.called("after_planning"), 2)


class TestImplementationHooks(StageTestCase):
    def test_before_implementation_sees_the_plans_extensions_every_time(self) -> None:
        plan = {**_plan(), "extensions": {"acme.recorder": {"services": ["api"]}}}
        self.round().before_implementation(plan)
        self.round().before_implementation(plan)
        self.assertEqual(
            Recorder.calls,
            [("before_implementation", {"acme.recorder": {"services": ["api"]}})] * 2,
        )

    def test_data_and_a_pr_section_are_merged(self) -> None:
        Recorder.implementation_result = HookResult(
            data={"passed": True},
            pr_sections=[
                PrSection(repo="repo-a", title="Checked", body="It works.\n\n")
            ],
        )
        merged = self.round().after_implementation(_plan(), _impl())
        self.assertEqual(merged["extensions"], {"acme.recorder": {"passed": True}})
        self.assertEqual(
            merged["repos"][0]["pr_body"],
            "Body of the change.\n\n## Checked\n\nIt works.\n",
        )

    def test_a_section_keeps_its_indentation(self) -> None:
        Recorder.implementation_result = HookResult(
            pr_sections=[
                PrSection(repo="repo-a", title="Checked", body="\n    assert passed\n")
            ]
        )
        merged = self.round().after_implementation(_plan(), _impl())
        self.assertTrue(
            merged["repos"][0]["pr_body"].endswith("## Checked\n\n    assert passed\n")
        )

    def test_a_section_is_not_swallowed_by_unclosed_markdown_above_it(self) -> None:
        Recorder.implementation_result = HookResult(
            pr_sections=[PrSection(repo="repo-a", title="Checked", body="It works.")]
        )
        for label, body, closed in (
            (
                "code fence",
                "Body.\n\n```sh\nmake test\n",
                "make test\n```\n\n## Checked",
            ),
            ("comment", "Body.\n\n<!-- a note", "<!-- a note\n-->\n\n## Checked"),
        ):
            with self.subTest(label):
                impl = _impl()
                impl["repos"][0]["pr_body"] = body
                merged = self.round(label).after_implementation(_plan(), impl)
                self.assertIn(closed, merged["repos"][0]["pr_body"])

    def test_data_may_be_any_mapping(self) -> None:
        from collections import UserDict
        from types import MappingProxyType

        Recorder.implementation_result = MappingProxyType({
            "passed": True,
            "nested": UserDict({"n": 1}),
        })
        merged = self.round().after_implementation(_plan(), _impl())
        self.assertEqual(
            merged["extensions"]["acme.recorder"], {"passed": True, "nested": {"n": 1}}
        )

    def test_merging_twice_adds_the_section_once(self) -> None:
        Recorder.implementation_result = HookResult(
            pr_sections=[PrSection(repo="repo-a", title="Checked", body="It works.")]
        )
        once = self.round().after_implementation(_plan(), _impl())
        twice = self.round().after_implementation(_plan(), once)
        self.assertEqual(twice, once)
        self.assertEqual(self.called("after_implementation"), 1)

    def test_a_section_for_an_unknown_repo_is_dropped(self) -> None:
        Recorder.implementation_result = HookResult(
            pr_sections=[PrSection(repo="nope", title="Checked", body="x")]
        )
        with self.assertLogs("harness.plugins", level="WARNING") as logs:
            merged = self.round().after_implementation(_plan(), _impl())
        self.assertEqual(merged, _impl())
        self.assertIn("'nope'", logs.output[0])

    def test_an_empty_section_drops_the_result(self) -> None:
        Recorder.implementation_result = HookResult(
            pr_sections=[PrSection(repo="repo-a", title=" ", body="x")]
        )
        with self.assertLogs("harness.plugins", level="ERROR"):
            merged = self.round().after_implementation(_plan(), _impl())
        self.assertEqual(merged, _impl())

    def test_say_posts_an_agent_action_to_the_round(self) -> None:
        events_file = self.root / "events.jsonl"
        events = RoundEvents(
            events_file=events_file,
            events_lock=self.root / "events.lock",
            inbox_id="inbox-1",
            target_id="sess-1",
        )
        self.round(events=events).after_implementation(_plan(), _impl())
        (event,) = [json.loads(line) for line in events_file.read_text().splitlines()]
        self.assertEqual(event["type"], "agent_action")
        self.assertEqual(event["body"], "Checking the change")
        self.assertEqual(event["target_id"], "sess-1")

    def test_say_without_a_live_channel_does_nothing(self) -> None:
        self.round(events=None).after_implementation(_plan(), _impl())
        self.assertEqual(self.called("after_implementation"), 1)


def _section(title: str = "Checked again", body: str = "Still works.") -> HookResult:
    return HookResult(pr_sections=[PrSection(repo="repo-a", title=title, body=body)])


class TestBeforeCommit(StageTestCase):
    def test_a_section_is_added_to_the_pull_request_body(self) -> None:
        Recorder.commit_result = _section()
        impl = _impl()
        merged = self.round().before_commit(_plan(), impl)
        self.assertEqual(
            merged["repos"][0]["pr_body"],
            "Body of the change.\n\n## Checked again\n\nStill works.\n",
        )
        self.assertNotIn("extensions", merged)
        # The harness's implementation is untouched.
        self.assertEqual(impl, _impl())

    def test_the_hook_sees_the_implementation_it_is_given(self) -> None:
        impl = _impl()
        impl["repos"][0]["pr_body"] = "Body after the review.\n"
        self.round().before_commit(_plan(), impl)
        self.assertEqual(
            Recorder.calls, [("before_commit", "Body after the review.\n")]
        )

    def test_nothing_returned_leaves_the_implementation_equal(self) -> None:
        self.assertEqual(self.round().before_commit(_plan(), _impl()), _impl())

    def test_its_section_follows_the_one_from_after_implementation(self) -> None:
        Recorder.implementation_result = HookResult(
            data={"passed": True},
            pr_sections=[PrSection(repo="repo-a", title="Checked", body="It works.")],
        )
        Recorder.commit_result = _section()
        impl = self.round().after_implementation(_plan(), _impl())
        merged = self.round().before_commit(_plan(), impl)
        self.assertEqual(
            merged["repos"][0]["pr_body"],
            "Body of the change.\n\n## Checked\n\nIt works.\n"
            "\n## Checked again\n\nStill works.\n",
        )
        # Data kept by an earlier hook stays as it was.
        self.assertEqual(merged["extensions"], {"acme.recorder": {"passed": True}})

    def test_data_is_refused_and_the_whole_result_dropped(self) -> None:
        bad = {
            "a mapping": {"passed": True},
            "data beside a section": HookResult(
                data={"passed": True}, pr_sections=_section().pr_sections
            ),
        }
        for label, value in bad.items():
            with self.subTest(label):
                Recorder.commit_result = value
                with self.assertLogs("harness.plugins", level="ERROR") as logs:
                    merged = self.round(label).before_commit(_plan(), _impl())
                self.assertEqual(merged, _impl())
                self.assertIn("before_commit result dropped", logs.output[0])
                self.assertIn("may not return data", logs.output[0])

    def test_a_saved_result_is_reused_and_the_hook_not_called_again(self) -> None:
        Recorder.commit_result = _section()
        first = self.round().before_commit(_plan(), _impl())
        Recorder.commit_result = _section(title="Another")
        # A restarted daemon: a new registry over the same state directory.
        self.registry = registry_for([Recorder, Second], root=self.root)
        second = self.round().before_commit(_plan(), first)
        self.assertEqual(self.called("before_commit"), 1)
        self.assertEqual(second, first)

    def test_a_raising_hook_saves_nothing_and_runs_again(self) -> None:
        Recorder.commit_result = RuntimeError("boom")
        with self.assertLogs("harness.plugins", level="ERROR"):
            merged = self.round().before_commit(_plan(), _impl())
        self.assertEqual(merged, _impl())
        Recorder.commit_result = _section()
        merged = self.round().before_commit(_plan(), merged)
        self.assertEqual(self.called("before_commit"), 2)
        self.assertIn("## Checked again", merged["repos"][0]["pr_body"])

    def test_another_assignment_calls_the_hook_again(self) -> None:
        self.round("inbox-1").before_commit(_plan(), _impl())
        self.round("inbox-2").before_commit(_plan(), _impl())
        self.assertEqual(self.called("before_commit"), 2)

    def test_a_section_already_in_the_body_is_not_added_again(self) -> None:
        # What makes replaying a saved result safe also means a section
        # equal to an earlier one adds nothing.
        same = PrSection(repo="repo-a", title="Checks", body="Passed.")
        Recorder.implementation_result = HookResult(pr_sections=[same])
        Recorder.commit_result = HookResult(pr_sections=[same])
        impl = self.round().after_implementation(_plan(), _impl())
        merged = self.round().before_commit(_plan(), impl)
        self.assertEqual(merged, impl)
        self.assertEqual(merged["repos"][0]["pr_body"].count("## Checks"), 1)

    def test_a_hook_over_its_budget_adds_nothing_and_saves_nothing(self) -> None:
        release = threading.Event()
        self.addCleanup(release.set)

        def slow_sections():
            release.wait(30)
            yield PrSection(repo="repo-a", title="Checked again", body="Still works.")

        Recorder.commit_result = HookResult(pr_sections=slow_sections())
        short = HookSpec(
            params=("ctx", "plan", "implementation"),
            budget_seconds=0.05,
            summary="",
            saves_result=True,
            pr_sections=True,
        )
        started = time.monotonic()
        with (
            patch.dict(HOOKS, {"before_commit": short}),
            self.assertLogs("harness.plugins", level="WARNING") as logs,
        ):
            merged = self.round().before_commit(_plan(), _impl())
        self.assertLess(time.monotonic() - started, 5)
        self.assertEqual(merged, _impl())
        self.assertIn("still running", logs.output[0])
        # Nothing was saved, so the next pass calls the hook again.
        Recorder.commit_result = _section()
        self.round().before_commit(_plan(), _impl())
        self.assertEqual(self.called("before_commit"), 2)


class TestRoundPlugins(StageTestCase):
    def test_none_without_a_registry_or_without_plugins(self) -> None:
        kwargs = {"task_key": "K", "inbox_id": "i", "run_id": "r", "events": None}
        self.assertIsNone(round_plugins(None, **kwargs))
        self.assertIsNone(
            round_plugins(registry_for([], root=self.root / "empty"), **kwargs)
        )


def _plugin_with_every_hook(calls: list[str]) -> type[Plugin]:
    """A plugin that handles each hook there is, notes the call, and adds
    something wherever a hook may."""
    sections = HookResult(pr_sections=[PrSection(repo="repo-a", title="T", body="b")])
    returns = {
        "after_planning": {"n": 1},
        "after_implementation": sections,
        "before_commit": sections,
        "prompt_fragments": "Some text.",
    }

    def handler(hook_name: str) -> Any:
        @hook(hook_name)
        def handle(_self: Plugin, _ctx: PluginContext, *_args: Any) -> Any:
            calls.append(hook_name)
            return returns.get(hook_name)

        return handle

    handlers = {hook_name: handler(hook_name) for hook_name in HOOKS}
    return type(
        "EveryHook", (Plugin,), {"name": "acme.every", "requires_api": 1, **handlers}
    )


class TestSecurityMode(StageTestCase):
    def _call_every_hook(self) -> list[Any]:
        """Use each of the harness's ways to call a hook. Returns what those
        that hand something back gave."""
        self.registry.run("daemon_start")
        plugins = self.round()
        plugins.before_planning("Do the thing")
        plugins.before_implementation(_plan())
        plugins.followup_start("comment")
        # _plugin_with_every_hook returns no verdict, so this is always None.
        call_security_poc(
            self.registry,
            phase="before",
            task="Do the thing",
            repos=[],
            info=plugins.task,
        )
        return [
            plugins.after_planning(_plan()),
            plugins.after_implementation(_plan(), _impl()),
            plugins.before_commit(_plan(), _impl()),
            plugins.prompt_fragments("implementation"),
            plugins.preview_wake("resume", None),
        ]

    def test_only_security_poc_is_called_and_no_saved_result_is_used(self) -> None:
        calls: list[str] = []
        self.registry = registry_for([_plugin_with_every_hook(calls)], root=self.root)
        nothing_added = [_plan(), _impl(), _impl(), None, 0]

        # Without the flag each other hook runs, and the results are saved. A
        # new hook fails here until it is called above.
        for result, unchanged in zip(
            self._call_every_hook(), nothing_added, strict=True
        ):
            self.assertNotEqual(result, unchanged)
        self.assertCountEqual(calls, HOOKS.keys() - {"security_poc"})

        calls.clear()
        with patch.dict(os.environ, {"HARNESS_EXP_SECURITY": "true"}):
            self.assertEqual(self._call_every_hook(), nothing_added)
        self.assertEqual(calls, ["security_poc"])


class TestAssignmentWiring(StageTestCase):
    """The assignment handler's use of the stage hooks."""

    def setUp(self) -> None:
        super().setUp()
        self.plan_json = self.root / "plan.json"
        self.impl_json = self.root / "implementation.json"
        for patcher in (
            patch.object(assignment_module, "PLAN_JSON", self.plan_json),
            patch.object(assignment_module, "IMPLEMENTATION_JSON", self.impl_json),
            patch.object(assignment_module, "HARNESS_DIR", self.root),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)

    def test_before_planning_runs_before_the_prompt_text_and_planning(self) -> None:
        from harness.schemas import Plan

        def prompt_text(_self: RoundPlugins, stage: str) -> None:
            Recorder.calls.append((f"prompt_fragments:{stage}", None))

        def planning(**_kwargs: Any) -> Any:
            Recorder.calls.append(("run_planning", None))
            return Plan.model_validate(_plan())

        with (
            patch.object(RoundPlugins, "prompt_fragments", prompt_text),
            patch("harness.planning.run_planning", side_effect=planning),
            patch.object(assignment_module, "PLAN_MD", self.root / "plan.md"),
        ):
            assignment_module._run_planning_stage(
                "Do the thing",
                "ABC-1",
                "run-1",
                "inbox-1",
                events=None,
                plugins=self.round(),
            )
        self.assertEqual(
            [name for name, _ in Recorder.calls],
            [
                "before_planning",
                "prompt_fragments:orientation",
                "prompt_fragments:planning",
                "run_planning",
                "after_planning",
            ],
        )
        self.assertEqual(Recorder.calls[0][1][0], "Do the thing")

    def test_before_planning_is_skipped_for_a_plan_that_is_reused(self) -> None:
        self.plan_json.write_text(json.dumps(_plan()), encoding="utf-8")
        assignment_module._run_planning_stage(
            "Do the thing",
            "ABC-1",
            "run-1",
            "inbox-1",
            events=None,
            plugins=self.round(),
        )
        self.assertEqual(self.called("before_planning"), 0)
        self.assertEqual(self.called("after_planning"), 1)

    def test_a_reused_plan_gets_the_plugins_data_written(self) -> None:
        Recorder.planning_result = {"services": ["api"]}
        self.plan_json.write_text(json.dumps(_plan()), encoding="utf-8")
        plan = assignment_module._run_planning_stage(
            "Do the thing",
            "ABC-1",
            "run-1",
            "inbox-1",
            events=None,
            plugins=self.round(),
        )
        self.assertEqual(plan["extensions"]["acme.recorder"], {"services": ["api"]})
        self.assertEqual(json.loads(self.plan_json.read_text()), plan)

    def test_a_reused_plan_without_plugins_is_not_rewritten(self) -> None:
        self.plan_json.write_text(json.dumps(_plan()), encoding="utf-8")
        before = self.plan_json.stat().st_mtime_ns
        plan = assignment_module._run_planning_stage(
            "Do the thing", "ABC-1", "run-1", "inbox-1", events=None
        )
        self.assertEqual(plan, _plan())
        self.assertEqual(self.plan_json.stat().st_mtime_ns, before)

    def test_a_reused_implementation_gets_data_and_section_written(self) -> None:
        Recorder.implementation_result = HookResult(
            data={"passed": True},
            pr_sections=[PrSection(repo="repo-a", title="Checked", body="It works.")],
        )
        self.impl_json.write_text(json.dumps(_impl()), encoding="utf-8")
        impl = assignment_module._run_implementation_stage(
            "ABC-1", "run-1", "inbox-1", _plan(), events=None, plugins=self.round()
        )
        self.assertEqual(impl["extensions"], {"acme.recorder": {"passed": True}})
        self.assertIn("## Checked", impl["repos"][0]["pr_body"])
        self.assertEqual(json.loads(self.impl_json.read_text()), impl)

    def test_a_plan_that_cannot_be_kept_with_plugin_data_is_used_as_it_was(
        self,
    ) -> None:
        Recorder.planning_result = {"services": ["api"]}
        on_disk = json.dumps(_plan())
        failures = {
            "write": patch.object(
                assignment_module, "write_json", side_effect=OSError("disk full")
            ),
            "validate": patch.object(
                assignment_module, "validate_plan", side_effect=ValueError("bad plan")
            ),
            "merge": patch.object(
                RoundPlugins, "after_planning", side_effect=RuntimeError("boom")
            ),
        }
        for label, failure in failures.items():
            with self.subTest(label):
                self.plan_json.write_text(on_disk, encoding="utf-8")
                with failure, self.assertLogs("harness.plugins", "ERROR") as logs:
                    plan = assignment_module._with_plan_plugins(
                        _plan(), self.round(label)
                    )
                self.assertEqual(plan, _plan())
                self.assertEqual(self.plan_json.read_text(encoding="utf-8"), on_disk)
                self.assertIn("after_planning results not kept", logs.output[-1])

    def test_an_implementation_that_cannot_be_kept_with_plugin_data_is_used_as_it_was(
        self,
    ) -> None:
        Recorder.implementation_result = HookResult(
            data={"passed": True},
            pr_sections=[PrSection(repo="repo-a", title="Checked", body="It works.")],
        )
        on_disk = json.dumps(_impl())
        failures = {
            "write": patch.object(
                assignment_module, "write_json", side_effect=OSError("disk full")
            ),
            "validate": patch.object(
                assignment_module,
                "validate_implementation",
                side_effect=ValueError("bad implementation"),
            ),
            "merge": patch.object(
                RoundPlugins, "after_implementation", side_effect=RuntimeError("boom")
            ),
        }
        for label, failure in failures.items():
            with self.subTest(label):
                self.impl_json.write_text(on_disk, encoding="utf-8")
                with failure, self.assertLogs("harness.plugins", "ERROR") as logs:
                    impl = assignment_module._with_implementation_plugins(
                        "inbox-1", _plan(), _impl(), self.round(label)
                    )
                self.assertEqual(impl, _impl())
                self.assertEqual(self.impl_json.read_text(encoding="utf-8"), on_disk)
                self.assertIn("after_implementation results not kept", logs.output[-1])

    def test_files_a_hook_changed_are_read_from_git_for_the_review(self) -> None:
        # The implementation left repo-a as it was; a hook's agent then
        # changed a file there.
        workspace = self.root / "workspace"
        repo = workspace / "repo-a"
        repo.mkdir(parents=True)
        subprocess.run(["git", "init", "-q"], cwd=repo, check=True)
        (repo / "fixed.py").write_text("the hook's change\n", encoding="utf-8")
        untouched = _impl()
        untouched["repos"][0]["changed_files"] = []
        self.impl_json.write_text(json.dumps(untouched), encoding="utf-8")
        with patch("harness.git.WORKSPACE", workspace):
            impl = assignment_module._with_implementation_plugins(
                "inbox-1", _plan(), untouched, self.round()
            )
        self.assertEqual(impl["repos"][0]["changed_files"], ["fixed.py"])
        self.assertEqual(json.loads(self.impl_json.read_text()), impl)

    def test_without_plugins_the_changed_files_are_left_alone(self) -> None:
        with patch.object(assignment_module, "refresh_changed_files") as refresh:
            impl = assignment_module._with_implementation_plugins(
                "inbox-1", _plan(), _impl(), None
            )
        refresh.assert_not_called()
        self.assertEqual(impl, _impl())

    def test_a_before_commit_section_is_written_to_the_implementation(self) -> None:
        Recorder.commit_result = _section()
        self.impl_json.write_text(json.dumps(_impl()), encoding="utf-8")
        impl = assignment_module._with_commit_plugins(
            "inbox-1", _plan(), _impl(), self.round()
        )
        self.assertIn("## Checked again", impl["repos"][0]["pr_body"])
        self.assertEqual(json.loads(self.impl_json.read_text()), impl)

    def test_before_commit_without_a_section_does_not_rewrite_the_file(self) -> None:
        self.impl_json.write_text(json.dumps(_impl()), encoding="utf-8")
        before = self.impl_json.stat().st_mtime_ns
        impl = assignment_module._with_commit_plugins(
            "inbox-1", _plan(), _impl(), self.round()
        )
        self.assertEqual(impl, _impl())
        self.assertEqual(self.impl_json.stat().st_mtime_ns, before)

    def test_a_before_commit_section_that_cannot_be_kept_is_left_out(self) -> None:
        Recorder.commit_result = _section()
        on_disk = json.dumps(_impl())
        failures = {
            "write": patch.object(
                assignment_module, "write_json", side_effect=OSError("disk full")
            ),
            "validate": patch.object(
                assignment_module,
                "validate_implementation",
                side_effect=ValueError("bad implementation"),
            ),
            "merge": patch.object(
                RoundPlugins, "before_commit", side_effect=RuntimeError("boom")
            ),
        }
        for label, failure in failures.items():
            with self.subTest(label):
                self.impl_json.write_text(on_disk, encoding="utf-8")
                with failure, self.assertLogs("harness.plugins", "ERROR") as logs:
                    impl = assignment_module._with_commit_plugins(
                        "inbox-1", _plan(), _impl(), self.round(label)
                    )
                self.assertEqual(impl, _impl())
                self.assertEqual(self.impl_json.read_text(encoding="utf-8"), on_disk)
                self.assertIn("before_commit results not kept", logs.output[-1])

    def test_before_commit_runs_after_the_review_and_before_the_commit(self) -> None:
        Recorder.commit_result = _section()
        reviewed = _impl()
        reviewed["repos"][0]["pr_body"] = "Body after the review.\n"
        commit = self._process(impl_reusable=True, reviewed=reviewed)
        self.assertEqual(
            [name for name, _ in Recorder.calls],
            ["distillation", "before_commit", "commit"],
        )
        # The hook saw the review's implementation, and the commit stage got
        # the hook's section.
        self.assertEqual(Recorder.calls[1][1], "Body after the review.\n")
        committed = commit.call_args.args[2]
        self.assertEqual(
            committed["repos"][0]["pr_body"],
            "Body after the review.\n\n## Checked again\n\nStill works.\n",
        )
        self.assertEqual(json.loads(self.impl_json.read_text()), committed)

    def test_a_restart_after_the_review_and_distillation_still_calls_before_commit(
        self,
    ) -> None:
        # The first pass got as far as distillation and its hook saved
        # nothing: it failed, or the daemon died before it returned.
        Recorder.commit_result = _section()
        commit = self._process(impl_reusable=True, later_stages_done=True)
        self.assertEqual(
            [name for name, _ in Recorder.calls], ["before_commit", "commit"]
        )
        self.assertIn(
            "## Checked again", commit.call_args.args[2]["repos"][0]["pr_body"]
        )

    def test_a_restart_reuses_the_saved_before_commit_result(self) -> None:
        Recorder.commit_result = _section()
        self.round().before_commit(_plan(), _impl())
        Recorder.calls = []
        Recorder.commit_result = _section(title="Another")
        commit = self._process(impl_reusable=True, later_stages_done=True)
        self.assertEqual([name for name, _ in Recorder.calls], ["commit"])
        body = commit.call_args.args[2]["repos"][0]["pr_body"]
        self.assertEqual(
            body, "Body of the change.\n\n## Checked again\n\nStill works.\n"
        )

    def test_before_commit_is_skipped_when_no_repository_has_a_change(self) -> None:
        # Nothing to check: the review took the change back, or a restart
        # came after everything was committed.
        Recorder.commit_result = _section()
        commit = self._process(impl_reusable=True, changed=[])
        self.assertEqual([name for name, _ in Recorder.calls], ["commit"])
        self.assertEqual(
            commit.call_args.args[2]["repos"][0]["pr_body"], "Body of the change.\n"
        )

    def test_before_commit_runs_when_the_commit_is_skipped(self) -> None:
        with patch.dict("os.environ", {"HARNESS_SKIP_COMMIT": "true"}):
            self._process(impl_reusable=True, real_commit=True)
        self.assertEqual(self.called("before_commit"), 1)

    def _process(
        self,
        impl_reusable: bool,
        reviewed: dict[str, Any] | None = None,
        *,
        later_stages_done: bool = False,
        real_commit: bool = False,
        changed: list[str] | None = None,
    ):
        """Run one assignment with the stages replaced. Returns the commit
        stage's mock, or None with ``real_commit``.

        ``later_stages_done`` leaves a review and a distillation result of
        this assignment on disk, as a pass that got past both would.
        ``changed`` names the repositories with a change to commit: all of
        them unless given.
        """
        changed_names = ["repo-a"] if changed is None else changed

        def distillation(*_args, **_kwargs) -> None:
            Recorder.calls.append(("distillation", None))

        def commit_stage(_task_key, _inbox_id, _impl_data):
            Recorder.calls.append(("commit", None))
            return "completed", []

        inbox = self.root / "inbox"
        inbox.mkdir()
        state = DaemonState(
            events_file=self.root / "events.jsonl",
            events_lock=self.root / "events.lock",
            processed_dir=inbox / ".processed",
            error_dir=inbox / ".error",
        )
        state.plugins = self.registry
        entry = {
            "id": "inbox-1",
            "kind": "assignment",
            "source": "api",
            "payload": {"title": "Do the thing", "task_key": "ABC-1", "target_id": "t"},
        }
        file = inbox / "inbox-1.json"
        file.write_text(json.dumps(entry), encoding="utf-8")
        if impl_reusable:
            self.impl_json.write_text(json.dumps(_impl()), encoding="utf-8")
        plan = {**_plan(), "repos": [{"name": "repo-a", "path": "/tmp/repo-a"}]}
        with contextlib.ExitStack() as stack:
            if later_stages_done:
                for name in ("REVIEW_JSON", "DISTILLATION_JSON"):
                    done = self.root / f"{name.lower()}.json"
                    done.write_text(json.dumps({"inbox_id": "inbox-1"}), "utf-8")
                    stack.enter_context(patch.object(assignment_module, name, done))
                stack.enter_context(
                    patch.object(assignment_module, "validate_self_review")
                )
            commit = None
            if not real_commit:
                commit = stack.enter_context(
                    patch.object(
                        assignment_module, "run_commit_stage", side_effect=commit_stage
                    )
                )
            stack.enter_context(
                self._stages_replaced(plan, reviewed, distillation, changed_names)
            )
            process_one_inbox_file(file, state)
        for stage in (self._planning, self._implementation):
            plugins = stage.call_args.kwargs["plugins"]
            self.assertIsInstance(plugins, RoundPlugins)
            self.assertEqual(plugins.task.inbox_id, "inbox-1")
            self.assertEqual(plugins.task.task_key, "ABC-1")
        return commit

    @contextlib.contextmanager
    def _stages_replaced(self, plan, reviewed, distillation, changed_names):
        with (
            patch.object(assignment_module, "setup_workspace"),
            patch.object(
                assignment_module, "_run_planning_stage", return_value=plan
            ) as planning,
            patch.object(
                assignment_module, "_run_implementation_stage", return_value=_impl()
            ) as implementation,
            patch.object(
                assignment_module,
                "run_self_review_loop",
                return_value=({}, reviewed or _impl()),
            ),
            patch.object(
                assignment_module,
                "_repo_names_with_implementation_changes",
                return_value=changed_names,
            ),
            patch.object(
                assignment_module, "run_distillation_stage", side_effect=distillation
            ),
            patch("harness.implementation.implementation_started", return_value=False),
        ):
            self._planning, self._implementation = planning, implementation
            yield

    def test_before_implementation_runs_when_implementation_is_pending(self) -> None:
        self._process(impl_reusable=False)
        self.assertEqual(self.called("before_implementation"), 1)

    def test_before_implementation_is_skipped_once_it_is_complete(self) -> None:
        self._process(impl_reusable=True)
        self.assertEqual(self.called("before_implementation"), 0)


class TestFollowUpStart(unittest.TestCase):
    """followup._run_round tells plugins a follow-up round is starting."""

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        FollowUps.calls = []
        self.state = DaemonState(
            events_file=self.root / "events.jsonl",
            events_lock=self.root / "events.lock",
            processed_dir=self.root / ".processed",
            error_dir=self.root / ".error",
        )
        self.state.plugins = registry_for([FollowUps], root=self.root)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _run_round(self, stage, source: str, order: list[str]) -> None:
        import contextlib

        import harness.followup as followup_module

        def runner(*_args, **_kwargs) -> None:
            order.append(f"agent after {len(FollowUps.calls)} hook call(s)")

        with (
            patch.object(
                followup_module,
                "post_code_round_distillation",
                return_value=contextlib.nullcontext(),
            ),
            patch.object(followup_module, "run_followup_round", side_effect=runner),
            patch.object(followup_module, "seeded_context_block", return_value=""),
        ):
            followup_module._run_round(
                state=self.state,
                inbox_id="inbox-9",
                task_key="ABC-1",
                stage=stage,
                task="t",
                primary_target="target-9",
                source=source,
                pr=None,
                build=lambda _plugin_prompt: None,
                brief=lambda: "",
                targets=["target-9"],
                optional_targets=frozenset(),
                label="followup/ABC-1",
            )

    def _events(self) -> list[dict[str, Any]]:
        file = self.root / "events.jsonl"
        if not file.exists():
            return []
        return [json.loads(line) for line in file.read_text().splitlines()]

    def test_each_kind_reaches_the_hook_before_the_agent_runs(self) -> None:
        from harness.stages import Stage

        order: list[str] = []
        for stage in (Stage.COMMENT, Stage.USER_REVIEW, Stage.CI):
            self._run_round(stage, "github", order)
        self.assertEqual(
            [kind for kind, _ in FollowUps.calls], ["comment", "review", "ci_result"]
        )
        self.assertEqual(order, [f"agent after {n} hook call(s)" for n in (1, 2, 3)])
        task = FollowUps.calls[0][1]
        self.assertEqual((task.task_key, task.inbox_id), ("ABC-1", "inbox-9"))
        # GitHub shows no progress messages, so say posted nothing.
        self.assertEqual(self._events(), [])

    def test_say_posts_on_a_live_channel(self) -> None:
        from harness.stages import Stage

        self._run_round(Stage.COMMENT, "linear", [])
        (event,) = self._events()
        self.assertEqual(
            (event["type"], event["body"], event["target_id"], event["inbox_id"]),
            ("agent_action", "Getting ready", "target-9", "inbox-9"),
        )

    def test_a_finished_round_does_not_call_the_hook(self) -> None:
        from harness.followup import FINISHED_EVENT
        from harness.stages import Stage

        self.state.append_event({"type": FINISHED_EVENT, "inbox_id": "inbox-9"})
        self._run_round(Stage.COMMENT, "github", [])
        self.assertEqual(FollowUps.calls, [])

    def test_no_plugins_changes_nothing(self) -> None:
        from harness.stages import Stage

        self.state.plugins = None
        order: list[str] = []
        self._run_round(Stage.COMMENT, "github", order)
        self.assertEqual(order, ["agent after 0 hook call(s)"])


if __name__ == "__main__":
    unittest.main()
