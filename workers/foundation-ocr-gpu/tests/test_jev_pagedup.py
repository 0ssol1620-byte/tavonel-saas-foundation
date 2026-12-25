"""J04 pure module: local candidates, strict pair admission, fail-closed verdicts, and NO action path."""

import ast
import copy
import json
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(Path(__file__).resolve().parent))
import jev_gate  # noqa: E402
import jev_pagedup as d  # noqa: E402
from test_jev_postocr_failup import PNG  # noqa: E402

CONTEXT = {"mode": "shadow", "capReservationId": "res-1", "maxPages": 500}
CONFIG = {"api_key": "fake", "base_url": "https://example.invalid", "timeout_seconds": 5.0}
WORDS = [f"w{chr(97 + i % 26)}{chr(97 + i // 26)}" for i in range(60)]
LOOSE = d.Thresholds(0.8, 0.2, 0.8, 0.2)  # test-only numbers, not a calibration


def _page(index, text="", sha=None, **over):
    page = {"page_index0": index, "image_png": PNG, "image_sha256": sha or f"sha{index}",
            "text": d.normalize_text([text]), "private": False, "sensitive": False, "injection_suspect": False}
    page.update(over)
    return page


def _post(sent, p_same=0.97, p_diff=0.04, *, status=200, model=jev_gate.GATE_MODEL_ID, tokens=None, drop=()):
    def post(payload, **_kwargs):
        sent.append(payload)
        answers = {}
        for q in payload["questions"]:
            if q not in drop:
                answers[q] = {"probabilities": {"yes": p_same if q.endswith("same_page_content") else p_diff}}
        usage = {"input_tokens": 400 * len(payload["images"]) if tokens is None else tokens}
        return status, {"model": model, "answers": answers, "usage": usage}, 3

    return post


def _run(pages, post, **kwargs):
    rows = d.evaluate_pagedup(pages, kwargs.pop("context", CONTEXT), config=CONFIG, post=post, **kwargs)
    return rows[:-1], rows[-1]


def test_question_set_is_pinned_and_slots_are_per_pair():
    assert d.question_set_sha256() == d.PROMPT_SHA256
    payload = d.build_payload([(_page(0), _page(1)), (_page(2), _page(3))])
    assert payload["state"]["pairs"][1] == {"pair_id": "q1", "image_indexes": [2, 3]}
    assert "images[2] and images[3]" in payload["questions"]["q1__same_page_content"]["instructions"]
    with pytest.raises(ValueError, match="IMAGE_LIMIT_EXCEEDED"):
        d.build_payload([(_page(0), _page(1))] * 5)


def test_identical_render_is_recorded_without_a_call():
    sent = []
    pairs, _ = _run([_page(0, sha="same"), _page(1, sha="same")], _post(sent))
    assert not sent
    assert [(p["basis"], p["state"], p["verdict"]) for p in pairs] == [("exact_render", "LOCAL", "not_established")]


@pytest.mark.parametrize("shared,expected", [(37, ["near_text"]), (36, [])])
def test_jaccard_boundary(shared, expected):
    # 40 shingles each side minus: shared / (shared + 2 * (40 - shared)) -> 37 gives 0.860, 36 gives 0.818
    a = " ".join(WORDS[:44])
    b = " ".join(WORDS[: shared + 4] + [f"z{w}" for w in WORDS[: 40 - shared]])
    assert [c["basis"] for c in d.find_candidates([_page(0, a), _page(1, b)])] == expected


def test_jaccard_exactly_at_the_threshold_is_a_candidate():
    a = " ".join(WORDS[:38])  # 34 shingles
    b = " ".join(WORDS[:44])  # 40 shingles, superset: 34 / 40 = 0.85
    found = d.find_candidates([_page(0, a), _page(1, b)])
    assert [(c["basis"], c["jaccard"]) for c in found] == [("near_text", 0.85)]


def test_korean_and_nfkc_text_match():
    a = _page(0, "２０２６년 사업 보고서 요약 본문 입니다 " * 5)
    b = _page(1, "2026년  사업 보고서 요약 본문 입니다 " * 5)
    assert [c["basis"] for c in d.find_candidates([a, b])] == ["same_text"]


def test_a_number_difference_blocks_the_verdict_even_with_thresholds():
    form = " ".join(WORDS[:50]) + " total "
    pairs, _ = _run([_page(0, form + "1,200"), _page(1, form + "1,300")], _post([]), thresholds=LOOSE)
    assert pairs[0]["numbersDiffer"] is True and pairs[0]["verdict"] == "not_established"


@pytest.mark.parametrize("words,expected", [(29, []), (30, ["same_text"])])
def test_same_text_needs_thirty_words(words, expected):
    text = " ".join(WORDS[:words])
    assert [c["basis"] for c in d.find_candidates([_page(0, text), _page(1, text)])] == expected


def test_a_short_identical_render_is_still_a_candidate():
    found = d.find_candidates([_page(0, "blank", sha="s"), _page(1, "blank", sha="s")])
    assert [c["basis"] for c in found] == ["exact_render"]


def test_two_empty_pages_are_not_text_candidates():
    assert d.find_candidates([_page(0), _page(1)]) == []


