"""PAGEFLAGS-12 wiring behind the signed Jev shadow context: default off, ledger-only, never touches the OCR answer.

All provider calls are mocked; no paid call, no key, no network.
"""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
os.environ.setdefault("TAVONEL_OCR_HMAC", "fixture-ocr-hmac-secret-that-is-long-enough-123")

import app as worker_app  # noqa: E402
import jev_gate  # noqa: E402
import jev_pageflags  # noqa: E402
import jev_pageflags_shadow as shadow  # noqa: E402
from test_jev_gate_shadow import (  # noqa: E402
    answers_for,
    page_meta,
    post_pdf,
    shadow_context,
    signed_headers,
    tiny_text_pdf,
)

SCORED = {"state": "SCORED"}
ON = {shadow.ENV_FLAG: "true"}


def run_inline(fn) -> None:
    fn()


class Provider:
    """Serves CORE-8 and PAGEFLAGS-12 decisions calls by question set; records which was asked."""

    def __init__(self) -> None:
        self.calls: list[str] = []

    def __call__(self, payload, **kwargs):
        slots = len(payload["images"])
        if any(q.endswith("__has_formula") for q in payload["questions"]):
            self.calls.append("pageflags")
            answers = {
                f"p{s}__{f}": {"probabilities": {"yes": 0.0, "no": 1.0}} for s in range(slots) for f in pf_ids()
            }
        else:
            self.calls.append("core8")
            answers = answers_for(slots)
        body = {"id": "req-fixture", "model": jev_gate.GATE_MODEL_ID,
                "usage": {"input_tokens": 500 * slots}, "answers": answers}
        return 200, body, 42


def pf_ids():
    return jev_pageflags.FLAG_IDS


@pytest.fixture
def provider(monkeypatch):
    fake = Provider()
    monkeypatch.setenv("TAVONEL_JEV_PROVIDER", "mistral")
    monkeypatch.setenv("MISTRAL_API_KEY", "fixture-key")
    monkeypatch.delenv(shadow.ENV_FLAG, raising=False)
    monkeypatch.delenv(shadow.ENV_LEDGER, raising=False)
    monkeypatch.setattr(jev_gate, "post_decisions", fake)
    monkeypatch.setattr(shadow, "_start_daemon", run_inline)
    return fake


def ledger_rows(path: Path) -> list[dict]:
    if not path.exists():
        return []
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()]


def champion_request(monkeypatch, *, noop_schedule: bool) -> bytes:
    """Raw response bytes of a signed shadow request; ``noop_schedule`` stands in for the pre-wiring code."""
    if noop_schedule:
        monkeypatch.setattr(worker_app.jev_pageflags_shadow, "schedule", lambda *a, **k: False)
    payload = tiny_text_pdf()
    return post_pdf(TestClient(worker_app.app), payload, signed_headers(payload, shadow_context())).content


# --- flag off: byte-identical, zero calls, zero files ------------------------------------------------


def test_flag_off_is_byte_identical_with_zero_pageflags_calls(monkeypatch, provider, tmp_path) -> None:
    monkeypatch.setenv(shadow.ENV_LEDGER, str(tmp_path / "ledger.jsonl"))  # a path alone never enables it
    monkeypatch.setattr(jev_pageflags, "evaluate_pageflags", lambda *a, **k: pytest.fail("pageflags ran while off"))
    wired = champion_request(monkeypatch, noop_schedule=False)
    assert provider.calls == ["core8"]
    baseline = champion_request(monkeypatch, noop_schedule=True)
    assert wired == baseline
    assert not (tmp_path / "ledger.jsonl").exists()


@pytest.mark.parametrize("flag", ["", "1", "True", "TRUE", "yes", " true", "false"])
def test_only_the_exact_word_true_enables(flag, tmp_path) -> None:
    started = []
    env = {shadow.ENV_FLAG: flag, shadow.ENV_LEDGER: str(tmp_path / "l.jsonl")}
    assert shadow.schedule([page_meta()], shadow_context(), [SCORED], env=env, start=started.append) is False
    assert started == []


