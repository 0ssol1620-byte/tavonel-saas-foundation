"""split_core: inspect and extract, with the failure path of every guard it has."""
from __future__ import annotations

import contextlib
import hashlib
import io
import json
import sys
import time
import types
import unittest
from unittest import mock

import pypdfium2 as pdfium

from pdf_fixtures import build_pdf
from support import FIXTURES, NoNetworkTestCase, pdfium_page_count

import split_core
from split_limits import CHILD_ADDRESS_SPACE_BYTES, MAX_SOURCE_PAGES, REFUSAL_CODES


class InspectTest(NoNetworkTestCase):
    def test_a_valid_pdf_is_counted_hashed_and_labelled_server_counted(self) -> None:
        data = build_pdf(7)
        result = split_core.inspect_pdf(self.write("a.pdf", data))
        self.assertEqual(result, {"ok": True, "pages": 7, "bytes": len(data),
                                  "sha256": hashlib.sha256(data).hexdigest(), "basis": "server_counted"})

    def test_a_matching_claimed_digest_passes_and_a_different_one_is_refused(self) -> None:
        data = build_pdf(2)
        path = self.write("a.pdf", data)
        self.assertTrue(split_core.inspect_pdf(path, hashlib.sha256(data).hexdigest())["ok"])
        self.assertEqual(split_core.inspect_pdf(path, "0" * 64)["code"], "SOURCE_SHA256_MISMATCH")

    def test_every_refusal_names_a_code_in_the_vocabulary(self) -> None:
        cases = {
            "SOURCE_EMPTY": self.write("empty.pdf", b""),
            "SOURCE_NOT_A_PDF": self.write("text.pdf", b"hello, this is not a pdf" * 20),
            "SOURCE_MALFORMED": self.write("trunc.pdf", build_pdf(3, truncate_to=300)),
            "SOURCE_ENCRYPTED": FIXTURES / "encrypted_user_password.pdf",
        }
        for code, path in cases.items():
            result = split_core.inspect_pdf(path)
            self.assertEqual((result["ok"], result["code"]), (False, code), code)
            self.assertIn(result["code"], REFUSAL_CODES)

    def test_an_encrypted_pdf_with_an_empty_user_password_is_refused_not_decrypted(self) -> None:
        # pdfium opens it without a password; writing a part from it would strip the encryption.
        path = FIXTURES / "encrypted_empty_user_password.pdf"
        self.assertEqual(pdfium_page_count(path), 3, "the fixture must be one pdfium opens, or this proves nothing")
        self.assertEqual(split_core.inspect_pdf(path), {"ok": False, "code": "SOURCE_ENCRYPTED"})

    def test_a_pointer_pdfium_would_repair_is_refused_instead_of_billed_on(self) -> None:
        # pdfium rebuilds a file whose startxref is wrong or missing and counts what it finds; a file
        # two readers could read differently is refused. (pypdfium2 5.13 does NOT rebuild a file cut
        # inside its trailer, so that one is refused as malformed either way; it is kept as a case.)
        repaired = {
            "startxref points seven bytes off": build_pdf(3, startxref_delta=7),
            "no startxref at all": build_pdf(3, drop_startxref=True),
        }
        for label, data in repaired.items():
            self.assertEqual(pdfium_page_count(data), 3, f"{label}: pdfium must repair this or the guard is not what refuses it")
        cases = {**repaired, "cut inside the trailer": build_pdf(3, truncate_to=len(build_pdf(3)) - 40)}
        for label, data in cases.items():
            result = split_core.inspect_pdf(self.write("x.pdf", data))
            self.assertEqual((result["ok"], result["code"]), (False, "SOURCE_MALFORMED"), label)

    def test_a_source_over_the_byte_policy_is_refused_before_pdfium_opens_it(self) -> None:
        path = self.write("a.pdf", build_pdf(2))
        with mock.patch.object(split_core, "MAX_SOURCE_BYTES", 100), mock.patch.object(split_core.pdfium, "PdfDocument") as opened:
            result = split_core.inspect_pdf(path)
        self.assertEqual(result["code"], "SOURCE_TOO_LARGE")
        opened.assert_not_called()

    def test_a_page_count_over_the_policy_is_refused_on_the_claim_without_touching_a_page(self) -> None:
        # pdfium trusts a /Count below 1,048,575 that it cannot contradict cheaply; the bound is ours.
        path = self.write("claim.pdf", build_pdf(3, count_claim=MAX_SOURCE_PAGES + 1))
        with mock.patch.object(pdfium.PdfDocument, "get_page_size") as touched:
            result = split_core.inspect_pdf(path)
        self.assertEqual((result["code"], result["claimed_pages"]), ("SOURCE_PAGE_COUNT_EXCEEDED", MAX_SOURCE_PAGES + 1))
        touched.assert_not_called()

    def test_a_claimed_count_the_file_cannot_back_up_is_unverified_not_quoted(self) -> None:
        result = split_core.inspect_pdf(self.write("lie.pdf", build_pdf(3, count_claim=5)))
        self.assertEqual((result["ok"], result["code"]), (False, "SOURCE_PAGE_COUNT_UNVERIFIED"))
        self.assertEqual(result["claimed_pages"], 5)

    def test_the_count_the_splitter_alone_cannot_catch_is_recorded_not_assumed(self) -> None:
        # Documented limit (README): pdfium recomputes an absurd /Count and a cyclic Kids, so the true
        # leaf count comes back. The plan-level cross-check with the TypeScript probe is what refuses
        # these; if this ever starts failing, pdfium changed and the receipts need a rerun.
        for data in (build_pdf(3, count_claim=10_000_000), build_pdf(3, cyclic=True)):
            self.assertEqual(split_core.inspect_pdf(self.write("w.pdf", data))["pages"], 3)

    def test_a_count_below_the_real_page_count_is_accepted_by_the_splitter_alone_so_phase_b_must_reconcile(self) -> None:
        # Review r1 note 1: 5 real pages under /Count 2, 0 or -1 come back ok with the LOWER number (2, or the real count),
        # and pages 3..5 would be silently absent from every part. Only the TypeScript probe (reconcilePageCounts ->
        # COUNT_MISMATCH) can see it. parts-cross-tree.test.ts fails if a consumer of the splitter skips that call.
        low = split_core.inspect_pdf(self.write("low.pdf", build_pdf(5, count_claim=2)))
        self.assertEqual((low["ok"], low["pages"]), (True, 2))
        for claim in (0, -1):
            self.assertTrue(split_core.inspect_pdf(self.write(f"c{claim}.pdf", build_pdf(3, count_claim=claim)))["ok"], claim)

    def test_the_module_docstring_does_not_promise_a_refusal_the_code_does_not_give(self) -> None:
        text = split_core.__doc__ or ""
        self.assertNotIn("is a refusal, not a number that gets quoted", text)
        self.assertIn("does NOT catch", text, "the docstring must name what the splitter alone accepts")
        for lie in ("cyclic", "10,000,000", "/Count below"):
            self.assertIn(lie, text)


