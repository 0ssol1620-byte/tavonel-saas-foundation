"""Text-layer-first reading inside the CDR step (ADR-2026-11-02-text-layer-first-cdr).

The CDR already opens every qualified source with PDFium to rasterise it, and the rasterised PDF
it returns has no text layer at all. So the OCR worker re-reads text that the source carried as
text: on the GDP.pdf v3 corpus, 1,300 of 1,350 pages had a text layer and every one of them was
re-OCRed from a 108 DPI render (hard-proof-20261027 research/beat-baseline/DIAGNOSIS.md §4.1).

This module reads that layer in the same process, from the same PDFium document, with no network
and no new dependency, and decides per page which path produces the page's text. The rule set is
the v4 research arm's (core-GDP research/gdp_pdf_v4_20261027/render.py `page_source`,
PROTOCOL-v4.md §5) moved to where no OCR witness exists yet:

  ocr:no-text-layer          the layer has no letter or digit                       (rule 1)
  ocr:geometry-unsupported   rotation, CropBox != MediaBox or a moved origin        (rule 2)
  ocr:hidden-text-suspect    any glyph that trips one of these heuristics: invisible (rule 3)
                             render mode, no ink where the glyph sits (white text,
                             text under an image, clipped away), ink over less than
                             MIN_INK_COVERAGE of its pixel box (a clip or a later
                             shape leaves a thin band), no ink of its own (that much
                             ink does not appear when only its own text object is
                             switched off and no other text is under it: white text
                             under or over punctuation or dingbats borrows their
                             ink), outside the page, an em size from the text matrix
                             under MIN_EM_PX in the render (a 1 pt glyph turned
                             90 degrees and stretched) or a page box under
                             MIN_BOX_PX, sharing TOUCH_SHARE or more of the smaller
                             box with a glyph of another text object (white text over
                             or under visible text borrows that text's ink), touching
                             one by less without ink of its own outside it, or sharing
                             SAME_OBJECT_OVERLAP_SHARE or more of its box with a
                             glyph of its own text object (one TJ array that steps
                             back after every glyph stacks a sentence into a dot)
  ocr:image-content          images cover enough of the page that it can hold text  (rule 4)
                             the layer does not have (a scan with a partial layer)
  textlayer                  everything else

Two things are not counted against a page. A top-level text object that changes no pixel of the
whole page when it alone is switched off (a white production slug) is left out of the text and the
lines instead, up to STRIP_CAP of the page's letters and digits (`_unseen_objects`). The letters
of one ligature glyph, which share its box, are not an overlap (`_ligatures`).

Rule 3 is stricter than the research arm. There the witness was the OCR of the render and the
pre-registered tolerance was half the layer's tokens unseen; here the witness is the render
itself, compared with the same page rendered with its text objects removed, and the tolerance is
zero: a page with one glyph that trips a check goes to OCR and is flagged.
`ocr_witness_disagrees` keeps the research rule for the consumer that does hold an OCR reading of
the page (shadow mode).

A layer that cannot be read as text -- PDFium errors, a negative character count, U+FFFD or NUL in
the decoded text, a page beyond the character ceiling -- is not a page decision. It raises
`TextLayerCorrupt`, and the caller refuses the layer for the whole document: every page then goes
to OCR, exactly as before this module existed, and the receipt says why. Nothing from a layer that
failed this way is ever returned.

The text of a `textlayer` page is put in reading order before it is returned (`_reading_order`).
PDFium gives a line in content-stream order, so a table that draws its second column first reads
as its first, and a raised footnote number runs into the value next to it ("5" + "13,800" reads
513,800). Tokens of one horizontal, single-baseline line are ordered left to right, and a raised
smaller number that touches a number or currency sign is written `^{n}`. Right-to-left, rotated,
overlapping and multi-baseline lines keep PDFium's order. Page decisions are made on the
unchanged characters.

Whose ink a pixel is comes from `_own_ink`: every text object, form contents included,
gets its own pattern of renders it is switched off (render mode 3) in. It does not read object
bounds or Unicode: a Type3 glyph reports a box far smaller than what it paints, and a covering
glyph can be mapped to a space. A page that needs more than MAX_OWN_INK_RENDERS renders goes to
OCR. Two objects that draw the same letter on the same spot have no ink of their own and go to
OCR too.

No threshold here is calibrated. INK_DELTA, IMAGE_AREA_SHARE, MIN_EM_PX, MIN_BOX_PX,
MIN_INK_COVERAGE, SAME_OBJECT_OVERLAP_SHARE, TOUCH_SHARE, MIN_FREE_SHARE, STRIP_CAP,
MAX_OWN_INK_RENDERS and the zero tolerance are chosen, recorded in every receipt, and are what the
canary measures.

Rule 3 is a heuristic over hostile input. Completeness is NOT claimed: a PDF has more ways to
draw a glyph nobody can read than these checks name, and two earlier versions of this docstring
claimed more than the code did (REVIEW-PRODUCT-R2 B1, R3 B1). What was tried, on synthetic pages
at the pinned pypdfium2 5.13.0 (the full table is ADR §3.2):

  caught      white text over, under or half a line off visible text; Tr 3 over visible text;
              1-2 pt type; a sentence stacked into one spot by TJ back-steps, Tc or two objects;
              a full clip or cover; a clip or white shapes leaving a 0.4-3 pt band of 14 pt
              type (since R3); 1 pt type stretched 30x and turned 90 degrees by Tm or cm (since
              R3); 1-20 Tz squeeze of 14 pt type (by the em-size floor); white
              text under or over punctuation, dingbats, a wide text stroke or a Type3 block
              (by own ink)
  not caught  a band of 4 pt or more of 14 pt type; 30 Tz and above; black type of 3.7 pt
              em and up, lowercase included (small, but a reader can zoom); faint text whose grey
              still clears INK_DELTA (0.70-0.75 on white); same-object overlap under
              SAME_OBJECT_OVERLAP_SHARE; a glyph map that lies -- /Differences plus /ToUnicode,
              Type3 or an edited embedded font drawing one word while the layer says another;
              white text over dark stripes drawn as paths or images rather than text.
              No geometry rule can catch the last one: the render proves there is ink where a
              glyph sits, not that the ink is the glyph the layer names. Only an OCR witness can.

So `textlayer` is a routing priority, never permission to skip OCR. The text-layer path does not
replace OCR output for any page until a same-document shadow OCR witness agrees
(`ocr_witness_disagrees`) above a founder-set threshold (ADR §3.5, §5, §8). The worker side is not
implemented, so no page skips OCR today.
"""

