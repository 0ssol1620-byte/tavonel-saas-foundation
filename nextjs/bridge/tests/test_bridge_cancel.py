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
import zipfile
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
        self.assertIn("Cancelling: a file is being sent right now", shown[0])  # the run is still alive when the person's command looks
        self.assertIn("at most 7 more reads of 8 KiB, 57,344 bytes", shown[0])  # the honest worst case, not "one chunk"
        self.assertIn("57,344 bytes", (Path(bridge.__file__).parent / "RELEASE_NOTES.md").read_text(encoding="utf-8"))
        self.assertIn("1 file(s) of this plan were already sent and stay sent", shown[0])
        self.assertIn(self.q.SENTENCES["ROUTE_CONSENT.cloud.delete"], shown[0])
        self.assertTrue(any(name in shown[0] for name in ("a/Salary-Plan-2026.docx", "b/Board-Minutes.pdf", "b/Site-Photo.png")))
        self.assertFalse(self.t.read_record(plan_id, "approval", self.q.SCHEMA_APPROVAL)["consumed"] is False)

    def test_cancel_during_a_file_aborts_the_upload_and_gives_the_hold_back(self):
        plan_id = self.approved_plan()
        self.fake.on_capability = lambda n: self.t.cancel(plan_id) if n == 1 else None  # the cancel arrives while the first file is being asked for
        result = self.run_ingest(plan_id)  # the default check: no time throttle to hide behind
        self.assertEqual((result["state"], result["uploaded"]), ("cancelled", 0))
        self.assertEqual(self.fake.capabilities, 1)  # the second file was never asked for
        self.assertEqual(len(self.fake.released), 1)  # the first file's hold was released
        self.assertFalse([r for r in self.fake.requests if r[1].endswith("/confirm")])  # nothing was confirmed
        self.assertEqual(self.journal(plan_id)["state"], "cancelled")
        self.assertEqual(self.t.sent_keys(plan_id), {})

    def test_the_reader_checks_between_chunks(self):
        plan_id = self.approved_plan()
        big = self.tmp / "big.bin"
        big.write_bytes(b"x" * 600_000)
        lock = mock.Mock()
        watch = self.t.Watch(plan_id, lock)
        path = self.t.WatchedPath(big)
        path.watch = watch
        with path.open("rb") as handle:
            self.assertEqual(len(handle.read(8192)), 8192)
            self.assertEqual(len(handle.read()), self.t.CHUNK_BYTES)  # a read for everything is one chunk
            self.t.cancel(plan_id)
            with self.assertRaises(self.t.Cancelled):
                handle.read(8192)  # the very next read, however soon after the cancel returned
        self.assertTrue(lock.beat.called)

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


