"""CPU raster OCR worker. A separate CPU qualification; it never stands in for the GPU worker."""

from __future__ import annotations

import base64
import ctypes
import hashlib
import hmac
import math
import os
import re
from contextlib import asynccontextmanager
from datetime import UTC, datetime
from importlib import metadata
from pathlib import Path
from threading import Lock, Thread
from time import monotonic
from typing import Final, NotRequired, TypedDict

import pypdfium2 as pdfium
import pypdfium2.raw as pdfium_c
from fastapi import FastAPI, File, Header, HTTPException, Request, UploadFile
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse, Response
from starlette.exceptions import HTTPException as StarletteHTTPException

APP_NAME: Final = "tavonel-foundation-ocr-cpu-raster"
LISTEN_PORT: Final = 8001
SIGNATURE_TTL_SECONDS: Final = 300
MAX_INPUT_BYTES: Final = 18 * 1024 * 1024
MAX_PAGES: Final = 80
REQUEST_ID: Final = re.compile(r"^[A-Za-z0-9_-]{16,160}$")

PDF_MAGIC: Final = b"%PDF"
RENDER_SCALE: Final = 2.0
# Native text boxes are mapped onto a square device this many units per side, then normalized.
DEVICE_UNITS: Final = 100_000
# Raster budgets, checked for every page that would be rasterized before any page is rendered.
# Sizes are counted as the renderer allocates them: ceil(points * RENDER_SCALE) per side.
MAX_RASTER_SIDE_PX: Final = 8192
# 16 MiP per page: an A1 page (1684 x 2384 pt) still fits at RENDER_SCALE.
MAX_RASTER_PAGE_PIXELS: Final = 16 * 1024 * 1024
# 4 MiP for each of MAX_PAGES pages (an A3 page is about 4.0 MP at RENDER_SCALE), across the document.
MAX_RASTER_TOTAL_PIXELS: Final = MAX_PAGES * 4 * 1024 * 1024
PAGE_GEOMETRY_REFUSAL: Final = "OCR source page geometry is not qualified"
OCR_ENGINE_RELEASE: Final = "rapidocr-3.9.2-ko-pass-nocls-v3-cpu-raster-selftest"
# This CPU capability is separate from GPU qualification. The CDR must also require
# a completed-read binding before it accepts v3 or a create-once persisted winner.
OCR_CONFLICT_V3_ENABLED: Final = os.getenv("TAVONEL_OCR_CONFLICT_V3_ENABLED") == "true"
# Off by default: it renumbers regions (regionId and `order` follow the sort), so it changes identities
# and the `sourceRegionsSha256` an approved table profile binds. Turn it on only with a recompile plan.
OCR_ROW_MAJOR_ORDER_ENABLED: Final = os.getenv("TAVONEL_OCR_ROW_MAJOR_ORDER_ENABLED") == "true"
# Same pinned weights as the GPU worker; materialize_models.py checks them at image build time.
OCR_MODEL_FILES: Final = {
    "general-det": ("PP-OCRv6_det_small.onnx", "090f04abcd9d9a7498bc4ebf677e4cb9bdce1fe4197ddb7e529f1ef44e1ff94f"),
    "general-rec": ("PP-OCRv6_rec_small.onnx", "6f327246b50388f3c176ae304bd95767ea6dc0c9ae92153ef8cbe210b3c14884"),
    "korean-rec": ("korean_PP-OCRv5_rec_mobile.onnx", "cd6e2ea50f6943ca7271eb8c56a877a5a90720b7047fe9c41a2e541a25773c9b"),
}
OCR_MODEL_SHA256: Final = {label: digest for label, (_, digest) in OCR_MODEL_FILES.items()}
RECOGNIZER_IDENTITIES: Final = {
    "general-ppocrv6": "sha256:" + OCR_MODEL_SHA256["general-rec"],
    "korean-ppocrv5": "sha256:" + OCR_MODEL_SHA256["korean-rec"],
}
PINNED_RUNTIME: Final = {"onnxruntime": "1.20.1", "rapidocr": "3.9.2"}
FORBIDDEN_RUNTIME: Final = ("onnxruntime-gpu", "onnxruntime-directml", "onnxruntime-openvino")
CPU_PROVIDER: Final = "CPUExecutionProvider"
ACCELERATOR_PROVIDER_MARKERS: Final = ("cuda", "tensorrt", "rocm", "migraphx", "dml", "coreml", "openvino", "cann", "qnn")
CPU_ENGINE_PARAMS: Final = {"EngineConfig.onnxruntime.use_cuda": False}
SELF_TEST_LINES: Final = ("TAVONEL OCR SELF TEST", "Quality gate 0123456789")
SELF_TEST_MIN_CONFIDENCE: Final = 0.9
# Drawing coordinates of the known page, in PDF points (origin at the bottom left).
SELF_TEST_PAGE_POINTS: Final = (612, 792)
SELF_TEST_FONT_SIZE: Final = 28
SELF_TEST_LEFT: Final = 72
SELF_TEST_FIRST_BASELINE: Final = 720
SELF_TEST_LINE_STEP: Final = 60
# Share of a known line's box that must fall inside that line's expected region.
SELF_TEST_MIN_REGION_SHARE: Final = 0.6
# Share of dark pixels below which a rendered page is treated as blank rather than as text.
SELF_TEST_MIN_INK: Final = 0.001
# The shared angle classifier flips upright Hangul lines 180 degrees. Rendered PDF lines are
# upright, so the Korean pass skips it (same behavior as the GPU worker).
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