from __future__ import annotations

import ctypes
import hashlib
import itertools
import math
import os
import re
import unicodedata
from collections.abc import Callable, Mapping
from importlib.metadata import version
from itertools import pairwise
from typing import Any, Final

import pypdfium2 as pdfium  # type: ignore[import-untyped, unused-ignore]
import pypdfium2.raw as pdfium_c  # type: ignore[import-untyped, unused-ignore]
from PIL import Image, ImageChops, ImageDraw

FLAG_ENV: Final = "TAVONEL_CDR_TEXT_LAYER_FIRST"
ADR: Final = "docs/adr/ADR-2026-11-02-text-layer-first-cdr.md"
SCHEMA: Final = "tavonel.cdr_text_layer.v1"

INK_DELTA: Final = 48  # grey levels of difference that count as ink
IMAGE_AREA_SHARE: Final = 0.10  # of the page area, summed over top-level image objects
UNSEEN_GLYPH_TOLERANCE: Final = 0
# A letter or digit is unreadable when its em size from the text matrix (smallest singular value
# x font size) is under MIN_EM_PX in the render, or its page box is shorter than MIN_BOX_PX. The
# em floor catches a 1 pt glyph stretched along its baseline and rotated 90 degrees, whose page
# box is tall (REVIEW-PRODUCT-R3 B1); at the default 1.5 scale it is a 3.7 pt font. The box floor
# is low because the box of a lowercase letter is its x-height, about half the em.
MIN_EM_PX: Final = 5.5
MIN_BOX_PX: Final = 2.5
# Inked pixels over the glyph's pixel box. A clip or a later white shape that leaves a 1-2 pt band
# of a 10 pt glyph leaves ink in every box, but only 0.02-0.12 of it; normal Helvetica, Times,
# Courier and Helvetica-Bold, 5-72 pt, measured 0.185 (Courier 72 pt "i") and up
# (REVIEW-PRODUCT-R3 B1). ponytail: uncalibrated, picked between those two; thin display faces
# fall under it and go to OCR, bands wider than about 3 pt of 14 pt type pass. Shadow sets it.
MIN_INK_COVERAGE: Final = 0.15
# Extra renders one page may cost to find whose ink is whose. n renders tell C(n, n//2) text
# objects apart, so 18 covers 48,620 of them; a page with more goes to OCR. At most 24: the
# pattern is held in three 8-bit planes.
MAX_OWN_INK_RENDERS: Final = 18
_FORM_DEPTH: Final = 64  # deeper than PDFium's own form nesting limit
# Two glyphs of one text object sharing at least this share of the smaller box are stacked, not
# set. REVIEW-PRODUCT-R2 measured the largest same-object share at 0.0 for normal sentences, 8 pt
# footnotes and kerning pairs, and 1.0 for a sentence stacked into one spot by TJ back-steps.
# ponytail: uncalibrated, picked between those two points; the shadow measurement (ADR §8) sets it.
SAME_OBJECT_OVERLAP_SHARE: Final = 0.5
# Glyphs of two text objects sharing less than this share of the smaller box only touch, as the
# neighbours of a PDF that draws one object per glyph do. Such a glyph must then prove ink of its
# own on at least MIN_FREE_SHARE of its box left outside the neighbours' boxes.
TOUCH_SHARE: Final = 0.25
MIN_FREE_SHARE: Final = 0.25
# Of the page's letters and digits, how many may be left out as unseen before the page goes to OCR.
STRIP_CAP: Final = 0.05
_LIGATURES: Final = frozenset(("ff", "fi", "fl", "ffi", "ffl"))
_OVERLAP_CELL_PT: Final = 16.0  # grid for the glyph-overlap search
# ponytail: a cell holding more glyphs than this counts them all as overlapping instead of
# comparing every pair; normal type above MIN_EM_PX puts well under 64 glyphs in a 16 pt cell.
_OVERLAP_CELL_CAP: Final = 64
MAX_PAGE_CHARS: Final = 200_000
# A superscript is set at most this share of its neighbour's em size and raised by at least this
# share of it. ponytail: uncalibrated; the observed USGS footnote is 0.64 and 0.48.
SUPERSCRIPT_MAX_EM_SHARE: Final = 0.8
SUPERSCRIPT_MIN_RISE: Final = 0.2
BASELINE_TOLERANCE: Final = 0.3  # of the line's largest em: further apart is another baseline
# PROTOCOL-v4.md §5 rule 3 and rule 4, for a consumer that holds an OCR reading of the page.
WITNESS_MIN_TOKENS: Final = 20
WITNESS_UNSEEN_SHARE: Final = 0.5
WITNESS_SPARSE_RATIO: Final = 0.5

TEXTLAYER: Final = "textlayer"
NO_TEXT_LAYER: Final = "ocr:no-text-layer"
GEOMETRY_UNSUPPORTED: Final = "ocr:geometry-unsupported"
HIDDEN_TEXT: Final = "ocr:hidden-text-suspect"
IMAGE_CONTENT: Final = "ocr:image-content"
LAYER_REFUSED: Final = "ocr:text-layer-refused"

_INVISIBLE_RENDER_MODES: Final = {3, 7}  # PDF Tr 3 = invisible, 7 = clip only
_ALNUM = re.compile(r"[^\W_]", re.UNICODE)
_TOKEN = re.compile(r"[a-z0-9]{3,}")
_SUPERSCRIPT_CHARS: Final = frozenset("0123456789,+-\u2212")
_RTL: Final = frozenset(("R", "AL", "AN"))
_CONTROL = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")


class TextLayerCorrupt(Exception):
    """The layer cannot be trusted as text at all; the document's whole layer is refused."""


