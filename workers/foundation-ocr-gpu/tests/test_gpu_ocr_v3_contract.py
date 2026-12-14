"""Run the exact postimage OCR functions with fictional engine rows; no model is loaded."""
import ast
import itertools
import json
import os
import pathlib
import random
import re
from threading import Lock
from typing import Final, NotRequired, TypedDict
from unittest.mock import patch

ROOT = pathlib.Path(__file__).resolve().parents[1]
SOURCE = (ROOT / "app.py").read_text(encoding="utf-8")
tree = ast.parse(SOURCE)
names = {"OCR_MODEL_SHA256", "RECOGNIZER_IDENTITIES", "OcrRegion", "RasterLine",
         "rapidocr_lines", "recognition_candidate", "_script_counts", "_bounds", "_intersection_over_union",
         "_prefer_korean", "PageGeometryRefusal", "merge_korean_lines", "row_major_lines", "OCR_ROW_MAJOR_ORDER_ENABLED", "normalized_bbox", "raster_regions", "ocr_result_body", "MAX_RECOGNITION_CONFLICTS"}
selected = []
for node in tree.body:
    if isinstance(node, (ast.FunctionDef, ast.ClassDef)) and node.name in names or isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name) and node.target.id in names:
        selected.append(node)
module = ast.Module(body=[ast.ImportFrom(module="__future__", names=[ast.alias(name="annotations")], level=0), *selected], type_ignores=[])

class HTTPException(Exception):
    def __init__(self, status_code, detail):
        super().__init__(detail)
        self.status_code = status_code



def test_fictional_worker_ocr_v3_contract() -> None:
    ns = {"Final": Final, "NotRequired": NotRequired, "TypedDict": TypedDict,
          "HTTPException": HTTPException, "re": re, "os": os, "_engine_lock": Lock(),
          "OCR_CONFLICT_V3_ENABLED": True}
    # Execute only the selected, already parsed worker functions with fictional engines.
    exec(compile(ast.fix_missing_locations(module), str(ROOT / "app.py"), "exec"), ns)  # noqa: S102
    sha = "sha256:" + "a" * 64
    poly = [[10.0, 20.0], [110.0, 20.0], [110.0, 40.0], [10.0, 40.0]]
    general = {"polygon": poly, "text": "FICTIONAL-A", "confidence": 0.71}
    korean = {"polygon": [[11.0, 20.0], [111.0, 20.0], [111.0, 40.0], [11.0, 40.0]],
              "text": "FICTIONAL-B", "confidence": 0.69}
    merged = ns["merge_korean_lines"]([general], [korean])
    assert len(merged) == 1 and merged[0]["text"] == "FICTIONAL-A"
    assert [candidate["text"] for candidate in merged[0]["recognitionCandidates"]] == [general["text"], korean["text"]]
    assert [candidate["polygon"] for candidate in merged[0]["recognitionCandidates"]] == [general["polygon"], korean["polygon"]]
    assert [candidate["modelSha256"] for candidate in merged[0]["recognitionCandidates"]] == [
        "sha256:" + ns["OCR_MODEL_SHA256"]["general-rec"], "sha256:" + ns["OCR_MODEL_SHA256"]["korean-rec"]]
    raw_general = {**general, "rawText": " FICTIONAL-A "}
    raw_korean = {**korean, "rawText": " FICTIONAL-B "}
    class FakeEngineResult:
        def __init__(self):
            self.boxes = [poly]
            self.txts = [" FICTIONAL-A "]
            self.scores = [.71]
    parsed = ns["rapidocr_lines"](lambda _image: FakeEngineResult(), object())[0]
    assert parsed["text"] == "FICTIONAL-A" and parsed["rawText"] == " FICTIONAL-A "
    raw_merged = ns["merge_korean_lines"]([raw_general], [raw_korean])[0]
    assert [c["text"] for c in raw_merged["recognitionCandidates"]] == [" FICTIONAL-A ", " FICTIONAL-B "]
    assert "recognitionCandidates" not in ns["merge_korean_lines"]([general], [{**korean, "text": general["text"]}])[0]

    class Image:
        size = (200, 100)
    class Bitmap:
        def to_pil(self): return Image()
        def close(self): pass
    class Page:
        def render(self, scale): return Bitmap()
        def close(self): pass
    class Document:
        def __len__(self): return 1
        def __getitem__(self, index): return Page()
    engines = (object(), object())
    calls = []
    ns["rapidocr_engines"] = lambda: engines
    def fake_lines(engine, image, **options):
        calls.append((engine, options))
        return [general] if engine is engines[0] else [korean]
    ns["rapidocr_lines"] = fake_lines
    ns["KOREAN_PASS_OPTIONS"] = {"use_cls": False}
    ns["RENDER_SCALE"] = 2.0
    regions = ns["raster_regions"](Document())
    assert len(calls) == 2 and len(regions) == 1
    assert regions[0]["bbox1000"] == [50, 200, 550, 400]
    assert regions[0]["recognitionConflict"]["bbox1000"] == regions[0]["bbox1000"]
    assert regions[0]["text"] == regions[0]["recognitionConflict"]["candidates"][0]["text"]
    assert regions[0]["confidence"] == regions[0]["recognitionConflict"]["candidates"][0]["confidence"]
    ns["rapidocr_lines"] = lambda engine, image, **options: [raw_general] if engine is engines[0] else [raw_korean]
    raw_region = ns["raster_regions"](Document())[0]
    assert raw_region["text"] == " FICTIONAL-A "
    assert raw_region["text"] == raw_region["recognitionConflict"]["candidates"][0]["text"]
    ns["rapidocr_lines"] = fake_lines
    body = ns["ocr_result_body"](regions[0]["text"], 1, regions, sha)
    assert body["schemaVersion"] == "tavonel.ocr_result.v3"
    assert body["recognitionConflictCount"] == 1
    assert body["regions"][0]["recognitionConflict"]["sourceSha256"] == sha
    clean_regions = [{k: v for k, v in regions[0].items() if k != "recognitionConflict"}]
    clean_v3 = ns["ocr_result_body"]("FICTIONAL-A", 1, clean_regions, sha)
    assert clean_v3["schemaVersion"] == "tavonel.ocr_result.v3" and clean_v3["recognitionConflictCount"] == 0
    ns["OCR_CONFLICT_V3_ENABLED"] = False
    assert ns["ocr_result_body"]("FICTIONAL-A", 1, clean_regions, sha)["schemaVersion"] == "tavonel.ocr_result.v2"
    try: ns["ocr_result_body"]("FICTIONAL-A", 1, regions, sha)
    except HTTPException: pass
    else: raise AssertionError("v2 downgraded a discovered conflict")
    try: ns["raster_regions"](Document())
    except HTTPException: pass
    else: raise AssertionError("v2 raster path did not refuse the discovered conflict before stream finalization")
    ns["OCR_CONFLICT_V3_ENABLED"] = True
    assert SOURCE.count("ocr_result_body(text, page_count, regions, expected_digest, conflict_bound_for(skipped), gate_shadow=skipped is not None)") == 2

    negatives = 0
    for g, k in [([general], [korean, {**korean, "polygon": [[12, 20], [112, 20], [112, 40], [12, 40]]}]),
                 ([general, {**general, "polygon": [[12, 20], [112, 20], [112, 40], [12, 40]]}], [korean]),
                 ([{**general, "text": "X" * 2001}], [korean])]:
        try: ns["merge_korean_lines"](g, k)
        except HTTPException: negatives += 1
        else: raise AssertionError("ambiguous or oversized engine output accepted")
    many = [{**regions[0], "regionId": f"fictional-{i}"} for i in range(129)]
    try: ns["ocr_result_body"]("FICTIONAL-A", 1, many, sha)
    except HTTPException: negatives += 1
    else: raise AssertionError("129 conflicts silently truncated")
    print(json.dumps({"fictional_raster_engine_calls": len(calls), "v3_conflicts": 1,
                      "v3_clean_count_zero": True, "v2_clean_when_disabled": True,
                      "v2_conflict_downgrade_refused": True, "negative_cases_refused": negatives,
                      "buffered_stream_final_builder_call_sites": 2}, sort_keys=True))


