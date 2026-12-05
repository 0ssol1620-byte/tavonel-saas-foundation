"""TAVONEL bridge-lite, transfer half (WO-CN-24): the API key, the quote call, the typed approval, the upload.

Loaded by tavonel-bridge.py only after its sha256 equals MODULE_PINS there. It sees the bridge as the global `B` and the
digest-verified source agent as `B.load_agent()`: every HTTP call goes through the agent's FoundationClient (no redirects,
https or exact loopback only, bounded replies, the bearer key never sent to the object store), and every file is read
through the agent's held handles into a sealed copy whose size and SHA-256 must equal what was quoted (T-14).

What leaves this computer, and when (THREAT T-12):
  quote    metadata only: neutral name (file-001.pdf), type, size, SHA-256, an image page claim. No content, no real name.
  upload   only after `tavonel-bridge approve` was typed in a real terminal, for the covered files, on the routes the
           person agreed to, and only if the plan, the price and the consent text version are still what was approved.
           A file that changed since the scan is not sent (ITEM_CHANGED); the others continue.
The key is read from the operating system credential store (Windows Credential Manager; secret-tool on Linux; a 0600 file
when neither exists on POSIX) and is never printed, logged, journalled or returned by a tool. Error text from the client is
never forwarded: only a code from a fixed list is.
"""

from __future__ import annotations

import ctypes
import getpass
import json
import os
import re
import shutil
import subprocess
import sys
import time
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Callable

KEY_PATTERN = re.compile(r"^tvnl_live_[A-Za-z0-9_-]{16,200}$")
CRED_TARGET = "TAVONEL Bridge API key"
SERVER_CODE = re.compile(r"\(([A-Z0-9_]{3,80})\)")
ATTEMPT_PREFIX = "att_"
LOCK_STALE_SECONDS = 900  # a lock whose process still exists but has not beaten for this long is not trusted (a reused pid)
PROXY_VARIABLES = frozenset({"https_proxy", "http_proxy", "all_proxy"})  # compared in lower case against every environment name
CHUNK_BYTES = 256 * 1024  # the most the upload reader hands over per read, so a cancel is seen within one chunk (the HTTP client asks for 8 KiB)
BEAT_SECONDS = 5.0
LIVE_STATES = ("approved", "running", "paused")
WORST_CASE_READS = 7  # REREAD_EVERY - 1: the most reads that can follow a cancel whose journal stamp looks unchanged
REREAD_EVERY = 8  # every Nth look reads the journal even if its file looks unchanged (equal mtime and size after two quick replaces)
TIMEOUT_SECONDS = 30.0
JOURNAL_SCHEMA = "tavonel.bridge-journal.v1"
SENT_SCHEMA = "tavonel.bridge-sent.v1"
# Q (the quote module) and B (the bridge) are globals set by the bridge's loader before this file runs.


# --------------------------------------------------------------------------- the key


class FileStore:
    """POSIX fallback: a 0600 file in the state folder. Refuses to read it if group or others can."""

    def path(self) -> Path:
        return B.state_dir() / "credential"

    def get(self) -> str | None:
        try:
            if os.name != "nt" and self.path().stat().st_mode & 0o077:
                return None
        except OSError:
            return None
        value = B._read_json(self.path(), None)
        return value if isinstance(value, str) and value else None

    def set(self, value: str) -> None:
        B._write_private(self.path(), value)  # a JSON string, written 0600 by the bridge's own private writer

    def delete(self) -> None:
        self.path().unlink(missing_ok=True)


class WindowsStore:
    """Windows Credential Manager through advapi32 (generic credential, local machine). No dependency."""

    def __init__(self, target: str = CRED_TARGET) -> None:
        self.target = target

    def _api(self) -> Any:
        from ctypes import wintypes

        class Credential(ctypes.Structure):
            _fields_ = [("Flags", wintypes.DWORD), ("Type", wintypes.DWORD), ("TargetName", wintypes.LPWSTR), ("Comment", wintypes.LPWSTR),
                        ("LastWritten", wintypes.FILETIME), ("CredentialBlobSize", wintypes.DWORD), ("CredentialBlob", ctypes.POINTER(ctypes.c_ubyte)),
                        ("Persist", wintypes.DWORD), ("AttributeCount", wintypes.DWORD), ("Attributes", ctypes.c_void_p),
                        ("TargetAlias", wintypes.LPWSTR), ("UserName", wintypes.LPWSTR)]

        adv = ctypes.WinDLL("advapi32", use_last_error=True)
        adv.CredReadW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, ctypes.POINTER(ctypes.POINTER(Credential))]
        adv.CredReadW.restype = wintypes.BOOL
        adv.CredWriteW.argtypes = [ctypes.POINTER(Credential), wintypes.DWORD]
        adv.CredWriteW.restype = wintypes.BOOL
        adv.CredDeleteW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD]
        adv.CredDeleteW.restype = wintypes.BOOL
        adv.CredFree.argtypes = [ctypes.c_void_p]
        return adv, Credential

    def get(self) -> str | None:
        adv, Credential = self._api()
        pointer = ctypes.POINTER(Credential)()
        if not adv.CredReadW(self.target, 1, 0, ctypes.byref(pointer)):
            return None
        try:
            blob = ctypes.string_at(pointer.contents.CredentialBlob, pointer.contents.CredentialBlobSize)
            return blob.decode("utf-16-le") or None
        except (UnicodeError, ValueError):
            return None
        finally:
            adv.CredFree(pointer)

    def set(self, value: str) -> None:
        adv, Credential = self._api()
        blob = value.encode("utf-16-le")
        buffer = (ctypes.c_ubyte * len(blob)).from_buffer_copy(blob)
        credential = Credential()
        credential.Type, credential.TargetName, credential.UserName = 1, self.target, "tavonel-bridge"
        credential.CredentialBlobSize, credential.CredentialBlob, credential.Persist = len(blob), ctypes.cast(buffer, ctypes.POINTER(ctypes.c_ubyte)), 2
        if not adv.CredWriteW(ctypes.byref(credential), 0):
            raise OSError("credential store refused the write")

    def delete(self) -> None:
        adv, _ = self._api()
        adv.CredDeleteW(self.target, 1, 0)


