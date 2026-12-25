from __future__ import annotations

import base64
import hashlib
import json
import hmac
import logging
import os
import re
from datetime import UTC, datetime
from http.server import BaseHTTPRequestHandler, HTTPServer
from queue import Queue
from threading import Lock, Thread
from time import monotonic
from collections.abc import Iterator, Mapping
from contextlib import asynccontextmanager
from typing import Final, NotRequired, TypedDict

import pypdfium2 as pdfium

import jev_docstruct_shadow
import jev_gate
import jev_pagedup_shadow
import jev_pageflags_shadow
import jev_postocr_shadow
from fastapi import FastAPI, File, Header, HTTPException, Request, UploadFile
from fastapi.responses import JSONResponse, Response, StreamingResponse

APP_NAME: Final = "tavonel-foundation-ocr-gpu"
LISTEN_PORT: Final = 8001
SIGNATURE_TTL_SECONDS: Final = 300
MAX_INPUT_BYTES: Final = 18 * 1024 * 1024
MAX_PAGES: Final = 80
REQUEST_ID: Final = re.compile(r"^[A-Za-z0-9_-]{16,160}$")

# Measurement limits (PROGRAM-2026-11-04 §4.D, D1 stage 1). MAX_INPUT_BYTES and MAX_PAGES above are
# the production limits that nextjs/lib/intake-ceiling-cross-tree.test.ts pins, and they stay the
# literals. A reader endpoint released for measurement only -- never the production endpoint --
# may move them with TAVONEL_OCR_MAX_INPUT_BYTES / TAVONEL_OCR_MAX_PAGES, up to the stage-2 hard
# maxima. A value that is set and is not a whole number in range refuses the boot.
MEASUREMENT_HARD_MAX_INPUT_BYTES: Final = 128 * 1024 * 1024
MEASUREMENT_HARD_MAX_PAGES: Final = 500

# D1 stage 1 (PROGRAM-2026-11-04 §4.D, "단계 1: 25 MiB / 200쪽"): a second production pair, chosen by
# TAVONEL_INTAKE_CEILING_STAGE ("0" or unset = the literals above, "1" = these). The reader reads
# every page the rasterizer renders, and admits what the rasterizer may emit at that stage
# (cdr-cloudrun app.py STAGE_1_MAX_OUTPUT_BYTES, 18 MiB / 80 pages x 200: derived, not measured).
# The measurement overrides still apply on top. A stage it cannot name refuses the boot.
STAGE_1_MAX_INPUT_BYTES: Final = 45 * 1024 * 1024
STAGE_1_MAX_PAGES: Final = 200
STAGE_LIMITS: Final = {"0": (MAX_INPUT_BYTES, MAX_PAGES), "1": (STAGE_1_MAX_INPUT_BYTES, STAGE_1_MAX_PAGES)}


def read_stage(env: Mapping[str, str] = os.environ) -> str:
    raw = env.get("TAVONEL_INTAKE_CEILING_STAGE", "").strip() or "0"
    if raw not in STAGE_LIMITS:
        raise RuntimeError("TAVONEL_INTAKE_CEILING_STAGE must be 0 or 1")
    return raw


def read_limit(name: str, default: int, high: int, env: dict[str, str] | None = None) -> int:
    raw = (os.environ if env is None else env).get(name, "").strip()
    if raw == "":
        return default
    if not re.fullmatch(r"[1-9][0-9]{0,9}", raw) or int(raw) > high:
        raise RuntimeError(f"{name} must be a whole number from 1 to {high}")
    return int(raw)


INTAKE_CEILING_STAGE: str = read_stage()
INPUT_BYTES_LIMIT: int = read_limit(
    "TAVONEL_OCR_MAX_INPUT_BYTES", STAGE_LIMITS[INTAKE_CEILING_STAGE][0], MEASUREMENT_HARD_MAX_INPUT_BYTES)
PAGES_LIMIT: int = read_limit("TAVONEL_OCR_MAX_PAGES", STAGE_LIMITS[INTAKE_CEILING_STAGE][1], MEASUREMENT_HARD_MAX_PAGES)

PDF_MAGIC: Final = b"%PDF"
RENDER_SCALE: Final = 2.0
OCR_ENGINE_RELEASE: Final = "rapidocr-3.9.2-ko-pass-nocls-v3-selftest"
# This must be paired with the CDR's v3-required binding. Off preserves clean v2,
# but refuses a discovered disagreement rather than laundering it into v2.
OCR_CONFLICT_V3_ENABLED: Final = os.getenv("TAVONEL_OCR_CONFLICT_V3_ENABLED") == "true"
# Off by default: it renumbers regions (regionId and `order` follow the sort), so it changes identities
# and the `sourceRegionsSha256` an approved table profile binds. Turn it on only with a recompile plan.
OCR_ROW_MAJOR_ORDER_ENABLED: Final = os.getenv("TAVONEL_OCR_ROW_MAJOR_ORDER_ENABLED") == "true"
# Page-range reading (`x-tavonel-ocr-page-range: start0-end0`) is off unless this is set, so an
# image built from this source answers every request exactly as before until it is switched on.
OCR_PAGE_RANGES_ENABLED: Final = os.getenv("TAVONEL_OCR_PAGE_RANGES_ENABLED") == "true"
# A signed gate (Jev shadow) request may skip ONE page whose line geometry is ambiguous instead of refusing the
# whole document. Off unless set, so an image built from this source refuses exactly as before until it is switched
# on; the customer OCR path (no valid gate context) never skips whatever this says.
OCR_GATE_PAGE_SKIP_ENABLED: Final = os.getenv("TAVONEL_OCR_GATE_PAGE_SKIP_ENABLED") == "true"
# Document-level bound on recognition conflicts. A request without a valid gate context (or with the switch above
# off) keeps 128 exactly. A signed gate request that may skip pages (the Jev shadow benchmark) is held to the larger
# bound below instead of refusing a long document for its conflict count. Derivation, worst case per conflict, UTF-8
# JSON (ensure_ascii=False): each candidate is bounded at 2000 chars (merge_korean_lines), up to 4 bytes a char = 8000 B;
# a conflict region carries two candidates (16000 B), its own `text` (8000 B) and the same text again inside the
# document `text` (8000 B), plus ~2 KiB of keys, hashes, polygons and bbox: 34048 B. The worker reads at most
# JEV_SHADOW_MAX_RESPONSE_BYTES = 12 MiB (quarantine-sidecar/foundation-cdr-worker/src/ocr.ts), so 256 conflicts
# are at most 8.31 MiB and leave 3.69 MiB for the non-conflict regions. Real lines are far shorter, so this is a
# ceiling, not a typical answer.
# Over that bound a signed gate (shadow) request is not refused either: the answer is finished and marked
# `gatePartial` (see `ocr_result_body`), which the worker refuses on the customer OCR path, so the shadow leg still
# gets its receipts for a document with many conflicts (cand-051: 319 conflicts, 39 of 40 pages read, 0 receipts).
MAX_RECOGNITION_CONFLICTS: Final = 128
GATE_MAX_RECOGNITION_CONFLICTS: Final = 256
OCR_LOG = logging.getLogger("uvicorn.error")
PAGE_RANGE: Final = re.compile(r"^(\d{1,6})-(\d{1,6})$")
PAGE_RANGE_SCHEMA: Final = "tavonel.ocr_page_range.v1"
OCR_MODEL_SHA256: Final = {
    "general-det": "090f04abcd9d9a7498bc4ebf677e4cb9bdce1fe4197ddb7e529f1ef44e1ff94f",
    "general-rec": "6f327246b50388f3c176ae304bd95767ea6dc0c9ae92153ef8cbe210b3c14884",
    "korean-rec": "cd6e2ea50f6943ca7271eb8c56a877a5a90720b7047fe9c41a2e541a25773c9b",
}
SELF_TEST_LINES: Final = ("TAVONEL OCR SELF TEST", "Quality gate 0123456789")
SELF_TEST_MIN_CONFIDENCE: Final = 0.9
# The shared angle classifier flips upright Hangul lines 180 degrees (a whole line came back as
# "이" at 0.41 and was dropped). Rendered PDF lines are upright, so the Korean pass skips it.
KOREAN_PASS_OPTIONS: Final = {"use_cls": False}
_general_rapidocr = None
_korean_rapidocr = None
_engine_lock = Lock()
# pending -> passed | failed. Only "passed" lets raster OCR run or /ping report ready.
_self_test: dict[str, str | None] = {"state": "pending", "detail": None}


