"""Decision Gateway around the one extra provider call PAGEFLAGS-12 makes (shadow only, default off).

Jev evaluates. Policy decides. The champion still reads every page.

``jev_pageflags_shadow`` builds a ``GatedPost`` only when both the PAGEFLAGS switch and the gateway switch are on, and
hands it to ``jev_pageflags.evaluate_pageflags`` as its ``post``. Per provider call (one batch of at most 5 pages):

    pre_call (G7 kill switch, G0 admission, G1 pin)  ->  the real post, payload untouched  ->  decide  ->  settle (G8)

* Every extra call, including a refused one (zero calls) and a failed one (an attempt, zero tokens), appends exactly one
  row to the GATEWAY ledger via ``settle``. Rows carry calls, tokens and micro-USD against the CORE-8 reservation id.
* The 32-key CORE-8 receipt is not touched. The control plane reserves and validates CORE-8 only, so these rows and the
  run summary are a separate artifact it ignores today (``capReservationCoversExtraCalls`` says so in every summary).
* A refused batch makes no provider call and its pages get a named HOLD_INADMISSIBLE receipt in the pageflags ledger.
* No network import here: the call itself is still ``jev_gate.post_decisions``.
* The gateway's own policy is a null-threshold ``choice``: it always abstains (UNCALIBRATED) and recommends the champion.
  PAGEFLAGS-12 triage stays in ``jev_pageflags``; the gateway is the accounting and admission layer around it.
"""

from __future__ import annotations

import base64
import hashlib
import logging
from collections.abc import Callable, Mapping, Sequence
from typing import Any, Final

import jev_decision_gateway as gw
import jev_gate
import jev_pageflags

LOG = logging.getLogger("uvicorn.error")
PLACEMENT: Final = "PAGEFLAGS-12"
SUMMARY_SCHEMA: Final = "tavonel.jev_gateway_run_summary.v1"
# Date the prompt price entered this repo (commit 871354f3, "Jev A1"); the AKC policy artifact itself carries none.
PRICE_SNAPSHOT_DATE: Final = "2026-12-14"
POLICY: Final = gw.Policy(kind="choice")  # null thresholds: abstain, fail up to the champion


class GatewayRefused(Exception):
    """Raised instead of making the provider call; ``reasons`` are the gateway codes."""

    def __init__(self, reasons: Sequence[str]) -> None:
        super().__init__("gateway refused")
        self.reasons = tuple(reasons)


def default_pin() -> dict[str, Any]:
    """Pin built only from constants the worker already freezes. The completion price is NOT a measurement: the
    decisions endpoint reports input tokens only, so it multiplies 0; it equals the prompt rate to satisfy G1."""
    rate = format(jev_gate.PROMPT_USD_PER_TOKEN, "f")
    return {
        "model_id": jev_gate.GATE_MODEL_ID,
        "prompt_sha256": jev_pageflags.PAGEFLAGS_PROMPT_SHA256,
        "schema_sha256": hashlib.sha256(b"page-decision-state-v1").hexdigest(),
        "price_snapshot": {
            "date": PRICE_SNAPSHOT_DATE,
            "revision": "w36_policy.json prompt_usd_per_token",
            "prompt_usd_per_token": rate,
            "completion_usd_per_token": rate,
        },
    }


def _int(value: Any) -> int:
    return value if isinstance(value, int) and not isinstance(value, bool) and value >= 0 else 0


