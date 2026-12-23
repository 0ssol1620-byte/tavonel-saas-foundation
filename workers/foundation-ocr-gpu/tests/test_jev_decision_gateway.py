"""Jev Decision Gateway G0-G8: contract tests. Offline, no provider, no key, no network, no clock."""

from __future__ import annotations

import ast
import json
import subprocess
import sys
from dataclasses import replace
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

import jev_decision_gateway as gw

SHA = "a" * 64
ON = {gw.ENV_ENABLED: "true"}
PIN = {
    "model_id": "mistral-small-2603", "response_model": "mistral-small-2603-2026-12", "prompt_sha256": SHA,
    "schema_sha256": "b" * 64,
    "price_snapshot": {"date": "2026-12-17", "revision": "fixture-1", "prompt_usd_per_token": "0.0000000126",
                       "completion_usd_per_token": "0.000000050"},
}
PAGE = {"private": False, "sensitive": False, "injection_suspect": False, "image_png": b"x" * 100,
        "page_index0": 3, "image_sha256": SHA, "champion_route": "raster"}
TH = gw.ChoiceThresholds(0.6, 0.2)
LOSS = gw.LossMatrix(cost_false_yes=10.0, cost_false_no=10.0, cost_escalate=2.0)


def req(**kw):
    base = {"page": PAGE, "pin": PIN, "flag": True, "cap_reservation_id": "cap-1", "champion_route": "raster"}
    return gw.GatewayRequest(**(base | kw))


# ---- G7 kill switch ----
@pytest.mark.parametrize("env", [None, {}, {gw.ENV_ENABLED: "false"}, {gw.ENV_ENABLED: "TRUE"}, {gw.ENV_ENABLED: "1"}])
def test_g7_default_and_non_true_values_are_disabled(env):
    assert gw.gateway_mode(env) == gw.MODE_DISABLED


def test_g7_only_exact_true_is_shadow_and_there_is_no_active_mode():
    assert gw.gateway_mode(ON) == gw.MODE_SHADOW
    assert {gw.MODE_DISABLED, gw.MODE_SHADOW} == {"DISABLED", "SHADOW"}


def test_g7_disabled_blocks_before_admission_and_pin():
    pre = gw.pre_call(req(pin=None, flag=False), {})  # would fail G0 and G1 too: the switch answers first
    assert (pre.allowed, pre.reasons, pre.max_calls) == (False, ("G7_KILL_SWITCH_OFF",), 0)
    d = gw.decide(pre, req(), None, gw.Policy("choice"))
    assert d.state == "DISABLED" and d.cost == gw.ZERO_COST and d.recommended_route == "raster"


# ---- G0 admission ----
def test_g0_accepts_a_clean_public_page():
    assert gw.admission(req()) == gw.Check(True, ())


@pytest.mark.parametrize("patch,code", [
    ({"private": True}, "G0_PRIVACY_REFUSED_OR_UNKNOWN"),
    ({"sensitive": True}, "G0_PRIVACY_REFUSED_OR_UNKNOWN"),
    ({"injection_suspect": True}, "G0_INJECTION_SUSPECT_OR_UNKNOWN"),
    ({"image_png": b"x" * (gw.MAX_IMAGE_BYTES + 1)}, "G0_PAGE_TOO_LARGE"),
    ({"image_png": b""}, "G0_SIZE_UNKNOWN"),
])
def test_g0_rejects(patch, code):
    assert code in gw.admission(req(page={**PAGE, **patch})).reasons


@pytest.mark.parametrize("missing,code", [
    ("private", "G0_PRIVACY_REFUSED_OR_UNKNOWN"), ("sensitive", "G0_PRIVACY_REFUSED_OR_UNKNOWN"),
    ("injection_suspect", "G0_INJECTION_SUSPECT_OR_UNKNOWN"), ("image_png", "G0_SIZE_UNKNOWN"),
])
def test_g0_unknown_is_refused_not_assumed_safe(missing, code):
    page = {k: v for k, v in PAGE.items() if k != missing}
    assert code in gw.admission(req(page=page)).reasons