class ExtractTest(NoNetworkTestCase):
    def test_a_range_becomes_a_part_whose_bytes_are_measured_after_writing(self) -> None:
        source = self.write("s.pdf", build_pdf(10))
        out = self.dir / "p.pdf"
        result = split_core.extract_part(source, out, 2, 6, "0")
        self.assertEqual((result["ok"], result["first0"], result["end0"], result["pages"]), (True, 2, 6, 4))
        self.assertEqual(result["bytes"], out.stat().st_size)
        self.assertEqual(result["sha256"], hashlib.sha256(out.read_bytes()).hexdigest())
        self.assertEqual(pdfium_page_count(out), 4)

    def test_the_same_range_written_twice_is_the_same_bytes(self) -> None:
        # Replays must collide on purpose (DESIGN 2.1): an identical existing object is accepted.
        source = self.write("s.pdf", build_pdf(10))
        first = split_core.extract_part(source, self.dir / "a.pdf", 0, 5, "0")
        time.sleep(1.2)  # pdfium stamps a creation time to the second; the part must not carry it
        second = split_core.extract_part(source, self.dir / "b.pdf", 0, 5, "0")
        self.assertEqual(first["sha256"], second["sha256"])
        self.assertNotIn(b"(D:2", (self.dir / "a.pdf").read_bytes())  # no 20xx stamp survives

    def test_an_oversize_part_is_deleted_and_reported_with_its_measured_bytes(self) -> None:
        source = self.write("s.pdf", build_pdf(2, own_blob_bytes=3 * 1024 * 1024))
        out = self.dir / "p.pdf"
        result = split_core.extract_part(source, out, 0, 2, "0")
        self.assertEqual((result["ok"], result["code"], result["pages"]), (False, "PART_OVERSIZE", 2))
        self.assertGreater(result["bytes"], 5 * 1024 * 1024)
        self.assertFalse(out.exists(), "an oversize part must never be left behind to be uploaded")

    def test_a_single_page_that_is_too_heavy_is_a_named_refusal_with_its_page_number(self) -> None:
        source = self.write("s.pdf", build_pdf(3, own_blob_bytes=6 * 1024 * 1024))
        result = split_core.extract_part(source, self.dir / "p.pdf", 1, 2, "0")
        self.assertEqual((result["code"], result["first_page"], result["pages"]), ("PART_PAGE_TOO_HEAVY", 2, 1))

    def test_a_shared_resource_is_copied_into_every_part_which_is_the_inflation_gate_g_s3_measures(self) -> None:
        source = self.write("s.pdf", build_pdf(6, shared_blob_bytes=1024 * 1024))
        whole = split_core.extract_part(source, self.dir / "w.pdf", 0, 6, "0")
        halves = [split_core.extract_part(source, self.dir / f"h{i}.pdf", i * 3, i * 3 + 3, "0") for i in range(2)]
        self.assertLess(whole["bytes"], 1.2 * 1024 * 1024)
        self.assertGreater(sum(int(h["bytes"]) for h in halves), 1.9 * 1024 * 1024)

    def test_ranges_stages_and_sources_that_cannot_be_split_are_refused_by_name(self) -> None:
        source = self.write("s.pdf", build_pdf(10))
        for first0, end0, stage, code in [(5, 5, "0", "RANGE_INVALID"), (-1, 3, "0", "RANGE_INVALID"),
                                          (0, 11, "0", "RANGE_INVALID"), (0, 81, "0", "RANGE_INVALID"),
                                          (0, 2, "7", "SPLIT_STAGE_UNKNOWN")]:
            result = split_core.extract_part(source, self.dir / "p.pdf", first0, end0, stage)
            self.assertEqual((result["ok"], result["code"]), (False, code), (first0, end0, stage))
        for path in (FIXTURES / "encrypted_empty_user_password.pdf", self.write("bad.pdf", build_pdf(3, startxref_delta=9))):
            self.assertFalse(split_core.extract_part(path, self.dir / "p.pdf", 0, 2, "0")["ok"], path.name)
        self.assertFalse((self.dir / "p.pdf").exists())

    def test_a_range_over_the_stages_page_limit_is_refused_even_when_the_source_has_the_pages(self) -> None:
        source = self.write("s.pdf", build_pdf(100))
        too_many = split_core.extract_part(source, self.dir / "a.pdf", 0, 81, "0")
        self.assertEqual((too_many["ok"], too_many["code"]), (False, "RANGE_INVALID"))
        self.assertTrue(split_core.extract_part(source, self.dir / "b.pdf", 0, 80, "0")["ok"])
        self.assertTrue(split_core.extract_part(source, self.dir / "c.pdf", 0, 81, "1")["ok"], "stage 1 allows 200 pages")
        self.assertFalse(split_core.extract_part(source, self.dir / "d.pdf", 0, 81, "1b")["ok"], "stage 1b is 80 pages")

    def test_stage_one_allows_the_larger_part_and_stage_zero_does_not(self) -> None:
        source = self.write("s.pdf", build_pdf(2, own_blob_bytes=3 * 1024 * 1024))
        self.assertFalse(split_core.extract_part(source, self.dir / "a.pdf", 0, 2, "0")["ok"])
        self.assertTrue(split_core.extract_part(source, self.dir / "b.pdf", 0, 2, "1")["ok"])

    def test_a_written_part_that_does_not_reopen_with_its_pages_is_not_returned(self) -> None:
        source = self.write("s.pdf", build_pdf(5))
        out = self.dir / "p.pdf"
        real_import = pdfium.PdfDocument.import_pages

        def drops_a_page(self_: pdfium.PdfDocument, pdf: pdfium.PdfDocument, pages: list[int] | None = None, index: int | None = None) -> None:
            real_import(self_, pdf, (pages or [])[:-1], index)

        with mock.patch.object(pdfium.PdfDocument, "import_pages", drops_a_page):
            result = split_core.extract_part(source, out, 0, 2, "0")
        self.assertEqual((result["ok"], result["code"]), (False, "SOURCE_MALFORMED"))
        self.assertFalse(out.exists())


