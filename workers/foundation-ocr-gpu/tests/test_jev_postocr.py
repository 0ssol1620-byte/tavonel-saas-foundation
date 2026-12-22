"""K5 W3 post-OCR verification tests (record-only, paid calls 0)."""

from __future__ import annotations

import binascii
import json
import struct
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import jev_postocr as w3


def _png() -> bytes:
    def chunk(kind: bytes, data: bytes) -> bytes:
        return (
            struct.pack(">I", len(data))
            + kind
            + data
            + struct.pack(">I", binascii.crc32(kind + data) & 0xFFFFFFFF)
        )

    ihdr = struct.pack(">IIBBBBB", 1, 1, 8, 0, 0, 0, 0)
    import zlib

    idat = zlib.compress(b"\x00\x00")
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", idat) + chunk(b"IEND", b"")


def _page(**over):
    page = {
        "image_png": _png(),
        "regions": [
            {
                "bbox1000": [0, 0, 1000, 900],
                "text": "Revenue 1,234 grew 5%",
                "confidence": 0.95,
                "source": "native",
            }
        ],
        "native_text": "Revenue 1,234 grew 5%",
    }
    page.update(over)
    return page


def _answers(slot_probs: list[dict[str, float]]):
    answers = {}
    for slot, probs in enumerate(slot_probs):
        for qid in w3.QUESTION_IDS:
            answers[f"p{slot}__{qid}"] = {
                "probabilities": {"yes": probs.get(qid, 0.0), "no": 1 - probs.get(qid, 0.0)}
            }
    return {"model": "sionic-ai/jev-omni", "answers": answers,
            "usage": {"input_tokens": 1234 * len(slot_probs)}}


def test_question_set_pin():
    assert w3.question_set_sha256() == w3.POSTOCR_PROMPT_SHA256
    assert len(w3.POSTOCR_QUESTIONS) == 10
    assert w3.MAX_PAGES_PER_REQUEST * 10 == 60 <= w3.MAX_QUESTIONS_PER_REQUEST


def test_deterministic_checks_features_and_no_text():
    check = w3.deterministic_checks(_page())
    f = check["features"]
    assert f["region_count"] == 1
    assert f["region_coverage_ratio"] == pytest.approx(0.9)
    assert f["numeric_mismatch_count"] == 0
    assert f["confidence_mean"] == 0.95
    assert set(f) <= w3.FEATURE_KEYS
    assert "Revenue" not in json.dumps(f)


def test_confidence_never_fabricated():
    page = _page(regions=[{"bbox1000": [0, 0, 500, 500], "text": "x"}])
    f = w3.deterministic_checks(page)["features"]
    assert f["confidence_mean"] is None
    assert f["low_confidence_ratio"] is None


def test_numeric_mismatch_and_clear_failure():
    page = _page(native_text=" ".join(str(i) for i in range(20)))
    check = w3.deterministic_checks(page)
    assert check["features"]["numeric_mismatch_count"] >= 8
    assert "NUMERIC_MISMATCH_MANY" in w3.clear_failure_reasons(
        check["features"], w3.Policy()
    )


def test_payload_allowlist_rejects_text_and_identifiers():
    check = w3.deterministic_checks(_page())
    base = {"image_png": _png(), "features": dict(check["features"])}
    payload = w3.build_payload([base])
    assert payload["state"]["schemaVersion"] == "ocr-verify-state-v1"
    assert len(payload["questions"]) == 10
    for bad_key in ("text", "filename", "tenant_id", "document_id"):
        bad = {"image_png": _png(), "features": {**check["features"], bad_key: "SENTINEL"}}
        with pytest.raises(ValueError):
            w3.build_payload([bad])
    with pytest.raises(ValueError):
        w3.build_payload([base] * 7)


