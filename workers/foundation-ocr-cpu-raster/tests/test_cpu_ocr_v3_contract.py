"""Fictional recognition rows only: no PDF render, model, GPU, service or external call."""
import importlib.util
import itertools
import json
import os
import pathlib
import random
import unittest
from unittest.mock import patch

ROOT = pathlib.Path(__file__).resolve().parents[1]
SOURCE_SHA = "sha256:" + "a" * 64


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def line(text, confidence=0.9, x=10, raw=None):
    result = {
        "polygon": [[float(x), 10.0], [float(x + 30), 10.0],
                    [float(x + 30), 20.0], [float(x), 20.0]],
        "text": text.strip(), "confidence": confidence,
    }
    if raw is not None:
        result["rawText"] = raw
    return result


class FakeImage:
    size = (100, 100)


class CpuV3Contract(unittest.TestCase):
    def setUp(self):
        self.mod = load("cpu_v3_" + self._testMethodName, ROOT / "app.py")

    def fake_raster(self, general, korean, *, v3=True, bound=False):
        mod = self.mod
        captures = []

        def apply_bound(regions, **_kwargs):
            captures.append([dict(row) for row in regions])
            self.assertTrue(all("recognitionConflict" not in row for row in regions))
            return [
                {**row, "order": index} for index, row in enumerate(reversed(regions))
            ], {"qualified": True}

        with patch.object(mod, "OCR_CONFLICT_V3_ENABLED", v3), \
             patch.object(mod, "render_page", return_value=FakeImage()), \
             patch.object(mod, "rapidocr_engines", return_value=("g", "k")), \
             patch.object(mod, "rapidocr_lines", side_effect=lambda engine, _image, **_kw: general if engine == "g" else korean), \
             patch.object(mod, "validate_table_input", return_value=None), \
             patch.object(mod, "apply_bound_table", side_effect=apply_bound):
            result = mod.raster_page_regions(
                object(), 0, 0,
                **({"qualified_table": {"pageSizePixels": [100, 100]},
                    "source_payload": b"fictional",
                    "approved_profile_sha256": SOURCE_SHA} if bound else {}),
            )
        return result, captures

    def test_v3_zero_conflict_is_explicit(self):
        regions, _ = self.fake_raster([line("same")], [line("same")], v3=True)
        with patch.object(self.mod, "OCR_CONFLICT_V3_ENABLED", True):
            body = self.mod.ocr_result_body(regions[0]["text"], 1, regions, SOURCE_SHA)
        self.assertEqual(body["schemaVersion"], "tavonel.ocr_result.v3")
        self.assertEqual(body["recognitionConflictCount"], 0)
        self.assertNotIn("recognitionConflict", body["regions"][0])

    def test_v3_conflict_preserves_two_model_results_and_source(self):
        general = [line("abc", 0.75, raw=" abc ")]
        korean = [line("한글", 0.95, raw="한글 ")]
        regions, _ = self.fake_raster(general, korean, v3=True)
        selected = regions[0]
        self.assertEqual(selected["text"], "한글 ")
        self.assertEqual(selected["confidence"], 0.95)
        with patch.object(self.mod, "OCR_CONFLICT_V3_ENABLED", True):
            body = self.mod.ocr_result_body(selected["text"].strip(), 1, regions, SOURCE_SHA)
        self.assertEqual(body["recognitionConflictCount"], 1)
        conflict = body["regions"][0]["recognitionConflict"]
        self.assertEqual(conflict["sourceSha256"], SOURCE_SHA)
        self.assertEqual(conflict["regionId"], selected["regionId"])
        self.assertEqual(conflict["bbox1000"], selected["bbox1000"])
        self.assertEqual([c["engineId"] for c in conflict["candidates"]],
                         ["general-ppocrv6", "korean-ppocrv5"])
        self.assertEqual([c["text"] for c in conflict["candidates"]], [" abc ", "한글 "])
        self.assertEqual(conflict["candidates"][1]["confidence"], selected["confidence"])
        self.assertEqual(conflict["candidates"][1]["polygon"], korean[0]["polygon"])
        self.assertEqual(conflict["candidates"][0]["modelSha256"],
                         "sha256:6f327246b50388f3c176ae304bd95767ea6dc0c9ae92153ef8cbe210b3c14884")
        self.assertEqual(conflict["candidates"][1]["modelSha256"],
                         "sha256:cd6e2ea50f6943ca7271eb8c56a877a5a90720b7047fe9c41a2e541a25773c9b")

    def test_off_refuses_disagreement(self):
        with self.assertRaisesRegex(self.mod.HTTPException, "qualified v3"):
            self.fake_raster([line("abc")], [line("한글")], v3=False)

    def test_table_hash_sees_legacy_projection_then_evidence_follows_id(self):
        general = [line("abc", 0.75, x=10, raw=" abc "), line("other", 0.8, x=60)]
        korean = [line("한글", 0.95, x=10, raw="한글 ")]
        regions, captures = self.fake_raster(general, korean, v3=True, bound=True)
        self.assertEqual(len(captures), 1)
        self.assertEqual(captures[0][0]["text"], "한글")
        conflicted = [row for row in regions if "recognitionConflict" in row]
        self.assertEqual(len(conflicted), 1)
        self.assertEqual(conflicted[0]["regionId"], captures[0][0]["regionId"])
        self.assertEqual(conflicted[0]["text"], "한글 ")
        self.assertEqual([row["order"] for row in regions], [0, 1])

    def test_ambiguous_or_reused_match_refuses(self):
        with patch.object(self.mod, "OCR_CONFLICT_V3_ENABLED", True):
            with self.assertRaisesRegex(self.mod.HTTPException, "ambiguous"):
                self.mod.merge_korean_lines([line("abc")], [line("한글"), line("한국")])
            with self.assertRaisesRegex(self.mod.HTTPException, "reused"):
                self.mod.merge_korean_lines([line("abc"), line("def")], [line("한글")])

    def test_candidate_bounds_and_count_refuse(self):
        with patch.object(self.mod, "OCR_CONFLICT_V3_ENABLED", True):
            with self.assertRaises(self.mod.HTTPException):
                self.mod.merge_korean_lines([line("abc", raw="a" * 2001)], [line("한글")])
            with self.assertRaises(self.mod.HTTPException):
                self.mod.merge_korean_lines([line("abc", x=-1)], [line("한글", x=-1)])
        rows = [
            {"recognitionConflict": {"regionId": str(index)}}
            for index in range(129)
        ]
        with patch.object(self.mod, "OCR_CONFLICT_V3_ENABLED", True):  # noqa: SIM117
            with self.assertRaisesRegex(self.mod.HTTPException, "count exceeds"):
                self.mod.ocr_result_body("", 1, rows, SOURCE_SHA)


