"""D1 stage-1 preparation: configurable limits for a measurement revision, page-range raster.

The production limits are the literals in app.py and stay the defaults. These tests prove that a
measurement revision's limits are enforced fail-closed at exactly the configured boundary, that a
malformed or out-of-range value refuses the boot instead of being read as "unlimited" or "default",
and that page-range rasterisation renders a document the whole-document pixel ceiling refuses
without relaxing any per-range ceiling.
"""

from __future__ import annotations

import hashlib
import io
import json
import os
import random
import re
import secrets
import subprocess
import sys
import tempfile
import unittest
from collections.abc import Callable
from io import BytesIO
from pathlib import Path
from unittest.mock import patch

import pypdfium2 as pdfium
from fastapi import HTTPException
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))
os.environ.setdefault("TAVONEL_CDR_HMAC", "fixture-cdr-hmac-secret-that-is-long-enough-123")

from clamd_stub import FakeClamd  # noqa: E402

for _name, _value in FakeClamd("clean").start().env().items():
    os.environ.setdefault(_name, _value)

import app as app_module  # noqa: E402
from test_page_ranges import post  # noqa: E402  (the page-range suite's signed request: one fixture secret for both)
from app import (  # noqa: E402
    MAX_INPUT_BYTES,
    MAX_OUTPUT_BYTES,
    MAX_PAGES,
    MAX_RENDER_PIXELS_TOTAL,
    PRODUCTION_LIMITS,
    Limits,
    copy_and_digest,
    rasterize_to_pdf,
    read_limits,
)

LETTER = (612.0, 792.0)
APP_DIR = Path(__file__).resolve().parents[1]


def blank_pdf(pages: int, size: tuple[float, float] = LETTER) -> bytes:
    document = pdfium.PdfDocument.new()
    try:
        for _ in range(pages):
            document.new_page(*size).close()
        stream = BytesIO()
        document.save(stream)
        return stream.getvalue()
    finally:
        document.close()


def raster(pdf: bytes, limits: Limits) -> tuple[int, bytes]:
    with tempfile.TemporaryDirectory() as work, patch.object(app_module, "LIMITS", limits):
        source, target = Path(work) / "source.pdf", Path(work) / "sanitized.pdf"
        source.write_bytes(pdf)
        size = rasterize_to_pdf(source, target)
        leftovers = sorted(path.name for path in Path(work).iterdir())
        if leftovers != ["sanitized.pdf", "source.pdf"]:
            raise AssertionError(f"range files outlived the raster: {leftovers}")
        return size, target.read_bytes()


class Upload:
    def __init__(self, body: bytes) -> None:
        self.file = io.BytesIO(body)


class ReadLimitsTest(unittest.TestCase):
    def test_unset_is_the_production_literals(self) -> None:
        self.assertEqual(read_limits({}), PRODUCTION_LIMITS)
        self.assertEqual(PRODUCTION_LIMITS, Limits(5 * 1024 * 1024, 80, 18 * 1024 * 1024, 0))
        self.assertTrue(read_limits({"TAVONEL_CDR_MAX_PAGES": " "}).is_production)
        self.assertEqual(app_module.LIMITS, PRODUCTION_LIMITS, "the suite runs against the production limits")

    def test_stage_one_values_are_accepted(self) -> None:
        limits = read_limits({
            "TAVONEL_CDR_MAX_INPUT_BYTES": str(25 * 1024 * 1024),
            "TAVONEL_CDR_MAX_PAGES": "200",
            "TAVONEL_CDR_MAX_OUTPUT_BYTES": str(96 * 1024 * 1024),
            "TAVONEL_CDR_RASTER_RANGE_PAGES": "8",
        })
        self.assertEqual(limits, Limits(25 * 1024 * 1024, 200, 96 * 1024 * 1024, 8))
        self.assertFalse(limits.is_production)

    def test_malformed_or_out_of_range_values_are_refused_not_defaulted(self) -> None:
        cases = {
            "TAVONEL_CDR_MAX_PAGES": ["0", "-1", "80.5", "1e3", "eighty", "501", "080"],
            "TAVONEL_CDR_MAX_INPUT_BYTES": [str(50 * 1024 * 1024 + 1), "5MiB"],
            "TAVONEL_CDR_MAX_OUTPUT_BYTES": [str(128 * 1024 * 1024 + 1)],
            "TAVONEL_CDR_RASTER_RANGE_PAGES": ["0", "65", "all"],
        }
        for name, values in cases.items():
            for value in values:
                with self.subTest(name=name, value=value), self.assertRaises(RuntimeError):
                    read_limits({name: value})

    def test_a_revision_with_a_bad_limit_does_not_boot(self) -> None:
        env = {**os.environ, "TAVONEL_CDR_MAX_PAGES": "501"}
        completed = subprocess.run(
            [sys.executable, "-c", "import app"], cwd=APP_DIR, env=env, capture_output=True, text=True, timeout=120, check=False,
        )
        self.assertNotEqual(completed.returncode, 0)
        self.assertIn("TAVONEL_CDR_MAX_PAGES must be a whole number from 1 to 500", completed.stderr)


