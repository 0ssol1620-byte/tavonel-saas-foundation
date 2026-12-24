"""JEVRESP: the worker puts the Decision Gateway run summary into the OCR response, shadow only, default off.

Gateway switch on: the body gains exactly ``gatewayMode`` ("SHADOW") and ``gatewaySummary`` (counters only, no ledger rows).
Any switch off: the response bytes are the pre-gateway bytes. All provider calls are mocked; no key, no network.
"""

from __future__ import annotations

import hashlib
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
import jev_pageflags_gateway as pfg  # noqa: E402
import jev_pageflags_shadow as shadow  # noqa: E402
from test_jev_gate_shadow import page_meta, post_pdf, shadow_context, signed_headers, tiny_text_pdf  # noqa: E402
from test_jev_gateway_wiring import envs  # noqa: E402
from test_jev_pageflags_wiring import Provider, ledger_rows, run_inline  # noqa: E402

# The exact key set the control plane (nextjs/lib/jev-gate-control-plane.ts parseGatewaySummary) accepts; pinned there too.
SUMMARY_KEYS = sorted([
    "schemaVersion", "placement", "capReservationId", "capReservationCoversExtraCalls", "extraCalls", "extraInputTokens",
    "extraSpendMicroUsd", "extraSpendUnknownRows", "gatewayRows", "refusedBatches", "settleFailures", "core8",
])
CORE8_KEYS = ["providerCalls", "scoredPages", "spendMicroUsd"]
SCORED = {"state": "SCORED"}


@pytest.fixture
def provider(monkeypatch):
    fake = Provider()
    monkeypatch.setenv("TAVONEL_JEV_PROVIDER", "mistral")
    monkeypatch.setenv("MISTRAL_API_KEY", "fixture-key")
    for name in (shadow.ENV_FLAG, shadow.ENV_LEDGER, shadow.ENV_GATEWAY, shadow.ENV_GATEWAY_LEDGER):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setattr(jev_gate, "post_decisions", fake)
    monkeypatch.setattr(shadow, "_start_daemon", run_inline)
    return fake


def response(monkeypatch, env: dict[str, str], *, headers: bool = True, accept: str | None = None):
    for name, value in env.items():
        monkeypatch.setenv(name, value)
    payload = tiny_text_pdf()
    signed = signed_headers(payload, shadow_context() if headers else None)
    if accept:
        signed["accept"] = accept
    return post_pdf(TestClient(worker_app.app), payload, signed)


def schedule(tmp_path: Path, out: dict | None, *, gateway: bool = True, receipts=None, **kwargs) -> bool:
    return shadow.schedule([page_meta()], shadow_context(), receipts or [SCORED], env=envs(tmp_path, gateway=gateway),
                           gateway_out=out, **kwargs)


# --- gateway on: the body carries the mode and the counters ----------------------------------------------


def test_gateway_on_adds_exactly_mode_and_summary(monkeypatch, provider, tmp_path) -> None:
    body = json.loads(response(monkeypatch, envs(tmp_path)).content)
    assert body["gatewayMode"] == "SHADOW"
    assert sorted(body["gatewaySummary"]) == SUMMARY_KEYS
    assert sorted(body["gatewaySummary"]["core8"]) == CORE8_KEYS
    assert body["gatewaySummary"]["schemaVersion"] == pfg.SUMMARY_SCHEMA


def test_the_response_summary_is_the_ledger_summary(monkeypatch, provider, tmp_path) -> None:
    body = json.loads(response(monkeypatch, envs(tmp_path)).content)
    assert body["gatewaySummary"] == ledger_rows(tmp_path / "gw.jsonl")[-1]


def test_the_summary_counts_the_extra_call_next_to_the_core8_cost(monkeypatch, provider, tmp_path) -> None:
    body = json.loads(response(monkeypatch, envs(tmp_path)).content)
    summary = body["gatewaySummary"]
    assert (summary["extraCalls"], summary["extraInputTokens"], summary["extraSpendMicroUsd"]) == (1, 500, 75)
    assert summary["capReservationId"] == "res-1" and summary["capReservationCoversExtraCalls"] is False
    assert summary["core8"]["spendMicroUsd"] == body["gateReceipts"][0]["batchSpendMicroUsd"]