def test_no_ledger_path_means_no_run(tmp_path) -> None:
    started = []
    assert shadow.schedule([page_meta()], shadow_context(), [SCORED], env=ON, start=started.append) is False
    assert started == []


@pytest.mark.parametrize(
    "context",
    [None, {}, {"mode": "off"}, {"mode": "canary", "capReservationId": "r"}, {"mode": "shadow", "capReservationId": None}],
)
def test_without_an_issued_shadow_context_nothing_is_scheduled(context, tmp_path) -> None:
    started = []
    env = {**ON, shadow.ENV_LEDGER: str(tmp_path / "l.jsonl")}
    assert shadow.schedule([page_meta()], context, [SCORED], env=env, start=started.append) is False
    assert started == []


def test_pages_core8_did_not_score_are_never_sent(monkeypatch, provider, tmp_path) -> None:
    ledger = tmp_path / "l.jsonl"
    env = {**ON, shadow.ENV_LEDGER: str(ledger)}
    receipts = [{"state": "SKIPPED"}, {"state": "OFF_UNREACHABLE"}, {"state": "HOLD_INADMISSIBLE"}]
    assert shadow.schedule([page_meta(i) for i in range(3)], shadow_context(), receipts, env=env) is False
    assert provider.calls == [] and not ledger.exists()


# --- flag on: result goes to the ledger only ---------------------------------------------------------


def test_flag_on_records_only_to_the_ledger_and_leaves_the_response_identical(monkeypatch, provider, tmp_path) -> None:
    ledger = tmp_path / "ledger.jsonl"
    monkeypatch.setenv(shadow.ENV_FLAG, "true")
    monkeypatch.setenv(shadow.ENV_LEDGER, str(ledger))
    wired = champion_request(monkeypatch, noop_schedule=False)
    assert provider.calls == ["core8", "pageflags"]
    body = json.loads(wired)
    assert len(body["gateReceipts"]) == 1 and body["gateReceipts"][0]["profile"] == "CORE-8"
    assert "pageflags" not in wired.decode().lower()  # no trace in the OCR body, receipts included
    rows = ledger_rows(ledger)
    assert len(rows) == 1
    assert rows[0]["profile"] == "PAGEFLAGS-12" and rows[0]["state"] == "SCORED"
    assert rows[0]["executedRoute"] == "champion" and rows[0]["calibration"] == "UNCALIBRATED"
    assert rows[0]["capReservationId"] == "res-1"
    provider.calls.clear()
    monkeypatch.delenv(shadow.ENV_FLAG)
    assert champion_request(monkeypatch, noop_schedule=True) == wired  # same bytes as with the wiring removed


def test_schedule_does_not_mutate_its_arguments(tmp_path) -> None:
    pages, context, receipts = [page_meta()], shadow_context(), [dict(SCORED)]
    snapshot = json.dumps([pages, context, receipts], default=lambda b: b.hex(), sort_keys=True)
    env = {**ON, shadow.ENV_LEDGER: str(tmp_path / "l.jsonl")}
    assert shadow.schedule(pages, context, receipts, env=env, start=lambda fn: None) is True
    assert json.dumps([pages, context, receipts], default=lambda b: b.hex(), sort_keys=True) == snapshot


# --- failure never reaches the OCR answer -------------------------------------------------------------


