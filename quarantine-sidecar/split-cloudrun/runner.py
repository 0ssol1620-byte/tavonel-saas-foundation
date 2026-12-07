"""Run split_core.py as a watched child and turn every outcome into one named answer.

The parent never parses attacker bytes. It starts the child with no secrets in its environment, kills
it when the wall-clock bound passes, caps what it reads back, and refuses to believe anything that is
not exactly one JSON object in the vocabulary of split_limits.REFUSAL_CODES. A crash, a kill by the
address-space cap, garbage on stdout and an oversized answer all end as SPLIT_CHILD_FAILED; a hang
ends as SPLIT_TIMEOUT. Neither is retried here.
"""
from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import threading
from pathlib import Path
from typing import Final

from split_limits import (
    CHILD_STDOUT_MAX_BYTES,
    INSPECT_TIMEOUT_SECONDS,
    REFUSAL_CODES,
    SPLIT_TIMEOUT_SECONDS,
)

CORE: Final = Path(__file__).resolve().parent / "split_core.py"
_INSPECT_OK_KEYS: Final = frozenset({"ok", "pages", "bytes", "sha256", "basis"})
_PART_OK_KEYS: Final = frozenset({"ok", "first0", "end0", "pages", "bytes", "sha256"})
_REFUSAL_NUMBERS: Final = frozenset({"bytes", "pages", "first_page", "claimed_pages", "failed_at_page"})
_REASON: Final = re.compile(r"^[a-z_]{1,32}$")
_SHA256: Final = re.compile(r"^[a-f0-9]{64}$")


def _child_environment() -> dict[str, str]:
    # Nothing from the service's environment (the HMAC verifier above all) reaches the parser.
    keep = ("PATH", "SYSTEMROOT", "LD_LIBRARY_PATH")
    env = {name: os.environ[name] for name in keep if name in os.environ}
    env.update({"PYTHONUTF8": "1", "PYTHONDONTWRITEBYTECODE": "1"})
    return env


def _refused(code: str) -> dict[str, object]:
    return {"ok": False, "code": code}


def run_child(args: list[str], timeout: float) -> dict[str, object]:
    try:
        child = subprocess.Popen(
            [sys.executable, str(CORE), *args],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            env=_child_environment(), cwd=str(CORE.parent),
        )
    except OSError:
        return _refused("SPLIT_UNAVAILABLE")
    expired = threading.Event()

    def kill() -> None:
        expired.set()
        child.kill()

    timer = threading.Timer(timeout, kill)
    timer.start()
    try:
        assert child.stdout is not None
        data = child.stdout.read(CHILD_STDOUT_MAX_BYTES + 1)
        if len(data) > CHILD_STDOUT_MAX_BYTES:
            child.kill()
        child.wait()
    finally:
        timer.cancel()
        if child.poll() is None:
            child.kill()
            child.wait()
        if child.stdout is not None:
            child.stdout.close()
    if expired.is_set():
        return _refused("SPLIT_TIMEOUT")
    if len(data) > CHILD_STDOUT_MAX_BYTES or child.returncode != 0:
        return _refused("SPLIT_CHILD_FAILED")
    return _checked(data)


def _plain_refusal(answer: dict[str, object]) -> bool:
    """A refusal carries its code and at most a few numbers (and one short reason word): whatever else a child says is not passed on,
    because the caller returns this object to a service that must not echo free text from a process that parsed attacker bytes."""
    for key, value in answer.items():
        if key in ("ok", "code"):
            continue
        if key == "reason":
            if not (isinstance(value, str) and _REASON.fullmatch(value)):
                return False
        elif key not in _REFUSAL_NUMBERS or isinstance(value, bool) or not isinstance(value, int) or not 0 <= value < 2**53:
            return False
    return True


def _plain_success(answer: dict[str, object]) -> bool:
    """Numbers are plain non-negative integers, the digest is 64 lowercase hex, `basis` is the one word the service defines."""
    for key, value in answer.items():
        if key == "ok":
            continue
        if key == "sha256":
            if not (isinstance(value, str) and _SHA256.fullmatch(value)):
                return False
        elif key == "basis":
            if value != "server_counted":
                return False
        elif isinstance(value, bool) or not isinstance(value, int) or not 0 <= value < 2**53:
            return False
    return True


def _checked(data: bytes) -> dict[str, object]:
    try:
        answer = json.loads(data.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        return _refused("SPLIT_CHILD_FAILED")
    if not isinstance(answer, dict):
        return _refused("SPLIT_CHILD_FAILED")
    if answer.get("ok") is False:
        code = answer.get("code")
        return answer if isinstance(code, str) and code in REFUSAL_CODES and _plain_refusal(answer) else _refused("SPLIT_CHILD_FAILED")
    keys = set(answer)
    if answer.get("ok") is True and keys in (_INSPECT_OK_KEYS, _PART_OK_KEYS) and _plain_success(answer):
        return answer
    return _refused("SPLIT_CHILD_FAILED")


def inspect_source(path: Path, claimed_sha256: str | None = None,
                   timeout: float = INSPECT_TIMEOUT_SECONDS) -> dict[str, object]:
    return run_child(["inspect", str(path), *([claimed_sha256] if claimed_sha256 else [])], timeout)


def split_part(source: Path, out: Path, first0: int, end0: int, stage: str,
               timeout: float = SPLIT_TIMEOUT_SECONDS) -> dict[str, object]:
    return run_child(["part", str(source), str(out), str(first0), str(end0), stage], timeout)