class OcrRegion(TypedDict):
    regionId: str
    pageIndex0: int
    pageNumber1: int
    order: int
    blockType: str
    text: str
    bbox1000: list[int]
    confidence: float
    authority: str
    recognitionConflict: NotRequired[dict]


class RasterLine(TypedDict):
    polygon: list[list[float]]
    text: str
    confidence: float
    rawText: NotRequired[str]
    recognitionCandidates: NotRequired[list[dict]]


RECOGNIZER_IDENTITIES: Final = {
    "general-ppocrv6": "sha256:" + OCR_MODEL_SHA256["general-rec"],
    "korean-ppocrv5": "sha256:" + OCR_MODEL_SHA256["korean-rec"],
}


def recognition_candidate(engine_id: str, line: RasterLine) -> dict:
    # The exact model string precedes the legacy line-level whitespace normalization.
    # No answer correction or candidate synthesis is allowed at this boundary.
    return {
        "engineId": engine_id,
        "modelSha256": RECOGNIZER_IDENTITIES[engine_id],
        "text": line.get("rawText", line["text"]),
        "confidence": line["confidence"],
        "polygon": line["polygon"],
    }


def cuda_available() -> bool:
    try:
        import onnxruntime as ort
        return any(p.lower().startswith("cuda") or p.lower().startswith("tensorrt") for p in ort.get_available_providers())
    except Exception:
        return False


def require_cuda_sessions(label: str, engine) -> None:
    # A silent CPU fallback is a different, unqualified runtime. Never accept it.
    for name, stage in (("detection", "text_det"), ("classification", "text_cls"), ("recognition", "text_rec")):
        providers = getattr(engine, stage).session.session.get_providers()
        if not providers or providers[0] != "CUDAExecutionProvider":
            raise RuntimeError(f"RapidOCR {label} {name} session did not select CUDAExecutionProvider")


def self_test_pdf() -> bytes:
    """A one-page PDF of known text, drawn with a PDFium built-in font so it needs no font files."""
    operators = "".join(
        f"BT /F1 28 Tf 72 {720 - 60 * index} Td ({line}) Tj ET\n" for index, line in enumerate(SELF_TEST_LINES)
    ).encode("ascii")
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R"
        b" /Resources << /Font << /F1 5 0 R >> >> >>",
        b"<< /Length %d >>\nstream\n" % len(operators) + operators + b"\nendstream",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ]
    body = b"%PDF-1.4\n"
    offsets = []
    for number, obj in enumerate(objects, 1):
        offsets.append(len(body))
        body += b"%d 0 obj\n" % number + obj + b"\nendobj\n"
    xref = len(body)
    body += b"xref\n0 6\n0000000000 65535 f \n" + b"".join(b"%010d 00000 n \n" % offset for offset in offsets)
    return body + b"trailer << /Size 6 /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n" % xref


def self_test_image():
    # Rendered exactly like a customer page, so the check covers the same pixels-to-text path.
    document = pdfium.PdfDocument(self_test_pdf())
    try:
        page = document[0]
        try:
            bitmap = page.render(scale=RENDER_SCALE)
            try:
                return bitmap.to_pil()
            finally:
                bitmap.close()
        finally:
            page.close()
    finally:
        document.close()


def self_test_failure(label: str, lines: list[RasterLine]) -> str | None:
    """Why a known page was misread, or None. `status: ok` must never carry text like this."""
    read = {" ".join(line["text"].split()): line["confidence"] for line in lines}
    for expected in SELF_TEST_LINES:
        if expected not in read:
            return f"{label} engine read {sorted(read)!r} instead of {expected!r}"
        if read[expected] < SELF_TEST_MIN_CONFIDENCE:
            return f"{label} engine read {expected!r} at confidence {read[expected]:.3f}"
    return None


def rapidocr_engines():
    """Both engines, once they have loaded on CUDA and read a known page correctly.

    A GPU runtime can load every session on CUDA and still compute wrong text; that is how a
    one-line page came back as "yme" with status ok. So the engines are not used for any request
    until the recognition self-test passes, and a failed self-test is final for this worker.
    Callers hold `_engine_lock`.
    """
    global _general_rapidocr, _korean_rapidocr
    if _self_test["state"] == "failed":
        raise HTTPException(503, "OCR recognition self-test did not pass")
    if _general_rapidocr is None or _korean_rapidocr is None:
        try:
            from rapidocr import LangRec, ModelType, OCRVersion, RapidOCR

            shared = {"EngineConfig.onnxruntime.use_cuda": True}
            engines = {
                "general": RapidOCR(params=shared),
                "korean": RapidOCR(
                    params={
                        **shared,
                        "Rec.lang_type": LangRec.KOREAN,
                        "Rec.model_type": ModelType.MOBILE,
                        "Rec.ocr_version": OCRVersion.PPOCRV5,
                    }
                ),
            }
            image = self_test_image()
            for label, engine in engines.items():
                require_cuda_sessions(label, engine)
                options = KOREAN_PASS_OPTIONS if label == "korean" else {}
                failure = self_test_failure(label, rapidocr_lines(engine, image, **options))
                if failure:
                    raise RuntimeError(failure)
        except Exception as exc:
            _self_test.update(state="failed", detail=str(exc)[:500])
            raise HTTPException(503, "OCR recognition self-test did not pass") from exc
        _general_rapidocr, _korean_rapidocr = engines["general"], engines["korean"]
        _self_test.update(state="passed", detail=None)
    return _general_rapidocr, _korean_rapidocr


def warm_engines() -> None:
    """Loads and self-tests the engines at startup, so readiness means a qualified reader."""
    with _engine_lock:
        try:
            rapidocr_engines()
        except HTTPException:
            pass  # recorded in _self_test; /ping reports it


def ping_status() -> int:
    # RunPod load balancer convention: 200 ready, 204 still initializing, anything else unhealthy.
    return {"passed": 200, "pending": 204}.get(_self_test["state"], 503)


def rapidocr_lines(engine, image, **options) -> list[RasterLine]:
    result = engine(image, **options)
    boxes = getattr(result, "boxes", None)
    texts = getattr(result, "txts", None)
    scores = getattr(result, "scores", None)
    if boxes is None or texts is None or scores is None:
        return []
    rows: list[RasterLine] = []
    for polygon, text, score in zip(boxes, texts, scores, strict=True):
        if not isinstance(text, str) or not text.strip():
            continue
        points = [[float(point[0]), float(point[1])] for point in polygon if len(point) >= 2]
        if len(points) < 3:
            continue
        rows.append(
            {
                "polygon": points,
                "text": text.strip(),
                "rawText": text,
                "confidence": max(0.0, min(1.0, float(score))),
            }
        )
    return rows


