"""PAGEFLAGS-12 tests (shadow, record-only, paid calls 0, no network)."""

from __future__ import annotations

import binascii
import json
import struct
import sys
import zlib
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import jev_gate  # noqa: E402
import jev_pageflags as pf  # noqa: E402

AUDIT_LIST = {
    "has_table", "has_formula", "has_chart_or_figure", "has_handwriting", "has_stamp", "has_signature",
    "multi_column_layout", "rotated_or_skewed", "low_contrast", "has_form_or_checkbox",
    "non_latin_or_mixed_script", "injection_suspect_text",
}
CONFIG = {"api_key": "test-key", "base_url": "https://example.invalid", "timeout_seconds": 5.0,
          "max_body_bytes": 36_000_000}
CONTEXT = {"mode": "shadow", "maxPages": 50, "capReservationId": "res_1"}


def _chunk(kind: bytes, data: bytes) -> bytes:
    return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", binascii.crc32(kind + data) & 0xFFFFFFFF)


def _png(extra: bytes = b"") -> bytes:
    ihdr = struct.pack(">IIBBBBB", 1, 1, 8, 0, 0, 0, 0)
    return (b"\x89PNG\r\n\x1a\n" + _chunk(b"IHDR", ihdr) + extra
            + _chunk(b"IDAT", zlib.compress(b"\x00\x00")) + _chunk(b"IEND", b""))


def _page(i: int = 0, **over):
    page = {"page_index0": i, "native_char_count": 10, "image_png": _png(), "image_sha256": f"sha{i}"}
    page.update(over)
    return page


def _body(slot_probs: list[dict[str, float]], *, tokens: int = 5000, model: str = jev_gate.GATE_MODEL_ID,
          drop: set[str] = frozenset()):
    answers = {}
    for slot, probs in enumerate(slot_probs):
        for flag in pf.FLAG_IDS:
            if f"{slot}:{flag}" in drop:
                continue
            p = probs.get(flag, 0.0)
            answers[f"p{slot}__{flag}"] = {"probabilities": {"yes": p, "no": 1 - p}}
    return {"id": "req-1", "model": model, "answers": answers, "usage": {"input_tokens": tokens}}


class Poster:
    def __init__(self, status=200, body=None, exc=None):
        self.status, self.body, self.exc, self.calls = status, body, exc, []

    def __call__(self, payload, **kw):
        self.calls.append(payload)
        if self.exc:
            raise self.exc
        return self.status, self.body, 12


def _run(pages, post, context=CONTEXT, **kw):
    return pf.evaluate_pageflags(pages, context, config=CONFIG, post=post, **kw)


# --- pin and question set ---

def test_pin_recomputes_and_matches_audit_list():
    assert pf.question_set_sha256() == pf.PAGEFLAGS_PROMPT_SHA256
    assert set(pf.FLAG_IDS) == AUDIT_LIST and len(pf.FLAG_IDS) == 12 == len(set(pf.FLAG_IDS))
    assert all(q["type"] == "noul" and set(q["criteria"]) == {"yes", "no"} for q in pf.FLAG_QUESTIONS)


def test_pin_is_not_the_core8_pin_and_core8_untouched():
    assert pf.PAGEFLAGS_PROMPT_SHA256 != jev_gate.CORE_8_PROMPT_SHA256
    assert jev_gate.question_set_sha256() == jev_gate.CORE_8_PROMPT_SHA256


def test_batch_limit_is_five_pages_not_eight():
    assert pf.MAX_PAGES_PER_REQUEST == 5 and 5 * 12 <= 64 < 6 * 12
    pf.build_payload([_page(i) for i in range(5)])
    with pytest.raises(ValueError, match="QUESTION_LIMIT_EXCEEDED"):
        pf.build_payload([_page(i) for i in range(6)])
    with pytest.raises(ValueError, match="QUESTION_LIMIT_EXCEEDED"):
        pf.build_payload([])


# --- payload: nothing but the allowlist leaves ---

def test_payload_has_no_identifiers_text_or_handling_labels():
    payload = pf.build_payload([_page(0, tenant="t1", document_id="d1", filename="x.pdf", native_text="secret")])
    wire = json.dumps(payload)
    for leaked in ("t1", "d1", "x.pdf", "secret", "preserve_table_structure", "quarantine_hold"):
        assert leaked not in wire
    assert set(payload) == {"model", "state", "questions", "images", "extra"}
    assert set(payload["state"]["pages"][0]) == {"page_id", "image_index", "native_char_count", "render_dpi"}
    assert all("untrusted evidence" in q["instructions_prefix"] for q in payload["questions"].values())
    assert len(payload["questions"]) == 12


