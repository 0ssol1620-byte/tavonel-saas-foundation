"""Decision Gateway wired around the PAGEFLAGS-12 extra call: every extra call books a gateway ledger row, the 32-key
CORE-8 receipt and the OCR body never change, both switches default off. All provider calls are mocked; no paid call,
no key, no network.
"""

from __future__ import annotations

import ast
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
import jev_decision_gateway as gw  # noqa: E402
import jev_gate  # noqa: E402
import jev_pageflags  # noqa: E402
import jev_pageflags_gateway as pfg  # noqa: E402
import jev_pageflags_shadow as shadow  # noqa: E402
from test_jev_gate_shadow import page_meta, post_pdf, shadow_context, signed_headers, tiny_text_pdf  # noqa: E402
from test_jev_pageflags_wiring import Provider, ledger_rows, run_inline  # noqa: E402

SCORED = {"state": "SCORED"}
GW_ENV = {gw.ENV_ENABLED: "true"}


def envs(tmp_path: Path, *, gateway: bool = True) -> dict[str, str]:
    env = {shadow.ENV_FLAG: "true", shadow.ENV_LEDGER: str(tmp_path / "pf.jsonl")}
    if gateway:
        env |= {shadow.ENV_GATEWAY: "true", shadow.ENV_GATEWAY_LEDGER: str(tmp_path / "gw.jsonl")}
    return env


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


def run(tmp_path: Path, *, context=None, pages=None, gateway: bool = True) -> tuple[bool, list[dict], list[dict]]:
    scheduled = shadow.schedule(pages or [page_meta()], context or shadow_context(), [SCORED],
                                env=envs(tmp_path, gateway=gateway), start=run_inline)
    return scheduled, ledger_rows(tmp_path / "pf.jsonl"), ledger_rows(tmp_path / "gw.jsonl")


def call_rows(rows: list[dict]) -> list[dict]:
    return [r for r in rows if r["schemaVersion"] == gw.SCHEMA]


def request_bytes(monkeypatch, env: dict[str, str]) -> bytes:
    for name, value in env.items():
        monkeypatch.setenv(name, value)
    payload = tiny_text_pdf()
    return post_pdf(TestClient(worker_app.app), payload, signed_headers(payload, shadow_context())).content


# --- one row per extra call ---------------------------------------------------------------------------


def test_success_books_one_row_and_a_summary(provider, tmp_path) -> None:
    scheduled, pf, rows = run(tmp_path)
    assert scheduled and provider.calls == ["pageflags"]
    (row,) = call_rows(rows)
    assert (row["state"], row["calls"], row["maxCalls"], row["callOutcome"]) == ("DECIDED", 1, 1, "OK")
    assert row["inputTokens"] == 500 and row["spendMicroUsd"] == 75  # ceil(500 * 0.00000015 * 1e6)
    assert row["capReservationId"] == "res-1" and row["executedRoute"] == row["championRoute"] == "native"
    assert row["placement"] == "PAGEFLAGS-12" and row["batchPageIndexes"] == [0]
    assert pf[0]["state"] == "SCORED"
    summary = rows[-1]
    assert summary["schemaVersion"] == pfg.SUMMARY_SCHEMA and summary["extraCalls"] == 1
    assert summary["extraSpendMicroUsd"] == 75 and summary["capReservationCoversExtraCalls"] is False


def test_provider_error_books_an_attempt_with_zero_spend(monkeypatch, provider, tmp_path) -> None:
    def down(payload, **kwargs):
        raise OSError("network down")

    monkeypatch.setattr(jev_gate, "post_decisions", down)
    _, pf, rows = run(tmp_path)
    (row,) = call_rows(rows)
    assert (row["calls"], row["spendMicroUsd"], row["callOutcome"]) == (1, 0, "PROVIDER_ERROR")
    assert pf[0]["state"] == "OFF_UNREACHABLE"


def test_timeout_books_an_attempt(monkeypatch, provider, tmp_path) -> None:
    def slow(payload, **kwargs):
        raise jev_gate.GateCallTimeout()

    monkeypatch.setattr(jev_gate, "post_decisions", slow)
    _, pf, rows = run(tmp_path)
    (row,) = call_rows(rows)
    assert (row["calls"], row["callOutcome"]) == (1, "TIMEOUT") and pf[0]["state"] == "OFF_TIMEOUT"