class BoundTests(CancelBase):
    """The default check, no test-only interval: after `cancel` returns, no further chunk of the file in flight is read, and none is started."""

    def big_plan(self):
        buffer = io.BytesIO()
        with zipfile.ZipFile(io.BytesIO(T.make_docx("Quarterly plan for the Seoul office")), "r") as source, zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as target:
            for member in source.infolist():
                target.writestr(member, source.read(member.filename))
            target.writestr(zipfile.ZipInfo("word/media/scan.bin"), os.urandom(4_700_000), zipfile.ZIP_STORED)  # a large part that does not compress
        self.put("big.docx", buffer.getvalue())
        plan_id = self.plan()
        self.approve(plan_id)
        return plan_id

    def test_cancel_in_the_middle_of_a_large_body_stops_within_one_chunk(self):
        plan_id = self.big_plan()
        seen = {"at_cancel": None}
        original = self.t._WatchedFile.read

        reads, per_handle = [], {}

        def tracking(handle, size=-1):
            data = original(handle, size)
            reads.append(len(data))
            per_handle[id(handle)] = per_handle.get(id(handle), 0) + len(data)
            if per_handle[id(handle)] >= 1_500_000 and seen["at_cancel"] is None:
                seen["at_cancel"] = (id(handle), per_handle[id(handle)])
                self.t.cancel(plan_id)  # the person's second terminal, mid body
            return data
        with mock.patch.object(self.t._WatchedFile, "read", tracking):
            result = self.run_ingest(plan_id)
        self.assertIsNotNone(seen["at_cancel"])
        self.assertEqual(result["state"], "cancelled")
        self.assertEqual(per_handle[seen["at_cancel"][0]], seen["at_cancel"][1])  # the very next read raised: not one more byte left the disk
        self.assertLessEqual(max(reads), self.t.CHUNK_BYTES)
        self.assertEqual(len(self.fake.released), 1)
        for _ in range(60):
            if self.fake.puts:
                break
            time.sleep(0.05)
        for body in self.fake.puts.values():
            self.assertLess(len(body), 4_700_000)  # the server never got the whole file
        self.assertFalse([r for r in self.fake.requests if r[1].endswith("/confirm") and r[3].get("documentId") in self.fake.released])

    def test_cancel_right_before_the_put_sends_no_byte(self):
        plan_id = self.big_plan()
        forced, original = [], self.t.Watch.check

        def check(watch, force=False):
            if force:
                forced.append(1)
                if len(forced) == 3:  # the loop's, the one before the capability request, and this one: right before the PUT
                    self.t.cancel(plan_id)
            return original(watch, force)
        with mock.patch.object(self.t.Watch, "check", check):
            result = self.run_ingest(plan_id)
        self.assertEqual((result["state"], result["uploaded"]), ("cancelled", 0))
        self.assertFalse([r for r in self.fake.requests if r[0] == "PUT"])
        self.assertEqual(len(self.fake.released), 1)
        self.assertEqual(self.fake.capabilities, 1)

    def test_cancel_during_the_capability_request_sends_no_byte(self):
        plan_id = self.big_plan()
        self.fake.on_capability = lambda n: self.t.cancel(plan_id) if n == 1 else None
        result = self.run_ingest(plan_id)
        self.assertEqual((result["state"], result["uploaded"]), ("cancelled", 0))
        self.assertFalse([r for r in self.fake.requests if r[0] == "PUT"])
        self.assertEqual(len(self.fake.released), 1)

    def test_cancel_after_the_last_byte_keeps_that_file_and_starts_no_other(self):
        plan_id = self.big_plan()
        self.fake.on_put_done = lambda: self.t.cancel(plan_id)  # its bytes are all there; only the confirm is left
        result = self.run_ingest(plan_id)
        self.assertEqual((result["state"], result["uploaded"]), ("cancelled", 1))
        self.assertEqual(self.fake.capabilities, 1)
        self.assertEqual(len([r for r in self.fake.requests if r[1].endswith("/confirm")]), 1)
        self.assertEqual(len(self.t.sent_keys(plan_id)), 1)

    def end_of_file_cancel(self, threshold):
        """Cancel exactly between the last data block of the first file at least `threshold` bytes long and the end-of-file read that follows it."""
        plan_id = self.big_plan()
        fired, original = [], self.t._WatchedFile.read

        def tracking(handle, size=-1):
            data = original(handle, size)
            if not fired and handle.total >= threshold and handle.sent >= handle.total:
                fired.append(handle.total)
                self.t.cancel(plan_id)  # every declared byte is with the transport; the next read is the end-of-file one
            return data
        with mock.patch.object(self.t._WatchedFile, "read", tracking):
            result = self.run_ingest(plan_id)
        self.assertEqual(len(fired), 1)
        confirms = [r for r in self.fake.requests if r[1].endswith("/confirm")]
        uploaded = result["uploaded"]
        self.assertGreaterEqual(uploaded, 1)
        self.assertEqual(self.fake.released, [])  # the stored file is not released
        # the server's stored set == the confirmed set == the files listed as sent
        self.assertEqual((len(self.fake.puts), len(confirms), len(self.t.sent_keys(plan_id)), len(self.t.sent_names(plan_id)), self.fake.capabilities),
                         (uploaded,) * 5)
        self.assertEqual(max(len(v) for v in self.fake.puts.values()), fired[0])  # the cancelled-at-the-end file is whole on the server
        self.assertEqual(result["state"], "cancelled")
        self.assertEqual(self.t.read_record(plan_id, "journal", self.t.JOURNAL_SCHEMA)["state"], "cancelled")

    def test_a_cancel_between_the_last_data_block_and_the_end_of_file_read_keeps_a_one_block_file(self):
        self.end_of_file_cancel(1)

    def test_a_cancel_between_the_last_data_block_and_the_end_of_file_read_keeps_a_multi_chunk_file(self):
        self.end_of_file_cancel(3 * self.t.CHUNK_BYTES)

    def test_the_end_of_file_read_alone_is_exempt_and_the_last_data_block_is_not(self):
        class Flag:
            cancelled = False

            def check(flag, force=False):  # noqa: N805
                if flag.cancelled:
                    raise self.t.Cancelled()
        for size in (self.t.CHUNK_BYTES, 3 * self.t.CHUNK_BYTES + 5):
            big = self.tmp / f"edge{size}.bin"
            big.write_bytes(b"y" * size)
            flag = Flag()
            path = self.t.WatchedPath(big)
            path.watch = flag
            with path.open("rb") as handle:
                got = 0
                while got < size:
                    got += len(handle.read(self.t.CHUNK_BYTES))
                flag.cancelled = True  # the cancel lands after the last data block
                self.assertEqual(handle.read(8192), b"")  # the end-of-file read is not a place to cancel
            flag = Flag()
            path = self.t.WatchedPath(big)
            path.watch = flag
            with path.open("rb") as handle:
                got = len(handle.read(self.t.CHUNK_BYTES))
                flag.cancelled = True
                if got < size:
                    with self.assertRaises(self.t.Cancelled):
                        handle.read(self.t.CHUNK_BYTES)  # with bytes still to hand over, a cancel stops it


