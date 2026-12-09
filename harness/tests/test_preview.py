"""Tests for reporting what a sandbox serves, as the task's preview."""

from __future__ import annotations

import contextlib
import http.server
import io
import json
import tempfile
import threading
import unittest
from pathlib import Path
from unittest import mock

from harness import preview
from harness.cli import main as harness_main

CONFIG = {
    "task_id": "0198c0de-0000-7000-8000-000000000001",
    "sandbox_id": "sbx-1",
    "gateway_domain": "preview.example.com",
}
WEB = {"name": "web", "port": 3000, "protocol": "http"}


class _Dir(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)

    def write_config(self, value=CONFIG) -> None:
        (self.dir / preview.CONFIG_FILE_NAME).write_text(json.dumps(value))

    def events(self) -> list[dict]:
        path = self.dir / "events.jsonl"
        if not path.exists():
            return []
        return [json.loads(line) for line in path.read_text().splitlines() if line]


class PreviewConfigTests(_Dir):
    def test_reads_what_the_control_plane_wrote(self) -> None:
        self.write_config()
        config = preview.preview_config(self.dir, {})
        self.assertEqual(config, preview.PreviewConfig(**CONFIG))
        self.assertEqual(
            config.service_url(3000), "https://sbx-1-3000.preview.example.com"
        )

    def test_none_without_a_file_or_with_one_that_does_not_fit(self) -> None:
        self.assertIsNone(preview.preview_config(self.dir, {}))
        for value in ("not json", "[]", json.dumps({**CONFIG, "sandbox_id": ""}), "{}"):
            (self.dir / preview.CONFIG_FILE_NAME).write_text(value)
            self.assertIsNone(preview.preview_config(self.dir, {}), value)

    def test_the_kill_switch_hides_the_file(self) -> None:
        self.write_config()
        for value in ("true", "1", "yes"):
            self.assertIsNone(
                preview.preview_config(self.dir, {preview.KILL_SWITCH_ENV: value})
            )
        self.assertIsNotNone(
            preview.preview_config(self.dir, {preview.KILL_SWITCH_ENV: "false"})
        )