class SecretToolStore:
    """Linux libsecret through the `secret-tool` program; the key goes in on stdin, never on a command line."""

    ARGS = ("service", "tavonel-bridge", "account", "api-key")

    def get(self) -> str | None:
        done = subprocess.run(["secret-tool", "lookup", *self.ARGS], capture_output=True, timeout=20, check=False)  # noqa: S603
        return done.stdout.decode("utf-8", "replace").strip() or None if done.returncode == 0 else None

    def set(self, value: str) -> None:
        done = subprocess.run(["secret-tool", "store", "--label=TAVONEL Bridge API key", *self.ARGS], input=value.encode("utf-8"), capture_output=True, timeout=20, check=False)  # noqa: S603
        if done.returncode != 0:
            raise OSError("credential store refused the write")

    def delete(self) -> None:
        subprocess.run(["secret-tool", "clear", *self.ARGS], capture_output=True, timeout=20, check=False)  # noqa: S603


STORE: Any = None  # tests replace this; production picks below


def store() -> Any:
    if STORE is not None:
        return STORE
    if os.name == "nt":
        return WindowsStore()
    return SecretToolStore() if shutil.which("secret-tool") else FileStore()


def read_key() -> str | None:
    try:
        return store().get()
    except (OSError, subprocess.SubprocessError, ValueError):
        return None


def login(read: Callable[[str], str] = getpass.getpass) -> str:
    """Store a key the person types (hidden). Returns where it went, never the key."""
    value = read("TAVONEL API key (input is hidden): ").strip()
    if not KEY_PATTERN.match(value):
        raise Q.Refused("INPUT_INVALID")
    try:
        store().set(value)
    except (OSError, subprocess.SubprocessError):
        raise Q.Refused("UNAVAILABLE") from None
    return type(store()).__name__


def logout() -> None:
    try:
        store().delete()
    except (OSError, subprocess.SubprocessError):
        raise Q.Refused("UNAVAILABLE") from None


# --------------------------------------------------------------------------- client


def client(agent: Any, base_url: str | None = None) -> Any:
    key = read_key()
    if key is None or not KEY_PATTERN.match(key):
        raise Q.Refused("NOT_LOGGED_IN")
    if (base_url or agent.DEFAULT_BASE_URL).startswith("https://") and any(name.lower() in PROXY_VARIABLES and value for name, value in os.environ.items()):
        raise Q.Refused("PROXY_NOT_SUPPORTED")  # the key and the files go only where the person pointed the Bridge, not through a proxy set in the environment
    return agent.FoundationClient(base_url or agent.DEFAULT_BASE_URL, key, TIMEOUT_SECONDS)


def refusal_code(error: BaseException, agent: Any) -> str:
    """The one code a failed call is reported as. The message of the exception is read for a server code and dropped."""
    if isinstance(error, Q.Refused):
        return error.code
    found = SERVER_CODE.search(str(error))
    code = found.group(1) if found else ""
    if code in Q.ALLOWANCE_CODES:
        return "NEEDS_ALLOWANCE"
    if code in agent.STALE_APPROVAL_CODES:
        return "INTAKE_PRICE_STALE"
    if code in ("SOURCE_EXCEEDS_PROCESSING_CEILING", "TRIAL_FILE_TOO_LARGE", "TRIAL_ARCHIVE_NOT_INCLUDED"):
        return code
    if code in ("AUTH_REQUIRED", "API_KEY_INVALID", "API_KEY_AUDIENCE_INVALID", "API_KEY_AUTHORIZATION_REVOKED", "API_SCOPE_REQUIRED", "PILOT_ACCESS_REQUIRED"):
        return "NOT_LOGGED_IN"
    if isinstance(error, agent.RetryableAgentError):
        return "NETWORK_UNAVAILABLE"
    return "UPLOAD_REFUSED"


# --------------------------------------------------------------------------- local records


def _dir() -> Path:
    return B.state_dir() / "transfers"


def _file(plan_id: str, kind: str) -> Path:
    return _dir() / f"{plan_id}.{kind}.json"


