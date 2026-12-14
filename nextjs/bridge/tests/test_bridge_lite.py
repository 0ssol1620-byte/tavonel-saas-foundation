"""Offline tests for bridge-lite (WO-CN-24): quote client, typed approval, upload. Stdlib unittest, synthetic data only.

Run:  PYTHONUTF8=1 py -3.13 -I -X utf8 -m unittest discover -s nextjs/bridge/tests -p "test_bridge_lite.py" -v
The server is a fake on 127.0.0.1 that speaks the shapes of /api/v1/uploads/{quote,approval,capability,confirm,release} as read in
nextjs/app/api/uploads/*. No production call, no real key (the key below is made up and lives in a memory store), no file outside a
temporary directory. The real Windows credential store is touched once, under a random target that is deleted again.
"""
import hashlib
import io
import json
import os
import re
import socket
import sys
import threading
import time
import unittest
import uuid
from contextlib import redirect_stdout, redirect_stderr
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_bridge as T  # noqa: E402  (same helpers, same bridge module object)

bridge = T.bridge
Base = T.Base
NEXTJS = Path(__file__).resolve().parents[2]
KEY = "tvnl_live_" + "Zq8x7Lm9" * 4  # made up


def consent_text_version() -> str:
    """CONNECT_CONSENT_TEXT_VERSION as lib/connect/consent.ts declares it: the one source, so a bump there fails here, not in production."""
    found = re.search(r'CONNECT_CONSENT_TEXT_VERSION = "(connect-consent-v[^"]+)"', (NEXTJS / "lib/connect/consent.ts").read_text(encoding="utf-8"))
    assert found, "consent.ts has no CONNECT_CONSENT_TEXT_VERSION"
    return found.group(1)


class MemoryStore:
    def __init__(self, value=None):
        self.value = value

    def get(self):
        return self.value

    def set(self, value):
        self.value = value

    def delete(self):
        self.value = None


class Fake:
    """State and handler of the fake Foundation."""

    def __init__(self):
        self.approval_enabled = False
        self.fingerprint = "sha256:" + "a" * 64
        self.requests = []  # (method, path, authorization present, body bytes or dict)
        self.puts = {}  # documentId -> bytes
        self.documents = {}  # source key -> documentId
        self.approvals = {}
        self.fail_capability = {}  # nth capability (1-based) -> (status, code)
        self.capabilities = 0
        self.hold_credits = None  # override reservedCredits in a legacy capability
        self.drop_after_capability = False
        self.released = []
        self.on_put_done = None  # called after a PUT body was received in full
        self.on_capability = None  # called with the 1-based count when a capability is asked for

    def per_file(self, entry):
        image = entry["mimeType"].startswith("image/")
        pages = 1 if image else bridge.PAGE_CEILING  # an uncounted file is quoted at the ceiling, and the agent refuses any other figure
        return {"fileKey": entry["fileKey"], "pageBasis": "measured" if image else "unknown", "approvedMaxPages": pages,
                "reservedCredits": pages * 2, "maximumCredits": pages * 3}

    def quote_body(self, body):
        files = [self.per_file(e) for e in body["files"]]
        return {"code": "INTAKE_QUOTE", "clientManifestDigest": body["clientManifestDigest"], "pricingFingerprint": self.fingerprint, "metadataLimitBytes": 524288,
                "quote": {"maximumPages": sum(f["approvedMaxPages"] for f in files), "reservedCredits": sum(f["reservedCredits"] for f in files),
                          "maximumCredits": sum(f["maximumCredits"] for f in files), "estimatedUsd": 0.5, "maximumUsd": 0.75}, "files": files}


