from __future__ import annotations

import base64
import hashlib
import hmac
import io
import json
import logging
import math
import os
import re
import shutil
import subprocess
import tempfile
import warnings
import zipfile
from collections.abc import Iterator, Mapping
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from threading import Lock
from time import monotonic
from typing import Annotated, Final

import pypdfium2 as pdfium
import pypdfium2.raw as pdfium_c
from fastapi import BackgroundTasks, FastAPI, File, HTTPException, Request, UploadFile
from fastapi.responses import JSONResponse, Response, StreamingResponse
from PIL import Image, UnidentifiedImageError
from request_boundary import AUTHENTICATED_PATHS, CdrRequestBoundary

import native_reader
import table_geometry
import text_layer
import text_source

from malware import (
    MalwareDetectedError,
    MalwareScanError,
    require_scanning_enabled,
    scan_stream,
    scanner_ready,
)

try:
    # Refuse to boot rather than serve a single request with scanning disarmed. This service
    # has no bypass flag: MALWARE_SCAN_REQUIRED may only be "1" (or be unset), and anything
    # else is a configuration error reported here, before uvicorn binds a port.
    require_scanning_enabled()
except MalwareScanError as exc:
    raise RuntimeError(
        "MALWARE_SCAN_REQUIRED must be unset or exactly '1'; this service has no scan bypass"
    ) from exc
# The text-layer flag is read per request, so a flip needs no rebuild; a value it cannot parse
# refuses the boot here, the same way, rather than being read as "off" (or "on") later.
text_layer.text_layer_enabled()
# The native reader's flag is read once, here: off registers nothing (WO-E-TBL-1), and a value it
# cannot parse refuses the boot. On, a broken vendored pin is logged now and named in every read.
NATIVE_READ_ENABLED: Final = native_reader.native_read_enabled()
if NATIVE_READ_ENABLED:
    native_reader.boot_state()
# Native text sources (docs/adr/ADR-native-text-source-anchors.md), read once, at boot: off registers
# nothing, and a value other than 0/1 refuses the boot.
NATIVE_TEXT_ENABLED: Final = text_source.native_text_enabled()

APP_NAME: Final = "tavonel-pdf-raster-cdr"
SIGNATURE_TTL_SECONDS: Final = 300
MAX_INPUT_BYTES: Final = 5 * 1024 * 1024
MAX_OUTPUT_BYTES: Final = 18 * 1024 * 1024
MAX_PAGES: Final = 80
RENDER_SCALE: Final = 1.5
MIN_RENDER_SCALE: Final = 1.0
MAX_RENDER_PIXELS_PER_PAGE: Final = 30_000_000
MAX_RENDER_PIXELS_TOTAL: Final = 80_000_000
MAX_OFFICE_PACKAGE_MEMBERS: Final = 500
MAX_OFFICE_PACKAGE_UNCOMPRESSED_BYTES: Final = 64 * 1024 * 1024
REQUEST_ID: Final = re.compile(r"^[A-Za-z0-9_-]{16,160}$")

# Measurement limits (PROGRAM-2026-11-04 §4.D, D1 stage 1).
#
# MAX_INPUT_BYTES, MAX_PAGES and MAX_OUTPUT_BYTES above are the production limits, the values
# shared/intakeCeiling.ts and nextjs/lib/intake-ceiling-cross-tree.test.ts pin, and they stay
# literals. A Cloud Run revision deployed for measurement -- zero traffic, called directly by the
# operator with measure_limits.py -- may move them with the variables below, never past the
# stage-2 hard maxima, and never silently: a value that is set and is not a whole number in range
# refuses the boot. service.yaml sets none of them, so the production revision runs the literals.
# Raising a production limit is still an edit to the literals, in all three trees at once.
#
# TAVONEL_CDR_RASTER_RANGE_PAGES turns on page-range rasterisation: the document is rendered N
# pages at a time, each range saved before the next is drawn, and the total pixel ceiling applies
# per range rather than per document. Unset, the whole document is one range: the production path.
MEASUREMENT_HARD_MAX_INPUT_BYTES: Final = 50 * 1024 * 1024
MEASUREMENT_HARD_MAX_PAGES: Final = 500
MEASUREMENT_HARD_MAX_OUTPUT_BYTES: Final = 128 * 1024 * 1024
MEASUREMENT_HARD_MAX_RANGE_PAGES: Final = 64

# D1 stage 1 (PROGRAM-2026-11-04 §4.D: "단계 1: 25 MiB / 200쪽"). A second production limit set,
# chosen by TAVONEL_INTAKE_CEILING_STAGE ("0" or unset = the literals above, "1" = these), so the
# rasterizer can be deployed at stage 1 *before* intake admits a stage-1 source -- the other order is
# the accepted-then-dropped failure shared/intakeCeiling.ts exists to prevent. service.yaml deploys
# "0". The bytes and pages are §4.D's; the other two are derived, not measured:
#   output bytes  the stage-0 bound per page (18 MiB / 80) times 200 pages = 45 MiB
#   range pages   the worker's OCR range size (wrangler.jsonc FOUNDATION_OCR_PAGE_RANGE_SIZE = 8),
#                 so one range of bitmaps is in memory at a time (§4.D: memory apart from pages)
# The measurement overrides above still apply on top of either stage, and still say so in /health.
STAGE_1_MAX_INPUT_BYTES: Final = 25 * 1024 * 1024
STAGE_1_MAX_PAGES: Final = 200
STAGE_1_MAX_OUTPUT_BYTES: Final = 45 * 1024 * 1024
STAGE_1_RASTER_RANGE_PAGES: Final = 8
INTAKE_CEILING_STAGE_ENV: Final = "TAVONEL_INTAKE_CEILING_STAGE"

# Stage "1b" (WO-CEILING-2): the bytes-only stage, 25 MiB / 80 pages. It adds no number of its own:
# input bytes are STAGE_1_MAX_INPUT_BYTES, and pages, output bytes and the single render range are
# the stage-0 literals. The output is an image-only PDF re-rendered at RENDER_SCALE, so its size
# follows the rendered page content, not the bytes that came in. 18 MiB is a REFUSAL bound (what the
# GPU reader accepts), not a guarantee, and it is not derived from the input. What can be derived:
# the raster budget (MAX_RENDER_PIXELS_TOTAL, 80,000,000 px) is at most 80,000,000 x 3 bytes =
# 240,000,000 B of RGB, 12.7 times 18 MiB (18,874,368 B), so an 80-page render fits only if Flate
# averages better than 12.7:1 over the whole document; incompressible pages would not (worst case
# about 1:1, i.e. the raw size). A render that exceeds the bound is refused by name, never truncated.
# Whether real 25 MiB image-heavy sources fit is a measurement, not an analysis: gate T2 in
# docs/runbooks/CEILING_STAGE_1B_MEASUREMENT.md is the arbiter. Keeping 18 MiB keeps the reader's
# input bound and the Cloud Run 32 MiB response cap unchanged. Inactive until measured.