def text_layer_enabled(env: Mapping[str, str] | None = None) -> bool:
    """The flag. Unset or "0" is off, "1" is on, anything else refuses to boot."""
    value = (os.environ if env is None else env).get(FLAG_ENV, "")
    if value in ("", "0"):
        return False
    if value == "1":
        return True
    raise RuntimeError(f"{FLAG_ENV} must be unset, '0' or '1'")


def _sha256(text: str) -> str:
    return "sha256:" + hashlib.sha256(text.encode("utf-8")).hexdigest()


def _tokens(text: str) -> set[str]:
    return set(_TOKEN.findall(unicodedata.normalize("NFKC", text).lower()))


def ocr_witness_disagrees(layer_text: str, ocr_text: str) -> str | None:
    """PROTOCOL-v4.md §5 rules 3-4 against an OCR reading of the same page, or None if they agree."""
    layer, ocr = _tokens(layer_text), _tokens(ocr_text)
    if len(layer) >= WITNESS_MIN_TOKENS and len(layer - ocr) / len(layer) > WITNESS_UNSEEN_SHARE:
        return HIDDEN_TEXT
    if len(ocr) >= WITNESS_MIN_TOKENS and len(layer) < WITNESS_SPARSE_RATIO * len(ocr):
        return "ocr:layer-sparse"
    return None


def _geometry_supported(page: pdfium.PdfPage) -> bool:
    media = tuple(float(v) for v in page.get_mediabox())
    crop = tuple(float(v) for v in page.get_cropbox())
    return page.get_rotation() == 0 and crop == media and media[:2] == (0.0, 0.0)


def _page_chars(textpage: pdfium.PdfTextPage) -> list[str]:
    """One string per PDFium character index, from the raw code points.

    Read through FPDFText_GetUnicode rather than a pypdfium2 text helper: the helpers' defaults
    differ between pypdfium2 4.x and the pinned 5.x (4.30 redirects get_text_range() to a
    page-bounded read and ignores decoding errors), and a reader that quietly drops what it
    cannot decode is the wrong reader for deciding whether a layer can be trusted.
    """
    count = textpage.count_chars()
    if count < 0 or count > MAX_PAGE_CHARS:
        raise TextLayerCorrupt("character count is negative or over the ceiling")
    units = [pdfium_c.FPDFText_GetUnicode(textpage.raw, index) for index in range(count)]
    chars: list[str] = []
    index = 0
    while index < count:
        unit = units[index]
        if 0xD800 <= unit <= 0xDBFF and index + 1 < count and 0xDC00 <= units[index + 1] <= 0xDFFF:
            chars.extend([chr(0x10000 + ((unit - 0xD800) << 10) + (units[index + 1] - 0xDC00)), ""])
            index += 2
            continue
        if unit in (0, 0xFFFD) or 0xD800 <= unit <= 0xDFFF or unit > 0x10FFFF:
            raise TextLayerCorrupt("the layer decodes to U+FFFD, NUL or an unpaired surrogate")
        chars.append(chr(unit))
        index += 1
    return chars


def _page_text(chars: list[str]) -> str:
    text = "".join(chars)
    return _CONTROL.sub("", text.replace("\r\n", "\n").replace("\r", "\n"))


def _bounds(obj: pdfium.PdfObject) -> tuple[float, float, float, float]:
    # The C call, not the helper: pypdfium2 5 renamed PdfObject.get_pos, and the pinned version is 5.
    left, bottom, right, top = (ctypes.c_float() for _ in range(4))
    if not pdfium_c.FPDFPageObj_GetBounds(obj.raw, *(ctypes.byref(v) for v in (left, bottom, right, top))):
        raise pdfium.PdfiumError("page object bounds are unavailable")
    return left.value, bottom.value, right.value, top.value


def _image_area_share(page: pdfium.PdfPage, width: float, height: float) -> float:
    covered = 0.0
    for obj in page.get_objects(filter=[pdfium_c.FPDF_PAGEOBJ_IMAGE], max_depth=1):
        left, bottom, right, top = _bounds(obj)
        w = max(0.0, min(right, width) - max(left, 0.0))
        h = max(0.0, min(top, height) - max(bottom, 0.0))
        covered += w * h
    return covered / (width * height)


def _colour(page: pdfium.PdfPage, scale: float) -> Image.Image:
    bitmap = page.render(scale=scale, fill_color=(255, 255, 255, 255))
    try:
        image: Image.Image = bitmap.to_pil()
        return image.convert("RGB")
    finally:
        bitmap.close()


def _grey(page: pdfium.PdfPage, scale: float) -> Image.Image:
    return _colour(page, scale).convert("L")


def _matrix(textpage: pdfium.PdfTextPage, index: int) -> pdfium_c.FS_MATRIX:
    m = pdfium_c.FS_MATRIX()
    if not pdfium_c.FPDFText_GetMatrix(textpage.raw, index, ctypes.byref(m)):
        raise TextLayerCorrupt("a glyph has no text matrix")
    return m


def _em_height(textpage: pdfium.PdfTextPage, index: int) -> float:
    """The glyph's em size in page points along its narrowest axis.

    The text matrix PDFium reports (Tm, cm and Tz together) maps the em square to a parallelogram;
    its smallest singular value times the font size is how tall, or how narrow, the glyph is drawn,
    whatever its rotation. The page box alone misses a 1 pt glyph turned 90 degrees and stretched.
    """
    m = _matrix(textpage, index)
    size = float(pdfium_c.FPDFText_GetFontSize(textpage.raw, index))
    squares = m.a * m.a + m.b * m.b + m.c * m.c + m.d * m.d
    det = abs(m.a * m.d - m.b * m.c)
    largest = math.sqrt((squares + math.sqrt(max(0.0, squares * squares - 4 * det * det))) / 2)
    height = det / largest * abs(size) if largest > 0 else 0.0
    if not math.isfinite(height):
        raise TextLayerCorrupt("a glyph has no finite text matrix")
    return height


def _ptr(raw: Any) -> int | None:
    return ctypes.cast(raw, ctypes.c_void_p).value


def _set_render_mode(obj: pdfium.PdfObject, mode: int) -> None:
    if not pdfium_c.FPDFTextObj_SetTextRenderMode(obj.raw, mode):
        raise TextLayerCorrupt("a text object's render mode cannot be set")


