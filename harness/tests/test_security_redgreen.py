"""Tests for the gate that runs the regression tests without and with the fix.

On real git repositories. The regression tests are shell scripts, and the wait
before the second run is patched: only Python's cached bytecode needs it.
test_daemon.py has the gate in an assignment.
"""

from __future__ import annotations

import contextlib
import functools
import io
import os
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from typing import Any
from unittest.mock import MagicMock, patch

REPO_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO_ROOT))

from harness.daemon import _on_sigterm
from harness.git import sync_all_repos_from_origin
from harness.handlers.assignment import SECURITY_RULES
from harness.security import redgreen
from harness.security.gates import stopped_by_gate
from harness.security.redgreen import (
    NO_REGRESSION_TEST,
    REDGREEN_CHECK_ERROR,
    TEST_FAILS_WITH_FIX,
    TEST_PASSES_WITHOUT_FIX,
    RedGreenRecord,
    RepoRecord,
    check_redgreen,
    load_record,
    remove_index_locks,
    restore_after_crash,
)
from harness.util import write_json

INBOX = "inbox-1"
TEST = "tests/fix.sh"
# It needs each kind of change that the fix has, and the ignored file.
TEST_SCRIPT = (
    "grep -q fixed src.txt && test -f added.txt && test ! -e gone.txt"
    " && test -f ignored/dep\n"
)
# Each run is counted outside the repository and leaves a file in it.
COMMAND = f"echo run >> ../runs; echo src-$(cat src.txt); touch left; sh {TEST}"
STOP_THE_HARNESS = "kill -TERM $PPID; sleep 60"
# Shows that it is alive by writing `../beat` again and again.
BACKGROUND = "(while :; do echo > ../beat; sleep 0.05; done) & "


def _git(path: Path, *args: str) -> str:
    return subprocess.run(
        ["git", "-C", str(path), *args], check=True, capture_output=True, text=True
    ).stdout.strip()


def _entry(name: str = "repo-a", **fields: object) -> dict[str, Any]:
    return {
        "name": name,
        "regression_tests": [TEST],
        "regression_test_command": COMMAND,
        **fields,
    }