def handler_for(fake, port_box):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def _send(self, status, value=None):
            raw = json.dumps(value if value is not None else {}).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def _body(self):
            return self.rfile.read(int(self.headers.get("Content-Length") or 0))

        def do_GET(self):
            fake.requests.append(("GET", self.path, "authorization" in {k.lower() for k in self.headers}, None))
            if self.path.startswith("/api/v1/uploads/approval"):
                if not fake.approval_enabled:
                    return self._send(404, {"code": "INTAKE_APPROVAL_DISABLED"})
                key = self.path.split("attemptKey=")[1]
                if key in fake.approvals:
                    return self._send(200, {"code": "INTAKE_APPROVAL", "approval": fake.approvals[key]})
                return self._send(404, {"code": "INTAKE_APPROVAL_NOT_FOUND"})
            self._send(404)

        def do_PUT(self):
            raw = self._body()
            fake.requests.append(("PUT", self.path, "authorization" in {k.lower() for k in self.headers}, raw))
            fake.puts[self.path.rsplit("/", 1)[1]] = raw
            if fake.on_put_done:
                fake.on_put_done()
            self.send_response(200)
            self.send_header("Content-Length", "0")
            self.end_headers()

        def do_POST(self):
            raw = self._body()
            body = json.loads(raw) if raw else {}
            fake.requests.append(("POST", self.path, "authorization" in {k.lower() for k in self.headers}, body))
            path = self.path
            if path == "/api/v1/uploads/quote":
                return self._send(200, fake.quote_body(body))
            if path == "/api/v1/uploads/approval":
                if not fake.approval_enabled:
                    return self._send(404, {"code": "INTAKE_APPROVAL_DISABLED"})
                files = []
                for entry in body["files"]:
                    quote = fake.per_file(entry)
                    files.append({"fileKey": entry["fileKey"], "documentId": str(uuid.uuid4()), "fileState": "approved", "contentSha256": entry["contentSha256"],
                                  "byteLength": entry["byteLength"], "mimeType": entry["mimeType"], "approvedMaximumCredits": quote["maximumCredits"]})
                approval = {"approvalId": str(uuid.uuid4()), "attemptKey": body["attemptKey"], "clientManifestDigest": body["clientManifestDigest"],
                            "pricingFingerprint": body["pricingFingerprint"], "scopeDigest": "sha256:" + "b" * 64, "state": "approved", "expired": False,
                            "aggregateMaximumCredits": body["aggregateMaximumCredits"], "files": files}
                fake.approvals[body["attemptKey"]] = approval
                return self._send(200, {"code": "INTAKE_APPROVED", "approval": approval, "quote": {}})
            if path == "/api/v1/uploads/capability":
                fake.capabilities += 1
                if fake.on_capability:
                    fake.on_capability(fake.capabilities)
                if fake.capabilities in fake.fail_capability:
                    status, code = fake.fail_capability[fake.capabilities]
                    return self._send(status, {"code": code})
                port = port_box[0]
                if fake.drop_after_capability:
                    self.connection.close()
                    return
                key = self.headers.get("x-tavonel-source-idempotency-key")
                if "attemptKey" in body:
                    member = next(f for f in fake.approvals[body["attemptKey"]]["files"] if f["fileKey"] == body["fileKey"])
                    doc, hold, maximum = member["documentId"], member["approvedMaximumCredits"], member["approvedMaximumCredits"]
                else:
                    doc = fake.documents.setdefault(key, str(uuid.uuid4()))
                    hold = fake.hold_credits if fake.hold_credits is not None else (2 if body["declaredMimeType"].startswith("image/") else 160)
                    maximum = hold
                fake.requests[-1] = (*fake.requests[-1][:3], {**body, "_key": key})
                return self._send(200, {"code": "QUALIFIED", "documentId": doc, "objectKey": "x", "uploadUrl": f"http://127.0.0.1:{port}/put/{doc}", "expiresInSeconds": 300,
                                        "contentLength": body["requestedBytes"], "declaredMimeType": body["declaredMimeType"],
                                        "computeReservation": {"reservationId": str(uuid.uuid4()), "reservedCredits": hold, "maximumCredits": maximum}})
            if path == "/api/v1/uploads/confirm":
                doc = body["documentId"]
                if "fileKey" in body:
                    for approval in fake.approvals.values():
                        for member in approval["files"]:
                            if member["documentId"] == doc:
                                member["fileState"] = "confirmed"
                    return self._send(200, {"code": "UPLOAD_CONFIRMED", "result": {}, "approvedFile": {"fileState": "confirmed", "documentId": doc, "fileKey": body["fileKey"]}})
                return self._send(200, {"code": "UPLOAD_CONFIRMED", "result": {"status": "confirmed", "documentId": doc}})
            if path == "/api/v1/uploads/release":
                fake.released.append(body["documentId"])
                return self._send(200, {"code": "UPLOAD_CREDITS_RELEASED", "result": {}})
            self._send(404)

    return Handler


class LiteBase(Base):
    def setUp(self):
        super().setUp()
        self.fake = Fake()
        box = [0]
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), handler_for(self.fake, box))
        box[0] = self.server.server_address[1]
        self.base = f"http://127.0.0.1:{box[0]}"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.q, self.t = bridge.load_lite()
        self.t.STORE = MemoryStore(KEY)
        self.put("a/Salary-Plan-2026.docx", T.make_docx("Quarterly plan " + "x" * 3000))
        self.put("b/Board-Minutes.pdf", T.make_pdf_text("Board minutes"))
        self.put("b/Site-Photo.png", T.make_png())
        self.put("notes.md", "# notes\nplain markdown")
        self.put("c/leaky.txt", f"aws {T.AWS}")

    def tearDown(self):
        self.t.STORE = None
        self.server.shutdown()
        self.server.server_close()
        super().tearDown()

    def ask(self, *answers):
        queue = list(answers)

        def ask(prompt):
            if not queue:
                raise EOFError()
            return queue.pop(0)
        return ask

    @staticmethod
    def smart(ceiling):
        """Answers by prompt, for the happy path: the typed ceiling, yes to each route, then approve."""
        def ask(prompt):
            return ceiling if "most credits" in prompt else "yes" if "agree to this route" in prompt else "approve"
        return ask

    def approve(self, plan_id, ceiling="100000", order="folder_order", answers=None):
        say = []
        ask = self.ask(*answers) if answers is not None else self.smart(ceiling)
        approval = self.t.approve(plan_id, order, ask, say.append, self.base)
        return approval, say

    def run_ingest(self, plan_id):
        return self.t.run(plan_id, self.base)

    def plan_files(self, plan_id):
        return {i["path"]: i for i in bridge.load_plan(plan_id)["items"]}

    def state_bytes(self):
        out = b""
        for path in bridge.state_dir().rglob("*"):
            if path.is_file():
                out += path.read_bytes()
        return out


