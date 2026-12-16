"""Tests for the check that in security mode only the tested change is committed.

On real git repositories, with publishing turned on: in this mode the harness
itself never pushes. test_daemon.py has the check in an assignment.
"""

from __future__ import annotations

import json
import os
import subprocess
from collections.abc import Callable
from pathlib import Path
from unittest.mock import MagicMock, patch

from harness import git
from harness.git import (
    CommitPublishError,
    UntestedChangeError,
    commit_one_repo,
    sync_all_repos_from_origin,
)
from harness.security import redgreen
from harness.security.redgreen import (
    UNTESTED_CHANGE,
    check_tested_trees,
    load_record,
    save_start_commits,
    tested_change,
)
from tests.test_security_redgreen import (
    INBOX,
    SecurityRepoTestCase,
    _entry,
    _git,
)

BRANCH = "devbox/12345678"
HOOKS = ("pre-commit", "commit-msg", "post-checkout", "pre-push", "post-index-change")


class TestOnlyTheTestedChangeIsCommitted(SecurityRepoTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.enterContext(
            patch.object(git, "dry_run_publish_enabled", return_value=False)
        )
        self.client = MagicMock(spec=git.GitHubClient)
        self.client.get_ref_sha.side_effect = self._origin_ref

    def _origin_ref(self, _owner: str, name: str, ref: str) -> str | None:
        argv = ["git", "-C", str(self.origins / name), "rev-parse", "-q", "--verify"]
        result = subprocess.run(
            [*argv, f"refs/{ref}"], capture_output=True, text=True, check=False
        )
        return result.stdout.strip() or None

    def _use_origin(self, name: str) -> None:
        """The remote has the address of a code host, and git takes the local one."""
        path = self.workspace / name
        host = "https://github.com/acme/"
        _git(path, "config", "remote.origin.url", f"{host}{name}")
        _git(path, "config", f"url.{self.origins}/.insteadOf", host)

    def _start(self, sync: Callable[[], object] = lambda: None) -> None:
        """The setup of a round, also after a restart."""
        with save_start_commits(INBOX):
            sync()

    def _sync(self) -> None:
        self._start(lambda: sync_all_repos_from_origin(self.workspace))

    def _test(self, *names: str) -> None:
        self.assertIsNone(self._check(*(_entry(name) for name in names)))
        self._runs()

    def _tested_repo(self, name: str = "repo-a", *, changed: bool = True) -> Path:
        path = self._repo(name, changed=changed)
        self._use_origin(name)
        self.start_commits.unlink(missing_ok=True)
        self._start()
        self._test(*self.trees)
        return path

    def _compare(self, *names: str) -> str | None:
        repos = {"repos": [{"name": name} for name in names or ("repo-a",)]}
        return check_tested_trees(repos, repos, INBOX)

    def _commit(self, name: str = "repo-a") -> str:
        return commit_one_repo(
            self.workspace / name,
            client=self.client,
            branch_name=BRANCH,
            commit_message="fix: thing",
            tested=tested_change(name, INBOX),
        )["commit_sha"]

    def _state(self, name: str) -> tuple[str, str]:
        """The commits of the checkout, and the branches of its origin."""
        return (
            _git(self.workspace / name, "rev-list", "--all"),
            _git(self.origins / name, "for-each-ref"),
        )

    def _assert_refused(self, name: str = "repo-a") -> None:
        before = self._state(name)
        with self.assertRaises(UntestedChangeError):
            self._commit(name)
        self.assertEqual(self._state(name), before)

    def _assert_committed(self, name: str = "repo-a") -> None:
        commit = self._commit(name)
        self.assertEqual(self._origin_ref("", name, f"heads/{BRANCH}"), commit)
        path = self.workspace / name
        self.assertEqual(
            _git(path, "rev-parse", f"{commit}^{{tree}}", f"{commit}^@").split(),
            [self.trees[name], self.heads[name]],
        )

    def _commit_tree(self, path: Path, tree: str, parent: str) -> str:
        # The message keeps one made in origin from being the same commit.
        return _git(path, "commit-tree", tree, "-p", parent, "-m", str(path))

    def test_the_tested_change_is_committed_once(self) -> None:
        path = self._tested_repo()
        self.assertIsNone(self._compare())
        self._assert_committed()
        commits = self._state("repo-a")
        for restart in ("pushed", "not pushed"):
            with self.subTest(restart):
                if restart == "not pushed":
                    _git(self.origins / "repo-a", "branch", "-D", BRANCH)
                self.assertIsNone(self._compare())
                self._assert_committed()
                self.assertEqual(self._state("repo-a"), commits)
        self.assertEqual(self._runs(), 0)
        self.assertEqual(_git(path, "status", "--short"), "")

    def test_a_restart_between_the_branch_and_the_commit(self) -> None:
        _git(self._tested_repo(), "checkout", "-q", "-b", BRANCH)
        self.assertIsNone(self._compare())
        self._assert_committed()

    def test_another_tree_or_commit_is_refused(self) -> None:
        for number, change in enumerate((
            "echo more >> src.txt",
            "touch new.txt",
            "git rm -qf tests/fix.sh",
            # The same files at the end, on a commit that is not tested.
            "git reset -q; git commit -q --allow-empty -m agent",
            "git add -A; git commit -q -m agent; git commit -q --allow-empty -m agent",
            f"git reset -q; git checkout -q -b {BRANCH}; git commit -q --allow-empty -m x",
        )):
            with self.subTest(change):
                name = f"repo-{number}"
                path = self._repo(name)
                self._use_origin(name)
                self.start_commits.unlink(missing_ok=True)
                self._start()
                self._test(name)
                subprocess.run(change, shell=True, cwd=path, check=True)
                self.assertEqual(self._compare(name), UNTESTED_CHANGE)
                self._assert_refused(name)

    def test_without_a_passed_test_everything_is_refused(self) -> None:
        self._tested_repo()
        record = load_record(INBOX)
        for results in ((None, None), (0, None), (0, 0), (1, None), (1, 1), (None, 0)):
            with self.subTest(results):
                repo = record.repos["repo-a"]
                repo.red_exit_code, repo.green_exit_code = results
                redgreen._save(record)
                self.assertEqual(self._compare(), UNTESTED_CHANGE)
                self._assert_refused()
        for gone in (self.record_json, self.start_commits):
            with self.subTest(gone.name):
                self.record_json.unlink(missing_ok=True)
                self._test("repo-a")
                gone.unlink()
                self.assertEqual(self._compare(), UNTESTED_CHANGE)
                self._assert_refused()

    def test_a_remote_branch_is_accepted_only_with_the_tested_change(self) -> None:
        path = self._tested_repo()
        origin = self.origins / "repo-a"
        head, tree = self.heads["repo-a"], self.trees["repo-a"]
        seed_tree = _git(path, "rev-parse", "HEAD^{tree}")
        between = self._commit_tree(path, seed_tree, head)
        for case, commit, accepted in (
            ("another tree", between, False),
            ("another parent", self._commit_tree(path, tree, between), False),
            ("only on origin", self._commit_tree(origin, seed_tree, head), False),
            ("the tested change", self._commit_tree(path, tree, head), True),
        ):
            with self.subTest(case):
                if case != "only on origin":
                    _git(path, "push", "-q", "-f", "origin", f"{commit}:refs/heads/tmp")
                _git(origin, "update-ref", f"refs/heads/{BRANCH}", commit)
                if accepted:
                    before = self._state("repo-a")
                    self.assertEqual(self._commit(), commit)
                    self.assertEqual(self._state("repo-a"), before)
                else:
                    self._assert_refused()

    def test_a_local_branch_at_another_commit_is_replaced(self) -> None:
        for name in ("another-tree", "another-parent"):
            with self.subTest(name):
                path = self._tested_repo(name)
                commit = self._commit_tree(path, "HEAD^{tree}", "HEAD")
                if name == "another-parent":
                    commit = self._commit_tree(path, self.trees[name], commit)
                _git(path, "branch", BRANCH, commit)
                self.assertIsNone(self._compare(name))
                self._assert_committed(name)

    def test_a_change_that_is_staged_after_the_comparison_is_refused(self) -> None:
        run_cmd = git.run_cmd
        for dry_run, locked in ((False, False), (True, False), (False, True)):
            with self.subTest(dry_run=dry_run, locked=locked):
                name = f"repo-{dry_run}-{locked}"
                path = self._tested_repo(name)
                before = self._state(name)
                lock = path / ".git" / "HEAD.lock"

                def stage_before_commit(
                    argv, *, path=path, locked=locked, lock=lock, **kwargs
                ):
                    if "commit" in argv:
                        (path / "new.txt").touch()
                        _git(path, "add", "new.txt")
                    if locked and "reset" in argv:
                        lock.touch()
                    return run_cmd(argv, **kwargs)

                with (
                    patch.object(git, "dry_run_publish_enabled", return_value=dry_run),
                    patch.object(git, "run_cmd", stage_before_commit),
                    self.assertRaises(UntestedChangeError),
                ):
                    self._commit(name)
                # The commit is taken back when git can, and nothing is on origin.
                after = self._state(name)
                self.assertEqual(after[0] == before[0], not locked)
                self.assertEqual(after[1], before[1])
                lock.unlink(missing_ok=True)
                # Not after a restart either.
                self._assert_refused(name)

    def test_a_commit_that_is_added_before_the_push_is_not_pushed(self) -> None:
        path = self._tested_repo()
        run_cmd = git.run_cmd

        def commit_before_push(argv, **kwargs):
            if "push" in argv:
                _git(path, "commit", "-q", "--allow-empty", "-m", "other")
            return run_cmd(argv, **kwargs)

        with patch.object(git, "run_cmd", commit_before_push):
            self._assert_committed()
        self.assertEqual(_git(path, "log", "-1", "--format=%s"), "other")

    def test_an_unchanged_repo_is_not_published_after_a_restart_either(self) -> None:
        self._tested_repo()
        path = self._tested_repo("repo-b", changed=False)
        for attempt in (1, 2):
            with self.subTest(attempt):
                self.assertIsNone(self._compare("repo-a", "repo-b"))
                before = self._state("repo-b")
                with self.assertRaisesRegex(
                    CommitPublishError, f"^No working tree changes in {path}$"
                ):
                    self._commit("repo-b")
                self.assertEqual(self._state("repo-b"), before)
        self.assertEqual(_git(path, "branch", "--show-current"), BRANCH)

    def test_one_repo_stops_all_of_them_until_one_is_committed(self) -> None:
        names = ("repo-a", "repo-b")
        for name in names:
            path = self._tested_repo(name)
        (path / "new.txt").touch()
        self.assertEqual(self._compare(*names), UNTESTED_CHANGE)

        lock = path / ".git" / "index.lock"
        lock.touch()
        with self.assertRaises(subprocess.CalledProcessError):
            self._compare(*names)
        self._assert_committed("repo-a")
        # The lock does not matter: nothing is staged.
        self.assertIsNone(self._compare(*names))
        lock.unlink()
        self.assertIsNone(self._compare(*names))
        self._assert_refused("repo-b")

    def _agent_commits(self, name: str = "repo-a") -> None:
        path = self.workspace / name
        _git(path, "add", "-A")
        _git(path, "commit", "-q", "-m", "agent")

    def test_an_agents_commit_is_found_in_any_kind_of_checkout(self) -> None:
        self._repo()
        self._origin_commits("other.txt")
        origin = f"file://{self.origins / 'repo-a'}"
        shallow = ("--depth", "1", "--single-branch", "--branch", "main")
        for number, (clone, prepare) in enumerate((
            (shallow, ("status",)),
            (shallow, ("checkout", "-q", "--detach")),
            ((), ("update-ref", "-d", "refs/remotes/origin/main")),
        )):
            with self.subTest(clone=clone, prepare=prepare):
                name = f"clone-{number}"
                path = self.workspace / name
                _git(self.workspace, "clone", "-q", *clone, origin, name)
                _git(path, *prepare)
                self.start_commits.unlink(missing_ok=True)
                self._start()
                (path / "src.txt").write_text("fixed\n", encoding="utf-8")
                (path / "new-test.sh").write_text("grep -q fixed src.txt\n", "utf-8")
                entry = _entry(
                    name,
                    regression_tests=["new-test.sh"],
                    regression_test_command="sh new-test.sh",
                )
                self.assertIsNone(self._check(entry))
                self.assertIsNone(self._compare(name))

                # Before the tests run, as an agent does it. Nothing is left to test.
                self._agent_commits(name)
                self.assertIsNone(self._check(entry))
                self.assertEqual(self._compare(name), UNTESTED_CHANGE)
                # The sync of a restart does not make it a tested one.
                self._sync()
                self.assertEqual(self._compare(name), UNTESTED_CHANGE)

    def test_a_restart_that_syncs_to_a_new_commit(self) -> None:
        self._repo()
        self._use_origin("repo-a")
        self._start()
        for interrupted in (False, True):
            with self.subTest(interrupted=interrupted):
                self._origin_commits(f"origin-{interrupted}.txt")
                if interrupted:

                    def sync_and_stop() -> None:
                        sync_all_repos_from_origin(self.workspace)
                        raise SystemExit

                    with self.assertRaises(SystemExit):
                        self._start(sync_and_stop)
                self._sync()
                self._remember("repo-a")
                self.assertEqual(
                    self.heads["repo-a"],
                    _git(self.origins / "repo-a", "rev-parse", "HEAD"),
                )
                self._test("repo-a")
                self.assertIsNone(self._compare())
        self._assert_committed()

    def test_an_agents_commit_that_is_on_origin_is_found_after_a_restart(self) -> None:
        path = self._repo()
        self._use_origin("repo-a")
        self._start()
        self._agent_commits()
        _git(self.origins / "repo-a", "config", "receive.denyCurrentBranch", "ignore")
        _git(path, "push", "-q", "origin", "main")
        self._sync()
        self._test("repo-a")
        self.assertEqual(self._compare(), UNTESTED_CHANGE)
        self._assert_refused()

    def test_a_checkout_without_a_start_commit(self) -> None:
        (self.workspace / "broken" / ".git").mkdir(parents=True)
        (self.workspace / "no-repo").mkdir()
        _git(self.workspace, "init", "-q", "empty")
        self._repo()
        self._start()
        # An agent's clone gets none, also not after a restart.
        self._repo("repo-b")
        self._start()
        self.assertEqual(
            json.loads(self.start_commits.read_bytes()),
            {"inbox_id": INBOX, "commits": {"repo-a": self.heads["repo-a"]}},
        )
        self._test("repo-a", "repo-b")
        self.assertIsNone(self._compare("repo-a"))
        self.assertEqual(self._compare("repo-a", "repo-b"), UNTESTED_CHANGE)

    def test_the_next_assignment_saves_its_own_start_commits(self) -> None:
        self._repo()
        with save_start_commits("inbox-0"):
            pass
        self._agent_commits()
        self._remember("repo-a")
        self.assertIsNone(redgreen._start_commits(INBOX))
        self._start()
        self.assertEqual(redgreen._start_commits(INBOX), self.heads)
        self.assertIsNone(redgreen._start_commits("inbox-0"))

    def test_no_start_commits_without_the_flag(self) -> None:
        self._repo()
        with (
            patch.dict(os.environ, HARNESS_EXP_SECURITY="false"),
            patch.object(redgreen, "run_cmd") as run_cmd,
        ):
            self._start()
        run_cmd.assert_not_called()
        self.assertFalse(self.start_commits.exists())

    def test_no_hook_of_the_repo_runs_in_the_mode_only(self) -> None:
        for flag, expected in (("true", set()), ("false", set(HOOKS))):
            with self.subTest(flag):
                name = f"repo-{flag}"
                path = self._tested_repo(name)
                # So that `add` writes the index, which runs post-index-change.
                _git(path, "reset", "-q")
                ran = self.workspace / f"ran-{flag}"
                ran.touch()
                hooks = path / ".git" / "hooks"
                hooks.mkdir(exist_ok=True)
                for hook in HOOKS:
                    text = f"#!/bin/sh\necho {hook} >> '{ran}'\n"
                    (hooks / hook).write_text(text, encoding="utf-8")
                    (hooks / hook).chmod(0o755)
                tested = tested_change(name, INBOX) if flag == "true" else None
                with patch.dict(os.environ, HARNESS_EXP_SECURITY=flag):
                    commit_one_repo(
                        path,
                        client=self.client,
                        branch_name=BRANCH,
                        commit_message="fix: thing",
                        tested=tested,
                    )
                self.assertEqual(set(ran.read_text("utf-8").split()), expected)
                self.assertIsNotNone(self._origin_ref("", name, f"heads/{BRANCH}"))
