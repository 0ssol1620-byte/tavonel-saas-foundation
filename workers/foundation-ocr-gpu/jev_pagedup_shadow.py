"""J04 (PAGEDUP-J04) wiring behind the signed Jev shadow context: record-only, default off, ledger-only.

There is no ungated path and NO ACTION PATH: the only effect is JSONL rows. A run needs ALL of: the J04 switch and
ledger, the Decision Gateway switch and ledger, and a signed shadow context with a cap reservation. Off means no import
of the J04 module, no local candidate computation, no thread, no call, no file. Scope is ONE request (one page range of
a split document), never across documents.

The CORE-8 cap reservation does NOT cover these calls (``capReservationCoversExtraCalls`` is false in the summary).
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
from collections.abc import Callable, Mapping
from threading import Lock, Thread
from typing import Any, Final

ENV_FLAG: Final = "TAVONEL_JEV_PAGEDUP_SHADOW_ENABLED"
ENV_LEDGER: Final = "TAVONEL_JEV_PAGEDUP_LEDGER_PATH"
ENV_GATEWAY: Final = "TAVONEL_JEV_GATEWAY_SHADOW_ENABLED"
ENV_GATEWAY_LEDGER: Final = "TAVONEL_JEV_GATEWAY_LEDGER_PATH"
LOG = logging.getLogger("uvicorn.error")
_LOCK = Lock()


def _start_daemon(fn: Callable[[], None]) -> None:
    Thread(target=fn, name="jev-pagedup-shadow", daemon=True).start()


def _append(path: str, rows: list[dict[str, Any]]) -> None:
    lines = "".join(json.dumps(row, sort_keys=True, ensure_ascii=False) + "\n" for row in rows)
    with _LOCK, open(path, "a", encoding="utf-8", newline="\n") as handle:
        handle.write(lines)


def pin() -> dict[str, Any]:
    import jev_pagedup
    import jev_pageflags_gateway

    return {**jev_pageflags_gateway.default_pin(), "prompt_sha256": jev_pagedup.PROMPT_SHA256,
            "schema_sha256": hashlib.sha256(jev_pagedup.STATE_SCHEMA.encode()).hexdigest()}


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
        scored = [dict(page) for page, receipt in zip(pages, core8_receipts, strict=False)
                  if receipt.get("state") == "SCORED"]
        if len(scored) < 2:
            return False
        texts = [(region["pageIndex0"], region["text"]) for region in regions]  # list order, copied before the thread
        total = len(pages)
        frozen = dict(context)
        frozen_core8 = [dict(r) for r in core8_receipts]

        def run() -> None:
            try:
                import jev_gate
                import jev_pagedup
                import jev_pageflags_gateway

                by_page: dict[Any, list[str]] = {}
                for index, text in texts:
                    by_page.setdefault(index, []).append(text)
                for page in scored:
                    page["text"] = jev_pagedup.normalize_text(by_page.get(page["page_index0"], []))
                gated = jev_pageflags_gateway.GatedPost(
                    scored, frozen, {ENV_GATEWAY: "true"}, lambda row: _append(gateway_ledger, [row]),
                    inner=post, pin=pin(), placement=jev_pagedup.PLACEMENT,
                )
                receipts = jev_pagedup.evaluate_pagedup(
                    scored, frozen, config=jev_gate.gate_config_from_env(dict(source)), post=gated,
                    document_pages=total)
                _append(ledger, receipts)
                if gated.rows:  # no call and no refusal: nothing to account for
                    gated.write_summary(frozen_core8)
            except Exception as exc:
                try:
                    _append(ledger, [{"placement": "PAGEDUP-J04", "state": "ERROR_WIRING",
                                      "reasonCodes": [type(exc).__name__], "executedRoute": "keep_all"}])
                except Exception:
                    LOG.info("jev_pagedup_shadow ledger_failed error=%s", type(exc).__name__)

        (start or _start_daemon)(run)
        return True
    except Exception:
        LOG.info("jev_pagedup_shadow schedule_failed")
        return False