class DetectionTests(CancelBase):
    def pinned_stat(self, **changes):
        real = Path.stat
        fixed = mock.Mock(st_mtime_ns=1, st_ctime_ns=1, st_size=1, st_ino=1)
        fixed.configure_mock(**changes)

        def stat(path, *a, **k):
            return fixed if str(path).endswith(".journal.json") else real(path, *a, **k)
        return mock.patch.object(Path, "stat", stat), fixed

    def test_a_cancel_that_leaves_mtime_and_size_equal_is_still_seen_within_a_few_looks(self):
        plan_id = self.approved_plan()
        patch, _ = self.pinned_stat()
        watch = self.t.Watch(plan_id, mock.Mock())
        with patch:
            watch.check()  # first look reads
            self.t.cancel(plan_id)  # the file changed, but every stamp the Bridge compares is identical
            for look in range(1, self.t.REREAD_EVERY + 1):
                try:
                    watch.check()
                except self.t.Cancelled:
                    self.assertLessEqual(look, self.t.REREAD_EVERY)
                    return
        self.fail("a cancel stayed hidden for more than REREAD_EVERY looks")

    def test_a_changed_inode_or_ctime_is_seen_at_once(self):
        for change in ({"st_ino": 2}, {"st_ctime_ns": 2}):
            plan_id = self.approved_plan()
            patch, fixed = self.pinned_stat()
            watch = self.t.Watch(plan_id, mock.Mock())
            with patch:
                watch.check()
                self.t.cancel(plan_id)
                fixed.configure_mock(**change)
                with self.assertRaises(self.t.Cancelled):
                    watch.check()
            self.t.update_journal  # noqa: B018
            for name in ("journal", "approval", "quote", "sent"):
                self.t._file(plan_id, name).unlink(missing_ok=True)

    def test_a_cancel_where_only_the_approval_write_fails_says_so(self):
        plan_id = self.approved_plan()
        real = self.t.write_record

        def failing(pid, kind, value):
            if kind == "approval":
                raise self.q.Refused("UNAVAILABLE")
            return real(pid, kind, value)
        out = io.StringIO()
        with mock.patch.object(self.t, "write_record", failing), redirect_stdout(out):
            self.assertEqual(bridge.main(["cancel", plan_id]), 0)
        text = out.getvalue()
        self.assertEqual(self.journal(plan_id)["state"], "cancelled")
        self.assertIn("The cancel is recorded", text)
        self.assertIn("approval record could not be updated", text)
        self.assertNotIn("Nothing was changed", text)
        self.assertFalse(self.t.read_record(plan_id, "approval", self.q.SCHEMA_APPROVAL)["consumed"])
        again = self.cli_cancel(plan_id)  # the second try finishes it
        self.assertIn("already cancelled", again)
        self.assertTrue(self.t.read_record(plan_id, "approval", self.q.SCHEMA_APPROVAL)["consumed"])

    def test_a_failing_journal_write_changes_nothing_and_says_the_catalogue_text(self):
        plan_id = self.approved_plan()
        with mock.patch.object(self.t, "write_record", side_effect=self.q.Refused("UNAVAILABLE")), mock.patch("sys.stdout", io.StringIO()) as out:
            self.assertEqual(bridge.main(["cancel", plan_id]), 3)
        self.assertIn("UNAVAILABLE", out.getvalue())
        self.assertEqual(self.journal(plan_id)["state"], "approved")


