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

import app as app_module  # noqa: E402
import jev_gate  # noqa: E402
from app import PageGeometryRefusal, app, gate_context_signature, ocr_request_signature  # noqa: E402
from test_app import SCAN, pages_pdf, ready_fake_ocr  # noqa: E402

FIXTURE_SECRET = "fixture-ocr-hmac-secret-that-is-long-enough-123"
CONFIG = {"api_key": "fixture-key", "base_url": "https://api.mistral.ai", "timeout_seconds": 5.0}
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
    assert jev_gate.GATE_MODEL_ID == "mistral-small-2603"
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
    assert payload["model"] == "mistral-small-2603"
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
        base_url="https://api.mistral.ai",
        timeout_seconds=5.0,
    )
    assert status == 200
    assert captured["url"] == "https://api.mistral.ai/v1/chat/completions"
    assert set(captured["json"]) == {"model", "temperature", "max_tokens", "messages", "response_format"}
    assert set(captured["headers"]) == {"Authorization", "Content-Type"}
    assert captured["headers"]["Content-Type"] == "application/json"


@pytest.mark.parametrize(
    "env",
    [
        {},
        {"MISTRAL_API_KEY": "fixture-key"},
        {"TAVONEL_JEV_PROVIDER": "opengateway", "MISTRAL_API_KEY": "fixture-key"},
        {"TAVONEL_JEV_PROVIDER": "mistral"},
        {"TAVONEL_JEV_OPENGATEWAY_API_KEY": "stale-key", "TAVONEL_JEV_OPENGATEWAY_BASE_URL": "https://x.invalid"},
    ],
)
def test_provider_is_off_unless_both_switches_are_set(env) -> None:
    config = jev_gate.gate_config_from_env(env)
    assert config["api_key"] is None
    receipts = jev_gate.evaluate_shadow(
        [page_meta()], CONTEXT, config=config, post=lambda *a, **k: pytest.fail("must not egress")
    )
    assert receipts[0]["reasonCodes"] == ["W36_GATE_CLIENT_UNCONFIGURED"]


def test_enabled_config_has_a_fixed_host() -> None:
    config = jev_gate.gate_config_from_env({
        "TAVONEL_JEV_PROVIDER": "mistral",
        "MISTRAL_API_KEY": "fixture-key",
        "TAVONEL_JEV_OPENGATEWAY_BASE_URL": "https://x.invalid",
        "MISTRAL_API_BASE": "https://x.invalid",
    })
    assert config["api_key"] == "fixture-key"
    assert config["base_url"] == "https://api.mistral.ai"


def test_chat_request_carries_the_payload_and_a_strict_schema() -> None:
    payload = jev_gate.build_decisions_payload([page_meta(0), page_meta(1)])
    request = jev_gate.build_chat_request(payload)
    assert request["model"] == "mistral-small-2603"
    content = request["messages"][1]["content"]
    assert [part["image_url"] for part in content if part["type"] == "image_url"] == [
        f"data:image/png;base64,{image}" for image in payload["images"]
    ]
    schema = request["response_format"]["json_schema"]["schema"]
    assert set(schema["required"]) == set(payload["questions"])
    assert schema["properties"]["p0__has_table"]["required"] == ["probability"]
    assert schema["properties"]["p1__visual_category"]["required"] == ["choice", "probabilities"]
    with pytest.raises(ValueError, match="QUESTION_TYPE_UNSUPPORTED"):
        jev_gate.build_chat_request({**payload, "questions": {"q": {"type": "free_text"}}})


@pytest.mark.parametrize(
    ("finish_reason", "content", "answers"),
    [
        ("stop", '{"a": {"probability": 0.5}}', {"a": {"probability": 0.5}}),
        ("length", '{"a": {"probability": 0.5}}', {}),
        ("stop", "not json", {}),
        ("stop", "[1]", {}),
    ],
)
def test_completion_maps_back_or_fails_closed(finish_reason, content, answers) -> None:
    body = jev_gate._decisions_body({
        "id": "cmpl-1",
        "model": jev_gate.GATE_MODEL_ID,
        "usage": {"prompt_tokens": 900, "completion_tokens": 100},
        "choices": [{"finish_reason": finish_reason, "message": {"content": content}}],
    })
    assert body["answers"] == answers
    assert body["usage"] == {"input_tokens": 900, "output_tokens": 100}
    assert jev_gate._spend_micro_usd(900, 100) == 195  # 900 * 0.15 + 100 * 0.6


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
    assert receipt["batchSpendMicroUsd"] == 75  # ceil(500 * 0.15)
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
    monkeypatch.setenv("TAVONEL_JEV_PROVIDER", "mistral")
    monkeypatch.setenv("MISTRAL_API_KEY", "fixture-key")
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
    monkeypatch.delenv("TAVONEL_JEV_PROVIDER", raising=False)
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
    monkeypatch.setenv("TAVONEL_JEV_PROVIDER", "mistral")
    monkeypatch.setenv("MISTRAL_API_KEY", "fixture-key")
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
    monkeypatch.setenv("TAVONEL_JEV_PROVIDER", "mistral")
    monkeypatch.setenv("MISTRAL_API_KEY", "fixture-key")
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