class PinAndWordingTests(unittest.TestCase):
    def test_module_pins_match_the_files(self):
        ok, detail = bridge.lite_module_state()
        self.assertTrue(ok, detail + " -> run the repin step and commit bridge, quote.py and transfer.py together")

    def test_a_changed_module_is_not_loaded(self):
        with mock.patch.object(bridge, "_LITE", None), mock.patch.dict(bridge.MODULE_PINS, {"transfer.py": "sha256:" + "0" * 64}):
            with self.assertRaises(bridge.BridgeError) as caught:
                bridge.load_lite()
        self.assertEqual(caught.exception.code, "CHANNEL_DIGEST_MISMATCH")

    def test_every_sentence_is_consent_v5_verbatim(self):
        text = (NEXTJS / "lib/connect/consent.ts").read_text(encoding="utf-8")
        q = bridge.load_lite()[0]
        self.assertEqual(q.CONSENT_TEXT_VERSION, consent_text_version())  # the version is read from consent.ts, never typed here
        self.assertIn('CONNECT_CONSENT_TEXT_VERSION = "' + q.CONSENT_TEXT_VERSION + '"', text)
        for key, sentence in q.SENTENCES.items():
            self.assertIn('"' + sentence + '"', text, key)
        self.assertNotIn("ROUTE_CONSENT.approve.person", q.SENTENCES)  # "in your signed-in workspace" is not true of a terminal approval
        self.assertNotIn("ROUTE_CONSENT.approve.limits", q.SENTENCES)  # no server-enforced limits until CN-05/06
        self.assertEqual(len(set(q.SENTENCES.values())), len(q.SENTENCES))

    def test_error_messages_are_the_connect_catalogue_verbatim(self):
        text = (NEXTJS / "lib/connect/error-codes.ts").read_text(encoding="utf-8")
        own = {"NOTHING_TO_SEND", "PLAN_TOO_LARGE", "TERMINAL_REQUIRED", "PROXY_NOT_SUPPORTED"}
        for code in ("NOT_LOGGED_IN", "NETWORK_UNAVAILABLE", "UNAVAILABLE", "ROUTE_CONSENT_MISSING", "CONSENT_ROUTE_MISSING", "QUOTE_STALE", "INTAKE_PRICE_STALE",
                     "SOURCE_EXCEEDS_PROCESSING_CEILING", "PROPOSAL_PREVIEW_CHANGED", "ENVELOPE_EXCEEDED", "NOT_APPROVED", "PLAN_APPROVAL_EXPIRED", "NEEDS_ALLOWANCE",
                     "UPLOAD_REFUSED", "TRIAL_FILE_TOO_LARGE", "TRIAL_ARCHIVE_NOT_INCLUDED"):
            self.assertIn(code, bridge.CODE_INFO)
            self.assertIn('message: "' + bridge.CODE_INFO[code][0] + '"', text, code)
        for code in own:
            self.assertNotIn(code + ":", text)  # bridge-only codes: not claimed to be catalogue codes


class SourceHygieneTests(unittest.TestCase):
    def test_the_lite_modules_carry_no_network_or_shell_code_of_their_own(self):
        for name in ("quote.py", "transfer.py"):
            source = (Path(__file__).resolve().parents[1] / name).read_text(encoding="utf-8")
            for needle in ("urllib", "http.client", "import socket", "import requests", "os.system", "shell=True", "eval(", "pickle", "print(", "logging"):
                self.assertNotIn(needle, source, (name, needle))  # every call goes through the digest-verified agent client; nothing prints a value

    def test_the_bridge_names_no_credential_variable(self):
        source = (Path(__file__).resolve().parents[1] / "tavonel-bridge.py").read_text(encoding="utf-8")
        for needle in ("TAVONEL_API_KEY", "TAVONEL_BASE_URL", "tvnl_live_"):
            self.assertNotIn(needle, source, needle)  # no environment override of the key or the server