def _differs(first: Image.Image, second: Image.Image) -> Image.Image:
    return ImageChops.difference(first, second).point(lambda v: 255 if v > INK_DELTA else 0)


def _without(
    page: pdfium.PdfPage,
    scale: float,
    objects: list[pdfium.PdfObject],
    render: Callable[[pdfium.PdfPage, float], Image.Image] = _grey,
) -> Image.Image:
    """The page rendered with these text objects switched off (Tr 3), their modes then restored."""
    modes = [pdfium_c.FPDFTextObj_GetTextRenderMode(obj.raw) for obj in objects]
    for obj in objects:
        _set_render_mode(obj, 3)
    image = render(page, scale)
    for obj, mode in zip(objects, modes):
        _set_render_mode(obj, mode)
    return image


def _own_ink(
    page: pdfium.PdfPage, scale: float, with_text: Image.Image, objects: list[pdfium.PdfObject]
) -> tuple[dict[int, int], Image.Image] | None:
    """(code of each text object, image of who inks each pixel), or None over MAX_OWN_INK_RENDERS.

    Every object gets a different code with the same number of bits set, and render k switches off
    (Tr 3) the objects whose code has bit k. A pixel only one object inks therefore changes in
    exactly that object's renders, so the RGB value it collects is that object's code. No code
    contains another, so a pixel two objects share never reads as either. Nothing here trusts an
    object's bounds, which PDFium takes from the font: a Type3 glyph can paint far outside them.

    A pixel where switching text off uncovers other text is zeroed: white letters over black
    punctuation change those pixels, but what a reader sees there is the punctuation.
    """
    width = 2
    while math.comb(width, width // 2) < len(objects):
        width += 1
    if width > MAX_OWN_INK_RENDERS:
        return None
    patterns = itertools.combinations(range(width), width // 2)
    codes = [sum(1 << bit for bit in bits) for bits in itertools.islice(patterns, len(objects))]
    no_text = _without(page, scale, objects)
    # Folded in as they are rendered: a large page must not hold every render at once.
    planes = [Image.new("L", with_text.size, 0) for _ in range(3)]
    covering = Image.new("L", with_text.size, 0)
    for k in range(width):
        off = _without(page, scale, [obj for obj, code in zip(objects, codes) if code >> k & 1])
        changed = _differs(with_text, off)
        covering = ImageChops.lighter(covering, ImageChops.darker(changed, _differs(off, no_text)))
        value = 1 << (k % 8)
        planes[k // 8] = ImageChops.add(planes[k // 8], changed.point(lambda v: value if v else 0))
    for plane in planes:
        plane.paste(0, mask=covering)
    return {_ptr(obj.raw) or 0: code for obj, code in zip(objects, codes)}, Image.merge("RGB", planes)


def _pixel_box(
    box: tuple[float, float, float, float], height: float, scale: float, size: tuple[int, int]
) -> tuple[int, int, int, int]:
    left, bottom, right, top = box
    return (
        max(0, math.floor(left * scale)),
        max(0, math.floor((height - top) * scale)),
        min(size[0], math.ceil(right * scale)),
        min(size[1], math.ceil((height - bottom) * scale)),
    )


def _owner(textpage: pdfium.PdfTextPage, index: int) -> int | None:
    # FPDFText_GetTextObject is in the pinned pypdfium2 5.13 (PDFium 7999), not in 4.x.
    return _ptr(pdfium_c.FPDFText_GetTextObject(textpage.raw, index))


def _unseen_objects(
    page: pdfium.PdfPage,
    textpage: pdfium.PdfTextPage,
    chars: list[str],
    scale: float,
    text_objects: list[pdfium.PdfObject],
) -> dict[int, list[int]]:
    """{top-level text object: its character indices} for the objects a reader cannot see at all.

    A candidate has every glyph box on the page and no pixel in it that text changes. The boxes
    only pick candidates (a Type3 glyph paints far outside its own): switching exactly the
    candidates off must then leave every pixel of the page as it was, or none is returned. Faint
    grey changes a pixel, so it is never a candidate. Compared in colour: red on a teal of the
    same luminance is plain to a reader and identical in grey.
    """
    width, height = (float(v) for v in page.get_size())
    objects = {_ptr(obj.raw): obj for obj in text_objects}
    with_text = _colour(page, scale)
    shown = ImageChops.difference(with_text, _without(page, scale, text_objects, _colour))
    found: dict[int, list[int]] = {}
    seen: set[int] = set()
    for index, char in enumerate(chars):
        if not char or char.isspace():
            continue
        owner = _owner(textpage, index)
        if owner is None or owner not in objects:
            continue
        found.setdefault(owner, []).append(index)
        box = textpage.get_charbox(index)
        if not (
            all(math.isfinite(v) for v in box)
            and box[0] >= 0 and box[1] >= 0 and box[2] <= width and box[3] <= height
        ):
            seen.add(owner)
            continue
        pixels = _pixel_box(box, height, scale, shown.size)
        if pixels[2] > pixels[0] and pixels[3] > pixels[1] and shown.crop(pixels).getbbox() is not None:
            seen.add(owner)
    unseen = {owner: indices for owner, indices in found.items() if owner not in seen}
    if not unseen:
        return {}
    without = _without(page, scale, [objects[owner] for owner in unseen], _colour)
    return {} if ImageChops.difference(with_text, without).getbbox() else unseen


def _ligatures(
    textpage: pdfium.PdfTextPage,
    chars: list[str],
    glyphs: list[tuple[float, float, float, float, int]],
    indices: list[int],
) -> dict[int, int]:
    """{glyph: group} for the letters PDFium splits out of one ff, fi, fl, ffi or ffl glyph.

    They are consecutive characters of one text object with one origin and one box.
    """
    same: dict[tuple[object, ...], list[int]] = {}
    for n, glyph in enumerate(glyphs):
        x, y = ctypes.c_double(), ctypes.c_double()
        if not pdfium_c.FPDFText_GetCharOrigin(textpage.raw, indices[n], ctypes.byref(x), ctypes.byref(y)):
            raise TextLayerCorrupt("a glyph has no origin")
        same.setdefault((*glyph, x.value, y.value), []).append(n)
    groups: dict[int, int] = {}
    for members in same.values():
        first = indices[members[0]]
        if (
            [indices[n] for n in members] == list(range(first, first + len(members)))
            and "".join(chars[indices[n]] for n in members) in _LIGATURES
        ):
            groups.update(dict.fromkeys(members, members[0]))
    return groups


def _unseen_glyphs(
    page: pdfium.PdfPage,
    textpage: pdfium.PdfTextPage,
    chars: list[str],
    scale: float,
    removed: list[pdfium.PdfObject],
) -> tuple[int, int, list[str], set[int]]:
    """(letters and digits, how many of them the render does not show, flags, characters left out).

    The characters left out belong to text objects that change nothing on the page; they are not
    counted. Every text object removed from the page is appended to `removed`; the caller closes
    them.
    """
    flags: list[str] = []
    width, height = (float(v) for v in page.get_size())
    text_objects = list(page.get_objects(filter=[pdfium_c.FPDF_PAGEOBJ_TEXT], max_depth=1))
    if any(pdfium_c.FPDFTextObj_GetTextRenderMode(obj.raw) in _INVISIBLE_RENDER_MODES for obj in text_objects):
        flags.append("invisible-render-mode")
    # Boxes and owning text objects are read before any object is removed from the page.
    glyphs: list[tuple[float, float, float, float, int]] = []
    indices: list[int] = []  # each glyph's character index
    small: list[bool] = []
    for index, char in enumerate(chars):
        if not _ALNUM.match(char):
            continue
        left, bottom, right, top = textpage.get_charbox(index)
        if not all(math.isfinite(v) for v in (left, bottom, right, top)):
            raise TextLayerCorrupt("a glyph has no finite box")
        owner = _owner(textpage, index)
        if owner is None:
            raise TextLayerCorrupt("a glyph has no text object")
        glyphs.append((left, bottom, right, top, owner))
        indices.append(index)
        small.append(
            _em_height(textpage, index) * scale < MIN_EM_PX or (top - bottom) * scale < MIN_BOX_PX
        )
    with_text = _grey(page, scale)
    left_out: set[int] = set()
    kept = list(range(len(glyphs)))
    if not flags:
        unseen_objects = _unseen_objects(page, textpage, chars, scale, text_objects)
        remaining = [n for n in kept if glyphs[n][4] not in unseen_objects]
        if len(glyphs) - len(remaining) <= STRIP_CAP * len(glyphs):
            kept = remaining
            left_out = {index for found in unseen_objects.values() for index in found}
    on_page = [
        n for n in kept
        if glyphs[n][0] >= 0 and glyphs[n][1] >= 0 and glyphs[n][2] <= width and glyphs[n][3] <= height
    ]
    readable = [n for n in on_page if not small[n]]
    overlapping, touching = _overlapping(glyphs, readable, _ligatures(textpage, chars, glyphs, indices))
    # Own ink costs several renders, so a page the geometry already sends to OCR skips it.
    geometry_clean = not flags and len(readable) == len(kept) and not overlapping
    own = None
    if geometry_clean:
        # Form text too: it can cover a glyph, or be uncovered by switching one off.
        objects = list(page.get_objects(filter=[pdfium_c.FPDF_PAGEOBJ_TEXT], max_depth=_FORM_DEPTH))
        own = _own_ink(page, scale, with_text, objects)
    top_level = {_ptr(obj.raw) for obj in text_objects}
    for obj in text_objects:
        page.remove_obj(obj)
        removed.append(obj)
    without_text = _grey(page, scale)
    if with_text.size != without_text.size:
        raise TextLayerCorrupt("the page rendered at two sizes")
    ink = _differs(with_text, without_text)
    counts = dict.fromkeys(
        (
            "off-page-glyphs", "glyphs-too-small", "overlapping-glyphs", "glyphs-without-ink", "glyphs-partly-inked",
            "glyphs-without-own-ink", "own-ink-unverifiable",
        ),
        0,
    )
    for n in kept:
        left, bottom, right, top, owner = glyphs[n]
        box = _pixel_box((left, bottom, right, top), height, scale, ink.size)
        if not (left >= 0 and bottom >= 0 and right <= width and top <= height):
            counts["off-page-glyphs"] += 1
        elif small[n]:
            counts["glyphs-too-small"] += 1
        elif n in overlapping:
            counts["overlapping-glyphs"] += 1
        else:
            area = (box[2] - box[0]) * (box[3] - box[1]) if box[2] > box[0] and box[3] > box[1] else 0
            inked = ink.crop(box).histogram()[255] if area else 0
            if inked == 0:
                counts["glyphs-without-ink"] += 1
            elif inked < MIN_INK_COVERAGE * area:
                counts["glyphs-partly-inked"] += 1
            elif geometry_clean and own is None:
                counts["own-ink-unverifiable"] += 1
            elif own is not None:
                # Text inside a form is never removed above, so it is never proven here either.
                code = own[0].get(owner, 0) if owner in top_level else 0
                colour = (code & 255, code >> 8 & 255, code >> 16 & 255)
                mine = own[1].crop(box)
                found = dict((value, number) for number, value in mine.getcolors(area) or ())
                if not code or found.get(colour, 0) < MIN_INK_COVERAGE * area or (
                    n in touching and not _own_ink_outside(
                        mine, box, colour, [_pixel_box(glyphs[m][:4], height, scale, ink.size) for m in touching[n]]
                    )
                ):
                    counts["glyphs-without-own-ink"] += 1
    flags.extend(f"{name}:{count}" for name, count in counts.items() if count)
    return len(kept), sum(counts.values()), flags, left_out


def _own_ink_outside(
    mine: Image.Image,
    box: tuple[int, int, int, int],
    colour: tuple[int, int, int],
    neighbours: list[tuple[int, int, int, int]],
) -> bool:
    """Whether the part of a glyph's box that no touching glyph's box covers holds its own ink."""
    free = Image.new("L", mine.size, 255)
    mine_draw, free_draw = ImageDraw.Draw(mine), ImageDraw.Draw(free)
    for left, top, right, bottom in neighbours:
        rect = (left - box[0], top - box[1], right - box[0] - 1, bottom - box[1] - 1)
        if rect[2] >= rect[0] and rect[3] >= rect[1]:
            mine_draw.rectangle(rect, fill=(0, 0, 0))  # no object's code is black
            free_draw.rectangle(rect, fill=0)
    area = mine.size[0] * mine.size[1]
    left_over = free.histogram()[255]
    found = {value: number for number, value in mine.getcolors(area) or ()}
    return left_over >= MIN_FREE_SHARE * area and found.get(colour, 0) >= MIN_INK_COVERAGE * left_over


def _overlapping(
    glyphs: list[tuple[float, float, float, float, int]], candidates: list[int], ligatures: dict[int, int]
) -> tuple[set[int], dict[int, set[int]]]:
    """(glyphs a reader cannot see for their overlap, {glyph: the other-object glyphs it touches}).

    A glyph of a different text object counts from TOUCH_SHARE of the smaller box. The ink test
    asks whether a glyph's box holds ink, not whose ink it is: a white line drawn over or under a
    visible one finds the visible line's ink in its boxes. Below that share the two only touch,
    and `_own_ink_outside` decides.

    A glyph of the same text object counts when the two share SAME_OBJECT_OVERLAP_SHARE or more of
    the smaller box. One TJ array that steps back after every glyph draws a whole sentence into one
    glyph cell: every box holds ink (its neighbours'), every box is tall enough, and no other object
    is near, yet the render shows a dot. Kerning and italics touch at the edges and stay well under.
    The letters of one ligature glyph are not compared with each other.
    """
    cells: dict[tuple[int, int], list[int]] = {}
    hit: set[int] = set()
    touching: dict[int, set[int]] = {}
    for n in candidates:
        left, bottom, right, top, owner = glyphs[n]
        for cx in range(math.floor(left / _OVERLAP_CELL_PT), math.floor(right / _OVERLAP_CELL_PT) + 1):
            for cy in range(math.floor(bottom / _OVERLAP_CELL_PT), math.floor(top / _OVERLAP_CELL_PT) + 1):
                bucket = cells.setdefault((cx, cy), [])
                if len(bucket) >= _OVERLAP_CELL_CAP:
                    hit.add(n)
                    continue
                for m in bucket:
                    l2, b2, r2, t2, o2 = glyphs[m]
                    w, h = min(right, r2) - max(left, l2), min(top, t2) - max(bottom, b2)
                    if w <= 0 or h <= 0 or (n in ligatures and ligatures.get(m) == ligatures[n]):
                        continue
                    smaller = min((right - left) * (top - bottom), (r2 - l2) * (t2 - b2))
                    if w * h >= (SAME_OBJECT_OVERLAP_SHARE if o2 == owner else TOUCH_SHARE) * smaller:
                        hit.update((n, m))
                    elif o2 != owner:
                        touching.setdefault(n, set()).add(m)
                        touching.setdefault(m, set()).add(n)
                bucket.append(n)
    return hit, touching


def _baseline(textpage: pdfium.PdfTextPage, index: int) -> float:
    x, y = ctypes.c_double(), ctypes.c_double()
    if not pdfium_c.FPDFText_GetCharOrigin(textpage.raw, index, ctypes.byref(x), ctypes.byref(y)):
        raise TextLayerCorrupt("a glyph has no origin")
    return y.value


def _upright(textpage: pdfium.PdfTextPage, index: int) -> bool:
    """Drawn left to right on a horizontal baseline (a slant for italics is fine)."""
    m = _matrix(textpage, index)
    return bool(m.a > 0 and m.d > 0 and abs(m.b) <= 0.01 * m.a)


def _superscripts(textpage: pdfium.PdfTextPage, chars: list[str], token: list[int]) -> list[tuple[int, int]]:
    """(start, end) positions in `token` of raised, smaller numbers that touch a number or currency.

    The neighbour before or after the run is the base it is measured against: a footnote mark is
    drawn before a value as often as after it. Words, units (m2) and subscripts are left alone.
    """
    runs: list[tuple[int, int]] = []

    def raised(index: int, base: int) -> bool:
        char = chars[base]
        if not char or not (char.isdigit() or unicodedata.category(char) == "Sc" or char in "%)"):
            return False
        if not (_upright(textpage, index) and _upright(textpage, base)):
            return False
        em = _em_height(textpage, base)
        return (
            _em_height(textpage, index) <= SUPERSCRIPT_MAX_EM_SHARE * em
            and _baseline(textpage, index) - _baseline(textpage, base) >= SUPERSCRIPT_MIN_RISE * em
        )

    def set_alike(first: int, second: int) -> bool:
        em = _em_height(textpage, first)
        return (
            abs(_em_height(textpage, second) - em) <= 0.05 * em
            and abs(_baseline(textpage, second) - _baseline(textpage, first)) <= 0.05 * em
        )

    # One pass: a hostile page can put MAX_PAGE_CHARS digits in one token.
    start = 0
    while start < len(token):
        if chars[token[start]] not in _SUPERSCRIPT_CHARS:
            start += 1
            continue
        end = start + 1
        while end < len(token) and chars[token[end]] in _SUPERSCRIPT_CHARS and set_alike(token[start], token[end]):
            end += 1
        if any(chars[token[n]].isdigit() for n in range(start, end)) and (
            (end < len(token) and raised(token[start], token[end]))
            or (start > 0 and raised(token[start], token[start - 1]))
        ):
            runs.append((start, end))
        start = end
    return runs


def _left_to_right(
    textpage: pdfium.PdfTextPage, chars: list[str], tokens: list[list[int]], raised: set[int]
) -> list[list[int]]:
    """The line's tokens from left to right, or as they are when geometry cannot order them."""
    boxes = [[textpage.get_charbox(n) for n in token if chars[n]] for token in tokens]
    lefts = [min(box[0] for box in token) for token in boxes]
    order = sorted(range(len(tokens)), key=lambda n: lefts[n])
    if order == list(range(len(tokens))):
        return tokens
    glyphs = [n for token in tokens for n in token if chars[n]]
    if any(unicodedata.bidirectional(chars[n]) in _RTL or not _upright(textpage, n) for n in glyphs):
        return tokens
    # One baseline: a line PDFium joins across a hyphen spans two, and sorting would interleave them.
    level = [n for n in glyphs if n not in raised]
    if not level:
        return tokens
    ems = {n: _em_height(textpage, n) for n in level}
    largest = max(ems.values())
    baselines = [_baseline(textpage, n) for n in level]
    if max(baselines) - min(baselines) > BASELINE_TOLERANCE * largest:
        return tokens
    # Tokens that sit on top of each other have no left-to-right order.
    for first, second in pairwise(order):
        if max(box[2] for box in boxes[first]) - lefts[second] > 0.1 * largest:
            return tokens
    return [tokens[n] for n in order]


def _reading_order(
    textpage: pdfium.PdfTextPage, chars: list[str], left_out: set[int]
) -> list[tuple[str, int | None]]:
    """The page's characters as (piece, glyph index) in the order a reader reads them.

    Whitespace and line breaks stay where PDFium put them; only tokens trade places within a line.
    The "^{", "}" and space of a marked superscript carry no glyph index. The characters in
    `left_out` are not on the page a reader sees and are not emitted.
    """
    pieces: list[tuple[str, int | None]] = []

    def emit(start: int, end: int) -> None:
        tokens: list[list[int]] = []
        gaps: list[list[int]] = [[]]
        for index in range(start, end):
            if index in left_out:
                continue
            if chars[index].isspace():
                gaps[-1].append(index)
                continue
            if not tokens or gaps[-1]:
                tokens.append([])
                gaps.append([])
            tokens[-1].append(index)
        runs = {token[0]: _superscripts(textpage, chars, token) for token in tokens if token}
        raised = {token[n] for token in tokens for a, b in runs[token[0]] for n in range(a, b)}
        if len(tokens) > 1:
            tokens = _left_to_right(textpage, chars, tokens, raised)
        # gaps[n] is what stands before tokens[n]; the last one trails the line.
        for gap, token in zip(gaps, tokens):
            pieces.extend((chars[n], n) for n in gap)
            marks = runs[token[0]]
            opens, closes = {a for a, _ in marks}, {b - 1 for _, b in marks}
            for position, n in enumerate(token):
                if position in opens:
                    pieces.append(("^{", None))
                pieces.append((chars[n], n))
                if position in closes:
                    pieces.append(("}", None))
                    if position + 1 < len(token) and (
                        chars[token[position + 1]].isdigit()
                        or unicodedata.category(chars[token[position + 1]] or " ") == "Sc"
                    ):
                        pieces.append((" ", None))
        pieces.extend((chars[n], n) for n in gaps[-1])

    start = 0
    for index, char in enumerate(chars):
        if char in ("\r", "\n"):
            emit(start, index)
            pieces.append((char, index))
            start = index + 1
    emit(start, len(chars))
    return pieces


def _lines(
    textpage: pdfium.PdfTextPage, pieces: list[tuple[str, int | None]], width: float, height: float
) -> list[dict[str, object]]:
    """The layer's own lines with the union box of their glyphs, as bbox1000 (top-left origin).

    A line is what PDFium ends with a line break. The box is measured from the glyphs, never
    estimated: a consumer that needs a region per line (the OCR v2 region contract) gets one it
    can trace back to the page, and a line with no measurable glyph is not emitted.
    """
    lines: list[dict[str, object]] = []
    text: list[str] = []
    box: list[float] | None = None

    def flush() -> None:
        nonlocal text, box
        line = "".join(text).strip()
        if line and box is not None:
            left, bottom, right, top = box
            lines.append({
                "text": line,
                "bbox1000": [
                    max(0, min(1000, math.floor(left / width * 1000))),
                    max(0, min(1000, math.floor((height - top) / height * 1000))),
                    max(0, min(1000, math.ceil(right / width * 1000))),
                    max(0, min(1000, math.ceil((height - bottom) / height * 1000))),
                ],
            })
        text, box = [], None

    for char, index in pieces:
        if char in ("\r", "\n"):
            flush()
            continue
        text.append(char)
        if index is not None and char and not char.isspace():
            left, bottom, right, top = textpage.get_charbox(index)
            box = [left, bottom, right, top] if box is None else [
                min(box[0], left), min(box[1], bottom), max(box[2], right), max(box[3], top),
            ]
    flush()
    return lines


def _contains_image(obj: pdfium.PdfObject) -> bool:
    count = pdfium_c.FPDFFormObj_CountObjects(obj.raw)
    if count < 0:
        raise pdfium.PdfiumError("form objects are unavailable")
    stack = [pdfium_c.FPDFFormObj_GetObject(obj.raw, index) for index in range(count)]
    while stack:
        raw = stack.pop()
        kind = pdfium_c.FPDFPageObj_GetType(raw)
        if kind == pdfium_c.FPDF_PAGEOBJ_IMAGE:
            return True
        if kind == pdfium_c.FPDF_PAGEOBJ_FORM:
            stack.extend(
                pdfium_c.FPDFFormObj_GetObject(raw, index) for index in range(pdfium_c.FPDFFormObj_CountObjects(raw))
            )
    return False


def _route_image_coverage(page: pdfium.PdfPage) -> float:
    """Share of the page under images, for the worker's OCR-skip rule. Errs upward.

    Unlike `_image_area_share` it sees images inside form XObjects: the whole box of a top-level
    form that holds one is counted, since a nested object's own bounds are in form coordinates.
    """
    width, height = (float(v) for v in page.get_size())
    covered = 0.0
    kinds = [pdfium_c.FPDF_PAGEOBJ_IMAGE, pdfium_c.FPDF_PAGEOBJ_FORM]
    for obj in page.get_objects(filter=kinds, max_depth=1):
        if obj.type == pdfium_c.FPDF_PAGEOBJ_FORM and not _contains_image(obj):
            continue
        left, bottom, right, top = _bounds(obj)
        w = max(0.0, min(right, width) - max(left, 0.0))
        h = max(0.0, min(top, height) - max(bottom, 0.0))
        covered += w * h
    return min(1.0, covered / (width * height))


def _drawn_annotations(page: pdfium.PdfPage) -> int:
    """Annotations other than links and popups. The raster draws them; the text layer lacks their words."""
    count = pdfium_c.FPDFPage_GetAnnotCount(page.raw)
    drawn = 0
    for index in range(count):
        annot = pdfium_c.FPDFPage_GetAnnot(page.raw, index)
        if not annot:
            drawn += 1
            continue
        try:
            if pdfium_c.FPDFAnnot_GetSubtype(annot) not in (pdfium_c.FPDF_ANNOT_LINK, pdfium_c.FPDF_ANNOT_POPUP):
                drawn += 1
        finally:
            pdfium_c.FPDFPage_CloseAnnot(annot)
    return drawn


def _char_metrics(chars: list[str]) -> dict[str, object]:
    """`garbledRatio` is measured on the raw code points, before `_page_text` drops control
    characters: a broken ligature map decodes to U+0001, which the served text no longer shows.
    """
    raw = [c for c in "".join(chars) if c not in "\t\n\r\f\v "]
    bad = sum(c == "\ufffd" or unicodedata.category(c) in ("Cc", "Cn", "Co") for c in raw)
    return {
        "nativeChars": sum(not c.isspace() for c in _page_text(chars)),
        "garbledRatio": round(bad / len(raw), 4) if raw else 0.0,
    }


def _route_metrics(page: pdfium.PdfPage, chars: list[str]) -> dict[str, object]:
    """The page facts the worker's OCR-skip rule reads (jev-ocr-skip.ts)."""
    return {
        **_char_metrics(chars),
        "imageCoverage": round(_route_image_coverage(page), 4),
        "drawnAnnotations": _drawn_annotations(page),
    }


def read_page(page: pdfium.PdfPage, scale: float) -> dict[str, object]:
    """One page's decision. Mutates the page (removes its text objects); open a throwaway copy."""
    textpage = page.get_textpage()
    removed: list[pdfium.PdfObject] = []
    try:
        chars = _page_chars(textpage)
        text = _page_text(chars)
        record: dict[str, object] = {"chars": len(chars), "flags": []}
        # Before _unseen_glyphs, which removes objects from the page. Unmeasurable is omitted, and
        # the worker sends a page without metrics to OCR.
        try:
            record["routeMetrics"] = _route_metrics(page, chars)
        except (pdfium.PdfiumError, ZeroDivisionError):
            pass
        if not _ALNUM.search(text):
            return {**record, "path": NO_TEXT_LAYER}
        if not _geometry_supported(page):
            return {**record, "path": GEOMETRY_UNSUPPORTED}
        width, height = (float(v) for v in page.get_size())
        share = _image_area_share(page, width, height)
        letters, unseen, flags, left_out = _unseen_glyphs(page, textpage, chars, scale, removed)
        record.update(
            letters=letters, unseenLetters=unseen, strippedChars=len(left_out),
            imageAreaShare=round(share, 4), flags=flags,
        )
        if "invisible-render-mode" in flags or unseen > UNSEEN_GLYPH_TOLERANCE:
            return {**record, "path": HIDDEN_TEXT}
        if share >= IMAGE_AREA_SHARE:
            return {**record, "path": IMAGE_CONTENT}
        # _unseen_glyphs removed the text objects from the page; the text page still reads them.
        pieces = _reading_order(textpage, chars, left_out)
        text = _page_text([piece for piece, _ in pieces])
        metrics = record.get("routeMetrics")
        if left_out and isinstance(metrics, dict):
            # Characters nobody sees must not count toward the floor or dilute the garbled share.
            metrics.update(_char_metrics([c for index, c in enumerate(chars) if index not in left_out]))
        return {
            **record,
            "path": TEXTLAYER,
            "text": text,
            "textSha256": _sha256(text),
            "lines": _lines(textpage, pieces, width, height),
        }
    except pdfium.PdfiumError as exc:
        raise TextLayerCorrupt("PDFium could not read the text layer") from exc
    finally:
        textpage.close()
        # A removed object belongs to the caller. Closed here, after the text page and before the
        # document, its finalizer cannot run once the document is gone (pypdfium2 5 asserts on it).
        for obj in removed:
            obj.close()


def read_document(pdf_bytes: bytes, input_sha256: str, scale: float) -> dict[str, object]:
    """The text-layer receipt for one sanitized-source PDF, every page in order.

    The bytes are opened as a second, throwaway document: removing text objects to find out what
    the render shows must never touch the document the raster comes from.
    """
    document = pdfium.PdfDocument(pdf_bytes)
    pages: list[dict[str, object]] = []
    status, reason = "extracted", None
    try:
        for index in range(len(document)):
            page = document[index]
            try:
                pages.append({"pageNumber1": index + 1, **read_page(page, scale)})
            finally:
                page.close()
    except TextLayerCorrupt as exc:
        status, reason = "refused", str(exc)
        pages = [
            {"pageNumber1": index + 1, "path": LAYER_REFUSED, "flags": ["text-layer-refused"]}
            for index in range(len(document))
        ]
    finally:
        document.close()
    counts: dict[str, int] = {}
    for page_record in pages:
        counts[str(page_record["path"])] = counts.get(str(page_record["path"]), 0) + 1
    return {
        "schemaVersion": SCHEMA,
        "adr": ADR,
        "status": status,
        "reason": reason,
        "inputSha256": input_sha256,
        "extractor": {"engine": "pdfium", "pypdfium2": version("pypdfium2")},
        "rules": {
            "inkDelta": INK_DELTA,
            "imageAreaShare": IMAGE_AREA_SHARE,
            "unseenGlyphTolerance": UNSEEN_GLYPH_TOLERANCE,
            "minEmPx": MIN_EM_PX,
            "minBoxPx": MIN_BOX_PX,
            "touchShare": TOUCH_SHARE,
            "minFreeShare": MIN_FREE_SHARE,
            "stripCap": STRIP_CAP,
            "minInkCoverage": MIN_INK_COVERAGE,
            "sameObjectOverlapShare": SAME_OBJECT_OVERLAP_SHARE,
            "maxOwnInkRenders": MAX_OWN_INK_RENDERS,
            "renderScale": scale,
        },
        "pages": pages,
        "pathCounts": dict(sorted(counts.items())),
    }