def over_gate_bound_rows(worker) -> int:
    return worker.GATE_MAX_RECOGNITION_CONFLICTS // 3 + 1  # 3 pages x rows > the gate bound


def test_over_the_gate_bound_a_signed_shadow_request_is_answered_and_marked_partial(monkeypatch, worker, caplog) -> None:
    assert worker.MAX_RECOGNITION_CONFLICTS == 128
    rows = over_gate_bound_rows(worker)
    conflicts_worker(monkeypatch, worker, rows)
    payload = three_scans()
    client = TestClient(app)
    with caplog.at_level("INFO", logger=GATE_LOG):
        response = post_pdf(client, payload, signed_headers(payload, shadow_context()))
    assert response.status_code == 200
    body = response.json()
    counters = {"count": 3 * rows, "bound": worker.GATE_MAX_RECOGNITION_CONFLICTS}
    assert counters["count"] > counters["bound"]
    # The marker the worker refuses on the customer OCR path, plus counters only: no text, no hash, no bbox.
    assert body["gatePartial"] is True and body["gateConflictsOverBound"] == counters
    assert "gateSkippedPages" not in body
    assert [r["pageIndex0"] for r in body["gateReceipts"]] == [0, 1, 2]
    lines = [r.getMessage() for r in caplog.records if r.name == GATE_LOG and "ocr_gate_read" in r.getMessage()]
    bound = worker.GATE_MAX_RECOGNITION_CONFLICTS
    assert lines == [
        f"ocr_gate_read pages_read=3 pages_skipped=0 skipped_indexes=[] conflicts={3 * rows} conflict_bound={bound} over_bound=1"
    ]
    last = stream(client, payload, signed_headers(payload, shadow_context()))[-1]
    assert "type" not in last and last["gatePartial"] is True and last["gateConflictsOverBound"] == counters
    assert [r["pageIndex0"] for r in last["gateReceipts"]] == [0, 1, 2]