def _retry(operation: Callable[[], Any]) -> Any:
    """Windows refuses a read or a replace while the other side has the file open for a moment: wait a few milliseconds, a bounded number of times."""
    for attempt in range(60):
        try:
            return operation()
        except PermissionError:
            time.sleep(min(0.002 * (attempt + 1), 0.02))
    raise Q.Refused("UNAVAILABLE")


def read_record(plan_id: str, kind: str, schema: str) -> dict[str, Any] | None:
    path = _file(plan_id, kind)

    def load() -> Any:
        try:
            return json.loads(path.read_text(encoding="utf-8"))
        except PermissionError:
            raise
        except (OSError, ValueError):
            return None
    value = _retry(load)
    return value if isinstance(value, dict) and value.get("schema") == schema and value.get("planId") == plan_id else None


def write_record(plan_id: str, kind: str, value: dict[str, Any]) -> None:
    _retry(lambda: B._write_private(_file(plan_id, kind), value))


def sent_keys(plan_id: str) -> dict[str, str]:
    value = read_record(plan_id, "sent", SENT_SCHEMA)
    return dict(value["confirmed"]) if value and isinstance(value.get("confirmed"), dict) else {}


def mark_sent(plan_id: str, file_key: str, document_id: str) -> None:
    confirmed = sent_keys(plan_id)
    confirmed[file_key] = document_id
    write_record(plan_id, "sent", {"schema": SENT_SCHEMA, "planId": plan_id, "confirmed": confirmed})


def pid_alive(pid: int) -> bool:
    """Whether a process with this id exists. os.kill(pid, 0) would TERMINATE it on Windows, so that platform asks the OS."""
    if pid <= 0:
        return False
    if sys.platform == "win32":
        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel.OpenProcess.restype = ctypes.c_void_p
        kernel.OpenProcess.argtypes = [ctypes.c_ulong, ctypes.c_int, ctypes.c_ulong]
        kernel.GetExitCodeProcess.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_ulong)]
        kernel.CloseHandle.argtypes = [ctypes.c_void_p]
        handle = kernel.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
        if not handle:
            return ctypes.get_last_error() == 5  # access denied: it exists, it is just not ours
        code = ctypes.c_ulong()
        ok = kernel.GetExitCodeProcess(handle, ctypes.byref(code))
        kernel.CloseHandle(handle)
        return bool(ok) and code.value == 259  # STILL_ACTIVE
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def _create_exclusive(path: Path) -> int | None:
    try:
        return os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    except (FileExistsError, PermissionError):  # Windows answers PermissionError while a just-deleted file is closing
        return None


class Lock:
    """One run per plan. The file names the process (and a nonce) that holds it and is touched while it works, so a crash frees it at once."""

    def __init__(self, plan_id: str) -> None:
        self.path = _file(plan_id, "lock")
        self.nonce = B.secrets.token_hex(8)

    def beat(self) -> None:
        try:
            os.utime(self.path)
        except OSError:
            pass

    @staticmethod
    def holder(plan_id: str) -> int | None:
        """The pid of a live run for this plan, or None."""
        lock = Lock(plan_id)
        stale, raw = lock._judge()
        if stale is None or stale:
            return None
        pid = json.loads(raw).get("pid") if raw.startswith("{") else None
        return pid if type(pid) is int else None

    def _judge(self) -> tuple[bool | None, str]:
        """(is it stale, the text judged). None when the lock went away while we looked. The text is the identity of what was judged."""
        try:
            age = time.time() - self.path.stat().st_mtime
            raw = self.path.read_text(encoding="utf-8")
        except OSError:
            return None, ""
        try:
            pid = json.loads(raw).get("pid")
        except (ValueError, AttributeError):
            pid = None
        if type(pid) is int:
            return age > LOCK_STALE_SECONDS or not pid_alive(pid), raw
        return age > 30, raw  # created, but its owner never wrote a pid

    def _take(self, judged: str) -> bool:
        """Remove the stale lock that was judged, and only that one. One contender at a time holds the takeover marker, and it looks again
        under the marker: a lock that is no longer the judged text (another run took over meanwhile) is left alone."""
        marker = self.path.with_name(self.path.name + ".takeover")
        fd = _create_exclusive(marker)
        if fd is None:
            try:
                if time.time() - marker.stat().st_mtime > 10:
                    marker.unlink(missing_ok=True)  # its holder died inside a few milliseconds
            except OSError:
                pass
            return False
        os.close(fd)
        try:
            stale, raw = self._judge()
            if stale is None:
                return True  # already gone
            if not stale or raw != judged:
                return False
            try:
                self.path.unlink(missing_ok=True)
            except OSError:
                return False  # still open in another process: leave it, the caller reports UNAVAILABLE
            return True
        finally:
            marker.unlink(missing_ok=True)

    def __enter__(self) -> "Lock":
        self.path.parent.mkdir(parents=True, exist_ok=True)
        for _ in range(4):
            fd = _create_exclusive(self.path)
            if fd is not None:
                with os.fdopen(fd, "w") as handle:
                    handle.write(json.dumps({"pid": os.getpid(), "nonce": self.nonce}))
                return self
            stale, raw = self._judge()
            if stale is None:
                continue
            if not stale or not self._take(raw):
                raise Q.Refused("UNAVAILABLE")
        raise Q.Refused("UNAVAILABLE")

    def __exit__(self, *_: object) -> None:
        try:
            if json.loads(self.path.read_text(encoding="utf-8")).get("nonce") != self.nonce:
                return  # not ours any more: leave whoever holds it alone
        except (OSError, ValueError, AttributeError):
            pass
        self.path.unlink(missing_ok=True)