# Output byte budget (WO-CEILING-4 design: receipts/WO-CEILING-4/DESIGN.md). INACTIVE unless
# TAVONEL_CDR_OUTPUT_BUDGET=1. Today every page is a lossless Flate RGB bitmap, so the output follows
# pixels x entropy and a photographic 80-page source measured 213 MiB (WO-CEILING-3): refused at the
# 18 MiB handoff bound, or, above Cloud Run's 32 MiB non-streaming response cap, a platform HTTP 500 the
# worker retries to the dead-letter queue. With the budget on, a page keeps today's encoding whenever it
# fits its share of the request's byte budget and otherwise steps down RASTER_LADDER: still an image-only
# PDF rebuilt from pixels, never a truncation. A document that does not fit even at the last rung is
# refused by the same named 422 as before. The budget is the handoff bound the three trees already pin
# (LIMITS.output_bytes: this file, the GPU reader's MAX_INPUT_BYTES, the worker's MAX_SANITIZED_BYTES),
# clamped to what one streamed Cloud Run response carries. Nothing here is a new customer-visible limit.
#   CLOUD_RUN_RESPONSE_CAP_BYTES  documented HTTP/1 non-streaming response cap (cloud.google.com/run/quotas): it
#                                 applies to a response with a content-length, not to a chunked/streamed one
#   response margin               1 MiB for headers and framing; RESPONSE_BUDGET_BYTES (31 MiB) is the budget every
#                                 document was laddered to before the response was streamed, and it is STILL the
#                                 first target: a document that fits it is encoded exactly as before
#   STREAMED_RESPONSE_BUDGET      44 MiB: /v1/disarm streams the file (chunked, no content-length), so the cap above
#                                 no longer binds. Only a document that cannot fit RESPONSE_BUDGET_BYTES at the last
#                                 rung is laddered again to this extended budget (the stage-1 45 MiB handoff bound
#                                 less 1 MiB). Unmeasured on Cloud Run until the 0-percent revision is driven (PR)
#   reserve                       3 percent of the budget; each page is costed as a whole one-page PDF, which
#                                 over-counts the structure the joined document shares, so this is slack
# UNCALIBRATED: the ladder's rungs are chosen from a 40-page OCR comparison, not a calibration corpus.
OUTPUT_BUDGET_ENV: Final = "TAVONEL_CDR_OUTPUT_BUDGET"
CLOUD_RUN_RESPONSE_CAP_BYTES: Final = 32 * 1024 * 1024
CLOUD_RUN_RESPONSE_MARGIN_BYTES: Final = 1024 * 1024
RESPONSE_BUDGET_BYTES: Final = CLOUD_RUN_RESPONSE_CAP_BYTES - CLOUD_RUN_RESPONSE_MARGIN_BYTES
STREAMED_RESPONSE_BUDGET_BYTES: Final = 44 * 1024 * 1024
STREAM_CHUNK_BYTES: Final = 1024 * 1024
OUTPUT_BYTES_HEADER: Final = "x-tavonel-cdr-output-bytes"
BUDGET_RESERVE_PERCENT: Final = 3
BUDGET_RECEIPT_SCHEMA: Final = "tavonel.cdr_raster_budget.v1"


@dataclass(frozen=True)
class RasterRung:
    """One way to encode a rendered page. `flate` is today's encoding, `jpeg` re-encodes the same pixels."""

    name: str
    codec: str  # "flate" | "jpeg"
    gray: bool
    quality: int  # JPEG quality; 0 for flate
    scale: float = 1.0  # fraction of the rendered pixels kept; the image is still drawn over the page box


# Highest fidelity first. Rung 0 is exactly today's output, so a document whose pages all fit is unchanged.
# The last two rungs were added after the 1b re-measurement (2026-12-08, 51 fixtures, RECEIPT-1b-v2): with
# five rungs, four 80-page high-entropy cells (dither "halftone" and noise "photo-sharp") still overspent the
# 18 MiB budget and were refused, because one gray q60 page of dither or noise measured 214-245 KiB against a
# 235 KiB share. Gray q45 keeps every pixel and measured 178-191 KiB; the 0.75 scale keeps the page box and
# drops pixels, 114-129 KiB, so it is the margin of last resort. They come last because a rung costs a page
# encode: it is only tried after the rungs above it did not fit.
RASTER_LADDER: Final = (
    RasterRung("flate-rgb", "flate", False, 0),
    RasterRung("jpeg-rgb-q85", "jpeg", False, 85),
    RasterRung("jpeg-rgb-q70", "jpeg", False, 70),
    RasterRung("jpeg-rgb-q60", "jpeg", False, 60),
    RasterRung("jpeg-gray-q60", "jpeg", True, 60),
    RasterRung("jpeg-gray-q45", "jpeg", True, 45),
    RasterRung("jpeg-gray-q60-s75", "jpeg", True, 60, 0.75),
)


def read_output_budget(env: Mapping[str, str]) -> bool:
    """Unset or "0" is off, "1" is on. Anything else refuses the boot rather than guessing."""
    raw = env.get(OUTPUT_BUDGET_ENV, "").strip() or "0"
    if raw not in {"0", "1"}:
        raise RuntimeError(f"{OUTPUT_BUDGET_ENV} must be 0 or 1")
    return raw == "1"


OUTPUT_BUDGET_ENABLED: bool = read_output_budget(os.environ)

# Segmented sources (docs/adr/0006-segmented-large-sources.md). A worker that reads a long source
# asks for one page range per request, by ending its signed request id in `_p<start0>_<end0>`
# (0-based, end-exclusive). The range is part of the signed id, so it cannot be changed or replayed
# under another range. Each request renders at most `LIMITS.pages` pages -- the same per-request
# render, pixel and output bounds as an unranged request -- out of a document of at most
# SEGMENTED_MAX_DOCUMENT_PAGES. An unranged request is unchanged: the whole document, at most
# `LIMITS.pages` pages. The 500 is the loop bound the worker's range reader already uses
# (`foundation-cdr-worker/src/ocr.ts` MAX_RANGE_DOCUMENT_PAGES), not a measurement.
SEGMENTED_MAX_DOCUMENT_PAGES: Final = 500
CDR_RANGES_HEADER: Final = "x-tavonel-cdr-ranges"
PAGE_RANGE_REQUEST_ID: Final = re.compile(r"^[A-Za-z0-9-]{16,140}_p([0-9]{1,4})_([0-9]{1,4})$")


@dataclass(frozen=True)
class Limits:
    input_bytes: int
    pages: int
    output_bytes: int
    # 0: the whole document is one range.
    raster_range_pages: int

    @property
    def is_production(self) -> bool:
        return self in STAGE_LIMITS.values()


PRODUCTION_LIMITS: Final = Limits(MAX_INPUT_BYTES, MAX_PAGES, MAX_OUTPUT_BYTES, 0)
STAGE_LIMITS: Final = {
    "0": PRODUCTION_LIMITS,
    "1": Limits(STAGE_1_MAX_INPUT_BYTES, STAGE_1_MAX_PAGES, STAGE_1_MAX_OUTPUT_BYTES, STAGE_1_RASTER_RANGE_PAGES),
    "1b": Limits(STAGE_1_MAX_INPUT_BYTES, MAX_PAGES, MAX_OUTPUT_BYTES, 0),
}


def read_stage(env: Mapping[str, str]) -> str:
    """Unset is stage 0. Anything but "0", "1" or "1b" refuses the boot rather than guessing a ceiling."""
    raw = env.get(INTAKE_CEILING_STAGE_ENV, "").strip() or "0"
    if raw not in STAGE_LIMITS:
        raise RuntimeError(f"{INTAKE_CEILING_STAGE_ENV} must be 0, 1 or 1b")
    return raw


def read_limits(env: Mapping[str, str]) -> Limits:
    base = STAGE_LIMITS[read_stage(env)]

    def bounded(name: str, default: int, high: int) -> int:
        raw = env.get(name, "").strip()
        if raw == "":
            return default
        if not re.fullmatch(r"[1-9][0-9]{0,9}", raw) or int(raw) > high:
            raise RuntimeError(f"{name} must be a whole number from 1 to {high}")
        return int(raw)

    return Limits(
        input_bytes=bounded("TAVONEL_CDR_MAX_INPUT_BYTES", base.input_bytes, MEASUREMENT_HARD_MAX_INPUT_BYTES),
        pages=bounded("TAVONEL_CDR_MAX_PAGES", base.pages, MEASUREMENT_HARD_MAX_PAGES),
        output_bytes=bounded("TAVONEL_CDR_MAX_OUTPUT_BYTES", base.output_bytes, MEASUREMENT_HARD_MAX_OUTPUT_BYTES),
        raster_range_pages=bounded("TAVONEL_CDR_RASTER_RANGE_PAGES", base.raster_range_pages, MEASUREMENT_HARD_MAX_RANGE_PAGES),
    )


# Read once, at boot: a revision's limits are a property of the revision, not of a request.
LIMITS: Limits = read_limits(os.environ)

