"""J01/J04 wiring: default off, no ungated path, one gateway row per call, OCR receipts byte-identical."""

import io
import json
import re
import sys
from pathlib import Path

import pypdfium2 as pdfium
import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(Path(__file__).resolve().parent))
import app  # noqa: E402
import jev_docstruct  # noqa: E402
import jev_docstruct_shadow as j01  # noqa: E402
import jev_gate  # noqa: E402
import jev_pagedup  # noqa: E402
import jev_pagedup_shadow as j04  # noqa: E402
from test_jev_postocr_failup import PNG  # noqa: E402

LADDERS = [(j01, jev_docstruct), (j04, jev_pagedup)]
FLAGS = {"private": False, "sensitive": False, "injection_suspect": False}
PAGES = [{"page_index0": i, "champion_route": "raster", "image_png": PNG, "image_sha256": f"sha{i}", **FLAGS}
         for i in range(2)]
TEXT = "SECRET-WORD alpha beta gamma delta epsilon"
REGIONS = [{"pageIndex0": i, "text": TEXT} for i in range(2)]
CORE8 = [{"state": "SCORED"}, {"state": "SCORED"}]
CONTEXT = {"mode": "shadow", "capReservationId": "res-1", "maxPages": 2,
           "docstructMaxCalls": 1, "pagedupMaxCalls": 1}
CAPS = [(j01, "docstructMaxCalls", "DOCSTRUCT", 17), (j04, "pagedupMaxCalls", "PAGEDUP", 6)]  # > 1 batch each


def _env(tmp_path, s, **over):
    env = {s.ENV_FLAG: "true", s.ENV_GATEWAY: "true", s.ENV_LEDGER: str(tmp_path / "r.jsonl"),
           s.ENV_GATEWAY_LEDGER: str(tmp_path / "g.jsonl"), "TAVONEL_JEV_OPENGATEWAY_API_KEY": "fake-key",
           "TAVONEL_JEV_OPENGATEWAY_BASE_URL": "https://example.invalid"}
    env.update(over)
    return env


def _post(sent, model=jev_gate.GATE_MODEL_ID):
    def post(payload, **_kwargs):
        sent.append(payload)
        answers = {q: {"probabilities": {"OTHER": 1.0} if q.endswith("page_structure") else {"yes": 0.5}}
                   for q in payload["questions"]}
        return 200, {"model": model, "answers": answers, "usage": {"input_tokens": 100_000}}, 1

    return post


def _rows(path):
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()]


@pytest.mark.parametrize("s,module", LADDERS)
@pytest.mark.parametrize("missing", ["ENV_FLAG", "ENV_GATEWAY", "ENV_LEDGER", "ENV_GATEWAY_LEDGER"])
def test_default_off_means_no_thread_no_import_no_file(tmp_path, monkeypatch, s, module, missing):
    monkeypatch.delitem(sys.modules, module.__name__)
    env = _env(tmp_path, s)
    del env[getattr(s, missing)]
    started, sent = [], []
    assert not s.schedule(PAGES, REGIONS, CONTEXT, CORE8, env=env, start=started.append, post=_post(sent))
    assert not started and not sent and not list(tmp_path.iterdir())
    assert module.__name__ not in sys.modules


@pytest.mark.parametrize("s,module", LADDERS)
@pytest.mark.parametrize("value", ["1", "TRUE", "yes", ""])
def test_only_the_exact_string_true_switches_on(tmp_path, s, module, value):
    env = _env(tmp_path, s, **{s.ENV_FLAG: value})
    assert not s.schedule(PAGES, REGIONS, CONTEXT, CORE8, env=env, start=lambda f: f())