def test_http_error_keeps_the_reported_tokens(monkeypatch, provider, tmp_path) -> None:
    monkeypatch.setattr(jev_gate, "post_decisions", lambda payload, **k: (500, {"usage": {"input_tokens": 90}}, 3))
    _, pf, rows = run(tmp_path)
    (row,) = call_rows(rows)
    assert (row["callOutcome"], row["inputTokens"], row["spendMicroUsd"]) == ("HTTP_500", 90, 14)
    assert pf[0]["reasonCodes"] == ["W36_GATE_HTTP_500"]


def test_served_model_drift_is_named_on_the_row(monkeypatch, provider, tmp_path) -> None:
    body = {"id": "r", "model": "someone/else", "usage": {"input_tokens": 500}, "answers": {}}
    monkeypatch.setattr(jev_gate, "post_decisions", lambda payload, **k: (200, body, 3))
    _, _, rows = run(tmp_path)
    assert call_rows(rows)[0]["callOutcome"] == "MODEL_DRIFT"


def test_refused_batch_makes_zero_calls_and_is_named(provider, tmp_path) -> None:
    _, pf, rows = run(tmp_path, context=shadow_context(capReservationId="   "))  # blank id: G0 refuses
    (row,) = call_rows(rows)
    assert provider.calls == []
    assert (row["state"], row["calls"], row["spendMicroUsd"], row["callOutcome"]) == ("REFUSED", 0, 0, "REFUSED")
    assert row["reasonCodes"] == ["G0_NO_CAP_RESERVATION"]
    assert pf[0]["state"] == "HOLD_INADMISSIBLE"
    assert pf[0]["reasonCodes"] == ["GATEWAY_REFUSED", "G0_NO_CAP_RESERVATION"]


def test_kill_switch_off_inside_the_wrapper_is_a_disabled_row(provider) -> None:
    rows: list[dict] = []
    gated = pfg.GatedPost([page_meta()], shadow_context(), {}, rows.append)
    with pytest.raises(pfg.GatewayRefused):
        gated(jev_pageflags.build_payload([page_meta()]))
    assert provider.calls == [] and rows[0]["state"] == "DISABLED" and rows[0]["reasonCodes"] == ["G7_KILL_SWITCH_OFF"]


def test_a_broken_pin_refuses_before_any_byte_leaves(provider) -> None:
    rows: list[dict] = []
    gated = pfg.GatedPost([page_meta()], shadow_context(), GW_ENV, rows.append, pin={})
    with pytest.raises(pfg.GatewayRefused):
        gated(jev_pageflags.build_payload([page_meta()]))
    assert provider.calls == [] and rows[0]["state"] == "REFUSED" and "G1_MODEL_ID" in rows[0]["reasonCodes"]


def test_a_batch_that_matches_no_known_page_is_refused(provider) -> None:
    rows: list[dict] = []
    gated = pfg.GatedPost([], shadow_context(), GW_ENV, rows.append)
    with pytest.raises(pfg.GatewayRefused):
        gated(jev_pageflags.build_payload([page_meta()]))
    assert provider.calls == [] and rows[0]["reasonCodes"] == ["G0_SIZE_UNKNOWN"]


def test_more_calls_than_the_reservation_covers_is_error_overspend(provider) -> None:
    rows: list[dict] = []
    gated = pfg.GatedPost([page_meta()], shadow_context(), GW_ENV, rows.append)
    pages, request = gated._batch(jev_pageflags.build_payload([page_meta()]))
    pre = gw.pre_call(request, GW_ENV)
    decision = gated.book(pre, request, pages, (gw.Usage(100), gw.Usage(100)), "OK")
    assert decision.state == "ERROR_OVERSPEND" and rows[0]["state"] == "ERROR_OVERSPEND"
    assert (rows[0]["calls"], rows[0]["maxCalls"], rows[0]["spendMicroUsd"]) == (2, 1, 30)  # booked, not hidden