# Each allowed input is rendered and reconstructed as an image-only PDF. Archive inputs,
# executable formats, and unqualified proprietary formats are intentionally rejected.
ALLOWED_INPUTS: Final = {
    "application/pdf": {".pdf"},
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": {".docx"},
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": {".xlsx"},
    "application/vnd.openxmlformats-officedocument.presentationml.presentation": {".pptx"},
    "application/vnd.oasis.opendocument.text": {".odt"},
    "application/vnd.oasis.opendocument.spreadsheet": {".ods"},
    "application/vnd.oasis.opendocument.presentation": {".odp"},
    "image/jpeg": {".jpg", ".jpeg"},
    "image/png": {".png"},
    "image/tiff": {".tif", ".tiff"},
    "image/gif": {".gif"},
    # The cheap text formats. They need no new converter: LibreOffice already carries DOCX and
    # XLSX through the same `soffice` call, and `.txt`/`.csv`/`.html` are three of its oldest
    # import filters. `shared/capabilityManifest.ts` keeps them off the *site* whitelist until a
    # released image carrying this dict is deployed (TEXT_INPUTS_LIVE); this service learns them
    # first on purpose, because the order the other way round is the 422-after-payment failure.
    # Markdown is not here: LibreOffice has a Markdown export filter and no import filter, so a
    # `.md` would be refused or silently imported as untyped text. `.eml` is not here either --
    # an email is a MIME part tree and nothing in this service parses one.
    "text/plain": {".txt"},
    "text/csv": {".csv"},
    "text/html": {".html", ".htm"},
}
LIBREOFFICE_MIMES: Final = set(ALLOWED_INPUTS) - {"application/pdf", "image/jpeg", "image/png", "image/tiff", "image/gif"}
TEXT_MIMES: Final = {"text/plain", "text/csv", "text/html"}
IMAGE_MIMES: Final = {"image/jpeg", "image/png", "image/tiff", "image/gif"}
OOXML_MIMES: Final = {
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
}
ODF_MIMES: Final = {
    "application/vnd.oasis.opendocument.text",
    "application/vnd.oasis.opendocument.spreadsheet",
    "application/vnd.oasis.opendocument.presentation",
}

# Which LibreOffice module opens a text source, and with which options.
#
# An Office package names its own type, so `soffice` needs no help with DOCX. A text file does
# not: the module and the parsing options come from the extension and then from the *locale*,
# which is not a property this service controls. Left implicit, a CSV would be split on whatever
# separator the container's locale suggests and decoded with a guessed charset -- a sanitized PDF
# that is quietly wrong rather than a refusal. So each one is pinned:
#
#   text/plain  Writer's encoded-text import, forced to UTF-8.
#   text/csv    Calc's CSV import: comma (44), double quote (34), charset 76 = UTF-8, from row 1.
#   text/html   Writer/Web's HTML import, rather than letting an .htm land in some other module.
#
# The *export* filter stays `pdf:writer_pdf_Export` for every source, which is what the deployed
# image already does for XLSX and ODS and what `test_office_conversion.py` qualifies.
#
# Passed as `--infilter=<name>`, one argv element. That is the syntax `soffice --help`
# documents ("--infilter=\"Text (encoded):UTF8,LF,,,\""), and the separated `--infilter`
# `<name>` pair this used to build is not: an argument that does not start with `-` is taken
# as another file to open, so the filter name became a second input path that does not exist
# and the conversion produced nothing under the name the caller then looked for. It failed only
# for these three MIMEs, because they are the only ones that pass an import filter at all --
# DOCX, XLSX, PPTX and the ODF trio name their own type and get no `--infilter`, which is why
# they pass in the same image.
OFFICE_IMPORT_FILTERS: Final = {
    "text/plain": "Text (encoded):UTF8",
    "text/csv": "Text - txt - csv (StarCalc):44,34,76,1",
    "text/html": "HTML (StarWriter)",
}

# HTML that would make LibreOffice fetch or run something, refused before it is converted.
#
# Writer/Web import resolves linked resources -- `<img src=...>`, a stylesheet `<link>`, a CSS
# `url(...)` -- while it loads the document. On a revision whose egress is pinned to the no-NAT
# VPC that fetch fails harmlessly, but `service.yaml`'s own README says the two network
# annotations must be removed if the network does not exist yet, and a document is hostile data
# on every revision. So the reference is refused here rather than trusted to fail elsewhere: the
# qualified shape is self-contained markup and text. `<a href>` is left alone; it is not fetched
# at import, and refusing every link would refuse ordinary saved pages.
HTML_ACTIVE_OR_EXTERNAL: Final = re.compile(
    r"<\s*(?:script|iframe|frame|frameset|object|embed|applet|link|base)\b"
    r"|<\s*meta[^>]*http-equiv"
    r"|\b(?:src|srcset|background|formaction|xlink:href)\s*="
    r"|url\s*\(|@import",
    re.IGNORECASE,
)


class RequestReplayGuard:
    """Process-local duplicate suppression for the short-lived public HMAC contract.

    Cloud Run is intentionally capped at one instance and one concurrent request. This guard
    prevents replay of an already authenticated request for the whole signature validity window
    while that instance remains alive. A service restart intentionally resets it; the remaining
    risk is documented and must not be described as durable replay protection.
    """

    def __init__(self) -> None:
        self._lock = Lock()
        self._expires_at: dict[str, float] = {}

    def claim(self, request_id: str, valid_for_seconds: float = SIGNATURE_TTL_SECONDS) -> None:
        if not math.isfinite(valid_for_seconds) or not 0 < valid_for_seconds <= 2 * SIGNATURE_TTL_SECONDS:
            raise HTTPException(401, "CDR request is expired")
        now = monotonic()
        with self._lock:
            for nonce, expires_at in tuple(self._expires_at.items()):
                if expires_at <= now:
                    del self._expires_at[nonce]
            if request_id in self._expires_at:
                raise HTTPException(409, "CDR request has already been consumed")
            self._expires_at[request_id] = now + valid_for_seconds


replay_guard = RequestReplayGuard()


def normalized_mime(value: str | None) -> str:
    return (value or "").split(";", 1)[0].strip().casefold()


def cdr_request_signature(secret: str, timestamp: str, request_id: str, input_sha256: str) -> str:
    raw = hmac.new(
        secret.encode("utf-8"),
        f"{timestamp}.{request_id}.{input_sha256}".encode("utf-8"),
        hashlib.sha256,
    ).digest()
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def read_hmac_secret() -> str:
    secret = os.getenv("TAVONEL_CDR_HMAC", "").strip()
    if len(secret) < 32:
        raise RuntimeError("TAVONEL_CDR_HMAC is required and must be at least 32 characters")
    return secret


def require_authentication(
    input_sha256: str | None,
    timestamp: str | None,
    request_id: str | None,
    signature: str | None,
) -> str:
    if not input_sha256 or not re.fullmatch(r"sha256:[a-f0-9]{64}", input_sha256):
        raise HTTPException(401, "CDR source digest is invalid")
    if (not timestamp or not request_id or not signature or not REQUEST_ID.fullmatch(request_id)
            or not re.fullmatch(r"[A-Za-z0-9_-]{43}", signature)):
        raise HTTPException(401, "CDR authentication headers are invalid")
    try:
        parsed = datetime.fromisoformat(timestamp.replace("Z", "+00:00"))
    except ValueError as exc:
        raise HTTPException(401, "CDR timestamp is invalid") from exc
    if parsed.tzinfo is None:
        raise HTTPException(401, "CDR request is expired")
    age_seconds = (datetime.now(UTC) - parsed).total_seconds()
    if not -SIGNATURE_TTL_SECONDS <= age_seconds < SIGNATURE_TTL_SECONDS:
        raise HTTPException(401, "CDR request is expired")
    try:
        secret = read_hmac_secret()
    except RuntimeError as exc:
        raise HTTPException(503, "CDR configuration is not qualified") from exc
    expected = cdr_request_signature(secret, timestamp, request_id, input_sha256)
    if not hmac.compare_digest(expected, signature):
        raise HTTPException(401, "CDR request signature is invalid")
    # A timestamp inside the permitted future clock skew can remain valid for
    # almost twice the nominal TTL. Retain its nonce until that actual deadline.
    replay_guard.claim(request_id, SIGNATURE_TTL_SECONDS - age_seconds)
    return input_sha256


def validate_input(name: str | None, mime: str | None) -> tuple[str, str]:
    file_name = Path(name or "").name
    declared_mime = normalized_mime(mime)
    # A control byte (NUL included) would reach `Path.open` and surface as an unhandled 500
    # instead of a refusal. The name is never executed or shell-expanded, but it is still
    # caller-controlled input on a trust boundary, so it refuses in the same vocabulary.
    if not file_name or file_name in {".", ".."} or any(character < " " for character in file_name):
        raise HTTPException(422, "CDR source filename is invalid")
    if declared_mime not in ALLOWED_INPUTS or Path(file_name).suffix.casefold() not in ALLOWED_INPUTS[declared_mime]:
        raise HTTPException(422, "CDR source format is not qualified for PDF rasterization")
    return file_name, declared_mime