class QuoteTests(LiteBase):
    def test_the_quote_sends_neutral_names_and_metadata_only(self):
        plan_id = self.plan()
        record = self.t.build(plan_id, "folder_order", self.base)
        wire = [r for r in self.fake.requests if r[1].endswith("/quote")]
        self.assertEqual(len(wire), 1)
        blob = json.dumps(wire[0][3])
        for real in ("Salary", "Board", "Minutes", "Photo", "Plan", "a/", "b/"):
            self.assertNotIn(real, blob)
        names = [f["originalFilename"] for f in wire[0][3]["files"]]
        self.assertEqual(names, ["file-001.docx", "file-002.pdf", "file-003.png"])
        self.assertTrue(all(set(f) == {"fileKey", "originalFilename", "contentSha256", "byteLength", "mimeType", "claimedPages", "claimedBasis"} for f in wire[0][3]["files"]))
        self.assertTrue(wire[0][2])  # the key travelled, in the header only
        self.assertNotIn(KEY, blob)
        self.assertEqual(record["totals"]["files"], 3)
        self.assertEqual(record["leftOut"].get("already_sent"), 0)
        self.assertFalse([r for r in self.fake.requests if r[0] == "PUT"])
        self.assertNotIn("quarantine", blob)

    def test_the_tool_result_has_no_names_no_key_and_the_consent_sentences(self):
        plan_id = self.plan()
        with mock.patch.object(self.t, "client", lambda agent, base_url=None: bridge.load_agent().FoundationClient(self.base, KEY, 10.0)):
            result = self.call("quote_plan", planId=plan_id)
        self.assertTrue(result["ok"], result)
        blob = json.dumps(result)
        for real in ("Salary", "Board", "Photo", KEY):
            self.assertNotIn(real, blob)
        self.assertEqual(result["consent"], [self.q.SENTENCES[k] for k in self.q.QUOTE_SENTENCES])
        self.assertEqual(result["quote"]["files"], 3)
        self.assertEqual(result["quote"]["filesQuotedAtTheirMaximum"], 2)  # only the image carries a page claim
        self.assertEqual(result["routes"], {"cloud_native": 2, "cloud_ocr": 1})
        self.assertIn("tavonel-bridge approve " + plan_id, result["approval"])

    def test_not_logged_in_opens_no_socket(self):
        self.t.STORE = MemoryStore(None)
        plan_id = self.plan()
        with mock.patch.object(socket.socket, "connect", side_effect=AssertionError("a socket was opened")):
            result = self.call("quote_plan", planId=plan_id)
        self.assertEqual((result["ok"], result["code"]), (False, "NOT_LOGGED_IN"))

    def test_a_malformed_stored_key_is_not_sent(self):
        self.t.STORE = MemoryStore("not-a-key")
        plan_id = self.plan()
        with self.assertRaises(bridge.BridgeError) as caught:
            self.t.build(plan_id, "folder_order", self.base)
        self.assertEqual(caught.exception.code, "NOT_LOGGED_IN")
        self.assertFalse(self.fake.requests)

    def test_local_only_policy_quotes_nothing(self):
        self.settings(routePolicy="local_only")
        plan_id = self.plan()
        with self.assertRaises(bridge.BridgeError) as caught:
            self.t.build(plan_id, "folder_order", self.base)
        self.assertEqual(caught.exception.code, "ROUTE_POLICY_LOCAL_ONLY")
        self.assertFalse(self.fake.requests)

    def test_local_held_and_unselected_items_are_never_quoted(self):
        plan_id = self.plan()
        photo = next(i for p, i in self.plan_files(plan_id).items() if p.endswith(".png"))
        self.call("set_selection", planId=plan_id, exclude={"itemIds": [photo["itemId"]]})
        record = self.t.build(plan_id, "folder_order", self.base)
        self.assertEqual(record["totals"]["files"], 2)
        sent = json.dumps([r[3] for r in self.fake.requests])
        self.assertNotIn("file-003", sent)
        self.assertEqual(record["leftOut"]["not_selected"], 1)
        self.assertGreaterEqual(record["leftOut"].get("held_back", 0), 1)  # the file with an AWS key is a held-back class

    def test_more_than_the_approval_limit_is_refused_not_cut(self):
        plan_id = self.plan()
        with mock.patch.object(self.q, "MAX_FILES", 2):
            with self.assertRaises(bridge.BridgeError) as caught:
                self.t.build(plan_id, "folder_order", self.base)
        self.assertEqual(caught.exception.code, "PLAN_TOO_LARGE")
        self.assertFalse(self.fake.requests)

    def test_a_server_refusal_becomes_one_code(self):
        plan_id = self.plan()
        with mock.patch.object(self.fake, "quote_body", lambda body: {"code": "INTAKE_QUOTE", "pricingFingerprint": "x"}):
            with self.assertRaises(bridge.BridgeError) as caught:
                self.t.build(plan_id, "folder_order", self.base)
        self.assertIn(caught.exception.code, bridge.CODE_INFO)


