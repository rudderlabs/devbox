"""The gate that runs each repository's regression test without and with the fix,
and the check that only the change it tested is committed."""

from __future__ import annotations

import contextlib
import itertools
import os
import posixpath
import signal
import subprocess
import tempfile
from collections.abc import Iterator, Mapping
from pathlib import Path
from time import sleep
from typing import Any, NamedTuple

from pydantic import BaseModel, Field

from harness.cmd_runner import run_cmd
from harness.env_flags import security_mode_enabled
from harness.git import HOOKS_OFF
from harness.paths import REDGREEN_JSON, START_COMMITS_JSON, WORKSPACE
from harness.plan_utils import repo_checkout_path
from harness.util import load_json_file, write_json

TEST_PASSES_WITHOUT_FIX = (
    "❌ **Task failed.** The regression test passes without the fix, so nothing "
    "was committed."
)
TEST_FAILS_WITH_FIX = (
    "❌ **Task failed.** The regression test fails with the fix, so nothing was "
    "committed."
)
NO_REGRESSION_TEST = (
    "❌ **Task failed.** No regression test was reported for a changed repository, "
    "so nothing was committed."
)
REDGREEN_CHECK_ERROR = (
    "❌ **Task failed.** The regression tests could not be checked, so nothing was "
    "committed."
)
UNTESTED_CHANGE = (
    "❌ **Task failed.** A repository has a commit or a change that was not "
    "tested, so nothing was committed."
)
TREE_CHECK_ERROR = (
    "❌ **Task failed.** The change could not be compared with the tested one, so "
    "nothing was committed."
)

# For one run. Both runs of one repository fit in the default lifetime of a fresh
# sandbox, such as after a restart: 30 minutes. In the sandbox that also planned,
# implemented and reviewed the change, less of that time is left.
RUN_TIMEOUT_SECONDS = 10 * 60


class RepoRecord(BaseModel):
    """One repository: the commit and the staged tree that were tested, and the
    exit code of each run, None as long as there is no result.

    `files_tree` is set when ignored files are in the place of files that the change
    deletes. It is `tree` plus these files."""

    head: str
    tree: str
    files_tree: str | None = None
    red_exit_code: int | None = None
    green_exit_code: int | None = None


class RedGreenRecord(BaseModel):
    inbox_id: str
    repos: dict[str, RepoRecord] = Field(default_factory=dict)


def load_record(inbox_id: str) -> RedGreenRecord:
    """This round's record; an empty one when the file is missing, is from another
    round or cannot be read."""
    with contextlib.suppress(OSError, ValueError):
        record = RedGreenRecord.model_validate_json(REDGREEN_JSON.read_bytes())
        if record.inbox_id == inbox_id:
            return record
    return RedGreenRecord(inbox_id=inbox_id)


def _save(record: RedGreenRecord) -> None:
    write_json(REDGREEN_JSON, record.model_dump())


def _repo_path(name: str) -> Path:
    return repo_checkout_path(name, workspace=WORKSPACE)


def _git(
    path: Path,
    *args: str,
    input_text: str | None = None,
    env: Mapping[str, str] | None = None,
) -> str:
    # Without the repository's hooks: a checkout and a write of the index run some.
    argv = ["git", "-C", str(path), *HOOKS_OFF, *args]
    # Only the line end: a file name can start with a space.
    return run_cmd(argv, input_text=input_text, env=env).stdout.rstrip("\n")


def _head_and_staged_tree(path: Path) -> tuple[str, str]:
    """The tree has the whole change, as the commit stage runs `add -A` too."""
    _git(path, "add", "-A")
    return _git(path, "rev-parse", "HEAD"), _git(path, "write-tree")


def _parents_and_path(file: str) -> list[str]:
    """Of a file that git listed. It puts quotes around some names."""
    parts = file.removeprefix('"').removesuffix('"').split("/")
    return list(itertools.accumulate(parts, "{}/{}".format))