def reject_risky_office_package(source: Path, source_mime: str) -> None:
    """Reject encrypted, macro-bearing, embedded-object, or expansive Office packages.

    OOXML and ODF are ZIP containers, but generic archives remain unqualified. This inspection
    runs before LibreOffice receives the source and has a strict bounded metadata budget.
    """
    if source_mime not in OOXML_MIMES | ODF_MIMES:
        return
    try:
        with zipfile.ZipFile(source) as package:
            members = package.infolist()
    except (OSError, zipfile.BadZipFile) as exc:
        raise HTTPException(422, "CDR Office package is invalid or encrypted") from exc
    if len(members) > MAX_OFFICE_PACKAGE_MEMBERS or sum(member.file_size for member in members) > MAX_OFFICE_PACKAGE_UNCOMPRESSED_BYTES:
        raise HTTPException(422, "CDR Office package expansion is not qualified")
    names = {member.filename.casefold().lstrip("/") for member in members}
    if source_mime in OOXML_MIMES:
        risky = any(
            "vbaproject" in name
            or "vbadata" in name
            or "/embeddings/" in name
            or name.startswith("word/embeddings/")
            for name in names
        )
    else:
        risky = any(
            name.startswith(("basic/", "scripts/", "objects/", "objectreplacements/"))
            for name in names
        )
    if risky:
        raise HTTPException(422, "CDR Office package contains unqualified active or embedded content")


def reject_active_html(source: Path, source_mime: str) -> None:
    """Refuse HTML that references or carries active content, before LibreOffice opens it.

    Bounded by `MAX_INPUT_BYTES`, so the whole source is already on disk and under 5 MiB. The
    decode is lossy on purpose: this is a refusal scan, not a parse, and a byte sequence that is
    not UTF-8 must still be searched rather than raising.
    """
    if source_mime != "text/html":
        return
    try:
        markup = source.read_bytes().decode("utf-8", errors="replace")
    except OSError as exc:
        raise HTTPException(422, "CDR HTML source could not be read") from exc
    if HTML_ACTIVE_OR_EXTERNAL.search(markup):
        raise HTTPException(422, "CDR HTML source contains unqualified active or external content")


def copy_and_digest(upload: UploadFile, target: Path) -> tuple[str, int]:
    digest = hashlib.sha256()
    total = 0
    with target.open("wb") as output:
        while chunk := upload.file.read(1024 * 1024):
            total += len(chunk)
            if total > LIMITS.input_bytes:
                raise HTTPException(413, "CDR source exceeds the controlled-beta size limit")
            digest.update(chunk)
            output.write(chunk)
    if total < 1:
        raise HTTPException(422, "CDR source is empty")
    return f"sha256:{digest.hexdigest()}", total


# Every adapter refusal is a 503 with no output and no promotion. antivirus_required is a
# configuration failure, which is still an unavailable scanner from the caller's side, and
# antivirus_scan_error is a reply that carried no verdict.
MALWARE_REFUSAL: Final = {
    "antivirus_unavailable": "SCANNER_UNAVAILABLE",
    "antivirus_required": "SCANNER_UNAVAILABLE",
    "antivirus_timeout": "SCAN_TIMEOUT",
    "antivirus_invalid_response": "SCANNER_INVALID_RESPONSE",
    "antivirus_scan_error": "SCANNER_INVALID_RESPONSE",
}


def scan_or_refuse(source: Path, input_sha256: str) -> dict[str, object]:
    """Scan the stored input before anything parses or converts it.

    The returned record binds the verdict to the digest the caller authenticated, so the
    Worker can tie it to the SourceVersion. A scan error never returns; it raises.
    """
    try:
        with source.open("rb") as stream:
            result = scan_stream(stream)
    except MalwareDetectedError as exc:
        raise HTTPException(
            422,
            {
                "code": "MALWARE_DETECTED",
                "signature": str(exc),
                "scannedSha256": input_sha256,
                "message": "CDR source was rejected by the malware scanner",
            },
        ) from exc
    except MalwareScanError as exc:
        raise HTTPException(
            503,
            {
                "code": MALWARE_REFUSAL.get(str(exc), "SCANNER_UNAVAILABLE"),
                "reason": str(exc),
                "message": "CDR malware scan produced no verdict",
            },
            headers={"retry-after": "60"},
        ) from exc
    if result.verdict != "clean":
        # `scan_stream` cannot return anything else today. This is the belt on the braces:
        # if a future verdict is ever added, it refuses here instead of being promoted.
        raise HTTPException(
            503,
            {
                "code": "SCANNER_INVALID_RESPONSE",
                "reason": f"unpromotable_verdict:{result.verdict}",
                "message": "CDR malware scan produced no clean verdict",
            },
            headers={"retry-after": "60"},
        )
    return {
        "engine": result.engine,
        "signatureVersion": result.signature_version,
        "scannedSha256": input_sha256,
        "verdict": result.verdict,
        "durationMs": result.duration_ms,
    }


def _new_pdf_document() -> pdfium.PdfDocument:
    raw_document = pdfium_c.FPDF_CreateNewDocument()
    if not raw_document:
        raise HTTPException(422, "CDR sanitized PDF could not be created")
    return pdfium.PdfDocument(raw_document)


def _save_pdf(document: pdfium.PdfDocument, target: Path) -> None:
    try:
        with target.open("wb") as stream:
            document.save(stream)
    except (OSError, pdfium.PdfiumError) as exc:
        raise HTTPException(422, "CDR sanitized PDF could not be created") from exc


def convert_image_to_pdf(source: Path, work_dir: Path) -> Path:
    """Decode bounded raster input and rebuild it as image-only PDF pages.

    Pillow is used only as a bounded decoder. Every frame is copied to fresh RGB pixels,
    metadata is not forwarded, and the intermediate PDF is rebuilt through PDFium before the
    final raster pass. The same page and pixel ceilings used by PDF rendering apply here before
    a frame is fully decoded.
    """
    target = work_dir / "decoded-image.pdf"
    output_doc: pdfium.PdfDocument | None = None
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("error", Image.DecompressionBombWarning)
            with Image.open(source) as image:
                frame_count = int(getattr(image, "n_frames", 1))
                if frame_count < 1 or frame_count > LIMITS.pages:
                    raise HTTPException(422, "CDR source page count is not qualified")

                frame_sizes: list[tuple[int, int]] = []
                total_pixels = 0
                for frame_index in range(frame_count):
                    image.seek(frame_index)
                    width, height = image.size
                    pixel_count = width * height
                    if (
                        width < 1
                        or height < 1
                        or pixel_count > MAX_RENDER_PIXELS_PER_PAGE
                        or total_pixels + pixel_count > MAX_RENDER_PIXELS_TOTAL
                    ):
                        raise HTTPException(422, "CDR source rendering budget is not qualified")
                    frame_sizes.append((width, height))
                    total_pixels += pixel_count

                output_doc = _new_pdf_document()
                for frame_index, (width, height) in enumerate(frame_sizes):
                    image.seek(frame_index)
                    frame = image.convert("RGB")
                    bitmap = pdfium.PdfBitmap.from_pil(frame)
                    try:
                        output_page = output_doc.new_page(float(width), float(height))
                        page_image = pdfium.PdfImage.new(output_doc)
                        page_image.set_bitmap(bitmap)
                        page_image.set_matrix(pdfium.PdfMatrix().scale(width, height))
                        output_page.insert_obj(page_image)
                        output_page.gen_content()
                        output_page.close()
                    finally:
                        bitmap.close()
                        frame.close()
                _save_pdf(output_doc, target)
    except HTTPException:
        raise
    except (Image.DecompressionBombError, Image.DecompressionBombWarning, UnidentifiedImageError, OSError, ValueError) as exc:
        raise HTTPException(422, "CDR image source is not qualified") from exc
    finally:
        if output_doc is not None:
            output_doc.close()
    if not target.is_file() or target.stat().st_size < 1:
        raise HTTPException(422, "CDR image source could not be normalized safely")
    return target