def recognition_candidate(engine_id: str, line: RasterLine) -> dict:
    text = line.get("rawText", line["text"])
    polygon = line["polygon"]
    confidence = line["confidence"]
    if (
        type(text) is not str or not text.strip() or len(text) > 2000
        or not 3 <= len(polygon) <= 8
        or any(
            type(point) is not list or len(point) != 2
            or any(type(value) not in (float, int) or not math.isfinite(value) or value < 0 for value in point)
            for point in polygon
        )
        or type(confidence) not in (float, int) or not math.isfinite(confidence)
        or not 0 <= confidence <= 1
    ):
        raise HTTPException(422, "OCR recognition candidate is not qualified")
    return {
        "engineId": engine_id,
        "modelSha256": RECOGNIZER_IDENTITIES[engine_id],
        "text": text,
        "confidence": confidence,
        "polygon": [point.copy() for point in polygon],
    }


def installed_version(distribution: str) -> str | None:
    try:
        return metadata.version(distribution)
    except metadata.PackageNotFoundError:
        return None


def require_cpu_runtime() -> None:
    """The installed runtime must be the pinned CPU-only build; an accelerator build is a different runtime."""
    for distribution in FORBIDDEN_RUNTIME:
        if installed_version(distribution) is not None:
            raise RuntimeError(f"{distribution} is installed; only the CPU onnxruntime build is qualified")
    for distribution, pinned in PINNED_RUNTIME.items():
        if installed_version(distribution) != pinned:
            raise RuntimeError(f"{distribution}=={pinned} is required")
    import onnxruntime as ort

    available = list(ort.get_available_providers())
    if CPU_PROVIDER not in available:
        raise RuntimeError("onnxruntime does not offer CPUExecutionProvider")
    accelerators = [p for p in available if any(marker in p.lower() for marker in ACCELERATOR_PROVIDER_MARKERS)]
    if accelerators:
        raise RuntimeError(f"onnxruntime offers accelerator providers {accelerators}; only the CPU build is qualified")


def rapidocr_model_dir() -> Path:
    import rapidocr

    return Path(rapidocr.__file__).parent / "models"


def verify_model_files() -> None:
    """Every pinned weight must already be in the image. A missing file would make RapidOCR download it."""
    model_dir = rapidocr_model_dir()
    for name, expected in OCR_MODEL_FILES.values():
        path = model_dir / name
        if not path.is_file():
            raise RuntimeError(f"RapidOCR model {name} is not materialized; runtime downloads are refused")
        if hashlib.sha256(path.read_bytes()).hexdigest() != expected:
            raise RuntimeError(f"RapidOCR model digest mismatch: {name}")


def model_snapshot() -> dict[str, tuple[int, int]]:
    model_dir = rapidocr_model_dir()
    if not model_dir.is_dir():
        return {}
    return {
        str(path.relative_to(model_dir)): (path.stat().st_size, path.stat().st_mtime_ns)
        for path in model_dir.rglob("*")
        if path.is_file()
    }


def require_cpu_sessions(label: str, engine) -> None:
    # A GPU or other accelerator session is a different, unqualified runtime. Never accept it.
    for name, stage in (("detection", "text_det"), ("classification", "text_cls"), ("recognition", "text_rec")):
        providers = list(getattr(engine, stage).session.session.get_providers())
        if providers != [CPU_PROVIDER]:
            raise RuntimeError(f"RapidOCR {label} {name} session did not select only CPUExecutionProvider: {providers}")


def self_test_pdf() -> bytes:
    """A one-page PDF of known text, drawn with a PDFium built-in font so it needs no font files."""
    operators = "".join(
        f"BT /F1 {SELF_TEST_FONT_SIZE} Tf {SELF_TEST_LEFT} {SELF_TEST_FIRST_BASELINE - SELF_TEST_LINE_STEP * index} Td"
        f" ({line}) Tj ET\n"
        for index, line in enumerate(SELF_TEST_LINES)
    ).encode("ascii")
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 %d %d] /Contents 4 0 R"
        b" /Resources << /Font << /F1 5 0 R >> >> >>" % SELF_TEST_PAGE_POINTS,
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


def render_page(page):
    bitmap = page.render(scale=RENDER_SCALE)
    try:
        return bitmap.to_pil()
    finally:
        bitmap.close()


def self_test_image():
    # Rendered exactly like a scanned page, so the check covers the same pixels-to-text path.
    document = pdfium.PdfDocument(self_test_pdf())
    try:
        page = document[0]
        try:
            return render_page(page)
        finally:
            page.close()
    finally:
        document.close()


def ink_fraction(image) -> float:
    gray = image.convert("L")
    histogram = gray.histogram()
    return sum(histogram[:128]) / max(1, gray.width * gray.height)


