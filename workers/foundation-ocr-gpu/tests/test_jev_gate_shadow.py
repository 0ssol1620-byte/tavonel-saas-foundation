"""Jev page-gate shadow: champion identity, fail-closed, receipt schema.

All provider calls are mocked; no paid call, no key, no network.
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import io
import json
import os
import secrets
import struct
import sys
import time
from datetime import UTC, datetime
from pathlib import Path

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient
from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
os.environ.setdefault("TAVONEL_OCR_HMAC", "fixture-ocr-hmac-secret-that-is-long-enough-123")

import jev_gate  # noqa: E402
from app import PageGeometryRefusal, app, gate_context_signature, ocr_request_signature  # noqa: E402
from test_app import SCAN, pages_pdf, ready_fake_ocr  # noqa: E402

FIXTURE_SECRET = "fixture-ocr-hmac-secret-that-is-long-enough-123"
CONFIG = {"api_key": "fixture-key", "base_url": "https://apis.opengateway.ai", "timeout_seconds": 5.0}
CONTEXT = {"mode": "shadow", "profile": "CORE-8", "maxPages": 8, "capReservationId": "res-1"}


def tiny_text_pdf(text: str = "TAVONEL OCR") -> bytes:
    stream = f"BT /F1 12 Tf 72 720 Td ({text}) Tj ET".encode("ascii")
    objects = [
        b"1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n",
        b"2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n",
        b"3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj\n",
        b"4 0 obj << /Length %d >> stream\n" % len(stream) + stream + b"\nendstream\nendobj\n",
        b"5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj\n",
    ]
    body = b"%PDF-1.4\n"
    offsets = [0]
    for obj in objects:
        offsets.append(len(body))
        body += obj
    xref_pos = len(body)
    xref = b"xref\n0 6\n0000000000 65535 f \n"
    for offset in offsets[1:]:
        xref += f"{offset:010d} 00000 n \n".encode("ascii")
    trailer = (
        b"trailer << /Size 6 /Root 1 0 R >>\n"
        + f"startxref\n{xref_pos}\n".encode("ascii")
        + b"%%EOF\n"
    )
    return body + xref + trailer


def page_png(with_text_chunk: bool = False) -> bytes:
    buffer = io.BytesIO()
    Image.new("RGB", (64, 80), "white").save(buffer, format="PNG")
    png = buffer.getvalue()
    if not with_text_chunk:
        return png
    payload = b"Title\x00secret-filename.pdf"
    chunk = (
        struct.pack(">I", len(payload))
        + b"tEXt"
        + payload
        + struct.pack(">I", binascii.crc32(b"tEXt" + payload) & 0xFFFFFFFF)
    )
    return png[:-12] + chunk + png[-12:]


def page_meta(index: int = 0, route: str = "native", png: bytes | None = None) -> dict:
    image = page_png() if png is None else png
    return {
        "page_index0": index,
        "champion_route": route,
        "native_char_count": 120,
        "image_png": image,
        "image_sha256": hashlib.sha256(image).hexdigest(),
    }


def answers_for(
    slots: int,
    *,
    verdict: str = "V_CLEAN",
    top1: float = 0.9,
    native_insufficient_p: float = 0.05,
) -> dict:
    rest = (1.0 - top1) / 5
    probabilities = {category: rest for category in jev_gate.CATEGORIES}
    probabilities["OTHER"] = rest
    probabilities[verdict] = top1
    answers = {}
    for slot in range(slots):
        answers[f"p{slot}__visual_category"] = {
            "choice": verdict,
            "probabilities": probabilities,
        }
        answers[f"p{slot}__native_insufficient"] = {
            "probabilities": {
                "yes": native_insufficient_p,
                "no": 1.0 - native_insufficient_p,
            }
        }
        answers[f"p{slot}__readability"] = {
            "choice": "READABLE",
            "probabilities": {"READABLE": 0.95, "PARTIAL": 0.03, "UNREADABLE": 0.01, "UNSURE": 0.01},
        }
        for qid in (
            "has_table",
            "has_meaningful_visual",
            "has_nonprinted_content",
            "complex_reading_order",
            "has_meaningful_content",
        ):
            answers[f"p{slot}__{qid}"] = {"probabilities": {"yes": 0.1, "no": 0.9}}
    return answers


def ok_post(slots: int = 1, tokens: int = 500, **answer_kwargs):
    def post(payload, *, api_key, base_url, timeout_seconds):
        body = {
            "id": "req-fixture",
            "model": jev_gate.GATE_MODEL_ID,
            "usage": {"input_tokens": tokens},
            "answers": answers_for(slots, **answer_kwargs),
        }
        return 200, body, 42

    return post


# --- pins ---------------------------------------------------------------


def test_core8_prompt_hash_pin_recomputes() -> None:
    assert jev_gate.question_set_sha256() == jev_gate.CORE_8_PROMPT_SHA256
    assert len(jev_gate.CORE_8_QUESTIONS) == 8
    assert [q["id"] for q in jev_gate.CORE_8_QUESTIONS] == [
        "visual_category",
        "native_insufficient",
        "readability",
        "has_table",
        "has_meaningful_visual",
        "has_nonprinted_content",
        "complex_reading_order",
        "has_meaningful_content",
    ]


def test_frozen_thresholds_and_pins() -> None:
    assert jev_gate.GATE_MODEL_ID == "sionic-ai/jev-omni"
    assert jev_gate.SURE_TOP1 == 0.60
    assert jev_gate.SURE_MARGIN == 0.20
    assert jev_gate.V_CLEAN_MIN_P == 0.75
    assert jev_gate.CALIBRATED_CONFIG_SHA256.startswith("37504d42")
    assert jev_gate.CALIBRATION == "UNCALIBRATED"
    assert jev_gate.AUTHORITY == "R1_SHADOW"
    # ROUTE-4 composition is unconfirmed; it must not exist here.
    assert not hasattr(jev_gate, "ROUTE_4")


# --- payload allowlist ----------------------------------------------------


def test_payload_carries_no_identifiers() -> None:
    payload = jev_gate.build_decisions_payload([page_meta(0), page_meta(1)])
    assert set(payload) == {"model", "state", "questions", "images", "extra"}
    assert payload["model"] == "sionic-ai/jev-omni"
    assert len(payload["questions"]) == 16
    wire = json.dumps({k: v for k, v in payload.items() if k != "images"})
    for sentinel in ("filename", "tenant", "workspace", "document_id", "res-1"):
        assert sentinel not in wire
    assert payload["state"]["pages"][0]["page_id"] == "p0"
    assert all(
        isinstance(value, (int, float))
        for page in payload["state"]["pages"]
        for key, value in page.items()
        if key != "page_id"
    )


def test_payload_batch_limits() -> None:
    with pytest.raises(ValueError, match="IMAGE_LIMIT"):
        jev_gate.build_decisions_payload([page_meta(i) for i in range(9)])
    payload = jev_gate.build_decisions_payload([page_meta(i) for i in range(8)])
    assert len(payload["questions"]) == 64  # exactly the API ceiling


def test_png_metadata_chunk_refused_before_egress() -> None:
    calls = []
    receipts = jev_gate.evaluate_shadow(
        [page_meta(png=page_png(with_text_chunk=True))],
        CONTEXT,
        config=CONFIG,
        post=lambda *a, **k: calls.append(1),
    )
    assert calls == []
    assert receipts[0]["state"] == "ERROR_CONTRACT"
    assert receipts[0]["reasonCodes"] == ["IMAGE_NOT_METADATA_FREE_PNG"]
    assert receipts[0]["executedRoute"] == "native"


def test_post_decisions_sets_only_allowlisted_headers(monkeypatch) -> None:
    captured = {}

    class FakeResponse:
        status_code = 200

        def json(self):
            return {"model": jev_gate.GATE_MODEL_ID}

    class FakeClient:
        def __init__(self, timeout=None):
            captured["timeout"] = timeout

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

        def post(self, url, headers=None, json=None):
            captured.update(url=url, headers=headers, json=json)
            return FakeResponse()

    monkeypatch.setattr(jev_gate.httpx, "Client", FakeClient)
    status, body, _ = jev_gate.post_decisions(
        {"model": jev_gate.GATE_MODEL_ID},
        api_key="fixture-key",
        base_url="https://apis.opengateway.ai",
        timeout_seconds=5.0,
    )
    assert status == 200
    assert captured["url"].endswith("/v1/decisions")
    assert set(captured["headers"]) == {"Authorization", "Content-Type"}
    assert captured["headers"]["Content-Type"] == "application/json"


# --- judging / recommendation ---------------------------------------------


def test_scored_receipt_schema_and_spend() -> None:
    receipts = jev_gate.evaluate_shadow(
        [page_meta()], CONTEXT, config=CONFIG, post=ok_post(tokens=500)
    )
    receipt = receipts[0]
    assert receipt["state"] == "SCORED"
    assert receipt["verdict"] == "V_CLEAN"
    assert receipt["marginState"] == "SURE"
    assert receipt["recommendedRoute"] == "native"
    assert receipt["executedRoute"] == "native"
    assert receipt["divergence"] is False
    assert receipt["batchInputTokens"] == 500
    assert receipt["batchSpendMicroUsd"] == 7  # ceil(500 * 0.0126)
    assert receipt["capReservationId"] == "res-1"
    assert receipt["promptSha256"] == jev_gate.CORE_8_PROMPT_SHA256
    assert receipt["configSha256"].startswith("37504d42")
    assert receipt["calibration"] == "UNCALIBRATED"
    assert set(receipt) == {
        "schemaVersion", "pageIndex0", "pageNumber1", "mode", "profile",
        "authority", "calibration", "state", "verdict", "marginState",
        "top1", "margin", "probabilities", "answers", "championRoute",
        "recommendedRoute", "executedRoute", "divergence", "reasonCodes",
        "modelId", "servedModelId", "promptSha256",
        "legacyCalibratedPromptSha256", "configSha256", "renderSpec",
        "imageSha256", "capReservationId", "batchIndex", "batchInputTokens",
        "batchSpendMicroUsd", "batchLatencyMs", "providerRequestId",
    }


def test_native_insufficient_diverges_from_native_champion() -> None:
    receipts = jev_gate.evaluate_shadow(
        [page_meta(route="native")],
        CONTEXT,
        config=CONFIG,
        post=ok_post(native_insufficient_p=0.9),
    )
    assert receipts[0]["recommendedRoute"] == "ocr"
    assert receipts[0]["executedRoute"] == "native"  # shadow never executes
    assert receipts[0]["divergence"] is True
    assert "TDIL_NATIVE_INSUFFICIENT" in receipts[0]["reasonCodes"]


def test_unsure_and_v_clean_guard_recommend_champion() -> None:
    # top1 0.70 passes the generic bar but not the V_CLEAN 0.75 guard.
    receipts = jev_gate.evaluate_shadow(
        [page_meta()], CONTEXT, config=CONFIG, post=ok_post(top1=0.70)
    )
    assert receipts[0]["marginState"] == "UNSURE"
    assert receipts[0]["recommendedRoute"] == "champion"
    assert receipts[0]["divergence"] is False


def test_table_dense_over_native_champion_recommends_ocr() -> None:
    receipts = jev_gate.evaluate_shadow(
        [page_meta(route="native")],
        CONTEXT,
        config=CONFIG,
        post=ok_post(verdict="V_TABLE_DENSE"),
    )
    assert receipts[0]["recommendedRoute"] == "ocr"
    assert receipts[0]["divergence"] is True


# --- fail-closed ------------------------------------------------------------


def test_unconfigured_key_keeps_champion_with_reason() -> None:
    receipts = jev_gate.evaluate_shadow(
        [page_meta()],
        CONTEXT,
        config={"api_key": None, "base_url": None, "timeout_seconds": 5.0},
        post=lambda *a, **k: pytest.fail("must not call provider"),
    )
    assert receipts[0]["state"] == "OFF_UNREACHABLE"
    assert receipts[0]["reasonCodes"] == ["W36_GATE_CLIENT_UNCONFIGURED"]
    assert receipts[0]["executedRoute"] == "native"
    assert receipts[0]["batchSpendMicroUsd"] is None


def test_prompt_hash_mismatch_refuses_before_egress(monkeypatch) -> None:
    monkeypatch.setattr(jev_gate, "CORE_8_PROMPT_SHA256", "0" * 64)
    receipts = jev_gate.evaluate_shadow(
        [page_meta()],
        CONTEXT,
        config=CONFIG,
        post=lambda *a, **k: pytest.fail("must not call provider"),
    )
    assert receipts[0]["state"] == "ERROR_CONTRACT"
    assert receipts[0]["reasonCodes"] == ["GATE_PROMPT_SHA256_MISMATCH"]


@pytest.mark.parametrize(
    ("post", "state", "code"),
    [
        (
            lambda *a, **k: (_ for _ in ()).throw(jev_gate.GateCallTimeout()),
            "OFF_TIMEOUT",
            "W36_GATE_TIMEOUT",
        ),
        (
            lambda *a, **k: (_ for _ in ()).throw(jev_gate.GateCallUnreachable()),
            "OFF_UNREACHABLE",
            "W36_GATE_UNREACHABLE",
        ),
        (lambda *a, **k: (429, {"error": "slow down"}, 10), "OFF_UNREACHABLE", "W36_GATE_HTTP_429"),
        (lambda *a, **k: (500, None, 10), "OFF_UNREACHABLE", "W36_GATE_HTTP_500"),
    ],
)
def test_provider_failures_fail_closed(post, state, code) -> None:
    receipts = jev_gate.evaluate_shadow(
        [page_meta(route="raster")], CONTEXT, config=CONFIG, post=post
    )
    assert receipts[0]["state"] == state
    assert receipts[0]["reasonCodes"] == [code]
    assert receipts[0]["executedRoute"] == "raster"
    assert receipts[0]["recommendedRoute"] == "champion"


def test_served_model_mismatch_and_token_floor_are_contract_errors() -> None:
    def wrong_model(payload, **kwargs):
        return 200, {"model": "someone-else/jev", "usage": {"input_tokens": 500},
                     "answers": answers_for(1)}, 10

    receipts = jev_gate.evaluate_shadow(
        [page_meta()], CONTEXT, config=CONFIG, post=wrong_model
    )
    assert receipts[0]["state"] == "ERROR_CONTRACT"
    assert receipts[0]["reasonCodes"] == ["GATE_MODEL_ID_MISMATCH"]
    assert receipts[0]["batchSpendMicroUsd"] is not None  # settle still possible

    receipts = jev_gate.evaluate_shadow(
        [page_meta()], CONTEXT, config=CONFIG, post=ok_post(tokens=120)
    )
    assert receipts[0]["state"] == "ERROR_CONTRACT"
    assert receipts[0]["reasonCodes"] == ["GATE_IMAGE_NOT_ATTACHED"]


def test_out_of_contract_probabilities_are_named() -> None:
    def bad_probs(payload, **kwargs):
        answers = answers_for(1)
        answers["p0__visual_category"]["probabilities"] = {"V_CLEAN": 0.5}
        return 200, {"model": jev_gate.GATE_MODEL_ID,
                     "usage": {"input_tokens": 500}, "answers": answers}, 10

    receipts = jev_gate.evaluate_shadow(
        [page_meta()], CONTEXT, config=CONFIG, post=bad_probs
    )
    assert receipts[0]["state"] == "ERROR_CONTRACT"
    assert receipts[0]["reasonCodes"] == ["GATE_PROBABILITIES_NOT_NORMALISED"]


def test_page_cap_and_missing_image_are_recorded_not_truncated() -> None:
    pages = [page_meta(0), page_meta(1), {**page_meta(2), "image_png": None}]
    receipts = jev_gate.evaluate_shadow(
        pages,
        {**CONTEXT, "maxPages": 2},
        config=CONFIG,
        post=ok_post(slots=2, tokens=1000),
    )
    assert [r["state"] for r in receipts] == ["SCORED", "SCORED", "SKIPPED"]
    assert receipts[2]["reasonCodes"] == ["GATE_PAGE_CAP_REACHED"]

    receipts = jev_gate.evaluate_shadow(
        [{**page_meta(0), "image_png": None}], CONTEXT, config=CONFIG,
        post=lambda *a, **k: pytest.fail("must not call provider"),
    )
    assert receipts[0]["state"] == "HOLD_INADMISSIBLE"
    assert receipts[0]["reasonCodes"] == ["W36_IMAGE_UNAVAILABLE"]


def test_batches_of_eight() -> None:
    calls = []

    def post(payload, **kwargs):
        calls.append(len(payload["images"]))
        return 200, {
            "model": jev_gate.GATE_MODEL_ID,
            "usage": {"input_tokens": 500 * len(payload["images"])},
            "answers": answers_for(len(payload["images"])),
        }, 10

    receipts = jev_gate.evaluate_shadow(
        [page_meta(i) for i in range(10)],
        {**CONTEXT, "maxPages": 10},
        config=CONFIG,
        post=post,
    )
    assert calls == [8, 2]
    assert [r["batchIndex"] for r in receipts] == [0] * 8 + [1] * 2
    assert all(r["state"] == "SCORED" for r in receipts)


# --- endpoint: champion identity -------------------------------------------


def signed_headers(payload: bytes, context: dict | None = None, *, forge: bool = False):
    digest = "sha256:" + hashlib.sha256(payload).hexdigest()
    timestamp = datetime.now(UTC).isoformat()
    request_id = secrets.token_urlsafe(18)
    headers = {
        "x-tavonel-input-sha256": digest,
        "x-tavonel-ocr-timestamp": timestamp,
        "x-tavonel-ocr-request-id": request_id,
        "x-tavonel-ocr-signature": ocr_request_signature(
            FIXTURE_SECRET, timestamp, request_id, digest
        ),
    }
    if context is not None:
        context_b64 = base64.urlsafe_b64encode(
            json.dumps(context).encode()
        ).rstrip(b"=").decode()
        headers["x-tavonel-ocr-gate-context"] = context_b64
        headers["x-tavonel-ocr-gate-signature"] = gate_context_signature(
            "forged-secret-that-is-long-enough-123456" if forge else FIXTURE_SECRET,
            timestamp,
            request_id,
            digest,
            context_b64,
        )
    return headers


def post_pdf(client: TestClient, payload: bytes, headers: dict):
    return client.post(
        "/v1/ocr",
        headers=headers,
        files={"source": ("fixture.pdf", payload, "application/pdf")},
    )


def shadow_context(**overrides) -> dict:
    return {
        "mode": "shadow",
        "profile": "CORE-8",
        "maxPages": 8,
        "capReservationId": "res-1",
        "expiresAt": int(time.time()) + 600,
        **overrides,
    }


def test_no_context_and_mode_off_are_byte_identical() -> None:
    client = TestClient(app)
    payload = tiny_text_pdf()
    plain = post_pdf(client, payload, signed_headers(payload))
    off = post_pdf(
        client, payload, signed_headers(payload, shadow_context(mode="off"))
    )
    assert plain.status_code == off.status_code == 200
    assert plain.content == off.content
    assert "gateReceipts" not in plain.json()


def test_shadow_receipts_leave_champion_fields_identical(monkeypatch) -> None:
    monkeypatch.setenv("TAVONEL_JEV_OPENGATEWAY_API_KEY", "fixture-key")
    monkeypatch.setattr(jev_gate, "post_decisions", ok_post())
    client = TestClient(app)
    payload = tiny_text_pdf()
    plain = post_pdf(client, payload, signed_headers(payload)).json()
    shadow = post_pdf(
        client, payload, signed_headers(payload, shadow_context())
    ).json()
    receipts = shadow.pop("gateReceipts")
    assert shadow == plain  # champion output unchanged, field for field
    assert len(receipts) == 1
    assert receipts[0]["state"] == "SCORED"
    assert receipts[0]["championRoute"] == "native"
    assert receipts[0]["executedRoute"] == "native"


def test_shadow_without_key_reports_unconfigured(monkeypatch) -> None:
    monkeypatch.delenv("TAVONEL_JEV_OPENGATEWAY_API_KEY", raising=False)
    client = TestClient(app)
    payload = tiny_text_pdf()
    plain = post_pdf(client, payload, signed_headers(payload)).json()
    shadow = post_pdf(
        client, payload, signed_headers(payload, shadow_context())
    ).json()
    receipts = shadow.pop("gateReceipts")
    assert shadow == plain
    assert receipts[0]["reasonCodes"] == ["W36_GATE_CLIENT_UNCONFIGURED"]


@pytest.mark.parametrize(
    ("context", "forge", "code"),
    [
        (shadow_context(), True, "GATE_CONTEXT_SIGNATURE_INVALID"),
        (
            shadow_context(expiresAt=int(time.time()) - 10),
            False,
            "GATE_CONTEXT_EXPIRED",
        ),
        (shadow_context(mode="canary"), False, "GATE_MODE_UNSUPPORTED"),
        (shadow_context(profile="ROUTE-4"), False, "GATE_PROFILE_UNSUPPORTED"),
    ],
)
def test_refused_contexts_never_egress_and_keep_champion(
    monkeypatch, context, forge, code
) -> None:
    monkeypatch.setenv("TAVONEL_JEV_OPENGATEWAY_API_KEY", "fixture-key")
    monkeypatch.setattr(
        jev_gate,
        "post_decisions",
        lambda *a, **k: pytest.fail("refused context must not egress"),
    )
    client = TestClient(app)
    payload = tiny_text_pdf()
    plain = post_pdf(client, payload, signed_headers(payload)).json()
    shadow = post_pdf(
        client, payload, signed_headers(payload, context, forge=forge)
    ).json()
    receipts = shadow.pop("gateReceipts")
    assert shadow == plain
    assert receipts[0]["state"] == "HOLD_INADMISSIBLE"
    assert receipts[0]["reasonCodes"] == [code]


# --- a signed gate request skips one page with ambiguous line geometry; nothing else changes ----------
# The reader is faked (no GPU, no network, no provider call): control flow only. Which request may skip a page,
# what the answer says it left out, and that every other request refuses exactly as before.

AMBIGUOUS = "OCR engine geometry match is ambiguous"
REUSED = "OCR engine geometry match is reused"
SKIP_NDJSON = "application/x-ndjson"


def refuse_on_raster_pages(monkeypatch, worker, pages: set[int], detail: str, exc=PageGeometryRefusal) -> None:
    """The n-th raster page (1-based) of every three-page read is refused with `detail`; the others merge for real."""
    real = worker.merge_korean_lines
    seen: list[int] = []

    def merge(general, korean):
        seen.append(len(seen) + 1)
        if (seen[-1] - 1) % 3 + 1 in pages:
            raise exc(422, detail)
        return real(general, korean)

    monkeypatch.setattr(worker, "merge_korean_lines", merge)


def fake_provider(payload, *, api_key, base_url, timeout_seconds):
    pages = len(payload["images"])
    body = {
        "model": jev_gate.GATE_MODEL_ID,
        "usage": {"input_tokens": 500 * pages},
        "answers": answers_for(pages),
    }
    return 200, body, 10


@pytest.fixture
def worker(monkeypatch):
    worker, _ = ready_fake_ocr(monkeypatch, SCAN)
    monkeypatch.setattr(worker, "OCR_GATE_PAGE_SKIP_ENABLED", True)
    monkeypatch.setenv("TAVONEL_JEV_OPENGATEWAY_API_KEY", "fixture-key")
    monkeypatch.setattr(jev_gate, "post_decisions", fake_provider)
    return worker


def three_scans() -> bytes:
    return pages_pdf(None, None, None)


def stream(client: TestClient, payload: bytes, headers: dict) -> list[dict]:
    response = client.post(
        "/v1/ocr",
        headers={**headers, "accept": SKIP_NDJSON},
        files={"source": ("fixture.pdf", payload, "application/pdf")},
    )
    assert response.status_code == 200
    return [json.loads(line) for line in response.text.splitlines() if line.strip()]


def test_gate_request_skips_only_the_ambiguous_page(monkeypatch, worker) -> None:
    refuse_on_raster_pages(monkeypatch, worker, {2}, AMBIGUOUS)
    payload = three_scans()
    response = post_pdf(TestClient(app), payload, signed_headers(payload, shadow_context()))
    assert response.status_code == 200
    body = response.json()
    assert body["gatePartial"] is True
    assert body["gateSkippedPages"] == [1]
    assert body["schemaVersion"] == "tavonel.ocr_result.v2"  # the schema string is not changed
    assert [r["pageIndex0"] for r in body["regions"]] == [0, 2]  # nothing invented for page 2
    assert [r["order"] for r in body["regions"]] == [0, 1]
    assert [r["pageIndex0"] for r in body["gateReceipts"]] == [0, 2]  # no receipt for the skipped page
    assert {r["state"] for r in body["gateReceipts"]} == {"SCORED"}


def test_stream_carries_the_same_partial_answer(monkeypatch, worker) -> None:
    refuse_on_raster_pages(monkeypatch, worker, {1}, AMBIGUOUS)
    payload = three_scans()
    lines = stream(TestClient(app), payload, signed_headers(payload, shadow_context()))
    assert "type" not in lines[-1]  # the result line, not a refusal
    assert lines[-1]["gateSkippedPages"] == [0]
    assert lines[-1]["gatePartial"] is True
    assert [r["pageIndex0"] for r in lines[-1]["gateReceipts"]] == [1, 2]


def test_complete_gate_read_carries_no_partial_marker(worker) -> None:
    payload = three_scans()
    body = post_pdf(TestClient(app), payload, signed_headers(payload, shadow_context())).json()
    assert "gatePartial" not in body and "gateSkippedPages" not in body


@pytest.mark.parametrize("detail", [AMBIGUOUS, REUSED])
def test_without_a_gate_context_the_refusal_is_unchanged(monkeypatch, worker, detail) -> None:
    refuse_on_raster_pages(monkeypatch, worker, {2}, detail)
    payload = three_scans()
    client = TestClient(app)
    buffered = post_pdf(client, payload, signed_headers(payload))
    assert buffered.status_code == 422
    assert buffered.json() == {"detail": detail}
    refused = stream(client, payload, signed_headers(payload))[-1]
    assert refused == {
        "schemaVersion": "tavonel.ocr_progress.v1", "type": "refused", "status": 422, "detail": detail,
    }


@pytest.mark.parametrize("detail", [AMBIGUOUS, REUSED])
def test_reused_behaves_like_ambiguous_under_a_gate_context(monkeypatch, worker, detail) -> None:
    refuse_on_raster_pages(monkeypatch, worker, {3}, detail)
    payload = three_scans()
    body = post_pdf(TestClient(app), payload, signed_headers(payload, shadow_context())).json()
    assert body["gateSkippedPages"] == [2]


def test_all_pages_skipped_is_refused_as_before(monkeypatch, worker) -> None:
    refuse_on_raster_pages(monkeypatch, worker, {1, 2, 3}, AMBIGUOUS)
    payload = three_scans()
    client = TestClient(app)
    response = post_pdf(client, payload, signed_headers(payload, shadow_context()))
    assert response.status_code == 422
    assert response.json() == {"detail": AMBIGUOUS}
    refused = stream(client, payload, signed_headers(payload, shadow_context()))[-1]
    assert (refused["type"], refused["status"], refused["detail"]) == ("refused", 422, AMBIGUOUS)


def test_a_forged_gate_signature_is_no_gate_context(monkeypatch, worker) -> None:
    refuse_on_raster_pages(monkeypatch, worker, {2}, AMBIGUOUS)
    payload = three_scans()
    response = post_pdf(TestClient(app), payload, signed_headers(payload, shadow_context(), forge=True))
    assert response.status_code == 422
    assert response.json() == {"detail": AMBIGUOUS}


def test_an_expired_gate_context_is_no_gate_context(monkeypatch, worker) -> None:
    refuse_on_raster_pages(monkeypatch, worker, {2}, AMBIGUOUS)
    payload = three_scans()
    response = post_pdf(TestClient(app), payload, signed_headers(payload, shadow_context(expiresAt=1)))
    assert response.status_code == 422
    assert response.json() == {"detail": AMBIGUOUS}


def test_a_valid_gate_context_does_not_skip_while_the_switch_is_off(monkeypatch, worker) -> None:
    monkeypatch.setattr(worker, "OCR_GATE_PAGE_SKIP_ENABLED", False)
    refuse_on_raster_pages(monkeypatch, worker, {2}, AMBIGUOUS)
    payload = three_scans()
    response = post_pdf(TestClient(app), payload, signed_headers(payload, shadow_context()))
    assert response.status_code == 422
    assert response.json() == {"detail": AMBIGUOUS}


def test_any_other_refusal_still_refuses_the_whole_document_under_a_gate(monkeypatch, worker) -> None:
    detail = "OCR recognition conflict exceeds candidate bound"
    refuse_on_raster_pages(monkeypatch, worker, {2}, detail, exc=HTTPException)
    payload = three_scans()
    response = post_pdf(TestClient(app), payload, signed_headers(payload, shadow_context()))
    assert response.status_code == 422
    assert response.json() == {"detail": detail}


def test_the_real_merge_raises_a_plain_422_for_ambiguous_geometry(worker) -> None:
    line = {"polygon": [[0, 0], [100, 0], [100, 20], [0, 20]], "text": "x", "confidence": 0.9}
    with pytest.raises(HTTPException) as refused:
        worker.merge_korean_lines([line], [line, dict(line)])
    assert type(refused.value) is PageGeometryRefusal
    assert (refused.value.status_code, refused.value.detail) == (422, AMBIGUOUS)


def test_page_range_requests_never_skip(monkeypatch, worker) -> None:
    monkeypatch.setattr(worker, "OCR_PAGE_RANGES_ENABLED", True)
    refuse_on_raster_pages(monkeypatch, worker, {2}, AMBIGUOUS)
    payload = three_scans()
    headers = {**signed_headers(payload, shadow_context()), "x-tavonel-ocr-page-range": "0-3"}
    response = post_pdf(TestClient(app), payload, headers)
    assert response.status_code == 422
    assert response.json() == {"detail": AMBIGUOUS}


# Recognition-conflict bound: a signed gate request that may skip pages is held to GATE_MAX_RECOGNITION_CONFLICTS,
# every other request to 128. The fake engines disagree on every row, so each row is one conflict.
CONFLICT_DETAIL = "OCR recognition conflict count exceeds bound"
GATE_LOG = "uvicorn.error"


def conflicts_per_page(monkeypatch, worker, rows: int) -> None:
    monkeypatch.setattr(worker, "OCR_CONFLICT_V3_ENABLED", True)
    install = {
        "general": [(f"GENERAL-{row}", 0.9) for row in range(rows)],
        "korean": [(f"KOREAN-{row}", 0.9) for row in range(rows)],
    }
    ready_fake_ocr(monkeypatch, install)  # re-arms the fake engines with the disagreeing rows
    monkeypatch.setattr(worker, "_self_test", {"state": "passed", "detail": None})


def conflicts_worker(monkeypatch, worker, rows: int):
    conflicts_per_page(monkeypatch, worker, rows)
    return worker


def test_gate_request_keeps_every_page_above_the_customer_conflict_bound(monkeypatch, worker) -> None:
    conflicts_worker(monkeypatch, worker, 50)  # 3 pages x 50 = 150 conflicts, above 128
    payload = three_scans()
    body = post_pdf(TestClient(app), payload, signed_headers(payload, shadow_context())).json()
    assert body["recognitionConflictCount"] == 150
    assert [r["pageIndex0"] for r in body["gateReceipts"]] == [0, 1, 2]
    assert "gatePartial" not in body and "gateSkippedPages" not in body


def test_gate_stream_keeps_every_page_above_the_customer_conflict_bound(monkeypatch, worker) -> None:
    conflicts_worker(monkeypatch, worker, 50)
    payload = three_scans()
    last = stream(TestClient(app), payload, signed_headers(payload, shadow_context()))[-1]
    assert last["recognitionConflictCount"] == 150
    assert [r["pageIndex0"] for r in last["gateReceipts"]] == [0, 1, 2]


def test_the_customer_path_still_refuses_above_128_conflicts(monkeypatch, worker) -> None:
    conflicts_worker(monkeypatch, worker, 50)
    payload = three_scans()
    client = TestClient(app)
    for forge in (None, True):  # each request is signed afresh: a repeated request id is a replay
        context = None if forge is None else shadow_context()
        response = post_pdf(client, payload, signed_headers(payload, context, forge=bool(forge)))
        assert response.status_code == 422
        assert response.json() == {"detail": CONFLICT_DETAIL}
        assert stream(client, payload, signed_headers(payload, context, forge=bool(forge)))[-1] == {
            "schemaVersion": "tavonel.ocr_progress.v1", "type": "refused", "status": 422, "detail": CONFLICT_DETAIL,
        }
    monkeypatch.setattr(worker, "OCR_GATE_PAGE_SKIP_ENABLED", False)  # a valid context with the switch off is customer-bound
    response = post_pdf(client, payload, signed_headers(payload, shadow_context()))
    assert (response.status_code, response.json()) == (422, {"detail": CONFLICT_DETAIL})


def test_the_gate_conflict_bound_is_itself_enforced(monkeypatch, worker) -> None:
    assert worker.MAX_RECOGNITION_CONFLICTS == 128
    rows = worker.GATE_MAX_RECOGNITION_CONFLICTS // 3 + 1  # 3 pages x rows > the gate bound
    conflicts_worker(monkeypatch, worker, rows)
    payload = three_scans()
    response = post_pdf(TestClient(app), payload, signed_headers(payload, shadow_context()))
    assert (response.status_code, response.json()) == (422, {"detail": CONFLICT_DETAIL})
    assert stream(TestClient(app), payload, signed_headers(payload, shadow_context()))[-1]["detail"] == CONFLICT_DETAIL


def test_the_gate_diagnostics_line_has_counters_and_no_text(monkeypatch, worker, caplog) -> None:
    conflicts_worker(monkeypatch, worker, 50)
    refuse_on_raster_pages(monkeypatch, worker, {2}, AMBIGUOUS)  # page index 1 skipped; wraps the real merge
    payload = three_scans()
    with caplog.at_level("INFO", logger=GATE_LOG):
        body = post_pdf(TestClient(app), payload, signed_headers(payload, shadow_context())).json()
    assert body["gateSkippedPages"] == [1]
    lines = [r.getMessage() for r in caplog.records if r.name == GATE_LOG and "ocr_gate_read" in r.getMessage()]
    bound = worker.GATE_MAX_RECOGNITION_CONFLICTS
    assert lines == [f"ocr_gate_read pages_read=2 pages_skipped=1 skipped_indexes=[1] conflicts=100 conflict_bound={bound}"]
    assert "GENERAL" not in lines[0] and "KOREAN" not in lines[0] and "sha256" not in lines[0]


def test_all_pages_skipped_is_logged_before_it_is_refused(monkeypatch, worker, caplog) -> None:
    refuse_on_raster_pages(monkeypatch, worker, {1, 2, 3}, AMBIGUOUS)
    payload = three_scans()
    with caplog.at_level("INFO", logger=GATE_LOG):
        response = post_pdf(TestClient(app), payload, signed_headers(payload, shadow_context()))
    assert response.status_code == 422
    assert any("pages_read=0 pages_skipped=3 skipped_indexes=[0, 1, 2]" in r.getMessage() for r in caplog.records)


def test_a_customer_request_logs_nothing(monkeypatch, worker, caplog) -> None:
    conflicts_worker(monkeypatch, worker, 50)
    payload = three_scans()
    with caplog.at_level("INFO", logger=GATE_LOG):
        assert post_pdf(TestClient(app), payload, signed_headers(payload)).status_code == 422
    assert not [r for r in caplog.records if "ocr_gate_read" in r.getMessage()]