def office_process_environment(work_dir: Path) -> dict[str, str]:
    """Pass only process basics, never API/provider credentials, to LibreOffice.

    This reduces environment inheritance; it is not a substitute for the
    container/network isolation required by the deployment qualification.
    """
    allowed = ("PATH", "SystemRoot", "WINDIR", "LANG", "LC_ALL", "TZ")
    environment = {name: os.environ[name] for name in allowed if name in os.environ}
    environment.update({"HOME": str(work_dir), "TMP": str(work_dir), "TEMP": str(work_dir)})
    return environment


#: Enough of a soffice stream to identify a filter or module error, bounded so a chatty
#: failure cannot fill the log. Server-side only: the HTTP detail stays one frozen string.
SOFFICE_LOG_TAIL: Final = 1_500

logger = logging.getLogger("tavonel.cdr")


def log_soffice_failure(
    command: list[str],
    *,
    reason: str,
    returncode: int | None,
    stdout: bytes | None,
    stderr: bytes | None,
    output_dir: Path,
) -> None:
    """Record why a conversion failed, where an operator can read it.

    The refusal a caller receives is deliberately one frozen string for every conversion failure,
    which makes the HTTP response useless for diagnosis -- as the three text formats proved: they
    returned "CDR source could not be converted safely" and nothing anywhere said why. The detail
    stays frozen; what was missing is the server-side record, so this writes the argv, the exit
    status, bounded stream tails, and what the output directory actually received. That last one
    separates "soffice wrote nothing" from "soffice wrote a name the caller did not look for".

    Not part of the response, and not a place for document content: the tails are LibreOffice's
    own diagnostics and the argv holds temporary paths this service created.
    """
    def tail(stream: bytes | None) -> str:
        if not stream:
            return "<empty>"
        text = stream.decode("utf-8", errors="replace").strip()
        return text[-SOFFICE_LOG_TAIL:] if len(text) > SOFFICE_LOG_TAIL else text

    try:
        produced = sorted(item.name for item in output_dir.iterdir())
    except OSError:
        produced = []
    logger.warning(
        "cdr conversion failed reason=%s returncode=%s produced=%s argv=%r stderr=%s stdout=%s",
        reason, returncode, produced, command, tail(stderr), tail(stdout),
    )


def convert_to_pdf(source: Path, source_mime: str, work_dir: Path) -> Path:
    if source_mime in IMAGE_MIMES:
        return convert_image_to_pdf(source, work_dir)
    if source_mime not in LIBREOFFICE_MIMES:
        return source
    profile = work_dir / "lo-profile"
    output_dir = work_dir / "converted"
    profile.mkdir(mode=0o700)
    output_dir.mkdir(mode=0o700)
    import_filter = OFFICE_IMPORT_FILTERS.get(source_mime)
    command = [
        "soffice",
        "--headless",
        "--safe-mode",
        "--norestore",
        "--nodefault",
        "--nolockcheck",
        f"-env:UserInstallation={profile.resolve().as_uri()}",
        *([f"--infilter={import_filter}"] if import_filter else []),
        "--convert-to",
        "pdf:writer_pdf_Export",
        "--outdir",
        str(output_dir),
        str(source),
    ]
    try:
        completed = subprocess.run(
            command, check=False, stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=45,
            env=office_process_environment(work_dir),
        )
    except subprocess.TimeoutExpired as exc:
        log_soffice_failure(
            command, reason="timeout", returncode=None,
            stdout=exc.stdout if isinstance(exc.stdout, bytes) else None,
            stderr=exc.stderr if isinstance(exc.stderr, bytes) else None,
            output_dir=output_dir,
        )
        raise HTTPException(422, "CDR source could not be converted safely") from exc
    except OSError as exc:
        log_soffice_failure(
            command, reason="spawn_failed", returncode=None,
            stdout=None, stderr=str(exc).encode("utf-8", errors="replace"), output_dir=output_dir,
        )
        raise HTTPException(422, "CDR source could not be converted safely") from exc
    converted = output_dir / f"{source.stem}.pdf"
    returncode = getattr(completed, "returncode", None)
    if returncode != 0 or not converted.is_file() or converted.stat().st_size == 0:
        log_soffice_failure(
            command,
            reason="exit_status" if returncode != 0 else "no_output_under_expected_name",
            returncode=returncode,
            stdout=getattr(completed, "stdout", None),
            stderr=getattr(completed, "stderr", None),
            output_dir=output_dir,
        )
        raise HTTPException(422, "CDR source could not be converted safely")
    return converted


def qualified_render_scale(page_sizes: list[tuple[float, float]]) -> float:
    areas = [width * height for width, height in page_sizes]
    if not areas or any(not math.isfinite(area) or area <= 0 for area in areas):
        raise HTTPException(422, "CDR source rendering budget is not qualified")
    scale = min(
        RENDER_SCALE,
        math.sqrt(MAX_RENDER_PIXELS_PER_PAGE / max(areas)),
        math.sqrt(MAX_RENDER_PIXELS_TOTAL / sum(areas)),
    )
    if scale < MIN_RENDER_SCALE:
        raise HTTPException(422, "CDR source rendering budget is not qualified")
    if renders_within_budget(page_sizes, scale):
        return scale
    # The estimate above is fractional; the renderer rounds each side up, which can put the
    # bitmaps a few pixels over the ceiling. Pixel counts never shrink as the scale grows, so
    # bisect for the largest scale whose rounded bitmaps fit, and refuse if even the minimum
    # scale does not.
    low, high = MIN_RENDER_SCALE, scale
    if not renders_within_budget(page_sizes, low):
        raise HTTPException(422, "CDR source rendering budget is not qualified")
    for _ in range(64):
        middle = (low + high) / 2
        if renders_within_budget(page_sizes, middle):
            low = middle
        else:
            high = middle
    return low


def renders_within_budget(page_sizes: list[tuple[float, float]], scale: float) -> bool:
    """The pixel ceilings, applied to the bitmaps `PdfPage.render(scale=...)` allocates.

    pypdfium2 (5.13.0, no crop or extra rotation) sizes each bitmap at ceil(side * scale) per
    side of `get_size()`. rasterize_to_pdf still checks every rendered bitmap against the same
    ceilings, so a renderer that rounded differently would be refused there, not let through.
    """
    pixels = [math.ceil(width * scale) * math.ceil(height * scale) for width, height in page_sizes]
    return max(pixels) <= MAX_RENDER_PIXELS_PER_PAGE and sum(pixels) <= MAX_RENDER_PIXELS_TOTAL


def raster_ranges(page_count: int) -> list[range]:
    """The page ranges rendered one after another. Unconfigured, one range: the whole document."""
    size = LIMITS.raster_range_pages or page_count
    return [range(start, min(start + size, page_count)) for start in range(0, page_count, size)]


def document_render_scale(page_sizes: list[tuple[float, float]]) -> float:
    """One scale for every page of the document, qualified against every range's pixel ceiling.

    `renders_within_budget` is monotonic in the scale, so the smallest per-range scale fits every
    range. With one range this is exactly `qualified_render_scale(page_sizes)`.
    """
    return min(qualified_render_scale([page_sizes[index] for index in pages]) for pages in raster_ranges(len(page_sizes)))


def _join_pdf_ranges(parts: list[Path], target: Path) -> None:
    """Concatenate the saved range documents. Their page images are already encoded on disk, so
    the joined document holds compressed streams, never every range's bitmaps at once."""
    joined = _new_pdf_document()
    opened: list[pdfium.PdfDocument] = []
    try:
        for part in parts:
            document = pdfium.PdfDocument(part)
            opened.append(document)
            joined.import_pages(document)
        if len(joined) != sum(len(document) for document in opened):
            raise HTTPException(422, "CDR sanitized PDF could not be created")
        _save_pdf(joined, target)
    finally:
        for document in opened:
            document.close()
        joined.close()
        for part in parts:
            part.unlink(missing_ok=True)


def requested_page_range(request_id: str | None) -> tuple[int, int] | None:
    """The page range a signed request id names, or None for the whole document."""
    match = PAGE_RANGE_REQUEST_ID.fullmatch(request_id or "")
    if match is None:
        return None
    start, end = int(match.group(1)), int(match.group(2))
    if start >= end or end - start > LIMITS.pages or end > SEGMENTED_MAX_DOCUMENT_PAGES:
        raise HTTPException(422, "CDR page range is not qualified")
    return start, end


def output_budget_bytes() -> int:
    """The most one request's output may take: the handoff bound, clamped to what one streamed response carries."""
    return min(LIMITS.output_bytes, STREAMED_RESPONSE_BUDGET_BYTES)


