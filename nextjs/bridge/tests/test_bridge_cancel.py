"""Offline tests for the bridge-lite review r1 fixes (WO-CN-24): cancel is honoured, the lock survives a crash, the approval screen says what
is approved, a proxy is refused, and the upload path refuses odd names. Stdlib unittest, synthetic data, the same loopback fake as test_bridge_lite.

Run:  PYTHONUTF8=1 py -3.13 -I -X utf8 -m unittest discover -s nextjs/bridge/tests -p "test_bridge_cancel.py" -v
"""
import hashlib
import io
import json
import os
import subprocess
import sys
import threading
import time
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_bridge as T  # noqa: E402
from test_bridge_lite import KEY, LiteBase  # noqa: E402

bridge = T.bridge


class CancelBase(LiteBase):
    def approved_plan(self):
        plan_id = self.plan()
        self.approve(plan_id)
        return plan_id

    def journal(self, plan_id):
        return self.t.read_record(plan_id, "journal", self.t.JOURNAL_SCHEMA)

    def cli_cancel(self, plan_id):
        out = io.StringIO()
        with redirect_stdout(out):
            self.assertEqual(bridge.main(["cancel", plan_id]), 0)
        return out.getvalue()


class CancelTests(CancelBase):
    def test_cancel_before_the_first_file_sends_nothing(self):
        plan_id = self.approved_plan()
        text = self.cli_cancel(plan_id)
        self.assertEqual(self.journal(plan_id)["state"], "cancelled")  # the screen said cancelled because the journal says so
        self.assertIn("Cancelled.", text)
        self.assertNotIn("were already sent", text)
        with self.assertRaises(bridge.BridgeError) as caught:
            self.run_ingest(plan_id)
        self.assertEqual(caught.exception.code, "NOT_APPROVED")
        self.assertFalse(self.fake.puts)
        self.assertFalse(self.fake.capabilities)

    def test_cancel_between_files_stops_the_rest_and_says_what_was_sent(self):
        plan_id = self.approved_plan()
        shown, original = [], self.t.mark_sent

        def mark_then_cancel(plan, key, doc):
            original(plan, key, doc)
            if not shown:
                shown.append(self.cli_cancel(plan_id))  # the person types cancel in a second terminal, right after the first file went
        with mock.patch.object(self.t, "mark_sent", mark_then_cancel):
            result = self.run_ingest(plan_id)
        self.assertEqual((result["state"], result["uploaded"], result["notSentYet"]), ("cancelled", 1, 2))
        self.assertEqual(self.journal(plan_id)["state"], "cancelled")  # not overwritten by `done`
        self.assertEqual(len(self.fake.puts), 1)
        self.assertEqual(self.fake.capabilities, 1)
        self.assertIn("2 file(s) were not sent", shown[0])
        self.assertIn("1 file(s) of this plan were already sent and stay sent", shown[0])
        self.assertIn(self.q.SENTENCES["ROUTE_CONSENT.cloud.delete"], shown[0])
        self.assertTrue(any(name in shown[0] for name in ("a/Salary-Plan-2026.docx", "b/Board-Minutes.pdf", "b/Site-Photo.png")))
        self.assertFalse(self.t.read_record(plan_id, "approval", self.q.SCHEMA_APPROVAL)["consumed"] is False)

    def test_cancel_during_a_file_aborts_the_upload_and_gives_the_hold_back(self):
        plan_id = self.approved_plan()
        self.fake.on_capability = lambda n: self.t.cancel(plan_id) if n == 1 else None  # the cancel arrives while the first file is being asked for
        with mock.patch.object(self.t.Watch, "INTERVAL", 0):
            result = self.run_ingest(plan_id)
        self.assertEqual((result["state"], result["uploaded"]), ("cancelled", 0))
        self.assertEqual(self.fake.capabilities, 1)  # the second file was never asked for
        self.assertEqual(len(self.fake.released), 1)  # the first file's hold was released
        self.assertFalse([r for r in self.fake.requests if r[1].endswith("/confirm")])  # nothing was confirmed
        self.assertEqual(self.journal(plan_id)["state"], "cancelled")
        self.assertEqual(self.t.sent_keys(plan_id), {})

    def test_the_reader_checks_between_chunks(self):
        plan_id = self.approved_plan()
        big = self.tmp / "big.bin"
        big.write_bytes(b"x" * 100_000)
        lock = mock.Mock()
        watch = self.t.Watch(plan_id, lock)
        watch.INTERVAL = 0
        path = self.t.WatchedPath(big)
        path.watch = watch
        with path.open("rb") as handle:
            self.assertEqual(len(handle.read(8192)), 8192)
            self.t.cancel(plan_id)
            with self.assertRaises(self.t.Cancelled):
                handle.read(8192)
        self.assertTrue(lock.beat.called)  # every check keeps the lock alive

    def test_cancel_after_completion_is_a_no_op_with_its_own_message(self):
        plan_id = self.approved_plan()
        self.assertEqual(self.run_ingest(plan_id)["state"], "done")
        text = self.cli_cancel(plan_id)
        self.assertEqual(self.journal(plan_id)["state"], "done")
        self.assertIn("Nothing to cancel", text)
        self.assertNotIn("Cancelled.", text)
        self.assertIn("3 file(s) of this plan were already sent and stay sent", text)
        self.assertEqual(self.run_ingest(plan_id)["state"], "done")  # still answered from the journal, nothing reserved again
        self.assertEqual(self.fake.capabilities, 3)

    def test_cancel_twice_and_with_no_approval(self):
        plan_id = self.approved_plan()
        self.cli_cancel(plan_id)
        self.assertIn("already cancelled", self.cli_cancel(plan_id))
        other = bridge.main  # a plan that was never approved
        out = io.StringIO()
        with redirect_stdout(out):
            other(["cancel", "plan-" + "0" * 16])
        self.assertIn("no approval", out.getvalue())

    def test_cancel_takes_only_a_plan_id(self):
        for bad in ("../x", "plan-zz", "plan-" + "0" * 15, ""):
            with self.assertRaises(SystemExit), mock.patch("sys.stderr", io.StringIO()):
                bridge.main(["cancel", bad])

    def test_a_save_never_replaces_a_cancel(self):
        plan_id = self.approved_plan()
        self.t.cancel(plan_id)
        for state in ("running", "paused", "stopped", "needs_allowance", "done"):
            self.assertEqual(self.t.update_journal(plan_id, {"state": state})["state"], "cancelled")
        self.t.save_approval(plan_id, self.t.read_record(plan_id, "approval", self.q.SCHEMA_APPROVAL), False)
        self.assertTrue(self.t.read_record(plan_id, "approval", self.q.SCHEMA_APPROVAL)["consumed"])  # a consumed approval stays consumed

    def test_a_cancel_racing_many_saves_always_wins(self):
        plan_id = self.approved_plan()
        cancelled, bad, stop = threading.Event(), [], threading.Event()

        def hammer():
            while not stop.is_set():
                seen_before = cancelled.is_set()
                state = self.t.update_journal(plan_id, {"state": "running"})["state"]
                if seen_before and state != "cancelled":
                    bad.append(state)
        worker = threading.Thread(target=hammer)
        worker.start()
        time.sleep(0.05)
        self.t.cancel(plan_id)
        cancelled.set()
        time.sleep(0.1)
        stop.set()
        worker.join()
        self.assertEqual(bad, [])
        self.assertEqual(self.journal(plan_id)["state"], "cancelled")