def test_selection_signal_mistral_and_seeded_random():
    policy = w3.Policy()
    clean = w3.deterministic_checks(_page())
    assert w3.selection_reason(clean["features"], policy) is None
    mistral = w3.deterministic_checks(
        _page(regions=[{"bbox1000": [0, 0, 1000, 900], "text": "x", "source": "mistral"}])
    )
    assert w3.selection_reason(mistral["features"], policy) == "mistral_full"
    checks = [clean] * 200
    a = w3.select_pages(checks, policy, seed=42)
    b = w3.select_pages(checks, policy, seed=42)
    assert a == b  # seeded audit reproducible
    rate = sum(1 for r in a if r == "random_audit") / 200
    assert 0.05 < rate < 0.30


def test_triage_branches_and_record_only_points():
    policy = w3.Policy()
    probs = {qid: 0.0 for qid in w3.QUESTION_IDS}
    probs["ocr_omission_present"] = 0.9
    probs["critical_region_present"] = 0.99
    probs["compile_blocker_present"] = 0.99
    out = w3.triage(probs, policy, has_native_text=True)
    assert out["recommended"] == "escalate_review"
    assert out["critical_region_signal"] is True
    assert out["compile_blocker_signal"] is True
    # C09/C10 alone never escalate.
    probs2 = {qid: 0.0 for qid in w3.QUESTION_IDS}
    probs2["critical_region_present"] = 0.99
    probs2["compile_blocker_present"] = 0.99
    assert w3.triage(probs2, policy, has_native_text=True)["recommended"] == "accept"
    # C07 NOT_EVALUATED without native text.
    probs3 = {qid: 0.0 for qid in w3.QUESTION_IDS}
    probs3["native_ocr_conflict_material"] = 0.99
    out3 = w3.triage(probs3, policy, has_native_text=False)
    assert out3["points"]["C07"]["state"] == "NOT_EVALUATED"
    assert out3["recommended"] == "accept"


def test_signal_only_points_is_c09_c10_and_old_name_gone():
    # C09/C10 only emit signals; this is NOT the K3 mode-ceiling set.
    assert w3.SIGNAL_ONLY_POINTS == frozenset({"C09", "C10"})
    assert not hasattr(w3, "RECORD_ONLY_POINTS")


def test_no_context_refused_and_no_call():
    calls = []
    page = _page(
        regions=[{"bbox1000": [0, 0, 1000, 900], "text": "x", "source": "mistral"}]
    )
    receipts = w3.evaluate_postocr(
        [page], context_issued=False, caller=lambda p: calls.append(p) or (200, {})
    )
    assert calls == []
    assert receipts[0]["state"] == "REFUSED"
    assert receipts[0]["executed"] == "champion"


def test_clear_failure_recorded_without_call():
    calls = []
    page = _page(regions=[], native_text="")
    receipts = w3.evaluate_postocr(
        [page], context_issued=True, caller=lambda p: calls.append(p) or (200, {})
    )
    assert calls == []
    assert receipts[0]["state"] == "DETERMINISTIC_CLEAR_FAILURE"
    assert receipts[0]["recommended"] == "escalate_review"
    assert receipts[0]["executed"] == "champion"


def test_scored_record_only_and_payload_has_no_sentinel():
    seen = {}

    def caller(payload):
        seen.update(payload)
        return 200, _answers([{"numeric_sign_mismatch": 0.9}])

    page = _page(
        regions=[
            {
                "bbox1000": [0, 0, 1000, 900],
                "text": "SENTINEL_SECRET_TEXT 42",
                "source": "mistral",
                "confidence": 0.9,
            }
        ],
        native_text="SENTINEL_SECRET_TEXT 42",
    )
    receipts = w3.evaluate_postocr([page], context_issued=True, caller=caller)
    assert receipts[0]["state"] == "SCORED"
    assert receipts[0]["recommended"] == "escalate_review"
    assert receipts[0]["executed"] == "champion"
    assert receipts[0]["selectionReason"] == "mistral_full"
    assert "SENTINEL" not in json.dumps(seen)
    assert "SENTINEL" not in json.dumps(receipts)