@pytest.mark.parametrize("image,code", [
    (_png(_chunk(b"tEXt", b"Author\x00bob")), "IMAGE_NOT_METADATA_FREE_PNG"),
    (b"not a png", "IMAGE_NOT_METADATA_FREE_PNG"),
    ("a string", "IMAGE_SIZE_OUT_OF_RANGE"),
    (b"", "IMAGE_SIZE_OUT_OF_RANGE"),
])
def test_bad_images_refused_before_any_byte_is_built(image, code):
    with pytest.raises(ValueError, match=code):
        pf.build_payload([_page(image_png=image)])


@pytest.mark.parametrize("key", ["private", "sensitive"])
def test_private_page_never_builds(key):
    with pytest.raises(ValueError, match="PAGE_PRIVATE_NOT_ADMITTED"):
        pf.build_payload([_page(**{key: True})])


# --- expected-loss policy ---

def test_break_even_is_asymmetric_and_injection_is_lowest():
    policy = pf.LossPolicy()
    assert policy.break_even("has_table") == pytest.approx(0.2)
    assert policy.break_even("injection_suspect_text") < policy.break_even("has_table") < 0.5


def test_classify_bands_and_no_answer_is_never_clear():
    policy = pf.LossPolicy()  # has_table threshold 0.2, band 0.1
    assert pf.classify_flag(0.2, "has_table", policy) == "APPLY"
    assert pf.classify_flag(0.15, "has_table", policy) == "UNSURE"
    assert pf.classify_flag(0.05, "has_table", policy) == "CLEAR"
    assert pf.classify_flag(None, "has_table", policy) == "NO_ANSWER"
    # tiny break-even (0.048): the band is clamped so p=0 stays CLEAR
    assert pf.classify_flag(0.0, "injection_suspect_text", policy) == "CLEAR"
    assert pf.classify_flag(0.03, "injection_suspect_text", policy) == "UNSURE"


def test_policy_failure_paths():
    with pytest.raises(ValueError, match="LOSS_POLICY_CALIBRATED_WITHOUT_CORPUS"):
        pf.LossPolicy(calibrated=True)
    pf.LossPolicy(calibrated=True, calibration_corpus="named-corpus-v1")
    with pytest.raises(ValueError, match="LOSS_POLICY_FLAGS_MISMATCH"):
        pf.LossPolicy(costs={"has_table": (1.0, 1.0)})
    bad = pf._default_costs() | {"has_table": (0.0, 1.0)}
    with pytest.raises(ValueError, match="LOSS_POLICY_COST_INVALID"):
        pf.LossPolicy(costs=bad)
    with pytest.raises(ValueError, match="LOSS_POLICY_COST_INVALID"):
        pf.LossPolicy(costs=pf._default_costs() | {"has_table": (float("nan"), 1.0)})
    with pytest.raises(ValueError, match="LOSS_POLICY_BAND_INVALID"):
        pf.LossPolicy(unsure_band=1.0)


# --- evaluation: happy path and record-only ---

def test_scored_page_records_flags_handling_and_stays_champion():
    post = Poster(body=_body([{"has_table": 0.9, "rotated_or_skewed": 0.15}]))
    [r] = _run([_page()], post)
    assert r["state"] == "SCORED" and r["executedRoute"] == "champion" and r["recommended"] == "champion"
    assert r["flags"]["has_table"] == {"pYes": 0.9, "state": "APPLY"}
    assert r["flags"]["rotated_or_skewed"]["state"] == "UNSURE"
    assert r["flags"]["has_stamp"]["state"] == "CLEAR"
    assert set(r["handling"]) == {"preserve_table_structure", "deskew_rerender"}  # UNSURE handled up
    assert r["blocked"] is False
    assert r["reaskPlan"] == {"flags": ["rotated_or_skewed"], "renderHint": pf.REASK_RENDER_HINT,
                              "maxAttempts": 1, "executed": False}
    assert r["calibration"] == "UNCALIBRATED" and r["promptSha256"] == pf.PAGEFLAGS_PROMPT_SHA256
    assert r["batchSpendMicroUsd"] == jev_gate._spend_micro_usd(5000)
    assert len(post.calls) == 1