class RowMajorOrder(unittest.TestCase):
    """Same-row cells are read left to right when TAVONEL_OCR_ROW_MAJOR_ORDER_ENABLED is exactly "true".

    Fictional geometry only. The Apple-like fixture has the layout of a statement of operations (a label
    column and three value columns) with the 1-3 px top jitter that made the (top, left) sort emit
    right-to-left rows; the values are invented.
    """

    COLUMNS = (40.0, 600.0, 730.0, 860.0)

    @staticmethod
    def cell(text, x, top, width=80.0, height=22.0):
        return {"polygon": [[x, top], [x + width, top], [x + width, top + height], [x, top + height]],
                "text": text, "confidence": 0.99}

    def load(self, env_value=None, name="rm"):
        env = {} if env_value is None else {"TAVONEL_OCR_ROW_MAJOR_ORDER_ENABLED": env_value}
        with patch.dict(os.environ, env, clear=False):
            if env_value is None:
                os.environ.pop("TAVONEL_OCR_ROW_MAJOR_ORDER_ENABLED", None)
            return load(f"cpu_{name}_{self._testMethodName}", ROOT / "app.py")

    def jittered_rows(self, jitters):
        lines = []
        for row in range(4):
            for column, x in enumerate(self.COLUMNS):
                lines.append(self.cell(f"r{row}c{column}", x, 100.0 + 40 * row + jitters(row, column)))
        return lines

    @staticmethod
    def texts(lines):
        return [item["text"] for item in lines]

    EXPECTED = tuple(f"r{row}c{column}" for row in range(4) for column in range(4))

    def test_default_and_only_the_exact_string_true_turn_the_switch_on(self):
        self.assertFalse(self.load().OCR_ROW_MAJOR_ORDER_ENABLED)
        for value in ("", "True", "TRUE", "1", "yes", "true "):
            self.assertFalse(self.load(value).OCR_ROW_MAJOR_ORDER_ENABLED, repr(value))
        self.assertTrue(self.load("true").OCR_ROW_MAJOR_ORDER_ENABLED)

    def test_health_reports_the_import_time_switch_value_and_only_exactly_true_is_true(self):
        # N1 of the independent review: an operator must be able to tell which replica runs with the switch.
        def reported(env_value):
            mod = self.load(env_value)
            body = json.loads(mod.healthz().body)
            self.assertIs(body["rowMajorOrder"], mod.OCR_ROW_MAJOR_ORDER_ENABLED)  # the shared variable, not a second read
            return body["rowMajorOrder"]

        self.assertIs(reported(None), False)
        self.assertIs(reported("true"), True)
        for value in ("TRUE", "True", "1", " true", "true ", "yes", ""):
            self.assertIs(reported(value), False, repr(value))
        # The value is read once: changing the environment after import does not change what /health says.
        mod = self.load("true")
        with patch.dict(os.environ, {"TAVONEL_OCR_ROW_MAJOR_ORDER_ENABLED": "false"}):
            self.assertIs(json.loads(mod.healthz().body)["rowMajorOrder"], True)
        mod = self.load()
        with patch.dict(os.environ, {"TAVONEL_OCR_ROW_MAJOR_ORDER_ENABLED": "true"}):
            self.assertIs(json.loads(mod.healthz().body)["rowMajorOrder"], False)

    def test_switch_on_from_the_environment_reads_each_row_left_to_right(self):
        # Failing path on origin/main: the environment variable did not exist, so every row came out right to left.
        mod = self.load("true")
        lines = self.jittered_rows(lambda row, column: (3.0, 2.0, 1.0, 0.0)[column])
        random.Random(7).shuffle(lines)  # engine output order is arbitrary; the sort decides
        self.assertEqual(self.texts(mod.merge_korean_lines(lines, [])), list(self.EXPECTED))

    def test_switch_off_keeps_the_legacy_sort_which_reverses_these_rows(self):
        mod = self.load()
        merged = mod.merge_korean_lines(self.jittered_rows(lambda row, column: (3.0, 2.0, 1.0, 0.0)[column]), [])
        self.assertEqual(self.texts(merged)[:4], ["r0c3", "r0c2", "r0c1", "r0c0"])

    def test_seeded_jitter_rows_are_inverted_off_and_clean_on(self):
        rng = random.Random(31)
        jitter = {(row, column): float(rng.randint(0, 3)) for row in range(4) for column in range(4)}
        lines = self.jittered_rows(lambda row, column: jitter[(row, column)])
        rng.shuffle(lines)
        order = {text: index for index, text in enumerate(self.EXPECTED)}

        def inversions(texts):
            return sum(1 for a, b in itertools.pairwise(texts) if order[a] > order[b] and a[:2] == b[:2])

        self.assertGreater(inversions(self.texts(self.load().merge_korean_lines(lines, []))), 0)
        self.assertEqual(self.texts(self.load("true").merge_korean_lines(lines, [])), list(self.EXPECTED))

    def test_two_column_prose_is_unchanged_by_the_switch(self):
        # Staggered columns (right column half a pitch lower, no vertical overlap) and aligned columns (equal tops).
        for offset in (13.0, 0.0):
            prose = []
            for index in range(8):
                prose.append(self.cell(f"L{index}", 40.0, 100.0 + 26 * index, 400.0, 12.0))
                prose.append(self.cell(f"R{index}", 560.0, 100.0 + 26 * index + offset, 400.0, 12.0))
            off = self.texts(self.load().merge_korean_lines(prose, []))
            on = self.texts(self.load("true").merge_korean_lines(prose, []))
            self.assertEqual(on, off, offset)

    def test_a_tall_cell_beside_a_small_label_is_not_one_row(self):
        # The small box centre lies inside the tall box, the tall centre does not lie inside the small box.
        tall = self.cell("tall", 500.0, 100.0, 80.0, 100.0)
        small = self.cell("small", 0.0, 190.0, 80.0, 8.0)
        mod = self.load("true")
        self.assertEqual(self.texts(mod.row_major_lines([tall, small])), ["tall", "small"])
        # And the other way round: the small box is the row anchor and the tall box starts just below it.
        small_first = self.cell("small", 500.0, 100.0, 80.0, 20.0)
        tall_after = self.cell("tall", 0.0, 102.0, 80.0, 48.0)
        self.assertEqual(self.texts(mod.row_major_lines([small_first, tall_after])), ["small", "tall"])

    def test_the_row_anchor_does_not_drift_so_stacked_lines_do_not_chain(self):
        stairs = [self.cell(f"k{k}", 1000.0 - 100.0 * k, 6.0 * k, 50.0, 14.0) for k in range(6)]
        mod = self.load("true")
        self.assertEqual(self.texts(mod.row_major_lines(stairs)), ["k1", "k0", "k3", "k2", "k5", "k4"])

    def test_empty_and_single_inputs_are_returned_unchanged(self):
        mod = self.load("true")
        self.assertEqual(mod.row_major_lines([]), [])
        one = [self.cell("only", 5.0, 5.0)]
        self.assertEqual(mod.row_major_lines(one), one)

    def test_switch_off_is_the_legacy_sort_on_4000_random_layouts(self):
        mod = self.load()
        on = self.load("true", "on")
        rng = random.Random(20261208)
        for layout in range(4000):
            general = [
                self.cell(f"g{layout}-{i}", rng.uniform(0, 900), rng.uniform(0, 1500), rng.uniform(5, 300), rng.uniform(6, 60))
                for i in range(rng.randint(0, 40))
            ]
            # Far below the general lines, so geometry matching never pairs them; every hangul line is kept unmatched.
            korean = [
                {**self.cell("한국어", rng.uniform(0, 900), 5000.0 + rng.uniform(0, 1500), 60.0, 20.0), "confidence": 0.9}
                for _ in range(rng.randint(0, 5))
            ]
            legacy = sorted(general + korean, key=lambda line: (min(p[1] for p in line["polygon"]), min(p[0] for p in line["polygon"])))
            self.assertEqual(mod.merge_korean_lines(general, korean), legacy, layout)
            merged_on = on.merge_korean_lines(general, korean)
            self.assertEqual(merged_on, on.row_major_lines(legacy), layout)  # sort first, then row-major
            # On: a permutation of the same lines, and equal to the legacy order wherever no two lines share a row.
            self.assertEqual(sorted(map(id, merged_on)), sorted(map(id, legacy)), layout)
            if on.row_major_lines(legacy) == legacy:
                continue
            self.assertTrue(any(
                mod._bounds(a)[1] + mod._bounds(a)[3] >= 2 * mod._bounds(b)[1] and mod._bounds(b)[1] + mod._bounds(b)[3] >= 2 * mod._bounds(a)[1]
                for index, a in enumerate(legacy) for b in legacy[index + 1:]), layout)


if __name__ == "__main__":
    unittest.main()