def test_g0_size_from_declared_bytes_when_no_image_is_attached():
    page = {k: v for k, v in PAGE.items() if k != "image_png"} | {"image_size_bytes": 5}
    assert gw.admission(req(page=page)).ok


def test_g0_flag_off_and_cap_reservation_missing():
    assert "G0_FLAG_OFF" in gw.admission(req(flag=False)).reasons
    for cap in (None, "", "  "):
        assert "G0_NO_CAP_RESERVATION" in gw.admission(req(cap_reservation_id=cap)).reasons


def test_g0_size_limit_matches_the_gate_module():
    import jev_gate
    assert gw.MAX_IMAGE_BYTES == jev_gate.MAX_IMAGE_BYTES
    assert gw.CALIBRATION == jev_gate.CALIBRATION and gw.AUTHORITY == jev_gate.AUTHORITY


# ---- G1 pin ----
def test_g1_complete_pin_passes():
    assert gw.pin_check(PIN).ok


@pytest.mark.parametrize("drop", ["model_id", "prompt_sha256", "schema_sha256", "price_snapshot"])
def test_g1_missing_field_fails_closed(drop):
    pin = {k: v for k, v in PIN.items() if k != drop}
    assert not gw.pin_check(pin).ok


def test_g1_none_and_non_mapping_fail_closed():
    assert gw.pin_check(None).reasons == ("G1_PIN_MISSING",)
    assert gw.pin_check("pinned").reasons == ("G1_PIN_MISSING",)  # type: ignore[arg-type]


@pytest.mark.parametrize("patch,code", [
    ({"model_id": "[U]"}, "G1_MODEL_ID"),
    ({"prompt_sha256": "A" * 64}, "G1_PROMPT_SHA"),
    ({"schema_sha256": "abc"}, "G1_SCHEMA_SHA"),
    ({"response_model": "other/model"}, "G1_MODEL_DRIFT"),
])
def test_g1_bad_values(patch, code):
    assert code in gw.pin_check({**PIN, **patch}).reasons


@pytest.mark.parametrize("snap_patch,code", [
    ({"date": "2026-13-40"}, "G1_PRICE_DATE"), ({"date": None}, "G1_PRICE_DATE"),
    ({"revision": ""}, "G1_PRICE_VALUES"), ({"prompt_usd_per_token": 0}, "G1_PRICE_VALUES"),
    ({"completion_usd_per_token": "nan"}, "G1_PRICE_VALUES"), ({"prompt_usd_per_token": True}, "G1_PRICE_VALUES"),
])
def test_g1_price_snapshot_must_be_real(snap_patch, code):
    pin = {**PIN, "price_snapshot": {**PIN["price_snapshot"], **snap_patch}}
    assert code in gw.pin_check(pin).reasons


def test_g1_failure_blocks_the_call_with_zero_cost():
    pre = gw.pre_call(req(pin={**PIN, "schema_sha256": None}), ON)
    assert not pre.allowed and pre.max_calls == 0 and pre.cost.calls == 0 and pre.cost.spend_micro_usd == 0
    assert "G1_SCHEMA_SHA" in pre.reasons


def test_pre_call_allowed_bounds_the_calls_to_what_was_planned():
    assert gw.pre_call(req(), ON).max_calls == 1
    pre = gw.pre_call(req(reask_planned=True), ON)
    assert (pre.allowed, pre.max_calls, pre.cost.cap_reservation_id) == (True, 2, "cap-1")


# ---- G2 choice ----
def test_g2_null_thresholds_abstain_even_on_a_certain_answer():
    o = gw.choice_decision({"a": 1.0, "b": 0.0}, gw.ChoiceThresholds())
    assert (o.state, o.reasons) == ("ABSTAIN", ("G2_THRESHOLD_UNCALIBRATED",))
    assert gw.choice_decision({"a": 1.0}, gw.ChoiceThresholds(0.6, None)).state == "ABSTAIN"


def test_g2_sure_when_top1_and_margin_clear():
    o = gw.choice_decision({"a": 0.8, "b": 0.15, "c": 0.05}, TH)
    assert (o.state, o.label) == ("SURE", "a") and o.margin == pytest.approx(0.65)