def _script_counts(value: str) -> dict[str, int]:
    return {
        "hangul": len(re.findall(r"[가-힣]", value)),
        "han": len(re.findall(r"[\u4e00-\u9fff]", value)),
        "kana": len(re.findall(r"[\u3040-\u30ff]", value)),
        "latin": len(re.findall(r"[A-Za-z]", value)),
        "digits": len(re.findall(r"\d", value)),
    }


def _bounds(line: RasterLine) -> tuple[float, float, float, float]:
    xs = [point[0] for point in line["polygon"]]
    ys = [point[1] for point in line["polygon"]]
    return min(xs), min(ys), max(xs), max(ys)


def _intersection_over_union(left: RasterLine, right: RasterLine) -> float:
    left_x1, left_y1, left_x2, left_y2 = _bounds(left)
    right_x1, right_y1, right_x2, right_y2 = _bounds(right)
    width = max(0.0, min(left_x2, right_x2) - max(left_x1, right_x1))
    height = max(0.0, min(left_y2, right_y2) - max(left_y1, right_y1))
    intersection = width * height
    if intersection <= 0:
        return 0.0
    left_area = max(0.0, left_x2 - left_x1) * max(0.0, left_y2 - left_y1)
    right_area = max(0.0, right_x2 - right_x1) * max(0.0, right_y2 - right_y1)
    return intersection / max(intersection, left_area + right_area - intersection)


def _prefer_korean(general: RasterLine, korean: RasterLine) -> bool:
    korean_counts = _script_counts(korean["text"])
    if korean_counts["hangul"] < 2 or korean["confidence"] < 0.55:
        return False
    general_counts = _script_counts(general["text"])
    if general_counts["hangul"] >= korean_counts["hangul"]:
        return False
    # Real Japanese or Chinese lines stay with the general reader. A Hangul line misread by it
    # yields fewer Han characters than the Hangul it lost, or reads with lower confidence.
    if general_counts["kana"] or (
        general_counts["han"] >= korean_counts["hangul"]
        and general["confidence"] + 0.05 >= korean["confidence"]
    ):
        return False
    # The general reader drops Hangul silently from mixed lines ("금액 125,000원" -> "125,000"),
    # so a Korean reading that keeps its Latin letters and digits carries strictly more text.
    general_alnum = general_counts["latin"] + general_counts["digits"]
    korean_alnum = korean_counts["latin"] + korean_counts["digits"]
    # Retaining digits alone is insufficient evidence for adding Hangul to a clear Latin line.
    if not general_counts["han"] and general["confidence"] > korean["confidence"] + 0.02:
        return False
    return korean_alnum >= 0.8 * general_alnum or korean["confidence"] >= general["confidence"] + 0.05


class PageGeometryRefusal(HTTPException):
    """A 422 about the line geometry of one page. To every caller that does not catch it, an HTTPException."""


def merge_korean_lines(general: list[RasterLine], korean: list[RasterLine]) -> list[RasterLine]:
    """Replace only geometry-matched lines with materially better Hangul recognition."""

    matched_korean: set[int] = set()
    merged: list[RasterLine] = []
    for general_line in general:
        candidates = sorted(
            (
                (_intersection_over_union(general_line, korean_line), index, korean_line)
                for index, korean_line in enumerate(korean)
            ),
            reverse=True,
            key=lambda item: item[0],
        )
        if candidates and candidates[0][0] >= 0.45:
            if len(candidates) > 1 and candidates[1][0] >= 0.45:
                raise PageGeometryRefusal(422, "OCR engine geometry match is ambiguous")
            _, index, korean_line = candidates[0]
            if index in matched_korean:
                raise PageGeometryRefusal(422, "OCR engine geometry match is reused")
            matched_korean.add(index)
            selected = korean_line if _prefer_korean(general_line, korean_line) else general_line
            general_raw = general_line.get("rawText", general_line["text"])
            korean_raw = korean_line.get("rawText", korean_line["text"])
            if general_raw != korean_raw:
                if len(general_raw) > 2000 or len(korean_raw) > 2000:
                    raise HTTPException(422, "OCR recognition conflict exceeds candidate bound")
                merged.append({**selected, "recognitionCandidates": [
                    recognition_candidate("general-ppocrv6", general_line),
                    recognition_candidate("korean-ppocrv5", korean_line),
                ]})
                continue
            merged.append(selected)
            continue
        merged.append(general_line)

    for index, korean_line in enumerate(korean):
        counts = _script_counts(korean_line["text"])
        if index not in matched_korean and counts["hangul"] >= 2 and korean_line["confidence"] >= 0.65:
            merged.append(korean_line)
    ordered = sorted(merged, key=lambda line: (_bounds(line)[1], _bounds(line)[0]))
    return row_major_lines(ordered) if OCR_ROW_MAJOR_ORDER_ENABLED else ordered


def row_major_lines(lines: list[RasterLine]) -> list[RasterLine]:
    """Lines already in (top, left) order, except lines of one printed row are read left to right.

    Float tops of cells on one row differ by a pixel or two, so a plain (top, left) sort emits some
    rows right to left (headings 2024, 2023, 2025 over values 643, 607, 1,334). A line joins the last
    row when its vertical centre lies inside that row's first line and the reverse; the anchor never
    drifts, so stacked rows do not chain.
    """
    rows: list[list[RasterLine]] = []
    for line in lines:
        _, top, _, bottom = _bounds(line)
        if rows:
            _, anchor_top, _, anchor_bottom = _bounds(rows[-1][0])
            if (2 * anchor_top <= top + bottom <= 2 * anchor_bottom
                    and 2 * top <= anchor_top + anchor_bottom <= 2 * bottom):
                rows[-1].append(line)
                continue
        rows.append([line])
    return [line for row in rows for line in sorted(row, key=lambda item: _bounds(item)[0])]


def normalized_bbox(
    left: float,
    top: float,
    right: float,
    bottom: float,
    width: float,
    height: float,
) -> list[int] | None:
    if width <= 0 or height <= 0:
        return None
    x1 = max(0, min(999, round(1000 * left / width)))
    y1 = max(0, min(999, round(1000 * top / height)))
    x2 = max(x1 + 1, min(1000, round(1000 * right / width)))
    y2 = max(y1 + 1, min(1000, round(1000 * bottom / height)))
    return [x1, y1, x2, y2]


def raster_regions(document, on_page: PageObserver | None = None, indexes=None) -> list[OcrRegion]:
    """Reads every page, or only `indexes`. `on_page` is called once per page, as soon as that page is done.

    The per-page callback exists so the reading can be watched while it happens. It changes
    nothing about what this function returns: the caller still receives the complete region list,
    and a caller that passes no observer behaves exactly as before. A page that reads empty is
    still reported, with no regions, so the observer is never left waiting on it.
    """
    regions: list[OcrRegion] = []
    order = 0
    for index in range(len(document)) if indexes is None else indexes:
        page = document[index]
        try:
            bitmap = page.render(scale=RENDER_SCALE)
            try:
                image = bitmap.to_pil()
            finally:
                bitmap.close()
            with _engine_lock:
                general_engine, korean_engine = rapidocr_engines()
                # The Korean pass always runs. The general recognizer drops Hangul lines without a
                # trace (empty text) and turns mixed lines into Han/Latin noise, so its output can
                # never prove a page has no Korean. Cost: one extra det+rec per raster page.
                lines = merge_korean_lines(
                    rapidocr_lines(general_engine, image),
                    rapidocr_lines(korean_engine, image, **KOREAN_PASS_OPTIONS),
                )
                if not OCR_CONFLICT_V3_ENABLED and any("recognitionCandidates" in line for line in lines):
                    raise HTTPException(422, "OCR recognition conflict requires qualified v3 reader")
        finally:
            page.close()
        width, height = image.size
        for line_index, line in enumerate(lines):
            text = line.get("rawText", line["text"]) if "recognitionCandidates" in line else line["text"]
            points = line["polygon"]
            if not text or not points:
                continue
            xs = [float(point[0]) for point in points]
            ys = [float(point[1]) for point in points]
            bbox = normalized_bbox(min(xs), min(ys), max(xs), max(ys), width, height)
            if bbox is None:
                continue
            region: OcrRegion = {
                "regionId": f"ocr-p{index + 1:04d}-l{line_index + 1:05d}",
                "pageIndex0": index,
                "pageNumber1": index + 1,
                "order": order,
                "blockType": "paragraph",
                "text": text,
                "bbox1000": bbox,
                "confidence": line["confidence"],
                "authority": "informal",
            }
            if "recognitionCandidates" in line:
                region["recognitionConflict"] = {
                    "regionId": region["regionId"],
                    "pageIndex0": index,
                    "bbox1000": bbox,
                    "candidates": line["recognitionCandidates"],
                }
            regions.append(region)
            order += 1
        if on_page is not None:
            on_page(index + 1, len(document), "raster", [r for r in regions if r["pageIndex0"] == index])
    return regions