class ConsoleEncodingTests(CancelBase):
    def test_a_name_the_console_cannot_show_never_makes_a_traceback(self):
        for encoding, name in (("cp1252", "보고서-final.docx"), ("cp949", "emoji-\U0001f600.docx"), ("ascii", "café.docx")):
            raw = io.BytesIO()
            stream = io.TextIOWrapper(raw, encoding=encoding, errors="strict")
            with mock.patch("sys.stdout", stream):
                bridge.shown("  " + name)
                stream.flush()
            self.assertIn(b"?", raw.getvalue(), encoding) if encoding != "ascii" else self.assertTrue(raw.getvalue())

    def test_cancel_after_the_record_is_made_survives_an_unencodable_sent_name(self):
        plan_id = self.approved_plan()
        raw = io.BytesIO()
        stream = io.TextIOWrapper(raw, encoding="cp1252", errors="strict")
        with mock.patch.object(self.t, "sent_names", lambda p: ["보고서.docx"]), mock.patch("sys.stdout", stream):
            self.assertEqual(bridge.main(["cancel", plan_id]), 0)
            stream.flush()
        self.assertEqual(self.journal(plan_id)["state"], "cancelled")
        self.assertIn(b"stay sent", raw.getvalue())


class ReportAndSecondCancelTests(CancelBase):
    def test_report_goes_through_the_one_print_point(self):
        plan_id = self.plan()
        plan = bridge.load_plan(plan_id)
        evil = "a" + chr(0x202e) + "gpj.exe " + chr(0x9b) + "2J " + chr(0xd800) + " " + chr(0xd55c) + chr(0xae00) + ".docx"
        plan["items"][0]["path"] = evil
        raw = io.BytesIO()
        stream = io.TextIOWrapper(raw, encoding="cp1252", errors="strict")
        with mock.patch.object(bridge, "load_plan", lambda p: plan), mock.patch("sys.stdout", stream):
            self.assertEqual(bridge.report(plan_id), 0)  # no UnicodeEncodeError on a cp1252 console
            stream.flush()
        text = raw.getvalue().decode("cp1252")
        for bad in (chr(0x202e), chr(0x9b), chr(0xd800)):
            self.assertNotIn(bad, text)
        self.assertIn("a?gpj.exe", text)
        self.assertEqual(len(text.splitlines()), len(plan["items"]))

    def test_a_second_cancel_whose_approval_write_fails_again_says_so(self):
        plan_id = self.approved_plan()
        real = self.t.write_record

        def failing(pid, kind, value):
            if kind == "approval":
                raise self.q.Refused("UNAVAILABLE")
            return real(pid, kind, value)
        with mock.patch.object(self.t, "write_record", failing):
            first, second = io.StringIO(), io.StringIO()
            with redirect_stdout(first):
                bridge.main(["cancel", plan_id])
            with redirect_stdout(second):
                bridge.main(["cancel", plan_id])
        self.assertIn("already cancelled", second.getvalue())
        self.assertIn("approval record is still not updated", second.getvalue())
        self.assertIn("run this command again", second.getvalue())
        self.assertFalse(self.t.read_record(plan_id, "approval", self.q.SCHEMA_APPROVAL)["consumed"])
        self.assertNotIn("still not updated", self.cli_cancel(plan_id))  # and when the write works, the message goes away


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

    def test_a_takeover_that_judged_an_old_lock_never_removes_a_newer_one(self):
        plan_id = self.approved_plan()
        self.lock_file(plan_id, json.dumps({"pid": self.dead_pid(), "nonce": "old"}))
        slow = self.t.Lock(plan_id)
        stale, judged = slow._judge()
        self.assertTrue(stale)
        fast = self.t.Lock(plan_id)
        fast.__enter__()  # another run took the dead lock over and now holds a live one
        try:
            self.assertFalse(slow._take(judged))  # the slow contender looks again under the marker and finds a different lock
            self.assertEqual(json.loads(self.t._file(plan_id, "lock").read_text())["nonce"], fast.nonce)
            with self.assertRaises(bridge.BridgeError):
                self.t.Lock(plan_id).__enter__()
        finally:
            fast.__exit__()
        self.assertFalse(self.t._file(plan_id, "lock").exists())

    def test_an_owner_never_removes_a_lock_that_is_not_its_own(self):
        plan_id = self.approved_plan()
        first = self.t.Lock(plan_id)
        first.__enter__()
        self.t._file(plan_id, "lock").write_text(json.dumps({"pid": os.getpid(), "nonce": "someone-else"}))
        first.__exit__()
        self.assertTrue(self.t._file(plan_id, "lock").exists())

    def test_two_contenders_for_a_dead_lock_never_both_hold_it(self):
        plan_id = self.approved_plan()
        for round_ in range(40):
            self.lock_file(plan_id, json.dumps({"pid": self.dead_pid() if round_ == 0 else 0x7ffffff0, "nonce": f"dead-{round_}"}))
            holders, barrier = [], threading.Barrier(4)

            def contend():
                lock = self.t.Lock(plan_id)
                barrier.wait()
                try:
                    lock.__enter__()
                except bridge.BridgeError:
                    return
                holders.append(lock)
            threads = [threading.Thread(target=contend) for _ in range(4)]
            [t.start() for t in threads]
            [t.join() for t in threads]
            self.assertEqual(len(holders), 1, round_)
            holders[0].__exit__()

    def test_a_run_keeps_its_lock_alive(self):
        plan_id = self.approved_plan()
        beats = []
        original = self.t.Lock.beat
        with mock.patch.object(self.t.Lock, "beat", lambda lock: (beats.append(1), original(lock))[1]), mock.patch.object(self.t, "BEAT_SECONDS", -1):  # transfer.py beats when elapsed > BEAT_SECONDS; with 0 a coarse clock (Windows 3.12) reads elapsed == 0 and never beats
            self.run_ingest(plan_id)
        self.assertGreaterEqual(len(beats), 3)


