"""The hooks of one round: an assignment's stages, or a follow-up's start.

``RoundPlugins`` is what a round's handler holds: the registry bound to one
inbox entry. Each method runs one hook on every plugin that handles it and
returns the stage's artifact with the plugins' results merged in.

A hook that saves its result is called once per assignment. Its result is
written beside the plugins' state directories, keyed by inbox id, before it is
merged; on a restart the saved result is merged again and the hook is not
called. A hook that raised or overran its budget saved nothing, so a restart
calls it again. Merging is idempotent, so an artifact that already carries the
results is returned unchanged.
"""

from __future__ import annotations

import copy
import json
import logging
import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING, Any

from harness.plugins._api import (
    HOOKS,
    PROMPT_STAGES,
    HookResult,
    PrSection,
    TaskInfo,
)
from harness.plugins._registry import LoadedPlugin, PluginRegistry
from harness.util import (
    close_unterminated_markdown,
    safe_marker_fragment,
    write_json,
)

if TYPE_CHECKING:
    from harness.events import RoundEvents

# The key in plan.json and implementation.json that holds plugin data, one
# entry per plugin name.
EXTENSIONS_KEY = "extensions"
# Where saved hook results live under the plugins' state root. A plugin name
# starts with a letter, so no plugin's directory can have this name.
RESULTS_DIR = "_results"

# The most text one plugin may add to one stage's system prompt. Longer text
# is dropped whole: half an instruction is worse than none.
MAX_PROMPT_FRAGMENT_CHARS = 8000

_log = logging.getLogger("harness.plugins")


# The tag that ends a plugin's block in a system prompt, as an agent would
# read it: any case, with or without spaces.
_BLOCK_END = re.compile(r"<(\s*/\s*plugin_instructions\s*>)", re.IGNORECASE)


def _keep_in_block(text: str) -> tuple[str, int]:
    """``text`` with each tag that would end its block written so that it does
    not, and how many there were.

    Text a plugin builds from a file or a command's output can hold the tag.
    The rest of it would then read as the harness's own instructions.
    """
    return _BLOCK_END.subn(r"&lt;\1", text)


def _fragment_text(value: Any) -> str:
    """What prompt_fragments returned, as one plain text. Raises on a value
    it may not return. Like ``_normalize``, it runs on the hook's thread."""
    if value is None:
        return ""
    if isinstance(value, str):
        parts: Sequence[Any] = [value]
    elif isinstance(value, Sequence):
        parts = value
    else:
        raise TypeError("must return a string, a list of strings or None")
    if not all(isinstance(part, str) for part in parts):
        raise TypeError("must return a string, a list of strings or None")
    # Leading spaces stay: an indented first line is a Markdown code block.
    kept = [str.__str__(part) for part in parts]
    text = "\n\n".join(part.lstrip("\r\n").rstrip() for part in kept if part.strip())
    if len(text) > MAX_PROMPT_FRAGMENT_CHARS:
        raise ValueError(
            f"text is {len(text)} characters; the limit is {MAX_PROMPT_FRAGMENT_CHARS}"
        )
    return text


def _normalize(hook_name: str, value: Any) -> HookResult:
    """A hook's return value as a HookResult. Raises on one it may not return.

    What it returns holds only plain values the harness built: reading a
    plugin's own mapping, sequence or string type runs the plugin's code, so
    all of that happens here, on the hook's thread, and none of it later.
    """
    spec = HOOKS[hook_name]
    if value is None:
        return HookResult()
    result = value if isinstance(value, HookResult) else HookResult(data=value)
    if result.data is not None and not spec.data:
        raise TypeError(f"{hook_name} may not return data")
    if result.data is not None and not isinstance(result.data, Mapping):
        raise TypeError("data must be a mapping or None")
    given = tuple(result.pr_sections)
    if given and not spec.pr_sections:
        raise TypeError(f"{hook_name} may not return pull request sections")
    sections: list[PrSection] = []
    for section in given:
        if not isinstance(section, PrSection):
            raise TypeError("pr_sections must hold PrSection values")
        fields: dict[str, str] = {}
        for name in ("repo", "title", "body"):
            text = getattr(section, name)
            if not isinstance(text, str) or not text.strip():
                raise TypeError(f"PrSection.{name} must be a non-empty string")
            # A plain str, whatever subclass the plugin used.
            fields[name] = str.__str__(text)
        sections.append(PrSection(**fields))
    data = (
        None
        if result.data is None
        else json.loads(
            # NaN and the infinities are not JSON; a strict reader of the
            # stage's file would reject them.
            json.dumps(result.data, default=_plain_mapping, allow_nan=False)
        )
    )
    return HookResult(data=data, pr_sections=tuple(sections))