class ApprovalTests(LiteBase):
    def test_typed_ceiling_must_be_digits_in_range(self):
        for typed in ("12abc", "0", "-5", "1e3", "", " ", "99999999999", "０１２"):
            with self.assertRaises(bridge.BridgeError, msg=typed) as caught:
                self.q.parse_ceiling(typed)
            self.assertEqual(caught.exception.code, "INPUT_INVALID")
        self.assertEqual(self.q.parse_ceiling(" 480 "), 480)

    def test_the_person_sees_only_consent_sentences_and_server_figures(self):
        plan_id = self.plan()
        approval, say = self.approve(plan_id)
        text = "\n".join(say)
        for key in self.q.QUOTE_SENTENCES + ("ROUTE_CONSENT.cloud_native.what", "ROUTE_CONSENT.cloud_ocr.what", "ROUTE_CONSENT.approve.sends", "ROUTE_CONSENT.approve.stop"):
            self.assertIn(self.q.SENTENCES[key], text, key)
        self.assertNotIn("signed-in workspace", text)
        for real in ("Salary", "Board", "Photo"):
            self.assertNotIn(real, text)
        self.assertEqual(approval["consents"], {"textVersion": consent_text_version(), "cloud_native": True, "cloud_ocr": True, "local_only_items": False})
        self.assertEqual(len(approval["covered"]), 3)

    def test_refusals_at_each_prompt_write_nothing(self):
        plan_id = self.plan()
        cases = [(["100000", "no"], "CONSENT_ROUTE_MISSING"), (["100000", "yes", "yes", "ok"], "NOT_APPROVED"), (["100000"], "NOT_APPROVED"),
                 (["1", "yes"], "ENVELOPE_EXCEEDED"), (["abc"], "INPUT_INVALID")]
        for answers, code in cases:
            with self.assertRaises(bridge.BridgeError, msg=answers) as caught:
                self.approve(plan_id, answers=answers)
            self.assertEqual(caught.exception.code, code, answers)
            self.assertIsNone(self.t.read_record(plan_id, "approval", self.q.SCHEMA_APPROVAL))
        self.assertFalse([r for r in self.fake.requests if r[0] == "PUT" or r[1].endswith("capability")])

    def test_the_assistant_cannot_approve(self):
        plan_id = self.plan()
        self.t.build(plan_id, "folder_order", self.base)
        self.assertNotIn("approve", [t["name"] for t in bridge.TOOLS])
        with self.assertRaises(bridge.BridgeError) as caught:
            self.t.run(plan_id, self.base)
        self.assertEqual(caught.exception.code, "NOT_APPROVED")
        result = self.call("run_ingest", planId=plan_id)
        self.assertEqual((result["ok"], result["code"]), (False, "NOT_APPROVED"))
        piped = io.StringIO()
        with mock.patch.object(sys, "stdin", io.StringIO("100000\nyes\nyes\napprove\n")), redirect_stdout(piped):
            self.assertEqual(bridge.main(["approve", plan_id]), 3)
        self.assertIn("TERMINAL_REQUIRED", piped.getvalue())
        self.assertIsNone(self.t.read_record(plan_id, "approval", self.q.SCHEMA_APPROVAL))

    def test_a_price_change_between_quote_and_approval_refuses_and_requotes(self):
        plan_id = self.plan()
        self.t.build(plan_id, "folder_order", self.base)
        self.fake.fingerprint = "sha256:" + "c" * 64
        say = []
        with self.assertRaises(bridge.BridgeError) as caught:
            self.t.approve(plan_id, "folder_order", self.smart("100000"), say.append, self.base)
        self.assertEqual(caught.exception.code, "INTAKE_PRICE_STALE")
        self.assertIsNone(self.t.read_record(plan_id, "approval", self.q.SCHEMA_APPROVAL))
        self.assertEqual(self.t.read_record(plan_id, "quote", self.q.SCHEMA_QUOTE)["pricingFingerprint"], "sha256:" + "c" * 64)  # the new quote is what is saved
        approval, _ = self.approve(plan_id)  # asking again approves the new price
        self.assertEqual(approval["pricingFingerprint"], "sha256:" + "c" * 64)

    def test_partial_approval_covers_a_prefix_and_holds_the_rest(self):
        plan_id = self.plan()
        record = self.t.build(plan_id, "smaller_first", self.base)
        by_bytes = sorted(record["files"], key=lambda f: f["bytes"])
        ceiling = by_bytes[0]["maximumCredits"] + 1  # the smallest fits, then nothing more
        approval, say = self.approve(plan_id, str(ceiling), "smaller_first")
        self.assertEqual(approval["covered"], [by_bytes[0]["fileKey"]])
        self.assertEqual(len(approval["held"]), 2)
        self.assertLessEqual(approval["coveredMaximumCredits"], ceiling)

    def test_first_miss_ends_the_covered_set_in_folder_order(self):
        files = [{"fileKey": f"k{i}", "bytes": b, "maximumCredits": c} for i, (b, c) in enumerate([(5, 100), (1, 300), (2, 10)])]
        covered, held = self.q.cover(files, "folder_order", 150)
        self.assertEqual([f["fileKey"] for f in covered], ["k0"])  # k1 misses, so k2 is held although it would fit
        self.assertEqual([f["fileKey"] for f in held], ["k1", "k2"])
        covered, held = self.q.cover(files, "smaller_first", 150)  # k1 (1 byte, 300 credits) comes first and misses, so nothing is covered
        self.assertEqual((covered, [f["fileKey"] for f in held]), ([], ["k1", "k2", "k0"]))
        self.assertEqual([f["fileKey"] for f in self.q.cover(files, "smaller_first", 400)[0]], ["k1", "k2"])

    def test_the_verifier_refuses_what_verifyPlanApproval_refuses(self):
        plan_id = self.plan()
        approval, _ = self.approve(plan_id)
        record = self.t.read_record(plan_id, "quote", self.q.SCHEMA_QUOTE)
        digest, fp, total, now = record["planDigest"], record["pricingFingerprint"], approval["coveredMaximumCredits"], approval["approvedAt"]
        self.q.verify(record, approval, digest, fp, total, now)

        def refused(code, **change):
            changed = {**approval, **change.get("approval", {})}
            with self.assertRaises(bridge.BridgeError, msg=code) as caught:
                self.q.verify({**record, **change.get("record", {})}, changed, change.get("digest", digest), change.get("fp", fp), change.get("total", total), change.get("now", now))
            self.assertEqual(caught.exception.code, code)
        refused("QUOTE_STALE", now=now - 60 * 60 * 24)
        refused("QUOTE_STALE", approval={"approvedAt": record["issuedAt"] + self.q.QUOTE_TTL_SECONDS})
        refused("QUOTE_STALE", approval={"approvedAt": record["issuedAt"] - self.q.CLOCK_SKEW_SECONDS - 1})
        refused("PROPOSAL_PREVIEW_CHANGED", digest="sha256:" + "d" * 64)
        refused("INTAKE_PRICE_STALE", fp="sha256:" + "e" * 64)
        refused("CONSENT_ROUTE_MISSING", approval={"consents": {**approval["consents"], "textVersion": "connect-consent-v2"}})
        refused("CONSENT_ROUTE_MISSING", approval={"consents": {**approval["consents"], "extra": True}})
        refused("ROUTE_CONSENT_MISSING", approval={"consents": {**approval["consents"], "cloud_ocr": False}})
        refused("PROPOSAL_PREVIEW_CHANGED", total=total + 1)
        refused("ENVELOPE_EXCEEDED", approval={"ceilingCredits": total - 1})
        refused("PLAN_APPROVAL_EXPIRED", now=approval["validUntil"])
        refused("PROPOSAL_PREVIEW_CHANGED", approval={"covered": ["nope"]})