def first_output_budget_bytes() -> int:
    """The budget a document is laddered to FIRST: what it was before the response was streamed (31 MiB at stage 1).

    Keeping it the first target means every document that fit it gets the very same rungs, bytes and digest as
    before; only a document that does not fit it is laddered again, to `output_budget_bytes()`.
    """
    return min(LIMITS.output_bytes, RESPONSE_BUDGET_BYTES)


class BudgetExceeded(HTTPException):
    """The output does not fit the budget of this attempt. The same named 422 as ever if nothing larger remains."""

    def __init__(self) -> None:
        super().__init__(422, "CDR sanitized output is outside the controlled-beta size limit")


def _one_page_pdf(page_width: float, page_height: float, bitmap: pdfium.PdfBitmap, rung: RasterRung) -> bytes:
    """A one-page image-only PDF holding `bitmap`, encoded as `rung` says. Its length is the page's exact cost.

    The JPEG is made here, by Pillow, from the CDR's own bitmap: no byte of the source reaches the PDF.
    """
    document = _new_pdf_document()
    try:
        page = document.new_page(page_width, page_height)
        image = pdfium.PdfImage.new(document)
        if rung.codec == "flate":
            image.set_bitmap(bitmap)
        else:
            frame = bitmap.to_pil().convert("L" if rung.gray else "RGB")
            if rung.scale != 1.0:
                # Fewer pixels over the same page box: the image is drawn to the page's size below either
                # way, so this trades effective DPI for bytes and never changes a page's size or order.
                frame = frame.resize(
                    (max(1, round(frame.width * rung.scale)), max(1, round(frame.height * rung.scale))),
                    Image.LANCZOS,
                )
            encoded = io.BytesIO()
            frame.save(encoded, "JPEG", quality=rung.quality, optimize=True)
            encoded.seek(0)
            image.load_jpeg(encoded, inline=False, autoclose=False)
        image.set_matrix(pdfium.PdfMatrix().scale(page_width, page_height))
        page.insert_obj(image)
        page.gen_content()
        page.close()
        stream = io.BytesIO()
        document.save(stream)
        return stream.getvalue()
    finally:
        document.close()


def _budgeted_page(
    page_width: float, page_height: float, bitmap: pdfium.PdfBitmap, share: int,
) -> tuple[bytes, RasterRung]:
    """The first rung whose page fits `share` bytes; the last rung if none does (the caller then refuses)."""
    for index, rung in enumerate(RASTER_LADDER):
        encoded = _one_page_pdf(page_width, page_height, bitmap, rung)
        if len(encoded) <= share or index == len(RASTER_LADDER) - 1:
            return encoded, rung
    raise AssertionError("RASTER_LADDER is empty")


def rasterize_to_pdf(source: Path, target: Path) -> int:
    return rasterize_pages(source, target, None)[0]


def rasterize_pages(
    source: Path, target: Path, page_range: tuple[int, int] | None, report: dict[str, object] | None = None,
) -> tuple[int, int, int]:
    """`_rasterize_pages`, laddered to the first budget and, only if no rung fits it, to the extended one.

    With the output budget off there is no ladder and nothing changes. A refusal that is not a budget refusal
    (pages, pixels, the stage's own output bound) is never retried. The retry costs a second render, and only for
    a document that the first budget would have refused outright.
    """
    if not OUTPUT_BUDGET_ENABLED:
        return _rasterize_pages(source, target, page_range, report, 0)
    first, extended = first_output_budget_bytes(), output_budget_bytes()
    try:
        return _rasterize_pages(source, target, page_range, report, first)
    except BudgetExceeded:
        if extended <= first:
            raise
    if report is not None:
        report.clear()
    return _rasterize_pages(source, target, page_range, report, extended)


def _rasterize_pages(
    source: Path, target: Path, page_range: tuple[int, int] | None, report: dict[str, object] | None,
    budget_limit: int,
) -> tuple[int, int, int]:
    """Render the whole document, or one page range of it, into a new image-only PDF.

    Returns the output size, the source's page count and the end of the range actually rendered
    (the last range of a document stops at its last page). A page that cannot be rendered refuses
    the whole request: no range is ever returned with a page missing.

    With the output budget on, `report` (if given) receives the page count per rung that was used.
    """
    source_doc: pdfium.PdfDocument | None = None
    output_doc: pdfium.PdfDocument | None = None
    try:
        try:
            source_doc = pdfium.PdfDocument(source)
        except pdfium.PdfiumError as exc:
            error_code = pdfium_c.FPDF_GetLastError()
            if error_code in {pdfium_c.FPDF_ERR_PASSWORD, pdfium_c.FPDF_ERR_SECURITY}:
                raise HTTPException(422, "CDR password-protected PDF is not qualified") from exc
            raise HTTPException(422, "CDR source renderer rejected this document") from exc

        page_count = len(source_doc)
        if page_range is None:
            if page_count < 1 or page_count > LIMITS.pages:
                raise HTTPException(422, "CDR source page count is not qualified")
            selected = range(page_count)
        else:
            if page_count < 1 or page_count > SEGMENTED_MAX_DOCUMENT_PAGES:
                raise HTTPException(422, "CDR source page count is not qualified")
            if page_range[0] >= page_count:
                raise HTTPException(422, "CDR page range starts past the end of the document")
            selected = range(page_range[0], min(page_range[1], page_count))
        page_sizes: list[tuple[float, float]] = []
        for page_index in selected:
            page = source_doc[page_index]
            try:
                page_sizes.append(tuple(float(value) for value in page.get_size()))
            finally:
                page.close()
        render_scale = document_render_scale(page_sizes)
        ranges = raster_ranges(len(selected))
        parts: list[Path] = []
        written = 0
        budget = budget_limit * (100 - BUDGET_RESERVE_PERCENT) // 100 if OUTPUT_BUDGET_ENABLED else 0
        budget_spent = 0
        rung_pages: dict[str, int] = {}
        for range_index, pages in enumerate(ranges):
            output_doc = _new_pdf_document()
            rendered_pixels = 0
            for page_index in pages:
                page_width, page_height = page_sizes[page_index]
                source_page = source_doc[selected[page_index]]
                bitmap: pdfium.PdfBitmap | None = None
                try:
                    bitmap = source_page.render(
                        scale=render_scale,
                        fill_color=(255, 255, 255, 255),
                    )
                    pixel_count = bitmap.width * bitmap.height
                    if (
                        bitmap.width < 1
                        or bitmap.height < 1
                        or pixel_count > MAX_RENDER_PIXELS_PER_PAGE
                        or rendered_pixels + pixel_count > MAX_RENDER_PIXELS_TOTAL
                    ):
                        raise HTTPException(422, "CDR source rendering budget is not qualified")
                    rendered_pixels += pixel_count

                    if OUTPUT_BUDGET_ENABLED:
                        # This page's share of what is left, over the pages not yet written. A page below its
                        # share leaves its slack to the pages after it.
                        share = (budget - budget_spent) // (len(selected) - page_index)
                        encoded, rung = _budgeted_page(page_width, page_height, bitmap, max(share, 0))
                        budget_spent += len(encoded)
                        if budget_spent > budget:
                            # Even the last rung cannot bring the pages written so far under the budget.
                            raise BudgetExceeded
                        rung_pages[rung.name] = rung_pages.get(rung.name, 0) + 1
                        one_page = pdfium.PdfDocument(encoded)
                        try:
                            output_doc.import_pages(one_page, [0], index=len(output_doc))
                        finally:
                            one_page.close()
                    else:
                        output_page = output_doc.new_page(page_width, page_height)
                        page_image = pdfium.PdfImage.new(output_doc)
                        page_image.set_bitmap(bitmap)
                        page_image.set_matrix(pdfium.PdfMatrix().scale(page_width, page_height))
                        output_page.insert_obj(page_image)
                        output_page.gen_content()
                        output_page.close()
                finally:
                    if bitmap is not None:
                        bitmap.close()
                    source_page.close()
            # A newly created document containing only rendered page images; source PDF metadata is never copied.
            part = target if len(ranges) == 1 else target.with_name(f"{target.stem}.range-{range_index:04d}.pdf")
            parts.append(part)
            _save_pdf(output_doc, part)
            output_doc.close()
            output_doc = None
            # Refuse as soon as the ranges already written are over the output bound.
            written += part.stat().st_size
            if written > LIMITS.output_bytes:
                raise HTTPException(422, "CDR sanitized output is outside the controlled-beta size limit")
        if len(ranges) > 1:
            _join_pdf_ranges(parts, target)
    except HTTPException:
        raise
    except (OSError, pdfium.PdfiumError, ValueError) as exc:
        raise HTTPException(422, "CDR source could not be rasterized safely") from exc
    finally:
        if source_doc is not None:
            source_doc.close()
        if output_doc is not None:
            output_doc.close()
    size = target.stat().st_size if target.is_file() else 0
    if size < 1 or size > LIMITS.output_bytes:
        raise HTTPException(422, "CDR sanitized output is outside the controlled-beta size limit")
    if OUTPUT_BUDGET_ENABLED and size > budget_limit:
        raise BudgetExceeded
    if OUTPUT_BUDGET_ENABLED and report is not None:
        report.update(schema=BUDGET_RECEIPT_SCHEMA, budgetBytes=budget_limit, outputBytes=size, pagesPerRung=rung_pages)
    return size, page_count, selected.stop