class LockTests(CancelBase):
    def lock_file(self, plan_id, content, age=0.0):
        path = self.t._file(plan_id, "lock")
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content)
        if age:
            old = time.time() - age
            os.utime(path, (old, old))
        return path

    @staticmethod
    def dead_pid():
        child = subprocess.run([sys.executable, "-I", "-c", "import os;print(os.getpid())"], capture_output=True, text=True, check=True)
        return int(child.stdout)

    def test_pid_liveness(self):
        self.assertTrue(self.t.pid_alive(os.getpid()))
        self.assertFalse(self.t.pid_alive(self.dead_pid()))
        self.assertFalse(self.t.pid_alive(0))

    def test_a_crashed_run_does_not_block_the_next_one(self):
        plan_id = self.approved_plan()
        self.lock_file(plan_id, json.dumps({"pid": self.dead_pid()}))  # a lock written a moment ago by a process that has since died
        done = self.run_ingest(plan_id)
        self.assertEqual((done["state"], done["uploaded"]), ("done", 3))
        self.assertFalse(self.t._file(plan_id, "lock").exists())

    def test_a_live_run_is_not_pushed_aside(self):
        plan_id = self.approved_plan()
        path = self.lock_file(plan_id, json.dumps({"pid": os.getpid()}))
        with self.assertRaises(bridge.BridgeError) as caught:
            self.run_ingest(plan_id)
        self.assertEqual(caught.exception.code, "UNAVAILABLE")
        self.assertTrue(path.exists())
        self.assertFalse(self.fake.puts)

    def test_a_lock_that_has_not_beaten_for_a_long_time_is_not_trusted_even_if_the_pid_exists(self):
        plan_id = self.approved_plan()
        self.lock_file(plan_id, json.dumps({"pid": os.getpid()}), age=self.t.LOCK_STALE_SECONDS + 60)  # a reused pid
        self.assertEqual(self.run_ingest(plan_id)["state"], "done")

    def test_a_lock_without_a_pid_is_given_a_moment_then_taken(self):
        plan_id = self.approved_plan()
        self.lock_file(plan_id, "")
        with self.assertRaises(bridge.BridgeError):
            self.run_ingest(plan_id)  # just created: its owner may still be writing the pid
        self.lock_file(plan_id, "", age=120)
        self.assertEqual(self.run_ingest(plan_id)["state"], "done")

    def test_a_run_keeps_its_lock_alive(self):
        plan_id = self.approved_plan()
        beats = []
        original = self.t.Lock.beat
        with mock.patch.object(self.t.Lock, "beat", lambda lock: (beats.append(1), original(lock))[1]):
            self.run_ingest(plan_id)
        self.assertGreaterEqual(len(beats), 3)