@contextmanager
def journal_guard(plan_id: str) -> Any:
    """A short critical section (milliseconds) around every journal and approval write, so a cancel and a save never overwrite each other."""
    path = _file(plan_id, "journal-guard")
    path.parent.mkdir(parents=True, exist_ok=True)
    deadline = time.monotonic() + 5
    while _create_exclusive_close(path) is False:
        if time.monotonic() > deadline:
            raise Q.Refused("UNAVAILABLE")
        try:
            if time.time() - path.stat().st_mtime > 10:
                path.unlink(missing_ok=True)  # a holder that died inside its few milliseconds
                continue
        except OSError:
            pass
        time.sleep(0.01)
    try:
        yield
    finally:
        path.unlink(missing_ok=True)


def _create_exclusive_close(path: Path) -> bool:
    fd = _create_exclusive(path)
    if fd is None:
        return False
    os.close(fd)
    return True


def update_journal(plan_id: str, fields: dict[str, Any] | None = None, rows: dict[str, Any] | None = None) -> dict[str, Any]:
    """Merge into the journal on disk. `cancelled` is terminal: a later `running`, `paused`, `stopped` or `done` never replaces it."""
    with journal_guard(plan_id):
        disk = read_record(plan_id, "journal", JOURNAL_SCHEMA)
        if disk is None:
            raise Q.Refused("NOT_APPROVED")
        if rows:
            disk["items"].update(rows)
        if fields and disk["state"] != "cancelled":
            disk.update(fields)
        write_record(plan_id, "journal", disk)
        return disk


def save_approval(plan_id: str, approval: dict[str, Any], consumed: bool) -> None:
    """Write the approval; a consumed one (a cancel, an end) is never made usable again."""
    with journal_guard(plan_id):
        disk = read_record(plan_id, "approval", Q.SCHEMA_APPROVAL)
        approval["consumed"] = bool(consumed or (disk is not None and disk["consumed"]))
        write_record(plan_id, "approval", approval)


class Cancelled(Exception):
    """The person cancelled while a file was being read or sent."""


class Watch:
    """Looks for a cancel, with no time throttle: `check()` costs one stat of the journal file and reads it only when it changed since the last look;
    `check(True)` always reads it. It is called before each file, before the capability request, right before the PUT and before every read of
    the file being sent. It also keeps the lock alive."""

    def __init__(self, plan_id: str, lock: Lock) -> None:
        self.plan_id, self.lock, self.seen, self.beaten, self.looks = plan_id, lock, None, 0.0, 0

    def check(self, force: bool = False) -> None:
        now = time.monotonic()
        if now - self.beaten > BEAT_SECONDS:
            self.beaten = now
            self.lock.beat()
        try:
            stat = _file(self.plan_id, "journal").stat()
            stamp: tuple[int, ...] | None = (stat.st_mtime_ns, stat.st_ctime_ns, stat.st_size, stat.st_ino)
        except OSError:
            stamp = None
        self.looks += 1
        if not force and stamp is not None and stamp == self.seen and self.looks % REREAD_EVERY:
            return
        journal = read_record(self.plan_id, "journal", JOURNAL_SCHEMA)
        self.seen = stamp
        if journal is not None and journal["state"] == "cancelled":
            raise Cancelled()


class _WatchedFile:
    def __init__(self, handle: Any, watch: Watch) -> None:
        self.handle, self.watch, self.sent = handle, watch, 0
        self.total = os.fstat(handle.fileno()).st_size

    def read(self, size: int | None = -1) -> bytes:
        if self.sent < self.total:  # once every declared byte is with the transport, the end-of-file read is not a place to cancel: the file is stored
            self.watch.check()
        data = self.handle.read(CHUNK_BYTES if size is None or size < 0 else min(size, CHUNK_BYTES))
        self.sent += len(data)
        return data

    def __enter__(self) -> "_WatchedFile":
        return self

    def __exit__(self, *_: object) -> None:
        self.handle.close()

    def close(self) -> None:
        self.handle.close()


class WatchedPath(type(Path())):  # type: ignore[misc]
    """The sealed copy, opened for upload through a reader that looks for a cancel between chunks (the agent's PUT reads it block by block)."""
    watch: Watch | None = None

    def open(self, mode: str = "r", *args: Any, **kwargs: Any) -> Any:
        handle = Path.open(self, mode, *args, **kwargs)
        return _WatchedFile(handle, self.watch) if self.watch is not None and mode == "rb" else handle


# --------------------------------------------------------------------------- quote


