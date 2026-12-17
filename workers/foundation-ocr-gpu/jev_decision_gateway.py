"""Jev Decision Gateway contract G0-G8 (JEVGATE). Pure, offline, shadow only.

Jev evaluates. Policy decides. The champion still reads every page.

One contract for every Jev placement (CORE-8, PAGEFLAGS-12, DOCTYPE-10, later ladders), so admission, pin,
fallback and cost accounting are not re-implemented per call site. Question sets and placement stay in the
placement modules (``jev_gate``, ``jev_pageflags``, ``jev_doctype``); this module is only the policy layer.

    G7 kill switch -> G0 admission -> G1 pin           (``pre_call``: before any byte leaves the process)
    G2 choice | G3 yes/no | G4 expected loss -> G6 re-ask -> G5 fail-up   (``decide``: after the caller's call)
    G8 shadow ledger                                    (``settle``: every extra call is accounted)

Hard properties, each pinned by a test:

* No provider call, no network, no file I/O, no clock, no env read except the one NAME below. The caller makes
  the call and reports its usage; this module never imports an HTTP client.
* Fail closed. A missing pin field, an unknown privacy flag, an unknown injection flag, a missing cap
  reservation, a null threshold, a malformed answer: each is a named reason and the safest route.
* Shadow only. ``executed_route`` is always the champion route; ``recommended_route`` is advisory. There is no
  ACTIVE mode: the kill switch has two states, DISABLED (default) and SHADOW.
* Every decision carries a ``CostRecord`` (calls, tokens, micro-USD), including DISABLED and refused ones
  (zero calls). The caller must ``settle`` it, which appends one ledger row. This is the fix direction for
  the H2 finding that a second provider call fell outside the CORE-8 cap reservation: spend that is not in a
  returned, settled record does not exist, and ``max_calls`` bounds what the reservation must cover.
* All thresholds are UNCALIBRATED placeholders. A null threshold abstains. No number here is a measured one.
"""

from __future__ import annotations

import hashlib
import json
import math
import re
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field, replace
from datetime import date
from decimal import Decimal, InvalidOperation
from typing import Any, Final

ENV_ENABLED: Final = "TAVONEL_JEV_GATEWAY_SHADOW_ENABLED"  # NAME only; set nowhere; exact "true" = SHADOW
SCHEMA: Final = "tavonel.jev_decision_gateway.v1"
AUTHORITY: Final = "R1_SHADOW"
CALIBRATION: Final = "UNCALIBRATED"

MODE_DISABLED: Final = "DISABLED"
MODE_SHADOW: Final = "SHADOW"

MAX_IMAGE_BYTES: Final = 20 * 1024 * 1024  # same ceiling as jev_gate.MAX_IMAGE_BYTES (test pins the equality)
MAX_REASK: Final = 1
PROB_SUM_TOLERANCE: Final = 0.01
DEFAULT_LADDER: Final = ("native", "raster", "champion")  # cheapest -> safest; the last rung is the fail-up target

_HEX64 = re.compile(r"^[0-9a-f]{64}$")


# ---- G7 kill switch ---------------------------------------------------------------------------------------

def gateway_mode(env: Mapping[str, str] | None) -> str:
    """Default off. Only the exact string ``true`` enables SHADOW; anything else, or no env, is DISABLED."""
    return MODE_SHADOW if env is not None and env.get(ENV_ENABLED) == "true" else MODE_DISABLED


# ---- shared types -----------------------------------------------------------------------------------------

@dataclass(frozen=True)
class Check:
    ok: bool
    reasons: tuple[str, ...] = ()


@dataclass(frozen=True)
class CostRecord:
    """What one gateway pass spent. ``settled`` flips only through ``settle``."""

    calls: int
    input_tokens: int
    output_tokens: int
    spend_micro_usd: int
    cap_reservation_id: str | None
    max_calls: int
    settled: bool = False


ZERO_COST = CostRecord(0, 0, 0, 0, None, 0)


@dataclass(frozen=True)
class Usage:
    input_tokens: int
    output_tokens: int = 0