@pytest.mark.parametrize("probs", [{"a": 0.5, "b": 0.45, "c": 0.05}, {"a": 0.55, "b": 0.3, "c": 0.15}])
def test_g2_below_threshold_abstains(probs):
    assert gw.choice_decision(probs, TH).reasons == ("G2_BELOW_THRESHOLD",)


@pytest.mark.parametrize("probs,code", [
    (None, "G2_NO_ANSWER"), ({}, "G2_NO_ANSWER"), ({"a": 1.5, "b": -0.5}, "G2_BAD_PROBABILITY"),
    ({"a": float("nan"), "b": 0.5}, "G2_BAD_PROBABILITY"), ({"a": 0.3, "b": 0.3}, "G2_PROBABILITY_SUM"),
])
def test_g2_malformed_answer_abstains(probs, code):
    assert gw.choice_decision(probs, TH).reasons == (code,)


def test_g2_tie_is_deterministic():
    assert gw.choice_decision({"b": 0.5, "a": 0.5}, gw.ChoiceThresholds(0.5, 0.0)).label == "a"


# ---- G3 yes/no ----
def test_g3_yes_no_and_band():
    assert gw.yes_no_decision(0.9, 0.8, 0.2).state == "YES"
    assert gw.yes_no_decision(0.1, 0.8, 0.2).state == "NO"
    assert gw.yes_no_decision(0.5, 0.8, 0.2).reasons == ("G3_IN_BAND",)


def test_g3_null_overlapping_or_bad_input_abstains():
    assert gw.yes_no_decision(0.99, None, 0.2).reasons == ("G3_THRESHOLD_UNCALIBRATED",)
    assert gw.yes_no_decision(0.99, 0.5, 0.6).reasons == ("G3_THRESHOLDS_OVERLAP",)
    assert gw.yes_no_decision("yes", 0.8, 0.2).reasons == ("G3_BAD_PROBABILITY",)


# ---- G4 expected loss ----
def test_g4_picks_lowest_expected_loss_with_asymmetric_costs():
    assert gw.expected_loss_decision(0.99, LOSS).state == "YES"  # 0.1 < 2
    assert gw.expected_loss_decision(0.01, LOSS).state == "NO"
    assert gw.expected_loss_decision(0.5, LOSS).state == "ESCALATE"  # 5 vs 2
    cheap_yes = gw.LossMatrix(cost_false_yes=1.0, cost_false_no=100.0, cost_escalate=2.0)
    assert gw.expected_loss_decision(0.6, cheap_yes).state == "YES"  # yes 0.4, no 60
    assert gw.expected_loss_decision(0.4, cheap_yes).state == "YES"  # asymmetry alone, no other change


def test_g4_tie_goes_to_the_safer_path():
    assert gw.expected_loss_decision(0.5, gw.LossMatrix(4.0, 4.0, 2.0)).state == "ESCALATE"  # yes = no = escalate = 2.0


@pytest.mark.parametrize("loss", [None, gw.LossMatrix(-1.0, 1.0, 1.0), gw.LossMatrix(float("inf"), 1.0, 1.0)])
def test_g4_missing_or_invalid_costs_escalate(loss):
    assert gw.expected_loss_decision(0.99, loss).state == "ESCALATE"


def test_g4_bad_probability_escalates():
    assert gw.expected_loss_decision(2.0, LOSS).reasons == ("G4_BAD_INPUT",)


# ---- G5 fail-up ----
def test_g5_no_doubt_keeps_a_ladder_candidate_any_doubt_goes_to_safest():
    assert gw.fail_up("native", gw.DEFAULT_LADDER, ()) == "native"
    assert gw.fail_up("native", gw.DEFAULT_LADDER, ("margin",)) == "champion"
    assert gw.fail_up(None, gw.DEFAULT_LADDER, ()) == "champion"
    assert gw.fail_up("nonsense", gw.DEFAULT_LADDER, ()) == "champion"


def test_g5_empty_ladder_is_an_error_not_a_guess():
    with pytest.raises(ValueError):
        gw.fail_up("native", (), ())


