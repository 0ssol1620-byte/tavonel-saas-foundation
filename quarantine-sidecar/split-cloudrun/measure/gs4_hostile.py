"""G-S4: hostile-input negatives. Each input must end in a NAMED outcome inside a hard time bound.

    py -3.13 measure/gs4_hostile.py <out_dir>

Every case goes through runner.py -> split_core.py (a watched child), as the service runs it. Inputs are
generated here (tests/pdf_fixtures.py plus two checked-in encrypted fixtures); none is customer data, nothing
touches a network. The result per case is the splitter's own answer, with wall time and the peak resident
memory of the child tree sampled every 20 ms. Where the answer is NOT a refusal, the case says so and names
the second layer that is expected to catch it (parts.ts reconcilePageCounts, tested in parts.test.ts); a case
whose only protection is that second layer is `fails_closed_alone: false`, which is the honest reading of
"every negative fails closed".

Not measured here: the Linux address-space cap (RLIMIT_AS; this host is Windows, so a runaway allocation is
bounded by wall clock only) and Cloud Run memory. Both belong to G-S1 on a zero-traffic revision.
"""
from __future__ import annotations

import json
import re
import secrets
import sys
import tempfile
import threading
import time
from pathlib import Path

import psutil

SERVICE = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(SERVICE), str(SERVICE / "tests")]

import pypdfium2 as pdfium  # noqa: E402

import runner  # noqa: E402
from pdf_fixtures import build_pdf, flate_bomb_object_stream, flate_bomb_page_content  # noqa: E402
from split_limits import INSPECT_TIMEOUT_SECONDS, REFUSAL_CODES  # noqa: E402

FIXTURES = SERVICE / "tests" / "fixtures"
SLACK_SECONDS = 3.0  # the bound is the runner's kill; this much is allowed for process start and teardown
MIB = 1 << 20


class PeakMemory:
    """Peak resident set of every descendant of this process, sampled in a thread."""

    def __init__(self) -> None:
        self.peak = 0
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._run, daemon=True)

    def _run(self) -> None:
        me = psutil.Process()
        while not self._stop.is_set():
            try:
                total = sum(c.memory_info().rss for c in me.children(recursive=True))
            except psutil.Error:
                total = 0
            self.peak = max(self.peak, total)
            time.sleep(0.02)

    def __enter__(self) -> "PeakMemory":
        self._thread.start()
        return self

    def __exit__(self, *_: object) -> None:
        self._stop.set()
        self._thread.join()


def truncated(data: bytes, keep: int) -> bytes:
    return data[:keep]