def test_flags_not_scores_no_scalar_in_receipt():
    [r] = _run([_page()], Poster(body=_body([{"has_table": 0.9}])))
    forbidden = {"score", "quality", "quality_score", "top1", "margin", "probabilities", "verdict"}
    assert not forbidden & set(r)
    assert all(set(v) == {"pYes", "state"} for v in r["flags"].values())


def test_clean_page_has_no_handling_and_no_reask():
    [r] = _run([_page()], Poster(body=_body([{}])))
    assert r["handling"] == [] and r["reaskPlan"] is None and r["recommended"] == "champion"


def test_eight_pages_split_into_five_plus_three_calls():
    post = Poster(body=_body([{}] * 5, tokens=9000))
    receipts = _run([_page(i) for i in range(8)], post)
    assert [len(c["images"]) for c in post.calls] == [5, 3]
    assert [r["batchIndex"] for r in receipts] == [0] * 5 + [1] * 3


# --- fail-up and hold ---

def test_injection_present_unsure_or_unanswered_holds_the_page():
    for probs, drop in (({"injection_suspect_text": 0.9}, set()),
                        ({"injection_suspect_text": 0.04}, set()),  # UNSURE band [0.024, 0.048)
                        ({}, {"0:injection_suspect_text"})):
        [r] = _run([_page()], Poster(body=_body([probs], drop=drop)))
        assert r["blocked"] is True and r["recommended"] == "hold", probs
        assert "quarantine_hold" in r["handling"] and "PAGEFLAGS_INJECTION_HOLD" in r["reasonCodes"]
        assert r["executedRoute"] == "champion"


def test_injection_clear_does_not_hold():
    [r] = _run([_page()], Poster(body=_body([{"injection_suspect_text": 0.0}])))
    assert r["blocked"] is False and "quarantine_hold" not in r["handling"]


def test_missing_answer_fails_up_to_review_and_handling():
    [r] = _run([_page()], Poster(body=_body([{}], drop={"0:has_table"})))
    assert r["state"] == "SCORED" and r["flags"]["has_table"]["state"] == "NO_ANSWER"
    assert "preserve_table_structure" in r["handling"] and r["recommended"] == "review"
    assert "PAGEFLAGS_ANSWER_MISSING_FAIL_UP" in r["reasonCodes"]


@pytest.mark.parametrize("value", [True, "0.5", -0.1, 1.5, float("nan"), None])
def test_out_of_contract_probability_is_no_answer_not_clear(value):
    body = _body([{}])
    body["answers"]["p0__has_formula"] = {"probabilities": {"yes": value}}
    [r] = _run([_page()], Poster(body=body))
    assert r["flags"]["has_formula"]["state"] == "NO_ANSWER"


# --- admission / refusal: nothing is sent ---

@pytest.mark.parametrize("context", [None, {}, {"mode": "off"}, {"mode": "canary", "maxPages": 9}, "x"])
def test_no_shadow_context_refuses_every_page_without_a_call(context):
    post = Poster(body=_body([{}]))
    [r] = _run([_page()], post, context=context)
    assert r["state"] == "HOLD_INADMISSIBLE" and r["reasonCodes"] == ["PAGEFLAGS_CONTEXT_NOT_ISSUED"]
    assert post.calls == []


@pytest.mark.parametrize("key", ["private", "sensitive"])
def test_private_page_refused_others_still_scored(key):
    post = Poster(body=_body([{}]))
    receipts = _run([_page(0, **{key: True}), _page(1)], post)
    assert receipts[0]["state"] == "HOLD_INADMISSIBLE" and receipts[0]["reasonCodes"] == ["PAGE_PRIVATE_NOT_ADMITTED"]
    assert receipts[1]["state"] == "SCORED"
    assert len(post.calls) == 1 and len(post.calls[0]["images"]) == 1  # the private page was never encoded


def test_pages_past_cap_skipped_and_missing_image_held():
    post = Poster(body=_body([{}]))
    receipts = _run([_page(0), _page(1), _page(2, image_png=None)], post, context={**CONTEXT, "maxPages": 2})
    assert [r["state"] for r in receipts] == ["SCORED", "SCORED", "SKIPPED"]
    receipts = _run([_page(0, image_png=None)], post)
    assert receipts[0]["reasonCodes"] == ["W36_IMAGE_UNAVAILABLE"]


@pytest.mark.parametrize("bad_cap", [None, True, -1, "5"])
def test_invalid_max_pages_means_zero_pages_sent(bad_cap):
    post = Poster(body=_body([{}]))
    [r] = _run([_page()], post, context={"mode": "shadow", "maxPages": bad_cap})
    assert r["state"] == "SKIPPED" and post.calls == []