def test_the_summary_is_counters_only(monkeypatch, provider, tmp_path) -> None:
    summary = json.loads(response(monkeypatch, envs(tmp_path)).content)["gatewaySummary"]
    scalars = [v for k, v in summary.items() if k != "core8"]
    assert all(isinstance(v, (str, int, bool)) for v in scalars)  # no list, no per-row object, no cell data
    assert all(isinstance(v, int) for v in summary["core8"].values())
    assert len(json.dumps(summary)) < 600


def test_the_receipt_and_champion_fields_are_untouched_by_the_extra_keys(monkeypatch, provider, tmp_path) -> None:
    baseline = json.loads(response(monkeypatch, {}).content)
    on = json.loads(response(monkeypatch, envs(tmp_path)).content)
    del on["gatewayMode"], on["gatewaySummary"]
    assert on == baseline and len(on["gateReceipts"][0]) == 32


def test_the_ndjson_last_line_carries_the_same_two_keys(monkeypatch, provider, tmp_path) -> None:
    out = response(monkeypatch, envs(tmp_path), accept="application/x-ndjson")
    last = json.loads(out.content.decode().strip().splitlines()[-1])
    assert last["gatewayMode"] == "SHADOW" and sorted(last["gatewaySummary"]) == SUMMARY_KEYS


# --- any switch off: the pre-gateway bytes -----------------------------------------------------------------


def test_every_switch_combination_but_both_on_is_the_pre_gateway_bytes(monkeypatch, provider, tmp_path) -> None:
    with monkeypatch.context() as m:
        m.setattr(worker_app.jev_pageflags_shadow, "schedule", lambda *a, **k: False)
        golden = hashlib.sha256(response(monkeypatch, {}).content).hexdigest()
    pf = {shadow.ENV_FLAG: "true", shadow.ENV_LEDGER: str(tmp_path / "pf.jsonl")}
    gw_only = {shadow.ENV_GATEWAY: "true", shadow.ENV_GATEWAY_LEDGER: str(tmp_path / "gw.jsonl")}
    ledgers = {shadow.ENV_LEDGER: str(tmp_path / "pf.jsonl"), shadow.ENV_GATEWAY_LEDGER: str(tmp_path / "gw.jsonl")}
    for env in ({}, pf, gw_only, ledgers):
        for name in (shadow.ENV_FLAG, shadow.ENV_LEDGER, shadow.ENV_GATEWAY, shadow.ENV_GATEWAY_LEDGER):
            monkeypatch.delenv(name, raising=False)
        assert hashlib.sha256(response(monkeypatch, env).content).hexdigest() == golden


def test_gateway_on_without_its_ledger_path_adds_nothing(monkeypatch, provider, tmp_path) -> None:
    env = {**envs(tmp_path)}
    del env[shadow.ENV_GATEWAY_LEDGER]
    body = json.loads(response(monkeypatch, env).content)
    assert "gatewayMode" not in body and "gatewaySummary" not in body


def test_a_request_without_a_gate_context_has_no_gateway_keys(monkeypatch, provider, tmp_path) -> None:
    body = json.loads(response(monkeypatch, envs(tmp_path), headers=False).content)
    assert "gateReceipts" not in body and "gatewayMode" not in body


@pytest.mark.parametrize("flag", ["", "1", "True", "yes", "false"])
def test_only_the_exact_word_true_adds_the_keys(monkeypatch, provider, tmp_path, flag) -> None:
    env = envs(tmp_path) | {shadow.ENV_GATEWAY: flag}
    assert "gatewayMode" not in json.loads(response(monkeypatch, env).content)


# --- schedule() itself ---------------------------------------------------------------------------------


def test_gateway_off_leaves_gateway_out_empty_and_keeps_the_daemon_path(provider, tmp_path) -> None:
    out: dict = {}
    started: list = []
    assert schedule(tmp_path, out, gateway=False, start=started.append) is True
    assert out == {} and len(started) == 1  # handed to the start seam, not run inline


