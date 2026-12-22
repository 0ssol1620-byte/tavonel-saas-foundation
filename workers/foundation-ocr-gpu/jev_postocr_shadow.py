"""W3 post-OCR triage (J03) behind the signed Jev shadow context: record-only, default off, ledger-only.

There is no ungated path. A run needs ALL of: the J03 switch and ledger, the Decision Gateway switch and ledger, a
signed shadow context with a cap reservation, and a configured gate. Every provider call goes through the gateway
(one row per call). Every page handed in gets exactly one receipt, including pages CORE-8 did not score.

The CORE-8 reservation alone does not cover these calls. The signed context must carry ``postocrMaxCalls`` (extra
calls reserved for J03, re-asks included); without it no call is made, and no call is made past it.
A page is sent only when ``private`` and ``sensitive`` are both exactly ``False``; missing means refused.
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
from collections.abc import Callable, Mapping
from threading import Lock, Thread
from typing import Any, Final

ENV_FLAG: Final = "TAVONEL_JEV_POSTOCR_SHADOW_ENABLED"
ENV_LEDGER: Final = "TAVONEL_JEV_POSTOCR_LEDGER_PATH"
ENV_GATEWAY: Final = "TAVONEL_JEV_GATEWAY_SHADOW_ENABLED"
ENV_GATEWAY_LEDGER: Final = "TAVONEL_JEV_GATEWAY_LEDGER_PATH"
PLACEMENT: Final = "POSTOCR-C10"
LOG = logging.getLogger("uvicorn.error")
_LOCK = Lock()


def _start_daemon(fn: Callable[[], None]) -> None:
    Thread(target=fn, name="jev-postocr-shadow", daemon=True).start()


def _append(path: str, rows: list[dict[str, Any]]) -> None:
    lines = "".join(json.dumps(row, sort_keys=True, ensure_ascii=False) + "\n" for row in rows)
    with _LOCK, open(path, "a", encoding="utf-8", newline="\n") as handle:
        handle.write(lines)


def pin() -> dict[str, Any]:
    import jev_pageflags_gateway
    import jev_postocr

    return {**jev_pageflags_gateway.default_pin(), "prompt_sha256": jev_postocr.POSTOCR_PROMPT_SHA256,
            "schema_sha256": hashlib.sha256(jev_postocr.STATE_SCHEMA.encode()).hexdigest()}


def schedule(
    pages: list[dict[str, Any]],
    regions: list[Mapping[str, Any]],
    context: Mapping[str, Any] | None,
    core8_receipts: list[dict[str, Any]],
    *,
    env: Mapping[str, str] | None = None,
    start: Callable[[Callable[[], None]], None] | None = None,
    post: Callable[..., Any] | None = None,
) -> bool:
    """True when a shadow run was handed to ``start``. Never raises, never mutates its arguments."""
    try:
        source = os.environ if env is None else env
        ledger = (source.get(ENV_LEDGER) or "").strip()
        gateway_ledger = (source.get(ENV_GATEWAY_LEDGER) or "").strip()
        if source.get(ENV_FLAG) != "true" or source.get(ENV_GATEWAY) != "true" or not ledger or not gateway_ledger:
            return False
        if not isinstance(context, Mapping) or context.get("mode") != "shadow" or not context.get("capReservationId"):
            return False
        scored: list[dict[str, Any]] = []
        skipped: list[Any] = []
        for index, page in enumerate(pages):
            receipt = core8_receipts[index] if index < len(core8_receipts) else {}
            if receipt.get("state") != "SCORED":
                skipped.append(page.get("page_index0"))
                continue
            # native_text is left out: a page is native OR raster here, so there is no second reading to diff.
            scored.append({
                **page,
                "private": page.get("private") is not False,  # unknown is private
                "sensitive": page.get("sensitive") is not False,
                "regions": [dict(r) for r in regions if r["pageIndex0"] == page["page_index0"]],
            })
        frozen = dict(context)

        def run() -> None:
            try:
                import jev_gate
                import jev_pageflags_gateway
                import jev_postocr

                config = jev_gate.gate_config_from_env(dict(source))
                configured = bool(config["api_key"] and config["base_url"])
                gated = None
                caller = None
                allowance = frozen.get("postocrMaxCalls")
                reserved = allowance if isinstance(allowance, int) and not isinstance(allowance, bool) else 0
                calls = 0
                if configured:
                    gated = jev_pageflags_gateway.GatedPost(
                        scored, frozen, {ENV_GATEWAY: "true"}, lambda row: _append(gateway_ledger, [row]),
                        inner=post, pin=pin(), placement=PLACEMENT, reserved_calls=reserved,
                    )

                    def caller(payload: dict[str, Any]) -> tuple[int, dict[str, Any] | None]:
                        nonlocal calls
                        if reserved <= 0:
                            raise jev_postocr.CallRefused("W3_CAP_NOT_RESERVED")
                        if calls >= reserved:
                            raise jev_postocr.CallRefused("W3_CAP_EXHAUSTED")
                        calls += 1
                        result = gated(payload, api_key=config["api_key"], base_url=config["base_url"],
                                       timeout_seconds=config["timeout_seconds"])
                        return result[0], result[1]

                # Seeded from the page images: reproducible per document, not the same positions for every document.
                joined = "|".join(str(p.get("image_sha256")) for p in scored)
                seed = int(hashlib.sha256(joined.encode()).hexdigest()[:8], 16)
                receipts = jev_postocr.evaluate_postocr(scored, context_issued=configured, caller=caller, seed=seed)
                for receipt, page in zip(receipts, scored, strict=True):
                    receipt["pageIndex"] = page["page_index0"]
                    receipt["imageSha256"] = page.get("image_sha256")
                receipts += [{"schema": jev_postocr.RECEIPT_SCHEMA, "profile": PLACEMENT, "pageIndex": index,
                              "state": "NOT_ELIGIBLE", "refusalCode": "W3_CORE8_NOT_SCORED", "executed": "champion",
                              "recommended": "escalate_review"} for index in skipped]
                _append(ledger, receipts)
                if gated is not None:
                    gated.write_summary(core8_receipts)
            except Exception as exc:
                try:
                    _append(ledger, [{"profile": PLACEMENT, "state": "ERROR_WIRING", "reasonCodes": [type(exc).__name__],
                                      "executed": "champion", "pages": len(pages)}])
                except Exception:
                    LOG.info("jev_postocr_shadow ledger_failed error=%s", type(exc).__name__)

        (start or _start_daemon)(run)
        return True
    except Exception:
        LOG.info("jev_postocr_shadow schedule_failed")
        return False
