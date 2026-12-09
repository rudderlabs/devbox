"""Previews: reporting what this sandbox serves.

A preview is a link to a task's sandbox. The control plane publishes the link
and sends a browser to the service it names; the sandbox tells it which
services there are. That report is a ``preview_ready`` event with a manifest:

    {"version": 1,
     "services": [{"name": "web", "port": 3000, "protocol": "http",
                   "primary": true}],
     "notes": ["Sign in as demo@example.com"]}

The harness starts no services itself. A plugin does, and reports them here:
with ``ctx.preview.ready(manifest)`` from a hook, or with the command
``harness preview-ready`` from a process it left running.

Previews are on for a sandbox when the control plane wrote
``preview-config.json`` into the harness directory, which it does before the
first message when it has previews turned on. ``HARNESS_PREVIEW_KILL_SWITCH``
makes the harness ignore that file: a task's volume keeps it, so turning
previews off on the control plane does not reach a sandbox made again from
its volume.
"""

from __future__ import annotations

import argparse
import http.client
import json
import os
import re
import socket
import sys
import time
import urllib.error
import urllib.request
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from harness.env_flags import bool_from
from harness.events import append_event
from harness.paths import HARNESS_DIR

CONFIG_FILE_NAME = "preview-config.json"
KILL_SWITCH_ENV = "HARNESS_PREVIEW_KILL_SWITCH"

# The control plane checks a manifest again when it reads the event, with the
# same limits (control-plane/src/types/preview.ts). Keep the two in step: a
# manifest that passes here and fails there is dropped without a word.
MAX_SERVICES = 50
MAX_SOURCE_LEN = 100
MAX_NOTES = 10
MAX_NOTE_LEN = 500

# How long ``--wait`` waits for the services to answer, and how often it asks.
DEFAULT_WAIT_SECONDS = 900.0
WAIT_INTERVAL_SECONDS = 10.0
PROBE_TIMEOUT_SECONDS = 5.0


@dataclass(frozen=True)
class PreviewConfig:
    """What the control plane told this sandbox about its preview."""

    task_id: str
    sandbox_id: str
    gateway_domain: str

    def service_url(self, port: int) -> str:
        """Where the gateway serves ``port`` of this sandbox. It changes when
        the sandbox is made again, so publish the task's link, not this."""
        return f"https://{self.sandbox_id}-{port}.{self.gateway_domain}"


def preview_config(
    harness_dir: Path = HARNESS_DIR, env: Mapping[str, str] | None = None
) -> PreviewConfig | None:
    """The sandbox's preview config, or ``None`` when previews are off for it:
    the control plane wrote none, the file does not fit, or the kill switch is
    set."""
    if bool_from(os.environ if env is None else env, KILL_SWITCH_ENV):
        return None
    try:
        data = json.loads((harness_dir / CONFIG_FILE_NAME).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(data, dict):
        return None
    fields = [data.get(k) for k in ("task_id", "sandbox_id", "gateway_domain")]
    if not all(isinstance(v, str) and v for v in fields):
        return None
    return PreviewConfig(*fields)


class ManifestError(ValueError):
    """A manifest the control plane would drop."""


# The control plane's rules for a name and a protocol (its types/preview.ts).
# A name is a path segment of the task's link and a line of text wherever the
# link is published.
_SERVICE_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,62}")
PROTOCOLS = ("http", "https", "ws", "wss", "grpc", "tcp")


def _text(value: Any, what: str, limit: int, *, empty: bool = False) -> str:
    """``value`` when it is a string the control plane keeps as it is.

    The limit is in UTF-16 units, which is how the control plane counts: a
    character outside the basic plane is two. A NUL is refused, since the
    control plane would remove it.
    """
    least = 0 if empty else 1
    if (
        not isinstance(value, str)
        or (not value and not empty)
        or len(value.encode("utf-16-le", "surrogatepass")) // 2 > limit
        or "\x00" in value
    ):
        raise ManifestError(
            f"{what} must be a string of {least} to {limit} characters, without NUL"
        )
    return value