def test_with_gateway_out_the_daemon_is_never_started(monkeypatch, tmp_path) -> None:
    monkeypatch.setattr(shadow, "_start_daemon", lambda fn: pytest.fail("a daemon was started"))
    assert schedule(tmp_path, {}, gateway=True) is True  # inline: the run is finished before schedule returns


def test_no_gateway_out_keeps_the_daemon_path_even_with_the_gateway_on(provider, tmp_path) -> None:
    started: list = []
    assert schedule(tmp_path, None, start=started.append) is True
    assert len(started) == 1 and not (tmp_path / "gw.jsonl").exists()


def test_the_inline_run_is_finished_before_schedule_returns(provider, tmp_path) -> None:
    out: dict = {}
    assert schedule(tmp_path, out) is True
    assert out["gatewayMode"] == "SHADOW" and provider.calls == ["pageflags"]
    assert out["gatewaySummary"]["extraCalls"] == 1


def test_no_scored_page_means_no_run_and_no_mode(provider, tmp_path) -> None:
    out: dict = {}
    assert schedule(tmp_path, out, receipts=[{"state": "HOLD_INADMISSIBLE"}]) is False
    assert out == {} and provider.calls == []


def test_a_refused_batch_still_reports_a_summary_with_zero_calls(provider, tmp_path) -> None:
    out: dict = {}
    blank = shadow_context(capReservationId="   ")  # G0 refuses a blank reservation id
    assert shadow.schedule([page_meta()], blank, [SCORED], env=envs(tmp_path), gateway_out=out) is True
    summary = out["gatewaySummary"]
    assert out["gatewayMode"] == "SHADOW" and summary["extraCalls"] == 0 and summary["refusedBatches"] == 1
    assert provider.calls == []


def test_a_run_that_fails_after_the_gateway_exists_still_reports_what_was_booked(monkeypatch, provider, tmp_path) -> None:
    def boom(*args, **kwargs):
        raise RuntimeError("private message that must not travel")

    monkeypatch.setattr(jev_pageflags, "evaluate_pageflags", boom)
    out: dict = {}
    assert schedule(tmp_path, out) is True
    assert out["gatewayMode"] == "SHADOW" and out["gatewaySummary"]["extraCalls"] == 0
    assert "private message" not in json.dumps(out)


def test_a_failure_before_the_gateway_exists_reports_nothing(monkeypatch, provider, tmp_path) -> None:
    monkeypatch.setitem(sys.modules, "jev_pageflags_gateway", None)  # the import fails: no call was possible
    out: dict = {}
    assert schedule(tmp_path, out) is True
    assert out == {}


def test_schedule_does_not_mutate_its_inputs_with_gateway_out(provider, tmp_path) -> None:
    pages, context, receipts = [page_meta()], shadow_context(), [dict(SCORED)]
    snapshot = json.dumps([pages, context, receipts], default=lambda b: b.hex(), sort_keys=True)
    shadow.schedule(pages, context, receipts, env=envs(tmp_path), gateway_out={})
    assert json.dumps([pages, context, receipts], default=lambda b: b.hex(), sort_keys=True) == snapshot


# --- with_gate_receipts --------------------------------------------------------------------------------


def test_with_gate_receipts_merges_the_gateway_keys_only_beside_receipts() -> None:
    extra = {"gatewayMode": "SHADOW", "gatewaySummary": {"x": 1}}
    assert worker_app.with_gate_receipts({"a": 1}, [{"r": 1}], extra) == {"a": 1, "gateReceipts": [{"r": 1}], **extra}
    assert worker_app.with_gate_receipts({"a": 1}, None, extra) == {"a": 1}
    assert worker_app.with_gate_receipts({"a": 1}, [{"r": 1}], {}) == {"a": 1, "gateReceipts": [{"r": 1}]}
    assert worker_app.with_gate_receipts({"a": 1}, [{"r": 1}]) == {"a": 1, "gateReceipts": [{"r": 1}]}