def qualified_text_layer_scale(source: Path) -> float:
    """The raster path's own page and pixel gates, for the text-layer read of the same PDF."""
    try:
        document = pdfium.PdfDocument(source)
    except pdfium.PdfiumError as exc:
        error_code = pdfium_c.FPDF_GetLastError()
        if error_code in {pdfium_c.FPDF_ERR_PASSWORD, pdfium_c.FPDF_ERR_SECURITY}:
            raise HTTPException(422, "CDR password-protected PDF is not qualified") from exc
        raise HTTPException(422, "CDR source renderer rejected this document") from exc
    try:
        if len(document) < 1 or len(document) > LIMITS.pages:
            raise HTTPException(422, "CDR source page count is not qualified")
        sizes: list[tuple[float, float]] = []
        for index in range(len(document)):
            page = document[index]
            try:
                width, height = page.get_size()
                sizes.append((float(width), float(height)))
            finally:
                page.close()
    finally:
        document.close()
    return document_render_scale(sizes)


def remove_tree(path: Path) -> None:
    shutil.rmtree(path, ignore_errors=True)


app = FastAPI(title=APP_NAME, docs_url=None, redoc_url=None, openapi_url=None)
app.add_middleware(
    CdrRequestBoundary,
    authenticate=require_authentication,
    # File content remains capped separately. This only allows bounded multipart framing.
    max_body_bytes=LIMITS.input_bytes + 64 * 1024,
    receive_timeout_seconds=15.0,
    authenticated_paths=(AUTHENTICATED_PATHS
                         | ({native_reader.PATH} if NATIVE_READ_ENABLED else set())
                         | ({text_source.PATH} if NATIVE_TEXT_ENABLED else set())),
)


@app.exception_handler(HTTPException)
async def http_exception_no_store(_: Request, exc: HTTPException) -> JSONResponse:
    # CDR_RANGES_HEADER on every refusal tells the worker this revision answers page ranges, so a
    # refusal of a ranged request is a verdict. Without it the worker retries (ADR-0006, E4).
    headers = {"cache-control": "no-store", CDR_RANGES_HEADER: "1"}
    if exc.headers:
        headers.update(exc.headers)
    return JSONResponse(status_code=exc.status_code, content={"detail": exc.detail}, headers=headers)


@app.get("/health")
def healthz() -> JSONResponse:
    try:
        read_hmac_secret()
    except RuntimeError:
        return JSONResponse(
            status_code=503,
            content={"status": "unavailable", "reason": "CDR configuration is not qualified"},
            headers={"cache-control": "no-store", "retry-after": "60"},
        )
    if shutil.which("soffice") is None:
        return JSONResponse(
            status_code=503,
            content={"status": "unavailable", "reason": "CDR renderer is unavailable"},
            headers={"cache-control": "no-store", "retry-after": "60"},
        )
    scanner_is_ready = scanner_ready()
    if not scanner_is_ready:
        # Reported, not decorative: the scanner is always required, so a scanner that cannot
        # be reached means every /v1/disarm call would refuse and the instance is not healthy.
        return JSONResponse(
            status_code=503,
            content={"status": "unavailable", "reason": "CDR malware scanner is unavailable", "scannerReady": False},
            headers={"cache-control": "no-store", "retry-after": "60"},
        )
    content: dict[str, object] = {"status": "ok", "mode": "pdf-raster", "service": APP_NAME, "scannerReady": scanner_is_ready}
    if LIMITS == STAGE_LIMITS["1"]:
        # Stage 0 answers exactly as before; a stage-1 revision names its stage.
        content["intakeCeilingStage"] = 1
    elif LIMITS == STAGE_LIMITS["1b"]:
        content["intakeCeilingStage"] = "1b"
    if OUTPUT_BUDGET_ENABLED:
        content["outputBudgetBytes"] = output_budget_bytes()
    if not LIMITS.is_production:
        # Only a measurement revision says so; the production answer is unchanged.
        content["measurementLimits"] = {
            "maxInputBytes": LIMITS.input_bytes,
            "maxPages": LIMITS.pages,
            "maxOutputBytes": LIMITS.output_bytes,
            "rasterRangePages": LIMITS.raster_range_pages,
        }
    return JSONResponse(content=content, headers={"cache-control": "no-store"})


def _file_chunks(path: Path) -> Iterator[bytes]:
    with path.open("rb") as handle:
        while chunk := handle.read(STREAM_CHUNK_BYTES):
            yield chunk


@app.post("/v1/disarm")
def disarm(
    background_tasks: BackgroundTasks,
    request: Request,
    source: UploadFile = File(...),
) -> StreamingResponse:
    expected_digest = getattr(request.state, "cdr_authenticated_input_sha256", None)
    if not isinstance(expected_digest, str):
        raise HTTPException(401, "CDR request boundary authentication is required")
    file_name, mime_type = validate_input(source.filename, source.content_type)
    # Read from the authenticated id, so the range is the one the signature covers.
    page_range = requested_page_range(request.headers.get("x-tavonel-cdr-request-id"))
    work_dir = Path(tempfile.mkdtemp(prefix="tavonel-cdr-"))
    try:
        input_path = work_dir / file_name
        actual_digest, _ = copy_and_digest(source, input_path)
        if not hmac.compare_digest(expected_digest, actual_digest):
            raise HTTPException(422, "CDR source digest does not match the uploaded body")
        # Scanned before this process parses the bytes as anything: the package guard,
        # LibreOffice and the renderer all run after a verdict exists.
        malware_scan = scan_or_refuse(input_path, actual_digest)
        reject_risky_office_package(input_path, mime_type)
        reject_active_html(input_path, mime_type)
        pdf_source = convert_to_pdf(input_path, mime_type, work_dir)
        output_path = work_dir / "sanitized.pdf"
        budget_report: dict[str, object] = {}
        byte_size, source_pages, rendered_end = rasterize_pages(pdf_source, output_path, page_range, budget_report)
        with output_path.open("rb") as sanitized:
            output_digest = f"sha256:{hashlib.file_digest(sanitized, 'sha256').hexdigest()}"
    except Exception:
        remove_tree(work_dir)
        raise
    finally:
        source.file.close()
    background_tasks.add_task(remove_tree, work_dir)
    # Streamed (chunked, deliberately NO content-length): Cloud Run's 32 MiB response cap applies to a
    # fixed-length response, so this is what lets a 32-44 MiB sanitized PDF through. The worker still
    # verifies the whole body against x-tavonel-cdr-output-sha256 (and the length below) before storing it.
    return StreamingResponse(
        _file_chunks(output_path),
        media_type="application/pdf",
        headers={
            "cache-control": "no-store",
            "content-disposition": 'attachment; filename="sanitized.pdf"',
            OUTPUT_BYTES_HEADER: str(byte_size),
            "x-tavonel-cdr-status": "clean",
            "x-tavonel-input-sha256": expected_digest,
            "x-tavonel-cdr-output-mime": "application/pdf",
            "x-tavonel-cdr-output-sha256": output_digest,
            "x-tavonel-malware-scan": json.dumps(malware_scan, separators=(",", ":")),
            # Only a revision with the output budget on says which encodings it used.
            **({"x-tavonel-cdr-raster-budget": json.dumps(budget_report, separators=(",", ":"), sort_keys=True)} if budget_report else {}),
            # Only a ranged request is answered with its range; an unranged answer is unchanged.
            **({
                "x-tavonel-cdr-source-pages": str(source_pages),
                "x-tavonel-cdr-page-range": f"{page_range[0]}-{rendered_end}",
            } if page_range is not None else {}),
        },
        background=background_tasks,
    )