def test_unsure_reasked_once_then_escalates():
    calls = []

    def caller(payload):
        calls.append(payload)
        # p=0.45 with threshold 0.5 / band 0.1 => UNSURE both times.
        return 200, _answers([{"ocr_omission_present": 0.45}])

    page = _page(
        regions=[{"bbox1000": [0, 0, 1000, 900], "text": "x", "source": "mistral"}]
    )
    receipts = w3.evaluate_postocr([page], context_issued=True, caller=caller)
    assert len(calls) == 2
    assert receipts[0]["reasked"] is True
    assert receipts[0]["recommended"] == "escalate_review"
    assert receipts[0]["executed"] == "champion"


def test_http_failure_keeps_champion():
    page = _page(
        regions=[{"bbox1000": [0, 0, 1000, 900], "text": "x", "source": "mistral"}]
    )
    receipts = w3.evaluate_postocr(
        [page], context_issued=True, caller=lambda p: (503, None)
    )
    assert receipts[0]["state"] == "REFUSED"
    assert receipts[0]["refusalCode"] == "W3_HTTP_503"
    assert receipts[0]["executed"] == "champion"
    assert receipts[0]["recommended"] == "escalate_review"


# --- K5 review MAJOR fixes: failure paths first ---


def _mistral_page(**over):
    return _page(
        regions=[{"bbox1000": [0, 0, 1000, 900], "text": "x", "source": "mistral"}],
        **over,
    )


@pytest.mark.parametrize(
    "bad_page",
    [
        _page(regions=[{"bbox1000": [0, 0, 1000, 900], "text": "\ud800"}]),
        _page(regions=None),
        None,
    ],
    ids=["lone_surrogate", "regions_none", "page_not_dict"],
)
def test_check_that_raises_is_error_outcome_not_no_regions(bad_page):
    calls = []

    def caller(payload):
        calls.append(payload)
        return 200, _answers([{}])

    receipts = w3.evaluate_postocr([bad_page], context_issued=True, caller=caller)
    receipt = receipts[0]
    assert calls == []  # an unchecked page is never sent
    assert receipt["state"] == "REFUSED"
    assert receipt["refusalCode"].startswith("W3_CHECK_ERROR:")
    assert receipt["refusalCode"] != "NO_REGIONS"
    assert receipt["selectionReason"] == "check_error"
    assert receipt["features"] is None  # no invented numbers
    assert receipt["regionTextSha256"] is None
    assert receipt["recommended"] == "escalate_review"
    assert receipt["executed"] == "champion"


def test_check_error_is_distinct_from_genuine_no_regions():
    receipts = w3.evaluate_postocr(
        [_page(regions=[], native_text=""), _page(regions=None)],
        context_issued=False,
        caller=None,
    )
    assert receipts[0]["state"] == "DETERMINISTIC_CLEAR_FAILURE"
    assert receipts[0]["refusalCode"] == "NO_REGIONS"
    assert receipts[0]["features"]["region_count"] == 0
    assert receipts[1]["state"] == "REFUSED"
    assert receipts[1]["refusalCode"].startswith("W3_CHECK_ERROR:")
    assert receipts[1]["features"] is None


def test_check_error_page_does_not_block_other_pages():
    receipts = w3.evaluate_postocr(
        [_page(regions=None), _mistral_page()],
        context_issued=True,
        caller=lambda p: (200, _answers([{}])),
    )
    assert receipts[0]["refusalCode"].startswith("W3_CHECK_ERROR:")
    assert receipts[1]["state"] == "SCORED"
    assert receipts[1]["recommended"] == "accept"


def test_select_pages_check_error_not_selected_and_no_audit_draw():
    err = {"error": "TypeError", "features": None,
           "region_text_sha256": None, "has_native_text": False}
    clean = w3.deterministic_checks(_page())
    reasons = w3.select_pages(
        [err] + [clean] * 50, w3.Policy(), seed=1, random_audit_rate=1.0
    )
    assert reasons[0] == "check_error"
    assert all(r == "random_audit" for r in reasons[1:])


# A body that passes the model and token-floor checks, so only the answers are at fault.
CONTRACT = {"model": "sionic-ai/jev-omni", "usage": {"input_tokens": 400}}