# --- Same-row cells are read left to right when TAVONEL_OCR_ROW_MAJOR_ORDER_ENABLED is exactly "true". ---
# Fictional geometry only: a label column and three value columns with the 1-3 px top jitter that made the
# (top, left) sort emit right-to-left rows. Same cases as the CPU worker's RowMajorOrder tests.

def row_major_ns(env_value=None):
    env = {} if env_value is None else {"TAVONEL_OCR_ROW_MAJOR_ORDER_ENABLED": env_value}
    with patch.dict(os.environ, env, clear=False):
        if env_value is None:
            os.environ.pop("TAVONEL_OCR_ROW_MAJOR_ORDER_ENABLED", None)
        ns = {"Final": Final, "NotRequired": NotRequired, "TypedDict": TypedDict, "HTTPException": HTTPException,
              "re": re, "os": os, "_engine_lock": Lock(), "OCR_CONFLICT_V3_ENABLED": False}
        exec(compile(ast.fix_missing_locations(module), str(ROOT / "app.py"), "exec"), ns)  # noqa: S102
    return ns


def cell(text, x, top, width=80.0, height=22.0):
    return {"polygon": [[x, top], [x + width, top], [x + width, top + height], [x, top + height]],
            "text": text, "confidence": 0.99}


COLUMNS = (40.0, 600.0, 730.0, 860.0)
EXPECTED_ROWS = [f"r{row}c{column}" for row in range(4) for column in range(4)]


def jittered_rows(jitters):
    return [cell(f"r{row}c{column}", x, 100.0 + 40 * row + jitters(row, column))
            for row in range(4) for column, x in enumerate(COLUMNS)]


def texts(lines):
    return [item["text"] for item in lines]