def validate_manifest(manifest: Any) -> dict[str, Any]:
    """``manifest`` with only the fields the control plane keeps. Raises
    ``ManifestError`` naming the first thing that does not fit."""
    if not isinstance(manifest, Mapping):
        raise ManifestError("a manifest is an object")
    version = manifest.get("version")
    if version != 1 or isinstance(version, bool) or not isinstance(version, int):
        raise ManifestError("version must be 1")
    services = manifest.get("services")
    if not isinstance(services, list) or not 1 <= len(services) <= MAX_SERVICES:
        raise ManifestError(f"services must be a list of 1 to {MAX_SERVICES}")

    kept: list[dict[str, Any]] = []
    names: set[str] = set()
    primaries = 0
    for index, service in enumerate(services):
        where = f"services[{index}]"
        if not isinstance(service, Mapping):
            raise ManifestError(f"{where} must be an object")
        name = service.get("name")
        if not isinstance(name, str) or not _SERVICE_NAME.fullmatch(name):
            raise ManifestError(
                f"{where}.name must be 1 to 63 letters, digits, '_' or '-', "
                "starting with a letter or a digit"
            )
        if name in names:
            raise ManifestError(f"two services are named {name!r}")
        names.add(name)
        port = service.get("port")
        if (
            not isinstance(port, int)
            or isinstance(port, bool)
            or not 1 <= port <= 65535
        ):
            raise ManifestError(f"{where}.port must be an integer from 1 to 65535")
        protocol = service.get("protocol")
        if protocol not in PROTOCOLS:
            raise ManifestError(
                f"{where}.protocol must be one of {', '.join(PROTOCOLS)}"
            )
        entry: dict[str, Any] = {"name": name, "port": port, "protocol": protocol}
        if service.get("source") is not None:
            entry["source"] = _text(
                service["source"], f"{where}.source", MAX_SOURCE_LEN, empty=True
            )
        primary = service.get("primary", False)
        if not isinstance(primary, bool):
            raise ManifestError(f"{where}.primary must be true or false")
        if primary:
            primaries += 1
            entry["primary"] = True
        kept.append(entry)
    if primaries > 1:
        raise ManifestError("at most one service may be primary")

    result: dict[str, Any] = {"version": version, "services": kept}
    notes = manifest.get("notes")
    if notes is not None:
        if not isinstance(notes, list) or len(notes) > MAX_NOTES:
            raise ManifestError(f"notes must be a list of at most {MAX_NOTES}")
        checked = [
            _text(note, f"notes[{index}]", MAX_NOTE_LEN)
            for index, note in enumerate(notes)
        ]
        if checked:
            result["notes"] = checked
    return result


def report_ready(
    manifest: Any, *, inbox_id: str | None = None, harness_dir: Path = HARNESS_DIR
) -> int:
    """Write the ``preview_ready`` event for ``manifest``. Returns its seq.

    Safe to call again: the control plane keeps the last manifest and the
    first ready time. Raises ``ManifestError`` for a manifest that does not
    fit. The caller checks that previews are on (``preview_config``).
    """
    payload: dict[str, Any] = {"type": "preview_ready"}
    if inbox_id:
        payload["inbox_id"] = inbox_id
    payload["manifest"] = validate_manifest(manifest)
    return append_event(
        harness_dir / "events.jsonl", harness_dir / "events.lock", payload
    )


def probe_host() -> str:
    """The address a service must answer on to be reachable from outside the
    sandbox: the pod's own, never loopback.

    The gateway reaches a service on the pod's address. A dev server that
    listens on loopback only answers a ``localhost`` check while every link to
    it fails. Connecting a UDP socket sends nothing; it only asks the kernel
    which source address it would use.
    """
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as probe:
            probe.connect(("192.0.2.1", 1))  # TEST-NET-1: a route lookup only
            address = probe.getsockname()[0]
    except OSError:
        return "127.0.0.1"
    return address if address and not address.startswith("127.") else "127.0.0.1"


def http_answers(port: int, *, require_ok: bool, host: str | None = None) -> bool:
    """Whether ``port`` answers HTTP on the pod's address.

    With ``require_ok`` only a success status counts: a dev server answers
    with one once it has compiled. Without it any HTTP status does: an API
    that answers 401 or 404 is running. A refused or reset connection, a
    timeout and a non-HTTP answer are "not up yet".
    """
    url = f"http://{host or probe_host()}:{port}/"
    try:
        with urllib.request.urlopen(url, timeout=PROBE_TIMEOUT_SECONDS):
            return True
    except urllib.error.HTTPError:
        return not require_ok
    except (urllib.error.URLError, OSError, http.client.HTTPException):
        return False


