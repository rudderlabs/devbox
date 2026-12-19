"""What the harness hands a plugin when it calls a hook."""

from __future__ import annotations

import logging
import os
import re
import subprocess
import threading
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import TYPE_CHECKING, Any

from harness.paths import HARNESS_DIR
from harness.plugins._agents import (
    MODEL_STAGES,
    AgentOutput,
    AgentRequest,
    HookAgentClock,
    agent_thread_id,
)
from harness.plugins._api import TaskInfo
from harness.preview import PreviewConfig, preview_config, report_ready

if TYPE_CHECKING:
    from harness.events import RoundEvents

_KEY = re.compile(r"^[a-z0-9][a-z0-9_.-]*$")


def settings_stem(name: str) -> str:
    """The plugin name as it appears in a setting's variable name.

    An environment variable name cannot hold a dot, so the one between the
    namespace and the name is an underscore there.
    """
    return name.upper().replace(".", "_")


def plugin_settings(name: str, env: Mapping[str, str]) -> dict[str, str]:
    """The plugin's settings: ``HARNESS_PLUGIN_<NAMESPACE>_<NAME>_<KEY>`` as
    ``<key>``."""
    prefix = f"HARNESS_PLUGIN_{settings_stem(name)}_"
    return {
        key[len(prefix) :].lower(): value
        for key, value in env.items()
        if key.startswith(prefix) and len(key) > len(prefix)
    }


# Live processes this daemon started, by pid, and the pids of those that have
# exited. Each child has a thread that waits for it, so its exit is collected
# whether or not anything is spawned again; a finished child that nobody has
# collected stays behind as a zombie and still answers a signal.
_spawned: dict[int, subprocess.Popen[bytes]] = {}
_exited: set[int] = set()
# Held from reading a ``once`` marker to writing it, so two hooks running at
# the same time cannot both start the same work. A hook left running past its
# budget overlaps the next one.
_lock = threading.Lock()


def _reap(proc: subprocess.Popen[bytes]) -> None:
    """Thread body: wait for one child, then record that it has exited."""
    proc.wait()
    with _lock:
        _spawned.pop(proc.pid, None)
        _exited.add(proc.pid)


_PROC = Path("/proc")


def _start_time(pid: int, proc_root: Path | None = None) -> str | None:
    """When process ``pid`` started, in the kernel's clock ticks since boot,
    or ``None`` where the system does not say (no ``/proc``, or no such
    process).

    A pid and its start time together name one process: the system gives a
    pid to another process once the first is gone, but not the start time.
    """
    try:
        stat = (
            ((proc_root or _PROC) / str(pid) / "stat")
            .read_bytes()
            .decode("utf-8", "replace")
        )
    except OSError:
        return None
    # "pid (command) state ...": the command may hold spaces and brackets, so
    # the fields are counted from its last closing bracket. The start time is
    # field 22 of the line, the 20th after the command.
    fields = stat.rpartition(")")[2].split()
    return fields[19] if len(fields) > 19 else None


def _read_marker(marker: Path) -> tuple[int, str | None]:
    """A ``once`` marker's pid and start time. Raises on one it cannot read."""
    parts = marker.read_text(encoding="utf-8").split()
    return int(parts[0]), parts[1] if len(parts) > 1 else None


def _pid_alive(pid: int, started: str | None = None) -> bool:
    """Whether the process a ``once`` marker names is still running. Call it
    with ``_lock`` held."""
    proc = _spawned.get(pid)
    if proc is not None:
        return proc.poll() is None
    if pid in _exited:
        # Ours, and gone. The pid may since belong to another process.
        return False
    # Not started by this daemon process: ask the system.
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        pass
    # A daemon that restarted in the same sandbox finds the marker of the one
    # before it. The pid is alive, but it is the marked process only if it
    # started when that one did.
    now = _start_time(pid) if started is not None else None
    return now is None or now == started


@dataclass(frozen=True)
class PluginPreview:
    """A plugin's way to report what the sandbox serves, as the task's preview.

    A preview is a link the control plane publishes for the task. It opens a
    service this sandbox runs. The plugin starts the services; this tells the
    control plane which there are.
    """

    _harness_dir: Path
    _env: Mapping[str, str]
    _inbox_id: str | None
    _log: logging.Logger

    @property
    def config(self) -> PreviewConfig | None:
        """The sandbox's preview config, or ``None`` when previews are off
        for it. Check it before starting anything only a preview needs."""
        return preview_config(self._harness_dir, self._env)

    def ready(self, manifest: Mapping[str, Any]) -> bool:
        """Report that the services in ``manifest`` are up. Returns whether a
        report was written: ``False`` when previews are off.

        For services that already answer when the hook runs. A hook has
        seconds and a stack can take minutes: a process started with
        ``spawn`` reports with the command ``harness preview-ready``, which
        can wait for the services first.

        ``manifest`` is ``{"version": 1, "services": [{"name", "port",
        "protocol", "primary"?, "source"?}], "notes"?: [str]}``. A manifest
        that does not fit raises ``ValueError``. Safe to call again: the last
        report is what counts.
        """
        if self.config is None:
            return False
        seq = report_ready(
            manifest, inbox_id=self._inbox_id, harness_dir=self._harness_dir
        )
        self._log.info("preview reported (event %d)", seq)
        return True