class AddressSpaceCapTest(NoNetworkTestCase):
    """The only bound on a decompression-heavy object stream is the child's address-space cap (G-S4)."""

    def run_main(self, fake_resource: object) -> tuple[dict[str, object], mock.Mock]:
        path = self.write("a.pdf", build_pdf(2))
        out = io.StringIO()
        with mock.patch.dict(sys.modules, {"resource": fake_resource}), contextlib.redirect_stdout(out),                 mock.patch.object(split_core, "inspect_pdf", wraps=split_core.inspect_pdf) as inspected:
            split_core.main(["split_core.py", "inspect", str(path)])
        return json.loads(out.getvalue()), inspected

    def test_where_the_platform_has_a_cap_it_is_set_to_the_documented_bytes_before_any_parse(self) -> None:
        calls: list[tuple[int, tuple[int, int]]] = []
        fake = types.SimpleNamespace(RLIMIT_AS=9, setrlimit=lambda which, limits: calls.append((which, limits)))
        answer, inspected = self.run_main(fake)
        self.assertEqual(calls, [(9, (CHILD_ADDRESS_SPACE_BYTES, CHILD_ADDRESS_SPACE_BYTES))])
        self.assertTrue(answer["ok"])
        inspected.assert_called_once()

    def test_a_cap_that_cannot_be_set_is_not_skipped_the_child_refuses_to_parse(self) -> None:
        def cannot(which: int, limits: tuple[int, int]) -> None:
            raise OSError("not permitted")

        answer, inspected = self.run_main(types.SimpleNamespace(RLIMIT_AS=9, setrlimit=cannot))
        self.assertEqual(answer, {"ok": False, "code": "SPLIT_UNAVAILABLE"})
        inspected.assert_not_called()

    def test_a_platform_without_the_resource_module_runs_uncapped_which_the_receipts_state(self) -> None:
        answer, inspected = self.run_main(None)  # sys.modules["resource"] = None makes `import resource` raise ImportError
        self.assertTrue(answer["ok"])
        inspected.assert_called_once()


if __name__ == "__main__":
    unittest.main()
