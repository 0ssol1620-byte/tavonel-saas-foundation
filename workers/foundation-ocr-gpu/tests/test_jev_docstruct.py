"""J01 pure module: pin, payload allowlist, strict admission, fail-closed answers. Fake post, no network."""

import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))
import jev_docstruct as d  # noqa: E402
import jev_gate  # noqa: E402
from test_jev_postocr_failup import PNG  # noqa: E402

CONTEXT = {"mode": "shadow", "capReservationId": "res-1", "maxPages": 50}
CONFIG = {"api_key": "fake", "base_url": "https://example.invalid", "timeout_seconds": 5.0}


def _page(index=0, **over):
    page = {"page_index0": index, "champion_route": "raster", "native_char_count": 0, "image_png": PNG,
            "image_sha256": f"sha{index}", "private": False, "sensitive": False, "injection_suspect": False,
            "text": "SECRET-TEXT", "filename": "SECRET-NAME.pdf"}
    page.update(over)
    return page


def _vector(**over):
    probs = {option: 0.0 for option in d.OPTIONS}
    probs.update(over or {"OTHER": 1.0})
    return probs


def _post(sent, vector=None, *, status=200, model=jev_gate.GATE_MODEL_ID, tokens=None, answers=None):
    def post(payload, **_kwargs):
        sent.append(payload)
        count = len(payload["images"])
        body = {"model": model, "usage": {"input_tokens": 400 * count if tokens is None else tokens},
                "answers": answers if answers is not None else {
                    f"p{i}__page_structure": {"probabilities": vector or _vector(TABLE_DOMINANT=0.9, OTHER=0.1)}
                    for i in range(count)}}
        return status, body, 3

    return post


def _run(pages, post, context=CONTEXT):
    return d.evaluate_docstruct(pages, context, config=CONFIG, post=post)


def test_question_set_is_pinned_and_options_match_criteria():
    assert d.question_set_sha256() == d.PROMPT_SHA256
    assert list(d.QUESTION["options"]) == list(d.QUESTION["criteria"])


def test_payload_takes_eight_pages_refuses_nine_and_carries_no_text_or_name():
    payload = d.build_payload([_page(i) for i in range(8)])
    assert len(payload["images"]) == len(payload["questions"]) == 8
    assert "SECRET" not in json.dumps(payload)
    with pytest.raises(ValueError, match="IMAGE_LIMIT_EXCEEDED"):
        d.build_payload([_page(i) for i in range(9)])


def test_nine_pages_become_two_calls():
    sent = []
    receipts = _run([_page(i) for i in range(9)], _post(sent))
    assert [len(p["images"]) for p in sent] == [8, 1]
    assert all(r["state"] == "SCORED" for r in receipts)


@pytest.mark.parametrize("flag", d.ADMISSION_FLAGS)
@pytest.mark.parametrize("value", [True, None, "missing", 0])
def test_only_an_explicit_false_is_admitted(flag, value):
    page = _page()
    if value == "missing":
        del page[flag]
    else:
        page[flag] = value
    sent = []
    receipts = _run([page], _post(sent))
    assert not sent
    assert receipts[0]["state"] == "HOLD_INADMISSIBLE"
    with pytest.raises(ValueError, match="PAGE_NOT_ADMITTED"):
        d.build_payload([page])


def test_null_thresholds_abstain_and_keep_the_vector():
    receipt = _run([_page()], _post([]))[0]
    assert receipt["outcome"] == "ABSTAIN" and receipt["reasonCodes"] == ["G2_THRESHOLD_UNCALIBRATED"]
    assert receipt["probabilities"]["TABLE_DOMINANT"] == 0.9 and receipt["executedRoute"] == "raster"


@pytest.mark.parametrize("answers", [
    {},
    {"p0__page_structure": {"probabilities": {}}},
    {"p0__page_structure": {"probabilities": {"OTHER": 1.4}}},
    {"p0__page_structure": {"probabilities": {"OTHER": True}}},
    {"p0__page_structure": {"probabilities": {"OTHER": 0.5}}},
    {"p0__page_structure": {"probabilities": {"POSTER": 1.0}}},
])
def test_bad_answers_abstain_and_are_never_replaced(answers):
    receipt = _run([_page()], _post([], answers=answers))[0]
    assert receipt["state"] == "ERROR_CONTRACT" and receipt["outcome"] == "ABSTAIN"
    assert receipt["probabilities"] is None


@pytest.mark.parametrize("kwargs", [{"status": 500}, {"model": "other/model"}, {"tokens": 299}])
def test_bad_responses_give_no_judgement(kwargs):
    receipt = _run([_page()], _post([], **kwargs))[0]
    assert receipt["state"] != "SCORED" and receipt["probabilities"] is None and receipt["outcome"] == "ABSTAIN"


def test_timeout_is_not_retried():
    calls = []

    def post(_payload, **_kwargs):
        calls.append(1)
        raise jev_gate.GateCallTimeout("x")

    assert _run([_page()], post)[0]["state"] == "OFF_TIMEOUT" and len(calls) == 1


@pytest.mark.parametrize("context", [None, {"mode": "off"}, {"mode": "shadow"}])
def test_no_context_no_call(context):
    sent = []
    _run([_page()], _post(sent), context=context)
    assert not sent


def test_prompt_drift_and_bad_image_send_nothing(monkeypatch):
    sent = []
    assert _run([_page(image_png=b"not a png")], _post(sent))[0]["reasonCodes"] == ["IMAGE_NOT_METADATA_FREE_PNG"]
    monkeypatch.setattr(d, "PROMPT_SHA256", "0" * 64)
    assert _run([_page()], _post(sent))[0]["reasonCodes"] == ["DOCSTRUCT_PROMPT_SHA256_MISMATCH"]
    assert not sent