def build(plan_id: str, order: str = "folder_order", base_url: str | None = None, now: int | None = None) -> dict[str, Any]:
    """Quote the plan's cloud-eligible files with neutral names. Advisory: it reserves nothing. Returns the saved issued record."""
    agent = B.load_agent()
    plan, settings = B._plan_for_use(plan_id)
    if settings["routePolicy"] != "cloud_allowed":
        raise B.BridgeError("ROUTE_POLICY_LOCAL_ONLY")
    items, left_out = Q.eligible(plan, settings, agent)
    sent = sent_keys(plan_id)
    chosen = [i for i in items if Q.file_key(i, agent) not in sent]
    left_out["already_sent"] = len(items) - len(chosen)
    if not chosen:
        raise Q.Refused("NOTHING_TO_SEND")
    if len(chosen) > Q.MAX_FILES:
        raise Q.Refused("PLAN_TOO_LARGE")
    entries = Q.manifest_for(chosen, agent)
    digest = agent.intake_manifest_digest(entries)
    try:
        server = agent.verify_quote({"manifest": entries, "clientManifestDigest": digest}, client(agent, base_url).quote({"clientManifestDigest": digest, "files": entries}))
    except agent.AgentError as error:
        raise Q.Refused(refusal_code(error, agent)) from None
    record = Q.issue(plan_id, B.plan_digest(plan, settings["routePolicy"]), entries, chosen, digest, server, int(time.time() if now is None else now))
    record["leftOut"] = dict(sorted(left_out.items()))
    record["order"] = order
    write_record(plan_id, "quote", record)
    return record


# --------------------------------------------------------------------------- typed approval (a person, in a terminal)


def approve(plan_id: str, order: str, ask: Callable[[str], str], say: Callable[[str], None], base_url: str | None = None) -> dict[str, Any]:
    """Show a fresh quote, take the typed ceiling and the route agreements, write the approval. The caller has checked for a real terminal."""
    prior = read_record(plan_id, "quote", Q.SCHEMA_QUOTE)
    record = build(plan_id, order, base_url)
    if prior is not None and (prior["pricingFingerprint"], prior["totals"], prior["manifestDigest"]) != (record["pricingFingerprint"], record["totals"], record["manifestDigest"]):
        say("The quote changed since the assistant showed it. Review it below, then run this command again to approve.")
        for label, value in Q.figures(record):
            say(f"  {label}: {value}")
        raise Q.Refused("INTAKE_PRICE_STALE")
    for key in Q.QUOTE_SENTENCES:
        say(Q.SENTENCES[key])
    say("")
    say("Quoted (every file that could go, before your credit ceiling):")
    for label, value in Q.figures(record):
        say(f"  {label}: {value}")
    say("")
    say(Q.APPROVAL_NOTE)
    try:
        ceiling = Q.parse_ceiling(ask(f"Type the most credits you accept ({record['totals']['maximumCredits']:,} covers everything quoted): "))
        covered, held = Q.cover(record["files"], order, ceiling)
        if not covered:
            raise Q.Refused("ENVELOPE_EXCEEDED")
        routes = Q.routes_in(covered)
        consents: dict[str, Any] = {"textVersion": Q.CONSENT_TEXT_VERSION, "cloud_native": False, "cloud_ocr": False, "local_only_items": False}
        for route in routes:
            say("")
            for sentence in Q.consent_sentences([route])[:3]:
                say(sentence)
            if ask('Type "yes" to agree to this route: ').strip().lower() != "yes":
                raise Q.Refused("CONSENT_ROUTE_MISSING")
            consents[Q.ROUTE_KEY[route]] = True
        say("")
        for sentence in Q.consent_sentences(routes)[-len(Q.CLOUD_SENTENCES):]:
            say(sentence)
        for key in ("ROUTE_CONSENT.approve.sends", "ROUTE_CONSENT.approve.stays", "ROUTE_CONSENT.approve.stop"):
            say(Q.SENTENCES[key])
        say("If you approve, exactly this is sent:")
        for label, value in Q.figures(record, covered):
            say(f"  {label}: {value}")
        say(f"Left out of this approval: {len(held):,} quoted file(s) above your credit ceiling." + "".join(f" {n:,} file(s) not quoted: {Q.LEFT_OUT_WHY[k]}" for k, n in record["leftOut"].items() if n and k in Q.LEFT_OUT_WHY and k != "already_sent"))
        if ask('Type "approve" to send the covered files: ').strip().lower() != "approve":
            raise Q.Refused("NOT_APPROVED")
    except (EOFError, KeyboardInterrupt):
        raise Q.Refused("NOT_APPROVED") from None
    now = int(time.time())
    approval = {"schema": Q.SCHEMA_APPROVAL, "planId": plan_id, "planDigest": record["planDigest"], "attemptKey": ATTEMPT_PREFIX + B.secrets.token_hex(16),
                "manifestDigest": record["manifestDigest"], "pricingFingerprint": record["pricingFingerprint"], "issuedAt": record["issuedAt"],
                "approvedAt": now, "validUntil": now + Q.APPROVAL_VALID_SECONDS, "order": order, "ceilingCredits": ceiling,
                "covered": [f["fileKey"] for f in covered], "held": [f["fileKey"] for f in held],
                "coveredMaximumCredits": sum(f["maximumCredits"] for f in covered), "consents": consents,
                "namesShared": B.load_settings()["shareWithAgent"] != "aggregates", "consumed": False}
    Q.verify(record, approval, record["planDigest"], record["pricingFingerprint"], approval["coveredMaximumCredits"], now)
    write_record(plan_id, "approval", approval)
    write_record(plan_id, "journal", {"schema": JOURNAL_SCHEMA, "planId": plan_id, "attemptKey": approval["attemptKey"], "state": "approved", "mode": None, "pausedFor": None, "items": {}})
    return approval