@pytest.mark.parametrize("s,module", LADDERS)
def test_one_gateway_row_per_call_with_placement_and_no_content(tmp_path, s, module):
    sent = []
    before = [dict(p) for p in PAGES]
    assert s.schedule(PAGES, REGIONS, CONTEXT, CORE8, env=_env(tmp_path, s), start=lambda f: f(), post=_post(sent))
    assert PAGES == before
    calls = [r for r in _rows(tmp_path / "g.jsonl") if "callOutcome" in r]
    assert len(calls) == len(sent) == 1
    assert calls[0]["placement"] == module.PLACEMENT and calls[0]["callOutcome"] == "OK"
    assert isinstance(calls[0]["spendMicroUsd"], int) and calls[0]["spendMicroUsd"] > 0
    assert s.pin()["prompt_sha256"] == module.PROMPT_SHA256
    assert any(r.get("state") == "SCORED" for r in _rows(tmp_path / "r.jsonl"))
    ledgers = (tmp_path / "r.jsonl").read_text() + (tmp_path / "g.jsonl").read_text()
    assert "SECRET-WORD" not in ledgers and "fake-key" not in ledgers and "iVBOR" not in ledgers
    assert "secret-word" not in ledgers and "secret-word" not in json.dumps(sent).lower()


@pytest.mark.parametrize("s,module", LADDERS)
def test_model_drift_is_discarded(tmp_path, s, module):
    s.schedule(PAGES, REGIONS, CONTEXT, CORE8, env=_env(tmp_path, s), start=lambda f: f(),
               post=_post([], model="sionic-ai/jev-omni-v2"))
    states = {r.get("state") for r in _rows(tmp_path / "r.jsonl")}
    assert "ERROR_CONTRACT" in states and "SCORED" not in states


@pytest.mark.parametrize("s,module", LADDERS)
def test_today_s_pages_without_admission_flags_send_nothing(tmp_path, s, module):
    pages = [{k: v for k, v in p.items() if k not in FLAGS} for p in PAGES]
    sent = []
    s.schedule(pages, REGIONS, CONTEXT, CORE8, env=_env(tmp_path, s), start=lambda f: f(), post=_post(sent))
    assert not sent and not (tmp_path / "g.jsonl").exists()
    assert "HOLD_INADMISSIBLE" in {r.get("state") for r in _rows(tmp_path / "r.jsonl")}


@pytest.mark.parametrize("s,module", LADDERS)
def test_pages_core8_did_not_score_are_left_out(tmp_path, s, module):
    sent = []
    core8 = [{"state": "SCORED"}, {"state": "SKIPPED"}]
    s.schedule(PAGES, REGIONS, CONTEXT, core8, env=_env(tmp_path, s), start=lambda f: f(), post=_post(sent))
    assert sum(len(p["images"]) for p in sent) == (1 if s is j01 else 0)


@pytest.mark.parametrize("s,module", LADDERS)
def test_a_failure_becomes_one_type_name_row(tmp_path, monkeypatch, s, module):
    def boom(*_args, **_kwargs):
        raise KeyError("SECRET-WORD")

    monkeypatch.setattr(module, "evaluate_docstruct" if s is j01 else "evaluate_pagedup", boom)
    assert s.schedule(PAGES, REGIONS, CONTEXT, CORE8, env=_env(tmp_path, s), start=lambda f: f())
    rows = _rows(tmp_path / "r.jsonl")
    assert [(r["state"], r["reasonCodes"]) for r in rows] == [("ERROR_WIRING", ["KeyError"])]


def _pdf():
    document = pdfium.PdfDocument.new()
    for _ in range(2):
        document.new_page(100, 100)
    buffer = io.BytesIO()
    document.save(buffer)
    document.close()
    return buffer.getvalue()


def test_gate_receipts_are_byte_identical_off_on_and_broken(tmp_path, monkeypatch):
    def scored(pages, _context):
        return [{"state": "SCORED", "pageIndex0": p["page_index0"]} for p in pages]

    monkeypatch.setattr(jev_gate, "evaluate_shadow", scored)
    monkeypatch.setattr(jev_gate, "post_decisions", _post([]))
    ran = []
    for s, _ in LADDERS:
        monkeypatch.setattr(s, "_start_daemon", lambda fn: (ran.append(1), fn()))

    def answer():
        return json.dumps(app.gate_shadow_receipts(_pdf(), [], range(2), dict(CONTEXT), None)).encode()

    off = answer()
    assert not ran
    for s, _ in LADDERS:
        for name, value in _env(tmp_path, s, **{s.ENV_LEDGER: str(tmp_path / f"{s.__name__}.jsonl")}).items():
            monkeypatch.setenv(name, value)
    assert answer() == off and len(ran) == 2
    for s, _ in LADDERS:
        monkeypatch.setattr(s, "_start_daemon", lambda _fn: (_ for _ in ()).throw(RuntimeError("no thread")))
    assert answer() == off