def test_nine_candidates_confirm_eight_in_a_deterministic_order():
    pages = [p for i in range(9) for p in (_page(2 * i, f"doc{chr(97 + i)} " * 30), _page(2 * i + 1, f"doc{chr(97 + i)} " * 30))]
    sent = []
    pairs, summary = _run(pages, _post(sent))
    assert summary["candidatePairs"] == 9 and summary["droppedPairs"] == 1
    assert [len(p["images"]) for p in sent] == [8, 8]
    assert [(p["pageA"], p["pageB"]) for p in pairs] == [(2 * i, 2 * i + 1) for i in range(9)]
    assert pairs[-1]["reasonCodes"] == ["PAGEDUP_PAIR_CAP"]


def test_201_pages_skip_the_whole_request():
    sent = []
    rows = d.evaluate_pagedup([_page(0, sha="s"), _page(1, sha="s")], CONTEXT, config=CONFIG, post=_post(sent),
                              document_pages=201)
    assert not sent and len(rows) == 1
    assert rows[0]["state"] == "SKIPPED" and rows[0]["reasonCodes"] == ["PAGEDUP_PAGE_CAP"]


@pytest.mark.parametrize("flag", d.ADMISSION_FLAGS)
@pytest.mark.parametrize("value", [True, None, "missing"])
def test_one_inadmissible_side_holds_the_pair_but_records_the_local_candidate(flag, value):
    text = " ".join(WORDS[:30])
    bad = _page(1, text)
    if value == "missing":
        del bad[flag]
    else:
        bad[flag] = value
    sent = []
    pairs, _ = _run([_page(0, text), bad], _post(sent))
    assert not sent and pairs[0]["basis"] == "same_text" and pairs[0]["state"] == "HOLD_INADMISSIBLE"


def _pair():
    text = " ".join(WORDS[:30])
    return [_page(0, text), _page(1, text)]


def test_null_thresholds_establish_nothing():
    pairs, _ = _run(_pair(), _post([]))
    assert pairs[0]["state"] == "SCORED" and pairs[0]["verdict"] == "not_established"
    assert pairs[0]["reasonCodes"] == ["G3_THRESHOLD_UNCALIBRATED"]
    assert (pairs[0]["pSame"], pairs[0]["pDiff"]) == (0.97, 0.04)


@pytest.mark.parametrize("p_same,p_diff,verdict", [
    (0.9, 0.1, "duplicate_candidate"), (0.9, 0.9, "not_established"),
    (0.1, 0.1, "not_established"), (0.1, 0.9, "not_established"),
])
def test_only_same_yes_and_difference_no_is_a_candidate(p_same, p_diff, verdict):
    pairs, _ = _run(_pair(), _post([], p_same, p_diff), thresholds=LOOSE)
    assert pairs[0]["verdict"] == verdict and pairs[0]["executedRoute"] == "keep_all"


@pytest.mark.parametrize("kwargs", [
    {"status": 500}, {"model": "other/model"}, {"tokens": 599}, {"drop": ("q0__material_difference",)},
])
def test_bad_responses_establish_nothing(kwargs):
    pairs, _ = _run(_pair(), _post([], 0.9, 0.1, **kwargs), thresholds=LOOSE)
    assert pairs[0]["state"] != "SCORED" and pairs[0]["verdict"] == "not_established"


def test_timeout_is_not_retried():
    calls = []

    def post(_payload, **_kwargs):
        calls.append(1)
        raise jev_gate.GateCallTimeout("x")

    pairs, _ = _run(_pair(), post)
    assert pairs[0]["state"] == "OFF_TIMEOUT" and len(calls) == 1


def test_input_is_untouched_every_receipt_keeps_all_and_no_text_is_recorded():
    pages = [*_pair(), _page(2, sha="x"), _page(3, sha="x")]
    before = copy.deepcopy(pages)
    pairs, summary = _run(pages, _post([]), thresholds=LOOSE)
    assert pages == before
    assert {r["executedRoute"] for r in [*pairs, summary]} == {"keep_all"}
    assert WORDS[0] not in json.dumps([*pairs, summary])


# ---- no deletion path -------------------------------------------------------------------------------------

J_MODULES = ("jev_docstruct.py", "jev_docstruct_shadow.py", "jev_pagedup.py", "jev_pagedup_shadow.py")
ALLOWED_IMPORTS = {
    "__future__", "base64", "collections", "collections.abc", "dataclasses", "hashlib", "itertools", "json",
    "logging", "os", "re", "threading", "typing", "unicodedata", "jev_decision_gateway", "jev_gate",
    "jev_pageflags_gateway", "jev_docstruct", "jev_pagedup",
}
DESTRUCTIVE = {"remove", "unlink", "rmtree", "rmdir", "removedirs", "rename", "replace", "truncate", "delete",
               "system", "popen"}


@pytest.mark.parametrize("name", J_MODULES)
def test_modules_have_no_way_to_delete_or_write_elsewhere(name):
    tree = ast.parse((ROOT / name).read_text(encoding="utf-8"))
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            assert {a.name for a in node.names} <= ALLOWED_IMPORTS  # no shutil, pathlib, http or database client
        if isinstance(node, ast.ImportFrom):
            assert node.module in ALLOWED_IMPORTS
        if isinstance(node, ast.Attribute):
            assert node.attr not in DESTRUCTIVE, node.attr
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == "open":
            assert name.endswith("_shadow.py")  # the append-only ledger
            assert node.args[1].value == "a"
        if isinstance(node, ast.Constant):
            assert node.value != "DELETE"