class FileRaceTests(CancelBase):
    def test_a_reader_and_a_writer_on_the_same_record_never_raise(self):
        plan_id = self.approved_plan()
        errors, stop, reads = [], threading.Event(), [0]

        def writer():
            n = 0
            while not stop.is_set():
                n += 1
                try:
                    self.t.update_journal(plan_id, {"pausedFor": f"x{n}"})
                except Exception as error:  # noqa: BLE001
                    errors.append(repr(error))
                time.sleep(0.0005)

        def reader():
            while not stop.is_set():
                try:
                    self.assertIsNotNone(self.t.read_record(plan_id, "journal", self.t.JOURNAL_SCHEMA))
                    reads[0] += 1
                except Exception as error:  # noqa: BLE001
                    errors.append(repr(error))
                time.sleep(0.0002)
        threads = [threading.Thread(target=writer)] + [threading.Thread(target=reader) for _ in range(2)]
        [t.start() for t in threads]
        time.sleep(2.0)
        stop.set()
        [t.join() for t in threads]
        self.assertEqual(errors, [])
        self.assertGreater(reads[0], 100)

    def test_cancel_survives_a_replace_that_is_refused_a_few_times(self):
        plan_id = self.approved_plan()
        real, refusals = os.replace, [3]

        def flaky(src, dst):
            if refusals[0] and str(dst).endswith(".journal.json"):
                refusals[0] -= 1
                raise PermissionError(5, "Access is denied")
            return real(src, dst)
        with mock.patch("os.replace", flaky):
            self.assertEqual(self.t.cancel(plan_id)["result"], "cancelled")
        self.assertEqual(refusals[0], 0)
        self.assertEqual(self.journal(plan_id)["state"], "cancelled")

    def test_a_replace_that_never_succeeds_is_a_refusal_not_a_traceback(self):
        plan_id = self.approved_plan()
        with mock.patch("os.replace", side_effect=PermissionError(5, "Access is denied")):
            with self.assertRaises(bridge.BridgeError) as caught:
                self.t.cancel(plan_id)
        self.assertEqual(caught.exception.code, "UNAVAILABLE")
        self.assertEqual(self.journal(plan_id)["state"], "approved")  # and nothing was claimed