def is_answering(
    manifest: Mapping[str, Any],
    *,
    answers: Callable[..., bool] = http_answers,
) -> bool:
    """Whether what the manifest names is up.

    With a primary service: it answers with a success status. The others may
    still be starting; the link opens the primary one. Without: every service
    answers with any status, so the task's page is not a list of dead links.
    A manifest with no services is never up.
    """
    services = manifest.get("services") or []
    if not services:
        return False
    primary = next((s for s in services if s.get("primary")), None)
    if primary is not None:
        return answers(primary["port"], require_ok=True)
    return all(answers(s["port"], require_ok=False) for s in services)


def wait_until_answering(
    manifest: Mapping[str, Any],
    *,
    timeout: float = DEFAULT_WAIT_SECONDS,
    interval: float = WAIT_INTERVAL_SECONDS,
    answers: Callable[..., bool] = http_answers,
    sleep: Callable[[float], None] = time.sleep,
    clock: Callable[[], float] = time.monotonic,
) -> bool:
    """Ask until the manifest's services answer or ``timeout`` seconds pass.
    Asks at least once."""
    deadline = clock() + timeout
    while True:
        if is_answering(manifest, answers=answers):
            return True
        if clock() + interval > deadline:
            return False
        sleep(interval)


# Exit codes of ``harness preview-ready``, for the script that calls it.
EXIT_REPORTED = 0
EXIT_FAILED = 1
EXIT_NOT_READY = 3
EXIT_PREVIEW_OFF = 4


def preview_ready_main(
    argv: list[str],
    *,
    harness_dir: Path | None = None,
    env: Mapping[str, str] | None = None,
    wait: Callable[..., bool] = wait_until_answering,
) -> int:
    """The ``harness preview-ready`` command. The keyword arguments are for
    tests."""
    harness_dir = HARNESS_DIR if harness_dir is None else harness_dir
    parser = argparse.ArgumentParser(
        prog="harness preview-ready",
        description=(
            "Report what this sandbox serves, as the task's preview. For a "
            "process a plugin started with ctx.spawn; a hook calls "
            "ctx.preview.ready. Exit codes: 0 reported, 1 the manifest does "
            "not fit, 3 not answering in time (with --wait), 4 previews are "
            "off for this sandbox."
        ),
    )
    parser.add_argument(
        "--manifest", required=True, help="a JSON file with the manifest"
    )
    parser.add_argument(
        "--wait",
        action="store_true",
        help=(
            "first wait until the primary service answers with a success "
            "status on the pod's address, or every service answers when none "
            "is primary"
        ),
    )
    parser.add_argument(
        "--timeout",
        type=float,
        default=DEFAULT_WAIT_SECONDS,
        help="seconds --wait waits (default: %(default)g)",
    )
    parser.add_argument(
        "--inbox-id",
        default=None,
        help="the round the services were started for, if any",
    )
    try:
        args = parser.parse_args(argv)
    except SystemExit as exc:  # --help, or a usage error
        return exc.code if isinstance(exc.code, int) else (0 if exc.code is None else 2)

    if preview_config(harness_dir, env) is None:
        print("previews are off for this sandbox; nothing reported", file=sys.stderr)
        return EXIT_PREVIEW_OFF
    try:
        manifest = validate_manifest(
            json.loads(Path(args.manifest).read_text(encoding="utf-8"))
        )
    except (OSError, ValueError) as exc:
        print(f"preview-ready: {args.manifest}: {exc}", file=sys.stderr)
        return EXIT_FAILED
    if args.wait and not wait(manifest, timeout=args.timeout):
        print(
            f"preview-ready: not answering after {args.timeout:g} seconds; nothing reported",
            file=sys.stderr,
        )
        return EXIT_NOT_READY
    try:
        seq = report_ready(manifest, inbox_id=args.inbox_id, harness_dir=harness_dir)
    except OSError as exc:
        print(f"preview-ready: could not write the event: {exc}", file=sys.stderr)
        return EXIT_FAILED
    names = ", ".join(s["name"] for s in manifest["services"]) or "no services"
    print(f"preview reported (event {seq}): {names}")
    return EXIT_REPORTED