def native_page_region(page, textpage, text: str, page_index: int, order: int) -> OcrRegion | None:
    width, height = page.get_size()
    rectangle_count = textpage.count_rects()
    if rectangle_count < 1:
        return None
    rectangles = [textpage.get_rect(index) for index in range(rectangle_count)]
    left = min(rectangle[0] for rectangle in rectangles)
    bottom = min(rectangle[1] for rectangle in rectangles)
    right = max(rectangle[2] for rectangle in rectangles)
    top = max(rectangle[3] for rectangle in rectangles)
    bbox = normalized_bbox(left, height - top, right, height - bottom, width, height)
    if bbox is None:
        return None
    return {
        "regionId": f"native-p{page_index + 1:04d}",
        "pageIndex0": page_index,
        "pageNumber1": page_index + 1,
        "order": order,
        "blockType": "paragraph",
        "text": text,
        "bbox1000": bbox,
        "confidence": 1.0,
        "authority": "informal",
    }



class RequestReplayGuard:
    def __init__(self) -> None:
        self._lock = Lock()
        self._expires_at: dict[str, float] = {}

    def claim(self, request_id: str) -> None:
        now = monotonic()
        with self._lock:
            for nonce, expires_at in tuple(self._expires_at.items()):
                if expires_at <= now:
                    del self._expires_at[nonce]
            if request_id in self._expires_at:
                raise HTTPException(409, "OCR request has already been consumed")
            self._expires_at[request_id] = now + SIGNATURE_TTL_SECONDS


replay_guard = RequestReplayGuard()


def ocr_request_signature(secret: str, timestamp: str, request_id: str, input_sha256: str) -> str:
    raw = hmac.new(
        secret.encode("utf-8"),
        f"{timestamp}.{request_id}.{input_sha256}".encode("utf-8"),
        hashlib.sha256,
    ).digest()
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def read_hmac_secret() -> str:
    secret = os.getenv("TAVONEL_OCR_HMAC", "").strip()
    if len(secret) < 32:
        raise RuntimeError("TAVONEL_OCR_HMAC is required and must be at least 32 characters")
    return secret


def require_authentication(
    input_sha256: str | None,
    timestamp: str | None,
    request_id: str | None,
    signature: str | None,
) -> str:
    if not input_sha256 or not re.fullmatch(r"sha256:[a-f0-9]{64}", input_sha256):
        raise HTTPException(401, "OCR source digest is invalid")
    if not timestamp or not request_id or not signature or not REQUEST_ID.fullmatch(request_id):
        raise HTTPException(401, "OCR authentication headers are invalid")
    try:
        parsed = datetime.fromisoformat(timestamp.replace("Z", "+00:00"))
    except ValueError as exc:
        raise HTTPException(401, "OCR timestamp is invalid") from exc
    if parsed.tzinfo is None or abs((datetime.now(UTC) - parsed).total_seconds()) > SIGNATURE_TTL_SECONDS:
        raise HTTPException(401, "OCR request is expired")
    try:
        secret = read_hmac_secret()
    except RuntimeError as exc:
        raise HTTPException(503, "OCR configuration is not qualified") from exc
    expected = ocr_request_signature(secret, timestamp, request_id, input_sha256)
    if not hmac.compare_digest(expected, signature):
        raise HTTPException(401, "OCR request signature is invalid")
    replay_guard.claim(request_id)
    return input_sha256


# --- Jev page-gate shadow (A1) -------------------------------------------
# The foundation control plane may issue a signed gate context alongside
# the OCR request: base64url JSON in `x-tavonel-ocr-gate-context` plus
# `x-tavonel-ocr-gate-signature`, an HMAC over the context bound to this
# request (timestamp, request id, input digest) under the same secret.
# No context = the champion exactly as before, byte for byte; that is
# also the rollback. A "shadow" context only observes: the champion
# result is returned unchanged and per-page gate receipts ride along in
# the optional `gateReceipts` field. An "active" context additionally
# lets a SURE "ocr" recommendation replace a page's native text with a
# raster OCR read (apply_active_routing): escalation only, never the
# other direction, and native text is kept when OCR cannot improve on it.
# Canary is not implemented here and is refused, fail-closed.
GATE_CONTEXT_KEYS: Final = {"mode", "profile", "maxPages", "capReservationId", "expiresAt"}
# Optional signed facts for the extra shadows. A missing flag means unknown; J01/J04 then send nothing.
# *MaxCalls: extra provider calls reserved for J03 / J01 / J04 in this request; absent means none.
GATE_CONTEXT_CALL_CAP_KEYS: Final = ("postocrMaxCalls", "docstructMaxCalls", "pagedupMaxCalls")
GATE_CONTEXT_FLAG_KEYS: Final = ("private", "sensitive", "injectionSuspect")
GATE_CONTEXT_OPTIONAL_KEYS: Final = {*GATE_CONTEXT_FLAG_KEYS, *GATE_CONTEXT_CALL_CAP_KEYS}
GATE_RESERVATION_ID: Final = re.compile(r"^[A-Za-z0-9_-]{1,128}$")
GATE_CONTEXT_MAX_TTL_SECONDS: Final = 3600


