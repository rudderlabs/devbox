"""The gates that run the ticket's proof of concept, through the `security_poc` hook:
it must work before the change is made, and must not work with the change."""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any

from harness.git import git_head
from harness.paths import WORKSPACE
from harness.plan_utils import repo_checkout_path
from harness.plugins import PluginRegistry, PocRepo, TaskInfo, call_security_poc
from harness.security.redgreen import UNTESTED_CHANGE, tested_change

# Not "nothing was committed": after a restart an agent may have done so.
COULD_NOT_REPRODUCE = (
    "❌ **Task failed.** Could not reproduce: the proof of concept did not show the "
    "problem in the code without a fix."
)
STILL_EXPLOITABLE = (
    "❌ **Task failed.** Still exploitable: the proof of concept still works with "
    "the fix, so nothing was committed."
)
INCONCLUSIVE = (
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
    at its current commit."""
    repos = []
    for repo in plan_data["repos"]:
        path = repo_checkout_path(repo["name"], workspace=WORKSPACE)
        repos.append(PocRepo(repo["name"], path, git_head(path)))
    verdict = call_security_poc(
        plugins, phase="before", task=ticket, repos=repos, info=info
    )
    return None if verdict == "exploited" else COULD_NOT_REPRODUCE


def check_poc_after(
    plugins: PluginRegistry | None,
    plan_data: Mapping[str, Any],
    ticket: str,
    info: TaskInfo,
) -> str | None:
    """A gate's check: the proof of concept does not work on the planned repositories,
    each with its tested change.

    The hook gets the commit and the tree that `check_redgreen` recorded, as these are
    what is committed. It is not called when a repository has no such record.
    """
    repos = []
    for repo in plan_data["repos"]:
        change = tested_change(repo["name"], info.inbox_id)
        if change is None:
            return UNTESTED_CHANGE
        repos.append(PocRepo(repo["name"], change.path, change.head, change.tree))
    verdict = call_security_poc(
        plugins, phase="after", task=ticket, repos=repos, info=info
    )
    if verdict == "refused":
        return None
    return STILL_EXPLOITABLE if verdict == "exploited" else INCONCLUSIVE