@dataclass(frozen=True)
class GatewayRequest:
    page: Mapping[str, Any]
    pin: Mapping[str, Any] | None
    flag: bool
    cap_reservation_id: str | None
    champion_route: str
    reask_planned: bool = False


@dataclass(frozen=True)
class PreCall:
    mode: str
    allowed: bool
    reasons: tuple[str, ...]
    max_calls: int
    cost: CostRecord


# ---- G0 admission -----------------------------------------------------------------------------------------

def admission(request: GatewayRequest, *, max_image_bytes: int = MAX_IMAGE_BYTES) -> Check:
    """Page privacy, injection suspicion, size, per-call flag, cap reservation. Unknown is refused."""
    page, why = request.page, []
    if page.get("private") is not False or page.get("sensitive") is not False:
        why.append("G0_PRIVACY_REFUSED_OR_UNKNOWN")
    if page.get("injection_suspect") is not False:
        why.append("G0_INJECTION_SUSPECT_OR_UNKNOWN")
    image = page.get("image_png")
    size = len(image) if isinstance(image, (bytes, bytearray)) else page.get("image_size_bytes")
    if not isinstance(size, int) or isinstance(size, bool) or size <= 0:
        why.append("G0_SIZE_UNKNOWN")
    elif size > max_image_bytes:
        why.append("G0_PAGE_TOO_LARGE")
    if request.flag is not True:
        why.append("G0_FLAG_OFF")
    if not isinstance(request.cap_reservation_id, str) or not request.cap_reservation_id.strip():
        why.append("G0_NO_CAP_RESERVATION")
    return Check(not why, tuple(why))


# ---- G1 pin -----------------------------------------------------------------------------------------------

def _text(v: Any) -> bool:
    return isinstance(v, str) and bool(v.strip()) and "[U]" not in v


def _price(v: Any) -> bool:
    return isinstance(v, (int, float, str)) and not isinstance(v, bool) and _decimal(v) is not None


def _decimal(v: Any) -> Decimal | None:
    try:
        d = Decimal(str(v))
    except (InvalidOperation, ValueError):
        return None
    return d if d.is_finite() and d > 0 else None


def pin_check(pin: Mapping[str, Any] | None) -> Check:
    """Model id, prompt sha, schema sha and price snapshot must all be real observations, or nothing runs.

    Mirrors the H4 pin_check idea; capability is never inferred from a model name, so a response model that
    does not extend the requested id is a failure.
    """
    if not isinstance(pin, Mapping):
        return Check(False, ("G1_PIN_MISSING",))
    why = []
    if not _text(pin.get("model_id")):
        why.append("G1_MODEL_ID")
    elif pin.get("response_model") is not None and not (
        _text(pin["response_model"]) and str(pin["response_model"]).startswith(str(pin["model_id"]))
    ):
        why.append("G1_MODEL_DRIFT")
    for key, code in (("prompt_sha256", "G1_PROMPT_SHA"), ("schema_sha256", "G1_SCHEMA_SHA")):
        v = pin.get(key)
        if not (isinstance(v, str) and _HEX64.match(v)):
            why.append(code)
    snap = pin.get("price_snapshot")
    if not isinstance(snap, Mapping):
        why.append("G1_PRICE_SNAPSHOT")
    else:
        try:
            d = snap.get("date")
            if not (isinstance(d, str) and len(d) == 10):
                raise ValueError
            date.fromisoformat(d)
        except ValueError:
            why.append("G1_PRICE_DATE")
        if not (_text(snap.get("revision")) and _price(snap.get("prompt_usd_per_token"))
                and _price(snap.get("completion_usd_per_token"))):
            why.append("G1_PRICE_VALUES")
    return Check(not why, tuple(why))