def test_at_the_gate_bound_the_answer_is_complete_and_unmarked(monkeypatch, worker) -> None:
    conflicts_worker(monkeypatch, worker, worker.GATE_MAX_RECOGNITION_CONFLICTS // 3)  # 85 x 3 = 255 <= 256
    payload = three_scans()
    body = post_pdf(TestClient(app), payload, signed_headers(payload, shadow_context())).json()
    assert "gatePartial" not in body and "gateConflictsOverBound" not in body


def test_over_the_gate_bound_every_request_without_a_valid_gate_is_still_refused(monkeypatch, worker) -> None:
    conflicts_worker(monkeypatch, worker, over_gate_bound_rows(worker))
    payload = three_scans()
    client = TestClient(app)
    # absent context, forged signature, expired context: each is signed afresh (a repeated request id is a replay)
    for headers in (
        lambda: signed_headers(payload),
        lambda: signed_headers(payload, shadow_context(), forge=True),
        lambda: signed_headers(payload, shadow_context(expiresAt=1)),
    ):
        response = post_pdf(client, payload, headers())
        assert (response.status_code, response.json()) == (422, {"detail": CONFLICT_DETAIL})
        assert stream(client, payload, headers())[-1] == {
            "schemaVersion": "tavonel.ocr_progress.v1", "type": "refused", "status": 422, "detail": CONFLICT_DETAIL,
        }
    monkeypatch.setattr(worker, "OCR_GATE_PAGE_SKIP_ENABLED", False)  # a valid context with the switch off is customer-bound
    response = post_pdf(client, payload, signed_headers(payload, shadow_context()))
    assert (response.status_code, response.json()) == (422, {"detail": CONFLICT_DETAIL})


def test_a_page_range_request_keeps_the_bound_whatever_the_gate_says(monkeypatch, worker) -> None:
    monkeypatch.setattr(worker, "OCR_PAGE_RANGES_ENABLED", True)
    conflicts_worker(monkeypatch, worker, over_gate_bound_rows(worker))
    payload = three_scans()
    headers = {**signed_headers(payload, shadow_context()), "x-tavonel-ocr-page-range": "0-3"}
    response = post_pdf(TestClient(app), payload, headers)
    assert (response.status_code, response.json()) == (422, {"detail": CONFLICT_DETAIL})


def test_the_gate_diagnostics_line_has_counters_and_no_text(monkeypatch, worker, caplog) -> None:
    conflicts_worker(monkeypatch, worker, 50)
    refuse_on_raster_pages(monkeypatch, worker, {2}, AMBIGUOUS)  # page index 1 skipped; wraps the real merge
    payload = three_scans()
    with caplog.at_level("INFO", logger=GATE_LOG):
        body = post_pdf(TestClient(app), payload, signed_headers(payload, shadow_context())).json()
    assert body["gateSkippedPages"] == [1]
    lines = [r.getMessage() for r in caplog.records if r.name == GATE_LOG and "ocr_gate_read" in r.getMessage()]
    bound = worker.GATE_MAX_RECOGNITION_CONFLICTS
    assert lines == [f"ocr_gate_read pages_read=2 pages_skipped=1 skipped_indexes=[1] conflicts=100 conflict_bound={bound} over_bound=0"]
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


# --- request body byte budget, page too large, 400 diagnostics and halving -----------------------


def distinct_png(seed: int) -> bytes:
    buffer = io.BytesIO()
    Image.new("RGB", (64 + seed, 80), "white").save(buffer, format="PNG")
    return buffer.getvalue()


def distinct_pages(count: int) -> list[dict]:
    return [page_meta(index, png=distinct_png(index)) for index in range(count)]


def noisy_png(side: int) -> bytes:
    buffer = io.BytesIO()
    Image.frombytes("RGB", (side, side), os.urandom(side * side * 3)).save(buffer, format="PNG")
    return buffer.getvalue()


def wire_bytes(payload: dict) -> int:
    """What httpx 0.28.1 sends for json=payload."""
    return len(json.dumps(payload, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8"))


def recording_post(refuse):
    """A fake provider: records every call; `refuse(payload)` returns an HTTP status to refuse with, or 200."""
    calls: list[dict] = []

    def post(payload, *, api_key, base_url, timeout_seconds):
        count = len(payload["images"])
        calls.append({"pages": count, "images": payload["images"], "bytes": wire_bytes(payload)})
        status = refuse(payload)
        if status != 200:
            return status, {"error": {"message": "SECRET-DOCUMENT-TEXT"}}, 7
        body = {
            "id": f"req-{len(calls)}",
            "model": jev_gate.GATE_MODEL_ID,
            "usage": {"input_tokens": 400 * count},
            "answers": answers_for(count),
        }
        return 200, body, 40 + len(calls)

    return calls, post


def assert_foundation_would_parse(receipts: list[dict]) -> None:
    """parseGateReceipts (nextjs/lib/jev-gate-control-plane.ts): contiguous batch indexes, <= 8 pages, one set of batch fields."""
    batches: dict[int, list[dict]] = {}
    for receipt in receipts:
        if receipt["batchIndex"] is not None:
            batches.setdefault(receipt["batchIndex"], []).append(receipt)
        if receipt["batchSpendMicroUsd"] is not None:
            assert receipt["batchIndex"] is not None and receipt["batchInputTokens"] is not None
            assert receipt["batchLatencyMs"] is not None
        if receipt["batchLatencyMs"] is not None:
            assert receipt["batchIndex"] is not None
    assert sorted(batches) == list(range(len(batches)))
    for batch in batches.values():
        assert len(batch) <= jev_gate.MAX_IMAGES_PER_REQUEST
        for field in ("batchSpendMicroUsd", "batchInputTokens", "batchLatencyMs", "servedModelId", "providerRequestId"):
            assert len({receipt[field] for receipt in batch}) == 1, field


def test_request_body_bytes_is_the_exact_wire_size() -> None:
    for count in (1, 3, jev_gate.MAX_IMAGES_PER_REQUEST):
        pages = distinct_pages(count)
        assert jev_gate.request_body_bytes(pages) == wire_bytes(jev_gate.build_decisions_payload(pages))
    with pytest.raises(ValueError, match="IMAGE_LIMIT"):
        jev_gate.request_body_bytes(distinct_pages(9))


def test_the_body_budget_is_named_below_the_largest_accepted_body() -> None:
    largest_accepted = 40_474_386  # cand-032, 7 pages, all SCORED; the provider's own limit is UNKNOWN
    assert jev_gate.MAX_REQUEST_BODY_BYTES == 36_000_000
    assert jev_gate.MAX_REQUEST_BODY_BYTES < largest_accepted
    assert jev_gate.gate_config_from_env({})["max_body_bytes"] == jev_gate.MAX_REQUEST_BODY_BYTES
    assert jev_gate.gate_config_from_env({"TAVONEL_JEV_MAX_REQUEST_BODY_BYTES": "20000000"})["max_body_bytes"] == 20_000_000
    for bad in ("0", "-5", "abc", "999999", "100000001", "1e9"):
        assert jev_gate.gate_config_from_env({"TAVONEL_JEV_MAX_REQUEST_BODY_BYTES": bad})["max_body_bytes"] == jev_gate.MAX_REQUEST_BODY_BYTES


def test_batches_are_packed_by_body_bytes_as_well_as_by_page_count() -> None:
    pages = distinct_pages(5)
    # PNG sizes differ per page and per zlib build (CI differs from a laptop): size the budget from the larger pair
    # and assert the premise instead of assuming it, so the expected packing [2, 2, 1] holds on any build.
    budget = jev_gate.request_body_bytes(pages[2:4])
    assert jev_gate.request_body_bytes(pages[:2]) <= budget < jev_gate.request_body_bytes(pages[:3])
    assert budget < jev_gate.request_body_bytes(pages[2:5])
    calls, post = recording_post(lambda payload: 200)
    receipts = jev_gate.evaluate_shadow(pages, CONTEXT, config={**CONFIG, "max_body_bytes": budget}, post=post)
    assert [call["pages"] for call in calls] == [2, 2, 1]
    assert all(call["bytes"] <= budget for call in calls)
    assert [r["state"] for r in receipts] == ["SCORED"] * 5
    assert [r["batchIndex"] for r in receipts] == [0, 0, 1, 1, 2]
    assert_foundation_would_parse(receipts)


def test_the_page_count_limit_still_applies_under_a_large_budget() -> None:
    calls, post = recording_post(lambda payload: 200)
    receipts = jev_gate.evaluate_shadow(distinct_pages(9), {**CONTEXT, "maxPages": 9}, config=CONFIG, post=post)
    assert [call["pages"] for call in calls] == [8, 1]
    assert [r["state"] for r in receipts] == ["SCORED"] * 9


def test_a_page_over_the_budget_alone_is_not_sent_and_is_named() -> None:
    small, big = distinct_pages(1)[0], page_meta(1, png=noisy_png(120))
    budget = jev_gate.request_body_bytes([small]) + 10
    assert jev_gate.request_body_bytes([big]) > budget
    calls, post = recording_post(lambda payload: 200)
    receipts = jev_gate.evaluate_shadow(
        [small, big, page_meta(2, png=distinct_png(2))], CONTEXT, config={**CONFIG, "max_body_bytes": budget}, post=post
    )
    assert [call["pages"] for call in calls] == [1, 1]  # the big page is never in a request
    assert big["image_png"] and all(base64.b64encode(big["image_png"]).decode() not in call["images"] for call in calls)
    assert receipts[1]["state"] == "OFF_UNREACHABLE"
    assert receipts[1]["reasonCodes"] == ["W36_GATE_PAGE_TOO_LARGE"] == [jev_gate.PAGE_TOO_LARGE_REASON]
    assert receipts[1]["batchIndex"] is None and receipts[1]["batchSpendMicroUsd"] is None
    assert [receipts[0]["state"], receipts[2]["state"]] == ["SCORED", "SCORED"]
    assert [receipts[0]["batchIndex"], receipts[2]["batchIndex"]] == [0, 1]
    assert_foundation_would_parse(receipts)


def test_every_page_too_large_sends_nothing() -> None:
    calls, post = recording_post(lambda payload: 200)
    receipts = jev_gate.evaluate_shadow(distinct_pages(2), CONTEXT, config={**CONFIG, "max_body_bytes": 10}, post=post)
    assert calls == []
    assert [r["reasonCodes"] for r in receipts] == [["W36_GATE_PAGE_TOO_LARGE"]] * 2
    assert all(r["state"] == "OFF_UNREACHABLE" and r["capReservationId"] == "res-1" for r in receipts)


def test_a_planned_batch_over_budget_is_halved_before_any_egress(monkeypatch) -> None:
    pages = distinct_pages(3)
    budget = jev_gate.request_body_bytes(pages[:2])
    monkeypatch.setattr(jev_gate, "plan_batches", lambda *_args: ([[0, 1, 2]], []))
    calls, post = recording_post(lambda payload: 200)
    receipts = jev_gate.evaluate_shadow(pages, CONTEXT, config={**CONFIG, "max_body_bytes": budget}, post=post)
    assert [call["pages"] for call in calls] == [2, 1]
    assert [r["state"] for r in receipts] == ["SCORED"] * 3
    assert_foundation_would_parse(receipts)


def test_a_400_logs_counters_only(caplog) -> None:
    pages = distinct_pages(1)
    calls, post = recording_post(lambda payload: 400)
    with caplog.at_level("INFO", logger="uvicorn.error"):
        receipts = jev_gate.evaluate_shadow(pages, CONTEXT, config=CONFIG, post=post)
    assert receipts[0]["reasonCodes"] == ["W36_GATE_HTTP_400"] and receipts[0]["state"] == "OFF_UNREACHABLE"
    lines = [r.getMessage() for r in caplog.records if r.name == "uvicorn.error" and "jev_gate_http" in r.getMessage()]
    assert lines == [
        f"jev_gate_http status=400 batch_pages=1 request_body_bytes={calls[0]['bytes']} plan_batch=0 depth=0 latency_ms=7"
    ]
    everything = "\n".join(r.getMessage() for r in caplog.records)
    for secret in ("SECRET-DOCUMENT-TEXT", "fixture-key", calls[0]["images"][0][:40]):
        assert secret not in everything


def test_a_400_on_several_pages_is_halved_and_the_pages_are_scored() -> None:
    pages = distinct_pages(4)
    calls, post = recording_post(lambda payload: 400 if len(payload["images"]) > 2 else 200)
    receipts = jev_gate.evaluate_shadow(pages, CONTEXT, config=CONFIG, post=post)
    assert [call["pages"] for call in calls] == [4, 2, 2]
    assert [r["state"] for r in receipts] == ["SCORED"] * 4
    # The refused 4-page call has no usage and never took a batch index: two final calls, spend counted once each.
    assert [r["batchIndex"] for r in receipts] == [0, 0, 1, 1]
    spends = {r["batchIndex"]: r["batchSpendMicroUsd"] for r in receipts}
    assert spends == {0: jev_gate._spend_micro_usd(800), 1: jev_gate._spend_micro_usd(800)}
    assert [r["providerRequestId"] for r in receipts] == ["req-2", "req-2", "req-3", "req-3"]
    assert_foundation_would_parse(receipts)


def test_halving_finds_the_one_page_the_provider_refuses_and_records_it_truthfully() -> None:
    pages = distinct_pages(4)
    bad = base64.b64encode(pages[2]["image_png"]).decode("ascii")
    calls, post = recording_post(lambda payload: 400 if bad in payload["images"] else 200)
    receipts = jev_gate.evaluate_shadow(pages, CONTEXT, config=CONFIG, post=post)
    assert [call["pages"] for call in calls] == [4, 2, 2, 1, 1]
    assert [r["state"] for r in receipts] == ["SCORED", "SCORED", "OFF_UNREACHABLE", "SCORED"]
    assert receipts[2]["reasonCodes"] == ["W36_GATE_HTTP_400"]
    # The refused page keeps its attempt (index, latency) and no spend/tokens: the foundation settles in full.
    assert receipts[2]["batchIndex"] == 1 and receipts[2]["batchLatencyMs"] == 7
    assert receipts[2]["batchSpendMicroUsd"] is None and receipts[2]["batchInputTokens"] is None
    assert [r["batchIndex"] for r in receipts] == [0, 0, 1, 2]
    assert_foundation_would_parse(receipts)


def test_halving_is_bounded_when_the_provider_refuses_everything() -> None:
    # 16 pages = two planned batches of 8: the first uses 7 halvings (8->4->2->1), the second the last one.
    calls, post = recording_post(lambda payload: 400)
    receipts = jev_gate.evaluate_shadow(distinct_pages(16), {**CONTEXT, "maxPages": 16}, config=CONFIG, post=post)
    assert [call["pages"] for call in calls] == [8, 4, 2, 1, 1, 2, 1, 1, 4, 2, 1, 1, 2, 1, 1] + [8, 4, 4]
    assert len(calls) <= 2 * (1 + 2 * jev_gate.MAX_SPLITS_PER_DOCUMENT)
    assert all(r["state"] == "OFF_UNREACHABLE" and r["reasonCodes"] == ["W36_GATE_HTTP_400"] for r in receipts)
    assert all(r["batchSpendMicroUsd"] is None for r in receipts)
    assert_foundation_would_parse(receipts)


@pytest.mark.parametrize("status", [401, 403, 413, 429, 500, 502])
def test_only_a_400_is_halved(status) -> None:
    calls, post = recording_post(lambda payload: status)
    receipts = jev_gate.evaluate_shadow(distinct_pages(4), CONTEXT, config=CONFIG, post=post)
    assert [call["pages"] for call in calls] == [4]
    assert [r["reasonCodes"] for r in receipts] == [[f"W36_GATE_HTTP_{status}"]] * 4
    assert_foundation_would_parse(receipts)


def test_a_400_on_a_single_page_is_not_retried() -> None:
    calls, post = recording_post(lambda payload: 400)
    receipts = jev_gate.evaluate_shadow(distinct_pages(1), CONTEXT, config=CONFIG, post=post)
    assert [call["pages"] for call in calls] == [1]
    assert receipts[0]["reasonCodes"] == ["W36_GATE_HTTP_400"]


@pytest.mark.parametrize("extra,refusal", [
    ({}, None),
    ({"private": False, "sensitive": False, "postocrMaxCalls": 2}, None),
    ({"private": "false"}, "GATE_CONTEXT_INVALID"),
    ({"sensitive": None}, "GATE_CONTEXT_INVALID"),
    ({"postocrMaxCalls": -1}, "GATE_CONTEXT_INVALID"),
    ({"postocrMaxCalls": True}, "GATE_CONTEXT_INVALID"),
    ({"docstructMaxCalls": 1, "pagedupMaxCalls": 2}, None),
    ({"docstructMaxCalls": -1}, "GATE_CONTEXT_INVALID"),
    ({"docstructMaxCalls": "1"}, "GATE_CONTEXT_INVALID"),
    ({"pagedupMaxCalls": True}, "GATE_CONTEXT_INVALID"),
    ({"pagedupMaxCalls": 10**6}, "GATE_CONTEXT_INVALID"),
    ({"private": False, "sensitive": False, "injectionSuspect": False,
      "docstructMaxCalls": 10, "pagedupMaxCalls": 2}, None),  # the contract-2 key set the control plane signs
    ({"injectionSuspect": True}, None),
    ({"injectionSuspect": "false"}, "GATE_CONTEXT_INVALID"),
    ({"injectionSuspect": None}, "GATE_CONTEXT_INVALID"),
    ({"injectionSuspect": 0}, "GATE_CONTEXT_INVALID"),
])
def test_optional_postocr_context_facts_are_typed(extra, refusal):
    context = {**CONTEXT, "expiresAt": int(time.time()) + 600, **extra}
    encoded = base64.urlsafe_b64encode(json.dumps(context).encode()).decode().rstrip("=")
    signature = gate_context_signature(FIXTURE_SECRET, "t", "r", "0" * 64, encoded)
    parsed, code = app_module.parse_gate_context(encoded, signature, "t", "r", "0" * 64)
    assert code == refusal and (parsed is None) == (refusal is not None)


@pytest.mark.parametrize("context,expected", [
    ({}, {"private": None, "sensitive": None}),
    ({"private": False, "sensitive": True}, {"private": False, "sensitive": True}),
])
def test_app_passes_signed_privacy_facts_to_postocr_only(monkeypatch, context, expected):
    seen = {}
    monkeypatch.setattr(jev_gate, "evaluate_shadow", lambda pages, ctx: [])
    monkeypatch.setattr(app_module.jev_pageflags_shadow, "schedule",
                        lambda pages, *a, **k: seen.update(pageflags=pages))
    monkeypatch.setattr(app_module.jev_postocr_shadow, "schedule", lambda pages, *a, **k: seen.update(j03=pages))
    app_module.gate_shadow_receipts(tiny_text_pdf(), [], [0], {**CONTEXT, **context}, None)
    assert {key: seen["j03"][0][key] for key in expected} == expected
    assert "private" not in seen["pageflags"][0]