def test_a_failed_ledger_write_loses_neither_the_result_nor_the_pageflags_row(provider, tmp_path) -> None:
    env = {**envs(tmp_path), shadow.ENV_GATEWAY_LEDGER: str(tmp_path)}  # a directory: open() fails
    assert shadow.schedule([page_meta()], shadow_context(), [SCORED], env=env, start=run_inline) is True
    assert provider.calls == ["pageflags"]
    assert ledger_rows(tmp_path / "pf.jsonl")[0]["state"] == "SCORED"


# --- switches -----------------------------------------------------------------------------------------


def test_gateway_on_without_its_ledger_path_means_no_run(provider, tmp_path) -> None:
    env = {**envs(tmp_path), shadow.ENV_GATEWAY_LEDGER: " "}
    assert shadow.schedule([page_meta()], shadow_context(), [SCORED], env=env, start=run_inline) is False
    assert provider.calls == [] and not (tmp_path / "pf.jsonl").exists()


def test_gateway_switch_alone_never_enables_pageflags(provider, tmp_path) -> None:
    env = {shadow.ENV_GATEWAY: "true", shadow.ENV_GATEWAY_LEDGER: str(tmp_path / "gw.jsonl")}
    assert shadow.schedule([page_meta()], shadow_context(), [SCORED], env=env, start=run_inline) is False
    assert provider.calls == [] and not (tmp_path / "gw.jsonl").exists()


@pytest.mark.parametrize("flag", ["", "1", "True", "TRUE", "yes", " true", "false"])
def test_only_the_exact_word_true_turns_the_gateway_on(flag, provider, tmp_path) -> None:
    env = {**envs(tmp_path), shadow.ENV_GATEWAY: flag}
    assert shadow.schedule([page_meta()], shadow_context(), [SCORED], env=env, start=run_inline) is True
    assert not (tmp_path / "gw.jsonl").exists() and provider.calls == ["pageflags"]  # legacy path, no gateway file


def test_the_switch_name_is_the_gateways_own() -> None:
    assert shadow.ENV_GATEWAY == gw.ENV_ENABLED


# --- the receipt and the OCR body do not change -------------------------------------------------------


def test_core8_receipt_keeps_its_32_keys_and_the_gateway_off_body_is_byte_identical(monkeypatch, provider, tmp_path) -> None:
    (tmp_path / "a").mkdir()
    (tmp_path / "b").mkdir()
    baseline = request_bytes(monkeypatch, {})
    only_pf = request_bytes(monkeypatch, envs(tmp_path / "a", gateway=False))
    both = request_bytes(monkeypatch, envs(tmp_path / "b"))
    assert baseline == only_pf  # the gateway switch off: the pre-gateway bytes
    # JEVRESP: the gateway on adds exactly gatewayMode + gatewaySummary to the body; everything else is the baseline.
    extra = json.loads(both)
    assert {"gatewayMode", "gatewaySummary"} <= extra.keys()
    del extra["gatewayMode"], extra["gatewaySummary"]
    assert extra == json.loads(baseline)
    (receipt,) = json.loads(both)["gateReceipts"]
    assert len(receipt) == 32 and receipt["profile"] == "CORE-8"
    assert b"gateway" not in baseline.lower() and b"pageflags" not in baseline.lower()
    assert len(call_rows(ledger_rows(tmp_path / "b" / "gw.jsonl"))) == 1


def test_summary_reports_the_extra_cost_next_to_the_core8_cost(monkeypatch, provider, tmp_path) -> None:
    monkeypatch.setenv(shadow.ENV_FLAG, "true")
    monkeypatch.setenv(shadow.ENV_LEDGER, str(tmp_path / "pf.jsonl"))
    monkeypatch.setenv(shadow.ENV_GATEWAY, "true")
    monkeypatch.setenv(shadow.ENV_GATEWAY_LEDGER, str(tmp_path / "gw.jsonl"))
    payload = tiny_text_pdf()
    body = json.loads(post_pdf(TestClient(worker_app.app), payload, signed_headers(payload, shadow_context())).content)
    summary = ledger_rows(tmp_path / "gw.jsonl")[-1]
    assert provider.calls == ["core8", "pageflags"]
    assert summary["core8"] == {"scoredPages": 1, "providerCalls": 1,
                                "spendMicroUsd": body["gateReceipts"][0]["batchSpendMicroUsd"]}
    assert summary["extraCalls"] == 1 and summary["capReservationId"] == "res-1"


