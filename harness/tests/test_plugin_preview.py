"""Tests for ``ctx.preview``, a plugin's way to report a preview."""

from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path

from harness.plugins import Plugin, PluginContext, hook, round_plugins
from harness.plugins.testing import registry_for
from harness.preview import CONFIG_FILE_NAME, KILL_SWITCH_ENV

MANIFEST = {
    "version": 1,
    "services": [{"name": "web", "port": 3000, "protocol": "http"}],
}
seen: dict[str, object] = {}


class Server(Plugin):
    name = "acme.server"
    requires_api = 1

    @hook("before_implementation")
    def report(self, ctx: PluginContext, plan) -> None:
        seen["config"] = ctx.preview.config
        seen["reported"] = ctx.preview.ready(plan.get("manifest", MANIFEST))

    @hook("daemon_start")
    def at_start(self, ctx: PluginContext) -> None:
        seen["start_reported"] = ctx.preview.ready(MANIFEST)


class PluginPreviewTests(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.harness_dir = self.root / "harness"
        self.harness_dir.mkdir()
        seen.clear()

    def turn_on(self) -> None:
        (self.harness_dir / CONFIG_FILE_NAME).write_text(
            json.dumps({
                "task_id": "t-1",
                "sandbox_id": "sbx-1",
                "gateway_domain": "p.example.com",
            })
        )

    def events(self) -> list[dict]:
        path = self.harness_dir / "events.jsonl"
        return (
            [json.loads(line) for line in path.read_text().splitlines()]
            if path.exists()
            else []
        )

    def round(self, env=None):
        registry = registry_for([Server], root=self.root, env=env)
        self.assertEqual(registry.problems, [])
        return registry, round_plugins(
            registry, task_key="ABC-1", inbox_id="inbox-1", run_id="run-1", events=None
        )

    def test_a_hook_reports_for_its_round(self) -> None:
        self.turn_on()
        self.round()[1].before_implementation({})
        self.assertIs(seen["reported"], True)
        self.assertEqual(
            seen["config"].service_url(3000), "https://sbx-1-3000.p.example.com"
        )
        (event,) = self.events()
        self.assertEqual(
            {k: event[k] for k in ("type", "inbox_id", "manifest")},
            {"type": "preview_ready", "inbox_id": "inbox-1", "manifest": MANIFEST},
        )

    def test_with_previews_off_nothing_is_reported(self) -> None:
        self.round()[1].before_implementation({})
        self.assertIs(seen["reported"], False)
        self.assertIsNone(seen["config"])
        self.assertEqual(self.events(), [])

    def test_the_kill_switch_turns_it_off_for_a_plugin_too(self) -> None:
        self.turn_on()
        self.round({KILL_SWITCH_ENV: "true"})[1].before_implementation({})
        self.assertIs(seen["reported"], False)
        self.assertEqual(self.events(), [])

    def test_outside_a_round_the_report_has_no_round(self) -> None:
        self.turn_on()
        self.round()[0].run("daemon_start")
        self.assertIs(seen["start_reported"], True)
        self.assertNotIn("inbox_id", self.events()[0])

    def test_a_manifest_that_does_not_fit_fails_the_hook_and_reports_nothing(
        self,
    ) -> None:
        self.turn_on()
        bad = {
            "version": 1,
            "services": [{"name": "web", "port": 0, "protocol": "http"}],
        }
        self.round()[1].before_implementation({"manifest": bad})
        self.assertNotIn("reported", seen)
        self.assertEqual(self.events(), [])


if __name__ == "__main__":
    unittest.main()