def _files_tree(path: Path, tree: str) -> str | None:
    """`tree`, which is staged, plus the ignored files in the place of files that the
    change deletes; None when there are none.

    That is the same path, or one below it or above it: a file can become a
    directory, and the reverse. The run without the fix puts HEAD's files there, so
    git has to keep the ignored ones.
    """
    deleted = _git(
        path,
        *("diff-index", "--cached", "--name-only", "--no-renames"),
        *("--diff-filter=D", "HEAD"),
    )
    if not deleted:
        return None  # Most changes: listing all ignored files can be slow.
    deleted_paths = [_parents_and_path(file) for file in deleted.split("\n")]
    deleted_files = {paths[-1] for paths in deleted_paths}
    files_and_parents = set(itertools.chain.from_iterable(deleted_paths))
    files = [
        file
        for file in _git(path, "ls-files", "--others").split("\n")
        if (paths := _parents_and_path(file))[-1] in files_and_parents
        or not deleted_files.isdisjoint(paths)
    ]
    if not files:
        return None
    # In an index of its own. In the repository's index a crash would leave them
    # staged, and the commit would track them again.
    with tempfile.TemporaryDirectory() as tmp:
        env = {"GIT_INDEX_FILE": f"{tmp}/index"}
        _git(path, "read-tree", tree, env=env)
        lines = "".join(f"{file}\n" for file in files)
        _git(path, "update-index", "--add", "--stdin", input_text=lines, env=env)
        return _git(path, "write-tree", env=env)


def _checkout_tree(path: Path, repo: RepoRecord) -> None:
    """Put the index and the files at the recorded tree. Ignored files stay."""
    _git(path, "read-tree", "--reset", "-u", repo.files_tree or repo.tree)
    if repo.files_tree:
        # Without -u: the files stay, and are ignored ones again.
        _git(path, "read-tree", "--reset", repo.tree)
    # The second -f also removes a git repository that a run left behind.
    _git(path, "clean", "-ffdq")


def _restore(
    repos: Mapping[str, RepoRecord], *, after_crash: bool = False
) -> list[Exception]:
    """Put the repositories back at their recorded trees. Returns the errors, so
    that one repository's error does not keep the others from being restored."""
    errors: list[Exception] = []
    for name, repo in repos.items():
        try:
            path = _repo_path(name)
            if after_crash and _git(path, "rev-parse", "HEAD") != repo.head:
                continue
            _checkout_tree(path, repo)
            if _head_and_staged_tree(path) != (repo.head, repo.tree):
                raise RuntimeError(f"{name} is not at its recorded commit and tree")
        except Exception as exc:
            errors.append(exc)
    return errors


def remove_index_locks() -> None:
    """Remove the index lock that a killed git command left, in every checkout of the
    workspace.

    Only for the start of an assignment, before its first stage: no git command of
    the harness can be running then, so nothing owns a lock. A shutdown kills the
    command it waits for, and a hard kill ends the whole container, as the daemon is
    its main process.
    """
    for git_dir in WORKSPACE.glob("*/.git"):
        path = git_dir.parent
        # A lock that stays makes the next git command there fail.
        with contextlib.suppress(subprocess.CalledProcessError, OSError):
            lock = _git(path, "rev-parse", "--git-path", "index.lock")
            (path / lock).unlink(missing_ok=True)


def restore_after_crash(inbox_id: str) -> None:
    """Bring back the fix that a crash during a run without it left out.

    Called before a restart syncs the repositories with origin: git then carries
    the whole change over to the new commit, or refuses to move. A repository whose
    HEAD is not the recorded one had that sync already. Its old tree would undo
    origin's commits, so it is left alone.

    The locks go first, also where nothing is recorded: the record is written only
    after the change is staged in every repository.
    """
    remove_index_locks()
    if errors := _restore(load_record(inbox_id).repos, after_crash=True):
        raise errors[0]


def _regression_tests(path: Path, entry: Mapping[str, Any]) -> list[str] | None:
    """The reported test files; None without a command, or when one of them is not
    a regular file that the staged change adds or edits."""
    tests = [posixpath.normpath(test) for test in entry.get("regression_tests") or []]
    command = entry.get("regression_test_command") or ""
    if not tests or not command.strip():
        return None
    changed = _git(
        path,
        *("diff-index", "--cached", "--name-only", "-z", "--no-renames"),
        *("--diff-filter=d", "HEAD"),
    ).split("\0")
    for test in tests:
        file = path / test
        # Not a symlink or a nested repository.
        if test not in changed or file.is_symlink() or not file.is_file():
            return None
    return tests