# ---- G6 re-ask ----
@pytest.mark.parametrize("calls,planned,max_calls,expected", [
    (1, True, 2, True), (1, False, 1, False), (2, True, 2, False), (0, True, 2, False), (1, True, 1, False),
])
def test_g6_reask_bounds(calls, planned, max_calls, expected):
    assert gw.reask_allowed(calls, planned, max_calls) is expected


def _run(policy, obs, **kw):
    r = req(**kw)
    return gw.decide(gw.pre_call(r, ON), r, obs, policy)


U = (gw.Usage(1000, 10),)
CHOICE = gw.Policy("choice", choice=TH, route_map={"a": "native"})


def test_decide_choice_sure_routes_by_map_but_never_executes_it():
    d = _run(CHOICE, gw.Observation(U, probabilities={"a": 0.9, "b": 0.1}))
    assert (d.state, d.outcome, d.recommended_route, d.executed_route) == ("DECIDED", "a", "native", "raster")


def test_decide_unmapped_label_and_abstain_fail_up():
    d = _run(CHOICE, gw.Observation(U, probabilities={"zzz": 0.9, "b": 0.1}))
    assert d.recommended_route == "champion"
    d = _run(CHOICE, gw.Observation(U, probabilities={"a": 0.5, "b": 0.5}))
    assert d.recommended_route == "champion" and d.executed_route == "raster"


def test_decide_uncalibrated_policy_never_recommends_a_cheaper_route():
    d = _run(gw.Policy("choice", route_map={"a": "native"}), gw.Observation(U, probabilities={"a": 1.0}))
    assert d.recommended_route == "champion" and d.calibration == "UNCALIBRATED" and d.authority == "R1_SHADOW"


def test_decide_reask_once_then_fail_up():
    pol = gw.Policy("yesno", yes_min=0.8, no_max=0.2, route_map={"yes": "native"})
    first = _run(pol, gw.Observation(U, p_yes=0.5), reask_planned=True)
    assert first.state == "REASK" and first.reask and first.cost.calls == 1
    second = _run(pol, gw.Observation(U * 2, p_yes=0.5), reask_planned=True)
    assert second.state == "DECIDED" and not second.reask and second.recommended_route == "champion"
    assert second.cost.calls == 2 and second.cost.max_calls == 2


def test_decide_no_reask_when_not_planned():
    pol = gw.Policy("yesno", yes_min=0.8, no_max=0.2)
    assert not _run(pol, gw.Observation(U, p_yes=0.5)).reask


def test_decide_more_calls_than_reserved_is_accounted_and_fails_up():
    d = _run(CHOICE, gw.Observation(U * 3, probabilities={"a": 0.9, "b": 0.1}))
    assert d.state == "ERROR_OVERSPEND" and d.recommended_route == "champion" and d.cost.calls == 3


def test_decide_expected_loss_policy():
    pol = gw.Policy("expected_loss", loss=LOSS, route_map={"yes": "native"})
    assert _run(pol, gw.Observation(U, p_yes=0.99)).recommended_route == "native"
    assert _run(pol, gw.Observation(U, p_yes=0.5)).recommended_route == "champion"


def test_decide_unknown_policy_kind_abstains():
    assert _run(gw.Policy("vibes"), gw.Observation(U, p_yes=0.99)).recommended_route == "champion"


def test_decide_no_observation_means_champion_and_zero_calls():
    d = _run(CHOICE, None)
    assert d.recommended_route == "champion" and d.cost.calls == 0 and d.cost.spend_micro_usd == 0


# ---- G8 cost record + ledger ----
def test_cost_is_computed_from_the_pinned_price_snapshot():
    d = _run(CHOICE, gw.Observation((gw.Usage(1000, 100),), probabilities={"a": 0.9, "b": 0.1}))
    # 1000 * 1.26e-8 + 100 * 5e-8 = 1.76e-5 USD = 17.6 -> 18 micro-USD (ceil)
    assert (d.cost.input_tokens, d.cost.output_tokens, d.cost.spend_micro_usd) == (1000, 100, 18)