class GatedPost:
    def __init__(
        self,
        pages: Sequence[Mapping[str, Any]],
        context: Mapping[str, Any],
        env: Mapping[str, str] | None,
        append: Callable[[dict[str, Any]], None],
        *,
        inner: Callable[..., Any] | None = None,
        pin: Mapping[str, Any] | None = None,
        placement: str = PLACEMENT,
        reserved_calls: int = 0,
    ) -> None:
        self.context, self.env, self.append, self.inner = context, env, append, inner
        self.placement = placement
        self.reserved_calls = reserved_calls  # extra calls the signed context reserved; 0 = CORE-8 only
        self.pin = default_pin() if pin is None else pin
        self.by_sha = {
            hashlib.sha256(p["image_png"]).hexdigest(): p for p in pages if isinstance(p.get("image_png"), bytes)
        }
        self.rows: list[dict[str, Any]] = []
        self.refused: dict[str, tuple[str, ...]] = {}
        self.settle_failures = 0

    def _batch(self, payload: dict[str, Any]) -> tuple[list[Mapping[str, Any]], gw.GatewayRequest]:
        shas: list[str | None] = []
        for blob in payload.get("images") or []:
            try:
                shas.append(hashlib.sha256(base64.b64decode(blob, validate=True)).hexdigest())
            except Exception:
                shas.append(None)
        pages = [self.by_sha[s] for s in shas if s in self.by_sha]
        matched = bool(shas) and len(pages) == len(shas)
        descriptor = {  # absent private/sensitive/injection_suspect mean "not flagged upstream", as in jev_pageflags
            "private": any(bool(p.get("private")) for p in pages),
            "sensitive": any(bool(p.get("sensitive")) for p in pages),
            "injection_suspect": any(bool(p.get("injection_suspect")) for p in pages),
            "image_size_bytes": max(len(p["image_png"]) for p in pages) if matched else None,
            "page_index0": pages[0].get("page_index0") if pages else None,
            "image_sha256": hashlib.sha256("|".join(s or "?" for s in shas).encode()).hexdigest(),
        }
        request = gw.GatewayRequest(
            descriptor, self.pin, True, self.context.get("capReservationId"),
            str(pages[0].get("champion_route", "champion")) if pages else "champion",
        )
        return pages, request

    def book(
        self,
        pre: gw.PreCall,
        request: gw.GatewayRequest,
        pages: Sequence[Mapping[str, Any]],
        usages: Sequence[gw.Usage],
        outcome: str,
    ) -> gw.GatewayDecision:
        """decide + settle: one gateway ledger row for this call, whatever happened. Never raises."""
        decision = gw.decide(pre, request, gw.Observation(tuple(usages)) if usages else None, POLICY)
        extra = {"placement": self.placement, "callOutcome": outcome,
                 "batchPageIndexes": [p.get("page_index0") for p in pages]}

        def write(row: dict[str, Any]) -> None:
            row.update(extra)
            self.rows.append(row)
            self.append(row)

        try:
            gw.settle(decision, request.page, write)
        except Exception as exc:  # the call already happened: keep its result, count the lost row, never the message
            self.settle_failures += 1
            LOG.info("jev_pageflags_gateway settle_failed error=%s", type(exc).__name__)
        return decision

    def __call__(self, payload: dict[str, Any], **kwargs: Any) -> Any:
        pages, request = self._batch(payload)
        pre = gw.pre_call(request, self.env)
        if not pre.allowed:
            self.book(pre, request, pages, (), "REFUSED")
            for page in pages:
                self.refused[str(page.get("image_sha256"))] = pre.reasons
            raise GatewayRefused(pre.reasons)
        inner = jev_gate.post_decisions if self.inner is None else self.inner
        try:
            result = inner(payload, **kwargs)
        except Exception as exc:
            self.book(pre, request, pages, (gw.Usage(0, 0),),
                      "TIMEOUT" if isinstance(exc, jev_gate.GateCallTimeout) else "PROVIDER_ERROR")
            raise
        status, body = result[0], result[1]
        body = body if isinstance(body, dict) else {}
        raw_usage = body.get("usage")
        usage: dict[str, Any] = raw_usage if isinstance(raw_usage, dict) else {}
        usages = (gw.Usage(_int(usage.get("input_tokens")), _int(usage.get("output_tokens"))),)
        if status != 200 or not body:
            outcome = f"HTTP_{status}"
        elif not gw.pin_check({**self.pin, "response_model": body.get("model")}).ok:
            outcome = "MODEL_DRIFT"
        else:
            outcome = "OK"
        self.book(pre, request, pages, usages, outcome)
        return result

    def relabel(self, receipts: list[dict[str, Any]]) -> None:
        """A page whose batch the gateway refused says so, instead of the generic client-unreachable code."""
        for receipt in receipts:
            reasons = self.refused.get(str(receipt.get("imageSha256")))
            if reasons:
                receipt.update(state="HOLD_INADMISSIBLE", reasonCodes=["GATEWAY_REFUSED", *reasons])

    def summary(self, core8_receipts: Sequence[Mapping[str, Any]]) -> dict[str, Any]:
        scored = [r for r in core8_receipts if r.get("state") == "SCORED"]
        batches = {r.get("batchIndex"): _int(r.get("batchSpendMicroUsd")) for r in scored}
        spends = [r["spendMicroUsd"] for r in self.rows]
        return {
            "schemaVersion": SUMMARY_SCHEMA,
            "placement": self.placement,
            "capReservationId": self.context.get("capReservationId"),
            "capReservationCoversExtraCalls": 0 < self.reserved_calls >= sum(r["calls"] for r in self.rows),
            "extraCalls": sum(r["calls"] for r in self.rows),
            "extraInputTokens": sum(r["inputTokens"] for r in self.rows),
            "extraSpendMicroUsd": sum(s for s in spends if s >= 0),
            "extraSpendUnknownRows": sum(1 for s in spends if s < 0),
            "gatewayRows": len(self.rows),
            "refusedBatches": sum(1 for r in self.rows if r["state"] in ("REFUSED", "DISABLED")),
            "settleFailures": self.settle_failures,
            "core8": {"scoredPages": len(scored), "providerCalls": len(batches), "spendMicroUsd": sum(batches.values())},
        }

    def write_summary(self, core8_receipts: Sequence[Mapping[str, Any]]) -> None:
        try:
            self.append(self.summary(core8_receipts))
        except Exception as exc:
            LOG.info("jev_pageflags_gateway summary_failed error=%s", type(exc).__name__)