class SecurityRepoTestCase(unittest.TestCase):
    """Repositories with a fix, and the gate that tests it."""

    def setUp(self) -> None:
        tmp = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.origins = tmp / "origins"
        self.workspace = tmp / "workspace"
        self.workspace.mkdir()
        self.record_json = tmp / "redgreen" / "record.json"
        self.start_commits = tmp / "start-commits.json"
        self.heads: dict[str, str] = {}
        self.trees: dict[str, str] = {}
        self.enterContext(patch.object(redgreen, "WORKSPACE", self.workspace))
        self.enterContext(patch.object(redgreen, "REDGREEN_JSON", self.record_json))
        self.enterContext(
            patch.object(redgreen, "START_COMMITS_JSON", self.start_commits)
        )
        self.enterContext(patch.object(redgreen, "sleep"))
        self.enterContext(
            patch.dict(
                os.environ,
                HARNESS_EXP_SECURITY="true",
                GIT_CONFIG_GLOBAL=os.devnull,
                GIT_CONFIG_SYSTEM=os.devnull,
                GIT_AUTHOR_NAME="t",
                GIT_AUTHOR_EMAIL="t@example.com",
                GIT_COMMITTER_NAME="t",
                GIT_COMMITTER_EMAIL="t@example.com",
            )
        )
        self.enterContext(contextlib.redirect_stdout(io.StringIO()))
        self.enterContext(contextlib.redirect_stderr(io.StringIO()))
        # As in the daemon, so that a command can stop it with SIGTERM.
        self.addCleanup(signal.signal, signal.SIGTERM, signal.getsignal(signal.SIGTERM))
        signal.signal(signal.SIGTERM, _on_sigterm)

    def _repo(self, name: str = "repo-a", *, changed: bool = True) -> Path:
        """A clone of its origin, with an uncommitted fix and its regression test."""
        origin = self.origins / name
        origin.mkdir(parents=True)
        _git(origin, "init", "-q", "-b", "main")
        for file, text in {
            ".gitignore": "ignored/\n",
            "src.txt": "bug\n",
            "gone.txt": "old\n",
            "other.txt": "other\n",
        }.items():
            (origin / file).write_text(text, encoding="utf-8")
        _git(origin, "add", "-A")
        _git(origin, "commit", "-q", "-m", "base")
        path = self.workspace / name
        _git(self.workspace, "clone", "-q", str(origin), name)
        (path / "ignored").mkdir()
        (path / "ignored" / "dep").write_text("dep\n", encoding="utf-8")
        if changed:
            (path / "src.txt").write_text("fixed\n", encoding="utf-8")
            (path / "added.txt").write_text("new\n", encoding="utf-8")
            (path / "gone.txt").unlink()
            (path / "tests").mkdir()
            (path / TEST).write_text(TEST_SCRIPT, encoding="utf-8")
        self._remember(name)
        return path

    def _remember(self, name: str) -> None:
        """Take the repository as it is: `_assert_intact` compares with this."""
        path = self.workspace / name
        self.heads[name] = _git(path, "rev-parse", "HEAD")
        _git(path, "add", "-A")
        self.trees[name] = _git(path, "write-tree")
        _git(path, "reset", "-q")

    def _origin_commits(self, file: str) -> None:
        origin = self.origins / "repo-a"
        (origin / file).write_text("from origin\n", encoding="utf-8")
        _git(origin, "add", "-A")
        _git(origin, "commit", "-q", "-m", "origin moved")

    def _check(self, *entries: dict[str, Any], planned: tuple[str, ...] = ()) -> object:
        """What the gate posts, None when it passes."""
        entries = entries or (_entry(),)
        names = planned or tuple(entry["name"] for entry in entries)
        plan = {"repos": [{"name": name} for name in names]}
        state = MagicMock()
        stopped = stopped_by_gate(
            state,
            INBOX,
            "sess-1",
            lambda: check_redgreen(plan, {"repos": list(entries)}, INBOX),
            error_message=REDGREEN_CHECK_ERROR,
        )
        if not stopped:
            return None
        return state.append_event.call_args_list[0].args[0]["body"]

    def _runs(self) -> int:
        """How often the command ran since the last call."""
        runs = self.workspace / "runs"
        count = len(runs.read_text(encoding="utf-8").split()) if runs.exists() else 0
        runs.unlink(missing_ok=True)
        return count

    def _recorded(self, name: str = "repo-a") -> RepoRecord:
        return load_record(INBOX).repos[name]

    def _results(self, name: str = "repo-a") -> tuple[int | None, int | None]:
        repo = self._recorded(name)
        return repo.red_exit_code, repo.green_exit_code

    def _assert_intact(self, *names: str) -> None:
        for name in names or self.trees:
            path = self.workspace / name
            self.assertEqual(_git(path, "rev-parse", "HEAD"), self.heads[name])
            # The files, whatever the index says.
            _git(path, "add", "-A")
            self.assertEqual(_git(path, "write-tree"), self.trees[name])
            self.assertTrue((path / "ignored" / "dep").exists())