def _plain_mapping(value: Any) -> dict[str, Any]:
    """json.dumps fallback: any Mapping is data, not only a dict."""
    if isinstance(value, Mapping):
        return dict(value)
    raise TypeError(f"{type(value).__name__} is not JSON")


def _to_json(result: HookResult) -> dict[str, Any]:
    return {
        "data": result.data,
        "pr_sections": [
            {"repo": s.repo, "title": s.title, "body": s.body}
            for s in result.pr_sections
        ],
    }


def _from_json(raw: Any) -> HookResult:
    return HookResult(
        data=raw["data"],
        pr_sections=tuple(PrSection(**section) for section in raw["pr_sections"]),
    )


def _render(section: PrSection) -> str:
    # Leading spaces stay: they are Markdown, an indented code block for one.
    # Space at the end means nothing, and appending anything after the section
    # removes it, so it goes now and the section reads the same later.
    body = section.body.lstrip("\r\n").rstrip()
    return f"## {section.title.strip()}\n\n{body}\n"


def _has_section(body: str, rendered: str) -> bool:
    """Whether ``rendered`` is already in the pull request body.

    The body's end is trimmed by whatever is appended after it, so the
    section's own last line end may be gone. Its text must still end a line.
    """
    text = rendered.rstrip()
    start = body.find(text)
    while start != -1:
        after = body[start + len(text) : start + len(text) + 1]
        if after in ("", "\n", "\r"):
            return True
        start = body.find(text, start + 1)
    return False


@dataclass(frozen=True)
class RoundPlugins:
    registry: PluginRegistry
    task: TaskInfo
    # Where ctx.say posts; None when the task's source shows no progress.
    events: RoundEvents | None = None

    def before_planning(self, task: str) -> None:
        for plugin in self._handlers("before_planning"):
            self.registry.invoke(plugin, "before_planning", self._context(plugin), task)

    def after_planning(self, plan: Mapping[str, Any]) -> dict[str, Any]:
        """Run after_planning. Returns the plan with the plugins' data."""
        results = self._results("after_planning", plan)
        return _with_extensions(plan, results)

    def before_implementation(self, plan: Mapping[str, Any]) -> None:
        for plugin in self._handlers("before_implementation"):
            self.registry.invoke(
                plugin,
                "before_implementation",
                self._context(plugin),
                copy.deepcopy(dict(plan)),
            )

    def followup_start(self, kind: str) -> None:
        for plugin in self._handlers("followup_start"):
            self.registry.invoke(plugin, "followup_start", self._context(plugin), kind)

    def preview_wake(self, mode: str, target_service: str | None) -> int:
        """Run preview_wake. Returns how many plugins handle it."""
        handlers = self._handlers("preview_wake")
        for plugin in handlers:
            self.registry.invoke(
                plugin, "preview_wake", self._context(plugin), mode, target_service
            )
        return len(handlers)

    def prompt_fragments(self, stage: str) -> str | None:
        """Run prompt_fragments. Returns the text to add to the system prompt
        of the stage's agents, or None when no plugin has any.

        Each plugin's text is wrapped in a block that names the plugin. The
        result is not saved: a restart asks again.
        """
        if stage not in PROMPT_STAGES:
            raise ValueError(f"unknown prompt stage {stage!r}")
        blocks: list[str] = []
        for plugin in self._handlers("prompt_fragments"):
            ok, text = self.registry.invoke(
                plugin,
                "prompt_fragments",
                self._context(plugin),
                stage,
                finish=_fragment_text,
            )
            if not ok:
                continue
            text, ends = _keep_in_block(text)
            if ends:
                _log.warning(
                    "plugin %s: prompt_fragments text for %s holds the tag that "
                    "ends its block %d time(s); each is written with &lt; so the "
                    "text stays inside the block",
                    plugin.name,
                    stage,
                    ends,
                )
            if text:
                blocks.append(
                    f'<plugin_instructions plugin="{plugin.name}">\n'
                    f"{text}\n"
                    "</plugin_instructions>"
                )
        return "\n\n".join(blocks) or None

    def after_implementation(
        self, plan: Mapping[str, Any], implementation: Mapping[str, Any]
    ) -> dict[str, Any]:
        """Run after_implementation. Returns the implementation with the
        plugins' data and pull request sections."""
        results = self._results("after_implementation", plan, implementation)
        merged = _with_extensions(implementation, results)
        _append_pr_sections(merged, results)
        return merged

    def before_commit(
        self, plan: Mapping[str, Any], implementation: Mapping[str, Any]
    ) -> dict[str, Any]:
        """Run before_commit. Returns the implementation with the plugins'
        pull request sections."""
        results = self._results("before_commit", plan, implementation)
        merged = copy.deepcopy(dict(implementation))
        _append_pr_sections(merged, results)
        return merged

    def _handlers(self, hook_name: str) -> list[LoadedPlugin]:
        return [p for p in self.registry.plugins if hook_name in p.hooks]

    def _context(self, plugin: LoadedPlugin):
        return self.registry.context(plugin, task=self.task, events=self.events)

    def _result_path(self, plugin: LoadedPlugin, hook_name: str) -> Path:
        inbox = safe_marker_fragment(self.task.inbox_id)
        # Beside the plugins' own directories, not inside one: a plugin owns
        # everything under its state_dir and may name a file anything.
        return (
            self.registry.state_root
            / RESULTS_DIR
            / plugin.name
            / f"{hook_name}-{inbox}.json"
        )

    def _saved(self, plugin: LoadedPlugin, hook_name: str) -> HookResult | None:
        path = self._result_path(plugin, hook_name)
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
            # The file name is a sanitized inbox id; the stored one is exact.
            if raw["inbox_id"] != self.task.inbox_id:
                return None
            return _from_json(raw)
        except FileNotFoundError:
            return None
        except Exception as exc:
            _log.warning(
                "plugin %s: unreadable saved %s result, calling it again: %s: %s",
                plugin.name,
                hook_name,
                type(exc).__name__,
                exc,
            )
            return None

    def _results(self, hook_name: str, *artifacts: Mapping[str, Any]) -> dict[str, Any]:
        """Each handling plugin's result, saved or fresh, in hook order."""
        results: dict[str, HookResult] = {}
        for plugin in self._handlers(hook_name):
            result = self._saved(plugin, hook_name)
            if result is None:
                # Each plugin gets its own copy, so none can change what the
                # harness or the next plugin sees.
                args = [copy.deepcopy(dict(artifact)) for artifact in artifacts]
                ok, result = self.registry.invoke(
                    plugin,
                    hook_name,
                    self._context(plugin),
                    *args,
                    finish=lambda value: _normalize(hook_name, value),
                )
                if not ok:
                    continue
                try:
                    path = self._result_path(plugin, hook_name)
                    path.parent.mkdir(parents=True, exist_ok=True)
                    write_json(
                        path,
                        {
                            "hook": hook_name,
                            "inbox_id": self.task.inbox_id,
                            **_to_json(result),
                        },
                    )
                except Exception as exc:
                    _log.error(
                        "plugin %s: %s result dropped: %s: %s",
                        plugin.name,
                        hook_name,
                        type(exc).__name__,
                        exc,
                    )
                    continue
            results[plugin.name] = result
        return results