class RunTests(LiteBase):
    def approved_plan(self, **kw):
        plan_id = self.plan()
        self.approve(plan_id, **kw)
        return plan_id

    def check_uploaded_bytes(self, count):
        self.assertEqual(len(self.fake.puts), count)
        digests = {hashlib.sha256(v).hexdigest() for v in self.fake.puts.values()}
        want = {hashlib.sha256(p.read_bytes()).hexdigest() for p in (self.tree / "a/Salary-Plan-2026.docx", self.tree / "b/Board-Minutes.pdf", self.tree / "b/Site-Photo.png")}
        self.assertTrue(digests <= want)

    def test_per_file_path_sends_the_approved_files_and_only_those(self):
        plan_id = self.approved_plan()
        done = self.run_ingest(plan_id)
        self.assertEqual((done["state"], done["uploaded"], done["transport"]), ("done", 3, "per_file"))
        self.check_uploaded_bytes(3)
        self.assertFalse([r for r in self.fake.requests if r[0] == "PUT" and r[2]])  # the key never travels to the object store
        for path in ("c/leaky.txt", "notes.md"):
            self.assertNotIn((self.tree / path).read_bytes(), self.fake.puts.values())
        caps = [r[3] for r in self.fake.requests if r[1].endswith("capability")]
        self.assertTrue(all(re.fullmatch(r"file-\d{3}\.\w+", c["originalFilename"]) for c in caps))  # names not shared: neutral on the stored document too
        self.assertTrue(all(re.fullmatch(r"[0-9a-f]{64}", c["_key"]) for c in caps))

    def test_whole_set_approval_path_when_the_server_has_it(self):
        self.fake.approval_enabled = True
        plan_id = self.approved_plan()
        done = self.run_ingest(plan_id)
        self.assertEqual((done["state"], done["uploaded"], done["transport"]), ("done", 3, "approval"))
        self.check_uploaded_bytes(3)
        approvals = [r for r in self.fake.requests if r[0] == "POST" and r[1].endswith("/approval")]
        self.assertEqual(len(approvals), 1)
        self.assertLessEqual(approvals[0][3]["aggregateMaximumCredits"], self.t.read_record(plan_id, "approval", self.q.SCHEMA_APPROVAL)["ceilingCredits"])

    def test_a_finished_run_reserves_nothing_again(self):
        plan_id = self.approved_plan()
        self.run_ingest(plan_id)
        before = len(self.fake.requests)
        again = self.run_ingest(plan_id)
        self.assertEqual((again["state"], again["uploaded"]), ("done", 3))
        self.assertEqual(len(self.fake.requests), before)  # T-24: no request at all
        with self.assertRaises(bridge.BridgeError):
            self.t.build(plan_id, "folder_order", self.base)  # everything is already sent: nothing to quote
        self.assertEqual(self.call("get_ingest_status", planId=plan_id)["uploaded"]["items"], 3)

    def test_a_file_changed_after_approval_is_not_sent_and_the_others_continue(self):
        plan_id = self.approved_plan()
        (self.tree / "b/Board-Minutes.pdf").write_bytes(T.make_pdf_text("Board minutes, edited after approval"))
        done = self.run_ingest(plan_id)
        self.assertEqual((done["uploaded"], done["changedSinceScan"], done["state"]), (2, 1, "done"))
        self.assertNotIn(T.make_pdf_text("Board minutes, edited after approval"), self.fake.puts.values())
        self.assertNotIn((self.tree / "b/Board-Minutes.pdf").read_bytes(), self.fake.puts.values())

    def test_a_file_swapped_for_a_link_is_not_sent(self):
        plan_id = self.approved_plan()
        target = self.tmp / "elsewhere"
        target.mkdir()
        (target / "x.txt").write_text("outside")
        (self.tree / "b").rename(self.tree / "b-old")
        if not T.make_link(self.tree / "b", target):
            self.skipTest("cannot make a junction or symlink here")
        done = self.run_ingest(plan_id)
        self.assertEqual(done["uploaded"], 1)  # only the docx under a/
        self.assertEqual(done["changedSinceScan"], 2)
        self.assertNotIn(b"outside", self.fake.puts.values())

    def test_a_hand_edited_plan_listing_an_excluded_name_sends_nothing_for_it(self):
        plan_id = self.plan()
        plan = bridge.load_plan(plan_id)
        victim = self.put("a/secret-credentials.docx", T.make_docx("password is hunter2"))
        item = {**next(i for i in plan["items"] if i["path"] == "a/Salary-Plan-2026.docx"), "path": "a/secret-credentials.docx", "itemId": "it-" + "0" * 12,
                "sha256": hashlib.sha256(victim.read_bytes()).hexdigest(), "bytes": victim.stat().st_size}
        plan["items"].append(item)
        bridge.save_plan(plan)
        self.approve(plan_id)
        done = self.run_ingest(plan_id)
        self.assertEqual((done["uploaded"], done["changedSinceScan"]), (3, 1))  # the policy is applied again before the file is opened
        self.assertNotIn(victim.read_bytes(), self.fake.puts.values())

    def test_a_plan_edited_after_approval_refuses_before_any_request(self):
        plan_id = self.approved_plan()
        notes = next(i for p, i in self.plan_files(plan_id).items() if p == "notes.md")  # a local-only item: the plan digest moves, the cloud set does not
        self.assertTrue(self.call("set_selection", planId=plan_id, exclude={"itemIds": [notes["itemId"]]})["ok"])
        before = len(self.fake.requests)
        with self.assertRaises(bridge.BridgeError) as caught:
            self.run_ingest(plan_id)
        self.assertEqual(caught.exception.code, "PROPOSAL_PREVIEW_CHANGED")
        self.assertEqual(len(self.fake.requests), before)

    def test_a_price_change_after_approval_refuses_before_any_capability(self):
        plan_id = self.approved_plan()
        self.fake.fingerprint = "sha256:" + "f" * 64
        with self.assertRaises(bridge.BridgeError) as caught:
            self.run_ingest(plan_id)
        self.assertEqual(caught.exception.code, "INTAKE_PRICE_STALE")
        self.assertEqual(self.fake.capabilities, 0)
        self.assertFalse(self.fake.puts)

    def test_an_expired_approval_is_refused(self):
        plan_id = self.approved_plan()
        with self.assertRaises(bridge.BridgeError) as caught:
            self.t.run(plan_id, self.base, now=int(time.time()) + self.q.APPROVAL_VALID_SECONDS + 5)
        self.assertEqual(caught.exception.code, "PLAN_APPROVAL_EXPIRED")
        self.assertEqual(self.fake.capabilities, 0)

    def test_allowance_refusal_pauses_and_a_new_approval_sends_only_what_is_left(self):
        self.fake.fail_capability = {2: (402, "GPU_CREDITS_REQUIRED")}
        plan_id = self.approved_plan()
        paused = self.run_ingest(plan_id)
        self.assertEqual((paused["state"], paused["pausedFor"], paused["uploaded"]), ("needs_allowance", "NEEDS_ALLOWANCE", 1))
        self.assertEqual(len(self.fake.puts), 1)
        before = len(self.fake.requests)
        self.assertEqual(self.run_ingest(plan_id)["state"], "needs_allowance")  # not resumed by itself, no new reservation
        self.assertEqual(len(self.fake.requests), before)
        self.assertTrue(self.t.read_record(plan_id, "approval", self.q.SCHEMA_APPROVAL)["consumed"])
        self.fake.fail_capability = {}
        record = self.t.build(plan_id, "folder_order", self.base)  # a new quote: the file already sent is not quoted again
        self.assertEqual(record["totals"]["files"], 2)
        self.approve(plan_id)
        done = self.run_ingest(plan_id)
        self.assertEqual((done["state"], done["uploaded"]), ("done", 2))
        self.assertEqual(len(self.fake.puts), 3)

    def test_a_lost_connection_pauses_and_the_same_approval_resumes_to_the_same_documents(self):
        plan_id = self.approved_plan()
        self.fake.drop_after_capability = True
        paused = self.run_ingest(plan_id)
        self.assertEqual((paused["state"], paused["pausedFor"]), ("paused", "NETWORK_UNAVAILABLE"))
        self.fake.drop_after_capability = False
        done = self.run_ingest(plan_id)
        self.assertEqual((done["state"], done["uploaded"]), ("done", 3))
        keys = [r[3]["_key"] for r in self.fake.requests if r[1].endswith("capability") and isinstance(r[3], dict) and "_key" in r[3]]
        self.assertEqual(len(set(keys)), 3)
        self.assertEqual(len(self.fake.puts), 3)  # three documents, not four

    def test_a_hold_larger_than_the_quote_is_released_before_any_byte_moves(self):
        plan_id = self.approved_plan()
        self.fake.hold_credits = 100000
        done = self.run_ingest(plan_id)
        self.assertEqual(done["state"], "stopped")
        self.assertFalse(self.fake.puts)
        self.assertEqual(len(self.fake.released), 1)

    def test_names_are_sent_only_when_the_person_chose_to_share_them(self):
        self.settings(shareWithAgent="names")
        plan_id = self.approved_plan()
        quote_blob = json.dumps([r[3] for r in self.fake.requests if r[1].endswith("/quote")])
        self.assertNotIn("Salary", quote_blob)
        self.run_ingest(plan_id)
        names = sorted(r[3]["originalFilename"] for r in self.fake.requests if r[1].endswith("capability"))
        self.assertEqual(names, ["Board-Minutes.pdf", "Salary-Plan-2026.docx", "Site-Photo.png"])

    def test_partial_approval_sends_only_the_covered_files(self):
        plan_id = self.plan()
        record = self.t.build(plan_id, "smaller_first", self.base)
        smallest = min(record["files"], key=lambda f: f["bytes"])
        self.t.approve(plan_id, "smaller_first", self.smart(str(smallest["maximumCredits"])), lambda _: None, self.base)
        done = self.run_ingest(plan_id)
        self.assertEqual((done["uploaded"], done["covered"]), (1, 1))
        self.assertEqual(len(self.fake.puts), 1)

    def test_cancel_stops_everything_not_yet_sent(self):
        plan_id = self.approved_plan()
        self.t.cancel(plan_id)
        with self.assertRaises(bridge.BridgeError) as caught:
            self.run_ingest(plan_id)
        self.assertEqual(caught.exception.code, "NOT_APPROVED")
        self.assertFalse(self.fake.puts)


