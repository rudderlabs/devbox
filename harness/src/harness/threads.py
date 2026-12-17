"""ContextThreadPoolExecutor — worker threads that see the caller's context.

A plain ``ThreadPoolExecutor`` starts its jobs in an empty context, so the
context variables of the submitting thread (the running stage from
``harness.obs.timed_stage``, an open trace span) are invisible to them. This
pool runs every job inside a copy of the context ``submit`` was called in,
the way ``plugins/_registry.py`` starts a plugin hook's thread.
"""

from __future__ import annotations

import contextvars
from collections.abc import Callable
from concurrent.futures import Future, ThreadPoolExecutor
from typing import Any


class ContextThreadPoolExecutor(ThreadPoolExecutor):
    """A ``ThreadPoolExecutor`` whose jobs run in a copy of the caller's context."""

    def submit(
        self, fn: Callable[..., Any], /, *args: Any, **kwargs: Any
    ) -> Future[Any]:
        return super().submit(contextvars.copy_context().run, fn, *args, **kwargs)