def test_every_path_returns_a_cost_record():
    paths = [
        gw.decide(gw.pre_call(req(), {}), req(), None, CHOICE),
        gw.decide(gw.pre_call(req(flag=False), ON), req(flag=False), None, CHOICE),
        gw.decide(gw.pre_call(req(pin=None), ON), req(pin=None), None, CHOICE),
        _run(CHOICE, None),
        _run(CHOICE, gw.Observation(U, probabilities={"a": 0.9, "b": 0.1})),
        _run(CHOICE, gw.Observation(U * 3)),
    ]
    assert all(isinstance(d.cost, gw.CostRecord) and isinstance(d.cost.spend_micro_usd, int) for d in paths)
    assert [d.cost.settled for d in paths] == [False] * len(paths)


def test_calls_without_a_pinned_price_record_unknown_spend_and_fail_up():
    r = req()
    pre = gw.pre_call(r, ON)
    broken = replace(r, pin={**PIN, "price_snapshot": None})
    d = gw.decide(pre, broken, gw.Observation(U, probabilities={"a": 0.9, "b": 0.1}), CHOICE)
    assert d.cost.spend_micro_usd == -1 and d.recommended_route == "champion" and "G8_SPEND_UNKNOWN" in d.reasons


def test_settle_appends_one_row_with_spend_even_for_a_zero_call_decision():
    rows: list[dict] = []
    d = gw.decide(gw.pre_call(req(), {}), req(), None, CHOICE)
    cost = gw.settle(d, PAGE, rows.append)
    assert cost.settled and len(rows) == 1 and rows[0]["spendMicroUsd"] == 0 and rows[0]["calls"] == 0
    d2 = _run(CHOICE, gw.Observation(U, probabilities={"a": 0.9, "b": 0.1}))
    gw.settle(d2, PAGE, rows.append)
    assert len(rows) == 2 and rows[1]["spendMicroUsd"] > 0 and rows[1]["executedRoute"] == "raster"


def test_ledger_row_carries_no_page_content_or_secrets():
    d = _run(CHOICE, gw.Observation(U, probabilities={"a": 0.9, "b": 0.1}))
    blob = json.dumps(gw.ledger_row(d, PAGE))
    assert "xxxx" not in blob and "image_png" not in blob and "model_id" not in blob
    assert json.loads(blob)["imageSha256"] == SHA and json.loads(blob)["capReservationId"] == "cap-1"


def test_outputs_are_deterministic():
    a = _run(CHOICE, gw.Observation(U, probabilities={"a": 0.9, "b": 0.1}))
    b = _run(CHOICE, gw.Observation(U, probabilities={"a": 0.9, "b": 0.1}))
    assert a == b and gw.row_digest(gw.ledger_row(a, PAGE)) == gw.row_digest(gw.ledger_row(b, PAGE))


# ---- no network / no I/O ----
BANNED = {"httpx", "requests", "urllib", "urllib3", "socket", "http", "aiohttp", "subprocess", "os", "time",
          "random", "threading", "pathlib", "shutil", "ssl", "asyncio"}


def test_module_imports_no_network_io_or_clock():
    tree = ast.parse((ROOT / "jev_decision_gateway.py").read_text(encoding="utf-8"))
    names = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            names |= {a.name.split(".")[0] for a in node.names}
        elif isinstance(node, ast.ImportFrom) and node.module:
            names.add(node.module.split(".")[0])
    assert not names & BANNED, names & BANNED
    src = (ROOT / "jev_decision_gateway.py").read_text(encoding="utf-8")
    assert not any(t in src for t in (".now(", ".today(", "time.time", "getenv", "environ", "open("))


def test_importing_the_module_loads_no_http_client():
    code = ("import sys; sys.path.insert(0, sys.argv[1]); import jev_decision_gateway; "
            "bad = [m for m in ('httpx','requests','urllib3','socket') if m in sys.modules]; "
            "sys.exit(1 if bad else 0)")
    assert subprocess.run([sys.executable, "-I", "-c", code, str(ROOT)], timeout=60, check=False).returncode == 0


def test_settle_refuses_a_row_that_lost_its_spend_field(monkeypatch):
    d = _run(CHOICE, None)
    monkeypatch.setattr(gw, "ledger_row", lambda *_: {"calls": 1})
    with pytest.raises(TypeError):
        gw.settle(d, PAGE, lambda row: None)