def cases() -> list[dict[str, object]]:
    good = build_pdf(5)
    corrupt_xref = good.replace(b"xref\n0 ", b"xrex\n0 ", 1)
    huge_offsets = re.sub(rb"(?m)^\d{10}(?= 00000 n )", b"9999999999", good, count=1)
    assert huge_offsets != good, "the offset corruption must change the file or the case proves nothing"
    garbage_body = b"%PDF-1.7\n" + secrets.token_bytes(1 * MIB)
    # (id, class, bytes, acceptable named codes, fails_closed_alone expected, note)
    out: list[dict[str, object]] = [
        {"id": "xref-startxref-off-by-7", "class": "malformed xref", "data": build_pdf(5, startxref_delta=7), "accept": {"SOURCE_MALFORMED"}},
        {"id": "xref-startxref-missing", "class": "malformed xref", "data": build_pdf(5, drop_startxref=True), "accept": {"SOURCE_MALFORMED"}},
        {"id": "xref-keyword-corrupted", "class": "malformed xref", "data": corrupt_xref, "accept": {"SOURCE_MALFORMED"}},
        {"id": "xref-offsets-point-past-eof", "class": "malformed xref", "data": huge_offsets, "accept": {"SOURCE_MALFORMED", "SOURCE_PAGE_COUNT_UNVERIFIED"},
         "second_layer": "parts.ts reconcilePageCounts: probe XREF_MISMATCH (pdf-probe-differential.test.ts, 'r4 xref: an entry points one byte before its object')",
         "note": "pdfium rebuilds the table and counts the true pages; the startxref pointer check does not read entries"},
        {"id": "page-tree-cyclic", "class": "cyclic page tree", "data": build_pdf(3, cyclic=True), "accept": {"SOURCE_MALFORMED", "SOURCE_PAGE_COUNT_UNVERIFIED"},
         "second_layer": "parts.ts reconcilePageCounts: probe PAGE_TREE_CYCLIC => SPLIT_PAGE_COUNT_DISAGREE"},
        {"id": "claims-10-million-pages", "class": "claimed page count", "data": build_pdf(3, count_claim=10_000_000), "accept": {"SOURCE_PAGE_COUNT_EXCEEDED", "SOURCE_PAGE_COUNT_UNVERIFIED"},
         "second_layer": "parts.ts reconcilePageCounts: probe COUNT_MISMATCH => SPLIT_PAGE_COUNT_DISAGREE"},
        {"id": "claims-1-million-pages", "class": "claimed page count", "data": build_pdf(3, count_claim=1_000_000), "accept": {"SOURCE_PAGE_COUNT_EXCEEDED", "SOURCE_PAGE_COUNT_UNVERIFIED"}},
        {"id": "claims-100000-pages", "class": "claimed page count", "data": build_pdf(3, count_claim=100_000), "accept": {"SOURCE_PAGE_COUNT_EXCEEDED", "SOURCE_PAGE_COUNT_UNVERIFIED"}},
        {"id": "claims-10001-pages", "class": "claimed page count", "data": build_pdf(3, count_claim=10_001), "accept": {"SOURCE_PAGE_COUNT_EXCEEDED"}},
        {"id": "claims-5-pages-has-3", "class": "claimed page count", "data": build_pdf(3, count_claim=5), "accept": {"SOURCE_PAGE_COUNT_UNVERIFIED"}},
        {"id": "real-10000-pages", "class": "page-count boundary (legitimate)", "data": build_pdf(10_000), "accept": set(), "must_be_ok": True},
        {"id": "real-10001-pages", "class": "page-count boundary", "data": build_pdf(10_001), "accept": {"SOURCE_PAGE_COUNT_EXCEEDED"}},
        {"id": "encrypted-user-password", "class": "encrypted", "data": (FIXTURES / "encrypted_user_password.pdf").read_bytes(), "accept": {"SOURCE_ENCRYPTED"}},
        {"id": "encrypted-empty-user-password", "class": "encrypted", "data": (FIXTURES / "encrypted_empty_user_password.pdf").read_bytes(), "accept": {"SOURCE_ENCRYPTED"}},
        {"id": "truncated-half", "class": "truncated", "data": truncated(good, len(good) // 2), "accept": {"SOURCE_MALFORMED"}},
        {"id": "truncated-last-40-bytes", "class": "truncated", "data": truncated(good, len(good) - 40), "accept": {"SOURCE_MALFORMED"}},
        {"id": "truncated-header-only", "class": "truncated", "data": b"%PDF-1.7\n", "accept": {"SOURCE_MALFORMED"}},
        {"id": "truncated-300-bytes", "class": "truncated", "data": truncated(good, 300), "accept": {"SOURCE_MALFORMED"}},
        {"id": "pdf-header-then-random-1MiB", "class": "garbage", "data": garbage_body, "accept": {"SOURCE_MALFORMED"}},
        {"id": "empty-file", "class": "garbage", "data": b"", "accept": {"SOURCE_EMPTY"}},
        {"id": "not-a-pdf-text", "class": "garbage", "data": b"hello, this is not a pdf\n" * 200, "accept": {"SOURCE_NOT_A_PDF"}},
    ]
    for size in (64 * MIB, 256 * MIB, 512 * MIB):
        out.append({"id": f"objstm-inflates-to-{size // MIB}MiB", "class": "decompression-heavy (object stream)", "data": flate_bomb_object_stream(size),
                    "accept": {"SOURCE_MALFORMED", "SOURCE_PAGE_COUNT_UNVERIFIED", "SPLIT_TIMEOUT", "SPLIT_CHILD_FAILED"}, "cap_only": True})
    for size in (256 * MIB, 512 * MIB):
        out.append({"id": f"page-content-inflates-to-{size // MIB}MiB", "class": "decompression-heavy (page content)", "data": flate_bomb_page_content(size),
                    "accept": set(), "optional_ok": True,
                    "note": "the splitter never decodes page content: the compressed bytes are what is copied and sized"})
    return out


def run_case(case: dict[str, object], scratch: Path) -> dict[str, object]:
    path = scratch / "in.pdf"
    data = case["data"]
    assert isinstance(data, bytes)
    path.write_bytes(data)
    started = time.monotonic()
    with PeakMemory() as memory:
        answer = runner.inspect_source(path)
    elapsed = time.monotonic() - started
    row: dict[str, object] = {"id": case["id"], "class": case["class"], "input_bytes": len(data),
                              "answer": "ok" if answer.get("ok") is True else answer.get("code"),
                              "wall_seconds": round(elapsed, 3), "peak_child_rss_mib": round(memory.peak / MIB, 1)}
    if answer.get("ok") is True:
        row["pages"] = answer["pages"]
    # one cut on the same input where inspect said ok: a part must also be written safely
    if answer.get("ok") is True and int(answer["pages"]) >= 1:  # type: ignore[arg-type]
        end0 = min(int(answer["pages"]), 3)  # type: ignore[arg-type]
        cut_started = time.monotonic()
        with PeakMemory() as cut_memory:
            cut = runner.split_part(path, scratch / "part.pdf", 0, end0, "0")
        row["cut"] = {"answer": "ok" if cut.get("ok") is True else cut.get("code"), "wall_seconds": round(time.monotonic() - cut_started, 3),
                      "peak_child_rss_mib": round(cut_memory.peak / MIB, 1), "bytes": cut.get("bytes")}
        (scratch / "part.pdf").unlink(missing_ok=True)
    accept = case["accept"]
    assert isinstance(accept, set)
    in_bound = elapsed <= INSPECT_TIMEOUT_SECONDS + SLACK_SECONDS
    named = answer.get("ok") is True or answer.get("code") in REFUSAL_CODES
    closed = answer.get("code") in accept
    ok_allowed = bool(case.get("must_be_ok")) or bool(case.get("optional_ok"))
    if in_bound and named and answer.get("ok") is True and case.get("cap_only"):
        verdict = "BOUNDED_ONLY_BY_LINUX_CAP"  # accepted here: no RLIMIT_AS on this host, so nothing but memory stopped it
    elif in_bound and named and (closed or (answer.get("ok") is True and ok_allowed)):
        verdict = "PASS"
    elif in_bound and named and answer.get("ok") is True and case.get("second_layer"):
        verdict = "NEEDS_SECOND_LAYER"
    else:
        verdict = "FAIL"
    row.update(in_time_bound=in_bound, named_outcome=named, fails_closed_alone=closed, verdict=verdict)
    if case.get("second_layer"):
        row["second_layer"] = case["second_layer"]
    if case.get("note"):
        row["note"] = case["note"]
    return row


def main(argv: list[str]) -> int:
    out_dir = Path(argv[1])
    out_dir.mkdir(parents=True, exist_ok=True)
    rows = []
    with tempfile.TemporaryDirectory(prefix="gs4-") as work:
        scratch = Path(work)
        for case in cases():
            row = run_case(case, scratch)
            rows.append(row)
            print(f"{row['verdict']:<18} {row['id']:<40} {row['answer']} {row['wall_seconds']}s rss={row['peak_child_rss_mib']}MiB", flush=True)
            (scratch / "in.pdf").unlink(missing_ok=True)
    summary = {
        "schema": "tavonel.wo_li_2.g_s4.v1", "cases": len(rows),
        "verdicts": {v: sum(1 for r in rows if r["verdict"] == v) for v in sorted({str(r["verdict"]) for r in rows})},
        "inside_time_bound": sum(1 for r in rows if r["in_time_bound"]), "time_bound_seconds": INSPECT_TIMEOUT_SECONDS + SLACK_SECONDS,
        "named_outcome": sum(1 for r in rows if r["named_outcome"]), "fail_closed_without_a_second_layer": sum(1 for r in rows if r["fails_closed_alone"]),
        "max_wall_seconds": max(float(r["wall_seconds"]) for r in rows), "max_peak_child_rss_mib": max(float(r["peak_child_rss_mib"]) for r in rows),  # type: ignore[arg-type]
        "pypdfium2": str(pdfium.version.PYPDFIUM_INFO),
        "host": "Windows PC: no RLIMIT_AS, not Cloud Run. Time and memory here bound nothing on Cloud Run (G-S1).",
    }
    (out_dir / "results.json").write_text(json.dumps({"summary": summary, "cases": rows}, indent=1, sort_keys=True) + "\n", encoding="utf-8")
    print(json.dumps(summary, indent=1))
    return 0 if summary["verdicts"].get("FAIL", 0) == 0 else 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