def gate_context_signature(
    secret: str, timestamp: str, request_id: str, input_sha256: str, context_b64: str
) -> str:
    raw = hmac.new(
        secret.encode("utf-8"),
        f"gate.{timestamp}.{request_id}.{input_sha256}.{context_b64}".encode("utf-8"),
        hashlib.sha256,
    ).digest()
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def parse_gate_context(
    context_b64: str | None,
    signature: str | None,
    timestamp: str | None,
    request_id: str | None,
    input_sha256: str,
) -> tuple[dict | None, str | None]:
    """(context, refusal_code). (None, None) means no gate was issued.

    A refusal never blocks the OCR answer and never sends a page
    image; it becomes a receipt reason so the issuer can see why the
    gate stayed closed.
    """
    if context_b64 is None and signature is None:
        return None, None
    if not context_b64 or not signature or not timestamp or not request_id:
        return None, "GATE_CONTEXT_INVALID"
    try:
        secret = read_hmac_secret()
    except RuntimeError:
        return None, "GATE_CONTEXT_INVALID"
    expected = gate_context_signature(secret, timestamp, request_id, input_sha256, context_b64)
    if not hmac.compare_digest(expected, signature):
        return None, "GATE_CONTEXT_SIGNATURE_INVALID"
    try:
        padded = context_b64 + "=" * (-len(context_b64) % 4)
        context = json.loads(base64.urlsafe_b64decode(padded.encode("ascii")))
    except Exception:
        return None, "GATE_CONTEXT_INVALID"
    if not isinstance(context, dict) or set(context) - GATE_CONTEXT_KEYS - GATE_CONTEXT_OPTIONAL_KEYS:
        return None, "GATE_CONTEXT_INVALID"
    mode = context.get("mode")
    if mode == "off":
        return None, None
    if mode not in ("shadow", "active"):
        return None, "GATE_MODE_UNSUPPORTED"
    if context.get("profile", jev_gate.PROFILE) != jev_gate.PROFILE:
        return None, "GATE_PROFILE_UNSUPPORTED"
    max_pages = context.get("maxPages")
    if not isinstance(max_pages, int) or isinstance(max_pages, bool) or not 0 <= max_pages <= PAGES_LIMIT:
        return None, "GATE_CONTEXT_INVALID"
    reservation = context.get("capReservationId")
    if reservation is not None and not (isinstance(reservation, str) and GATE_RESERVATION_ID.fullmatch(reservation)):
        return None, "GATE_CONTEXT_INVALID"
    if any(key in context and not isinstance(context[key], bool) for key in GATE_CONTEXT_FLAG_KEYS):
        return None, "GATE_CONTEXT_INVALID"
    for key in GATE_CONTEXT_CALL_CAP_KEYS:
        calls = context.get(key, 0)
        if not isinstance(calls, int) or isinstance(calls, bool) or not 0 <= calls <= PAGES_LIMIT:
            return None, "GATE_CONTEXT_INVALID"
    expires_at = context.get("expiresAt")
    now = int(datetime.now(UTC).timestamp())
    if not isinstance(expires_at, int) or isinstance(expires_at, bool):
        return None, "GATE_CONTEXT_INVALID"
    if expires_at <= now:
        return None, "GATE_CONTEXT_EXPIRED"
    if expires_at > now + GATE_CONTEXT_MAX_TTL_SECONDS:
        return None, "GATE_CONTEXT_INVALID"
    return context, None


def champion_page_routes(regions: list[OcrRegion], indexes) -> dict[int, str]:
    """Which champion branch read each page: native, raster, or none."""
    routes = {index: "none" for index in indexes}
    for region in regions:
        index = region["pageIndex0"]
        if index not in routes:
            continue
        if region["regionId"].startswith("native-"):
            routes[index] = "native"
        elif routes[index] == "none":
            routes[index] = "raster"
    return routes


def gate_shadow_receipts(
    payload: bytes,
    regions: list[OcrRegion],
    indexes,
    context: dict | None,
    refusal_code: str | None,
    gateway_out: dict | None = None,
) -> list[dict] | None:
    """Per-page Jev shadow receipts, or None when no gate was issued.

    Renders each page at 144 dpi (the pinned gate render spec, separate
    from the champion raster scale) and hands the batch to jev_gate.
    Rendering or gate failures become receipt reasons; this function
    never raises into the OCR path and never touches the champion
    result.
    """
    if context is None and refusal_code is None:
        return None
    indexes = list(indexes)
    routes = champion_page_routes(regions, indexes)
    native_chars = {index: 0 for index in indexes}
    for region in regions:
        if region["regionId"].startswith("native-") and region["pageIndex0"] in native_chars:
            native_chars[region["pageIndex0"]] += len(region["text"])
    pages = [
        {
            "page_index0": index,
            "champion_route": routes[index],
            "native_char_count": native_chars[index],
            "image_png": None,
            "image_sha256": None,
        }
        for index in indexes
    ]
    if refusal_code is not None:
        return jev_gate.refused_receipts(pages, refusal_code)
    assert context is not None
    try:
        document = pdfium.PdfDocument(payload)
    except Exception:
        return jev_gate.refused_receipts(pages, "W36_IMAGE_UNAVAILABLE")
    try:
        import io

        for page_meta in pages:
            try:
                page = document[page_meta["page_index0"]]
                try:
                    bitmap = page.render(scale=jev_gate.RENDER_SCALE)
                    try:
                        image = bitmap.to_pil()
                    finally:
                        bitmap.close()
                finally:
                    page.close()
                buffer = io.BytesIO()
                image.save(buffer, format="PNG")
                png = buffer.getvalue()
                page_meta["image_png"] = png
                page_meta["image_sha256"] = hashlib.sha256(png).hexdigest()
            except Exception:
                page_meta["image_png"] = None
    finally:
        document.close()
    try:
        receipts = jev_gate.evaluate_shadow(pages, context)
    except Exception:
        return jev_gate.refused_receipts(pages, "W36_GATE_UNREACHABLE", state="OFF_UNREACHABLE")
    # PAGEFLAGS-12 shadow: default off, ledger-only, never raises (jev_pageflags_shadow.py); the receipts below are unchanged.
    # `gateway_out` is filled only when the Decision Gateway switch is on (mode + counters-only run summary), else untouched.
    jev_pageflags_shadow.schedule(pages, context, receipts, gateway_out=gateway_out)
    # J03: default off, ledger-only. Privacy and injection facts come from the signed context; a missing value stays None (refused there).
    privacy = {"private": context.get("private"), "sensitive": context.get("sensitive"),
               "injection_suspect": context.get("injectionSuspect")}
    admitted = [{**page, **privacy} for page in pages]
    jev_postocr_shadow.schedule(admitted, regions, context, receipts)
    # J01/J04: default off, ledger-only. Without a signed injectionSuspect=false both refuse every page before sending.
    jev_docstruct_shadow.schedule(admitted, regions, context, receipts)
    jev_pagedup_shadow.schedule(admitted, regions, context, receipts)  # J04 keeps every page
    return receipts


# Upper bound on extra raster reads per request: they run inside the caller's request timeout.
ACTIVE_MAX_ESCALATED_PAGES: Final = 16


def apply_active_routing(
    payload: bytes,
    text: str,
    regions: list[OcrRegion],
    receipts: list[dict] | None,
    context: dict | None,
) -> tuple[str, list[OcrRegion]]:
    """Executes Jev's routing for a signed "active" context; anything else returns the inputs unchanged.

    Only one decision is executable: a page the champion read from its text layer, scored with a
    recommendation of "ocr" (only ever made when SURE), is read again by raster OCR. A page with no
    text layer is already OCR'd, and "hold" is recorded but never drops content. Every failure keeps
    the champion's native read and says so in that page's receipt. Receipts are updated in place:
    `executedRoute` is what actually produced the page's regions. Never raises.
    """
    if not receipts or not context or context.get("mode") != "active":
        return text, regions
    targets = [
        receipt for receipt in receipts
        if receipt["state"] == "SCORED"
        and receipt["championRoute"] == "native"
        and receipt["recommendedRoute"] == "ocr"
    ]
    if not targets:
        return text, regions
    try:
        document = pdfium.PdfDocument(payload)
    except Exception:
        for receipt in targets:
            receipt["reasonCodes"] = [*receipt["reasonCodes"], "ACTIVE_OCR_FAILED"]
        return text, regions
    replaced: dict[int, list[OcrRegion]] = {}
    conflicts = sum("recognitionConflict" in region for region in regions)
    try:
        for position, receipt in enumerate(targets):
            if position >= ACTIVE_MAX_ESCALATED_PAGES:
                receipt["reasonCodes"] = [*receipt["reasonCodes"], "ACTIVE_OCR_PAGE_BOUND"]
                continue
            index = receipt["pageIndex0"]
            try:
                raster = raster_regions(document, None, (index,))
            except Exception:
                raster = []
            added = sum("recognitionConflict" in region for region in raster)
            # An escalation must never turn an answer that would be accepted into a refused one.
            if not raster or (added and conflicts + added > MAX_RECOGNITION_CONFLICTS):
                receipt["reasonCodes"] = [*receipt["reasonCodes"], "ACTIVE_OCR_FAILED"]
                continue
            conflicts += added
            replaced[index] = raster
            receipt["executedRoute"] = "raster"
            receipt["reasonCodes"] = [*receipt["reasonCodes"], "ACTIVE_OCR_APPLIED"]
    finally:
        document.close()
    if not replaced:
        return text, regions
    merged: list[OcrRegion] = []
    done: set[int] = set()
    for region in regions:
        index = region["pageIndex0"]
        if index not in replaced:
            merged.append({**region, "order": len(merged)})
        elif index not in done:
            done.add(index)
            for raster_region in replaced[index]:
                merged.append({**raster_region, "order": len(merged)})
    return "\n".join(region["text"] for region in merged).strip(), merged


