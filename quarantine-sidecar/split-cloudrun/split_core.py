"""The hostile-parsing half of the splitter: inspect a PDF, write one page range as a new PDF.

This module is the only one that imports pdfium. It is run as a CHILD PROCESS by runner.py, never
imported by the HTTP app: a hang, a memory blow-up or a crash inside pdfium kills a process the
parent is already watching, and the parent answers with a named code.

    python split_core.py inspect <source.pdf> [<claimed sha256 hex>]
    python split_core.py part <source.pdf> <out.pdf> <first0> <end0> <stage>

Each prints exactly one JSON line: {"ok": true, ...} or {"ok": false, "code": <REFUSAL_CODES>}.
Rules (docs: receipts/WO-LARGE-INTAKE/DESIGN.md 2.3 (b), (d)):
  - the page count is pdfium's, then PROVED as far as pdfium can be: every page up to the count must load,
    so a /Count that pdfium takes at face value and the file cannot back up is SOURCE_PAGE_COUNT_UNVERIFIED;
  - this module alone does NOT catch a page tree pdfium repairs or recomputes: a cyclic Kids, a claimed
    10,000,000 over three pages (both come back as 3) and a /Count below the real leaf count (5 real pages
    under /Count 2 come back as 2, pages 3-5 silently absent). Only the independent TypeScript probe
    (nextjs/lib/large-intake/parts.ts reconcilePageCounts) refuses those, and phase B must call it;
  - an encrypted source is refused, even one whose user password is empty: writing a part would
    strip the encryption, and stripping a password is not ours to do;
  - part bytes are MEASURED after writing and an oversize part is deleted, never returned;
  - a part is verified by reopening it and counting its pages.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import sys
from pathlib import Path
from typing import BinaryIO

import pypdfium2 as pdfium
import pypdfium2.raw as pdfium_c

from split_limits import (
    CHILD_ADDRESS_SPACE_BYTES,
    MAX_SOURCE_BYTES,
    MAX_SOURCE_PAGES,
    STAGE_PART_LIMITS,
)

_NOT_ENCRYPTED = -1  # FPDF_GetSecurityHandlerRevision for a document with no /Encrypt


def refuse(code: str, **detail: object) -> dict[str, object]:
    return {"ok": False, "code": code, **detail}


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def _open(path: Path) -> tuple[pdfium.PdfDocument | None, dict[str, object] | None]:
    try:
        document = pdfium.PdfDocument(str(path))
    except pdfium.PdfiumError:
        error = pdfium_c.FPDF_GetLastError()
        if error in {pdfium_c.FPDF_ERR_PASSWORD, pdfium_c.FPDF_ERR_SECURITY}:
            return None, refuse("SOURCE_ENCRYPTED")
        return None, refuse("SOURCE_MALFORMED")
    if pdfium_c.FPDF_GetSecurityHandlerRevision(document.raw) != _NOT_ENCRYPTED:
        document.close()
        return None, refuse("SOURCE_ENCRYPTED")
    return document, None


def _bounded_page_count(document: pdfium.PdfDocument) -> tuple[int, dict[str, object] | None]:
    count = len(document)
    if count < 1:
        return 0, refuse("SOURCE_MALFORMED")
    if count > MAX_SOURCE_PAGES:
        # Refused on the claim alone: no page is touched, so a lying /Count costs no more than a read.
        return count, refuse("SOURCE_PAGE_COUNT_EXCEEDED", claimed_pages=count)
    return count, None


_STARTXREF = re.compile(rb"startxref\s+(\d{1,12})")
_XREF_TARGET = re.compile(rb"\s*(?:xref\b|\d{1,10}\s+\d{1,5}\s+obj\b)")


def _xref_pointer_ok(stream: BinaryIO, size: int) -> bool:
    """The file's last `startxref` must exist and must point at a cross-reference table or stream.

    pdfium REPAIRS a file whose pointer is wrong or missing, and counts what it finds. That is kind to a
    viewer and wrong for a service that bills and splits on the count: a file two readers could read
    differently is refused here instead of rebuilt. Measured on the public corpus in receipts/WO-LI-2.
    """
    stream.seek(max(0, size - 4096))
    tail = stream.read(4096)
    last = tail.rfind(b"startxref")
    match = _STARTXREF.match(tail[last:]) if last >= 0 else None
    if match is None:
        return False
    offset = int(match.group(1))
    if offset >= size:
        return False
    stream.seek(offset)
    return _XREF_TARGET.match(stream.read(40)) is not None


def _preflight(path: Path) -> dict[str, object] | None:
    try:
        size = path.stat().st_size
    except OSError:
        return refuse("SOURCE_MALFORMED")
    if size == 0:
        return refuse("SOURCE_EMPTY")
    if size > MAX_SOURCE_BYTES:
        return refuse("SOURCE_TOO_LARGE", bytes=size)
    with path.open("rb") as stream:
        if b"%PDF-" not in stream.read(1024):
            return refuse("SOURCE_NOT_A_PDF")
        if not _xref_pointer_ok(stream, size):
            return refuse("SOURCE_MALFORMED", reason="xref_pointer")
    return None


def inspect_pdf(path: Path, claimed_sha256: str | None = None) -> dict[str, object]:
    refusal = _preflight(path)
    if refusal is not None:
        return refusal
    digest = _sha256_file(path)
    if claimed_sha256 is not None and claimed_sha256 != digest:
        return refuse("SOURCE_SHA256_MISMATCH")
    document, refusal = _open(path)
    if refusal is not None or document is None:
        return refusal or refuse("SOURCE_MALFORMED")
    try:
        count, refusal = _bounded_page_count(document)
        if refusal is not None:
            return refusal
        for index in range(count):
            try:
                width, height = document.get_page_size(index)
            except (pdfium.PdfiumError, ValueError, RuntimeError):
                return refuse("SOURCE_PAGE_COUNT_UNVERIFIED", claimed_pages=count, failed_at_page=index + 1)
            if not (width > 0 and height > 0):
                return refuse("SOURCE_MALFORMED", failed_at_page=index + 1)
        return {"ok": True, "pages": count, "bytes": path.stat().st_size, "sha256": digest, "basis": "server_counted"}
    finally:
        document.close()


def extract_part(source: Path, out: Path, first0: int, end0: int, stage: str) -> dict[str, object]:
    limits = STAGE_PART_LIMITS.get(stage)
    if limits is None:
        return refuse("SPLIT_STAGE_UNKNOWN")
    max_bytes, max_pages = limits
    if not (0 <= first0 < end0) or end0 - first0 > max_pages:
        return refuse("RANGE_INVALID")
    refusal = _preflight(source)
    if refusal is not None:
        return refusal
    document, refusal = _open(source)
    if refusal is not None or document is None:
        return refusal or refuse("SOURCE_MALFORMED")
    part = None
    try:
        count, refusal = _bounded_page_count(document)
        if refusal is not None:
            return refusal
        if end0 > count:
            return refuse("RANGE_INVALID")
        part = pdfium.PdfDocument.new()
        part.import_pages(document, list(range(first0, end0)))
        with out.open("wb") as stream:
            part.save(stream)
    except (pdfium.PdfiumError, OSError, ValueError):
        out.unlink(missing_ok=True)
        return refuse("SOURCE_MALFORMED")
    finally:
        if part is not None:
            part.close()
        document.close()
    _pin_volatile_fields(out)
    written = out.stat().st_size  # measured after writing, never estimated
    pages = end0 - first0
    if written > max_bytes:
        out.unlink(missing_ok=True)
        return refuse("PART_PAGE_TOO_HEAVY" if pages == 1 else "PART_OVERSIZE", bytes=written, pages=pages, first_page=first0 + 1)
    check, refusal = _open(out)
    if refusal is not None or check is None:
        out.unlink(missing_ok=True)
        return refuse("SOURCE_MALFORMED")
    try:
        reopened = len(check)
    finally:
        check.close()  # closed before any unlink: Windows will not delete an open file
    if reopened != pages:
        out.unlink(missing_ok=True)
        return refuse("SOURCE_MALFORMED")
    return {"ok": True, "first0": first0, "end0": end0, "pages": pages, "bytes": written, "sha256": _sha256_file(out)}


_STAMP_DATE = re.compile(rb"(/(?:CreationDate|ModDate)\(D:)\d{14}")
_FILE_ID = re.compile(rb"/ID\[<[0-9A-Fa-f]{32}><[0-9A-Fa-f]{32}>\]")


def _pin_volatile_fields(path: Path) -> None:
    """pdfium stamps a part with the second it was written and a file id that follows it. Replays must
    produce the same bytes (a redelivered split writes the same part, DESIGN 2.1), so the date is
    replaced by a constant and the id by a digest of the pinned bytes, each of the same length, which
    leaves every cross-reference offset valid."""
    data = path.read_bytes()
    pinned = _STAMP_DATE.sub(rb"\g<1>19700101000000", data)
    pinned = _FILE_ID.sub(b"/ID[<" + b"0" * 32 + b"><" + b"0" * 32 + b">]", pinned)
    digest = hashlib.sha256(pinned).hexdigest()[:32].upper().encode()
    pinned = _FILE_ID.sub(b"/ID[<" + digest + b"><" + digest + b">]", pinned)
    if pinned != data:
        path.write_bytes(pinned)


def _limit_address_space() -> None:
    """Cap the child's address space where the platform has RLIMIT_AS (Linux, which is Cloud Run).

    A platform without the `resource` module (Windows, a developer's PC) has no cap and is bounded by the
    parent's wall clock alone; that is stated, not hidden, in README and in the G-S4 receipt. On a platform
    that HAS it, a cap that cannot be set is not skipped: the child refuses to parse (SPLIT_UNAVAILABLE),
    because a decompression-heavy object stream is bounded by nothing else."""
    try:
        import resource
    except ImportError:
        return
    resource.setrlimit(resource.RLIMIT_AS, (CHILD_ADDRESS_SPACE_BYTES, CHILD_ADDRESS_SPACE_BYTES))


def main(argv: list[str]) -> int:
    try:
        _limit_address_space()
    except (ValueError, OSError):
        sys.stdout.write(json.dumps(refuse("SPLIT_UNAVAILABLE"), sort_keys=True))
        sys.stdout.flush()
        return 0
    try:
        if len(argv) in (3, 4) and argv[1] == "inspect":
            result = inspect_pdf(Path(argv[2]), argv[3] if len(argv) == 4 else None)
        elif len(argv) == 7 and argv[1] == "part":
            result = extract_part(Path(argv[2]), Path(argv[3]), int(argv[4]), int(argv[5]), argv[6])
        else:
            result = refuse("RANGE_INVALID")
    except ValueError:  # a range that is not integers
        result = refuse("RANGE_INVALID")
    except (MemoryError, RecursionError):
        result = refuse("SPLIT_CHILD_FAILED")
    sys.stdout.write(json.dumps(result, sort_keys=True))
    sys.stdout.flush()
    return 0


if __name__ == "__main__":
    # os._exit: pdfium teardown after a refused hostile document is not worth waiting for.
    code = main(sys.argv)
    sys.stdout.flush()
    os._exit(code)
