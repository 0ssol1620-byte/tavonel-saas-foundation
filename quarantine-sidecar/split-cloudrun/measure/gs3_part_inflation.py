"""G-S3: part byte inflation. Part bytes MEASURED after writing, against the average-page estimate that
`planLargeDocumentAdmission` and `parts.ts estimatedPagesPerPart` start from (DESIGN 2.6).

    py -3.13 measure/gs3_part_inflation.py <task_catalog.json> <out_dir> [--limit N]

Real code path: every inspect and every cut goes through runner.py -> split_core.py in a child process,
exactly as the service would run it, with pypdfium2 as installed (the receipt records the version). Public
benchmark PDFs only (the catalog the ADR-0004 `FIT` receipt names, sha256 checked); no customer data, no
network, nothing is uploaded. Parts are written to a scratch directory and deleted; the receipt holds
numbers and the PDFs' own public sha256, never their bytes.

The divide-again loop below mirrors `parts.ts cutSource` (halve an oversize range, a single heavy page is a
refusal). It is a second implementation made for measurement, not proof that the two agree.
"""
from __future__ import annotations

import hashlib
import json
import math
import statistics
import sys
import tempfile
import time
from pathlib import Path

SERVICE = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(SERVICE), str(SERVICE / "tests")]

import pypdfium2 as pdfium  # noqa: E402

import runner  # noqa: E402
from pdf_fixtures import build_pdf  # noqa: E402
from split_limits import MAX_PARTS, STAGE_PART_LIMITS  # noqa: E402

STAGE = "0"
MAX_BYTES, MAX_PAGES = STAGE_PART_LIMITS[STAGE]
MAX_CALLS = 1024


