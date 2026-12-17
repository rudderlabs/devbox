"""The gates that run the ticket's proof of concept, through the `security_poc` hook:
it must work before the change is made, and must not work with the change."""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any

from harness.git import git_head
from harness.paths import WORKSPACE
from harness.plan_utils import repo_checkout_path
from harness.plugins import PluginRegistry, PocRepo, TaskInfo, call_security_poc
from harness.security.redgreen import (
    UNTESTED_CHANGE,
    repo_names,
    start_commits,
    tested_change,
)

# Only for a proof of concept that ran: it can be read as "not a real problem".
COULD_NOT_REPRODUCE = (
    "❌ **Task failed.** Could not reproduce: the proof of concept ran and did not "
    "show the problem in the code without a fix."
)
INCONCLUSIVE_BEFORE = (
    "❌ **Task failed.** Inconclusive: the proof of concept gave no result on the "
    "code without a fix, so the problem is neither confirmed nor ruled out."
)
STILL_EXPLOITABLE = (
    "❌ **Task failed.** Still exploitable: the proof of concept still works with "
    "the fix, so nothing was committed."
)
INCONCLUSIVE_AFTER = (
    "❌ **Task failed.** Inconclusive: the proof of concept gave no result with the "
    "fix, so nothing was committed."
)


def check_poc_before(
    plugins: PluginRegistry | None,
    plan_data: Mapping[str, Any],
    ticket: str,
    info: TaskInfo,
) -> str | None:
    """A gate's check: the proof of concept works on the planned repositories, each
    at the commit that the round started from.

    The hook is not called when a repository is at another commit: an agent made or
    checked out that one, so it can have a part of the fix.
    """
    starts = start_commits(info.inbox_id) or {}
    repos = []
    for repo in plan_data["repos"]:
        name = repo["name"]
        path = repo_checkout_path(name, workspace=WORKSPACE)
        start = starts.get(name)
        if start is None:
            return INCONCLUSIVE_BEFORE
        if git_head(path) != start:
            return UNTESTED_CHANGE
        repos.append(PocRepo(name, path, start))
    verdict = call_security_poc(
        plugins, phase="before", task=ticket, repos=repos, info=info
    )
    if verdict == "exploited":
        return None
    return COULD_NOT_REPRODUCE if verdict == "refused" else INCONCLUSIVE_BEFORE


def check_poc_after(
    plugins: PluginRegistry | None,
    plan_data: Mapping[str, Any],
    impl_data: Mapping[str, Any],
    ticket: str,
    info: TaskInfo,
) -> str | None:
    """A gate's check: the proof of concept does not work on the repositories of the
    plan and of the implementation, each with its tested change.

    The hook gets the commit and the tree that `check_redgreen` recorded, as these are
    what is committed. It is not called when a repository has no such record.
    """
    repos = []
    for name in repo_names(plan_data, impl_data):
        change = tested_change(name, info.inbox_id)
        if change is None:
            return UNTESTED_CHANGE
        repos.append(PocRepo(name, change.path, change.head, change.tree))
    verdict = call_security_poc(
        plugins, phase="after", task=ticket, repos=repos, info=info
    )
    if verdict == "refused":
        return None
    return STILL_EXPLOITABLE if verdict == "exploited" else INCONCLUSIVE_AFTER