class ValidateManifestTests(unittest.TestCase):
    def test_keeps_the_known_fields(self) -> None:
        self.assertEqual(
            preview.validate_manifest({
                "version": 1,
                "extra": 1,
                "services": [
                    {**WEB, "primary": True, "source": "compose", "pid": 7},
                    {"name": "api", "port": 8080, "protocol": "ws", "primary": False},
                ],
                "notes": ["Sign in as demo@example.com"],
            }),
            {
                "version": 1,
                "services": [
                    {**WEB, "source": "compose", "primary": True},
                    {"name": "api", "port": 8080, "protocol": "ws"},
                ],
                "notes": ["Sign in as demo@example.com"],
            },
        )

    def test_empty_notes_are_left_out(self) -> None:
        self.assertNotIn(
            "notes",
            preview.validate_manifest({"version": 1, "services": [WEB], "notes": []}),
        )

    def test_what_does_not_fit_is_named(self) -> None:
        cases = {
            "a manifest is an object": [],
            "version must be 1": {"version": True, "services": [WEB]},
            "services must be a list": {"version": 1, "services": {}},
            "services[0] must be an object": {"version": 1, "services": [3]},
            "services[0].name": {"version": 1, "services": [{**WEB, "name": ""}]},
            "services[0].port": {"version": 1, "services": [{**WEB, "port": 70000}]},
            "services[0].protocol": {
                "version": 1,
                "services": [{**WEB, "protocol": 1}],
            },
            "services[0].source": {"version": 1, "services": [{**WEB, "source": 1}]},
            "services[0].primary": {
                "version": 1,
                "services": [{**WEB, "primary": "yes"}],
            },
            "two services are named 'web'": {"version": 1, "services": [WEB, WEB]},
            "at most one service may be primary": {
                "version": 1,
                "services": [
                    {**WEB, "primary": True},
                    {"name": "api", "port": 1, "protocol": "http", "primary": True},
                ],
            },
            "notes must be a list": {"version": 1, "services": [WEB], "notes": "x"},
            "notes[0]": {"version": 1, "services": [WEB], "notes": [""]},
            "services must be a list of 1 to 50": {"version": 1, "services": []},
        }
        for message, manifest in cases.items():
            with (
                self.subTest(message=message),
                self.assertRaises(preview.ManifestError) as raised,
            ):
                preview.validate_manifest(manifest)
            self.assertIn(message, str(raised.exception))

    def test_the_limits(self) -> None:
        many = [
            {"name": f"s{n}", "port": 1000 + n, "protocol": "http"}
            for n in range(preview.MAX_SERVICES + 1)
        ]
        preview.validate_manifest({"version": 1, "services": many[:-1]})
        with self.assertRaises(preview.ManifestError):
            preview.validate_manifest({"version": 1, "services": many})
        with self.assertRaises(preview.ManifestError):
            preview.validate_manifest({
                "version": 1,
                "services": [WEB],
                "notes": ["n"] * (preview.MAX_NOTES + 1),
            })
        with self.assertRaises(preview.ManifestError):
            preview.validate_manifest({
                "version": 1,
                "services": [WEB],
                "notes": ["n" * (preview.MAX_NOTE_LEN + 1)],
            })

    def test_only_version_1(self) -> None:
        for version in (0, 2, 1.0, "1", None):
            with (
                self.subTest(version=version),
                self.assertRaises(preview.ManifestError),
            ):
                preview.validate_manifest({"version": version, "services": [WEB]})

    def test_a_name_is_letters_digits_underscore_and_hyphen(self) -> None:
        for name in ("web", "billing-service", "node_2", "A1", "n" * 63):
            preview.validate_manifest({
                "version": 1,
                "services": [{**WEB, "name": name}],
            })
        for name in (
            "www.example.com",
            "a/b",
            "a b",
            "-a",
            "web](https://evil.example)",
            "<img>",
            "\u00e9",
            "n" * 64,
            "web\n",
            3,
        ):
            with self.subTest(name=name), self.assertRaises(preview.ManifestError):
                preview.validate_manifest({
                    "version": 1,
                    "services": [{**WEB, "name": name}],
                })

    def test_a_protocol_is_one_of_the_list(self) -> None:
        for protocol in preview.PROTOCOLS:
            preview.validate_manifest({
                "version": 1,
                "services": [{**WEB, "protocol": protocol}],
            })
        for protocol in ("", "HTTP", "ftp", None):
            with (
                self.subTest(protocol=protocol),
                self.assertRaises(preview.ManifestError),
            ):
                preview.validate_manifest({
                    "version": 1,
                    "services": [{**WEB, "protocol": protocol}],
                })

    def test_lengths_are_counted_as_the_control_plane_counts_them(self) -> None:
        # One character outside the basic plane is two units there.
        def notes(text: str) -> dict:
            return {"version": 1, "services": [WEB], "notes": [text]}

        preview.validate_manifest(notes("\U0001f52d" * (preview.MAX_NOTE_LEN // 2)))
        with self.assertRaises(preview.ManifestError):
            preview.validate_manifest(
                notes("\U0001f52d" * (preview.MAX_NOTE_LEN // 2) + "x")
            )
        # The control plane would remove a NUL, and the text would differ.
        with self.assertRaises(preview.ManifestError):
            preview.validate_manifest(notes("a\x00b"))
        with self.assertRaises(preview.ManifestError):
            preview.validate_manifest({
                "version": 1,
                "services": [{**WEB, "source": "a\x00b"}],
            })


class ReportReadyTests(_Dir):
    def test_writes_the_event_with_the_checked_manifest(self) -> None:
        seq = preview.report_ready(
            {"version": 1, "services": [{**WEB, "pid": 1}]},
            inbox_id="inbox-1",
            harness_dir=self.dir,
        )
        (event,) = self.events()
        self.assertEqual(event["seq"], seq)
        self.assertEqual(event["type"], "preview_ready")
        self.assertEqual(event["inbox_id"], "inbox-1")
        self.assertEqual(event["manifest"], {"version": 1, "services": [WEB]})

    def test_without_a_round_the_event_has_no_inbox_id(self) -> None:
        preview.report_ready({"version": 1, "services": [WEB]}, harness_dir=self.dir)
        self.assertNotIn("inbox_id", self.events()[0])

    def test_a_manifest_that_does_not_fit_writes_nothing(self) -> None:
        with self.assertRaises(preview.ManifestError):
            preview.report_ready(
                {"version": 1, "services": [{**WEB, "port": 0}]}, harness_dir=self.dir
            )
        self.assertEqual(self.events(), [])


class AnsweringTests(unittest.TestCase):
    def answers(self, table):
        asked = []

        def answer(port, *, require_ok):
            asked.append((port, require_ok))
            return table[port]

        return answer, asked

    def test_with_a_primary_service_only_it_must_answer_with_success(self) -> None:
        manifest = {
            "services": [
                {**WEB, "primary": True},
                {"name": "api", "port": 8080, "protocol": "http"},
            ]
        }
        answer, asked = self.answers({3000: True, 8080: False})
        self.assertTrue(preview.is_answering(manifest, answers=answer))
        self.assertEqual(asked, [(3000, True)])

    def test_without_one_every_service_must_answer_with_any_status(self) -> None:
        manifest = {
            "services": [WEB, {"name": "api", "port": 8080, "protocol": "http"}]
        }
        answer, asked = self.answers({3000: True, 8080: True})
        self.assertTrue(preview.is_answering(manifest, answers=answer))
        self.assertEqual(asked, [(3000, False), (8080, False)])
        answer, _ = self.answers({3000: True, 8080: False})
        self.assertFalse(preview.is_answering(manifest, answers=answer))

    def test_no_services_is_never_up(self) -> None:
        self.assertFalse(
            preview.is_answering({"services": []}, answers=lambda *a, **k: True)
        )

    def test_waiting_asks_until_it_answers_or_time_runs_out(self) -> None:
        manifest = {"services": [{**WEB, "primary": True}]}
        now = [0.0]
        replies = iter([False, False, True])
        waited = preview.wait_until_answering(
            manifest,
            timeout=100,
            interval=10,
            answers=lambda *a, **k: next(replies),
            sleep=lambda s: now.__setitem__(0, now[0] + s),
            clock=lambda: now[0],
        )
        self.assertTrue(waited)
        self.assertEqual(now[0], 20)
        now[0] = 0.0
        self.assertFalse(
            preview.wait_until_answering(
                manifest,
                timeout=25,
                interval=10,
                answers=lambda *a, **k: False,
                sleep=lambda s: now.__setitem__(0, now[0] + s),
                clock=lambda: now[0],
            )
        )
        self.assertEqual(now[0], 20)

    def test_a_zero_timeout_still_asks_once(self) -> None:
        asked = []
        preview.wait_until_answering(
            {"services": [WEB]},
            timeout=0,
            answers=lambda *a, **k: asked.append(1) or True,
            sleep=lambda s: self.fail("slept"),
        )
        self.assertEqual(asked, [1])


class _Handler(http.server.BaseHTTPRequestHandler):
    status = 200

    def do_GET(self) -> None:
        self.send_response(self.status)
        self.end_headers()

    def log_message(self, *args) -> None:
        pass


class HttpAnswersTests(unittest.TestCase):
    def serve(self, status: int) -> int:
        handler = type("H", (_Handler,), {"status": status})
        server = http.server.HTTPServer(("127.0.0.1", 0), handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        return server.server_address[1]

    def test_a_success_status_answers_either_way(self) -> None:
        port = self.serve(200)
        self.assertTrue(preview.http_answers(port, require_ok=True, host="127.0.0.1"))
        self.assertTrue(preview.http_answers(port, require_ok=False, host="127.0.0.1"))

    def test_an_error_status_answers_only_when_any_status_will_do(self) -> None:
        port = self.serve(401)
        self.assertFalse(preview.http_answers(port, require_ok=True, host="127.0.0.1"))
        self.assertTrue(preview.http_answers(port, require_ok=False, host="127.0.0.1"))

    def test_nothing_listening_does_not_answer(self) -> None:
        port = self.serve(200)
        self.doCleanups()
        self.assertFalse(preview.http_answers(port, require_ok=False, host="127.0.0.1"))

    def test_the_probe_host_is_an_address_and_never_a_name(self) -> None:
        host = preview.probe_host()
        self.assertRegex(host, r"^\d+\.\d+\.\d+\.\d+$")
        with mock.patch.object(preview.socket, "socket", side_effect=OSError):
            self.assertEqual(preview.probe_host(), "127.0.0.1")


class CommandTests(_Dir):
    def run_command(self, *argv: str, answering: bool = True) -> tuple[int, str, str]:
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = preview.preview_ready_main(
                list(argv),
                harness_dir=self.dir,
                env={},
                wait=lambda manifest, *, timeout: answering,
            )
        return code, out.getvalue(), err.getvalue()

    def manifest_file(self, manifest) -> str:
        path = self.dir / "manifest.json"
        path.write_text(json.dumps(manifest))
        return str(path)

    def test_reports_and_names_the_services(self) -> None:
        self.write_config()
        path = self.manifest_file({"version": 1, "services": [WEB]})
        code, out, _ = self.run_command("--manifest", path, "--inbox-id", "inbox-1")
        self.assertEqual(code, preview.EXIT_REPORTED)
        self.assertIn("preview reported (event 1): web", out)
        self.assertEqual(self.events()[0]["inbox_id"], "inbox-1")

    def test_previews_off_reports_nothing(self) -> None:
        path = self.manifest_file({"version": 1, "services": [WEB]})
        code, _, err = self.run_command("--manifest", path)
        self.assertEqual(code, preview.EXIT_PREVIEW_OFF)
        self.assertIn("previews are off", err)
        self.assertEqual(self.events(), [])

    def test_a_bad_or_missing_manifest_fails(self) -> None:
        self.write_config()
        bad = self.manifest_file({"version": 1, "services": [{**WEB, "port": 0}]})
        code, _, err = self.run_command("--manifest", bad)
        self.assertEqual(code, preview.EXIT_FAILED)
        self.assertIn("services[0].port", err)
        code, _, _ = self.run_command("--manifest", str(self.dir / "absent.json"))
        self.assertEqual(code, preview.EXIT_FAILED)
        self.assertEqual(self.events(), [])

    def test_wait_reports_only_once_the_services_answer(self) -> None:
        self.write_config()
        path = self.manifest_file({"version": 1, "services": [WEB]})
        code, _, err = self.run_command(
            "--manifest", path, "--wait", "--timeout", "5", answering=False
        )
        self.assertEqual(code, preview.EXIT_NOT_READY)
        self.assertIn("not answering after 5 seconds", err)
        self.assertEqual(self.events(), [])
        code, _, _ = self.run_command("--manifest", path, "--wait")
        self.assertEqual(code, preview.EXIT_REPORTED)
        self.assertEqual(len(self.events()), 1)


class RootCommandTests(unittest.TestCase):
    def test_the_harness_command_has_it(self) -> None:
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(harness_main(["help"]), 0)
            self.assertEqual(harness_main(["preview-ready", "--help"]), 0)
        self.assertIn("preview-ready", out.getvalue())
        self.assertIn("--wait", out.getvalue())


if __name__ == "__main__":
    unittest.main()