def _cost(usages: Sequence[Usage], pin: Mapping[str, Any] | None, cap: str | None, max_calls: int) -> CostRecord:
    snap = pin.get("price_snapshot") if isinstance(pin, Mapping) else None
    p_in = _decimal(snap.get("prompt_usd_per_token")) if isinstance(snap, Mapping) else None
    p_out = _decimal(snap.get("completion_usd_per_token")) if isinstance(snap, Mapping) else None
    t_in, t_out = sum(u.input_tokens for u in usages), sum(u.output_tokens for u in usages)
    if usages and (p_in is None or p_out is None):
        # calls happened but the price is not pinned: the spend is unknown, recorded as -1 rather than 0
        micro = -1
    else:
        micro = math.ceil((Decimal(t_in) * (p_in or 0) + Decimal(t_out) * (p_out or 0)) * 1_000_000)
    return CostRecord(len(usages), t_in, t_out, int(micro), cap, max_calls)


def pre_call(request: GatewayRequest, env: Mapping[str, str] | None) -> PreCall:
    """G7 then G0 then G1. ``allowed`` is the only license to make a provider call; ``max_calls`` bounds it."""
    mode = gateway_mode(env)
    if mode == MODE_DISABLED:
        return PreCall(mode, False, ("G7_KILL_SWITCH_OFF",), 0, ZERO_COST)
    why = admission(request).reasons + pin_check(request.pin).reasons
    if why:
        return PreCall(mode, False, why, 0, replace(ZERO_COST, cap_reservation_id=request.cap_reservation_id))
    max_calls = 1 + (MAX_REASK if request.reask_planned else 0)
    return PreCall(mode, True, (), max_calls, replace(ZERO_COST, cap_reservation_id=request.cap_reservation_id,
                                                      max_calls=max_calls))


# ---- G2 choice, G3 yes/no, G4 expected loss ---------------------------------------------------------------

@dataclass(frozen=True)
class ChoiceThresholds:
    top1_min: float | None = None  # UNCALIBRATED placeholder: None abstains
    margin_min: float | None = None


@dataclass(frozen=True)
class Outcome:
    state: str  # SURE | ABSTAIN | YES | NO | ESCALATE
    label: str | None
    reasons: tuple[str, ...] = ()
    top1: float | None = None
    margin: float | None = None


def _prob(v: Any) -> float | None:
    if isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v) or not 0.0 <= v <= 1.0:
        return None
    return float(v)


def choice_decision(probabilities: Mapping[str, Any] | None, t: ChoiceThresholds) -> Outcome:
    """G2. Top-1 plus margin against a threshold pair. Null thresholds or a malformed answer abstain."""
    if t.top1_min is None or t.margin_min is None:
        return Outcome("ABSTAIN", None, ("G2_THRESHOLD_UNCALIBRATED",))
    if not isinstance(probabilities, Mapping) or not probabilities:
        return Outcome("ABSTAIN", None, ("G2_NO_ANSWER",))
    vals = {str(k): _prob(v) for k, v in probabilities.items()}
    if any(v is None for v in vals.values()):
        return Outcome("ABSTAIN", None, ("G2_BAD_PROBABILITY",))
    if abs(sum(vals.values()) - 1.0) > PROB_SUM_TOLERANCE:  # type: ignore[arg-type]
        return Outcome("ABSTAIN", None, ("G2_PROBABILITY_SUM",))
    ranked = sorted(vals.items(), key=lambda kv: (-kv[1], kv[0]))  # type: ignore[operator]
    top1 = ranked[0][1] or 0.0
    margin = top1 - (ranked[1][1] or 0.0 if len(ranked) > 1 else 0.0)
    if top1 >= t.top1_min and margin >= t.margin_min:
        return Outcome("SURE", ranked[0][0], (), top1, margin)
    return Outcome("ABSTAIN", None, ("G2_BELOW_THRESHOLD",), top1, margin)


def yes_no_decision(p_yes: Any, yes_min: float | None, no_max: float | None) -> Outcome:
    """G3. YES at or above ``yes_min``, NO at or below ``no_max``, the band between abstains. Null abstains."""
    if yes_min is None or no_max is None:
        return Outcome("ABSTAIN", None, ("G3_THRESHOLD_UNCALIBRATED",))
    if no_max >= yes_min:
        return Outcome("ABSTAIN", None, ("G3_THRESHOLDS_OVERLAP",))
    p = _prob(p_yes)
    if p is None:
        return Outcome("ABSTAIN", None, ("G3_BAD_PROBABILITY",))
    if p >= yes_min:
        return Outcome("YES", "yes", (), p)
    if p <= no_max:
        return Outcome("NO", "no", (), p)
    return Outcome("ABSTAIN", None, ("G3_IN_BAND",), p)