def cancel(plan_id: str) -> dict[str, Any]:
    """The person cancels the rest. The journal is read back, so the answer is what is on disk: a run in flight sees it before its next file
    and before its next chunk. Files already sent stay sent; a finished or ended approval is left as it was."""
    with journal_guard(plan_id):
        approval = read_record(plan_id, "approval", Q.SCHEMA_APPROVAL)
        journal = read_record(plan_id, "journal", JOURNAL_SCHEMA)
        if approval is None or journal is None:
            return {"result": "no_approval"}
        was, approval_written = journal["state"], True
        if was not in ("done", "cancelled", "stopped", "needs_allowance"):
            journal["state"] = "cancelled"
            write_record(plan_id, "journal", journal)
        if was in ("cancelled", *LIVE_STATES) and not approval["consumed"]:  # also finishes a cancel whose approval write failed the first time
            approval["consumed"] = True
            try:
                write_record(plan_id, "approval", approval)
            except Q.Refused:
                approval_written = False  # the journal says cancelled, which is what stops a run; the approval record could not be updated
        journal = read_record(plan_id, "journal", JOURNAL_SCHEMA) or journal
    live = Lock.holder(plan_id)
    result = {"done": "already_done", "cancelled": "already_cancelled", "stopped": "already_ended", "needs_allowance": "already_ended"}.get(was, "cancelled")
    return {"result": result, "running": live is not None, "approvalUpdated": approval_written, **counts(journal, approval)}


def wait_runner(plan_id: str, seconds: float) -> bool:
    """After a cancel: whether the run that was live has ended. A run in this very process cannot be waited for."""
    deadline = time.monotonic() + seconds
    while True:
        pid = Lock.holder(plan_id)
        if pid is None:
            return True
        if pid == os.getpid() or time.monotonic() > deadline:
            return False
        time.sleep(0.05)


def sent_names(plan_id: str) -> list[str]:
    """Where the files already sent are on this computer (the person's own terminal shows them; a tool never does)."""
    done = sent_keys(plan_id)
    names: dict[str, str] = {}
    try:
        agent = B.load_agent()
        names = {Q.file_key(i, agent): i["path"] for i in B.load_plan(plan_id)["items"] if i.get("suffix") in agent.MIME_BY_SUFFIX and isinstance(i.get("sha256"), str)}
    except (B.BridgeError, OSError, KeyError, ValueError):
        pass
    return sorted(names.get(key, "(a file no longer in the plan)") for key in done)


# --------------------------------------------------------------------------- upload


class ItemChanged(Exception):
    pass


def seal(agent: Any, held: Any, ignore: tuple[str, ...], item: dict[str, Any], name: str) -> tuple[Path, Callable[[], None]]:
    """A sealed copy of exactly the quoted bytes, read beneath the held root. Anything else is ITEM_CHANGED; nothing was sent."""
    if agent.out_of_scope(item["path"], ignore) is not None:
        raise ItemChanged()  # the exclusion policy (or a new .tavonelignore line) now covers it
    try:
        path, directory = agent.snapshot_mount(held(item["path"]), name, {"sizeBytes": item["bytes"], "contentSha256": item["sha256"]}, agent.FOUNDATION_MAX_SOURCE_BYTES)
    except (agent.AgentError, OSError):
        raise ItemChanged() from None
    return path, directory.cleanup


def display_name(item: dict[str, Any], neutral: str, shared: bool) -> str:
    """The name the stored document carries: the neutral one, unless the person chose to share names (QUOTE_CONSENT.names)."""
    if not shared:
        return neutral
    real = Path(item["path"]).name
    return real if 0 < len(real) <= 255 and not any(ord(c) < 32 or c in '/\\' for c in real) and real.lower().endswith(item["suffix"]) else neutral