class TestRedGreen(SecurityRepoTestCase):
    def _assert_no_background_process(self) -> None:
        beat = self.workspace / "beat"
        self.assertTrue(beat.exists())
        time.sleep(0.2)
        beat.unlink()
        time.sleep(0.3)
        self.assertFalse(beat.exists())

    def test_a_real_fix_passes(self) -> None:
        path = self._repo()
        self.assertIsNone(self._check())
        self._assert_intact()
        self.assertEqual(
            load_record(INBOX),
            RedGreenRecord(
                inbox_id=INBOX,
                repos={
                    "repo-a": RepoRecord(
                        head=self.heads["repo-a"],
                        tree=self.trees["repo-a"],
                        red_exit_code=1,
                        green_exit_code=0,
                    )
                },
            ),
        )
        files = _git(path, "ls-tree", "-r", "--name-only", self.trees["repo-a"])
        self.assertEqual(
            files.split(), [".gitignore", "added.txt", "other.txt", "src.txt", TEST]
        )

    def test_the_output_of_the_runs_is_only_in_their_logs(self) -> None:
        self._repo()
        entry = _entry(regression_test_command=f"echo src-err >&2; {COMMAND}")
        self.assertIsNone(self._check(entry))
        for name, text in (("red", "src-bug\n"), ("green", "src-fixed\n")):
            log = self.record_json.with_name(f"repo-a-{name}.log")
            self.assertEqual(log.read_text(encoding="utf-8"), f"src-err\n{text}")
        for stream in (sys.stdout, sys.stderr):
            assert isinstance(stream, io.StringIO)
            self.assertNotIn("src-bug", stream.getvalue())
            # An agent chose this name, so it can quote the ticket too.
            self.assertNotIn(TEST, stream.getvalue())

    def test_a_test_that_proves_nothing_fails_the_gate(self) -> None:
        self._repo()
        for command, message, results in (
            ("grep -q . src.txt", TEST_PASSES_WITHOUT_FIX, (0, None)),
            ("grep -q never src.txt", TEST_FAILS_WITH_FIX, (1, 1)),
        ):
            with self.subTest(command):
                self.record_json.unlink(missing_ok=True)
                entry = _entry(regression_test_command=f"{COMMAND}; {command}")
                self.assertEqual(self._check(entry), message)
                self._assert_intact()
                self.assertEqual(self._results(), results)
                # The same after a restart, without another run.
                self._runs()
                self.assertEqual(self._check(entry), message)
                self.assertEqual(self._runs(), 0)

    def _nested_repo(self, path: Path) -> None:
        path.mkdir()
        _git(path, "init", "-q")
        (path / "file.txt").write_text("nested\n", encoding="utf-8")
        _git(path, "add", "-A")
        _git(path, "commit", "-q", "-m", "nested")

    def test_no_regression_test(self) -> None:
        path = self._repo()
        self._nested_repo(path / "nested")
        (path / "link.sh").symlink_to(TEST)
        self._remember("repo-a")
        tests: list[object] = [
            *(None, [], TEST, [TEST, "other.txt"]),
            *([name] for name in ("", ".", "missing.sh", "other.txt", "gone.txt")),
            *([name] for name in ("tests", "link.sh", "nested", "nested/file.txt")),
            *([name] for name in (f"{path}/{TEST}", f"../repo-a/{TEST}", "*.sh")),
        ]
        for fields in (
            *({"regression_tests": value} for value in tests),
            *({"regression_test_command": value} for value in (None, "", " \n")),
        ):
            with self.subTest(fields):
                self.assertEqual(self._check(_entry(**fields)), NO_REGRESSION_TEST)
        with self.subTest("no fields"):
            self.assertEqual(self._check({"name": "repo-a"}), NO_REGRESSION_TEST)
        self.assertEqual(self._runs(), 0)
        self._assert_intact()

    def test_a_changed_repo_that_the_plan_or_the_output_lacks(self) -> None:
        self._repo()
        self._repo("repo-b")
        for entries, planned in (
            ([_entry()], ("repo-a", "repo-b")),
            ([_entry(), {"name": "repo-b"}], ("repo-a",)),
        ):
            with self.subTest(planned):
                self.assertEqual(
                    self._check(*entries, planned=planned), NO_REGRESSION_TEST
                )

    def test_a_path_may_start_with_a_dot(self) -> None:
        self._repo()
        self.assertIsNone(self._check(_entry(regression_tests=[f"./{TEST}"])))

    def test_paths_are_not_patterns(self) -> None:
        """As a pattern each of these names has `src.txt` too, which is the fix."""
        path = self._repo()
        for name in ("*.txt", ":(glob)s*.txt"):
            (path / name).write_text("test\n", encoding="utf-8")
        for name in ("*.txt", ":(glob)s*.txt"):
            with self.subTest(name):
                self.record_json.unlink(missing_ok=True)
                entry = _entry(
                    regression_tests=[name],
                    regression_test_command="grep -q fixed src.txt",
                )
                self.assertIsNone(self._check(entry))

    def test_a_timeout_is_no_result(self) -> None:
        self._repo()
        command = f"{BACKGROUND}sleep 60"
        with patch.object(redgreen, "RUN_TIMEOUT_SECONDS", 0.5):
            self.assertEqual(
                self._check(_entry(regression_test_command=command)),
                REDGREEN_CHECK_ERROR,
            )
        self._assert_no_background_process()
        self._assert_intact()
        self.assertEqual(self._results(), (None, None))

    def test_a_background_process_ends_with_its_run(self) -> None:
        self._repo()
        with self.subTest("normal exit"):
            command = f"{BACKGROUND}sleep 0.2; {COMMAND}"
            self.assertIsNone(self._check(_entry(regression_test_command=command)))
            self._assert_no_background_process()
        with self.subTest("the harness is stopped"):
            self.record_json.unlink()
            command = f"{BACKGROUND}sleep 0.2; {STOP_THE_HARNESS}"
            with self.assertRaises(SystemExit):
                self._check(_entry(regression_test_command=command))
            self._assert_no_background_process()
            self._assert_intact()
            self.assertEqual(self._results(), (None, None))

    def test_no_hook_of_the_repo_runs(self) -> None:
        path = self._repo()
        ran = self.workspace / "hook-ran"
        hooks = path / ".git" / "hooks"
        hooks.mkdir(exist_ok=True)
        for name in ("post-checkout", "post-index-change"):
            (hooks / name).write_text(f"#!/bin/sh\necho {name} >> '{ran}'\n")
            (hooks / name).chmod(0o755)
        self.assertIsNone(self._check())
        restore_after_crash(INBOX)
        self.assertFalse(ran.exists())
        _git(path, "checkout", "-q", "-b", "with-hooks")
        self.assertIn("post-checkout", ran.read_text(encoding="utf-8"))

    def test_a_git_error_fails_the_gate(self) -> None:
        path = self._repo()
        (path / ".git" / "index.lock").touch()
        self.assertEqual(self._check(), REDGREEN_CHECK_ERROR)
        self.assertEqual(self._check(_entry("missing")), REDGREEN_CHECK_ERROR)

    def test_a_restore_error_fails_the_gate_and_the_others_are_restored(self) -> None:
        for number, (command, restored, stops) in enumerate((
            ("touch .git/index.lock", "b", False),
            # The test passes without the fix: the restore error counts more.
            ("touch ../$b/.git/index.lock", "a", False),
            ("git commit -q -m moved", "b", False),
            (f"touch .git/index.lock; {STOP_THE_HARNESS}", "b", True),
        )):
            with self.subTest(command):
                a, b = (f"repo-{number}-{letter}" for letter in "ab")
                self._repo(a)
                self._repo(b)
                command = f"b={b}; touch left ../$b/left; {command}"
                entries = (_entry(a, regression_test_command=command), _entry(b))
                if stops:
                    with self.assertRaises(SystemExit):
                        self._check(*entries)
                else:
                    self.assertEqual(self._check(*entries), REDGREEN_CHECK_ERROR)
                self._assert_intact(a if restored == "a" else b)

    def _crash(self, stop_at: str, *entries: dict[str, Any]) -> None:
        """End the check at a call of this function, with nothing restored."""
        with (
            patch.object(redgreen, "_restore", side_effect=SystemExit),
            patch.object(redgreen, stop_at, side_effect=SystemExit),
            self.assertRaises(SystemExit),
        ):
            self._check(*entries)

    def test_a_restart_goes_on_after_the_last_result(self) -> None:
        path = self._repo()
        for stop_at, source, results, runs_left in (
            ("_run", "bug\n", (None, None), 2),
            ("_checkout_tree", "bug\n", (1, None), 1),
            ("_restore", "fixed\n", (1, 0), 0),
        ):
            with self.subTest(stop_at):
                self.record_json.unlink(missing_ok=True)
                self._crash(stop_at)
                self.assertEqual((path / "src.txt").read_text("utf-8"), source)
                self.assertEqual(self._results(), results)
                self._runs()
                # What a git command that was killed leaves behind.
                (path / ".git" / "index.lock").touch()

                remove_index_locks()
                restore_after_crash(INBOX)
                self._assert_intact()
                self.assertIsNone(self._check())
                self.assertEqual(self._runs(), runs_left)
                self.assertEqual(self._results(), (1, 0))
                self._assert_intact()

    def test_a_shutdown_while_the_change_is_staged(self) -> None:
        """There is no record yet, and the killed `git add` leaves the index locked."""
        for number, lock in enumerate((".git/index.lock", "../git-dir/index.lock")):
            with self.subTest(lock):
                name = f"repo-{number}"
                path = self._repo(name)
                if number:
                    # As in a worktree, `.git` is a file.
                    _git(path, "init", "-q", "--separate-git-dir", "../git-dir")
                attributes = path / _git(path, "rev-parse", "--git-path", "info")
                attributes.mkdir(exist_ok=True)
                (attributes / "attributes").write_text("src.txt filter=stop\n")
                stop = f"kill -TERM {os.getpid()}; sleep 5"
                _git(path, "config", "filter.stop.clean", stop)
                with self.assertRaises(SystemExit):
                    self._check(_entry(name))
                _git(path, "config", "--unset", "filter.stop.clean")
                self.assertTrue((path / lock).exists())
                self.assertFalse(self.record_json.exists())
                # Git cannot read this one, which must not keep the others locked.
                (self.workspace / "broken" / ".git").mkdir(parents=True, exist_ok=True)

                remove_index_locks()
                self.assertFalse((path / lock).exists())
                self.assertIsNone(self._check(_entry(name)))
                self._assert_intact(name)
                self.record_json.unlink()

    def test_files_that_the_fix_untracks_and_ignores_stay(self) -> None:
        path = self._repo()
        names = [" config*.env", "conf/é", "link"]
        config, key, link = (path / name for name in names)
        key.parent.mkdir()
        for file in (config, key):
            file.write_text("committed\n", encoding="utf-8")
        link.symlink_to("other.txt")
        _git(path, "--literal-pathspecs", "add", *names)
        _git(path, "commit", "-q", "-m", "files that should not be tracked")

        (path / ".gitignore").write_text("ignored/\n*.env\nconf/\nlink\n", "utf-8")
        for file in (config, key):
            file.write_text("local\n", encoding="utf-8")
        config.chmod(0o755)
        link.unlink()
        link.symlink_to("src.txt")
        untrack = ("--literal-pathspecs", "rm", "-q", "--cached", *names)
        _git(path, *untrack)
        self._remember("repo-a")
        _git(path, *untrack)

        def assert_kept() -> None:
            self._assert_intact()
            for file in (config, key):
                self.assertEqual(file.read_text(encoding="utf-8"), "local\n")
            self.assertTrue(os.access(config, os.X_OK))
            self.assertFalse(os.access(key, os.X_OK))
            self.assertEqual(os.readlink(link), "src.txt")

        # Each run also writes to one of the files.
        show = "cat *.env conf/é; readlink link; echo junk > conf/é"
        for command, message in (
            (COMMAND, None),
            ("true", TEST_PASSES_WITHOUT_FIX),
            ("false", TEST_FAILS_WITH_FIX),
        ):
            with self.subTest(command):
                self.record_json.unlink(missing_ok=True)
                entry = _entry(regression_test_command=f"{show}; {command}")
                self.assertEqual(self._check(entry), message)
                assert_kept()
        for name, text in (
            ("red", "committed\ncommitted\nother.txt\n"),
            ("green", "local\nlocal\nsrc.txt\n"),
        ):
            log = self.record_json.with_name(f"repo-a-{name}.log")
            self.assertEqual(log.read_text(encoding="utf-8"), text)
        for stop_at, runs_left in (
            ("_save", 2),
            ("_run", 2),
            ("_checkout_tree", 1),
            ("_restore", 0),
        ):
            with self.subTest(stop_at):
                self.record_json.unlink(missing_ok=True)
                self._crash(stop_at)
                self._runs()
                restore_after_crash(INBOX)
                assert_kept()
                self.assertIsNone(self._check())
                self.assertEqual(self._runs(), runs_left)
                assert_kept()

    def test_ignored_files_stay_when_a_file_and_a_directory_swap(self) -> None:
        """The run without the fix needs HEAD's files in the place of these."""
        # Git quotes a name with such a letter in its output.
        file, link, folder = ("echo > lib-é", "ln -s ignored lib-é", "mkdir lib-é")
        for number, (old, new, pattern, kept, command) in enumerate((
            (
                file,
                f"{folder} lib-é/deps; touch lib-é/index.js lib-é/deps/a",
                "deps/",
                "lib-é/deps/a",
                "test -f lib-é/deps/a",
            ),
            (link, f"{folder}; touch lib-é/a", "lib-é/", "lib-é/a", "test -f lib-é/a"),
            (f"{folder}; touch lib-é/old", link, "lib-é", "lib-é", "test -L lib-é"),
        )):
            with self.subTest(old):
                name = f"repo-{number}"
                path = self._repo(name)
                run = functools.partial(
                    subprocess.run, shell=True, cwd=path, check=True
                )
                run(f"{old}; git add lib-é; git commit -q -m old")
                # Two more ignored files, with only the start of a name in common.
                run(f"rm -r lib-é; {new}; mkdir lib-é-b; touch lib lib-é-b/a")
                (path / ".gitignore").write_text(
                    f"ignored/\n{pattern}\n/lib\nlib-é-b/\n", encoding="utf-8"
                )
                self._remember(name)
                _git(path, "add", "-A")
                ignored = _git(path, "ls-files", "--others")

                entry = _entry(name, regression_test_command=command)
                self.assertIsNone(self._check(entry))
                self._assert_intact(name)
                self.assertEqual(_git(path, "ls-files", "--others"), ignored)
                repo = self._recorded(name)
                assert repo.files_tree is not None
                names = _git(
                    path,
                    *("diff-tree", "-r", "-z", "--name-only"),
                    *(repo.tree, repo.files_tree),
                )
                self.assertEqual(names, f"{kept}\0")

    def test_the_second_run_does_not_use_bytecode_of_the_first(self) -> None:
        """Python takes a cached file as valid when the source has the same size and
        the same time in whole seconds."""
        path = self._repo(changed=False)
        app = path / "app.py"
        (path / ".gitignore").write_text("ignored/\n__pycache__/\n", "utf-8")
        app.write_text("FIXED = 0\n", encoding="utf-8")
        _git(path, "add", "-A")
        _git(path, "commit", "-q", "-m", "app")
        app.write_text("FIXED = 1\n", encoding="utf-8")
        (path / "test_app.py").write_text("import app\nassert app.FIXED\n", "utf-8")
        entry = _entry(
            regression_tests=["test_app.py"],
            regression_test_command=(
                f"PYTHONDONTWRITEBYTECODE= '{sys.executable}' test_app.py"
            ),
        )
        with patch.object(redgreen, "sleep", time.sleep):
            self.assertIsNone(self._check(entry))
        self.assertTrue((path / "__pycache__").exists())

    def test_a_restore_error_after_a_crash(self) -> None:
        path = self._repo()
        left = self._repo("repo-b") / "left"
        self._crash("_run", _entry(), _entry("repo-b"))
        path.rename(self.workspace / "moved")
        left.touch()
        with self.assertRaises(subprocess.CalledProcessError):
            restore_after_crash(INBOX)
        self.assertFalse(left.exists())

    def test_a_record_of_another_round_or_a_broken_one_is_ignored(self) -> None:
        path = self._repo()
        repos = {
            "repo-a": {
                "head": self.heads["repo-a"],
                # A restore to this tree would undo the fix.
                "tree": _git(path, "rev-parse", "HEAD^{tree}"),
            }
        }
        write_json(self.record_json, {"inbox_id": "inbox-0", "repos": repos})
        for content in (
            self.record_json.read_bytes(),
            b"{not json",
            b"\xff",
            b"[]",
            b'{"inbox_id": "inbox-1", "repos": {"repo-a": {"head": "x"}}}',
        ):
            with self.subTest(content):
                self.record_json.write_bytes(content)
                restore_after_crash(INBOX)
                self._assert_intact()
                self.assertIsNone(self._check())
                self.assertEqual(self._runs(), 2)
                self.assertEqual(self._recorded().tree, self.trees["repo-a"])

    def test_results_count_only_for_the_same_commit_and_tree(self) -> None:
        path = self._repo()
        self.assertIsNone(self._check())
        self._runs()
        with self.subTest("another commit, the same tree"):
            _git(path, "reset", "-q")
            _git(path, "commit", "-q", "--allow-empty", "-m", "empty")
            self._remember("repo-a")
            self.assertIsNone(self._check())
            self.assertEqual(self._runs(), 2)
            self._assert_intact()
        with self.subTest("the same commit, another tree"):
            (path / "added.txt").write_text("newer\n", encoding="utf-8")
            self._remember("repo-a")
            self.assertIsNone(self._check())
            self.assertEqual(self._runs(), 2)
            self._assert_intact()

    def test_a_restart_that_syncs_to_a_new_commit_tests_again(self) -> None:
        path = self._repo()
        self._crash("_checkout_tree")
        self._runs()
        self._origin_commits("other.txt")
        restore_after_crash(INBOX)
        sync_all_repos_from_origin(self.workspace)

        new_head = _git(self.origins / "repo-a", "rev-parse", "HEAD")
        self._remember("repo-a")
        self.assertEqual(self.heads["repo-a"], new_head)
        # One more restart. The old tree would undo origin's commit.
        restore_after_crash(INBOX)
        self._assert_intact()

        self.assertIsNone(self._check())
        self.assertEqual(self._runs(), 2)
        self._assert_intact()
        self.assertEqual(self._recorded().head, new_head)
        self.assertEqual(self._recorded().tree, self.trees["repo-a"])
        for file, text in (("src.txt", "fixed\n"), ("other.txt", "from origin\n")):
            self.assertEqual((path / file).read_text(encoding="utf-8"), text)

    def test_the_second_of_two_repos_fails(self) -> None:
        self._repo()
        self._repo("repo-b")
        entries = (_entry(), _entry("repo-b", regression_test_command="true"))
        self.assertEqual(self._check(*entries), TEST_PASSES_WITHOUT_FIX)
        self._assert_intact()
        self.assertEqual(self._results("repo-a"), (1, 0))

    def test_an_unchanged_repo_is_recorded_and_not_tested(self) -> None:
        self._repo()
        self._repo("repo-b", changed=False)
        self.assertIsNone(self._check(_entry("repo-b", regression_tests=[]), _entry()))
        self.assertEqual(self._runs(), 2)
        self.assertEqual(
            self._recorded("repo-b"),
            RepoRecord(head=self.heads["repo-b"], tree=self.trees["repo-b"]),
        )
        self.assertEqual(self._results("repo-a"), (1, 0))

    def test_nested_repos(self) -> None:
        """One that is part of the change stays, one that a run made goes."""
        path = self._repo()
        self._nested_repo(path / "nested")
        self._remember("repo-a")
        command = f"git clone -q nested left-repo; {COMMAND}"
        self.assertIsNone(self._check(_entry(regression_test_command=command)))
        self._assert_intact()
        self.assertFalse((path / "left-repo").exists())
        self.assertEqual(
            (path / "nested" / "file.txt").read_text(encoding="utf-8"), "nested\n"
        )
        self.assertEqual(_git(path / "nested", "status", "--short"), "")

    def test_changes_inside_a_nested_repo_fail_the_gate(self) -> None:
        """The commit does not have them, so the test must not pass with them."""
        path = self._repo()
        nested = path / "nested"
        self._nested_repo(nested)
        self._remember("repo-a")
        for change in ("echo >> nested/file.txt", "touch nested/new.txt"):
            entry = _entry(regression_test_command=f"{change}; {COMMAND}")
            # The second time they are there before the first run.
            for entries in ((entry,), ()):
                with self.subTest(change, before=not entries):
                    self.record_json.unlink(missing_ok=True)
                    self.assertEqual(self._check(*entries), REDGREEN_CHECK_ERROR)
                    self.assertEqual(self._results(), (1, None))
            _git(nested, "reset", "-q", "--hard")
            _git(nested, "clean", "-fdq")
        self.assertIsNone(self._check())

    def test_the_agents_are_told_what_the_gates_need(self) -> None:
        rules = " ".join(SECURITY_RULES.split())
        for text in (
            "Every repository that the change touches needs one",
            "set `regression_tests` to the regression test files",
            "Keep the tests in files that hold no part of the fix",
            "Set `regression_test_command` to one shell command",
            f"at most {redgreen.RUN_TIMEOUT_SECONDS // 60} minutes",
            "Do not commit, pull or check out another commit: that fails the task",
        ):
            self.assertIn(text, rules)


if __name__ == "__main__":
    unittest.main()