@dataclass(frozen=True)
class PluginContext:
    """One plugin's view of the sandbox. Built fresh for every hook call."""

    name: str
    # HARNESS_PLUGIN_<NAMESPACE>_<NAME>_<KEY> from the environment, keyed by lowercased KEY.
    settings: Mapping[str, str]
    # The plugin's own directory on the task volume. It survives a sandbox
    # restart. Created on first use by ``spawn``; create it yourself otherwise.
    state_dir: Path
    # The plugin's own directory off the volume. A restart empties it, so a
    # file here was written by a process of this sandbox instance.
    runtime_dir: Path
    workspace: Path
    log: logging.Logger
    # The assignment a stage hook runs for. None in daemon_start.
    task: TaskInfo | None = None
    # Where ``say`` posts. None outside a round, in security_poc, and for a
    # task whose source shows no progress messages.
    _events: RoundEvents | None = field(default=None, repr=False)
    # What runs a ``run_agent`` call. None is the harness's own runner; a
    # test gives one that answers without a model.
    _agents: Callable[[AgentRequest], Any] | None = field(default=None, repr=False)
    # The hook call's record of the time it spends in ``run_agent``. None for
    # a context no hook call was made with.
    _agent_clock: HookAgentClock | None = field(default=None, repr=False)
    # The hook this context was handed to. Part of the name of a
    # ``run_agent`` conversation. None for a context no hook call was made
    # with.
    _hook: str | None = field(default=None, repr=False)
    # The harness's own directory, where the preview config and the events
    # file are, and the environment the kill switch is read from.
    _harness_dir: Path = field(default=HARNESS_DIR, repr=False)
    _env: Mapping[str, str] = field(default_factory=lambda: os.environ, repr=False)

    @property
    def preview(self) -> PluginPreview:
        """Reports what the sandbox serves; see ``PluginPreview``."""
        return PluginPreview(
            self._harness_dir,
            self._env,
            self.task.inbox_id if self.task is not None else None,
            self.log,
        )

    def run_agent[T: AgentOutput](
        self,
        prompt: str,
        *,
        name: str,
        system_prompt: str | None = None,
        output: type[T] | None = None,
        model_stage: str = "implementation",
        model: str | None = None,
        reasoning_effort: str | None = None,
        resume: bool = False,
        subagents: bool = True,
        shell_env: Mapping[str, str] | None = None,
    ) -> T | str:
        """Run an agent of the plugin's own to its answer, and return it.

        The agent is the kind the harness's stages run: it reads and writes
        files and runs commands in the workspace, with the harness's model
        settings, retries and logs. It gets ``prompt`` as its task and
        ``system_prompt`` as its instructions. It works until it answers, and
        the harness waits for it: the time an agent takes does not count
        against the hook's budget, except in ``security_poc``.

        ``name`` names the agent within the plugin: a plain file name, and a
        different one for each agent the plugin runs in one round.

        ``output`` is a class that extends ``AgentOutput``. The agent then
        answers with that structure and the call returns an instance of it.
        Without it the call returns the text of the agent's last message.

        ``model_stage`` names the harness stage whose model and reasoning
        effort the agent runs with; ``model`` and ``reasoning_effort`` each
        replace one of the two.

        The conversation is saved as it goes, so a retry after a model error
        continues it. With ``resume``, a call under the same name after a
        restart also continues it, and does not send ``prompt`` again.
        Without ``resume``, every call starts a conversation of its own,
        which is deleted when the call ends.

        ``subagents=False`` takes away the agent's tool for handing work to
        agents of its own. ``shell_env`` is added to the environment of the
        commands the agent runs.

        Works only in a hook that runs for a task, so not in daemon_start.
        Raises when the agent fails or its answer does not fit ``output``,
        and when the hook call is already over: the hook has returned, or
        its own budget was used up.
        """
        if self.task is None:
            raise RuntimeError("run_agent: only in a hook that runs for a task")
        if not isinstance(name, str) or not _KEY.match(name):
            raise ValueError("run_agent: name must be a plain file name")
        if not isinstance(prompt, str) or not prompt.strip():
            raise ValueError("run_agent: prompt is empty")
        if system_prompt is not None and not isinstance(system_prompt, str):
            raise TypeError("run_agent: system_prompt must be a string or None")
        if output is not None and not (
            isinstance(output, type) and issubclass(output, AgentOutput)
        ):
            raise TypeError(
                "run_agent: output must be a class that extends AgentOutput"
            )
        if model_stage not in MODEL_STAGES:
            raise ValueError(
                f"run_agent: model_stage must be one of {', '.join(MODEL_STAGES)}"
            )
        env = dict(shell_env or {})
        if not all(isinstance(k, str) and isinstance(v, str) for k, v in env.items()):
            raise TypeError("run_agent: shell_env must map strings to strings")

        request = AgentRequest(
            plugin=self.name,
            name=name,
            prompt=prompt,
            system_prompt=system_prompt,
            output=output,
            model_stage=model_stage,
            model=model,
            reasoning_effort=reasoning_effort,
            resume=bool(resume),
            subagents=bool(subagents),
            shell_env=env,
            thread_id=agent_thread_id(
                self.name,
                name,
                self.task.inbox_id,
                resume=bool(resume),
                hook=self._hook,
            ),
            workspace=self.workspace,
            events=self._events,
        )
        if self._agent_clock is not None:
            self._agent_clock.enter()
        try:
            if self._agents is not None:
                answer = self._agents(request)
            else:
                from harness.plugins._agents import run_agent_request

                answer = run_agent_request(request)
        finally:
            if self._agent_clock is not None:
                self._agent_clock.exit()
        if output is not None:
            return output.model_validate(answer)
        if not isinstance(answer, str):
            raise TypeError(
                f"run_agent: the agent answered with {type(answer).__name__}, not text"
            )
        return answer

    def say(self, text: str) -> None:
        """Post a short progress line where the task's person follows it.

        Best-effort: it does nothing in daemon_start, in security_poc or when
        the task's source shows no progress, and it never raises. Write it as
        the agent would, in the first person, about the work and not about how
        it is run.
        """
        if self._events is None or not text.strip():
            return
        try:
            self._events.publish("agent_action", body=text.strip())
        except Exception as exc:
            self.log.warning("say failed (ignored): %s: %s", type(exc).__name__, exc)

    def spawn(
        self,
        argv: Sequence[str],
        *,
        log: str,
        once: str | None = None,
        cwd: Path | None = None,
        env: Mapping[str, str] | None = None,
    ) -> int | None:
        """Start a detached process and return its pid without waiting.

        Output is appended to ``state_dir/<log>``. The process gets its own
        session, so it outlives the hook and is not signalled with the daemon.

        ``once`` names the work. While a process started under the same name
        by this sandbox instance is alive, the call starts nothing and returns
        ``None``. Use it for anything that must not run twice, such as a
        server on a fixed port.
        """
        if not argv:
            raise ValueError("spawn: argv is empty")
        if not _KEY.match(log) or (once is not None and not _KEY.match(once)):
            raise ValueError("spawn: log and once must be plain file names")

        with _lock:
            marker = None
            if once is not None:
                marker = self.runtime_dir / f"{once}.pid"
                try:
                    if _pid_alive(*_read_marker(marker)):
                        return None
                except (OSError, ValueError, IndexError):
                    pass

            self.state_dir.mkdir(parents=True, exist_ok=True)
            with (self.state_dir / log).open("ab") as out:
                proc = subprocess.Popen(
                    list(argv),
                    cwd=str(cwd) if cwd is not None else None,
                    env={**os.environ, **env} if env is not None else None,
                    stdin=subprocess.DEVNULL,
                    stdout=out,
                    stderr=subprocess.STDOUT,
                    start_new_session=True,
                )
            _spawned[proc.pid] = proc
            _exited.discard(proc.pid)
            try:
                if marker is not None:
                    marker.parent.mkdir(parents=True, exist_ok=True)
                    started = _start_time(proc.pid)
                    marker.write_text(
                        f"{proc.pid} {started}\n" if started else f"{proc.pid}\n",
                        encoding="utf-8",
                    )
            except BaseException:
                # Without its marker the next call would start the work a
                # second time, so this one does not stay.
                proc.kill()
                raise
            finally:
                # Whatever happened above, the child is collected when it
                # exits.
                threading.Thread(
                    target=_reap,
                    args=(proc,),
                    name=f"plugin-reap-{proc.pid}",
                    daemon=True,
                ).start()
        return proc.pid