def with_gate_receipts(body: dict, gate_receipts: list[dict] | None, gateway: dict | None = None) -> dict:
    """Attach shadow receipts without touching the champion body.

    Optional and additive: present only when a signed gate context was
    issued. Older consumers ignore the field; every champion field is
    byte-identical with or without it.
    """
    if gate_receipts is not None:
        body["gateReceipts"] = gate_receipts
        if gateway:  # gatewayMode + gatewaySummary: empty (key-less) unless the gateway ran in SHADOW
            body.update(gateway)
    return body


def gate_read_indexes(page_count: int, skipped: dict[int, PageGeometryRefusal] | None) -> list[int]:
    """The pages that were read: the ones a gate receipt may be issued for."""
    return [index for index in range(page_count) if not skipped or index not in skipped]


def with_gate_partial(body: dict, skipped: dict[int, PageGeometryRefusal] | None) -> dict:
    """Mark an answer that left pages out, so it can never pass for a complete read.

    Present only when a signed gate request skipped a page; the result schema version is unchanged.
    """
    if skipped:
        body["gateSkippedPages"] = sorted(skipped)
        body["gatePartial"] = True
    return body


def normalized_mime(value: str | None) -> str:
    return (value or "").split(";", 1)[0].strip().casefold()


def copy_and_digest(upload: UploadFile) -> tuple[bytes, str]:
    digest = hashlib.sha256()
    chunks: list[bytes] = []
    total = 0
    while chunk := upload.file.read(1024 * 1024):
        total += len(chunk)
        if total > INPUT_BYTES_LIMIT:
            raise HTTPException(413, f"OCR source exceeds the {INPUT_BYTES_LIMIT // (1024 * 1024)} MiB Foundation cap")
        digest.update(chunk)
        chunks.append(chunk)
    if total < 1:
        raise HTTPException(422, "OCR source is empty")
    return b"".join(chunks), f"sha256:{digest.hexdigest()}"


def reject_non_pdf(filename: str | None, mime: str | None, payload: bytes) -> None:
    name = (filename or "").replace("\\", "/").split("/")[-1]
    suffix = name.rsplit(".", 1)[-1].casefold() if "." in name else ""
    declared = normalized_mime(mime)
    if declared not in {"application/pdf", "application/x-pdf"} or suffix not in {"", "pdf"}:
        raise HTTPException(422, "OCR source is not a PDF")
    if not payload.startswith(PDF_MAGIC):
        raise HTTPException(422, "OCR source is not a PDF")


# (page_number1, page_count, path, regions_for_that_page)
PageObserver = "object"


def read_pages(
    document, indexes, on_page=None, skipped: dict[int, PageGeometryRefusal] | None = None
) -> list[OcrRegion]:
    """Reads the given pages in order. `order` counts from 0 over these pages only.

    `skipped` is passed only for a signed gate request: a page whose line geometry is refused is then
    recorded in it and contributes no region. Without it the refusal propagates, exactly as before.
    """
    page_count = len(document)
    regions: list[OcrRegion] = []
    for index in indexes:
        page = document[index]
        textpage = page.get_textpage()
        try:
            text = textpage.get_text_bounded().strip()
            region = native_page_region(page, textpage, text, index, len(regions)) if text else None
        finally:
            textpage.close()
            page.close()
        if on_page is not None:
            on_page(index + 1, page_count, "native", [region] if region else [])
        if region:
            regions.append(region)
            continue
        # No usable embedded text on this page, whatever the other pages carry. The raster
        # pass re-reads it, so it reports the page again rather than leaving the observer
        # stuck on its empty native view. A page with usable native text is never rasterized.
        try:
            raster = raster_regions(document, on_page, (index,))
        except PageGeometryRefusal as refusal:
            if skipped is None:
                raise
            skipped[index] = refusal
            continue
        for raster_region in raster:
            regions.append({**raster_region, "order": len(regions)})
    return regions


def conflict_bound_for(skipped: dict[int, PageGeometryRefusal] | None) -> int:
    """`skipped` is a dict only for a signed gate request with the switch on; every other request keeps 128."""
    return MAX_RECOGNITION_CONFLICTS if skipped is None else GATE_MAX_RECOGNITION_CONFLICTS


def log_gate_read(
    page_count: int, skipped: dict[int, PageGeometryRefusal] | None, conflicts: int, conflict_bound: int
) -> None:
    """One counters-only line for a gate request that skipped a page or went past the customer conflict bound.

    Counts and 0-based page indexes only (at most 64 shown); no text, no bbox, no hash.
    """
    if skipped is None or not (skipped or conflicts > MAX_RECOGNITION_CONFLICTS):
        return
    OCR_LOG.info(
        "ocr_gate_read pages_read=%d pages_skipped=%d skipped_indexes=%s conflicts=%d conflict_bound=%d over_bound=%d",
        page_count - len(skipped), len(skipped), sorted(skipped)[:64], conflicts, conflict_bound,
        int(conflicts > conflict_bound),
    )


def extract_text(
    payload: bytes, on_page=None, skipped: dict[int, PageGeometryRefusal] | None = None
) -> tuple[str, int, list[OcrRegion]]:
    """Extracts text, optionally reporting each page as it is finished.

    The observer is the only thing added here. It receives a page as soon as that page is read,
    which is what makes a live view possible; it cannot change the result, and every existing
    caller passes nothing and gets exactly what it got before.
    """
    try:
        document = pdfium.PdfDocument(payload)
    except Exception as exc:
        raise HTTPException(422, "OCR renderer rejected this PDF") from exc
    try:
        page_count = len(document)
        if page_count < 1 or page_count > PAGES_LIMIT:
            raise HTTPException(422, "OCR source page count is not qualified")
        regions = read_pages(document, range(page_count), on_page, skipped)
        conflict_bound = conflict_bound_for(skipped)
        conflicts = sum("recognitionConflict" in region for region in regions)
        log_gate_read(page_count, skipped, conflicts, conflict_bound)
        if skipped and len(skipped) == page_count:
            # Nothing was read: refuse with the first page's own refusal, as a request without a gate would.
            raise next(iter(skipped.values()))
        text = "\n".join(region["text"] for region in regions).strip()
        # `skipped` is a dict only for a valid signed gate (shadow) request with the switch on: that request is
        # finished and marked in `ocr_result_body`; every other request is refused at the bound exactly as before.
        if conflicts > conflict_bound and skipped is None:
            raise HTTPException(422, "OCR recognition conflict count exceeds bound")
        if not text:
            raise HTTPException(422, "OCR source has no extractable text regions")
        return text, page_count, regions
    finally:
        document.close()


