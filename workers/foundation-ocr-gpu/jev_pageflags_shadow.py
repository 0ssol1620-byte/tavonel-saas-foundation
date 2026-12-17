"""Wiring of PAGEFLAGS-12 behind the signed Jev shadow context (record-only, default off).

Jev evaluates. Policy decides. The champion still reads every page.

``app.gate_shadow_receipts`` calls ``schedule`` once, after the CORE-8 receipts exist and just before it
returns them. Everything here is additive and cannot reach the OCR answer:

* Off unless ``TAVONEL_JEV_PAGEFLAGS_SHADOW_ENABLED`` is exactly ``true`` AND ``TAVONEL_JEV_PAGEFLAGS_LEDGER_PATH``
  names a file. Off means: no import of ``jev_pageflags``, no thread, no provider call, no file touched.
* It only ever sees pages the signed context already admitted and CORE-8 already SCORED (so the cap reservation,
  the consent and the page cap were checked upstream), and it runs on a daemon thread after the response body is
  built, so the answer is neither delayed nor changed.
* A second switch, ``TAVONEL_JEV_GATEWAY_SHADOW_ENABLED`` (exact ``true``) plus ``TAVONEL_JEV_GATEWAY_LEDGER_PATH``,
  routes every extra provider call through the Decision Gateway (``jev_pageflags_gateway``): one gateway ledger row per
  call, a run summary next to the CORE-8 spend, never in the receipt. Gateway switch on without its ledger path means no
  run at all (an extra call must never go unaccounted). Gateway off: this module behaves exactly as before.
* Response-side summary (JEVRESP): when the caller passes ``gateway_out`` AND the gateway is on, the run is made inline
  (so the numbers exist before the response is built) and ``gateway_out`` receives ``gatewayMode="SHADOW"`` plus the run
  summary (counters only, no per-row data). Without ``gateway_out`` the run is the daemon thread above, unchanged.
* Results go to the local JSONL ledger only. They are never put in ``gateReceipts`` (the control plane validates an
  exact 32-key CORE-8 receipt) and never in the OCR body.
* ``schedule`` and the worker thread swallow every exception; a failure becomes one ``ERROR_WIRING`` ledger row
  (type name only, never a message) or, if the ledger itself fails, one counters-only log line.
"""

from __future__ import annotations

import json
import logging
import os
from collections.abc import Callable, Mapping
from threading import Lock, Thread
from typing import Any, Final

ENV_FLAG: Final = "TAVONEL_JEV_PAGEFLAGS_SHADOW_ENABLED"
ENV_LEDGER: Final = "TAVONEL_JEV_PAGEFLAGS_LEDGER_PATH"
ENV_GATEWAY: Final = "TAVONEL_JEV_GATEWAY_SHADOW_ENABLED"  # same NAME as jev_decision_gateway.ENV_ENABLED (a test pins it)
ENV_GATEWAY_LEDGER: Final = "TAVONEL_JEV_GATEWAY_LEDGER_PATH"
LOG = logging.getLogger("uvicorn.error")
_LEDGER_LOCK = Lock()


def _start_daemon(fn: Callable[[], None]) -> None:
    Thread(target=fn, name="jev-pageflags-shadow", daemon=True).start()


def _append(path: str, rows: list[dict[str, Any]]) -> None:
    lines = "".join(json.dumps(row, sort_keys=True, ensure_ascii=False) + "\n" for row in rows)
    with _LEDGER_LOCK, open(path, "a", encoding="utf-8", newline="\n") as handle:
        handle.write(lines)


def _publish(out: dict[str, Any] | None, gated: Any, core8: list[dict[str, Any]]) -> None:
    """Hand the run summary to the response builder. Silent when there is nothing to report or on any failure."""
    if out is None or gated is None:
        return
    try:
        out.update(gatewayMode="SHADOW", gatewaySummary=gated.summary(core8))
    except Exception:
        LOG.info("jev_pageflags_shadow summary_publish_failed")


def schedule(
    pages: list[dict[str, Any]],
    context: Mapping[str, Any] | None,
    core8_receipts: list[dict[str, Any]],
    *,
    env: Mapping[str, str] | None = None,
    start: Callable[[Callable[[], None]], None] | None = None,
    gateway_out: dict[str, Any] | None = None,
) -> bool:
    """True when a shadow run was handed to ``start``. Never raises, never mutates its arguments (``gateway_out`` aside)."""
    try:
        source = os.environ if env is None else env
        ledger = (source.get(ENV_LEDGER) or "").strip()
        if source.get(ENV_FLAG) != "true" or not ledger:
            return False
        gateway_on = source.get(ENV_GATEWAY) == "true"
        gateway_ledger = (source.get(ENV_GATEWAY_LEDGER) or "").strip()
        if gateway_on and not gateway_ledger:
            return False
        if not isinstance(context, Mapping) or context.get("mode") != "shadow" or not context.get("capReservationId"):
            return False
        eligible = [
            dict(page)
            for page, receipt in zip(pages, core8_receipts, strict=False)
            if receipt.get("state") == "SCORED"
        ]
        if not eligible:
            return False
        frozen_context = dict(context)
        frozen_core8 = [dict(r) for r in core8_receipts]

        def run() -> None:
            gated: Any = None
            try:
                import jev_pageflags  # imported only when the flag is on

                if not gateway_on:
                    _append(ledger, jev_pageflags.evaluate_pageflags(eligible, frozen_context))
                    return
                import jev_pageflags_gateway  # imported only when both flags are on

                gated = jev_pageflags_gateway.GatedPost(
                    eligible, frozen_context, {ENV_GATEWAY: "true"}, lambda row: _append(gateway_ledger, [row])
                )
                receipts = jev_pageflags.evaluate_pageflags(eligible, frozen_context, post=gated)
                gated.relabel(receipts)
                _append(ledger, receipts)
                gated.write_summary(frozen_core8)
                _publish(gateway_out, gated, frozen_core8)
            except Exception as exc:
                _publish(gateway_out, gated, frozen_core8)  # calls may have been booked before the failure: never unaccounted
                try:
                    _append(ledger, [{"schemaVersion": "tavonel.jev_pageflags_receipt.v1", "state": "ERROR_WIRING",
                                      "reasonCodes": [type(exc).__name__], "executedRoute": "champion"}])
                except Exception:
                    LOG.info("jev_pageflags_shadow ledger_failed error=%s", type(exc).__name__)

        inline = gateway_on and gateway_out is not None
        (start or ((lambda fn: fn()) if inline else _start_daemon))(run)
        return True
    except Exception:
        LOG.info("jev_pageflags_shadow schedule_failed")
        return False