def test_dockerfile_copies_every_local_module_app_imports():
    copied = (ROOT / "Dockerfile").read_text(encoding="utf-8")
    imported = re.findall(r"^import (jev_\w+)", (ROOT / "app.py").read_text(encoding="utf-8"), re.M)
    assert {"jev_docstruct_shadow", "jev_pagedup_shadow"} <= set(imported)
    for name in [*imported, "jev_docstruct", "jev_pagedup"]:
        assert re.search(rf"^COPY .*\b{name}\.py\b", copied, re.M), name


@pytest.mark.parametrize("signed,expected,admitted", [
    ({}, None, False),
    ({"injectionSuspect": True}, True, False),
    ({"injectionSuspect": False}, False, True),
])
def test_app_passes_signed_privacy_and_injection_facts(monkeypatch, signed, expected, admitted):
    seen = {}
    monkeypatch.setattr(jev_gate, "evaluate_shadow", lambda pages, _context: [])
    for s, _ in LADDERS:
        monkeypatch.setattr(s, "schedule", lambda pages, *_a, _s=s, **_k: seen.update({_s: pages}))
    context = {**CONTEXT, "private": False, "sensitive": False, **signed}
    app.gate_shadow_receipts(_pdf(), [], range(2), context, None)
    for s, module in LADDERS:
        page = seen[s][0]
        assert page["private"] is False and page["sensitive"] is False
        assert page["injection_suspect"] is expected and module.admissible(page) is admitted


def _many(count):
    """``count`` pages with equal text and distinct renders: J01 batches by 8 pages, J04 by 4 of the text pairs."""
    pages = [{**PAGES[0], "page_index0": i, "image_sha256": f"sha{i}"} for i in range(count)]
    regions = [{"pageIndex0": i, "text": TEXT} for i in range(count)]
    return pages, regions, [{"state": "SCORED"}] * count


def _run_capped(tmp_path, s, count, allowance, key):
    pages, regions, core8 = _many(count)
    context = {**CONTEXT, "maxPages": count, key: allowance}
    if allowance is None:
        del context[key]
    sent = []
    assert s.schedule(pages, regions, context, core8, env=_env(tmp_path, s), start=lambda f: f(), post=_post(sent))
    gateway = _rows(tmp_path / "g.jsonl") if (tmp_path / "g.jsonl").exists() else []
    return sent, [r for r in _rows(tmp_path / "r.jsonl") if r["state"] != "SUMMARY"], gateway


@pytest.mark.parametrize("s,key,prefix,count", CAPS)
@pytest.mark.parametrize("allowance", [None, 0, -1, True, "2"])
def test_no_reserved_calls_means_no_call(tmp_path, s, key, prefix, count, allowance):
    sent, receipts, gateway = _run_capped(tmp_path, s, count, allowance, key)
    assert not sent and not gateway
    assert {(r["state"], *r["reasonCodes"]) for r in receipts if r["state"] != "SKIPPED"
            or r["reasonCodes"] != ["PAGEDUP_PAIR_CAP"]} == {("SKIPPED", f"{prefix}_CAP_NOT_RESERVED")}


@pytest.mark.parametrize("s,key,prefix,count", CAPS)
def test_calls_stop_at_the_reserved_count(tmp_path, s, key, prefix, count):
    sent, receipts, gateway = _run_capped(tmp_path, s, count, 1, key)
    assert len(sent) == 1
    codes = [code for r in receipts for code in r["reasonCodes"]]
    assert f"{prefix}_CAP_EXHAUSTED" in codes and "GATEWAY_REFUSED" not in codes
    assert any(r["state"] == "SCORED" for r in receipts)
    assert gateway[-1]["extraCalls"] == 1 and gateway[-1]["capReservationCoversExtraCalls"] is True


@pytest.mark.parametrize("s,key,prefix,count", CAPS)
def test_the_reservation_is_per_request(tmp_path, s, key, prefix, count):
    for attempt in ("first", "second"):
        (tmp_path / attempt).mkdir()
        sent, _receipts, _gateway = _run_capped(tmp_path / attempt, s, count, 1, key)
        assert len(sent) == 1
