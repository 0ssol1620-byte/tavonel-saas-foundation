"""Bound and authenticate a split request before any route code runs.

The CDR's boundary (cdr-cloudrun/request_boundary.py) guards a multipart upload of source bytes. This
service receives no source bytes at all: a request is a small JSON object that names two presigned
object URLs, so the boundary is simpler and stricter. It has no parser beyond reading at most
`max_body_bytes` under a deadline, it checks the signature over the exact bytes it read, and it only
then hands those bytes to the app. Nothing is logged.
"""
from __future__ import annotations

import asyncio
from collections.abc import Callable
from time import monotonic

from fastapi import HTTPException
from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Message, Receive, Scope, Send

AUTHENTICATED_PATHS = frozenset({"/v1/inspect", "/v1/split-part"})
AUTH_HEADERS = (b"x-tavonel-split-timestamp", b"x-tavonel-split-request-id", b"x-tavonel-split-signature")
# (timestamp, request_id, signature, exact body bytes) -> None, or raises HTTPException.
Authenticate = Callable[[str | None, str | None, str | None, bytes], None]


class SplitRequestBoundary:
    def __init__(self, app: ASGIApp, *, authenticate: Authenticate, max_body_bytes: int,
                 receive_timeout_seconds: float) -> None:
        if max_body_bytes < 1 or receive_timeout_seconds <= 0:
            raise ValueError("split request budgets must be positive")
        self.app = app
        self.authenticate = authenticate
        self.max_body_bytes = max_body_bytes
        self.receive_timeout_seconds = receive_timeout_seconds

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if (scope["type"] != "http" or scope.get("method") != "POST"
                or scope.get("path", "").rstrip("/") not in AUTHENTICATED_PATHS):
            await self.app(scope, receive, send)
            return
        try:
            body = await self._read_authenticated(scope, receive)
        except HTTPException as exc:
            response = JSONResponse({"ok": False, "code": exc.detail}, status_code=exc.status_code,
                                    headers={"cache-control": "no-store"})
            await response(scope, receive, send)
            return
        if body is None:  # the client went away
            return
        delivered = False

        async def bounded_receive() -> Message:
            nonlocal delivered
            if delivered:
                return await receive()
            delivered = True
            return {"type": "http.request", "body": body, "more_body": False}

        await self.app(scope, bounded_receive, send)

    async def _read_authenticated(self, scope: Scope, receive: Receive) -> bytes | None:
        headers: dict[bytes, bytes] = {}
        guarded = (*AUTH_HEADERS, b"content-length", b"content-type")
        for name, value in scope.get("headers", []):
            name = name.lower()
            if name in guarded:
                if name in headers:
                    raise HTTPException(400, "REQUEST_HEADER_DUPLICATED")
                headers[name] = value
        content_type = headers.get(b"content-type", b"").split(b";", 1)[0].strip().lower()
        if content_type != b"application/json":
            raise HTTPException(415, "REQUEST_NOT_JSON")
        declared = headers.get(b"content-length")
        if declared is not None:
            if not declared.isdigit() or len(declared) > 12:
                raise HTTPException(400, "REQUEST_LENGTH_INVALID")
            if int(declared) > self.max_body_bytes:
                raise HTTPException(413, "REQUEST_TOO_LARGE")
        deadline = monotonic() + self.receive_timeout_seconds
        body = bytearray()
        while True:
            remaining = deadline - monotonic()
            if remaining <= 0:
                raise HTTPException(408, "REQUEST_TIMEOUT")
            try:
                message = await asyncio.wait_for(receive(), remaining)
            except TimeoutError as exc:
                raise HTTPException(408, "REQUEST_TIMEOUT") from exc
            if message["type"] == "http.disconnect":
                return None
            chunk = message.get("body", b"")
            if len(body) + len(chunk) > self.max_body_bytes:
                raise HTTPException(413, "REQUEST_TOO_LARGE")
            body.extend(chunk)
            if not message.get("more_body", False):
                break
        if declared is not None and len(body) != int(declared):
            raise HTTPException(400, "REQUEST_LENGTH_INVALID")
        values = [headers[name].decode("latin-1") if name in headers else None for name in AUTH_HEADERS]
        self.authenticate(values[0], values[1], values[2], bytes(body))
        return bytes(body)