class ApprovalScreenTests(CancelBase):
    def test_the_screen_shows_what_is_being_approved(self):
        plan_id = self.plan()
        _, say = self.approve(plan_id)
        text = "\n".join(say)
        for needle in ("Files: 3", "Files by type: .docx 1, .pdf 1, .png 1", "Total size: ", "Pages (up to): ", f"Most pages counted for one file: {bridge.PAGE_CEILING}", "Credits (up to): "):
            self.assertIn(needle, text)
        size = sum((self.tree / p).stat().st_size for p in ("a/Salary-Plan-2026.docx", "b/Board-Minutes.pdf", "b/Site-Photo.png"))
        self.assertIn(f"Total size: {size:,} bytes", text)
        for key in ("QUOTE_CONSENT.sends", "QUOTE_CONSENT.names", "ROUTE_CONSENT.approve.sends", "ROUTE_CONSENT.approve.stop"):
            self.assertIn(self.q.SENTENCES[key], text)
        self.assertIn(self.q.APPROVAL_NOTE, text)
        for secret in ("Salary", "Board-Minutes", "Site-Photo"):
            self.assertNotIn(secret, text)  # real names are not on the screen either

    def test_a_ceiling_below_the_quote_shows_exactly_what_is_covered_and_what_is_left_out(self):
        plan_id = self.plan()
        record = self.t.build(plan_id, "smaller_first", self.base)
        smallest = min(record["files"], key=lambda f: f["bytes"])
        say = []
        self.t.approve(plan_id, "smaller_first", self.smart(str(smallest["maximumCredits"])), say.append, self.base)
        text = "\n".join(say)
        exact = text[text.index("If you approve, exactly this is sent:"):]
        self.assertIn("Files: 1\n", exact + "\n")
        self.assertIn(f"Total size: {smallest['bytes']:,} bytes", exact)
        self.assertIn(f"Files by type: {smallest['suffix']} 1", exact)
        self.assertIn("Left out of this approval: 2 quoted file(s) above your credit ceiling.", exact)
        self.assertIn(self.q.LEFT_OUT_WHY["held_back"], exact)  # why the files that were never quoted are not in it
        self.assertIn(self.q.LEFT_OUT_WHY["local_only_route"], exact)
        self.assertIn("Quoted (every file that could go, before your credit ceiling):", text)
        self.assertNotIn("USD", exact)  # a dollar figure per subset is not derivable from the quote, so none is shown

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

    def test_every_spelling_of_the_variable_is_seen_as_a_case_sensitive_environment_would_hold_it(self):
        agent = bridge.load_agent()
        for name in ("Https_Proxy", "hTTp_PrOxY", "all_proxy", "ALL_PROXY", "https_proxy"):
            with mock.patch.object(os, "environ", {name: "http://proxy.invalid:3128"}):  # a plain dict: names compare exactly, as on Linux
                with self.assertRaises(bridge.BridgeError, msg=name):
                    self.t.client(agent, "https://tavonel.com")
        with mock.patch.object(os, "environ", {"Https_Proxy": ""}):
            self.assertIsNotNone(self.t.client(agent, "https://tavonel.com"))  # set but empty is no proxy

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
            "a/what?.docx": "path_characters", "a/x\u009b31m.docx": "path_characters", "a/x\x7f.docx": "path_characters", "a/x\u202egpj.docx": "path_characters",
            "a/x\u200b.docx": "path_characters", "a/x\u2028y.docx": "path_characters",
            "COM\u00b9.docx": "path_device_name", "a/com\u00b2": "path_device_name", "LPT\u00b3.pdf": "path_device_name", "CONIN$": "path_device_name",
            "a/conout$.txt": "path_device_name",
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
        self.assertEqual(result["leftOutWhy"]["path_stream_name"], self.q.LEFT_OUT_WHY["path_stream_name"])
        self.assertTrue(set(result["leftOutWhy"]) <= set(result["leftOut"]))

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


class TerminalTests(CancelBase):
    def test_nothing_that_moves_the_cursor_or_flips_the_text_reaches_the_screen(self):
        evil = "a\x1b[31mred\x9b2J\x7f\u202egpj.exe\u2066\u200b\u2028\u2029\x00\ud800 ok 한글.docx"
        clean = bridge.terminal_safe(evil)
        for ch in clean:
            self.assertTrue(ch == "?" or ch.isprintable(), repr(ch))
        self.assertIn("한글.docx", clean)
        self.assertNotIn("\x1b", clean)

    def test_cancel_prints_sent_names_through_it(self):
        plan_id = self.approved_plan()
        self.run_ingest(plan_id)
        evil = ["x\x1b[2Jy.docx", "fdp\u202e.exe", "c1\x9b.txt"]
        out = io.StringIO()
        with mock.patch.object(self.t, "sent_names", lambda p: evil), redirect_stdout(out):
            bridge.main(["cancel", plan_id])
        text = out.getvalue()
        for bad in ("\x1b", "\u202e", "\x9b"):
            self.assertNotIn(bad, text)
        self.assertIn("x?[2Jy.docx", text)


if __name__ == "__main__":
    unittest.main()