class ConfiguredBoundaryTest(unittest.TestCase):
    def test_page_ceiling_holds_at_the_configured_boundary(self) -> None:
        limits = Limits(MAX_INPUT_BYTES, 3, MAX_OUTPUT_BYTES, 0)
        self.assertGreater(raster(blank_pdf(3), limits)[0], 0)
        with self.assertRaises(HTTPException) as refused:
            raster(blank_pdf(4), limits)
        self.assertEqual((refused.exception.status_code, refused.exception.detail),
                         (422, "CDR source page count is not qualified"))

    def test_a_raised_page_ceiling_admits_what_production_refuses(self) -> None:
        pdf = blank_pdf(MAX_PAGES + 1, (300.0, 300.0))
        with self.assertRaises(HTTPException):
            raster(pdf, PRODUCTION_LIMITS)
        self.assertGreater(raster(pdf, Limits(MAX_INPUT_BYTES, MAX_PAGES + 1, MAX_OUTPUT_BYTES, 0))[0], 0)

    def test_input_ceiling_holds_at_the_configured_boundary(self) -> None:
        with tempfile.TemporaryDirectory() as work, patch.object(app_module, "LIMITS", Limits(100, MAX_PAGES, MAX_OUTPUT_BYTES, 0)):
            target = Path(work) / "source.bin"
            self.assertEqual(copy_and_digest(Upload(b"x" * 100), target)[1], 100)  # type: ignore[arg-type]
            with self.assertRaises(HTTPException) as refused:
                copy_and_digest(Upload(b"x" * 101), target)  # type: ignore[arg-type]
            self.assertEqual(refused.exception.status_code, 413)

    def test_output_ceiling_holds_with_and_without_ranges(self) -> None:
        pdf = blank_pdf(4)
        size = raster(pdf, PRODUCTION_LIMITS)[0]
        for range_pages in (0, 1):
            with self.subTest(range_pages=range_pages), self.assertRaises(HTTPException) as refused:
                raster(pdf, Limits(MAX_INPUT_BYTES, MAX_PAGES, size // 2, range_pages))
            self.assertEqual(refused.exception.status_code, 422)


class HealthTest(unittest.TestCase):
    """The measurement plan's production receipt is "/health has no measurementLimits"; this is that signal."""

    def health(self, limits: Limits) -> dict:
        from fastapi.testclient import TestClient
        with patch.object(app_module, "LIMITS", limits), \
                patch.object(app_module.shutil, "which", lambda name: f"/usr/bin/{name}"), \
                patch.object(app_module, "scanner_ready", lambda: True):
            response = TestClient(app_module.app).get("/health")
        self.assertEqual(response.status_code, 200)
        return response.json()

    def test_production_health_carries_no_measurement_limits(self) -> None:
        self.assertNotIn("measurementLimits", self.health(PRODUCTION_LIMITS))

    def test_a_measurement_revision_says_so_with_its_limits(self) -> None:
        body = self.health(Limits(25 * 1024 * 1024, 200, 128 * 1024 * 1024, 8))
        self.assertEqual(body["measurementLimits"], {"maxInputBytes": 25 * 1024 * 1024, "maxPages": 200,
                                                     "maxOutputBytes": 128 * 1024 * 1024, "rasterRangePages": 8})


class PageRangeRasterTest(unittest.TestCase):
    def test_one_range_is_byte_identical_to_the_production_path(self) -> None:
        # PDFium writes a fresh random trailer /ID on every save, production path included, and the
        # Info dictionary's dates have one-second resolution, so two saves that straddle a second
        # differ there too. The comparison is of everything else.
        def without_id(body: bytes) -> bytes:
            body = re.sub(rb"/ID\[<[0-9A-F]+><[0-9A-F]+>\]", b"/ID[]", body)
            return re.sub(rb"/(CreationDate|ModDate)\(D:[^)]*\)", rb"/\1(D:)", body)
        pdf = blank_pdf(5)
        production = without_id(raster(pdf, PRODUCTION_LIMITS)[1])
        self.assertIn(b"/ID[]", production)
        self.assertEqual(without_id(raster(pdf, Limits(MAX_INPUT_BYTES, MAX_PAGES, MAX_OUTPUT_BYTES, 64))[1]), production)

    def test_ranges_render_every_page_once_in_order_at_one_scale(self) -> None:
        sizes = [LETTER, (595.276, 841.89), (300.0, 500.0)] * 4 + [LETTER]
        document = pdfium.PdfDocument.new()
        for size in sizes:
            document.new_page(*size).close()
        stream = BytesIO()
        document.save(stream)
        document.close()
        _, joined = raster(stream.getvalue(), Limits(MAX_INPUT_BYTES, MAX_PAGES, MAX_OUTPUT_BYTES, 3))
        output = pdfium.PdfDocument(joined)
        try:
            self.assertEqual(len(output), len(sizes))
            for index, size in enumerate(sizes):
                page = output[index]
                try:
                    self.assertEqual(tuple(round(value, 2) for value in page.get_size()), tuple(round(v, 2) for v in size))
                    kinds = [obj.type for obj in page.get_objects()]
                    self.assertEqual(kinds, [pdfium.raw.FPDF_PAGEOBJ_IMAGE], "every page is one image and nothing else")
                finally:
                    page.close()
        finally:
            output.close()

    def test_ranges_lift_the_document_pixel_ceiling_without_relaxing_the_range_ceiling(self) -> None:
        pages = 200
        # At the minimum scale a Letter page is 612 x 792 = 484,704 pixels, so 200 of them exceed the
        # whole-document ceiling: production would have to render below MIN_RENDER_SCALE and refuses.
        self.assertGreater(pages * 612 * 792, MAX_RENDER_PIXELS_TOTAL)
        pdf = blank_pdf(pages)
        whole = Limits(MAX_INPUT_BYTES, pages, 128 * 1024 * 1024, 0)
        with self.assertRaises(HTTPException) as refused:
            raster(pdf, whole)
        self.assertEqual(refused.exception.detail, "CDR source rendering budget is not qualified")

        _, joined = raster(pdf, Limits(MAX_INPUT_BYTES, pages, 128 * 1024 * 1024, 8))
        output = pdfium.PdfDocument(joined)
        try:
            self.assertEqual(len(output), pages)
        finally:
            output.close()
    def test_the_pixel_ceiling_still_binds_each_range(self) -> None:
        # A 2,000,000-pixel ceiling: two Letter pages fit at scale >= 1, five do not.
        pdf = blank_pdf(10)
        limits = lambda range_pages: Limits(MAX_INPUT_BYTES, MAX_PAGES, MAX_OUTPUT_BYTES, range_pages)  # noqa: E731
        with patch.object(app_module, "MAX_RENDER_PIXELS_TOTAL", 2_000_000):
            for range_pages in (0, 5):
                with self.subTest(range_pages=range_pages), self.assertRaises(HTTPException) as refused:
                    raster(pdf, limits(range_pages))
                self.assertEqual(refused.exception.detail, "CDR source rendering budget is not qualified")
            self.assertGreater(raster(pdf, limits(2))[0], 0)



class IntakeCeilingStageTest(unittest.TestCase):
    """D1 stage 1 (PROGRAM-2026-11-04 §4.D): a production limit set chosen by TAVONEL_INTAKE_CEILING_STAGE."""

    STAGE_1 = Limits(25 * 1024 * 1024, 200, 45 * 1024 * 1024, 8)

    def test_unset_and_zero_are_stage_zero_and_one_is_the_section_4d_numbers(self) -> None:
        self.assertEqual(read_limits({"TAVONEL_INTAKE_CEILING_STAGE": "0"}), PRODUCTION_LIMITS)
        self.assertEqual(read_limits({"TAVONEL_INTAKE_CEILING_STAGE": " "}), PRODUCTION_LIMITS)
        stage_1 = read_limits({"TAVONEL_INTAKE_CEILING_STAGE": "1"})
        self.assertEqual(stage_1, self.STAGE_1)
        self.assertTrue(stage_1.is_production, "stage 1 is a production limit set, not a measurement")
        # Derived, not measured: the stage-0 output bound per page times the stage-1 page ceiling.
        self.assertEqual(app_module.STAGE_1_MAX_OUTPUT_BYTES, MAX_OUTPUT_BYTES * 200 // 80)

    def test_an_unknown_stage_refuses_rather_than_guessing(self) -> None:
        for value in ["2", "01", "one", "true", "-1", "1.0"]:
            with self.subTest(value=value), self.assertRaises(RuntimeError):
                read_limits({"TAVONEL_INTAKE_CEILING_STAGE": value})
        env = {**os.environ, "TAVONEL_INTAKE_CEILING_STAGE": "2"}
        completed = subprocess.run(
            [sys.executable, "-c", "import app"], cwd=APP_DIR, env=env, capture_output=True, text=True, timeout=120, check=False,
        )
        self.assertNotEqual(completed.returncode, 0)
        self.assertIn("TAVONEL_INTAKE_CEILING_STAGE must be 0, 1 or 1b", completed.stderr)

    def test_measurement_overrides_still_apply_on_top_and_still_say_so(self) -> None:
        limits = read_limits({"TAVONEL_INTAKE_CEILING_STAGE": "1", "TAVONEL_CDR_MAX_PAGES": "300"})
        self.assertEqual(limits, Limits(25 * 1024 * 1024, 300, 45 * 1024 * 1024, 8))
        self.assertFalse(limits.is_production)

    def test_a_source_at_the_stage_one_byte_ceiling_passes_and_one_byte_more_is_refused(self) -> None:
        ceiling = self.STAGE_1.input_bytes
        with tempfile.TemporaryDirectory() as work, patch.object(app_module, "LIMITS", self.STAGE_1):
            target = Path(work) / "source.bin"
            self.assertEqual(copy_and_digest(Upload(b"x" * ceiling), target)[1], ceiling)  # type: ignore[arg-type]
            with self.assertRaises(HTTPException) as refused:
                copy_and_digest(Upload(b"x" * (ceiling + 1)), target)  # type: ignore[arg-type]
            self.assertEqual((refused.exception.status_code, refused.exception.detail),
                             (413, "CDR source exceeds the controlled-beta size limit"))

    def test_a_source_at_the_stage_one_page_ceiling_renders_and_one_page_more_is_refused(self) -> None:
        _, joined = raster(blank_pdf(200), self.STAGE_1)
        output = pdfium.PdfDocument(joined)
        try:
            self.assertEqual(len(output), 200)
        finally:
            output.close()
        with self.assertRaises(HTTPException) as refused:
            raster(blank_pdf(201), self.STAGE_1)
        self.assertEqual((refused.exception.status_code, refused.exception.detail),
                         (422, "CDR source page count is not qualified"))
        # Stage 0 still refuses the page count stage 1 admits.
        with self.assertRaises(HTTPException):
            raster(blank_pdf(81, (300.0, 300.0)), PRODUCTION_LIMITS)

    def test_health_names_stage_one_and_stage_zero_answers_as_before(self) -> None:
        health = HealthTest()
        stage_1 = health.health(self.STAGE_1)
        self.assertEqual(stage_1.get("intakeCeilingStage"), 1)
        self.assertNotIn("measurementLimits", stage_1)
        stage_0 = health.health(PRODUCTION_LIMITS)
        self.assertNotIn("intakeCeilingStage", stage_0)
        self.assertNotIn("measurementLimits", stage_0)

    def test_service_definition_deploys_stage_zero(self) -> None:
        service = (APP_DIR / "service.yaml").read_text(encoding="utf-8")
        self.assertRegex(service, r'name: TAVONEL_INTAKE_CEILING_STAGE\s*\n\s*value: "0"')
        self.assertEqual(len(re.findall(r"TAVONEL_INTAKE_CEILING_STAGE", service)), 1)


class IntakeCeilingStage1bTest(unittest.TestCase):
    """WO-CEILING-2: the bytes-only stage, 25 MiB / 80 pages, chosen by TAVONEL_INTAKE_CEILING_STAGE=1b."""

    STAGE_1B = Limits(25 * 1024 * 1024, 80, 18 * 1024 * 1024, 0)

    def test_1b_is_stage_one_bytes_with_every_stage_zero_bound_after_them(self) -> None:
        stage_1b = read_limits({"TAVONEL_INTAKE_CEILING_STAGE": "1b"})
        self.assertEqual(stage_1b, self.STAGE_1B)
        self.assertTrue(stage_1b.is_production, "stage 1b is a production limit set, not a measurement")
        self.assertEqual(stage_1b.input_bytes, app_module.STAGE_1_MAX_INPUT_BYTES)
        self.assertEqual((stage_1b.pages, stage_1b.output_bytes), (MAX_PAGES, MAX_OUTPUT_BYTES))
        # Stage 0 is untouched: it still admits 5 MiB, not 25.
        self.assertEqual(read_limits({}).input_bytes, 5 * 1024 * 1024)

    def test_a_source_at_the_25_mib_ceiling_passes_and_one_byte_more_is_refused(self) -> None:
        ceiling = self.STAGE_1B.input_bytes
        with tempfile.TemporaryDirectory() as work, patch.object(app_module, "LIMITS", self.STAGE_1B):
            target = Path(work) / "source.bin"
            self.assertEqual(copy_and_digest(Upload(b"x" * ceiling), target)[1], ceiling)  # type: ignore[arg-type]
            with self.assertRaises(HTTPException) as refused:
                copy_and_digest(Upload(b"x" * (ceiling + 1)), target)  # type: ignore[arg-type]
            self.assertEqual((refused.exception.status_code, refused.exception.detail),
                             (413, "CDR source exceeds the controlled-beta size limit"))

    def test_a_stage_zero_revision_still_refuses_five_mib_plus_one(self) -> None:
        ceiling = PRODUCTION_LIMITS.input_bytes
        with tempfile.TemporaryDirectory() as work, patch.object(app_module, "LIMITS", PRODUCTION_LIMITS):
            target = Path(work) / "source.bin"
            with self.assertRaises(HTTPException) as refused:
                copy_and_digest(Upload(b"x" * (ceiling + 1)), target)  # type: ignore[arg-type]
            self.assertEqual(refused.exception.status_code, 413)

    def test_80_pages_render_and_the_81st_is_refused_by_name(self) -> None:
        _, joined = raster(blank_pdf(80), self.STAGE_1B)
        output = pdfium.PdfDocument(joined)
        try:
            self.assertEqual(len(output), 80)
        finally:
            output.close()
        with self.assertRaises(HTTPException) as refused:
            raster(blank_pdf(81), self.STAGE_1B)
        self.assertEqual((refused.exception.status_code, refused.exception.detail),
                         (422, "CDR source page count is not qualified"))

    def test_health_names_1b(self) -> None:
        stage_1b = HealthTest().health(self.STAGE_1B)
        self.assertEqual(stage_1b.get("intakeCeilingStage"), "1b")
        self.assertNotIn("measurementLimits", stage_1b)

    def test_an_override_on_top_of_1b_is_still_a_measurement(self) -> None:
        limits = read_limits({"TAVONEL_INTAKE_CEILING_STAGE": "1b", "TAVONEL_CDR_MAX_OUTPUT_BYTES": "30000000"})
        self.assertFalse(limits.is_production)


def noise_pdf(pages: int, seed: int = 1) -> bytes:
    """Pages of uniformly random pixels: the incompressible end of what a rasterizer can be handed (stdlib only)."""
    rng = random.Random(seed)
    document = pdfium.PdfDocument.new()
    try:
        for _ in range(pages):
            bitmap = pdfium.PdfBitmap.from_pil(Image.frombytes("RGB", (320, 448), rng.randbytes(320 * 448 * 3)))
            page = document.new_page(*LETTER)
            image = pdfium.PdfImage.new(document)
            image.set_bitmap(bitmap)
            image.set_matrix(pdfium.PdfMatrix().scale(*LETTER))
            page.insert_obj(image)
            page.gen_content()
            page.close()
            bitmap.close()
        stream = BytesIO()
        document.save(stream)
        return stream.getvalue()
    finally:
        document.close()


def page_images(pdf: bytes) -> list[tuple[tuple[str, ...], int]]:
    """(filters, raw stream bytes) of the one image on every page."""
    document = pdfium.PdfDocument(pdf)
    try:
        found: list[tuple[tuple[str, ...], int]] = []
        for index in range(len(document)):
            page = document[index]
            try:
                images = [obj for obj in page.get_objects() if isinstance(obj, pdfium.PdfImage)]
                found.extend((tuple(image.get_filters()), len(image.get_data())) for image in images)
            finally:
                page.close()
        return found
    finally:
        document.close()


class OutputBudgetTest(unittest.TestCase):
    """WO-CEILING-4: the output byte budget. Off by default; on, a page steps down RASTER_LADDER until it fits."""

    def raster_with_budget(self, pdf: bytes, limits: Limits, *, enabled: bool = True) -> tuple[int, bytes, dict[str, object]]:
        report: dict[str, object] = {}
        with tempfile.TemporaryDirectory() as work, patch.object(app_module, "LIMITS", limits), \
                patch.object(app_module, "OUTPUT_BUDGET_ENABLED", enabled):
            source, target = Path(work) / "source.pdf", Path(work) / "sanitized.pdf"
            source.write_bytes(pdf)
            size = app_module.rasterize_pages(source, target, None, report)[0]
            return size, target.read_bytes(), report

    def test_the_switch_is_off_unless_it_is_exactly_one(self) -> None:
        self.assertIs(app_module.OUTPUT_BUDGET_ENABLED, False, "the suite runs with the production behaviour")
        self.assertIs(app_module.read_output_budget({}), False)
        self.assertIs(app_module.read_output_budget({"TAVONEL_CDR_OUTPUT_BUDGET": " 0 "}), False)
        self.assertIs(app_module.read_output_budget({"TAVONEL_CDR_OUTPUT_BUDGET": "1"}), True)
        for value in ("2", "true", "on", "01", "-1"):
            with self.subTest(value=value), self.assertRaises(RuntimeError):
                app_module.read_output_budget({"TAVONEL_CDR_OUTPUT_BUDGET": value})

    def test_a_bad_switch_value_does_not_boot(self) -> None:
        completed = subprocess.run(
            [sys.executable, "-c", "import app"], cwd=APP_DIR, env={**os.environ, "TAVONEL_CDR_OUTPUT_BUDGET": "yes"},
            capture_output=True, text=True, timeout=120, check=False,
        )
        self.assertNotEqual(completed.returncode, 0)
        self.assertIn("TAVONEL_CDR_OUTPUT_BUDGET must be 0 or 1", completed.stderr)

    def test_the_budget_is_the_handoff_bound_clamped_to_one_streamed_response(self) -> None:
        # Streamed (no content-length), so Cloud Run's 32 MiB fixed-length cap no longer binds: 44 MiB.
        self.assertEqual(app_module.STREAMED_RESPONSE_BUDGET_BYTES, 44 * 1024 * 1024)
        self.assertGreater(app_module.STREAMED_RESPONSE_BUDGET_BYTES, app_module.CLOUD_RUN_RESPONSE_CAP_BYTES)
        self.assertLessEqual(app_module.STREAMED_RESPONSE_BUDGET_BYTES, app_module.STAGE_LIMITS["1"].output_bytes)
        for limits, expected in ((PRODUCTION_LIMITS, 18 * 1024 * 1024),
                                 (app_module.STAGE_LIMITS["1b"], 18 * 1024 * 1024),
                                 (app_module.STAGE_LIMITS["1"], 44 * 1024 * 1024)):
            with self.subTest(output_bytes=limits.output_bytes), patch.object(app_module, "LIMITS", limits):
                self.assertEqual(app_module.output_budget_bytes(), expected)

    def test_off_a_pile_of_incompressible_pages_is_refused_as_before(self) -> None:
        pdf = noise_pdf(8)
        with self.assertRaises(HTTPException) as refused:
            self.raster_with_budget(pdf, PRODUCTION_LIMITS, enabled=False)
        self.assertEqual((refused.exception.status_code, refused.exception.detail),
                         (422, "CDR sanitized output is outside the controlled-beta size limit"))

    def test_on_the_same_pages_fit_by_stepping_down_and_no_page_is_lost(self) -> None:
        pdf = noise_pdf(8)
        size, output, report = self.raster_with_budget(pdf, PRODUCTION_LIMITS)
        self.assertLessEqual(size, 18 * 1024 * 1024)
        images = page_images(output)
        self.assertEqual(len(images), 8)
        # A page takes the highest rung that fits its share of what is left, so slack a lossy page leaves goes to
        # the pages after it: both encodings appear, and the document as a whole fits.
        self.assertIn(("DCTDecode",), [filters for filters, _ in images])
        self.assertLess(sum(count for rung, count in report["pagesPerRung"].items() if rung == "flate-rgb"), 8)  # type: ignore[union-attr]
        self.assertEqual(report["schema"], "tavonel.cdr_raster_budget.v1")
        self.assertEqual(report["budgetBytes"], 18 * 1024 * 1024)
        self.assertEqual(report["outputBytes"], size)
        self.assertEqual(sum(report["pagesPerRung"].values()), 8)  # type: ignore[union-attr]

    def test_on_a_page_that_fits_keeps_todays_lossless_encoding(self) -> None:
        # Blank pages compress to almost nothing: every one stays on rung 0, so the budget changes nothing there.
        _, output, report = self.raster_with_budget(blank_pdf(5), PRODUCTION_LIMITS)
        self.assertEqual(report["pagesPerRung"], {"flate-rgb": 5})
        self.assertEqual([filters for filters, _ in page_images(output)], [("FlateDecode",)] * 5)

    def test_page_count_order_and_sizes_survive_the_import(self) -> None:
        def widths(pdf: bytes) -> list[float]:
            document = pdfium.PdfDocument(pdf)
            try:
                return [round(document[index].get_size()[0], 2) for index in range(len(document))]
            finally:
                document.close()

        source = blank_pdf(5, (500.0, 700.0))
        document = pdfium.PdfDocument(source)
        try:
            for index in range(5):  # a different width on every page, so a page out of place shows
                document[index].set_mediabox(0, 0, 500.0 + 11 * index, 700.0)
            stream = BytesIO()
            document.save(stream)
        finally:
            document.close()
        expected = widths(stream.getvalue())
        self.assertEqual(len(set(expected)), 5)
        for enabled in (False, True):
            with self.subTest(budget=enabled):
                self.assertEqual(widths(self.raster_with_budget(stream.getvalue(), PRODUCTION_LIMITS, enabled=enabled)[1]), expected)

    def test_the_page_images_are_identical_run_to_run(self) -> None:
        pdf = noise_pdf(4)
        first = page_images(self.raster_with_budget(pdf, PRODUCTION_LIMITS)[1])
        second = page_images(self.raster_with_budget(pdf, PRODUCTION_LIMITS)[1])
        self.assertEqual(first, second)

    def test_a_budget_no_rung_can_meet_is_a_named_refusal_not_a_truncation(self) -> None:
        pdf = noise_pdf(4)
        tiny = Limits(MAX_INPUT_BYTES, MAX_PAGES, 200 * 1024, 0)  # 4 pages cannot be 200 KiB at any rung
        with self.assertRaises(HTTPException) as refused:
            self.raster_with_budget(pdf, tiny)
        self.assertEqual((refused.exception.status_code, refused.exception.detail),
                         (422, "CDR sanitized output is outside the controlled-beta size limit"))

    def test_the_budget_holds_per_range_request_too(self) -> None:
        pdf = noise_pdf(8)
        for range_pages in (0, 3):
            with self.subTest(range_pages=range_pages):
                size, output, report = self.raster_with_budget(pdf, Limits(MAX_INPUT_BYTES, MAX_PAGES, 18 * 1024 * 1024, range_pages))
                self.assertLessEqual(size, 18 * 1024 * 1024)
                self.assertEqual(len(page_images(output)), 8)
                self.assertEqual(sum(report["pagesPerRung"].values()), 8)  # type: ignore[union-attr]

    def test_the_disarm_response_names_its_encodings_only_when_the_budget_is_on(self) -> None:
        pdf = noise_pdf(8)
        with patch.object(app_module, "OUTPUT_BUDGET_ENABLED", True):
            on = post(pdf, secrets.token_hex(12))
        self.assertEqual(on.status_code, 200, on.text)
        header = json.loads(on.headers["x-tavonel-cdr-raster-budget"])
        self.assertEqual((header["schema"], header["budgetBytes"]), ("tavonel.cdr_raster_budget.v1", 18 * 1024 * 1024))
        self.assertEqual(sum(header["pagesPerRung"].values()), 8)
        self.assertEqual(len(page_images(on.content)), 8)
        off = post(pdf, secrets.token_hex(12))  # production behaviour: 8 incompressible pages are over 18 MiB
        self.assertEqual((off.status_code, off.json()["detail"]), (422, "CDR sanitized output is outside the controlled-beta size limit"))
        self.assertNotIn("x-tavonel-cdr-raster-budget", off.headers)
        small = post(blank_pdf(2), secrets.token_hex(12))
        self.assertEqual(small.status_code, 200)
        self.assertNotIn("x-tavonel-cdr-raster-budget", small.headers)

    def test_health_says_so_only_when_the_budget_is_on(self) -> None:
        self.assertNotIn("outputBudgetBytes", HealthTest().health(PRODUCTION_LIMITS))
        with patch.object(app_module, "OUTPUT_BUDGET_ENABLED", True):
            self.assertEqual(HealthTest().health(PRODUCTION_LIMITS)["outputBudgetBytes"], 18 * 1024 * 1024)


# WO-CEILING-4 review notes (review-CEILING-4 r1, N3): the budget arithmetic, one rule per test.
# OutputBudgetTest above proves the budget end to end; these pin the numbers it leaves unguarded, each so
# that deleting the rule it names turns a test red: the 3 percent reserve and the exact edge (budget - 1,
# budget, budget + 1 bytes); the share as the remainder over the pages not yet written (slack carries
# forward); the share counting the pages of the requested range; the 44 MiB streamed budget (first target 31 MiB) at a stage whose
# handoff bound (45 MiB) is above it. The page encoder is replaced by a stand-in returning a valid one-page
# PDF of an exact length, so the arithmetic is tested on exact bytes and no JPEG codec is needed.
MIB = 1024 * 1024
REFUSED = (422, "CDR sanitized output is outside the controlled-beta size limit")
HANDOFF = Limits(MAX_INPUT_BYTES, MAX_PAGES, 18 * MIB, 0)
BUDGET = 18 * MIB * 97 // 100  # the 3 percent reserve, written out here on purpose


def padded_pdf(total: int) -> bytes:
    """A valid one-page PDF of exactly `total` bytes (the page's content stream is one long comment)."""

    def build(pad: int) -> bytes:
        objects = [
            b"<< /Type /Catalog /Pages 2 0 R >>",
            b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
            b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >>",
            b"<< /Length %010d >>\nstream\n" % pad + b"%" + b"x" * (pad - 1) + b"\nendstream",
        ]
        out = bytearray(b"%PDF-1.4\n")
        offsets = []
        for number, body in enumerate(objects, 1):
            offsets.append(len(out))
            out += b"%d 0 obj\n" % number + body + b"\nendobj\n"
        xref = len(out)
        out += b"xref\n0 5\n0000000000 65535 f \n" + b"".join(b"%010d 00000 n \n" % offset for offset in offsets)
        out += b"trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n" % xref
        return bytes(out)

    pad = max(1, total - len(build(1)) + 1)
    for _ in range(4):  # the startxref offset's digit count is the only thing that moves the length
        gap = total - len(build(pad))
        if gap == 0:
            return build(pad)
        pad += gap
    raise AssertionError(f"cannot build a {total} byte PDF")


class Run:
    """One rasterize_pages call with the encoder replaced; `shares` is what each page was offered."""

    def __init__(self) -> None:
        self.shares: list[int] = []
        self.size = 0
        self.report: dict[str, object] = {}

    @classmethod
    def of(
        cls, pdf: bytes, limits: Limits, lengths: list[int], page_range: tuple[int, int] | None = None, *, enabled: bool = True,
    ) -> Run:
        run = cls()

        def stand_in(_width: float, _height: float, _bitmap: object, share: int) -> tuple[bytes, object]:
            run.shares.append(share)
            return padded_pdf(lengths[len(run.shares) - 1]), app_module.RASTER_LADDER[0]

        with tempfile.TemporaryDirectory() as work, patch.object(app_module, "LIMITS", limits), \
                patch.object(app_module, "OUTPUT_BUDGET_ENABLED", enabled), patch.object(app_module, "_budgeted_page", stand_in):
            source, target = Path(work) / "source.pdf", Path(work) / "sanitized.pdf"
            source.write_bytes(pdf)
            run.size = app_module.rasterize_pages(source, target, page_range, run.report)[0]
        return run


def refused_by(call: Callable[[], object]) -> tuple[int, object]:
    try:
        call()
    except HTTPException as refused:
        return refused.status_code, refused.detail
    raise AssertionError("the request was not refused")


def noise_image(width: int, height: int) -> Image.Image:
    """A page no codec likes: white noise, the worst case the ladder has to reach down for."""
    rng = random.Random(4)
    return Image.frombytes("RGB", (width, height), bytes(rng.randrange(256) for _ in range(width * height * 3)))


class PaddedPdfTest(unittest.TestCase):
    def test_the_stand_in_is_a_real_pdf_of_the_exact_length(self) -> None:
        for total in (1_000, 99_999, 100_000, 5 * MIB):
            with self.subTest(total=total):
                data = padded_pdf(total)
                self.assertEqual(len(data), total)
                document = pdfium.PdfDocument(data)
                try:
                    self.assertEqual(len(document), 1)
                finally:
                    document.close()


class ReserveAndEdgeTest(unittest.TestCase):
    def test_the_reserve_is_three_percent_of_the_budget(self) -> None:
        self.assertEqual(app_module.BUDGET_RESERVE_PERCENT, 3)
        self.assertEqual(BUDGET, 18_308_136)  # not 18 MiB: the 3 percent is held back
        self.assertLess(BUDGET, 18 * MIB)
        # A one-page request is offered the whole of what is left after the reserve, no more.
        self.assertEqual(Run.of(blank_pdf(1), HANDOFF, [2_000]).shares, [BUDGET])

    def test_a_page_of_budget_minus_one_and_of_budget_bytes_is_accepted(self) -> None:
        for length in (BUDGET - 1, BUDGET):
            with self.subTest(length=length):
                run = Run.of(blank_pdf(1), HANDOFF, [length])
                self.assertEqual(run.shares, [BUDGET])
                self.assertEqual(run.report["pagesPerRung"], {"flate-rgb": 1})
                self.assertLessEqual(run.size, 18 * MIB)

    def test_a_page_of_budget_plus_one_byte_is_refused_by_the_named_422(self) -> None:
        self.assertEqual(refused_by(lambda: Run.of(blank_pdf(1), HANDOFF, [BUDGET + 1])), REFUSED)

    def test_the_edge_is_the_reserve_not_the_handoff_bound(self) -> None:
        # Between the reserved budget and the full 18 MiB: over for the budget, under the handoff bound.
        self.assertEqual(refused_by(lambda: Run.of(blank_pdf(1), HANDOFF, [BUDGET + 1_000_000])), REFUSED)

    def test_the_edge_applies_to_the_running_total_of_several_pages(self) -> None:
        first = 4 * MIB
        self.assertEqual(Run.of(blank_pdf(2), HANDOFF, [first, BUDGET - first]).report["pagesPerRung"], {"flate-rgb": 2})
        self.assertEqual(refused_by(lambda: Run.of(blank_pdf(2), HANDOFF, [first, BUDGET - first + 1])), REFUSED)

    def test_off_nothing_is_offered_and_nothing_is_counted(self) -> None:
        run = Run.of(blank_pdf(2), HANDOFF, [], enabled=False)
        self.assertEqual((run.shares, run.report), ([], {}))


class CarryForwardTest(unittest.TestCase):
    def test_slack_a_small_page_leaves_goes_to_the_pages_after_it(self) -> None:
        lengths = [1_000_000, 4_000_000, 500_000, 2_000]
        run = Run.of(blank_pdf(4), HANDOFF, lengths)
        left = BUDGET
        expected = []
        for index, length in enumerate(lengths):
            expected.append(left // (4 - index))
            left -= length
        self.assertEqual(run.shares, expected)
        self.assertGreater(run.shares[1], BUDGET // 4, "a fixed budget / pages split would not carry the slack forward")
        self.assertGreater(run.shares[3], run.shares[2])

    def test_an_overspend_shrinks_the_shares_after_it(self) -> None:
        heavy = BUDGET // 4 + 2 * MIB
        run = Run.of(blank_pdf(4), HANDOFF, [heavy, 1_000, 1_000, 1_000])
        self.assertEqual(run.shares[0], BUDGET // 4)
        self.assertEqual(run.shares[1], (BUDGET - heavy) // 3)
        self.assertLess(run.shares[1], BUDGET // 4)

    def test_the_last_page_is_offered_exactly_what_is_left(self) -> None:
        run = Run.of(blank_pdf(3), HANDOFF, [3_000_000, 2_000_000, 1_000_000])
        self.assertEqual(run.shares[2], BUDGET - 5_000_000)


class PageRangeShareTest(unittest.TestCase):
    def test_the_share_divides_over_the_pages_of_the_range_not_of_the_document(self) -> None:
        pdf = blank_pdf(8)
        for page_range, count in (((2, 5), 3), ((0, 1), 1), ((6, 20), 2)):  # the last range stops at the last page
            with self.subTest(page_range=page_range):
                run = Run.of(pdf, HANDOFF, [100_000] * count, page_range)
                self.assertEqual(len(run.shares), count)
                self.assertEqual(run.shares[0], BUDGET // count)
                self.assertEqual(run.shares[-1], BUDGET - 100_000 * (count - 1))

    def test_a_range_is_refused_at_the_same_edge(self) -> None:
        pdf = blank_pdf(8)
        self.assertEqual(Run.of(pdf, HANDOFF, [BUDGET - 200_000, 100_000, 100_000], (2, 5)).report["pagesPerRung"], {"flate-rgb": 3})
        self.assertEqual(refused_by(lambda: Run.of(pdf, HANDOFF, [BUDGET - 200_000, 100_000, 100_001], (2, 5))), REFUSED)

    def test_a_signed_range_request_with_the_switch_on_returns_its_pages_and_names_its_encodings(self) -> None:
        pdf = noise_pdf(8)
        with patch.object(app_module, "OUTPUT_BUDGET_ENABLED", True):
            ranged = post(pdf, f"{secrets.token_hex(12)}_p2_6")
        self.assertEqual(ranged.status_code, 200, ranged.text)
        header = json.loads(ranged.headers["x-tavonel-cdr-raster-budget"])
        self.assertEqual(sum(header["pagesPerRung"].values()), 4)
        self.assertEqual(header["budgetBytes"], 18 * MIB)
        self.assertEqual(len(page_images(ranged.content)), 4)
        off = post(pdf, f"{secrets.token_hex(12)}_p2_6")
        self.assertEqual(off.status_code, 200, off.text)
        self.assertNotIn("x-tavonel-cdr-raster-budget", off.headers)


class ResponseClampTest(unittest.TestCase):
    """At the stage whose handoff bound is 45 MiB, the budget is one streamed Cloud Run response: 44 MiB (was 31)."""

    STAGE_1 = app_module.STAGE_LIMITS["1"]

    def raster_of_size(self, size: int, *, enabled: bool) -> tuple[int, dict[str, object]]:
        """A real rasterize_pages run whose saved file is made `size` bytes long (zero padded)."""
        save = app_module._save_pdf

        def save_padded(document: object, target: Path) -> None:
            save(document, target)  # type: ignore[arg-type]
            with target.open("r+b") as stream:
                stream.truncate(size)

        report: dict[str, object] = {}
        with tempfile.TemporaryDirectory() as work, patch.object(app_module, "LIMITS", self.STAGE_1), \
                patch.object(app_module, "OUTPUT_BUDGET_ENABLED", enabled), patch.object(app_module, "_save_pdf", save_padded):
            source, target = Path(work) / "source.pdf", Path(work) / "sanitized.pdf"
            source.write_bytes(blank_pdf(1))
            return app_module.rasterize_pages(source, target, None, report)[0], report

    def test_the_stage_one_handoff_bound_is_above_the_response_clamp(self) -> None:
        self.assertEqual(self.STAGE_1.output_bytes, 45 * MIB)
        with patch.object(app_module, "LIMITS", self.STAGE_1):
            self.assertEqual(app_module.output_budget_bytes(), 44 * MIB)

    def test_44_mib_is_accepted_and_44_mib_plus_one_is_refused_with_the_switch_on(self) -> None:
        size, report = self.raster_of_size(44 * MIB, enabled=True)
        self.assertEqual((size, report["budgetBytes"]), (44 * MIB, 44 * MIB))
        self.assertEqual(refused_by(lambda: self.raster_of_size(44 * MIB + 1, enabled=True)), REFUSED)

    def test_the_same_output_is_not_clamped_with_the_switch_off_but_the_stage_bound_still_refuses(self) -> None:
        self.assertEqual(self.raster_of_size(44 * MIB + 1, enabled=False)[0], 44 * MIB + 1)
        self.assertEqual(self.raster_of_size(45 * MIB, enabled=False)[0], 45 * MIB)
        self.assertEqual(refused_by(lambda: self.raster_of_size(45 * MIB + 1, enabled=False)), REFUSED)


class LadderTest(unittest.TestCase):
    """WO-CEILING-4 re-measurement: the ladder has to reach pages no codec likes.

    With five rungs, four 80-page high-entropy cells still overspent the 18 MiB budget (RECEIPT-1b-v2).
    These pin the two rungs added for them: their order (each later rung smaller than the one before) and
    the margin the last one leaves, so deleting either turns a test red.
    """

    def test_the_ladder_names_its_rungs_in_order(self) -> None:
        self.assertEqual(
            [rung.name for rung in app_module.RASTER_LADDER],
            [
                "flate-rgb",
                "jpeg-rgb-q85",
                "jpeg-rgb-q70",
                "jpeg-rgb-q60",
                "jpeg-gray-q60",
                "jpeg-gray-q45",
                "jpeg-gray-q60-s75",
            ],
        )

    def test_a_noise_page_gets_smaller_at_every_later_rung(self) -> None:
        bitmap = pdfium.PdfBitmap.from_pil(noise_image(300, 400))
        try:
            sizes = [len(app_module._one_page_pdf(300.0, 400.0, bitmap, rung)) for rung in app_module.RASTER_LADDER]
        finally:
            bitmap.close()
        for earlier, later in zip(sizes, sizes[1:]):
            self.assertLess(later, earlier, f"sizes {sizes}")
        # The last rung is the margin of last resort: at most 40 percent of rung 0 on noise.
        self.assertLess(sizes[-1], sizes[0] * 2 // 5, f"sizes {sizes}")

    def test_the_downscaled_rung_keeps_the_page_box(self) -> None:
        bitmap = pdfium.PdfBitmap.from_pil(noise_image(300, 400))
        try:
            encoded = app_module._one_page_pdf(300.0, 400.0, bitmap, app_module.RASTER_LADDER[-1])
        finally:
            bitmap.close()
        document = pdfium.PdfDocument(encoded)
        try:
            width, height = document[0].get_size()
        finally:
            document.close()
        self.assertAlmostEqual(float(width), 300.0, places=1)
        self.assertAlmostEqual(float(height), 400.0, places=1)


class ExtendedBudgetTest(unittest.TestCase):
    """The ladder keeps its FIRST target exactly; only a document no rung fits is laddered again to the extended budget.

    Budgets are patched to small numbers so a noise_pdf(8) document (flate 25.2 MB, rung floor between 1 and 1.5 MiB,
    measured) sits where a 30-42 MiB scan sits against 31 MiB and 44 MiB.
    """

    STAGE_1 = app_module.STAGE_LIMITS["1"]
    STAMPS = re.compile(rb"/CreationDate\(D:[0-9]{14}[^)]{0,16}\)|/ID\s*\[\s*<[0-9A-Fa-f]{32}>\s*<[0-9A-Fa-f]{32}>\s*\]")

    def run_with(self, first: int, extended: int) -> tuple[int, bytes, dict[str, object]]:
        report: dict[str, object] = {}
        with tempfile.TemporaryDirectory() as work, patch.object(app_module, "LIMITS", self.STAGE_1), \
                patch.object(app_module, "OUTPUT_BUDGET_ENABLED", True), \
                patch.object(app_module, "RESPONSE_BUDGET_BYTES", first), \
                patch.object(app_module, "STREAMED_RESPONSE_BUDGET_BYTES", extended):
            source, target = Path(work) / "source.pdf", Path(work) / "sanitized.pdf"
            source.write_bytes(noise_pdf(8))
            size = app_module.rasterize_pages(source, target, None, report)[0]
            return size, self.STAMPS.sub(b"", target.read_bytes()), report

    def test_the_first_target_is_the_pre_streaming_31_mib_at_stage_1_and_18_mib_below(self) -> None:
        for limits, first, extended in ((self.STAGE_1, 31 * MIB, 44 * MIB), (app_module.STAGE_LIMITS["1b"], 18 * MIB, 18 * MIB),
                                        (PRODUCTION_LIMITS, 18 * MIB, 18 * MIB)):
            with patch.object(app_module, "LIMITS", limits):
                self.assertEqual((app_module.first_output_budget_bytes(), app_module.output_budget_bytes()), (first, extended))

    def test_a_document_that_fits_the_first_target_is_byte_identical_to_the_old_policy(self) -> None:
        first = 20 * MIB
        # The old policy: one budget, `first`, nothing beyond it (extended == first means no second attempt).
        old_size, old_bytes, old_report = self.run_with(first, first)
        new_size, new_bytes, new_report = self.run_with(first, 45 * MIB)
        self.assertEqual(new_bytes, old_bytes)
        self.assertEqual((new_size, new_report["pagesPerRung"], new_report["budgetBytes"]),
                         (old_size, old_report["pagesPerRung"], first))
        self.assertIn("jpeg-rgb-q85", new_report["pagesPerRung"])  # type: ignore[operator]  # it stepped down, as before
        # Had the extended budget been the first target the pages would have kept the top rung: the bug this prevents.
        _, other_bytes, other_report = self.run_with(45 * MIB, 45 * MIB)
        self.assertNotEqual(other_bytes, new_bytes)
        self.assertEqual(other_report["pagesPerRung"], {"flate-rgb": 8})

    def test_a_document_no_rung_fits_under_the_first_target_is_accepted_through_the_extension(self) -> None:
        first, extended = MIB, 3 * MIB
        self.assertEqual(refused_by(lambda: self.run_with(first, first)), REFUSED)  # the old policy refused it
        size, output, report = self.run_with(first, extended)
        self.assertLessEqual(size, extended)
        self.assertGreater(size, first)
        self.assertEqual(report["budgetBytes"], extended)
        self.assertEqual(sum(report["pagesPerRung"].values()), 8)  # type: ignore[union-attr]
        # Exactly what a run with the extended budget alone produces.
        direct_size, direct_bytes, direct_report = self.run_with(extended, extended)
        self.assertEqual((size, output, report["pagesPerRung"]), (direct_size, direct_bytes, direct_report["pagesPerRung"]))

    def test_a_document_above_the_extended_budget_is_still_the_named_422(self) -> None:
        self.assertEqual(refused_by(lambda: self.run_with(MIB // 2, MIB)), REFUSED)

    def test_a_refusal_that_is_not_a_budget_refusal_is_not_retried(self) -> None:
        calls: list[int] = []
        real = app_module._rasterize_pages

        def counting(*args: object) -> tuple[int, int, int]:
            calls.append(args[-1])  # type: ignore[arg-type]
            return real(*args)  # type: ignore[arg-type]

        with patch.object(app_module, "_rasterize_pages", counting):
            self.assertEqual(refused_by(lambda: self.run_with(MIB // 2, MIB)), REFUSED)
        self.assertEqual(calls, [MIB // 2, MIB])  # a budget refusal: both attempts
        calls.clear()
        with tempfile.TemporaryDirectory() as work, patch.object(app_module, "_rasterize_pages", counting), \
                patch.object(app_module, "OUTPUT_BUDGET_ENABLED", True):
            source, target = Path(work) / "source.pdf", Path(work) / "sanitized.pdf"
            source.write_bytes(b"not a pdf")
            self.assertEqual(refused_by(lambda: app_module.rasterize_pages(source, target, None)),
                             (422, "CDR source renderer rejected this document"))
        self.assertEqual(len(calls), 1)  # not a budget refusal: one attempt


class StreamedResponseTest(unittest.TestCase):
    """/v1/disarm streams the sanitized PDF (chunked, no content-length): Cloud Run's 32 MiB cap is a fixed-length cap.

    The length travels in `x-tavonel-cdr-output-bytes` and the worker verifies the whole body against
    `x-tavonel-cdr-output-sha256`. Synthetic bytes only; no customer file.
    """

    @staticmethod
    def synthetic_pdf(size: int) -> bytes:
        head = b"%PDF-1.7\n"
        return head + (hashlib.sha256(b"synthetic").digest() * (size // 32 + 1))[: size - len(head)]

    def disarm_writing(self, output: bytes, request_id: str, source: bytes | None = None) -> object:
        def fake_rasterize(source_path: Path, target: Path, page_range: object, report: dict[str, object]) -> tuple[int, int, int]:
            target.write_bytes(output)
            return len(output), 1, 1

        with patch.object(app_module, "rasterize_pages", fake_rasterize):
            return post(source or blank_pdf(1), request_id)

    def test_a_40_mib_output_is_streamed_whole_with_its_digest_and_length(self) -> None:
        output = self.synthetic_pdf(40 * MIB)
        self.assertGreater(len(output), app_module.CLOUD_RUN_RESPONSE_CAP_BYTES)
        response = self.disarm_writing(output, "a1b2c3d4e5f60718293a4b5c")
        self.assertEqual(response.status_code, 200)  # type: ignore[attr-defined]
        headers = response.headers  # type: ignore[attr-defined]
        # Chunked: a content-length is what Cloud Run's 32 MiB cap counts.
        self.assertNotIn("content-length", headers)
        self.assertEqual(headers["x-tavonel-cdr-output-bytes"], str(len(output)))
        self.assertEqual(headers["x-tavonel-cdr-output-sha256"], "sha256:" + hashlib.sha256(output).hexdigest())
        self.assertEqual(headers["x-tavonel-cdr-status"], "clean")
        self.assertEqual(headers["content-type"], "application/pdf")
        self.assertEqual(headers["cache-control"], "no-store")
        self.assertEqual(response.content, output)  # type: ignore[attr-defined]

    def test_the_work_directory_is_removed_after_the_stream(self) -> None:
        seen: list[Path] = []

        def fake_rasterize(source_path: Path, target: Path, page_range: object, report: dict[str, object]) -> tuple[int, int, int]:
            seen.append(target.parent)
            target.write_bytes(self.synthetic_pdf(MIB))
            return MIB, 1, 1

        with patch.object(app_module, "rasterize_pages", fake_rasterize):
            self.assertEqual(post(blank_pdf(1), "b1b2c3d4e5f60718293a4b5c").status_code, 200)
        self.assertEqual(len(seen), 1)
        self.assertFalse(seen[0].exists())

    def test_a_ranged_answer_keeps_its_range_headers_and_names_its_length(self) -> None:
        response = post(blank_pdf(3), "c1b2c3d4e5f60718293a4b5c_p0_2")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers["x-tavonel-cdr-source-pages"], "3")
        self.assertEqual(response.headers["x-tavonel-cdr-page-range"], "0-2")
        self.assertEqual(response.headers["x-tavonel-cdr-output-bytes"], str(len(response.content)))

    def test_a_hostile_oversize_answer_is_still_a_422_on_the_wire_and_streams_nothing(self) -> None:
        def save(document: object, target: Path) -> None:
            target.write_bytes(self.synthetic_pdf(45 * MIB + 1))

        for enabled in (True, False):
            with self.subTest(budget=enabled), patch.object(app_module, "LIMITS", app_module.STAGE_LIMITS["1"]), \
                    patch.object(app_module, "OUTPUT_BUDGET_ENABLED", enabled), patch.object(app_module, "_save_pdf", save):
                response = post(blank_pdf(1), f"d1b2c3d4e5f60718293a4b5c{int(enabled)}")
            self.assertEqual((response.status_code, response.json()["detail"]), REFUSED)
            self.assertNotIn("x-tavonel-cdr-output-bytes", response.headers)


if __name__ == "__main__":
    unittest.main()
