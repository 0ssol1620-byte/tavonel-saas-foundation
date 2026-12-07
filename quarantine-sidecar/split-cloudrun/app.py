"""tavonel-split: inspect a staged PDF and write one page range of it as a compliant part.

WO-LI-2 phase A skeleton. Nothing here is deployed, called or wired to a customer path, and the
product flag TAVONEL_LARGE_INTAKE_SPLIT still reports "unavailable" (lib/large-intake/flags.ts).

Two operations, each a small signed JSON request that names presigned object URLs and nothing else:

    POST /v1/inspect     {"op":"inspect","source_url":...,"claimed_sha256":hex|null}
    POST /v1/split-part  {"op":"part","source_url":...,"part_put_url":...,"source_sha256":hex,
                          "first0":int,"end0":int,"stage":"0"|"1"}

The service holds no storage credential and no tool: it GETs one URL and PUTs to one URL, both on a
host the operator allow-listed (TAVONEL_SPLIT_ALLOWED_HOST_SUFFIXES), without following a redirect.
All parsing of attacker bytes happens in a watched child (runner.py -> split_core.py). Every refusal
is `{"ok": false, "code": <split_limits.REFUSAL_CODES>}`; the caller retries only the operational
codes (split_limits.OPERATIONAL_CODES).
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import ipaddress
import json
import os
import re
import tempfile
from collections.abc import Mapping
from datetime import UTC, datetime
from pathlib import Path
from threading import Lock
from time import monotonic
from typing import Final, Protocol
from urllib.parse import urlsplit

import httpx
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse
from starlette.concurrency import run_in_threadpool
from starlette.types import ASGIApp

import runner
from request_boundary import SplitRequestBoundary
from split_limits import (
    MAX_SOURCE_BYTES,
    OPERATIONAL_CODES,
    REQUEST_BODY_MAX_BYTES,
    REQUEST_RECEIVE_TIMEOUT_SECONDS,
    SIGNATURE_TTL_SECONDS,
    STAGE_PART_LIMITS,
)

APP_NAME: Final = "tavonel-split"
HMAC_ENV: Final = "TAVONEL_SPLIT_HMAC"
HOSTS_ENV: Final = "TAVONEL_SPLIT_ALLOWED_HOST_SUFFIXES"
REQUEST_ID: Final = re.compile(r"^[A-Za-z0-9_-]{16,160}$")
SIGNATURE: Final = re.compile(r"^[A-Za-z0-9_-]{43}$")
SHA256_HEX: Final = re.compile(r"^[a-f0-9]{64}$")
DNS_NAME: Final = re.compile(r"^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$")
MAX_URL_LENGTH: Final = 4096
INSPECT_KEYS: Final = frozenset({"op", "source_url", "claimed_sha256"})
PART_KEYS: Final = frozenset({"op", "source_url", "part_put_url", "source_sha256", "first0", "end0", "stage"})


class TransferFailed(Exception):
    """The object store did not answer as asked. Operational: the caller may retry."""


class TransferTooLarge(Exception):
    """The source is larger than MAX_SOURCE_BYTES. Semantic: a refusal."""


class Transfer(Protocol):
    def fetch(self, url: str, dest: Path, max_bytes: int) -> None: ...
    def put(self, url: str, source: Path) -> None: ...


class HttpxTransfer:
    """GET and PUT to a presigned URL. No redirect is followed, no proxy or netrc is read."""

    def __init__(self, transport: httpx.BaseTransport | None = None) -> None:
        self._transport = transport

    def _client(self) -> httpx.Client:
        return httpx.Client(follow_redirects=False, trust_env=False, transport=self._transport,
                            timeout=httpx.Timeout(30.0, read=120.0))

    def fetch(self, url: str, dest: Path, max_bytes: int) -> None:
        try:
            with self._client() as client, client.stream("GET", url) as response:
                if response.status_code != 200:
                    raise TransferFailed
                declared = response.headers.get("content-length")
                if declared is not None and declared.isdigit() and int(declared) > max_bytes:
                    raise TransferTooLarge
                total = 0
                with dest.open("wb") as out:
                    for chunk in response.iter_bytes(1024 * 1024):
                        total += len(chunk)
                        if total > max_bytes:
                            raise TransferTooLarge
                        out.write(chunk)
        except (httpx.HTTPError, httpx.InvalidURL, OSError, ValueError) as exc:  # ValueError covers UnicodeError (a host httpx cannot encode)
            raise TransferFailed from exc

    def put(self, url: str, source: Path) -> None:
        # A part is at most the stage's part limit (<= 25 MiB), so it is sent from memory with a length.
        try:
            with self._client() as client:
                response = client.put(url, content=source.read_bytes())
        except (httpx.HTTPError, httpx.InvalidURL, OSError, ValueError) as exc:  # ValueError covers UnicodeError (a host httpx cannot encode)
            raise TransferFailed from exc
        if response.status_code not in (200, 201, 204):
            raise TransferFailed


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def body_signature(secret: str, timestamp: str, request_id: str, body: bytes) -> str:
    message = f"{timestamp}.{request_id}.{hashlib.sha256(body).hexdigest()}".encode()
    raw = hmac.new(secret.encode(), message, hashlib.sha256).digest()
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


class ReplayGuard:
    """Process-local nonce memory for the signature window. A restart resets it; that is a stated
    limit (the CDR's README says the same), not durable replay protection."""

    def __init__(self) -> None:
        self._lock = Lock()
        self._expires: dict[str, float] = {}

    def claim(self, request_id: str, valid_for: float) -> None:
        now = monotonic()
        with self._lock:
            for nonce, expires in tuple(self._expires.items()):
                if expires <= now:
                    del self._expires[nonce]
            if request_id in self._expires:
                raise HTTPException(409, "REQUEST_REPLAYED")
            self._expires[request_id] = now + valid_for


def allowed_suffixes(env: Mapping[str, str]) -> tuple[str, ...]:
    raw = env.get(HOSTS_ENV, "")
    suffixes = tuple(part.strip().lower() for part in raw.split(",") if part.strip())
    return suffixes if suffixes and all(s.startswith(".") and len(s) > 3 for s in suffixes) else ()


def validate_url(value: object, suffixes: tuple[str, ...]) -> str:
    """https, a host on the allow-list, no credentials, no fragment, no IP literal, no odd port."""
    if not isinstance(value, str) or not value or len(value) > MAX_URL_LENGTH or re.search(r"[\s\x00-\x1f\x7f]", value):
        raise HTTPException(400, "REQUEST_URL_NOT_ALLOWED")
    try:
        parts = urlsplit(value)
        port = parts.port
    except ValueError as exc:
        raise HTTPException(400, "REQUEST_URL_NOT_ALLOWED") from exc
    host = (parts.hostname or "").lower()
    if not DNS_NAME.fullmatch(host):  # plain LDH labels of 1-63 characters: nothing httpx cannot encode, nothing odd
        raise HTTPException(400, "REQUEST_URL_NOT_ALLOWED")
    try:
        ipaddress.ip_address(host)
        literal = True
    except ValueError:
        literal = False
    if (parts.scheme != "https" or parts.username is not None or parts.password is not None or parts.fragment
            or literal or port not in (None, 443) or not suffixes or not host.endswith(suffixes)):
        raise HTTPException(400, "REQUEST_URL_NOT_ALLOWED")
    return value


def _integer(value: object) -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        raise HTTPException(400, "RANGE_INVALID")
    return value


def parse_request(path: str, body: bytes, suffixes: tuple[str, ...]) -> dict[str, object]:
    try:
        data = json.loads(body.decode("utf-8"))
    except (UnicodeDecodeError, ValueError, RecursionError) as exc:  # RecursionError: 4,000 nested "[" fit the body cap
        raise HTTPException(400, "REQUEST_NOT_JSON") from exc
    if not isinstance(data, dict):
        raise HTTPException(400, "REQUEST_NOT_JSON")
    if path == "/v1/inspect":
        if data.get("op") != "inspect" or set(data) != INSPECT_KEYS:
            raise HTTPException(400, "REQUEST_SHAPE_INVALID")
        claimed = data["claimed_sha256"]
        if claimed is not None and not (isinstance(claimed, str) and SHA256_HEX.fullmatch(claimed)):
            raise HTTPException(400, "REQUEST_SHAPE_INVALID")
        return {"source_url": validate_url(data["source_url"], suffixes), "claimed_sha256": claimed}
    if data.get("op") != "part" or set(data) != PART_KEYS:
        raise HTTPException(400, "REQUEST_SHAPE_INVALID")
    digest = data["source_sha256"]
    stage = data["stage"]
    # isinstance first: `[] in dict` is an unhashable TypeError, an unnamed 500 for a signed request.
    if not (isinstance(digest, str) and SHA256_HEX.fullmatch(digest)) or not isinstance(stage, str) or stage not in STAGE_PART_LIMITS:
        raise HTTPException(400, "REQUEST_SHAPE_INVALID")
    source_url = validate_url(data["source_url"], suffixes)
    put_url = validate_url(data["part_put_url"], suffixes)
    if source_url == put_url:
        raise HTTPException(400, "REQUEST_URL_NOT_ALLOWED")
    return {"source_url": source_url, "part_put_url": put_url, "source_sha256": digest,
            "first0": _integer(data["first0"]), "end0": _integer(data["end0"]), "stage": stage}


def _answer(result: Mapping[str, object]) -> JSONResponse:
    status = 200 if result.get("ok") is True else 503 if result.get("code") in OPERATIONAL_CODES else 422
    return JSONResponse(dict(result), status_code=status, headers={"cache-control": "no-store"})


def create_app(transfer: Transfer | None = None, env: Mapping[str, str] | None = None) -> ASGIApp:
    environment = os.environ if env is None else env
    suffixes = allowed_suffixes(environment)
    secret = environment.get(HMAC_ENV, "").strip()
    qualified = len(secret) >= 32 and bool(suffixes)
    guard = ReplayGuard()
    mover: Transfer = transfer or HttpxTransfer()

    def authenticate(timestamp: str | None, request_id: str | None, signature: str | None, body: bytes) -> None:
        if not qualified:
            raise HTTPException(503, "SPLIT_UNAVAILABLE")
        if (not timestamp or not request_id or not signature or not REQUEST_ID.fullmatch(request_id)
                or not SIGNATURE.fullmatch(signature)):
            raise HTTPException(401, "REQUEST_AUTH_INVALID")
        try:
            parsed = datetime.fromisoformat(timestamp.replace("Z", "+00:00"))
        except ValueError as exc:
            raise HTTPException(401, "REQUEST_AUTH_INVALID") from exc
        if parsed.tzinfo is None:
            raise HTTPException(401, "REQUEST_AUTH_INVALID")
        age = (datetime.now(UTC) - parsed).total_seconds()
        if not -SIGNATURE_TTL_SECONDS <= age < SIGNATURE_TTL_SECONDS:
            raise HTTPException(401, "REQUEST_EXPIRED")
        if not hmac.compare_digest(body_signature(secret, timestamp, request_id, body), signature):
            raise HTTPException(401, "REQUEST_AUTH_INVALID")
        guard.claim(request_id, SIGNATURE_TTL_SECONDS - age)

    app = FastAPI(title=APP_NAME, docs_url=None, redoc_url=None, openapi_url=None)

    @app.exception_handler(HTTPException)
    async def refusal(_: Request, exc: HTTPException) -> JSONResponse:
        return JSONResponse({"ok": False, "code": exc.detail}, status_code=exc.status_code,
                            headers={"cache-control": "no-store"})

    @app.get("/health")
    def health() -> JSONResponse:
        ok = qualified
        return JSONResponse({"ok": ok, "service": APP_NAME}, status_code=200 if ok else 503,
                            headers={"cache-control": "no-store"})

    def fetch_source(url: str, directory: Path) -> tuple[Path | None, dict[str, object] | None]:
        source = directory / "source.pdf"
        try:
            mover.fetch(url, source, MAX_SOURCE_BYTES)
        except TransferTooLarge:
            return None, {"ok": False, "code": "SOURCE_TOO_LARGE"}
        except TransferFailed:
            return None, {"ok": False, "code": "TRANSFER_FAILED"}
        return source, None

    def do_inspect(arguments: dict[str, object]) -> dict[str, object]:
        with tempfile.TemporaryDirectory(prefix="split-") as work:
            source, refusal_ = fetch_source(str(arguments["source_url"]), Path(work))
            if refusal_ is not None or source is None:
                return refusal_ or {"ok": False, "code": "TRANSFER_FAILED"}
            claimed = arguments["claimed_sha256"]
            return runner.inspect_source(source, str(claimed) if claimed else None)

    def do_part(arguments: dict[str, object]) -> dict[str, object]:
        with tempfile.TemporaryDirectory(prefix="split-") as work:
            directory = Path(work)
            source, refusal_ = fetch_source(str(arguments["source_url"]), directory)
            if refusal_ is not None or source is None:
                return refusal_ or {"ok": False, "code": "TRANSFER_FAILED"}
            # The bytes fetched must be the bytes the plan was made from: an object swapped after
            # inspect is a different document.
            if _sha256_file(source) != arguments["source_sha256"]:
                return {"ok": False, "code": "SOURCE_SHA256_MISMATCH"}
            part = directory / "part.pdf"
            result = runner.split_part(source, part, int(str(arguments["first0"])), int(str(arguments["end0"])),
                                       str(arguments["stage"]))
            if result.get("ok") is not True:
                return result
            try:
                mover.put(str(arguments["part_put_url"]), part)
            except TransferFailed:
                return {"ok": False, "code": "TRANSFER_FAILED"}
            return result

    @app.post("/v1/inspect")
    async def inspect(request: Request) -> JSONResponse:
        arguments = parse_request("/v1/inspect", await request.body(), suffixes)
        return _answer(await run_in_threadpool(do_inspect, arguments))

    @app.post("/v1/split-part")
    async def split_part(request: Request) -> JSONResponse:
        arguments = parse_request("/v1/split-part", await request.body(), suffixes)
        return _answer(await run_in_threadpool(do_part, arguments))

    return SplitRequestBoundary(
        app, authenticate=authenticate, max_body_bytes=REQUEST_BODY_MAX_BYTES,
        receive_timeout_seconds=REQUEST_RECEIVE_TIMEOUT_SECONDS,
    )


app = create_app()