def self_test_regions() -> list[tuple[float, float, float, float]]:
    """Broad (left, top, right, bottom) page fractions where each known line must be read.

    Derived from the drawing coordinates in `self_test_pdf`, not from OCR output. Horizontally the
    page inside half the left margin: the text starts at the margin and ends well short of the right
    edge. Vertically one line step centered on the glyphs' middle (baseline minus a third of the font
    size), so neighboring lines' bands touch but never overlap.
    """
    page_width, page_height = SELF_TEST_PAGE_POINTS
    margin = SELF_TEST_LEFT / 2
    regions = []
    for index in range(len(SELF_TEST_LINES)):
        baseline_from_top = page_height - (SELF_TEST_FIRST_BASELINE - SELF_TEST_LINE_STEP * index)
        middle = baseline_from_top - SELF_TEST_FONT_SIZE / 3
        regions.append((
            margin / page_width,
            (middle - SELF_TEST_LINE_STEP / 2) / page_height,
            (page_width - margin) / page_width,
            (middle + SELF_TEST_LINE_STEP / 2) / page_height,
        ))
    return regions


def share_inside(line: RasterLine, region: tuple[float, float, float, float], width: int, height: int) -> float:
    """Fraction of the line's box that lies inside a page-fraction region of a width x height image."""
    left, top, right, bottom = _bounds(line)
    area = (right - left) * (bottom - top)
    if not area > 0:
        return 0.0
    x1, y1, x2, y2 = region[0] * width, region[1] * height, region[2] * width, region[3] * height
    overlap = max(0.0, min(right, x2) - max(left, x1)) * max(0.0, min(bottom, y2) - max(top, y1))
    return overlap / area


def self_test_failure(label: str, lines: list[RasterLine], width: int, height: int) -> str | None:
    """Why a known page was misread, or None. `status: ok` must never carry text like this."""
    read = {" ".join(line["text"].split()): line for line in lines}
    for expected, region in zip(SELF_TEST_LINES, self_test_regions(), strict=True):
        if expected not in read:
            return f"{label} engine read {sorted(read)!r} instead of {expected!r}"
        line = read[expected]
        if line["confidence"] < SELF_TEST_MIN_CONFIDENCE:
            return f"{label} engine read {expected!r} at confidence {line['confidence']:.3f}"
        share = share_inside(line, region, width, height)
        if share < SELF_TEST_MIN_REGION_SHARE:
            return f"{label} engine read {expected!r} outside its expected region ({share:.2f} inside)"
    return None


def rapidocr_engines():
    """Both engines, once they have loaded on CPU only and read a known rendered page correctly.

    The engines are not used for any request until the pixel self-test passes, and a failed
    self-test is final for this worker. Callers hold `_engine_lock`.
    """
    global _general_rapidocr, _korean_rapidocr
    if _self_test["state"] == "failed":
        raise HTTPException(503, "OCR recognition self-test did not pass")
    if _general_rapidocr is None or _korean_rapidocr is None:
        try:
            require_cpu_runtime()
            verify_model_files()
            from rapidocr import LangRec, ModelType, OCRVersion, RapidOCR

            before = model_snapshot()
            engines = {
                "general": RapidOCR(params=dict(CPU_ENGINE_PARAMS)),
                "korean": RapidOCR(
                    params={
                        **CPU_ENGINE_PARAMS,
                        "Rec.lang_type": LangRec.KOREAN,
                        "Rec.model_type": ModelType.MOBILE,
                        "Rec.ocr_version": OCRVersion.PPOCRV5,
                    }
                ),
            }
            if model_snapshot() != before:
                raise RuntimeError("RapidOCR changed its model directory while loading; runtime downloads are refused")
            image = self_test_image()
            if ink_fraction(image) < SELF_TEST_MIN_INK:
                raise RuntimeError("Self-test page rendered without visible pixels")
            for label, engine in engines.items():
                require_cpu_sessions(label, engine)
                options = KOREAN_PASS_OPTIONS if label == "korean" else {}
                failure = self_test_failure(label, rapidocr_lines(engine, image, **options), *image.size)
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
    # 200 ready, 204 still initializing, anything else unhealthy.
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
        rows.append({
            "polygon": points, "text": text.strip(), "rawText": text,
            "confidence": max(0.0, min(1.0, float(score))),
        })
    return rows


