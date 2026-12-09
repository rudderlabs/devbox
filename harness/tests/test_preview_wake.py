"""Tests for the ``preview_wake`` inbox kind and the hook it runs."""

from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path

from harness.daemon import DaemonState, process_one_inbox_file
from harness.plugins import Plugin, PluginContext, hook
from harness.plugins.testing import registry_for
from harness.preview import CONFIG_FILE_NAME

MANIFEST = {
    "version": 1,
    "services": [{"name": "web", "port": 3000, "protocol": "http"}],
}
calls: list[tuple] = []


class Server(Plugin):
    name = "acme.server"
    requires_api = 1

    @hook("preview_wake")
    def wake(self, ctx: PluginContext, mode, target_service) -> None:
        calls.append((mode, target_service, ctx.task.task_key, ctx.task.inbox_id))
        ctx.preview.ready(MANIFEST)


class Broken(Plugin):
    name = "acme.broken"
    requires_api = 1

    @hook("preview_wake")
    def wake(self, ctx: PluginContext, mode, target_service) -> None:
        raise RuntimeError("no stack here")


class PreviewWakeTests(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        # registry_for keeps the harness's own files here.
        self.harness_dir = self.root / "harness"
        self.inbox = self.harness_dir / "inbox"
        self.processed = self.inbox / ".processed"
        self.error = self.inbox / ".error"
        for d in (self.processed, self.error):
            d.mkdir(parents=True)
        self.state = DaemonState(
            events_file=self.harness_dir / "events.jsonl",
            events_lock=self.harness_dir / "events.lock",
            processed_dir=self.processed,
            error_dir=self.error,
        )
        (self.harness_dir / CONFIG_FILE_NAME).write_text(
            json.dumps({
                "task_id": "t-1",
                "sandbox_id": "sbx-1",
                "gateway_domain": "p.example.com",
            })
        )
        calls.clear()

    def plugins(self, *classes: type[Plugin]) -> None:
        self.state.plugins = registry_for(list(classes), root=self.root)

    def deliver(self, payload: object, inbox_id: str = "wake-1") -> Path:
        path = self.inbox / f"{inbox_id}.json"
        path.write_text(
            json.dumps({
                "id": inbox_id,
                "source": "preview",
                "kind": "preview_wake",
                "external_id": f"preview-wake:t-1:{inbox_id}",
                "payload": payload,
            })
        )
        process_one_inbox_file(path, self.state)
        return path

    def events(self) -> list[dict]:
        path = self.harness_dir / "events.jsonl"
        if not path.exists():
            return []
        return [json.loads(line) for line in path.read_text().splitlines()]

    def types(self) -> list[str]:
        return [e["type"] for e in self.events()]

    def test_the_hook_gets_the_mode_and_the_service_and_the_round_completes(
        self,
    ) -> None:
        self.plugins(Server)
        path = self.deliver({
            "task_id": "t-1",
            "task_key": "ABC-1",
            "mode": "repair",
            "target_service": "web",
        })
        self.assertEqual(calls, [("repair", "web", "ABC-1", "wake-1")])
        ready, completed = self.events()
        # The report names the wake, so the control plane ties it to the row.
        self.assertEqual(
            {k: ready[k] for k in ("type", "inbox_id", "manifest")},
            {"type": "preview_ready", "inbox_id": "wake-1", "manifest": MANIFEST},
        )
        self.assertEqual(
            {k: completed[k] for k in ("type", "inbox_id")},
            {"type": "completed", "inbox_id": "wake-1"},
        )
        self.assertNotIn("status", completed)
        self.assertTrue((self.processed / path.name).exists())

    def test_a_resume_with_no_service_named(self) -> None:
        self.plugins(Server)
        self.deliver({"task_id": "t-1", "task_key": "ABC-1", "mode": "resume"})
        self.assertEqual(calls, [("resume", None, "ABC-1", "wake-1")])

    def test_an_unknown_mode_is_a_resume_and_a_bad_service_is_none(self) -> None:
        self.plugins(Server)
        self.deliver({
            "task_id": "t-1",
            "task_key": "ABC-1",
            "mode": "restart-everything",
            "target_service": 7,
        })
        self.assertEqual(calls, [("resume", None, "ABC-1", "wake-1")])

    def test_with_no_plugin_the_round_still_completes(self) -> None:
        for registry in (None, registry_for([], root=self.root)):
            with self.subTest(registry=registry):
                self.state.plugins = registry
                inbox_id = f"wake-{registry is None}"
                self.deliver({"task_id": "t-1", "task_key": "ABC-1"}, inbox_id)
                self.assertEqual(
                    [(e["type"], e["inbox_id"]) for e in self.events()][-1],
                    ("completed", inbox_id),
                )
        # No agent ran and nothing was said: a wake has no thread.
        self.assertEqual(set(self.types()), {"completed"})

    def test_a_hook_that_raises_does_not_stop_the_next_or_the_round(self) -> None:
        self.plugins(Broken, Server)
        self.deliver({"task_id": "t-1", "task_key": "ABC-1"})
        self.assertEqual(len(calls), 1)
        self.assertEqual(self.types(), ["preview_ready", "completed"])

    def test_a_file_read_again_after_a_restart_runs_no_hook_twice(self) -> None:
        self.plugins(Server)
        payload = {"task_id": "t-1", "task_key": "ABC-1"}
        self.deliver(payload)
        self.deliver(payload)
        self.assertEqual(len(calls), 1)
        self.assertEqual(self.types(), ["preview_ready", "completed"])

    def test_a_payload_without_the_task_key_completes_and_goes_to_error(self) -> None:
        self.plugins(Server)
        path = self.deliver({"mode": "resume"})
        self.assertEqual(calls, [])
        # No reply target, so no error message: only the marker that frees
        # the row.
        self.assertEqual(self.types(), ["completed"])
        self.assertTrue((self.error / path.name).exists())


if __name__ == "__main__":
    unittest.main()