def test_empty_200_is_incomplete_not_scored_accept():
    receipts = w3.evaluate_postocr(
        [_mistral_page()], context_issued=True, caller=lambda p: (200, dict(CONTRACT))
    )
    receipt = receipts[0]
    assert receipt["state"] == "REFUSED"
    assert receipt["refusalCode"] == "W3_ANSWER_OUT_OF_CONTRACT"
    assert receipt["recommended"] != "accept"
    assert receipt["executed"] == "champion"
    assert receipt["reasked"] is False  # incomplete is final, no extra spend


@pytest.mark.parametrize(
    "body",
    [
        {"answers": {}},
        {"answers": "not-a-dict"},
        {"answers": {"p0__ocr_omission_present": {"probabilities": {"yes": 0.1, "no": 0.9}}}},
        {"answers": {"p0__ocr_omission_present": {"probabilities": {"yes": "x"}}}},
    ],
    ids=["empty_answers", "answers_not_dict", "one_of_ten", "invalid_probability"],
)
def test_partial_200_is_incomplete_not_scored_accept(body):
    calls = []

    def caller(payload):
        calls.append(payload)
        return 200, {**CONTRACT, **body}

    receipts = w3.evaluate_postocr([_mistral_page()], context_issued=True, caller=caller)
    receipt = receipts[0]
    assert len(calls) == 1
    assert receipt["state"] == "REFUSED"
    assert receipt["refusalCode"] == "W3_ANSWER_OUT_OF_CONTRACT"
    assert receipt["recommended"] != "accept"


def test_partial_200_keeps_specific_escalation_when_present():
    answers = _answers([{"numeric_sign_mismatch": 0.9}])
    del answers["answers"]["p0__citation_region_mismatch"]
    receipts = w3.evaluate_postocr(
        [_mistral_page()], context_issued=True, caller=lambda p: (200, answers)
    )
    assert receipts[0]["state"] == "REFUSED"
    assert receipts[0]["refusalCode"] == "W3_ANSWER_OUT_OF_CONTRACT"
    assert receipts[0]["recommended"] == "escalate_review"
    assert receipts[0]["points"]["C06"]["state"] == "NO_ANSWER"


def test_incomplete_page_in_batch_does_not_taint_complete_page():
    answers = _answers([{}, {}])
    del answers["answers"]["p1__reading_order_mismatch"]
    receipts = w3.evaluate_postocr(
        [_mistral_page(), _mistral_page()],
        context_issued=True,
        caller=lambda p: (200, answers),
    )
    assert receipts[0]["state"] == "SCORED"
    assert receipts[0]["recommended"] == "accept"
    assert receipts[1]["state"] == "REFUSED"
    assert receipts[1]["refusalCode"] == "W3_ANSWER_OUT_OF_CONTRACT"


@pytest.mark.parametrize(
    "bad_image",
    [5, "str", None, 1.5, [b"x"], bytearray(_png()), memoryview(_png())],
)
def test_wrongly_typed_image_is_refused_receipt_not_exception(bad_image):
    calls = []
    receipts = w3.evaluate_postocr(
        [_mistral_page(image_png=bad_image)],
        context_issued=True,
        caller=lambda p: calls.append(p) or (200, _answers([{}])),
    )
    assert calls == []
    assert receipts[0]["state"] == "REFUSED"
    assert receipts[0]["refusalCode"] == "IMAGE_NOT_BYTES"
    assert receipts[0]["executed"] == "champion"


def test_build_payload_wrong_image_type_is_value_error():
    check = w3.deterministic_checks(_page())
    for bad in (5, "str", None):
        with pytest.raises(ValueError, match="IMAGE_NOT_BYTES"):
            w3.build_payload([{"image_png": bad, "features": check["features"]}])


def test_genuine_complete_success_still_scored():
    receipts = w3.evaluate_postocr(
        [_mistral_page()],
        context_issued=True,
        caller=lambda p: (200, _answers([{}])),
    )
    assert receipts[0]["state"] == "SCORED"
    assert receipts[0]["refusalCode"] is None
    assert receipts[0]["recommended"] == "accept"
    assert receipts[0]["inputTokens"] == 1234
    assert all(
        p["state"] in ("CLEAR", "NOT_EVALUATED") for p in receipts[0]["points"].values()
    )