@dataclass(frozen=True)
class LossMatrix:
    """Asymmetric costs, supplied by the caller (any one unit, e.g. micro-USD-equivalent). Never defaulted."""

    cost_false_yes: float  # acted on YES, truth was no
    cost_false_no: float  # acted on NO, truth was yes
    cost_escalate: float  # took the safer, more expensive path


def expected_loss_decision(p_yes: Any, loss: LossMatrix | None) -> Outcome:
    """G4. Lowest expected loss of {YES, NO, ESCALATE}; a tie goes to ESCALATE (the safer path)."""
    p = _prob(p_yes)
    if loss is None:
        return Outcome("ESCALATE", None, ("G4_NO_LOSS_MATRIX",), p)
    costs = (loss.cost_false_yes, loss.cost_false_no, loss.cost_escalate)
    if p is None or any(isinstance(c, bool) or not isinstance(c, (int, float)) or not math.isfinite(c) or c < 0
                        for c in costs):
        return Outcome("ESCALATE", None, ("G4_BAD_INPUT",), p)
    options = (("ESCALATE", None, loss.cost_escalate), ("YES", "yes", (1 - p) * loss.cost_false_yes),
               ("NO", "no", p * loss.cost_false_no))
    best = min(options, key=lambda o: (o[2], o[0] != "ESCALATE"))  # ties: ESCALATE first
    return Outcome(best[0], best[1], (), p)


# ---- G5 fail-up, G6 re-ask --------------------------------------------------------------------------------

def fail_up(candidate: str | None, ladder: Sequence[str], doubts: Sequence[str]) -> str:
    """Any doubt, or a candidate that is not on the ladder, takes the last (safest, most expensive) rung."""
    if not ladder:
        raise ValueError("ladder must not be empty")
    return candidate if candidate is not None and candidate in ladder and not doubts else ladder[-1]


def reask_allowed(calls_made: int, planned: bool, max_calls: int) -> bool:
    """G6. At most one re-ask, only when planned up front, and never past what the cap reservation covers."""
    return planned and 1 <= calls_made <= MAX_REASK and calls_made < max_calls


# ---- decision ---------------------------------------------------------------------------------------------

@dataclass(frozen=True)
class Policy:
    kind: str  # "choice" | "yesno" | "expected_loss"
    choice: ChoiceThresholds = ChoiceThresholds()
    yes_min: float | None = None
    no_max: float | None = None
    loss: LossMatrix | None = None
    route_map: Mapping[str, str] = field(default_factory=dict)  # outcome label -> ladder rung
    ladder: Sequence[str] = DEFAULT_LADDER


@dataclass(frozen=True)
class Observation:
    """What the caller saw: usage per provider call actually made, plus the last call's parsed answer."""

    usages: Sequence[Usage]
    probabilities: Mapping[str, Any] | None = None
    p_yes: Any = None


@dataclass(frozen=True)
class GatewayDecision:
    schema: str
    mode: str
    authority: str
    calibration: str
    state: str  # REFUSED | DISABLED | DECIDED | REASK | ERROR_OVERSPEND
    reasons: tuple[str, ...]
    outcome: str | None
    champion_route: str
    recommended_route: str
    executed_route: str  # always the champion
    reask: bool
    cost: CostRecord


def _refusal(pre: PreCall, request: GatewayRequest) -> GatewayDecision:
    state = "DISABLED" if pre.mode == MODE_DISABLED else "REFUSED"
    return GatewayDecision(SCHEMA, pre.mode, AUTHORITY, CALIBRATION, state, pre.reasons, None,
                           request.champion_route, request.champion_route, request.champion_route, False, pre.cost)