def _script_counts(value: str) -> dict[str, int]:
    return {
        "hangul": len(re.findall(r"[가-힣]", value)),
        "han": len(re.findall(r"[一-鿿]", value)),
        "kana": len(re.findall(r"[぀-ヿ]", value)),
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
    if general_counts["kana"] or (
        general_counts["han"] >= korean_counts["hangul"]
        and general["confidence"] + 0.05 >= korean["confidence"]
    ):
        return False
    general_alnum = general_counts["latin"] + general_counts["digits"]
    korean_alnum = korean_counts["latin"] + korean_counts["digits"]
    if not general_counts["han"] and general["confidence"] > korean["confidence"] + 0.02:
        return False
    return korean_alnum >= 0.8 * general_alnum or korean["confidence"] >= general["confidence"] + 0.05


def merge_korean_lines(general: list[RasterLine], korean: list[RasterLine]) -> list[RasterLine]:
    """Replace only geometry-matched lines with materially better Hangul recognition (as the GPU worker)."""
    # Preserve the original v2 matching and selection for every clean input,
    # including duplicate/ambiguous geometry. Any genuine matched engine
    # disagreement must refuse rather than disappear into the legacy merge.
    if not OCR_CONFLICT_V3_ENABLED and any(
        _intersection_over_union(general_line, korean_line) >= 0.45
        and general_line.get("rawText", general_line["text"])
        != korean_line.get("rawText", korean_line["text"])
        for general_line in general for korean_line in korean
    ):
        raise HTTPException(422, "OCR recognition conflict requires qualified v3 reader")
    matched_korean: set[int] = set()
    merged: list[RasterLine] = []
    for general_line in general:
        candidates = sorted(
            (
                (_intersection_over_union(general_line, korean_line), index, korean_line)
                for index, korean_line in enumerate(korean)
                if OCR_CONFLICT_V3_ENABLED or index not in matched_korean
            ),
            reverse=True,
            key=lambda item: item[0],
        )
        if candidates and candidates[0][0] >= 0.45:
            if OCR_CONFLICT_V3_ENABLED and len(candidates) > 1 and candidates[1][0] >= 0.45:
                raise HTTPException(422, "OCR engine geometry match is ambiguous")
            _, index, korean_line = candidates[0]
            if OCR_CONFLICT_V3_ENABLED and index in matched_korean:
                raise HTTPException(422, "OCR engine geometry match is reused")
            matched_korean.add(index)
            selected = korean_line if _prefer_korean(general_line, korean_line) else general_line
            general_raw = general_line.get("rawText", general_line["text"])
            korean_raw = korean_line.get("rawText", korean_line["text"])
            if general_raw != korean_raw:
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


def normalized_bbox(left: float, top: float, right: float, bottom: float, width: float, height: float) -> list[int] | None:
    if width <= 0 or height <= 0:
        return None
    x1 = max(0, min(999, round(1000 * left / width)))
    y1 = max(0, min(999, round(1000 * top / height)))
    x2 = max(x1 + 1, min(1000, round(1000 * right / width)))
    y2 = max(y1 + 1, min(1000, round(1000 * bottom / height)))
    return [x1, y1, x2, y2]


def raster_page_regions(page, index: int, order: int, *, qualified_table=None,
                        source_payload=None, approved_profile_sha256=None) -> list[OcrRegion]:
    """Reads one scanned or image-only page from its rendered pixels."""
    binding_requested = any(value is not None for value in (
        qualified_table, source_payload, approved_profile_sha256))
    if binding_requested:
        validate_table_input(qualified_table, approved_profile_sha256=approved_profile_sha256,
                             source_payload=source_payload, page_index0=index)
    image = render_page(page)
    if binding_requested and list(image.size) != qualified_table["pageSizePixels"]:
        raise TableBindingError("Rendered page dimensions do not match the profile")
    with _engine_lock:
        general_engine, korean_engine = rapidocr_engines()
        # The Korean pass always runs: the general recognizer drops Hangul lines without a trace.
        lines = merge_korean_lines(
            rapidocr_lines(general_engine, image),
            rapidocr_lines(korean_engine, image, **KOREAN_PASS_OPTIONS),
        )
    width, height = image.size
    regions: list[OcrRegion] = []
    conflicts_by_id: dict[str, tuple[str, dict]] = {}
    for line_index, line in enumerate(lines):
        xs = [point[0] for point in line["polygon"]]
        ys = [point[1] for point in line["polygon"]]
        bbox = normalized_bbox(min(xs), min(ys), max(xs), max(ys), width, height)
        if not line["text"] or bbox is None:
            continue
        region: OcrRegion = {
            "regionId": f"ocr-p{index + 1:04d}-l{line_index + 1:05d}",
            "pageIndex0": index,
            "pageNumber1": index + 1,
            "order": order + len(regions),
            "blockType": "paragraph",
            "text": line["text"],
            "bbox1000": bbox,
            "confidence": line["confidence"],
            "authority": "informal",
        }
        if "recognitionCandidates" in line:
            if not OCR_CONFLICT_V3_ENABLED:
                raise HTTPException(422, "OCR recognition conflict requires qualified v3 reader")
            raw_text = line.get("rawText", line["text"])
            if not any(
                candidate["text"] == raw_text and candidate["confidence"] == line["confidence"]
                for candidate in line["recognitionCandidates"]
            ):
                raise HTTPException(422, "OCR selected recognition is not a preserved candidate")
            conflicts_by_id[region["regionId"]] = (raw_text, {
                "regionId": region["regionId"],
                "pageIndex0": index,
                "bbox1000": bbox,
                "candidates": line["recognitionCandidates"],
            })
        regions.append(region)
    if binding_requested:
        regions, _ = apply_bound_table(
            regions, profile=qualified_table, approved_profile_sha256=approved_profile_sha256,
            source_payload=source_payload, page_index0=index, page_size_pixels=image.size,
        )
    # The approved table profile hashes the exact legacy source regions before
    # reordering. Bind v3 evidence by immutable region ID only after that check.
    for region in regions:
        evidence = conflicts_by_id.get(region["regionId"])
        if evidence is not None:
            region["text"], region["recognitionConflict"] = evidence
    return regions


def displayed_bounds(page, left: float, bottom: float, right: float, top: float) -> tuple[int, int, int, int] | None:
    """A page-space rectangle as (left, top, right, bottom) on the displayed page, in DEVICE_UNITS.

    Text rectangles are in PDF user space: they carry the MediaBox origin, ignore the CropBox and
    are not rotated. PDFium's own page-to-device transform, the one the renderer uses, applies all
    three, so native boxes land in the same frame as raster boxes and as the page a reader sees.
    """
    device_x, device_y = ctypes.c_int(), ctypes.c_int()
    xs, ys = [], []
    for x, y in ((left, bottom), (left, top), (right, bottom), (right, top)):
        mapped = pdfium_c.FPDF_PageToDevice(
            page.raw, 0, 0, DEVICE_UNITS, DEVICE_UNITS, 0, x, y, ctypes.byref(device_x), ctypes.byref(device_y)
        )
        if not mapped:
            return None
        xs.append(device_x.value)
        ys.append(device_y.value)
    return min(xs), min(ys), max(xs), max(ys)


def native_page_region(page, textpage, text: str, page_index: int, order: int) -> OcrRegion | None:
    # `text` is get_text_bounded() over the page bounding box (MediaBox intersected with CropBox), but count_rects()
    # covers the whole page. Only the visible part of each rectangle describes that text, so each is
    # clipped to the same box and rectangles wholly outside it (text nobody sees) are dropped.
    box_left, box_bottom, box_right, box_top = page.get_bbox()
    rectangles = []
    for index in range(textpage.count_rects()):
        rect_left, rect_bottom, rect_right, rect_top = textpage.get_rect(index)
        clipped = (max(rect_left, box_left), max(rect_bottom, box_bottom), min(rect_right, box_right), min(rect_top, box_top))
        if clipped[0] < clipped[2] and clipped[1] < clipped[3]:
            rectangles.append(clipped)
    if not rectangles:
        return None
    left = min(rectangle[0] for rectangle in rectangles)
    bottom = min(rectangle[1] for rectangle in rectangles)
    right = max(rectangle[2] for rectangle in rectangles)
    top = max(rectangle[3] for rectangle in rectangles)
    bounds = displayed_bounds(page, left, bottom, right, top)
    # Never clamp a native box onto the page: one that maps off the displayed page is not this
    # text's location, so the page gets no native region (and is read from its pixels instead).
    if bounds is None or min(bounds) < 0 or max(bounds) > DEVICE_UNITS:
        return None
    bbox = normalized_bbox(*bounds, DEVICE_UNITS, DEVICE_UNITS)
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


def normalized_mime(value: str | None) -> str:
    return (value or "").split(";", 1)[0].strip().casefold()


def copy_and_digest(upload: UploadFile) -> tuple[bytes, str]:
    digest = hashlib.sha256()
    chunks: list[bytes] = []
    total = 0
    while chunk := upload.file.read(1024 * 1024):
        total += len(chunk)
        if total > MAX_INPUT_BYTES:
            raise HTTPException(413, "OCR source exceeds the 18 MiB Foundation cap")
        digest.update(chunk)
        chunks.append(chunk)
    if total < 1:
        raise HTTPException(422, "OCR source is empty")
    return b"".join(chunks), f"sha256:{digest.hexdigest()}"


def reject_non_pdf(filename: str | None, mime: str | None, payload: bytes) -> None:
    name = (filename or "").replace("\\", "/").split("/")[-1]
    suffix = name.rsplit(".", 1)[-1].casefold() if "." in name else ""
    if normalized_mime(mime) not in {"application/pdf", "application/x-pdf"} or suffix not in {"", "pdf"}:
        raise HTTPException(422, "OCR source is not a PDF")
    if not payload.startswith(PDF_MAGIC):
        raise HTTPException(422, "OCR source is not a PDF")


def page_points(page) -> tuple[float, float]:
    """The page size in points; refused unless both sides are finite and positive."""
    try:
        width, height = (float(value) for value in page.get_size())
    except (TypeError, ValueError) as exc:
        raise HTTPException(422, PAGE_GEOMETRY_REFUSAL) from exc
    if not (math.isfinite(width) and math.isfinite(height) and width > 0 and height > 0):
        raise HTTPException(422, PAGE_GEOMETRY_REFUSAL)
    return width, height


def raster_pixels(width: float, height: float) -> int:
    """Pixels one render at RENDER_SCALE allocates, rounded up like the renderer; refused over the bounds."""
    sides = []
    for points in (width, height):
        scaled = points * RENDER_SCALE
        # Checked before rounding, so NaN or an overflowed side never reaches math.ceil.
        if not 0 < scaled <= MAX_RASTER_SIDE_PX:
            raise HTTPException(422, PAGE_GEOMETRY_REFUSAL)
        sides.append(math.ceil(scaled))
    pixels = sides[0] * sides[1]
    if pixels > MAX_RASTER_PAGE_PIXELS:
        raise HTTPException(422, PAGE_GEOMETRY_REFUSAL)
    return pixels


def extract_text(payload: bytes, *, _development_profile_registry=None) -> tuple[str, int, list[OcrRegion]]:
    """Pages with embedded text keep it; scanned or image-only pages are rasterized and read on CPU."""
    development_profiles = None
    if _development_profile_registry is not None:
        if type(payload) is not bytes or not payload:
            raise TableBindingError("Development profiles require immutable input bytes")
        input_digest = "sha256:" + hashlib.sha256(payload).hexdigest()
        development_profiles = _development_profile_registry.get(input_digest)
        if development_profiles is None:
            raise TableBindingError("Input has no reviewed development profile")
    try:
        document = pdfium.PdfDocument(payload)
    except Exception as exc:
        raise HTTPException(422, "OCR renderer rejected this PDF") from exc
    try:
        page_count = len(document)
        if page_count < 1 or page_count > MAX_PAGES:
            raise HTTPException(422, "OCR source page count is not qualified")
        if development_profiles is not None:
            if set(development_profiles) != set(range(page_count)):
                raise TableBindingError("Document pages do not match the reviewed development registry")
            # Qualify every selected profile before the first render or OCR.
            for index in range(page_count):
                profile, approved_digest = development_profiles[index]
                validate_table_input(profile, approved_profile_sha256=approved_digest,
                                     source_payload=payload, page_index0=index)
        # Every page is checked before the first render, so a later unsafe page refuses the whole
        # document. Reading the text layer renders nothing, so only pages without one are budgeted.
        native: list[OcrRegion | None] = []
        total_pixels = 0
        for index in range(page_count):
            page = document[index]
            try:
                width, height = page_points(page)
                textpage = page.get_textpage()
                try:
                    text = textpage.get_text_bounded().strip()
                    region = native_page_region(page, textpage, text, index, 0) if text else None
                finally:
                    textpage.close()
                if region is None:
                    total_pixels += raster_pixels(width, height)
                    if total_pixels > MAX_RASTER_TOTAL_PIXELS:
                        raise HTTPException(422, PAGE_GEOMETRY_REFUSAL)
                native.append(region)
            finally:
                page.close()
        regions: list[OcrRegion] = []
        for index, region in enumerate(native):
            if region is not None:
                if development_profiles is not None:
                    raise TableBindingError("Reviewed development fixture requires a raster-only page")
                regions.append({**region, "order": len(regions)})
                continue
            page = document[index]
            try:
                if development_profiles is None:
                    regions.extend(raster_page_regions(page, index, len(regions)))
                else:
                    profile, approved_digest = development_profiles[index]
                    # This is the same immutable payload used to create document.
                    regions.extend(raster_page_regions(
                        page, index, len(regions), qualified_table=profile,
                        source_payload=payload, approved_profile_sha256=approved_digest,
                    ))
            finally:
                page.close()
        text = "\n".join(region["text"] for region in regions).strip()
        if not text:
            raise HTTPException(422, "OCR source has no extractable text regions")
        return text, page_count, regions
    finally:
        document.close()


@asynccontextmanager
async def lifespan(_: FastAPI):
    # In the background so /ping can answer 204 while the models load and read the known page.
    Thread(target=warm_engines, name="ocr-cpu-self-test", daemon=True).start()
    yield


app = FastAPI(title=APP_NAME, docs_url=None, redoc_url=None, openapi_url=None, lifespan=lifespan)
NO_STORE: Final = {"cache-control": "no-store"}


# Starlette's base class also covers routing 404/405 responses.
@app.exception_handler(StarletteHTTPException)
async def http_exception_no_store(_: Request, exc: StarletteHTTPException) -> JSONResponse:
    headers = dict(NO_STORE)
    if exc.headers:
        headers.update(exc.headers)
    return JSONResponse(status_code=exc.status_code, content={"detail": exc.detail}, headers=headers)


@app.exception_handler(RequestValidationError)
async def validation_error_no_store(_: Request, __: RequestValidationError) -> JSONResponse:
    # Field errors can echo submitted values, so only a fixed message is returned.
    return JSONResponse(status_code=422, content={"detail": "OCR request is malformed"}, headers=dict(NO_STORE))


@app.exception_handler(Exception)
async def unexpected_exception_no_store(_: Request, __: Exception) -> JSONResponse:
    # Never echo exception text: it could carry source-derived content.
    return JSONResponse(status_code=500, content={"detail": "OCR worker failed"}, headers=dict(NO_STORE))


@app.get("/health")
def healthz() -> JSONResponse:
    passed = _self_test["state"] == "passed"
    return JSONResponse(
        content={
            "status": "ok",
            "service": APP_NAME,
            "port": LISTEN_PORT,
            "ssh": False,
            # CPU qualification only; this worker is never evidence for the GPU worker.
            "qualification": "cpu-raster-ocr",
            "accelerator": "cpu",
            "gpu": False,
            "engine": "rapidocr",
            "engineRelease": OCR_ENGINE_RELEASE,
            "modelSha256": OCR_MODEL_SHA256,
            "adaptiveKorean": True,
            # The value the same-row sort used at import time, so an operator can tell which replica runs with it.
            "rowMajorOrder": OCR_ROW_MAJOR_ORDER_ENABLED,
            "executionProvider": CPU_PROVIDER if passed else None,
            "cpuSessionsSelected": passed,
            "ready": passed,
            "recognitionSelfTest": dict(_self_test),
        },
        headers=dict(NO_STORE),
    )


@app.get("/ping", response_model=None)
def ping() -> JSONResponse | Response:
    status = ping_status()
    if status == 204:
        return Response(status_code=204, headers=dict(NO_STORE))
    if status != 200:
        return JSONResponse(status_code=status, content={"status": "unqualified"}, headers=dict(NO_STORE))
    return healthz()


def ocr_result_body(text: str, page_count: int, regions: list[OcrRegion], input_sha256: str) -> dict:
    conflicted = [region for region in regions if "recognitionConflict" in region]
    if len(conflicted) > 128:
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
    }