def _with_extensions(
    artifact: Mapping[str, Any], results: Mapping[str, HookResult]
) -> dict[str, Any]:
    merged = copy.deepcopy(dict(artifact))
    data = {name: r.data for name, r in results.items() if r.data is not None}
    if data:
        existing = merged.get(EXTENSIONS_KEY)
        merged[EXTENSIONS_KEY] = {
            **(existing if isinstance(existing, Mapping) else {}),
            **data,
        }
    return merged


def _append_pr_sections(
    implementation: dict[str, Any], results: Mapping[str, HookResult]
) -> None:
    for name, result in results.items():
        for section in result.pr_sections:
            _append_pr_section(implementation, name, section)


def _append_pr_section(
    implementation: dict[str, Any], plugin_name: str, section: PrSection
) -> None:
    rendered = _render(section)
    for repo in implementation.get("repos") or []:
        if isinstance(repo, dict) and repo.get("name") == section.repo:
            body = repo.get("pr_body")
            body = body if isinstance(body, str) else ""
            if not _has_section(body, rendered):
                # An unclosed comment or code fence above would swallow the
                # section on the code host.
                body = close_unterminated_markdown(body)
                repo["pr_body"] = f"{body}\n\n{rendered}".lstrip("\r\n")
            return
    _log.warning(
        "plugin %s: pull request section %r names repository %r, "
        "which the implementation does not have; dropped",
        plugin_name,
        section.title,
        section.repo,
    )


def round_plugins(
    registry: PluginRegistry | None,
    *,
    task_key: str,
    inbox_id: str,
    run_id: str,
    events: RoundEvents | None,
) -> RoundPlugins | None:
    """The hooks of one round, or None when no plugin is loaded."""
    if not isinstance(registry, PluginRegistry) or not registry.plugins:
        return None
    return RoundPlugins(
        registry=registry,
        task=TaskInfo(task_key=task_key, inbox_id=inbox_id, run_id=run_id),
        events=events,
    )