def _run(path: Path, command: str, log: str) -> int:
    """The command's exit code. A timeout raises.

    The shell, directory and environment are those of the agent that reported the
    command. The output goes only to `log`, as it can quote the ticket.
    """
    with REDGREEN_JSON.with_name(log).open("wb") as output:
        process = subprocess.Popen(
            command,
            shell=True,
            cwd=path,
            stdin=subprocess.DEVNULL,
            stdout=output,
            stderr=subprocess.STDOUT,
            start_new_session=True,
        )
        try:
            return process.wait(timeout=RUN_TIMEOUT_SECONDS)
        finally:
            # Also after a normal exit: a server that the command left running must
            # not see the next state. macOS answers EPERM for an ended group.
            with contextlib.suppress(ProcessLookupError, PermissionError):
                os.killpg(process.pid, signal.SIGKILL)
            process.wait()


def _check_repo(
    name: str, entry: Mapping[str, Any], record: RedGreenRecord
) -> str | None:
    repo = record.repos[name]
    path = _repo_path(name)
    if repo.tree == _git(path, "rev-parse", "HEAD^{tree}"):
        return None
    tests = _regression_tests(path, entry)
    if tests is None:
        return NO_REGRESSION_TEST
    command = entry["regression_test_command"]

    # Each result is saved at once, so that a restart goes on after it.
    if repo.red_exit_code is None:
        _git(path, "read-tree", "--reset", "-u", "HEAD")
        # Not as arguments, which are printed: a file name can quote the ticket.
        _git(
            path,
            *("--literal-pathspecs", "checkout", repo.tree),
            *("--pathspec-from-file=-", "--pathspec-file-nul"),
            input_text="\0".join(tests),
        )
        repo.red_exit_code = _run(path, command, f"{name}-red.log")
        _save(record)
    if repo.red_exit_code == 0:
        return TEST_PASSES_WITHOUT_FIX

    if repo.green_exit_code is None:
        # Python takes cached bytecode as valid when the source has the same size
        # and the same time in whole seconds. The fix must not get the same time.
        sleep(1)
        _checkout_tree(path, repo)
        # Raises when a nested repository has changes of its own, from the agent or
        # from the first run: they are not restored, and not in the commit.
        _git(path, "diff-files", "--quiet", "--ignore-submodules=none")
        repo.green_exit_code = _run(path, command, f"{name}-green.log")
        _save(record)
    return None if repo.green_exit_code == 0 else TEST_FAILS_WITH_FIX


def _repo_names(
    plan_data: Mapping[str, Any], impl_data: Mapping[str, Any]
) -> list[str]:
    # The commit stage commits the implementation's repositories, planned or not.
    repos = [*plan_data["repos"], *(impl_data.get("repos") or [])]
    return list(dict.fromkeys(repo["name"] for repo in repos))


def check_redgreen(
    plan_data: Mapping[str, Any], impl_data: Mapping[str, Any], inbox_id: str
) -> str | None:
    """A gate's check: in every changed repository the reported regression test
    fails without the fix and passes with it.

    "Without the fix" is HEAD plus only the test files. HEAD never moves, and every
    repository ends at the tree it had, also after a failure. An unchanged
    repository is recorded and not tested.
    """
    entries = {entry["name"]: entry for entry in impl_data.get("repos") or []}
    names = _repo_names(plan_data, impl_data)
    earlier = load_record(inbox_id).repos
    record = RedGreenRecord(inbox_id=inbox_id)
    for name in names:
        path = _repo_path(name)
        head, tree = _head_and_staged_tree(path)
        repo = earlier.get(name)
        if repo is None or (repo.head, repo.tree) != (head, tree):
            repo = RepoRecord(head=head, tree=tree)
        repo.files_tree = _files_tree(path, tree)
        record.repos[name] = repo
    # Before the first run, so that a restart can bring the fix back.
    _save(record)

    message = None
    try:
        for name in names:
            message = _check_repo(name, entries.get(name, {}), record)
            if message is not None:
                break
    finally:
        # Raised only below: here it would replace the SystemExit of a shutdown,
        # and the gate would post a failure for a round that is only interrupted.
        errors = _restore(record.repos)
    if errors:
        raise errors[0]
    return message