@app.post("/v1/text-layer")
def read_text_layer(request: Request, source: UploadFile = File(...)) -> Response:
    """Per-page text-layer receipt for a source (ADR-2026-11-02-text-layer-first-cdr).

    Off unless TAVONEL_CDR_TEXT_LAYER_FIRST is "1". Same signed request, digest check, malware
    scan, package and markup refusals and LibreOffice conversion as /v1/disarm, in the same
    process with no network; then PDFium reads each page's layer and decides which path produces
    the page's text (text_layer.py). It returns data, never a document: the raster from
    /v1/disarm stays the only artifact a downstream reader opens.
    """
    if not text_layer.text_layer_enabled():
        # 503, not 4xx: "this deployment does not read layers" is a statement about the service, and
        # the worker's frozen failure classes (sanitize.ts) reserve 4xx details for the document.
        raise HTTPException(503, "CDR text layer is disabled")
    expected_digest = getattr(request.state, "cdr_authenticated_input_sha256", None)
    if not isinstance(expected_digest, str):
        raise HTTPException(401, "CDR request boundary authentication is required")
    file_name, mime_type = validate_input(source.filename, source.content_type)
    work_dir = Path(tempfile.mkdtemp(prefix="tavonel-cdr-text-"))
    try:
        input_path = work_dir / file_name
        actual_digest, _ = copy_and_digest(source, input_path)
        if not hmac.compare_digest(expected_digest, actual_digest):
            raise HTTPException(422, "CDR source digest does not match the uploaded body")
        scan_or_refuse(input_path, actual_digest)
        reject_risky_office_package(input_path, mime_type)
        reject_active_html(input_path, mime_type)
        pdf_source = convert_to_pdf(input_path, mime_type, work_dir)
        scale = qualified_text_layer_scale(pdf_source)
        # A layer PDFium cannot read is a refused receipt, not an error (text_layer.read_document);
        # anything else raised here is this service failing, and surfaces as one.
        pdf_bytes = pdf_source.read_bytes()
        receipt = text_layer.read_document(pdf_bytes, expected_digest, scale)
        # Table reader shadow (WO-E-TBL-P2): off adds nothing, so the body is byte-identical.
        # A reader failure is a recorded status; it never takes the text-layer receipt down with it.
        if table_geometry.reader_mode() == "shadow":
            try:
                receipt["tableRead"] = table_geometry.read_document(pdf_bytes, receipt)
            except Exception:
                logger.exception("table reader failed")
                receipt["tableRead"] = table_geometry.unavailable("reader_error")
    finally:
        source.file.close()
        remove_tree(work_dir)
    body = json.dumps(receipt, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return Response(
        content=body,
        media_type="application/json",
        headers={
            "cache-control": "no-store",
            "x-tavonel-input-sha256": expected_digest,
            "x-tavonel-text-layer-sha256": f"sha256:{hashlib.sha256(body).hexdigest()}",
        },
    )


def read_native_cells(request: Request, source: Annotated[UploadFile, File()]) -> Response:
    """`tavonel.native_read.v1` for a DOCX, XLSX or PPTX: its table cells with their source locations.

    Registered only when TAVONEL_CDR_NATIVE_READ is "1" at boot. The same signed request, digest
    check and malware scan as /v1/disarm, then the Office package refusals, then the reader in its
    own bounded child (native_reader.py). It returns data, never a document, and it is answered
    separately: /v1/disarm never calls it, so the PDF path answers as it would without it whether
    this reader works, fails or is absent. A reader failure is a 200 carrying `native_read: "unavailable"` and its reason; only
    the request boundary (authentication, digest, scan) refuses with an error status.
    """
    expected_digest = getattr(request.state, "cdr_authenticated_input_sha256", None)
    if not isinstance(expected_digest, str):
        raise HTTPException(401, "CDR request boundary authentication is required")
    file_name, mime_type = validate_input(source.filename, source.content_type)
    work_dir = Path(tempfile.mkdtemp(prefix="tavonel-cdr-native-"))
    try:
        input_path = work_dir / file_name
        actual_digest, _ = copy_and_digest(source, input_path)
        if not hmac.compare_digest(expected_digest, actual_digest):
            raise HTTPException(422, "CDR source digest does not match the uploaded body")
        scan_or_refuse(input_path, actual_digest)
        if mime_type not in native_reader.child.READER_MIMES:
            result = native_reader.child.unavailable("unsupported_format", actual_digest)
        else:
            try:
                reject_risky_office_package(input_path, mime_type)
            except HTTPException:
                result = native_reader.child.unavailable("office_package_refused", actual_digest)
            else:
                result = native_reader.read(
                    input_path, mime_type, actual_digest, LIMITS.input_bytes, work_dir,
                    office_process_environment(work_dir),
                )
    finally:
        source.file.close()
        remove_tree(work_dir)
    body = json.dumps(result, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False).encode("utf-8")
    return Response(
        content=body,
        media_type="application/json",
        headers={
            "cache-control": "no-store",
            "x-tavonel-input-sha256": expected_digest,
            "x-tavonel-native-read-sha256": f"sha256:{hashlib.sha256(body).hexdigest()}",
        },
    )


if NATIVE_READ_ENABLED:
    app.add_api_route(native_reader.PATH, read_native_cells, methods=["POST"])


def sanitize_text(request: Request, source: Annotated[UploadFile, File()]) -> Response:
    """The canonical UTF-8 artifact and `tavonel.sanitized_text.v1` manifest of a text source.

    Registered only when TAVONEL_CDR_NATIVE_TEXT is "1" at boot. The same signed request, digest
    check and malware scan as /v1/disarm, in that order, before the bytes are parsed. No PDF is
    rendered and LibreOffice never runs. /v1/disarm never calls this.
    """
    expected_digest = getattr(request.state, "cdr_authenticated_input_sha256", None)
    if not isinstance(expected_digest, str):
        raise HTTPException(401, "CDR request boundary authentication is required")
    source_format = text_source.classify(source.filename, normalized_mime(source.content_type))
    if source_format is None:
        raise HTTPException(422, text_source.REFUSAL_DETAIL["FORMAT_UNQUALIFIED"])
    work_dir = Path(tempfile.mkdtemp(prefix="tavonel-cdr-source-"))
    try:
        # A fixed name: the caller's filename has said all it is allowed to say.
        input_path = work_dir / "source"
        # Refused here, not by copy_and_digest, so an empty text source has one name.
        source.file.seek(0, os.SEEK_END)
        if source.file.tell() < 1:
            raise HTTPException(422, text_source.REFUSAL_DETAIL["SOURCE_EMPTY"])
        source.file.seek(0)
        actual_digest, _ = copy_and_digest(source, input_path)
        if not hmac.compare_digest(expected_digest, actual_digest):
            raise HTTPException(422, "CDR source digest does not match the uploaded body")
        malware_scan = scan_or_refuse(input_path, actual_digest)
        parsed = text_source.parse(input_path.read_bytes(), source_format)
    finally:
        source.file.close()
        remove_tree(work_dir)
    if isinstance(parsed, text_source.Refusal):
        raise HTTPException(422, text_source.REFUSAL_DETAIL[parsed.code])
    return Response(
        content=parsed.canonical,
        media_type=text_source.OUTPUT_MIME,
        headers={
            "cache-control": "no-store",
            "content-disposition": 'attachment; filename="sanitized.utf8"',
            "x-tavonel-cdr-status": "clean",
            "x-tavonel-input-sha256": expected_digest,
            "x-tavonel-cdr-output-mime": text_source.OUTPUT_MIME,
            "x-tavonel-cdr-output-sha256": parsed.manifest["sha256"],
            "x-tavonel-text-manifest": json.dumps(parsed.manifest, separators=(",", ":")),
            "x-tavonel-malware-scan": json.dumps(malware_scan, separators=(",", ":")),
        },
    )


if NATIVE_TEXT_ENABLED:
    app.add_api_route(text_source.PATH, sanitize_text, methods=["POST"])