def extract_page_range(payload: bytes, start0: int, end0: int) -> tuple[int, int, list[OcrRegion]]:
    """Reads pages [start0, end0) of the document; the end stops at the last page.

    The document page bound is the same as for a whole-document request, so switching ranges on
    reads nothing a whole-document request would refuse. What changes is the empty page: a range
    whose pages carry no text is an answer (every page `no_text`), not a 422, because one blank
    page must not refuse the document it belongs to.
    """
    try:
        document = pdfium.PdfDocument(payload)
    except Exception as exc:
        raise HTTPException(422, "OCR renderer rejected this PDF") from exc
    try:
        page_count = len(document)
        if page_count < 1 or page_count > PAGES_LIMIT:
            raise HTTPException(422, "OCR source page count is not qualified")
        if start0 >= page_count:
            raise HTTPException(422, "OCR page range starts after the last page")
        end0 = min(end0, page_count)
        return page_count, end0, read_pages(document, range(start0, end0))
    finally:
        document.close()



class SidecarHealthHandler(BaseHTTPRequestHandler):
    def do_GET(self) -> None:
        path = self.path.split("?", 1)[0]
        if path not in {"/health", "/ping"}:
            self.send_response(404)
            self.end_headers()
            return
        # /ping is the readiness probe and carries the self-test verdict; /health is liveness only.
        status = ping_status() if path == "/ping" else 200
        body = b"" if status == 204 else b'{"status":"ok","port":8001,"ssh":false}' if status == 200 else b'{"status":"unqualified"}'
        self.send_response(status)
        self.send_header("content-type", "application/json")
        self.send_header("cache-control", "no-store")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, format: str, *args: object) -> None:
        return


def start_health_sidecar() -> None:
    listen = int(os.getenv("PORT") or str(LISTEN_PORT))
    health_port = int(os.getenv("PORT_HEALTH") or "8002")
    if health_port == listen:
        return
    server = HTTPServer(("0.0.0.0", health_port), SidecarHealthHandler)
    Thread(target=server.serve_forever, name="ocr-health-sidecar", daemon=True).start()


start_health_sidecar()

@asynccontextmanager
async def lifespan(_: FastAPI):
    # In the background so /ping can answer 204 while the models load and read the known page.
    Thread(target=warm_engines, name="ocr-self-test", daemon=True).start()
    yield


app = FastAPI(title=APP_NAME, docs_url=None, redoc_url=None, openapi_url=None, lifespan=lifespan)


@app.exception_handler(HTTPException)
async def http_exception_no_store(_: Request, exc: HTTPException) -> JSONResponse:
    headers = {"cache-control": "no-store"}
    if exc.headers:
        headers.update(exc.headers)
    return JSONResponse(status_code=exc.status_code, content={"detail": exc.detail}, headers=headers)


@app.get("/health")
def healthz() -> JSONResponse:
    return JSONResponse(
        content={
            "status": "ok",
            "port": LISTEN_PORT,
            "ssh": False,
            "gpu": cuda_available(),
            "engine": "rapidocr",
            "engineRelease": OCR_ENGINE_RELEASE,
            "modelSha256": OCR_MODEL_SHA256,
            "adaptiveKorean": True,
            # The value the same-row sort used at import time, so an operator can tell which replica runs with it.
            "rowMajorOrder": OCR_ROW_MAJOR_ORDER_ENABLED,
            "gatePageSkipEnabled": OCR_GATE_PAGE_SKIP_ENABLED,
            # Signed gate context key set this image accepts; read before setting TAVONEL_JEV_GATE_WORKER_CONTRACT.
            "gateContextContract": 2,
            # Gate modes this image accepts; "active" is the one that can change which read a page gets.
            "gateContextModes": ["shadow", "active"],
            # Availability alone says nothing about the actual model sessions or their output.
            "cudaSessionsSelected": _self_test["state"] == "passed",
            "recognitionSelfTest": dict(_self_test),
            # Whether a signed gate context could actually reach Jev from
            # this replica. Configuration presence only, never the key.
            "jevGateConfigured": bool(
                jev_gate.gate_config_from_env()["api_key"]
                and jev_gate.gate_config_from_env()["base_url"]
            ),
        },
        headers={"cache-control": "no-store"},
    )



@app.get("/ping", response_model=None)
def ping() -> JSONResponse | Response:
    status = ping_status()
    if status == 204:
        return Response(status_code=204, headers={"cache-control": "no-store"})
    if status != 200:
        return JSONResponse(status_code=status, content={"status": "unqualified"}, headers={"cache-control": "no-store"})
    return healthz()

NDJSON_MEDIA_TYPE: Final = "application/x-ndjson"
# One JSON document per line; the separator is the contract, so it is named rather than inlined.
NEWLINE: Final = chr(10)


def ocr_result_body(
    text: str, page_count: int, regions: list[OcrRegion], input_sha256: str,
    conflict_bound: int = MAX_RECOGNITION_CONFLICTS,
    gate_shadow: bool = False,
) -> dict:
    """The one place the result shape is written.

    Both the buffered response and the last line of the streamed response come from here, so a
    client that reads the stream and a client that reads the JSON are looking at the same object.
    Anything that qualifies one qualifies the other.

    `gate_shadow` is True only for a valid signed gate (shadow) request. Over the conflict bound such a request
    is answered instead of refused, and the answer carries `gatePartial` (plus counters-only
    `gateConflictsOverBound`) so the worker can never keep it as the customer's OCR result. Without it, the
    bound refuses exactly as before.
    """
    conflicted = [region for region in regions if "recognitionConflict" in region]
    over_bound = len(conflicted) > conflict_bound
    if over_bound and not gate_shadow:
        raise HTTPException(422, "OCR recognition conflict count exceeds bound")
    if conflicted and not OCR_CONFLICT_V3_ENABLED:
        raise HTTPException(422, "OCR recognition conflict requires qualified v3 reader")
    if conflicted:
        regions = [
            {**region, "recognitionConflict": {
                **region["recognitionConflict"], "sourceSha256": input_sha256,
            }} if "recognitionConflict" in region else region
            for region in regions
        ]
    return {
        "schemaVersion": "tavonel.ocr_result.v3" if OCR_CONFLICT_V3_ENABLED else "tavonel.ocr_result.v2",
        "status": "ok",
        "text": text,
        "pageCount": page_count,
        "inputSha256": input_sha256,
        "regions": regions,
        **({"recognitionConflictCount": len(conflicted)} if OCR_CONFLICT_V3_ENABLED else {}),
        **({"gatePartial": True, "gateConflictsOverBound": {"count": len(conflicted), "bound": conflict_bound}}
           if over_bound else {}),
    }


def page_range_body(page_count: int, start0: int, end0: int, regions: list[OcrRegion], input_sha256: str) -> dict:
    """One range of the document, in a schema that can never pass for a whole-document result.

    Regions are built and stamped by `ocr_result_body`, so the caller that joins the ranges in
    page order and renumbers `order` gets the regions a whole-document request returns. Every
    page in the range is listed: `ok` when it yielded a region, `no_text` when it yielded none.
    """
    result = ocr_result_body("", page_count, regions, input_sha256)
    read = {region["pageIndex0"] for region in result["regions"]}
    return {
        "schemaVersion": PAGE_RANGE_SCHEMA,
        "status": "ok",
        "resultSchemaVersion": result["schemaVersion"],
        "inputSha256": input_sha256,
        "pageCount": page_count,
        "pageRange": {"start0": start0, "end0": end0},
        "pages": [
            {"pageNumber1": index + 1, "pageStatus": "ok" if index in read else "no_text"}
            for index in range(start0, end0)
        ],
        "regions": result["regions"],
        **({"recognitionConflictCount": result["recognitionConflictCount"]} if "recognitionConflictCount" in result else {}),
    }


