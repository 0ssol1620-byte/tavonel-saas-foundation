"""A refused W3 page never recommends accept, and a flagged page is never sent."""

import struct
import sys
import zlib
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import jev_postocr as p  # noqa: E402


def _chunk(kind: bytes, data: bytes) -> bytes:
    return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))


PNG = (b"\x89PNG\r\n\x1a\n" + _chunk(b"IHDR", struct.pack(">IIBBBBB", 1, 1, 8, 2, 0, 0, 0))
       + _chunk(b"IDAT", zlib.compress(b"\0\0\0\0")) + _chunk(b"IEND", b""))
PAGE = {"image_png": PNG, "regions": [{"bbox1000": [0, 0, 1000, 500], "text": "a", "confidence": 0.9}]}


def _down(_payload):
    raise OSError


def _ok(answers, **over):
    return {"model": "mistral-small-2603", "answers": answers, "usage": {"input_tokens": 400}, **over}


def _unsure_then_500():
    calls = []

    def caller(_payload):
        calls.append(1)
        if len(calls) > 1:
            return 500, None
        answers = {f"p0__{q}": {"probabilities": {"yes": 0.45}} for q in p.QUESTION_IDS}
        return 200, _ok(answers)

    return caller


@pytest.mark.parametrize("issued,caller", [
    (True, _down), (True, lambda _p: (500, None)), (False, None), (True, _unsure_then_500()),
])
def test_refused_never_accepts(issued, caller):
    [receipt] = p.evaluate_postocr([PAGE], context_issued=issued, caller=caller)
    assert receipt["state"] == "REFUSED"
    assert receipt["recommended"] == "escalate_review"


@pytest.mark.parametrize("flag", ["private", "sensitive", "injection_suspect"])
def test_flagged_page_is_never_sent(flag):
    sent = []
    [receipt] = p.evaluate_postocr([{**PAGE, flag: True}], context_issued=True, caller=sent.append)
    assert not sent
    assert receipt["refusalCode"] == "W3_PRIVACY_REFUSED"
    assert receipt["recommended"] == "escalate_review"


@pytest.mark.parametrize("over,code", [
    ({"model": "mistral-small-2603-next"}, "W3_MODEL_ID_MISMATCH"),
    ({"model": None}, "W3_MODEL_ID_MISMATCH"),
    ({"usage": {"input_tokens": 299}}, "W3_IMAGE_NOT_ATTACHED"),
    ({"usage": {}}, "W3_IMAGE_NOT_ATTACHED"),
])
def test_contract_breach_is_named_and_never_accepts(over, code):
    answers = {f"p0__{q}": {"probabilities": {"yes": 0.01}} for q in p.QUESTION_IDS}
    body = _ok(answers, **over)
    [receipt] = p.evaluate_postocr([PAGE], context_issued=True, caller=lambda _p: (200, body))
    assert (receipt["state"], receipt["refusalCode"]) == ("REFUSED", code)
    assert receipt["recommended"] == "escalate_review"
    assert receipt["servedModelId"] == body["model"]


def test_token_floor_boundary_is_accepted():
    answers = {f"p0__{q}": {"probabilities": {"yes": 0.01}} for q in p.QUESTION_IDS}
    body = _ok(answers, usage={"input_tokens": 300})
    [receipt] = p.evaluate_postocr([PAGE], context_issued=True, caller=lambda _p: (200, body))
    assert (receipt["state"], receipt["recommended"]) == ("SCORED", "accept")