class SecretHandlingTests(LiteBase):
    def test_the_key_is_in_no_result_file_log_or_screen(self):
        plan_id = self.plan()
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            self.t.approve(plan_id, "folder_order", self.smart("100000"), print, self.base)
            results = [self.run_ingest(plan_id), self.call("get_ingest_status", planId=plan_id), self.call("bridge_status")]
        self.assertTrue(all(isinstance(r, dict) for r in results))
        everything = out.getvalue() + err.getvalue() + json.dumps(results, default=str)
        self.assertNotIn(KEY, everything)
        self.assertNotIn(KEY.encode(), self.state_bytes())
        self.assertNotIn(KEY[10:].encode(), self.state_bytes())
        self.assertTrue(self.call("bridge_status")["loggedIn"])

    def test_a_failing_call_reports_a_code_not_the_exception_text(self):
        plan_id = self.plan()
        agent = bridge.load_agent()
        for text, code in (("Foundation HTTP 500", "UPLOAD_REFUSED"), (f"refused ({KEY})", "UPLOAD_REFUSED"), ("x (GPU_CREDITS_REQUIRED)", "NEEDS_ALLOWANCE"),
                           ("x (INTAKE_PRICE_STALE)", "INTAKE_PRICE_STALE"), ("x (API_KEY_INVALID)", "NOT_LOGGED_IN")):
            self.assertEqual(self.t.refusal_code(agent.AgentError(text), agent), code)
        self.assertEqual(self.t.refusal_code(agent.RetryableAgentError("down"), agent), "NETWORK_UNAVAILABLE")

    def test_login_checks_the_shape_and_never_echoes(self):
        self.t.STORE = MemoryStore(None)
        with self.assertRaises(bridge.BridgeError):
            self.t.login(lambda prompt: "tvnl_live_short")
        with self.assertRaises(bridge.BridgeError):
            self.t.login(lambda prompt: "tvnl_agt_" + "a" * 40)  # an agent credential is not a bridge key
        out = io.StringIO()
        with redirect_stdout(out):
            where = self.t.login(lambda prompt: KEY)
        self.assertEqual(where, "MemoryStore")
        self.assertNotIn(KEY, out.getvalue() + where)
        self.assertEqual(self.t.read_key(), KEY)
        self.t.logout()
        self.assertIsNone(self.t.read_key())

    @unittest.skipUnless(os.name == "nt", "Windows Credential Manager")
    def test_windows_credential_store_round_trip(self):
        target = "TAVONEL Bridge test " + uuid.uuid4().hex
        store = self.t.WindowsStore(target)
        try:
            self.assertIsNone(store.get())
            store.set(KEY)
            self.assertEqual(store.get(), KEY)
        finally:
            store.delete()
        self.assertIsNone(store.get())

    @unittest.skipIf(os.name == "nt", "POSIX file modes")
    def test_file_store_refuses_a_key_file_others_can_read(self):
        store = self.t.FileStore()
        store.set(KEY)
        self.assertEqual(store.get(), KEY)
        os.chmod(store.path(), 0o644)
        self.assertIsNone(store.get())


if __name__ == "__main__":
    unittest.main()