# The two response classes are a union, which FastAPI cannot turn into a response model;
# the endpoint returns Response objects directly, so there is no model to generate.
@app.post("/v1/ocr", response_model=None)
def ocr(
    request: Request,
    source: UploadFile = File(...),
    x_tavonel_input_sha256: str | None = Header(default=None),
    x_tavonel_ocr_timestamp: str | None = Header(default=None),
    x_tavonel_ocr_request_id: str | None = Header(default=None),
    x_tavonel_ocr_signature: str | None = Header(default=None),
    x_tavonel_ocr_page_range: str | None = Header(default=None),
    x_tavonel_ocr_gate_context: str | None = Header(default=None),
    x_tavonel_ocr_gate_signature: str | None = Header(default=None),
) -> JSONResponse | StreamingResponse:
    """Reads a PDF. Same contract as before, plus an optional per-page view of the reading.

    A client that asks for `application/x-ndjson` gets one line per page while the document is
    being read, and then the complete result as the final line -- the same object the buffered
    response returns. Every other client, including every client that exists today, sends no
    accept header we act on and receives exactly the JSON it received before.

    Authentication, the digest check and the PDF check all happen before either path begins, so
    streaming never becomes a way to get a partial answer out of an unqualified request.

    A request carrying `x-tavonel-ocr-page-range: start0-end0` (0-based, end exclusive) reads only
    those pages and answers with `page_range_body`, always as plain JSON. It is refused with 501
    unless `TAVONEL_OCR_PAGE_RANGES_ENABLED` is set.
    """
    expected_digest = require_authentication(
        x_tavonel_input_sha256,
        x_tavonel_ocr_timestamp,
        x_tavonel_ocr_request_id,
        x_tavonel_ocr_signature,
    )
    payload, actual_digest = copy_and_digest(source)
    try:
        if not hmac.compare_digest(expected_digest, actual_digest):
            raise HTTPException(422, "OCR source digest does not match the uploaded body")
        reject_non_pdf(source.filename, source.content_type, payload)
    finally:
        source.file.close()

    gate_context, gate_refusal = parse_gate_context(
        x_tavonel_ocr_gate_context,
        x_tavonel_ocr_gate_signature,
        x_tavonel_ocr_timestamp,
        x_tavonel_ocr_request_id,
        expected_digest,
    )

    if x_tavonel_ocr_page_range is not None:
        # The reader did not run, so this is unavailability rather than an answer about the PDF.
        if not OCR_PAGE_RANGES_ENABLED:
            raise HTTPException(501, "OCR page ranges are not enabled on this reader")
        match = PAGE_RANGE.fullmatch(x_tavonel_ocr_page_range)
        if not match or int(match[1]) >= int(match[2]):
            raise HTTPException(422, "OCR page range is invalid")
        page_count, end0, regions = extract_page_range(payload, int(match[1]), int(match[2]))
        gateway: dict = {}
        receipts = gate_shadow_receipts(
            payload, regions, range(int(match[1]), end0), gate_context, gate_refusal, gateway
        )
        _, regions = apply_active_routing(payload, "", regions, receipts, gate_context)
        return JSONResponse(
            content=with_gate_receipts(page_range_body(page_count, int(match[1]), end0, regions, expected_digest), receipts, gateway),
            headers={"cache-control": "no-store"},
        )

    # Only a request with a valid signed gate context may skip a page (and only when the switch is on).
    skipped: dict[int, PageGeometryRefusal] | None = (
        {} if gate_context is not None and OCR_GATE_PAGE_SKIP_ENABLED else None
    )
    wants_stream = NDJSON_MEDIA_TYPE in (request.headers.get("accept") or "").lower()
    if not wants_stream:
        text, page_count, regions = extract_text(payload, skipped=skipped)
        gateway = {}
        receipts = gate_shadow_receipts(
            payload, regions, gate_read_indexes(page_count, skipped), gate_context, gate_refusal, gateway
        )
        text, regions = apply_active_routing(payload, text, regions, receipts, gate_context)
        return JSONResponse(
            content=with_gate_partial(
                with_gate_receipts(ocr_result_body(text, page_count, regions, expected_digest, conflict_bound_for(skipped), gate_shadow=skipped is not None), receipts, gateway), skipped
            ),
            headers={"cache-control": "no-store"},
        )

    def lines() -> Iterator[bytes]:
        # The document is read on its own thread, which hands each page over the moment it is
        # done, so that page's line is on the wire while the next page is still being read.
        # Collecting the events and writing them after the last page made the first byte of an
        # 80-page stream arrive at 216.6 s (T7, PRODUCT-PATH-OCR-TIMING.md finding 5).
        # ponytail: a client that hangs up does not stop the read, exactly as before; it runs to
        # the end on that thread. Add a cancel flag checked between pages if that costs GPU time.
        handoff: Queue[dict | tuple[str, int, list[OcrRegion]] | BaseException] = Queue()

        def on_page(page_number1: int, page_count: int, path: str, regions: list[OcrRegion]) -> None:
            # What a reader can be shown about a page: where it is, how much was found, how
            # confident the reader is, and where on the page each line sits. No page is reported
            # before it has been read, and nothing is estimated.
            confidences = [r["confidence"] for r in regions]
            handoff.put({
                "schemaVersion": "tavonel.ocr_progress.v1",
                "type": "page",
                "pageNumber1": page_number1,
                "pageCount": page_count,
                "path": path,
                "regionCount": len(regions),
                "meanConfidence": round(sum(confidences) / len(confidences), 4) if confidences else 0.0,
                # The text travels with the geometry. It reaches the browser through a signed
                # read straight from the bucket, never through the application -- which is the
                # only property that mattered, and the one the read path keeps.
                "boxes": [
                    {
                        "bbox1000": r["bbox1000"],
                        "confidence": r["confidence"],
                        "text": r["text"][:400],
                        "regionId": r["regionId"],
                    }
                    for r in regions
                ],
            })

        def read() -> None:
            # Every way out of the read puts exactly one last item, so the stream never waits on
            # a reader that has already stopped.
            try:
                handoff.put(extract_text(payload, on_page, skipped))
            except BaseException as exc:  # noqa: BLE001 -- handed to the stream below, which raises it
                handoff.put(exc)

        Thread(target=read, name="ocr-stream-read", daemon=True).start()
        while True:
            item = handoff.get()
            if isinstance(item, dict):
                yield (json.dumps(item, ensure_ascii=False) + NEWLINE).encode("utf-8")
                continue
            if isinstance(item, HTTPException):
                # A refusal is part of the stream, not a broken connection. The status line is the
                # last thing a reader sees, and it says why.
                yield (json.dumps({
                    "schemaVersion": "tavonel.ocr_progress.v1",
                    "type": "refused",
                    "status": item.status_code,
                    "detail": item.detail,
                }, ensure_ascii=False) + NEWLINE).encode("utf-8")
                return
            if isinstance(item, BaseException):
                # Anything else is a fault, not an answer: it breaks the stream, as it always did.
                raise item
            text, page_count, regions = item
            gateway = {}
            receipts = gate_shadow_receipts(
                payload, regions, gate_read_indexes(page_count, skipped), gate_context, gate_refusal, gateway
            )
            text, regions = apply_active_routing(payload, text, regions, receipts, gate_context)
            body = with_gate_partial(
                with_gate_receipts(ocr_result_body(text, page_count, regions, expected_digest, conflict_bound_for(skipped), gate_shadow=skipped is not None), receipts, gateway), skipped
            )
            yield (json.dumps(body, ensure_ascii=False) + NEWLINE).encode("utf-8")
            return

    return StreamingResponse(lines(), media_type=NDJSON_MEDIA_TYPE, headers={"cache-control": "no-store"})
