"""Tests for the bootstrap script's step directory.

The script runs as root in a sandbox. Here it runs as the test's user: the
proxy setup is off by default, and GIT_CONFIG_SYSTEM points its one
system-wide git setting at a file in the test's directory.
"""

from __future__ import annotations

import os
import subprocess
import tempfile
import time
import unittest
from pathlib import Path

BOOTSTRAP = Path(__file__).resolve().parents[1] / "scripts" / "bootstrap.sh"


class BootstrapStepsTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.steps = self.root / "bootstrap.d"
        self.log = self.root / "ran.log"

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def step(self, name: str, body: str, *, executable: bool = False) -> Path:
        self.steps.mkdir(exist_ok=True)
        path = self.steps / name
        path.write_text(body)
        path.chmod(0o755 if executable else 0o644)
        return path

    def logs(self, name: str) -> str:
        return f'echo "{name}" >> "{self.log}"\n'

    def run_bootstrap(self, **env: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            ["bash", str(BOOTSTRAP)],
            capture_output=True,
            text=True,
            check=False,
            env={
                "PATH": os.environ["PATH"],
                "HOME": str(self.root),
                "GIT_CONFIG_SYSTEM": str(self.root / "gitconfig"),
                "DEVBOX_BOOTSTRAP_DIR": str(self.steps),
                **env,
            },
        )

    def ran(self) -> list[str]:
        return self.log.read_text().split() if self.log.exists() else []

    def test_no_directory_is_fine(self) -> None:
        result = self.run_bootstrap()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn("bootstrap: running", result.stderr)

    def test_an_empty_directory_is_fine(self) -> None:
        self.steps.mkdir()
        result = self.run_bootstrap()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.ran(), [])

    def test_steps_run_in_name_order(self) -> None:
        self.step("20-second.sh", self.logs("second"))
        self.step("10-first.sh", self.logs("first"))
        self.step("30-third.sh", self.logs("third"))
        result = self.run_bootstrap()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.ran(), ["first", "second", "third"])
        self.assertIn(f"bootstrap: running {self.steps}/10-first.sh", result.stderr)

    def test_the_order_does_not_depend_on_the_locale(self) -> None:
        # In en_US.UTF-8 "a-lower" sorts before "B-upper". In the C locale,
        # which the script uses, capitals come first.
        self.step("a-lower.sh", self.logs("a-lower"))
        self.step("B-upper.sh", self.logs("B-upper"))
        self.step("9-nine.sh", self.logs("9-nine"))
        self.step("10-ten.sh", self.logs("10-ten"))
        for locale in ("en_US.UTF-8", "C.UTF-8", "C"):
            self.log.unlink(missing_ok=True)
            result = self.run_bootstrap(LC_ALL=locale, LANG=locale)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(
                self.ran(), ["10-ten", "9-nine", "B-upper", "a-lower"], locale
            )

    def test_a_step_runs_whether_or_not_it_is_executable(self) -> None:
        self.step("10-plain.sh", self.logs("plain"), executable=False)
        self.step("20-exec.sh", self.logs("exec"), executable=True)
        self.assertEqual(self.run_bootstrap().returncode, 0)
        self.assertEqual(self.ran(), ["plain", "exec"])

    def test_only_sh_files_are_steps(self) -> None:
        self.step("10-step.sh", self.logs("step"))
        self.step("README", self.logs("readme"))
        self.step("20-step.sh.disabled", self.logs("disabled"))
        (self.steps / "30-dir.sh").mkdir()
        result = self.run_bootstrap()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.ran(), ["step"])

    def test_a_failing_step_stops_the_bootstrap_with_its_exit_code(self) -> None:
        self.step("10-ok.sh", self.logs("ok"))
        self.step("20-bad.sh", self.logs("bad") + "exit 7\n")
        self.step("30-never.sh", self.logs("never"))
        result = self.run_bootstrap()
        self.assertEqual(result.returncode, 7)
        self.assertEqual(self.ran(), ["ok", "bad"])
        self.assertIn(f"bootstrap: {self.steps}/20-bad.sh failed (rc=7)", result.stderr)

    def test_steps_run_after_the_scripts_own_setup(self) -> None:
        self.step(
            "10-check.sh",
            f'git config --system --get safe.directory >> "{self.log}"\n',
        )
        self.assertEqual(self.run_bootstrap().returncode, 0)
        self.assertEqual(self.ran(), ["*"])

    def test_a_step_gets_the_sandbox_environment(self) -> None:
        self.step("10-env.sh", f'echo "$STACK_MODE" >> "{self.log}"\n')
        self.assertEqual(self.run_bootstrap(STACK_MODE="warm").returncode, 0)
        self.assertEqual(self.ran(), ["warm"])

    def test_what_a_step_exports_does_not_reach_later_steps(self) -> None:
        self.step("10-export.sh", "export LEAKED=yes\n")
        self.step("20-read.sh", f'echo "${{LEAKED:-unset}}" >> "{self.log}"\n')
        self.assertEqual(self.run_bootstrap().returncode, 0)
        self.assertEqual(self.ran(), ["unset"])

    def test_a_process_a_step_leaves_behind_keeps_running(self) -> None:
        marker = self.root / "late"
        self.step(
            "10-background.sh",
            f'(sleep 0.3; echo late > "{marker}") >/dev/null 2>&1 &\n',
        )
        result = self.run_bootstrap()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse(marker.exists())
        for _ in range(100):
            if marker.exists():
                break
            time.sleep(0.05)
        self.assertTrue(marker.exists())


if __name__ == "__main__":
    unittest.main()