def upload_per_file(agent: Any, api: Any, path: Path, entry: dict[str, Any], source_key: str, quoted_max_credits: int, watch: Watch) -> str:
    """The per-file path (INTAKE_APPROVAL_DISABLED), with the one check the agent's version lacks: a hold larger than the quote is released before any byte moves."""
    size = path.stat().st_size
    watch.check(True)  # a cancel typed since the last file: nothing is asked of the server for this one
    status, value = api._exchange("POST", "/api/v1/uploads/capability",
                                  {"originalFilename": entry["originalFilename"], "declaredMimeType": entry["mimeType"], "requestedBytes": size},
                                  {"x-tavonel-source-idempotency-key": source_key})
    if agent.reply_uncertain(status):
        raise agent.RetryableAgentError("upload capability reply was lost")
    if status != 200 or value is None:
        raise agent.refusal("upload capability", agent.response_code(value, status))
    document_id, upload_url, reservation = value.get("documentId"), value.get("uploadUrl"), value.get("computeReservation")
    if (not isinstance(upload_url, str) or not agent.safe_url(upload_url) or not isinstance(document_id, str) or agent.UUID_PATTERN.match(document_id) is None
            or value.get("contentLength") != size or value.get("declaredMimeType") != entry["mimeType"]):
        raise agent.AgentError("upload capability does not match the file")
    held = reservation.get("reservedCredits") if isinstance(reservation, dict) else None
    if type(held) is not int or held > quoted_max_credits:
        api._exchange("POST", "/api/v1/uploads/release", {"documentId": document_id})
        raise agent.ReviewRequiredError("the hold is larger than the quote (INTAKE_PRICE_STALE)")
    try:
        watch.check(True)  # after the capability reply, right before the first byte moves
        refused = api._put(path, upload_url, entry["mimeType"], size)
    except Cancelled:
        api._exchange("POST", "/api/v1/uploads/release", {"documentId": document_id})  # the file was not completed: its hold is given back
        raise
    if refused is not None:
        raise agent.AgentError(f"direct upload returned HTTP {refused}")
    status, value = api._exchange("POST", "/api/v1/uploads/confirm", {"documentId": document_id, "sourceSha256": entry["contentSha256"]})
    result = value.get("result") if value is not None else None
    if status == 200 and isinstance(result, dict) and value.get("code") == "UPLOAD_CONFIRMED" and result.get("status") == "confirmed" and result.get("documentId") == document_id:
        return document_id
    if status == 200 or agent.reply_uncertain(status):
        raise agent.RetryableAgentError("upload confirmation reply was lost")
    raise agent.refusal("upload confirmation", agent.response_code(value, status))


def counts(journal: dict[str, Any], approval: dict[str, Any] | None) -> dict[str, Any]:
    rows = journal["items"]
    covered = set(approval["covered"]) if approval else set(rows)
    sent = {k for k, r in rows.items() if r["phase"] == "confirmed"} | (covered & set(sent_keys(journal["planId"])))  # a file confirmed a moment ago may not be in the journal yet
    over = {k for k, r in rows.items() if r["phase"] in ("changed", "refused")} - sent
    return {"state": journal["state"], "covered": len(covered), "uploaded": len(sent), "changedSinceScan": sum(1 for k in over if rows[k]["phase"] == "changed"),
            "refused": sum(1 for k in over if rows[k]["phase"] == "refused"), "notSentYet": len(covered) - len(sent) - len(over),
            "pausedFor": journal.get("pausedFor"), "transport": journal.get("mode")}