def file_sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def estimated_pages_per_part(pages: int, size: int) -> int:
    return min(MAX_PAGES, max(1, MAX_BYTES // math.ceil(size / pages)))


class Cutter:
    """One source, one scratch dir; remembers every range it has cut so a divide never re-measures a range."""

    def __init__(self, source: Path, scratch: Path) -> None:
        self.source, self.scratch, self.seen = source, scratch, {}
        self.calls = 0

    def cut(self, first0: int, end0: int) -> dict[str, object]:
        key = (first0, end0)
        if key not in self.seen:
            self.calls += 1
            out = self.scratch / f"p_{first0}_{end0}.pdf"
            answer = runner.split_part(self.source, out, first0, end0, STAGE)
            out.unlink(missing_ok=True)
            self.seen[key] = answer
        return self.seen[key]


def measure_source(source: Path, size: int, scratch: Path) -> dict[str, object]:
    started = time.monotonic()
    inspected = runner.inspect_source(source)
    row: dict[str, object] = {"bytes": size, "inspect_seconds": round(time.monotonic() - started, 3)}
    if inspected.get("ok") is not True:
        return {**row, "verdict": "inspect_refused", "code": inspected.get("code")}
    pages = int(inspected["pages"])  # type: ignore[arg-type]
    average = math.ceil(size / pages)
    per_part = estimated_pages_per_part(pages, size)
    row.update(pages=pages, average_page_bytes=average, estimated_pages_per_part=per_part,
               needs_split=size > MAX_BYTES or pages > MAX_PAGES)
    cutter = Cutter(source, scratch)
    first_cut = []
    for first0 in range(0, pages, per_part):
        end0 = min(pages, first0 + per_part)
        answer = cutter.cut(first0, end0)
        measured = answer.get("bytes")
        estimate = (end0 - first0) * average
        first_cut.append({"first0": first0, "end0": end0, "answer": "ok" if answer.get("ok") is True else answer.get("code"),
                          "bytes": measured, "estimate_bytes": estimate,
                          "ratio": round(int(measured) / estimate, 4) if isinstance(measured, int) else None})  # type: ignore[arg-type]
    row["first_cut"] = {
        "parts": len(first_cut),
        "oversize": sum(1 for p in first_cut if p["answer"] in ("PART_OVERSIZE", "PART_PAGE_TOO_HEAVY")),
        "other_refusal": sorted({str(p["answer"]) for p in first_cut if p["answer"] not in ("ok", "PART_OVERSIZE", "PART_PAGE_TOO_HEAVY")}),
        "sum_bytes": sum(int(p["bytes"]) for p in first_cut if isinstance(p["bytes"], int)),  # type: ignore[arg-type]
        "max_ratio": max((p["ratio"] for p in first_cut if p["ratio"] is not None), default=None),  # type: ignore[type-var]
        "ratios": [p["ratio"] for p in first_cut],
    }
    # divide again
    pending = [(f, min(pages, f + per_part)) for f in range(0, pages, per_part)][::-1]
    done: list[tuple[int, int, int]] = []
    refusal: dict[str, object] | None = None
    while pending and refusal is None:
        if len(done) + len(pending) > MAX_PARTS or cutter.calls >= MAX_CALLS:
            refusal = {"code": "SPLIT_PART_LIMIT_EXCEEDED", "parts": len(done) + len(pending)}
            break
        first0, end0 = pending.pop()
        answer = cutter.cut(first0, end0)
        if answer.get("ok") is True:
            done.append((first0, end0, int(answer["bytes"])))  # type: ignore[arg-type]
        elif answer.get("code") in ("PART_OVERSIZE", "PART_PAGE_TOO_HEAVY"):
            if end0 - first0 == 1 or answer.get("code") == "PART_PAGE_TOO_HEAVY":
                refusal = {"code": "PART_PAGE_TOO_HEAVY", "first_page": first0 + 1, "bytes": answer.get("bytes")}
            else:
                mid = first0 + math.ceil((end0 - first0) / 2)
                pending.extend([(mid, end0), (first0, mid)])
        else:
            refusal = {"code": answer.get("code")}
    if refusal is not None:
        row.update(verdict="refused_in_split", refusal=refusal, service_calls=cutter.calls)
        return row
    total = sum(p[2] for p in done)
    row.update(verdict="split", final_parts=len(done), final_sum_bytes=total, inflation=round(total / size, 4),
               max_part_bytes=max(p[2] for p in done), service_calls=cutter.calls,
               divided_again=len(done) > len(first_cut))
    return row


def quantiles(values: list[float]) -> dict[str, float]:
    ordered = sorted(values)
    pick = lambda q: ordered[min(len(ordered) - 1, int(q * len(ordered)))]  # noqa: E731
    return {"min": ordered[0], "median": statistics.median(ordered), "p90": pick(0.9), "max": ordered[-1]}


def synthetic(scratch: Path) -> list[dict[str, object]]:
    """Shared resources (a font, a logo image) every page refers to are copied into every part."""
    rows = []
    for label, pages, shared in (("shared 1 MiB, 60 pages", 60, 1 << 20), ("shared 256 KiB, 200 pages", 200, 256 << 10), ("no shared resource, 100 pages", 100, 0)):
        path = scratch / "syn.pdf"
        data = build_pdf(pages, shared_blob_bytes=shared)
        path.write_bytes(data)
        row = measure_source(path, len(data), scratch)
        row.update(label=label, source_sha256=hashlib.sha256(data).hexdigest(), shared_bytes=shared)
        rows.append(row)
        path.unlink()
    return rows


def main(argv: list[str]) -> int:
    catalog = Path(argv[1])
    out_dir = Path(argv[2])
    limit = int(argv[argv.index("--limit") + 1]) if "--limit" in argv else None
    out_dir.mkdir(parents=True, exist_ok=True)
    catalog_data = json.loads(catalog.read_text(encoding="utf-8"))
    unique = {r["pdf_sha256"]: r for r in catalog_data["tasks"] if isinstance(r, dict) and r.get("pdf_bytes") is not None}
    rows = list(unique.values())[:limit]
    results = []
    with tempfile.TemporaryDirectory(prefix="gs3-") as work:
        scratch = Path(work)
        for index, entry in enumerate(rows, 1):
            path = Path(entry["pdf_local_path"])
            actual = file_sha256(path)
            row = {"source_sha256": entry["pdf_sha256"], "catalog_pages": int(entry["pdf_pages"]),
                   "catalog_bytes": int(entry["pdf_bytes"]), "file_sha256_matches_catalog": actual == entry["pdf_sha256"]}
            row.update(measure_source(path, path.stat().st_size, scratch))
            results.append(row)
            print(f"[{index}/{len(rows)}] {entry['pdf_sha256'][:12]} {row.get('verdict')} pages={row.get('pages')} "
                  f"inflation={row.get('inflation')}", flush=True)
        syn = synthetic(scratch)
    split = [r for r in results if r.get("verdict") == "split"]
    first_ratios = [x for r in results if "first_cut" in r for x in r["first_cut"]["ratios"] if x is not None]  # type: ignore[index]
    summary = {
        "schema": "tavonel.wo_li_2.g_s3.v1",
        "denominator_sources": len(results),
        "catalog_sha256_of_file": file_sha256(catalog),
        "sources_whose_bytes_match_the_catalog_sha256": sum(1 for r in results if r["file_sha256_matches_catalog"]),
        "verdicts": {v: sum(1 for r in results if r.get("verdict") == v) for v in sorted({str(r.get("verdict")) for r in results})},
        "stage": STAGE, "stage_part_limit": {"bytes": MAX_BYTES, "pages": MAX_PAGES},
        "sources_split": len(split),
        "sources_that_need_a_split_at_stage_0": sum(1 for r in results if r.get("needs_split")),
        "needing_a_split_and_split": sum(1 for r in split if r.get("needs_split")),
        "needing_a_split_inflation": quantiles([float(r["inflation"]) for r in split if r.get("needs_split")]) if any(r.get("needs_split") for r in split) else None,  # type: ignore[arg-type]
        "sources_with_an_oversize_first_cut": sum(1 for r in split if r["first_cut"]["oversize"] > 0),  # type: ignore[index]
        "sources_divided_again": sum(1 for r in split if r.get("divided_again")),
        "first_cut_parts_total": sum(r["first_cut"]["parts"] for r in results if "first_cut" in r),  # type: ignore[index]
        "first_cut_part_ratio_measured_over_estimate": quantiles(first_ratios) if first_ratios else None,
        "final_inflation_sum_part_bytes_over_source_bytes": quantiles([float(r["inflation"]) for r in split]) if split else None,  # type: ignore[arg-type]
        "pypdfium2": pdfium.version.PYPDFIUM_INFO.version if hasattr(pdfium.version.PYPDFIUM_INFO, "version") else str(pdfium.version.PYPDFIUM_INFO),
        "host": "Windows PC, not Cloud Run (bytes are what is measured; time and memory here are not G-S1)",
    }
    (out_dir / "results.json").write_text(json.dumps({"summary": summary, "sources": results, "synthetic": syn}, indent=1, sort_keys=True) + "\n", encoding="utf-8")
    print(json.dumps(summary, indent=1))
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
