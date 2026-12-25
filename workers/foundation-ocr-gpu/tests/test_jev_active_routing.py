"""Jev active routing: escalate native pages to OCR, never the reverse, keep native on any failure."""

from __future__ import annotations

from fastapi.testclient import TestClient

import pytest

from test_jev_gate_shadow import (  # sets sys.path and the fixture secret
    post_pdf,
    shadow_context,
    signed_headers,
    tiny_text_pdf,
)

import app as app_module
import jev_gate
from app import app, apply_active_routing

PDF = tiny_text_pdf()


def receipt(index: int = 0, **overrides) -> dict:
    return {
        "pageIndex0": index, "state": "SCORED", "championRoute": "native",
        "recommendedRoute": "ocr", "executedRoute": "native", "reasonCodes": ["GATE_SCORED"],
        **overrides,
    }


def region(index: int, text: str, prefix: str = "native", **extra) -> dict:
    return {"regionId": f"{prefix}-p{index + 1:04d}", "pageIndex0": index, "order": 0, "text": text, **extra}


def fake_raster(monkeypatch, result=None, error: Exception | None = None) -> list:
    calls: list = []

    def raster(document, on_page=None, indexes=None):
        calls.append(tuple(indexes))
        if error:
            raise error
        return [region(indexes[0], "ocr text", "ocr")] if result is None else result

    monkeypatch.setattr(app_module, "raster_regions", raster)
    return calls


ACTIVE = {"mode": "active"}


@pytest.mark.parametrize("context", [None, {"mode": "shadow"}, {"mode": "off"}, {}])
def test_only_an_active_context_executes(monkeypatch, context) -> None:
    calls = fake_raster(monkeypatch)
    regions = [region(0, "native text")]
    item = receipt()
    text, out = apply_active_routing(PDF, "native text", regions, [item], context)
    assert (text, out is regions, calls, item["executedRoute"]) == ("native text", True, [], "native")


def test_native_page_recommended_for_ocr_is_replaced(monkeypatch) -> None:
    calls = fake_raster(monkeypatch)
    item = receipt()
    text, out = apply_active_routing(PDF, "native text", [region(0, "native text")], [item], ACTIVE)
    assert text == "ocr text"
    assert [r["regionId"] for r in out] == ["ocr-p0001"]
    assert calls == [(0,)]
    assert item["executedRoute"] == "raster"
    assert item["reasonCodes"][-1] == "ACTIVE_OCR_APPLIED"


@pytest.mark.parametrize(
    "overrides",
    [
        {"recommendedRoute": "native"},
        {"recommendedRoute": "hold"},
        {"recommendedRoute": "champion"},
        {"championRoute": "raster", "executedRoute": "raster"},
        {"championRoute": "none", "executedRoute": "none"},
        {"state": "OFF_TIMEOUT"},
        {"state": "ERROR_CONTRACT"},
    ],
)
def test_no_other_decision_is_executed(monkeypatch, overrides) -> None:
    calls = fake_raster(monkeypatch)
    item = receipt(**overrides)
    before = dict(item)
    text, _ = apply_active_routing(PDF, "native text", [region(0, "native text")], [item], ACTIVE)
    assert (text, calls, item) == ("native text", [], before)


@pytest.mark.parametrize("kwargs", [{"result": []}, {"error": RuntimeError("cuda")}])
def test_failed_or_empty_ocr_keeps_native(monkeypatch, kwargs) -> None:
    fake_raster(monkeypatch, **kwargs)
    item = receipt()
    regions = [region(0, "native text")]
    text, out = apply_active_routing(PDF, "native text", regions, [item], ACTIVE)
    assert (text, out, item["executedRoute"]) == ("native text", regions, "native")
    assert item["reasonCodes"][-1] == "ACTIVE_OCR_FAILED"


def test_escalation_never_pushes_conflicts_over_the_bound(monkeypatch) -> None:
    fake_raster(monkeypatch, result=[region(0, "x", "ocr", recognitionConflict={})])
    monkeypatch.setattr(app_module, "MAX_RECOGNITION_CONFLICTS", 0)
    item = receipt()
    text, _ = apply_active_routing(PDF, "native text", [region(0, "native text")], [item], ACTIVE)
    assert (text, item["executedRoute"]) == ("native text", "native")


def test_page_bound_and_order_are_kept(monkeypatch) -> None:
    fake_raster(monkeypatch)
    monkeypatch.setattr(app_module, "ACTIVE_MAX_ESCALATED_PAGES", 1)
    items = [receipt(0), receipt(1)]
    text, out = apply_active_routing(PDF, "a\nb", [region(0, "a"), region(1, "b")], items, ACTIVE)
    assert text == "ocr text\nb"
    assert [r["order"] for r in out] == [0, 1]
    assert items[1]["reasonCodes"][-1] == "ACTIVE_OCR_PAGE_BOUND"


@pytest.mark.parametrize("stream", [False, True])
@pytest.mark.parametrize("mode", ["active", "shadow"])
def test_endpoint_executes_only_in_active_mode(monkeypatch, mode, stream) -> None:
    calls = fake_raster(monkeypatch)

    def evaluate(pages, context, **_):
        receipts = [jev_gate._base_receipt(page, context) for page in pages]
        for item in receipts:
            item.update(state="SCORED", recommendedRoute="ocr", reasonCodes=["GATE_SCORED"])
        return receipts

    monkeypatch.setattr(jev_gate, "evaluate_shadow", evaluate)
    headers = signed_headers(PDF, shadow_context(mode=mode))
    if stream:
        headers["accept"] = "application/x-ndjson"
    response = post_pdf(TestClient(app), PDF, headers)
    assert response.status_code == 200
    import json

    body = json.loads(response.text.strip().splitlines()[-1])
    [item] = body["gateReceipts"]
    assert item["mode"] == mode
    if mode == "active":
        assert calls == [(0,)]
        assert body["text"] == "ocr text"
        assert (item["championRoute"], item["executedRoute"]) == ("native", "raster")
        assert item["authority"] == jev_gate.ACTIVE_AUTHORITY
    else:
        assert calls == []
        assert "TAVONEL OCR" in body["text"]
        assert item["executedRoute"] == "native"


def test_health_names_the_modes() -> None:
    assert TestClient(app).get("/health").json()["gateContextModes"] == ["shadow", "active"]