def run(plan_id: str, base_url: str | None = None, now: int | None = None) -> dict[str, Any]:
    """Send the covered files of a typed approval. Idempotent: a finished run answers from its journal and reserves nothing again."""
    agent = B.load_agent()
    plan, settings = B._plan_for_use(plan_id)
    approval = read_record(plan_id, "approval", Q.SCHEMA_APPROVAL)
    record = read_record(plan_id, "quote", Q.SCHEMA_QUOTE)
    journal = read_record(plan_id, "journal", JOURNAL_SCHEMA)
    if approval is None or record is None or journal is None or journal["attemptKey"] != approval["attemptKey"]:
        raise Q.Refused("NOT_APPROVED")
    if journal["state"] == "cancelled":
        raise Q.Refused("NOT_APPROVED")
    if journal["state"] in ("done", "needs_allowance", "stopped"):
        return counts(journal, approval)
    now = int(time.time() if now is None else now)
    if settings["routePolicy"] != "cloud_allowed":
        raise B.BridgeError("ROUTE_POLICY_LOCAL_ONLY")
    # Local checks first, before any request: the plan is the one that was approved, and the approval has not run out.
    if B.plan_digest(plan, settings["routePolicy"]) != approval["planDigest"]:
        raise Q.Refused("PROPOSAL_PREVIEW_CHANGED")
    if now >= approval["validUntil"]:
        raise Q.Refused("PLAN_APPROVAL_EXPIRED")
    items, _ = Q.eligible(plan, settings, agent)
    by_key = {Q.file_key(i, agent): i for i in items}
    # Plan digest, price, consent, ceiling and window, against a fresh server quote of exactly the covered set.
    if any(key not in by_key for key in approval["covered"]):
        raise Q.Refused("PROPOSAL_PREVIEW_CHANGED")  # a covered file is no longer selected, routed or the same bytes
    entries = Q.manifest_for([by_key[key] for key in approval["covered"]], agent)
    api = client(agent, base_url)
    digest = agent.intake_manifest_digest(entries)
    try:
        fresh = agent.verify_quote({"manifest": entries, "clientManifestDigest": digest}, api.quote({"clientManifestDigest": digest, "files": entries}))
    except agent.AgentError as error:
        raise Q.Refused(refusal_code(error, agent)) from None
    Q.verify(record, approval, B.plan_digest(plan, settings["routePolicy"]), fresh["pricingFingerprint"], fresh["quote"]["maximumCredits"], now)
    fresh_by_key = {f["fileKey"]: f for f in fresh["files"]}

    with Lock(plan_id) as lock:
        journal = read_record(plan_id, "journal", JOURNAL_SCHEMA) or journal
        if journal["state"] == "cancelled":
            raise Q.Refused("NOT_APPROVED")
        rows = dict(journal["items"])
        watch = Watch(plan_id, lock)
        root = next((r for r in B.load_roots() if r["rootId"] == plan["rootId"]), None)
        if root is None:
            raise B.BridgeError("ROOT_NOT_APPROVED")

        def save(**fields: Any) -> None:
            nonlocal journal
            journal = update_journal(plan_id, fields, rows)  # merged with what is on disk: a cancel is never overwritten

        save(state="running")
        pending = [e for e in entries if rows.get(e["fileKey"], {}).get("phase") not in ("confirmed", "changed", "refused")]
        approved: dict[str, Any] | None = None
        if journal["mode"] != "per_file" and pending:
            body = {"attemptKey": approval["attemptKey"], "clientManifestDigest": digest, "pricingFingerprint": fresh["pricingFingerprint"],
                    "aggregateMaximumCredits": fresh["quote"]["maximumCredits"], "files": entries}
            try:
                approved = api.read_approval(approval["attemptKey"]) if journal["mode"] == "approval" else None
                approved = approved or api.create_approval(body)  # a resumed attempt reads its committed state first, never guesses
                intake = {"quote": fresh, "attemptKey": approval["attemptKey"], "clientManifestDigest": digest, "manifest": entries, "approval": None,
                          "members": {e["fileKey"]: {} for e in entries}}
                held_rows = agent.verify_approval(intake, approved, approval["ceilingCredits"])
                save(mode="approval")
            except agent.ApprovalDisabled:
                save(mode="per_file")
            except agent.AgentError as error:
                code = refusal_code(error, agent)
                save(state="stopped" if code != "NETWORK_UNAVAILABLE" else "paused", pausedFor=code)
                save_approval(plan_id, approval, code != "NETWORK_UNAVAILABLE")
                return counts(journal, approval)
        try:
            with agent._anchored_root(Path(root["path"])) as held:
                ignore = agent._root_ignore(held)
                for entry in entries:
                    key = entry["fileKey"]
                    if rows.get(key, {}).get("phase") in ("confirmed", "changed", "refused"):
                        continue
                    watch.check(True)  # before each file: the journal on disk, not the copy in memory
                    item = by_key[key]
                    try:
                        source, cleanup = seal(agent, held, ignore, item, entry["originalFilename"])
                    except ItemChanged:
                        rows[key] = {"phase": "changed", "code": "ITEM_CHANGED"}
                        save()
                        continue
                    watched = WatchedPath(source)
                    watched.watch = watch
                    shown = {**entry, "originalFilename": display_name(item, entry["originalFilename"], bool(approval["namesShared"]))}
                    try:
                        if journal["mode"] == "approval":
                            watch.check(True)
                            doc = api.upload(watched, {**shown, "documentId": held_rows[key]["documentId"], "approvedMaximumCredits": held_rows[key]["approvedMaximumCredits"]},
                                             {"attemptKey": approval["attemptKey"], "scopeDigest": approved["scopeDigest"], "pricingFingerprint": approved["pricingFingerprint"]})
                        else:
                            source_key = agent.sha256("\x1f".join(("tavonel-bridge-lite-v1", approval["attemptKey"], key)))
                            doc = upload_per_file(agent, api, watched, shown, source_key, fresh_by_key[key]["maximumCredits"], watch)
                    except (agent.AgentError, OSError) as error:
                        code = refusal_code(error, agent)
                        if code == "NEEDS_ALLOWANCE":
                            save(state="needs_allowance", pausedFor=code)
                            save_approval(plan_id, approval, True)
                            return counts(journal, approval)
                        if code == "NETWORK_UNAVAILABLE":
                            save(state="paused", pausedFor=code)  # the same approval resumes; the same keys reach the same documents
                            return counts(journal, approval)
                        rows[key] = {"phase": "refused", "code": code}
                        save()
                        if journal["mode"] == "approval" or isinstance(error, agent.ReviewRequiredError):
                            save(state="stopped", pausedFor=code)  # a failed member cancels a whole-set approval
                            save_approval(plan_id, approval, True)
                            return counts(journal, approval)
                        continue
                    finally:
                        cleanup()
                    rows[key] = {"phase": "confirmed", "code": None}
                    mark_sent(plan_id, key, doc)
                    save()
        except Cancelled:
            save()  # nothing to add: the journal already says cancelled; this reads it back
            return counts(journal, approval)
        except agent.AgentError:
            save(state="paused", pausedFor="UNAVAILABLE")
            return counts(journal, approval)
        save(state="done", pausedFor=None)
        save_approval(plan_id, approval, True)
        return counts(journal, approval)


def status(plan_id: str) -> dict[str, Any]:
    approval = read_record(plan_id, "approval", Q.SCHEMA_APPROVAL)
    journal = read_record(plan_id, "journal", JOURNAL_SCHEMA)
    quote = read_record(plan_id, "quote", Q.SCHEMA_QUOTE)
    transfer = counts(journal, approval) if journal else None
    if transfer is not None:
        done = sent_keys(plan_id)
        transfer["bytesSent"] = sum(f["bytes"] for f in (quote or {}).get("files", []) if f["fileKey"] in done)
    return {"loggedIn": read_key() is not None, "quoted": quote is not None, "approved": bool(approval and not approval["consumed"]), "transfer": transfer}