@app.post("/v1/ocr")
def ocr(
    source: UploadFile = File(...),
    x_tavonel_input_sha256: str | None = Header(default=None),
    x_tavonel_ocr_timestamp: str | None = Header(default=None),
    x_tavonel_ocr_request_id: str | None = Header(default=None),
    x_tavonel_ocr_signature: str | None = Header(default=None),
) -> JSONResponse:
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
    text, page_count, regions = extract_text(payload)
    return JSONResponse(content=ocr_result_body(text, page_count, regions, expected_digest), headers=dict(NO_STORE))


"""Opt-in ordering for an operator-qualified ruled table, after source region IDs exist.

No OCR, text correction, cell-value concatenation, diagram-wide sorting or automatic
table qualification occurs here. Unqualified/ambiguous rows retain their input slots.
"""
from copy import deepcopy
import math


def qualified_table_order(regions, *, page_index0, bbox1000, rulings_y1000, columns=7):
    original = deepcopy(regions)
    report = {"qualified": False, "rows": [], "deferred": []}
    if (type(page_index0) is not int or type(columns) is not int or not 2 <= columns <= 32
            or len(bbox1000) != 4 or len(rulings_y1000) < 3):
        raise ValueError("Explicit page, bounded table and at least two ruled bands required")
    values = [*bbox1000, *rulings_y1000]
    if any(type(value) not in (float, int) or not math.isfinite(value) for value in values):
        raise ValueError("Table geometry must be finite numeric data")
    x1, y1, x2, y2 = bbox1000
    if not 0 <= x1 < x2 <= 1000 or not 0 <= y1 < y2 <= 1000:
        raise ValueError("Table ROI is outside the displayed page")
    rules = list(rulings_y1000)
    if any(a >= b for a, b in zip(rules, rules[1:])) or rules[0] < y1 or rules[-1] > y2:
        raise ValueError("Rulings must be ordered inside the qualified ROI")
    if len({r["regionId"] for r in regions}) != len(regions):
        raise ValueError("Source region identities must be unique")
    bands = [[] for _ in rules[:-1]]
    centers = [(a + b) / 2 for a, b in zip(rules, rules[1:])]
    unsafe = set()
    for index, region in enumerate(regions):
        if region["pageIndex0"] != page_index0:
            continue
        left, top, right, bottom = region["bbox1000"]
        if not (x1 <= left < right <= x2 and y1 <= top < bottom <= y2):
            continue
        cy = (top + bottom) / 2
        matches = [row for row, (a, b) in enumerate(zip(rules, rules[1:])) if a <= cy < b]
        if not matches:
            continue
        row = matches[0]
        bands[row].append(index)
        spanned = {number for number, center in enumerate(centers) if top <= center <= bottom}
        if len(spanned) > 1:
            unsafe.update(spanned | {row})

    def cells(indices):
        groups = []
        for index in sorted(indices, key=lambda i: regions[i]["bbox1000"][0]):
            left, _, right, _ = regions[index]["bbox1000"]
            matching = []
            for number, group in enumerate(groups):
                gl = min(regions[i]["bbox1000"][0] for i in group)
                gr = max(regions[i]["bbox1000"][2] for i in group)
                overlap = max(0, min(right, gr) - max(left, gl))
                if overlap >= 0.6 * min(right - left, gr - gl):
                    matching.append(number)
            if len(matching) > 1:
                return None
            if matching:
                groups[matching[0]].append(index)
            else:
                groups.append([index])
        return groups

    header = cells(bands[0])
    if 0 in unsafe or header is None or len(header) != columns:
        report["deferred"].append({"row": 0, "reason": "unqualified-header-geometry"})
        return original, report
    column_centers = [(min(regions[i]["bbox1000"][0] for i in group)
                       + max(regions[i]["bbox1000"][2] for i in group)) / 2 for group in header]
    result = deepcopy(regions)
    for row, indices in enumerate(bands):
        groups = cells(indices)
        if row in unsafe or groups is None or len(groups) != columns:
            report["deferred"].append({"row": row, "reason": "merged-spanning-or-incomplete-row"})
            continue
        assigned = {}
        ambiguous = False
        for group in groups:
            left = min(regions[i]["bbox1000"][0] for i in group)
            right = max(regions[i]["bbox1000"][2] for i in group)
            hits = [column for column, center in enumerate(column_centers) if left <= center <= right]
            if len(hits) != 1 or hits[0] in assigned:
                ambiguous = True
                break
            assigned[hits[0]] = sorted(group, key=lambda i: (
                regions[i]["bbox1000"][1], regions[i]["bbox1000"][0], i))
        if ambiguous or len(assigned) != columns:
            report["deferred"].append({"row": row, "reason": "ambiguous-column-span"})
            continue
        permutation = [i for column in range(columns) for i in assigned[column]]
        for slot, source in zip(sorted(indices), permutation):
            result[slot] = deepcopy(regions[source])
            result[slot]["order"] = regions[slot]["order"]
        report["rows"].append({"row": row, "yBand1000": rules[row:row + 2],
            "cells": [{"column": column, "sourceRegionIds": [regions[i]["regionId"]
                for i in assigned[column]], "multilineRegionsKeptSeparate": len(assigned[column]) > 1}
                for column in range(columns)]})
    report["qualified"] = True
    report["tableOnly"] = True
    report["sourceRegionCount"] = len(regions)
    assert len(result) == len(regions)
    assert {r["regionId"] for r in result} == {r["regionId"] for r in regions}
    return result, report


