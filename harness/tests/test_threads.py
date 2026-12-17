"""Unit tests for harness.threads.ContextThreadPoolExecutor."""

from __future__ import annotations

import unittest
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import patch

from harness import obs
from harness.stages import Stage
from harness.threads import ContextThreadPoolExecutor


class TestContextThreadPoolExecutor(unittest.TestCase):
    def test_worker_sees_the_submitting_threads_stage(self) -> None:
        with (
            patch.object(obs, "log_event"),
            obs.timed_stage(Stage.IMPLEMENTATION, run_id="r-1", task_key="T-1"),
            ContextThreadPoolExecutor(max_workers=1) as executor,
        ):
            seen = executor.submit(obs.current_stage).result()
        self.assertEqual(seen["harness_stage"], "implementation")
        self.assertEqual(seen["harness_run_id"], "r-1")
        self.assertEqual(seen["harness_task_key"], "T-1")

    def test_plain_pool_does_not(self) -> None:
        # The reason this class exists: a stock pool starts jobs in an empty
        # context, so the stage set on the caller's thread is invisible.
        with (
            patch.object(obs, "log_event"),
            obs.timed_stage(Stage.IMPLEMENTATION, run_id="r-1", task_key="T-1"),
            ThreadPoolExecutor(max_workers=1) as executor,
        ):
            seen = executor.submit(obs.current_stage).result()
        self.assertEqual(seen, {})

    def test_passes_positional_and_keyword_arguments(self) -> None:
        def add(a: int, *, b: int) -> int:
            return a + b

        with ContextThreadPoolExecutor(max_workers=1) as executor:
            self.assertEqual(executor.submit(add, 2, b=3).result(), 5)

    def test_each_job_gets_its_own_copy(self) -> None:
        # A job changing the context must not leak into the caller or the
        # next job on the same worker thread.
        def set_and_read() -> dict[str, str]:
            with (
                patch.object(obs, "log_event"),
                obs.timed_stage(Stage.REVIEW, run_id="r-2", task_key="T-2"),
            ):
                return obs.current_stage()

        with (
            patch.object(obs, "log_event"),
            obs.timed_stage(Stage.PLANNING, run_id="r-1", task_key="T-1"),
            ContextThreadPoolExecutor(max_workers=1) as executor,
        ):
            inner = executor.submit(set_and_read).result()
            after = executor.submit(obs.current_stage).result()
            self.assertEqual(inner["harness_stage"], "review")
            self.assertEqual(after["harness_stage"], "planning")
            self.assertEqual(obs.current_stage()["harness_stage"], "planning")


if __name__ == "__main__":
    unittest.main()
