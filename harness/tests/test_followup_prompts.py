"""The follow-up agents' static prompts."""

from __future__ import annotations

import re
import unittest

from harness.deepagents.agents import followup as fa
from harness.util import _prompt_text


class TestFollowUpPrompts(unittest.TestCase):
    def test_followup_system_prompt_is_assembled_in_order(self) -> None:
        self.assertEqual(
            fa.FOLLOWUP_SYSTEM_PROMPT,
            "\n\n".join([
                fa.ROLE_PROMPT,
                fa.FOLLOWUP_OBJECTIVE_PROMPT,
                fa.RUNTIME_PROMPT,
                fa.FOLLOWUP_ACTIONS_PROMPT,
                _prompt_text("read_discipline.md"),
                _prompt_text("merge_conflict_handling.md"),
                _prompt_text("git_safety.md"),
                fa.FOLLOWUP_CHECKLIST_PROMPT,
            ]),
        )

    def test_ci_system_prompt_is_assembled_in_order(self) -> None:
        self.assertEqual(
            fa.CI_SYSTEM_PROMPT,
            "\n\n".join([
                fa.ROLE_PROMPT,
                fa.CI_OBJECTIVE_PROMPT,
                fa.RUNTIME_PROMPT,
                fa.CI_ACTIONS_PROMPT,
                _prompt_text("merge_conflict_handling.md"),
                _prompt_text("git_safety.md"),
                fa.CI_CHECKLIST_PROMPT,
            ]),
        )

    def test_no_cli_mechanics_placeholders_or_internal_files(self) -> None:
        prompts = {
            "followup": fa.FOLLOWUP_SYSTEM_PROMPT,
            "ci": fa.CI_SYSTEM_PROMPT,
        }
        for name, prompt in prompts.items():
            with self.subTest(prompt=name):
                self.assertIsNone(re.search(r"\{[a-z_]+\}", prompt))
                for banned in (
                    "harness emit-event",
                    "harness memory",
                    "update_pr_script",
                    "rerun_workflow_script",
                    "update_pr.py",
                    "rerun_workflow.py",
                    "<<'",
                    "plan.json",
                    "implementation.json",
                    "subagent",
                    "spawn_agent",
                    "structured response",
                ):
                    self.assertNotIn(banned, prompt)

    def test_workflow_rules_name_the_tools(self) -> None:
        self.assertIn("`update_pull_request`", fa.CI_ACTIONS_PROMPT)
        self.assertIn("`rerun_failed_ci_jobs`", fa.CI_ACTIONS_PROMPT)
        self.assertIn("`record_memory` with type `mistake`", fa.CI_ACTIONS_PROMPT)
        self.assertIn(
            "`record_memory` with type `feedback`", fa.FOLLOWUP_ACTIONS_PROMPT
        )
        self.assertIn("`reply`", fa.FOLLOWUP_CHECKLIST_PROMPT)
        self.assertIn("`reply`", fa.CI_CHECKLIST_PROMPT)

    def test_followup_round_checks_its_change_against_the_request(self) -> None:
        # A reply that says "done" for a half-done item is the failure this
        # guards against, so the rule is in all three parts of the prompt.
        self.assertIn(
            "A reply never\nsays an item is done while a part of it is not",
            fa.FOLLOWUP_OBJECTIVE_PROMPT,
        )
        self.assertIn(
            "**Check each change against its item before you reply.**",
            fa.FOLLOWUP_ACTIONS_PROMPT,
        )
        self.assertIn("its reply names it as not done", fa.FOLLOWUP_CHECKLIST_PROMPT)
        # The reply stays the last step.
        self.assertLess(
            fa.FOLLOWUP_ACTIONS_PROMPT.index("Check each change against its item"),
            fa.FOLLOWUP_ACTIONS_PROMPT.index("**Reply once per item"),
        )


if __name__ == "__main__":
    unittest.main()