def test_pageflags_crash_is_recorded_and_the_response_is_unchanged(monkeypatch, provider, tmp_path) -> None:
    ledger = tmp_path / "ledger.jsonl"
    monkeypatch.setenv(shadow.ENV_FLAG, "true")
    monkeypatch.setenv(shadow.ENV_LEDGER, str(ledger))
    baseline = champion_request(monkeypatch, noop_schedule=True)
    monkeypatch.undo()  # drop the no-op schedule; re-arm the fakes below
    monkeypatch.setenv("TAVONEL_JEV_PROVIDER", "mistral")
    monkeypatch.setenv("MISTRAL_API_KEY", "fixture-key")
    monkeypatch.setenv(shadow.ENV_FLAG, "true")
    monkeypatch.setenv(shadow.ENV_LEDGER, str(ledger))
    monkeypatch.setattr(jev_gate, "post_decisions", Provider())
    monkeypatch.setattr(shadow, "_start_daemon", run_inline)

    def boom(*args, **kwargs):
        raise RuntimeError("secret-looking message must not be recorded")

    monkeypatch.setattr(jev_pageflags, "evaluate_pageflags", boom)
    assert champion_request(monkeypatch, noop_schedule=False) == baseline
    rows = ledger_rows(ledger)
    assert rows == [{"schemaVersion": "tavonel.jev_pageflags_receipt.v1", "state": "ERROR_WIRING",
                     "reasonCodes": ["RuntimeError"], "executedRoute": "champion"}]
    assert "secret-looking" not in ledger.read_text(encoding="utf-8")


def test_provider_failure_inside_pageflags_is_a_named_receipt_not_an_error(monkeypatch, tmp_path) -> None:
    ledger = tmp_path / "ledger.jsonl"
    monkeypatch.setenv("TAVONEL_JEV_PROVIDER", "mistral")
    monkeypatch.setenv("MISTRAL_API_KEY", "fixture-key")

    def down(payload, **kwargs):
        raise OSError("network down")

    monkeypatch.setattr(jev_gate, "post_decisions", down)
    env = {**ON, shadow.ENV_LEDGER: str(ledger)}
    assert shadow.schedule([page_meta()], shadow_context(), [SCORED], env=env, start=run_inline) is True
    (row,) = ledger_rows(ledger)
    assert row["state"] == "OFF_UNREACHABLE" and row["reasonCodes"] == ["W36_GATE_UNREACHABLE"]
    assert row["recommended"] == "champion" and row["flags"] is None


def test_unwritable_ledger_and_failing_scheduler_are_swallowed(monkeypatch, provider, tmp_path) -> None:
    env = {**ON, shadow.ENV_LEDGER: str(tmp_path)}  # a directory: open() fails
    assert shadow.schedule([page_meta()], shadow_context(), [SCORED], env=env, start=run_inline) is True
    assert provider.calls == ["pageflags"]  # the run happened, its write failed, nothing escaped

    def no_threads(fn):
        raise RuntimeError("can't start new thread")

    assert shadow.schedule([page_meta()], shadow_context(), [SCORED], env=env, start=no_threads) is False


# --- private pages ------------------------------------------------------------------------------------


@pytest.mark.parametrize("marker", ["private", "sensitive"])
def test_private_pages_are_refused_before_any_byte_leaves(marker, monkeypatch, provider, tmp_path) -> None:
    ledger = tmp_path / "ledger.jsonl"
    env = {**ON, shadow.ENV_LEDGER: str(ledger)}
    pages = [page_meta(0), {**page_meta(1), marker: True}]
    assert shadow.schedule(pages, shadow_context(), [SCORED, SCORED], env=env, start=run_inline) is True
    assert provider.calls == ["pageflags"]  # one call, carrying the public page only
    rows = ledger_rows(ledger)
    assert [r["state"] for r in rows] == ["SCORED", "HOLD_INADMISSIBLE"]
    assert rows[1]["reasonCodes"] == ["PAGE_PRIVATE_NOT_ADMITTED"] and rows[1]["flags"] is None


def test_only_private_pages_make_zero_calls(provider, tmp_path) -> None:
    ledger = tmp_path / "ledger.jsonl"
    env = {**ON, shadow.ENV_LEDGER: str(ledger)}
    assert shadow.schedule([{**page_meta(), "private": True}], shadow_context(), [SCORED], env=env, start=run_inline)
    assert provider.calls == []
    assert [r["reasonCodes"] for r in ledger_rows(ledger)] == [["PAGE_PRIVATE_NOT_ADMITTED"]]