"""Exact approved-profile/input/region binding for the local optional BOM hook.

The approval digest is trusted caller configuration, never a request field or a
digest recomputed from an unapproved profile by the production caller.
"""
import hashlib
import hmac
import json
import re


class TableBindingError(ValueError):
    """No table reordering may occur when the approved binding is incomplete."""


def canonical_sha256(value):
    try:
        data = json.dumps(value, sort_keys=True, separators=(',', ':'),
                          ensure_ascii=False, allow_nan=False).encode('utf-8')
    except (TypeError, ValueError, UnicodeError) as exc:
        raise TableBindingError('Binding data is not canonical JSON') from exc
    return 'sha256:' + hashlib.sha256(data).hexdigest()


def validate_table_input(profile, *, approved_profile_sha256, source_payload, page_index0):
    required = {'bindingVersion', 'kind', 'inputSha256', 'sourcePixelsSha256',
                'pageIndex0', 'pageSizePixels', 'sourceRegionsSha256', 'bbox1000',
                'rulingsY1000', 'columns', 'noTextLabelsOrCorrectedValuesUsedToInferOrder'}
    if type(profile) is not dict or set(profile) != required:
        raise TableBindingError('Approved profile is missing or has an invalid schema')
    if not isinstance(approved_profile_sha256, str) or not re.fullmatch(r'sha256:[a-f0-9]{64}', approved_profile_sha256):
        raise TableBindingError('Trusted approved-profile digest is required')
    if not hmac.compare_digest(canonical_sha256(profile), approved_profile_sha256):
        raise TableBindingError('Profile digest does not match trusted approval')
    if profile['bindingVersion'] != 'tavonel.saved_table_binding.v1':
        raise TableBindingError('Unsupported table binding version')
    for field in ('inputSha256', 'sourceRegionsSha256'):
        if not isinstance(profile[field], str) or not re.fullmatch(r'sha256:[a-f0-9]{64}', profile[field]):
            raise TableBindingError('Profile digest field is invalid')
    if not isinstance(profile['sourcePixelsSha256'], str) or not re.fullmatch(r'[a-f0-9]{64}', profile['sourcePixelsSha256']):
        raise TableBindingError('Source-pixel provenance digest is invalid')
    if type(source_payload) is not bytes or not source_payload:
        raise TableBindingError('Actual source bytes are required')
    if not hmac.compare_digest('sha256:' + hashlib.sha256(source_payload).hexdigest(), profile['inputSha256']):
        raise TableBindingError('Actual input bytes do not match the approved profile')
    if type(page_index0) is not int or type(profile['pageIndex0']) is not int or page_index0 != profile['pageIndex0']:
        raise TableBindingError('Profile belongs to another page')
    size = profile['pageSizePixels']
    if (type(size) is not list or len(size) != 2
            or any(type(n) is not int or not 1 <= n <= 10000 for n in size)):
        raise TableBindingError('Approved displayed-page dimensions are invalid')
    if (type(profile['bbox1000']) is not list or type(profile['rulingsY1000']) is not list
            or type(profile['columns']) is not int
            or profile['noTextLabelsOrCorrectedValuesUsedToInferOrder'] is not True):
        raise TableBindingError('Profile geometry or provenance contract is invalid')
    try:
        qualified_table_order([], page_index0=page_index0, bbox1000=profile['bbox1000'],
                              rulings_y1000=profile['rulingsY1000'], columns=profile['columns'])
    except (TypeError, ValueError, KeyError) as exc:
        raise TableBindingError('Approved table geometry is invalid') from exc


def apply_bound_table(regions, *, profile, approved_profile_sha256, source_payload, page_index0, page_size_pixels):
    validate_table_input(profile, approved_profile_sha256=approved_profile_sha256,
                         source_payload=source_payload, page_index0=page_index0)
    if list(page_size_pixels) != profile['pageSizePixels']:
        raise TableBindingError('Rendered page dimensions do not match the profile')
    if not hmac.compare_digest(canonical_sha256(regions), profile['sourceRegionsSha256']):
        raise TableBindingError('Source OCR regions do not match the approved profile')
    return qualified_table_order(regions, page_index0=page_index0, bbox1000=profile['bbox1000'],
                                 rulings_y1000=profile['rulingsY1000'], columns=profile['columns'])
