"""J03 wiring: default off, no ungated path, one receipt per page, one gateway row per call."""

import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))
import jev_postocr as p  # noqa: E402
import jev_postocr_shadow as s  # noqa: E402
from test_jev_postocr_failup import PNG  # noqa: E402

PAGES = [{"page_index0": 0, "champion_route": "raster", "image_png": PNG, "image_sha256": "x",
          "private": False, "sensitive": False},
         {"page_index0": 1, "champion_route": "none", "image_png": None, "image_sha256": None}]
REGIONS = [{"pageIndex0": 0, "regionId": "ocr-p0001-l00001", "bbox1000": [0, 0, 1000, 500], "text": "SECRET-WORD",
            "confidence": 0.9}]
CORE8 = [{"state": "SCORED"}, {"state": "HOLD_INADMISSIBLE"}]
CONTEXT = {"mode": "shadow", "capReservationId": "res-1", "maxPages": 2, "postocrMaxCalls": 2}


def _env(tmp_path, **over):
    env = {s.ENV_FLAG: "true", s.ENV_GATEWAY: "true", s.ENV_LEDGER: str(tmp_path / "r.jsonl"),
           s.ENV_GATEWAY_LEDGER: str(tmp_path / "g.jsonl"), "TAVONEL_JEV_OPENGATEWAY_API_KEY": "fake",
           "TAVONEL_JEV_OPENGATEWAY_BASE_URL": "https://example.invalid"}
    env.update(over)
    return env


def _post(sent):
    def post(payload, **_kwargs):
        sent.append(payload)
        answers = {f"p0__{q}": {"probabilities": {"yes": 0.01}} for q in p.QUESTION_IDS}
        return 200, {"model": payload["model"], "answers": answers, "usage": {"input_tokens": 400}}, 1

    return post


def _rows(path):
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()]


@pytest.mark.parametrize("missing", [s.ENV_FLAG, s.ENV_GATEWAY, s.ENV_LEDGER, s.ENV_GATEWAY_LEDGER])
def test_default_off_and_no_ungated_path(tmp_path, missing):
    sent = []
    env = _env(tmp_path)
    del env[missing]
    assert not s.schedule(PAGES, REGIONS, CONTEXT, CORE8, env=env, start=lambda f: f(), post=_post(sent))
    assert not sent and not list(tmp_path.iterdir())


def test_one_receipt_per_page_and_one_row_per_call(tmp_path):
    sent = []
    assert s.schedule(PAGES, REGIONS, CONTEXT, CORE8, env=_env(tmp_path), start=lambda f: f(), post=_post(sent))
    receipts = _rows(tmp_path / "r.jsonl")
    assert sorted(r["pageIndex"] for r in receipts) == [0, 1]
    assert all(r["executed"] == "champion" for r in receipts)
    calls = [r for r in _rows(tmp_path / "g.jsonl") if "callOutcome" in r]
    assert len(calls) == len(sent) == 1
    assert calls[0]["placement"] == s.PLACEMENT and calls[0]["spendMicroUsd"] > 0
    ledgers = (tmp_path / "r.jsonl").read_text() + (tmp_path / "g.jsonl").read_text()
    assert "SECRET-WORD" not in ledgers and "SECRET-WORD" not in json.dumps(sent)


def test_audit_seed_follows_the_document(tmp_path):
    seeds = []
    for sha in ("x", "y", "x"):
        pages = [{**PAGES[0], "image_sha256": sha}]
        s.schedule(pages, REGIONS, CONTEXT, CORE8[:1], env=_env(tmp_path), start=lambda f: f(), post=_post([]))
        seeds.append([r for r in _rows(tmp_path / "r.jsonl")][-1]["auditSeed"])
    assert seeds[0] == seeds[2] != seeds[1]


def test_unconfigured_gate_sends_nothing_and_fails_up(tmp_path):
    sent = []
    env = _env(tmp_path, TAVONEL_JEV_OPENGATEWAY_API_KEY="")
    assert s.schedule(PAGES, REGIONS, CONTEXT, CORE8, env=env, start=lambda f: f(), post=_post(sent))
    assert not sent
    assert {r["recommended"] for r in _rows(tmp_path / "r.jsonl")} == {"escalate_review"}


@pytest.mark.parametrize("key", ["private", "sensitive"])
@pytest.mark.parametrize("value", [None, True, "false", 0, "absent"])
def test_privacy_not_exactly_false_is_never_sent(tmp_path, key, value):
    sent = []
    page = {**PAGES[0], key: value}
    if value == "absent":
        del page[key]
    assert s.schedule([page], REGIONS, CONTEXT, CORE8[:1], env=_env(tmp_path), start=lambda f: f(), post=_post(sent))
    [receipt] = _rows(tmp_path / "r.jsonl")
    assert not sent and receipt["refusalCode"] == "W3_PRIVACY_REFUSED"


@pytest.mark.parametrize("allowance", [None, 0, True, "2"])
def test_no_reserved_calls_means_no_call(tmp_path, allowance):
    sent = []
    context = {**CONTEXT, "postocrMaxCalls": allowance}
    assert s.schedule(PAGES, REGIONS, context, CORE8, env=_env(tmp_path), start=lambda f: f(), post=_post(sent))
    codes = [r["refusalCode"] for r in _rows(tmp_path / "r.jsonl") if r["pageIndex"] == 0]
    assert not sent and codes == ["W3_CAP_NOT_RESERVED"]
    [summary] = _rows(tmp_path / "g.jsonl")
    assert summary["extraCalls"] == 0 and summary["capReservationCoversExtraCalls"] is False


def test_calls_stop_at_the_reserved_count(tmp_path):
    sent = []
    pages = [{**PAGES[0], "page_index0": i} for i in range(7)]  # two batches, one reserved
    regions = [{**REGIONS[0], "pageIndex0": i} for i in range(7)]

    def post(payload, **_kwargs):
        sent.append(payload)
        answers = {f"p{i}__{q}": {"probabilities": {"yes": 0.01}} for i in range(6) for q in p.QUESTION_IDS}
        return 200, {"model": payload["model"], "answers": answers, "usage": {"input_tokens": 2400}}, 1

    context = {**CONTEXT, "postocrMaxCalls": 1}
    s.schedule(pages, regions, context, [{"state": "SCORED"}] * 7, env=_env(tmp_path), start=lambda f: f(), post=post)
    receipts = _rows(tmp_path / "r.jsonl")
    assert len(sent) == 1
    assert [r["refusalCode"] for r in receipts] == [None] * 6 + ["W3_CAP_EXHAUSTED"]
    summary = _rows(tmp_path / "g.jsonl")[-1]
    assert summary["extraCalls"] == 1 and summary["capReservationCoversExtraCalls"] is True
