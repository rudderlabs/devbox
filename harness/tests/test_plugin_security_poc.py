"""Tests for the call of the security_poc hook, which fails closed."""

from __future__ import annotations

import dataclasses
import enum
import os
import signal
import sys
import tempfile
import threading
import time
import unittest
from collections.abc import Callable
from pathlib import Path
from typing import Any
from unittest.mock import patch

from harness.plugins import (
    HOOKS,
    Plugin,
    PluginContext,
    PluginRegistry,
    PocRepo,
    TaskInfo,
    hook,
)
from harness.plugins.testing import AgentRequest, call_security_poc, registry_for

INFO = TaskInfo(task_key="ABC-1", inbox_id="inbox-1", run_id="run-1")
SECRET = "text of the ticket"


def _plugin(act: Callable[..., Any], plugin_name: str = "acme.poc") -> type[Plugin]:
    """A plugin whose security_poc hook is ``act(ctx, phase, task, repos)``."""

    class Poc(Plugin):
        name = plugin_name
        requires_api = 1

        @hook("security_poc")
        def poc(self, ctx: PluginContext, phase: str, task: str, repos: Any) -> Any:
            return act(ctx, phase, task, repos)

    return Poc


class Verdict(enum.StrEnum):
    REFUSED = "refused"


class SecurityPocTestCase(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        patcher = patch.dict(os.environ, {"HARNESS_EXP_SECURITY": "true"})
        patcher.start()
        self.addCleanup(patcher.stop)
        # What an abandoned hook or agent waits for. The timeouts of the waits
        # only end a test that fails.
        self.release = threading.Event()
        self.addCleanup(self.release.set)

    def call(self, *plugins: type[Plugin], agents: Any = None) -> str | None:
        return self.ask(registry_for(plugins, root=self.root, agents=agents))

    def ask(
        self, registry: PluginRegistry | None, phase: Any = "before", repos: Any = ()
    ) -> str | None:
        return call_security_poc(
            registry, phase=phase, task="Do the thing", repos=repos, info=INFO
        )

    def fails(self, call: Callable[[], str | None]) -> str:
        """Check that ``call`` fails and logs one line. Returns the line."""
        with self.assertLogs("harness.plugins") as logs:
            self.assertIsNone(call())
        (line,) = logs.output
        self.assertNotIn(SECRET, line)
        return line


class VerdictTests(SecurityPocTestCase):
    def test_each_verdict_comes_back_and_the_hook_gets_the_repos(self) -> None:
        path = self.root / "workspace" / "repo-a"
        before = PocRepo(name="repo-a", path=path, base_sha="c0")
        after = dataclasses.replace(before, tree="t1")
        for phase, repo, verdict in (
            ("before", before, "exploited"),
            ("after", after, "refused"),
        ):
            calls: list[Any] = []

            def act(ctx: PluginContext, *args: Any, calls=calls, v=verdict) -> str:
                calls.append((ctx.task, *args))
                return v

            registry = registry_for([_plugin(act)], root=self.root)
            self.assertEqual(self.ask(registry, phase, [repo]), verdict)
            self.assertEqual(calls, [(INFO, phase, "Do the thing", (repo,))])

    def test_anything_else_is_a_failure(self) -> None:
        for value in (SECRET, "Refused", "refused\n", Verdict.REFUSED, None):
            with self.subTest(value):
                plugin = _plugin(lambda *_, value=value: value)
                line = self.fails(lambda plugin=plugin: self.call(plugin))
                self.assertIn("acme.poc: security_poc returned no verdict", line)

    def test_a_hook_that_raises_or_exits_is_a_failure(self) -> None:
        for error in (RuntimeError(SECRET), SystemExit(SECRET)):

            def act(*_: Any, error=error) -> None:
                raise error

            with self.subTest(error):
                line = self.fails(lambda act=act: self.call(_plugin(act)))
                self.assertIn(
                    f"acme.poc: security_poc failed: {type(error).__name__}", line
                )

    def test_what_the_hook_raised_or_returned_stays_on_its_thread(self) -> None:
        threads: list[str] = []

        class Meta(type):
            @property
            def __name__(cls) -> str:
                threads.append(threading.current_thread().name)
                raise SystemExit(SECRET)

        class Odd(Exception, metaclass=Meta):
            def __del__(self) -> None:
                threads.append(threading.current_thread().name)

        def raises(*_: Any) -> None:
            raise Odd

        for act in (raises, lambda *_: Odd()):
            with self.subTest(act):
                threads.clear()
                self.fails(lambda act=act: self.call(_plugin(act)))
                self.assertEqual(set(threads), {"plugin-acme.poc-security_poc"})

    def test_a_call_that_cannot_be_made_is_a_failure(self) -> None:
        registry = registry_for([_plugin(lambda *_: "refused")], root=self.root)
        error = RuntimeError("can't start new thread")
        with patch.object(threading.Thread, "start", side_effect=error):
            self.assertIn("RuntimeError", self.fails(lambda: self.ask(registry)))

    def test_a_shutdown_signal_during_the_call_passes_through(self) -> None:
        previous = signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
        self.addCleanup(signal.signal, signal.SIGTERM, previous)

        def act(*_: Any) -> str:
            os.kill(os.getpid(), signal.SIGTERM)
            self.release.wait(5)
            return "refused"

        with self.assertRaises(SystemExit):
            self.call(_plugin(act))

    def test_neither_the_hook_nor_its_agent_posts_progress(self) -> None:
        requests: list[AgentRequest] = []

        def act(ctx: PluginContext, *_: Any) -> str:
            ctx.say(SECRET)
            ctx.run_agent("Try it.", name="poc")
            return "refused"

        def answer(request: AgentRequest) -> str:
            requests.append(request)
            return "done"

        with patch("harness.events.RoundEvents.publish") as publish:
            self.assertEqual(self.call(_plugin(act), agents=answer), "refused")
        publish.assert_not_called()
        self.assertIsNone(requests[0].events)


class ProviderTests(SecurityPocTestCase):
    def test_no_provider_is_a_failure(self) -> None:
        class NoHooks(Plugin):
            name = "acme.other"
            requires_api = 1

        for registry in (
            None,
            PluginRegistry(),
            registry_for([NoHooks], root=self.root),
        ):
            with self.subTest(registry):
                line = self.fails(lambda registry=registry: self.ask(registry))
                self.assertIn("found: none", line)

    def test_with_two_providers_neither_is_called(self) -> None:
        calls: list[str] = []

        def act(ctx: PluginContext, *_: Any) -> str:
            calls.append(ctx.name)
            return "refused"

        plugins = [_plugin(act, "acme.one"), _plugin(act, "acme.two")]
        line = self.fails(lambda: self.call(*plugins))
        self.assertIn("found: acme.one, acme.two", line)
        self.assertEqual(calls, [])


class BudgetTests(SecurityPocTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.agents: list[str] = []
        self.agent_started = threading.Event()
        self.errors: list[Exception] = []
        self.done = threading.Event()

    def answer(self, request: AgentRequest) -> str:
        self.agents.append(request.name)
        self.agent_started.set()
        self.release.wait(5)
        return "done"

    def start_late_agent(self, ctx: PluginContext) -> None:
        try:
            ctx.run_agent("Try again.", name="late")
        except RuntimeError as exc:
            self.errors.append(exc)
        self.done.set()

    def assert_overruns(self, act: Callable[..., Any]) -> None:
        """Check that the call is given up at its budget, and that the plugin
        can start no agent from then on."""
        spec = dataclasses.replace(HOOKS["security_poc"], budget_seconds=0.05)
        with patch.dict(HOOKS, {"security_poc": spec}):
            line = self.fails(lambda: self.call(_plugin(act), agents=self.answer))
        self.assertIn("took longer than 0.05s; abandoned", line)
        self.assertFalse(self.done.is_set())
        self.release.set()
        self.assertTrue(self.done.wait(5))
        self.assertNotIn("late", self.agents)
        self.assertIn("the hook call is over", str(self.errors[0]))

    def assert_agent_overruns(self, act: Callable[..., Any]) -> None:
        """The same for a hook whose agent runs at the deadline."""
        start = threading.Thread.start

        def start_with_agent(thread: threading.Thread) -> None:
            start(thread)
            if thread.name.endswith("-security_poc"):
                # The agent runs by the deadline on a slow machine too.
                self.agent_started.wait(5)

        with patch.object(threading.Thread, "start", start_with_agent):
            self.assert_overruns(act)
        self.assertEqual(self.agents, ["poc"])

    def test_a_hook_over_its_budget_is_abandoned(self) -> None:
        def act(ctx: PluginContext, *_: Any) -> str:
            self.release.wait(5)
            self.start_late_agent(ctx)
            return "refused"

        self.assert_overruns(act)

    def test_a_verdict_after_the_deadline_is_a_failure(self) -> None:
        with patch("time.monotonic", return_value=0.0) as now:

            def act(*_: Any) -> str:
                now.return_value = HOOKS["security_poc"].budget_seconds + 1
                return "refused"

            line = self.fails(lambda: self.call(_plugin(act)))
        self.assertIn("took longer than 3600s; abandoned", line)

    def test_the_budget_goes_on_while_the_hooks_agent_runs(self) -> None:
        def act(ctx: PluginContext, *_: Any) -> str:
            ctx.run_agent("Try it.", name="poc")
            self.start_late_agent(ctx)
            return "refused"

        self.assert_agent_overruns(act)

    def test_a_verdict_is_not_taken_while_an_agent_still_runs(self) -> None:
        def act(ctx: PluginContext, *_: Any) -> str:
            def later() -> None:
                ctx.run_agent("Try it.", name="poc")
                self.start_late_agent(ctx)

            threading.Thread(target=later, daemon=True).start()
            self.agent_started.wait(5)
            return "refused"

        self.assert_agent_overruns(act)

    def test_an_agent_that_ends_within_the_budget_is_waited_for(self) -> None:
        ended: list[str] = []

        def answer(request: AgentRequest) -> str:
            self.agents.append(request.name)
            self.agent_started.set()
            # Goes on after the hook has returned.
            time.sleep(0.1)
            ended.append(request.name)
            return "done"

        def act(ctx: PluginContext, *_: Any) -> str:
            def later() -> None:
                ctx.run_agent("Try it.", name="poc")
                # Mostly starts before the call sees that the first has ended,
                # and is then waited for too. Otherwise it is refused.
                self.start_late_agent(ctx)

            threading.Thread(target=later, daemon=True).start()
            self.agent_started.wait(5)
            return "refused"

        self.assertEqual(self.call(_plugin(act), agents=answer), "refused")
        self.assertEqual(ended, self.agents)


if __name__ == "__main__":
    unittest.main()