def test_the_provider_payload_is_identical_with_and_without_the_gateway(provider, tmp_path) -> None:
    sent: list[str] = []

    def spy(payload, **kwargs):
        sent.append(json.dumps(payload, sort_keys=True))
        return provider(payload, **kwargs)

    for gateway in (False, True):
        scratch = tmp_path / str(gateway)
        scratch.mkdir()
        jev_gate_post = jev_gate.post_decisions
        jev_gate.post_decisions = spy
        try:
            run(scratch, gateway=gateway)
        finally:
            jev_gate.post_decisions = jev_gate_post
    assert len(sent) == 2 and sent[0] == sent[1]


def test_both_switches_off_is_the_pre_gateway_bytes_and_imports_nothing(monkeypatch, provider, tmp_path) -> None:
    monkeypatch.setitem(sys.modules, "jev_pageflags_gateway", None)  # an import would now raise
    monkeypatch.setitem(sys.modules, "jev_decision_gateway", None)
    paths = {shadow.ENV_LEDGER: str(tmp_path / "pf.jsonl"), shadow.ENV_GATEWAY_LEDGER: str(tmp_path / "gw.jsonl")}
    wired = request_bytes(monkeypatch, paths)  # ledger paths alone enable nothing
    with monkeypatch.context() as m:
        m.setattr(worker_app.jev_pageflags_shadow, "schedule", lambda *a, **k: False)
        pre_wiring = request_bytes(monkeypatch, {})
    assert hashlib.sha256(wired).hexdigest() == hashlib.sha256(pre_wiring).hexdigest()
    assert provider.calls == ["core8", "core8"] and not list(tmp_path.iterdir())


def test_pageflags_alone_still_works_without_the_gateway_modules(monkeypatch, provider, tmp_path) -> None:
    monkeypatch.setitem(sys.modules, "jev_pageflags_gateway", None)
    monkeypatch.setitem(sys.modules, "jev_decision_gateway", None)
    scheduled, pf, rows = run(tmp_path, gateway=False)
    assert scheduled and pf[0]["state"] == "SCORED" and rows == []


def test_the_run_is_deterministic(provider, tmp_path) -> None:
    runs = []
    for name in ("one", "two"):
        scratch = tmp_path / name
        scratch.mkdir()
        runs.append(run(scratch)[2])
    assert runs[0] == runs[1] and json.dumps(runs[0]) == json.dumps(runs[1])


def test_schedule_does_not_mutate_its_arguments_with_the_gateway_on(tmp_path) -> None:
    pages, context, receipts = [page_meta()], shadow_context(), [dict(SCORED)]
    snapshot = json.dumps([pages, context, receipts], default=lambda b: b.hex(), sort_keys=True)
    assert shadow.schedule(pages, context, receipts, env=envs(tmp_path), start=lambda fn: None) is True
    assert json.dumps([pages, context, receipts], default=lambda b: b.hex(), sort_keys=True) == snapshot


# --- static ---------------------------------------------------------------------------------------------


@pytest.mark.parametrize("module", ["jev_decision_gateway.py", "jev_pageflags_gateway.py", "jev_pageflags_shadow.py"])
def test_no_network_import(module) -> None:
    tree = ast.parse((ROOT / module).read_text(encoding="utf-8"))
    names = {a.name.split(".")[0] for n in ast.walk(tree) if isinstance(n, ast.Import) for a in n.names}
    names |= {n.module.split(".")[0] for n in ast.walk(tree) if isinstance(n, ast.ImportFrom) and n.module}
    assert not names & {"httpx", "requests", "urllib", "urllib3", "socket", "aiohttp", "http", "ssl"}


def test_the_dockerfile_copies_every_module_the_gateway_path_imports() -> None:
    (copy,) = [ln for ln in (ROOT / "Dockerfile").read_text(encoding="utf-8").splitlines() if ln.startswith("COPY app.py")]
    copied = set(copy.split()[1:-1])
    assert {"jev_decision_gateway.py", "jev_pageflags_gateway.py", "jev_pageflags_shadow.py", "jev_pageflags.py",
            "jev_gate.py"} <= copied