class ApprovalScreenTests(CancelBase):
    def test_the_screen_shows_what_is_being_approved(self):
        plan_id = self.plan()
        _, say = self.approve(plan_id)
        text = "\n".join(say)
        for needle in ("Files: 3", "Files by type: .docx 1, .pdf 1, .png 1", "Total size: ", "Pages (up to): ", "Most pages counted for one file: 80", "Credits (up to): "):
            self.assertIn(needle, text)
        size = sum((self.tree / p).stat().st_size for p in ("a/Salary-Plan-2026.docx", "b/Board-Minutes.pdf", "b/Site-Photo.png"))
        self.assertIn(f"Total size: {size:,} bytes", text)
        for key in ("QUOTE_CONSENT.sends", "QUOTE_CONSENT.names", "ROUTE_CONSENT.approve.sends", "ROUTE_CONSENT.approve.stop"):
            self.assertIn(self.q.SENTENCES[key], text)
        self.assertIn(self.q.APPROVAL_NOTE, text)
        for secret in ("Salary", "Board-Minutes", "Site-Photo"):
            self.assertNotIn(secret, text)  # real names are not on the screen either

    def test_the_note_is_not_a_consent_sentence_and_claims_no_more_than_the_bridge_does(self):
        self.assertNotIn(self.q.APPROVAL_NOTE, self.q.SENTENCES.values())
        self.assertNotIn("cannot", self.q.APPROVAL_NOTE.lower())  # a host with a shell is a release-note matter, not an absolute on the screen


class ProxyTests(CancelBase):
    def test_a_proxy_in_the_environment_is_refused_for_the_real_host_and_never_for_loopback(self):
        agent = bridge.load_agent()
        for name in ("HTTPS_PROXY", "https_proxy", "ALL_PROXY", "HTTP_PROXY"):
            with mock.patch.dict(os.environ, {name: "http://proxy.invalid:3128"}):
                with self.assertRaises(bridge.BridgeError) as caught:
                    self.t.client(agent, "https://tavonel.com")
                self.assertEqual(caught.exception.code, "PROXY_NOT_SUPPORTED")
                self.assertIsNotNone(self.t.client(agent, self.base))  # the loopback fake of the tests is not behind a proxy
        with mock.patch.dict(os.environ, {}, clear=False):
            for name in self.t.PROXY_VARIABLES:
                os.environ.pop(name, None)
            self.assertIsNotNone(self.t.client(agent, "https://tavonel.com"))

    def test_the_refusal_names_the_variables_and_a_fix(self):
        text, fix = bridge.CODE_INFO["PROXY_NOT_SUPPORTED"]
        self.assertIn("HTTPS_PROXY", text)
        self.assertIn("API key", text)
        self.assertTrue(fix)