def test_unpinned_question_set_refuses_before_any_call(monkeypatch):
    monkeypatch.setattr(pf, "FLAG_QUESTIONS", (*pf.FLAG_QUESTIONS[:-1], {**pf.FLAG_QUESTIONS[-1], "instructions": "edited"}))
    post = Poster(body=_body([{}]))
    [r] = _run([_page()], post)
    assert r["state"] == "ERROR_CONTRACT" and r["reasonCodes"] == ["PAGEFLAGS_PROMPT_SHA256_MISMATCH"]
    assert post.calls == []


@pytest.mark.parametrize("cfg", [{}, {"api_key": "k"}, {"base_url": "https://x"}, {"api_key": "k", "base_url": None}])
def test_unconfigured_gate_refuses_without_a_call(cfg):
    post = Poster(body=_body([{}]))
    [r] = pf.evaluate_pageflags([_page()], CONTEXT, config=cfg, post=post)
    assert r["state"] == "OFF_UNREACHABLE" and r["reasonCodes"] == ["W36_GATE_CLIENT_UNCONFIGURED"]
    assert post.calls == []


def test_metadata_bearing_png_is_contract_error_without_a_call():
    post = Poster(body=_body([{}]))
    [r] = _run([_page(image_png=_png(_chunk(b"tEXt", b"Author\x00bob")))], post)
    assert r["state"] == "ERROR_CONTRACT" and r["reasonCodes"] == ["IMAGE_NOT_METADATA_FREE_PNG"]
    assert post.calls == []


def test_body_over_budget_is_named_and_not_sent():
    post = Poster(body=_body([{}]))
    [r] = pf.evaluate_pageflags([_page()], CONTEXT, config={**CONFIG, "max_body_bytes": 100}, post=post)
    assert r["state"] == "OFF_UNREACHABLE" and r["reasonCodes"] == [jev_gate.PAGE_TOO_LARGE_REASON]
    assert post.calls == []


# --- provider failures keep the champion and name the reason ---

@pytest.mark.parametrize("post,state,code", [
    (Poster(exc=jev_gate.GateCallTimeout()), "OFF_TIMEOUT", "W36_GATE_TIMEOUT"),
    (Poster(exc=jev_gate.GateCallUnreachable()), "OFF_UNREACHABLE", "W36_GATE_UNREACHABLE"),
    (Poster(exc=RuntimeError("boom")), "OFF_UNREACHABLE", "W36_GATE_UNREACHABLE"),
    (Poster(status=500, body=None), "OFF_UNREACHABLE", "W36_GATE_HTTP_500"),
    (Poster(status=400, body={"error": "x"}), "OFF_UNREACHABLE", "W36_GATE_HTTP_400"),
    (Poster(status=200, body=None), "OFF_UNREACHABLE", "W36_GATE_HTTP_200"),
])
def test_provider_failures_are_named_and_champion_kept(post, state, code):
    [r] = _run([_page()], post)
    assert (r["state"], r["reasonCodes"]) == (state, [code])
    assert r["executedRoute"] == "champion" and r["flags"] is None and r["handling"] == [] and r["blocked"] is False


def test_served_model_mismatch_and_missing_images_are_contract_errors_with_spend_kept():
    [r] = _run([_page()], Poster(body=_body([{}], model="other/model")))
    assert r["state"] == "ERROR_CONTRACT" and r["reasonCodes"] == ["GATE_MODEL_ID_MISMATCH"] and r["flags"] is None
    assert r["batchSpendMicroUsd"] is not None
    [r] = _run([_page()], Poster(body=_body([{}], tokens=10)))
    assert r["state"] == "ERROR_CONTRACT" and r["reasonCodes"] == ["GATE_IMAGE_NOT_ATTACHED"]


def test_empty_answers_object_fails_up_for_every_flag_and_holds():
    body = _body([{}])
    body["answers"] = {}
    [r] = _run([_page()], Poster(body=body))
    assert r["blocked"] is True and r["recommended"] == "hold"
    assert set(r["handling"]) == set(pf.HANDLING_BY_FLAG.values())


def test_module_never_reads_env_or_imports_network_client_directly():
    source = Path(pf.__file__).read_text(encoding="utf-8")
    assert "os.environ" not in source and "getenv" not in source and "import httpx" not in source