def _heads() -> dict[str, str]:
    """The commit of every checkout in the workspace. One without a commit, or that
    git cannot read, is left out."""
    heads = {}
    for git_dir in WORKSPACE.glob("*/.git"):
        with contextlib.suppress(subprocess.CalledProcessError):
            heads[git_dir.parent.name] = _git(git_dir.parent, "rev-parse", "HEAD")
    return heads


def _start_commits(inbox_id: str) -> dict[str, str] | None:
    """What `save_start_commits` saved for this round, None when it has not yet."""
    if not START_COMMITS_JSON.exists():
        return None
    saved = load_json_file(START_COMMITS_JSON)
    return saved["commits"] if saved["inbox_id"] == inbox_id else None


@contextlib.contextmanager
def save_start_commits(inbox_id: str, *, gates_passed: bool = False) -> Iterator[None]:
    """Save which commit each checkout is at before an agent runs: one that an agent
    makes later is not tested. Goes around the sync with origin.

    A restart syncs again, after agents have run. A checkout that is still at its
    saved commit then gets the one that the sync moves it to. One that is not has
    an agent's commit, and keeps the saved one. One that has none gets none.

    Outside security mode it does nothing. The same on a restart after the gates
    passed: there is no sync then, and when the file is missing, the commits of that
    moment can be an agent's.
    """
    if gates_passed or not security_mode_enabled():
        yield
        return
    saved = _start_commits(inbox_id)
    before = _heads()
    try:
        yield
    finally:
        # Also when the sync is interrupted: it may have moved some checkouts.
        after = _heads()
        commits = after
        if saved is not None:
            commits = {
                name: after.get(name, commit) if before.get(name) == commit else commit
                for name, commit in saved.items()
            }
        write_json(START_COMMITS_JSON, {"inbox_id": inbox_id, "commits": commits})


def _tree_and_parents(path: Path, commit: str) -> list[str]:
    """Empty when the checkout does not have this commit."""
    try:
        return _git(path, "rev-parse", f"{commit}^{{tree}}", f"{commit}^@").split()
    except subprocess.CalledProcessError:
        return []


class TestedChange(NamedTuple):
    """What may be committed in one repository: `tree`, on top of `head`."""

    path: Path
    head: str
    tree: str

    def is_commit(self, commit: str) -> bool:
        """Whether this commit is the change, as the commit stage commits it. The
        parent counts too: a push also publishes every commit in between."""
        return _tree_and_parents(self.path, commit) == [self.tree, self.head]

    def is_checked_out(self) -> bool:
        """Whether the checkout has exactly the change, committed or not. Runs
        `git add -A` first, so everything is staged afterwards."""
        head, tree = _head_and_staged_tree(self.path)
        return tree == self.tree and (head == self.head or self.is_commit(head))


def tested_change(name: str, inbox_id: str) -> TestedChange | None:
    """The change that passed `check_redgreen` in this round, or the recorded tree
    of an unchanged repository. None when there is no such record, or when the
    change is on a commit that the round did not start from."""
    repo = load_record(inbox_id).repos.get(name)
    if repo is None or repo.head != (_start_commits(inbox_id) or {}).get(name):
        return None
    path = _repo_path(name)
    passed = repo.red_exit_code not in (None, 0) and repo.green_exit_code == 0
    if passed or _tree_and_parents(path, repo.head)[:1] == [repo.tree]:
        return TestedChange(path, repo.head, repo.tree)
    return None


def check_tested_trees(
    plan_data: Mapping[str, Any], impl_data: Mapping[str, Any], inbox_id: str
) -> str | None:
    """A gate's check: every repository still has exactly its tested change.

    `commit_one_repo` asks the same again for each repository. This one keeps all of
    them uncommitted when one has something else.
    """
    changes = [
        tested_change(name, inbox_id) for name in _repo_names(plan_data, impl_data)
    ]
    # A restart during the commit stage: "nothing was committed" would be wrong, so
    # only the check at each commit counts. An agent's commit does not get here, as
    # it is the recorded `head` and not a commit on top of it. This comes before
    # anything is staged: a crash can have left the lock of an index.
    if any(change and change.is_commit("HEAD") for change in changes):
        return None
    if all(change and change.is_checked_out() for change in changes):
        return None
    return UNTESTED_CHANGE