class PathTests(CancelBase):
    """A hand-edited plan, or a name the scan should never produce, is left out of the quote with a reason in plain words."""

    def forge(self, path, number=1):
        plan = bridge.load_plan(self._plan_id)
        base = next(i for i in plan["items"] if i["path"] == "a/Salary-Plan-2026.docx")
        plan["items"].append({**base, "path": path, "itemId": "it-%012x" % (0xabc000 + number)})
        bridge.save_plan(plan)

    def setUp(self):
        super().setUp()
        self._plan_id = self.plan()

    def test_each_odd_path_is_left_out_with_its_reason(self):
        cases = {
            "notes.md:stream": "path_stream_name", "a/Salary-Plan-2026.docx:Zone.Identifier": "path_stream_name",
            "a/SALARY~1.DOC": "path_short_name", "PROGRA~1/x.docx": "path_short_name",
            "CON": "path_device_name", "a/NUL.docx": "path_device_name", "COM1.pdf": "path_device_name", "lpt9.png": "path_device_name",
            "a/report.docx.": "path_trailing_dot_or_space", "a/report.docx ": "path_trailing_dot_or_space", "a /x.docx": "path_trailing_dot_or_space",
            "\\\\server\\share\\x.docx": "path_not_relative", "//server/share/x.docx": "path_not_relative", "C:/Users/x.docx": "path_not_relative",
            "a/../../x.docx": "path_not_relative", "../x.docx": "path_not_relative", "a\\b.docx": "path_not_relative", "/etc/x.docx": "path_not_relative",
            "a/what?.docx": "path_characters",
        }
        for number, path in enumerate(cases, start=1):
            self.forge(path, number)
        record = self.t.build(self._plan_id, "folder_order", self.base)
        self.assertEqual(len(record["files"]), 3, record["leftOut"])  # the three real files, none of the forged ones
        reasons = {}
        for reason in cases.values():
            reasons[reason] = reasons.get(reason, 0) + 1
        for reason, count in reasons.items():
            self.assertEqual(record["leftOut"].get(reason), count, reason)
            self.assertIn(reason, self.q.LEFT_OUT_WHY)
        for why in self.q.LEFT_OUT_WHY.values():
            self.assertTrue(why.endswith(".") and len(why) > 40)  # a sentence, not a code

    def test_the_quote_tool_returns_the_reasons_in_words(self):
        self.forge("notes.md:stream")
        with mock.patch.object(self.t, "client", lambda agent, base_url=None: bridge.load_agent().FoundationClient(self.base, KEY, 10.0)):
            result = self.call("quote_plan", planId=self._plan_id)
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["leftOut"].get("path_stream_name"), 1)
        self.assertEqual(result["leftOutWhy"], {"path_stream_name": self.q.LEFT_OUT_WHY["path_stream_name"]})

    def test_odd_paths_are_never_sent_even_when_everything_else_is_approved(self):
        for number, path in enumerate(("notes.md:stream", "CON", "a/SALARY~1.DOC", "a/report.docx.", "//server/share/x.docx"), start=1):
            self.forge(path, number)
        self.approve(self._plan_id)
        done = self.run_ingest(self._plan_id)
        self.assertEqual((done["state"], done["uploaded"], done["covered"]), ("done", 3, 3))
        names = [r[3]["originalFilename"] for r in self.fake.requests if r[1].endswith("capability")]
        self.assertEqual(sorted(n[:5] for n in names), ["file-"] * 3)

    def test_names_that_differ_only_by_case_are_both_left_out(self):
        self.forge("A/SALARY-PLAN-2026.DOCX")  # on a case-insensitive disk this is the same file as the real one
        record = self.t.build(self._plan_id, "folder_order", self.base)
        self.assertEqual(record["leftOut"].get("case_duplicate"), 2)
        self.assertEqual(len(record["files"]), 2)
        self.assertNotIn("Salary", json.dumps([r[3] for r in self.fake.requests if r[1].endswith("/quote")]))

    def test_a_link_in_the_tree_is_not_followed_into_the_plan_or_the_quote(self):
        target = self.tmp / "outside-tree"
        target.mkdir()
        (target / "x.docx").write_bytes(T.make_docx("outside the approved folder"))
        if not T.make_link(self.tree / "linked", target):
            self.skipTest("cannot make a junction or symlink here")
        plan_id = self.plan()
        record = self.t.build(plan_id, "folder_order", self.base)
        self.assertEqual(len(record["files"]), 3)
        self.approve(plan_id)
        self.run_ingest(plan_id)
        self.assertNotIn(hashlib.sha256((target / "x.docx").read_bytes()).hexdigest(), json.dumps([r[3] for r in self.fake.requests if r[1].endswith("/quote")]))
        self.assertNotIn((target / "x.docx").read_bytes(), self.fake.puts.values())

    def test_a_plain_name_with_a_tilde_or_a_dot_inside_is_still_sent(self):
        for ok in ("a/notes~final.docx", "a/v1.2.final.docx", "a/confidential console.docx", "한글/보고서.docx"):
            self.assertIsNone(self.q.path_problem(ok), ok)


if __name__ == "__main__":
    unittest.main()
