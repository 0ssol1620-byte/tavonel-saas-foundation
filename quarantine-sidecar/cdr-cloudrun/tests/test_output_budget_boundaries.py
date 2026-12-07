"""WO-CEILING-4 review notes (review-CEILING-4 r1, N3): the budget arithmetic, pinned one rule per test.

test_measurement_limits.OutputBudgetTest proves the budget works end to end. These tests pin the numbers
it leaves unguarded, each so that deleting the rule it names turns a test red:

  * the 3 percent reserve and the exact edge of the budget (budget - 1, budget, budget + 1 bytes);
  * a page's share is the remainder over the pages not yet written, so slack carries forward;
  * the share counts the pages of the requested range, not of the whole document;
  * the 31 MiB response clamp at a stage whose handoff bound (45 MiB) is above it.

The page encoder is replaced by a stand-in that returns a valid one-page PDF of an exact length, so the
arithmetic is tested on exact bytes and no JPEG codec (the CDR pin's pypdfium2) is needed.
"""

from __future__ import annotations

import json
import os
import secrets
import sys
import tempfile
import unittest
from collections.abc import Callable
from pathlib import Path
from unittest.mock import patch

import pypdfium2 as pdfium
from fastapi import HTTPException

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))
os.environ.setdefault("TAVONEL_CDR_HMAC", "fixture-cdr-hmac-secret-that-is-long-enough-123")

from test_measurement_limits import blank_pdf, noise_pdf, page_images
from test_page_ranges import post

import app as app_module
from app import MAX_INPUT_BYTES, MAX_PAGES, RASTER_LADDER, Limits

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
            return padded_pdf(lengths[len(run.shares) - 1]), RASTER_LADDER[0]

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
    """At the stage whose handoff bound is 45 MiB, the budget is still one Cloud Run response: 31 MiB."""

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
            self.assertEqual(app_module.output_budget_bytes(), 31 * MIB)

    def test_31_mib_is_accepted_and_31_mib_plus_one_is_refused_with_the_switch_on(self) -> None:
        size, report = self.raster_of_size(31 * MIB, enabled=True)
        self.assertEqual((size, report["budgetBytes"]), (31 * MIB, 31 * MIB))
        self.assertEqual(refused_by(lambda: self.raster_of_size(31 * MIB + 1, enabled=True)), REFUSED)

    def test_the_same_output_is_not_clamped_with_the_switch_off(self) -> None:
        self.assertEqual(self.raster_of_size(31 * MIB + 1, enabled=False)[0], 31 * MIB + 1)


if __name__ == "__main__":
    unittest.main()
