"""Hand-written PDFs for the splitter's tests and measurements: no PDF writer library, every byte visible.

`build_pdf` writes one classic cross-reference table over a flat page tree. The keyword switches make
the single hostile variation each negative needs, so a test that goes red names the one thing that
changed. Output is deterministic (no timestamps, no random ids), so a fixture has one sha256.
"""
from __future__ import annotations

import hashlib
import zlib


def build_pdf(
    page_count: int,
    *,
    shared_blob_bytes: int = 0,
    own_blob_bytes: int = 0,
    count_claim: int | None = None,
    cyclic: bool = False,
    startxref_delta: int = 0,
    drop_startxref: bool = False,
    truncate_to: int | None = None,
    page_width: int = 612,
) -> bytes:
    """`shared_blob_bytes`: one incompressible-looking object every page refers to (a shared font or
    image). `own_blob_bytes`: a private blob per page. `count_claim`: the /Count the page tree states."""
    objects: dict[int, bytes] = {}
    first_page = 3
    page_ids = [first_page + 2 * i for i in range(page_count)]
    next_id = first_page + 2 * page_count
    shared_id = 0
    if shared_blob_bytes:
        shared_id = next_id
        next_id += 1
        blob = _blob(shared_blob_bytes, 7)
        objects[shared_id] = _stream(b"/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8", blob)
    kids = " ".join(f"{pid} 0 R" for pid in page_ids)
    if cyclic:
        kids = f"2 0 R {kids}"
    claimed = page_count if count_claim is None else count_claim
    objects[1] = b"<< /Type /Catalog /Pages 2 0 R >>"
    objects[2] = f"<< /Type /Pages /Kids [{kids}] /Count {claimed} >>".encode()
    for index, pid in enumerate(page_ids):
        resources = f"/XObject << /Im0 {shared_id} 0 R >>" if shared_id else ""
        own_id = 0
        if own_blob_bytes:
            own_id = next_id
            next_id += 1
            objects[own_id] = _stream(b"/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8",
                                      _blob(own_blob_bytes, 11 + index))
            resources += f" /XObject << /Im1 {own_id} 0 R >>" if not shared_id else ""
        objects[pid] = (f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {page_width} 792] /Contents {pid + 1} 0 R "
                        f"/Resources << {resources} >> >>").encode()
        draws = ("q 10 0 0 10 72 600 cm /Im0 Do Q " if shared_id else "q 10 0 0 10 72 600 cm /Im1 Do Q " if own_id else "")
        content = f"{draws}BT /F1 12 Tf 72 720 Td (page {index + 1}) Tj ET".encode()
        objects[pid + 1] = _stream(b"", content)
    return _assemble(objects, startxref_delta=startxref_delta, drop_startxref=drop_startxref, truncate_to=truncate_to)


def _blob(size: int, seed: int) -> bytes:
    """Deterministic and incompressible (Flate cannot shrink a SHA-256 counter stream)."""
    out = bytearray()
    counter = 0
    while len(out) < size:
        out += hashlib.sha256(f"{seed}:{counter}".encode()).digest()
        counter += 1
    return bytes(out[:size])


def _stream(extra: bytes, data: bytes) -> bytes:
    return b"<< " + extra + b" /Length " + str(len(data)).encode() + b" >>\nstream\n" + data + b"\nendstream"


def _assemble(objects: dict[int, bytes], *, startxref_delta: int, drop_startxref: bool, truncate_to: int | None) -> bytes:
    out = bytearray(b"%PDF-1.7\n%\xe2\xe3\xcf\xd3\n")
    offsets: dict[int, int] = {}
    for number in sorted(objects):
        offsets[number] = len(out)
        out += f"{number} 0 obj\n".encode() + objects[number] + b"\nendobj\n"
    size = max(objects) + 1
    xref_at = len(out)
    out += f"xref\n0 {size}\n".encode() + b"0000000000 65535 f \n"
    for number in range(1, size):
        out += (f"{offsets[number]:010d} 00000 n \n".encode() if number in offsets else b"0000000000 65535 f \n")
    out += f"trailer\n<< /Size {size} /Root 1 0 R >>\n".encode()
    if not drop_startxref:
        out += f"startxref\n{xref_at + startxref_delta}\n%%EOF\n".encode()
    return bytes(out[:truncate_to]) if truncate_to is not None else bytes(out)


def flate_bomb_object_stream(inflated_bytes: int) -> bytes:
    """A PDF whose catalog, page tree and page live in an /ObjStm that inflates to `inflated_bytes`
    (padding after the three objects), found through an xref STREAM. The compressed stream is about a
    thousandth of that; a reader that opens the document has to inflate it."""
    inner = (b"<< /Type /Catalog /Pages 2 0 R >> " + b"<< /Type /Pages /Kids [3 0 R] /Count 1 >> "
             + b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >> ")
    index = b"1 0 2 %d 3 %d " % (inner.index(b"<< /Type /Pages"), inner.index(b"<< /Type /Page "))
    body = zlib.compress(index + inner + b" " * inflated_bytes, 9)
    nl = b"\n"
    out = bytearray(b"%PDF-1.7" + nl)
    obj4_at = len(out)
    out += b"4 0 obj" + nl + b"<< /Type /ObjStm /N 3 /First " + str(len(index)).encode()
    out += b" /Filter /FlateDecode /Length " + str(len(body)).encode() + b" >>" + nl
    out += b"stream" + nl + body + nl + b"endstream" + nl + b"endobj" + nl
    obj5_at = len(out)

    def entry(kind: int, a: int, b: int) -> bytes:
        return bytes([kind]) + a.to_bytes(4, "big") + b.to_bytes(2, "big")

    table = (entry(0, 0, 65535) + entry(2, 4, 0) + entry(2, 4, 1) + entry(2, 4, 2)
             + entry(1, obj4_at, 0) + entry(1, obj5_at, 0))
    out += b"5 0 obj" + nl + b"<< /Type /XRef /Size 6 /W [1 4 2] /Root 1 0 R /Length " + str(len(table)).encode()
    out += b" >>" + nl + b"stream" + nl + table + nl + b"endstream" + nl + b"endobj" + nl
    out += b"startxref" + nl + str(obj5_at).encode() + nl + b"%%EOF" + nl
    return bytes(out)


def flate_bomb_page_content(inflated_bytes: int) -> bytes:
    """A valid one-page PDF whose content stream inflates to `inflated_bytes` of spaces. Nothing in the
    splitter decodes page content, which is exactly what a measurement should show."""
    body = zlib.compress(b" " * inflated_bytes, 9)
    objects = {
        1: b"<< /Type /Catalog /Pages 2 0 R >>",
        2: b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        3: b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >>",
        4: _stream(b"/Filter /FlateDecode", body),
    }
    return _assemble(objects, startxref_delta=0, drop_startxref=False, truncate_to=None)