def test_row_major_default_and_only_the_exact_string_true_turn_the_switch_on() -> None:
    assert row_major_ns()["OCR_ROW_MAJOR_ORDER_ENABLED"] is False
    for value in ("", "True", "TRUE", "1", "yes", "true "):
        assert row_major_ns(value)["OCR_ROW_MAJOR_ORDER_ENABLED"] is False, repr(value)
    assert row_major_ns("true")["OCR_ROW_MAJOR_ORDER_ENABLED"] is True


def test_row_major_switch_on_from_the_environment_reads_each_row_left_to_right() -> None:
    # Failing path on origin/main: the environment variable did not exist, so every row came out right to left.
    lines = jittered_rows(lambda row, column: (3.0, 2.0, 1.0, 0.0)[column])
    random.Random(7).shuffle(lines)  # engine output order is arbitrary; the sort decides
    assert texts(row_major_ns("true")["merge_korean_lines"](lines, [])) == EXPECTED_ROWS
    assert texts(row_major_ns()["merge_korean_lines"](lines, []))[:4] == ["r0c3", "r0c2", "r0c1", "r0c0"]


def test_row_major_seeded_jitter_rows_are_inverted_off_and_clean_on() -> None:
    rng = random.Random(31)
    jitter = {(row, column): float(rng.randint(0, 3)) for row in range(4) for column in range(4)}
    lines = jittered_rows(lambda row, column: jitter[(row, column)])
    rng.shuffle(lines)
    order = {text: index for index, text in enumerate(EXPECTED_ROWS)}
    off = texts(row_major_ns()["merge_korean_lines"](lines, []))
    assert sum(1 for a, b in itertools.pairwise(off) if order[a] > order[b] and a[:2] == b[:2]) > 0
    assert texts(row_major_ns("true")["merge_korean_lines"](lines, [])) == EXPECTED_ROWS


def test_row_major_two_column_prose_is_unchanged_by_the_switch() -> None:
    off_ns, on_ns = row_major_ns(), row_major_ns("true")
    for offset in (13.0, 0.0):
        prose = []
        for index in range(8):
            prose.append(cell(f"L{index}", 40.0, 100.0 + 26 * index, 400.0, 12.0))
            prose.append(cell(f"R{index}", 560.0, 100.0 + 26 * index + offset, 400.0, 12.0))
        assert texts(on_ns["merge_korean_lines"](prose, [])) == texts(off_ns["merge_korean_lines"](prose, [])), offset


def test_row_major_tall_cell_beside_small_label_and_non_drifting_anchor_and_trivial_inputs() -> None:
    rows = row_major_ns("true")["row_major_lines"]
    assert texts(rows([cell("tall", 500.0, 100.0, 80.0, 100.0), cell("small", 0.0, 190.0, 80.0, 8.0)])) == ["tall", "small"]
    # And the other way round: the small box is the row anchor and the tall box starts just below it.
    assert texts(rows([cell("small", 500.0, 100.0, 80.0, 20.0), cell("tall", 0.0, 102.0, 80.0, 48.0)])) == ["small", "tall"]
    stairs = [cell(f"k{k}", 1000.0 - 100.0 * k, 6.0 * k, 50.0, 14.0) for k in range(6)]
    assert texts(rows(stairs)) == ["k1", "k0", "k3", "k2", "k5", "k4"]
    one = [cell("only", 5.0, 5.0)]
    assert rows([]) == [] and rows(one) == one


def test_row_major_switch_off_is_the_legacy_sort_on_4000_random_layouts() -> None:
    off_ns, on_ns = row_major_ns(), row_major_ns("true")
    bounds = off_ns["_bounds"]
    rng = random.Random(20261208)
    for layout in range(4000):
        general = [cell(f"g{layout}-{i}", rng.uniform(0, 900), rng.uniform(0, 1500), rng.uniform(5, 300), rng.uniform(6, 60))
                   for i in range(rng.randint(0, 40))]
        # Far below the general lines, so geometry matching never pairs them; every hangul line is kept unmatched.
        korean = [{**cell("한국어", rng.uniform(0, 900), 5000.0 + rng.uniform(0, 1500), 60.0, 20.0), "confidence": 0.9}
                  for _ in range(rng.randint(0, 5))]
        legacy = sorted(general + korean, key=lambda line: (bounds(line)[1], bounds(line)[0]))
        assert off_ns["merge_korean_lines"](general, korean) == legacy, layout
        merged_on = on_ns["merge_korean_lines"](general, korean)
        assert sorted(map(id, merged_on)) == sorted(map(id, legacy)), layout
        assert merged_on == on_ns["row_major_lines"](legacy), layout  # sort first, then row-major
        if on_ns["row_major_lines"](legacy) != legacy:
            assert any(bounds(a)[1] + bounds(a)[3] >= 2 * bounds(b)[1] and bounds(b)[1] + bounds(b)[3] >= 2 * bounds(a)[1]
                       for index, a in enumerate(legacy) for b in legacy[index + 1:]), layout