def decide(pre: PreCall, request: GatewayRequest, observation: Observation | None, policy: Policy) -> GatewayDecision:
    """G2/G3/G4 -> G6 -> G5. Not allowed or no call made: champion, zero-cost record. Never raises on bad data."""
    if not pre.allowed:
        return _refusal(pre, request)
    usages = tuple(observation.usages) if observation else ()
    cost = _cost(usages, request.pin, request.cap_reservation_id, pre.max_calls)
    ladder = tuple(policy.ladder)
    champion = request.champion_route

    def done(state: str, reasons: tuple[str, ...], outcome: str | None, route: str, reask: bool = False):
        return GatewayDecision(SCHEMA, pre.mode, AUTHORITY, CALIBRATION, state, reasons, outcome, champion, route,
                               champion, reask, cost)

    if cost.calls > pre.max_calls:  # more calls than the reservation covers: accounted, then safest route
        return done("ERROR_OVERSPEND", ("G8_CALLS_EXCEED_RESERVATION",), None, fail_up(None, ladder, ("x",)))
    if observation is None or not usages:
        return done("DECIDED", ("G5_NO_CALL_MADE",), None, fail_up(None, ladder, ("no answer",)))
    if cost.spend_micro_usd < 0:
        return done("DECIDED", ("G8_SPEND_UNKNOWN",), None, fail_up(None, ladder, ("spend unknown",)))
    if policy.kind == "choice":
        out = choice_decision(observation.probabilities, policy.choice)
    elif policy.kind == "yesno":
        out = yes_no_decision(observation.p_yes, policy.yes_min, policy.no_max)
    elif policy.kind == "expected_loss":
        out = expected_loss_decision(observation.p_yes, policy.loss)
    else:
        out = Outcome("ABSTAIN", None, ("G2_UNKNOWN_POLICY",))
    unsure = out.state in ("ABSTAIN", "ESCALATE")
    if unsure and reask_allowed(cost.calls, request.reask_planned, pre.max_calls):
        return done("REASK", out.reasons, None, fail_up(None, ladder, ("reask",)), reask=True)
    candidate = policy.route_map.get(out.label or "") if not unsure else None
    route = fail_up(candidate, ladder, out.reasons if unsure else ())
    return done("DECIDED", out.reasons, out.label, route)


# ---- G8 shadow ledger -------------------------------------------------------------------------------------

def ledger_row(decision: GatewayDecision, page: Mapping[str, Any]) -> dict[str, Any]:
    """One JSON-able row. Ids and hashes only: never image bytes, text, filenames or the pin's secrets."""
    c = decision.cost
    return {
        "schemaVersion": decision.schema, "mode": decision.mode, "authority": decision.authority,
        "calibration": decision.calibration, "state": decision.state, "reasonCodes": list(decision.reasons),
        "outcome": decision.outcome, "championRoute": decision.champion_route,
        "recommendedRoute": decision.recommended_route, "executedRoute": decision.executed_route,
        "reask": decision.reask, "pageIndex0": page.get("page_index0"), "imageSha256": page.get("image_sha256"),
        "capReservationId": c.cap_reservation_id, "calls": c.calls, "maxCalls": c.max_calls,
        "inputTokens": c.input_tokens, "outputTokens": c.output_tokens, "spendMicroUsd": c.spend_micro_usd,
    }


def settle(decision: GatewayDecision, page: Mapping[str, Any], append: Callable[[dict[str, Any]], None]) -> CostRecord:
    """The caller's duty: append the row (spend included, even when 0) and get back the settled record."""
    row = ledger_row(decision, page)
    if not isinstance(row.get("spendMicroUsd"), int):
        raise TypeError("ledger row without spendMicroUsd refused")
    append(row)
    return replace(decision.cost, settled=True)


def row_digest(row: Mapping[str, Any]) -> str:
    """Deterministic digest of a ledger row (sorted keys), for receipts that cite it."""
    return hashlib.sha256(json.dumps(row, sort_keys=True, ensure_ascii=False).encode()).hexdigest()
