"""runner: every way the watched child can misbehave ends in one named code, inside a bound."""
from __future__ import annotations

import json
import os
import time
import unittest
from unittest import mock

from pdf_fixtures import build_pdf
from support import NoNetworkTestCase

import runner
from split_limits import CHILD_STDOUT_MAX_BYTES, REFUSAL_CODES


class RunnerTest(NoNetworkTestCase):
    def child(self, body: str):
        """Replace split_core.py with a script of ours; the runner cannot tell the difference."""
        script = self.write("fake_core.py", body.encode())
        return mock.patch.object(runner, "CORE", script)

    def test_the_real_child_answers_inspect_and_part_through_the_vocabulary_check(self) -> None:
        source = self.write("s.pdf", build_pdf(6))
        counted = runner.inspect_source(source)
        self.assertEqual((counted["ok"], counted["pages"], counted["basis"]), (True, 6, "server_counted"))
        part = runner.split_part(source, self.dir / "p.pdf", 0, 3, "0")
        self.assertEqual((part["ok"], part["pages"]), (True, 3))

    def test_a_hang_is_killed_at_the_bound_and_is_a_timeout_not_a_retry(self) -> None:
        started = time.monotonic()
        with self.child("import time\ntime.sleep(60)\n"):
            result = runner.run_child(["inspect", "x"], timeout=0.5)
        self.assertEqual(result, {"ok": False, "code": "SPLIT_TIMEOUT"})
        self.assertLess(time.monotonic() - started, 10)

    def test_a_child_that_floods_stdout_is_cut_off_and_refused(self) -> None:
        flood = f"import sys\nsys.stdout.write('x' * {CHILD_STDOUT_MAX_BYTES * 4})\n"
        with self.child(flood):
            result = runner.run_child(["inspect", "x"], timeout=10)
        self.assertEqual(result, {"ok": False, "code": "SPLIT_CHILD_FAILED"})

    def test_a_crash_a_nonzero_exit_and_garbage_are_all_child_failed(self) -> None:
        for label, body in {
            "crash": "raise SystemExit(3)\n",
            "garbage": "print('not json')\n",
            "a list": "print('[1]')\n",
            "silent": "pass\n",
            "invalid utf8": "import sys\nsys.stdout.buffer.write(b'\\xff\\xfe')\n",
        }.items():
            with self.child(body):
                self.assertEqual(runner.run_child(["inspect", "x"], timeout=10), {"ok": False, "code": "SPLIT_CHILD_FAILED"}, label)

    def test_an_answer_outside_the_vocabulary_is_not_believed(self) -> None:
        answers = {
            "unknown refusal code": {"ok": False, "code": "ALL_GOOD"},
            "refusal without a code": {"ok": False},
            "success with an extra key": {"ok": True, "pages": 1, "bytes": 1, "sha256": "a", "basis": "server_counted", "cmd": "x"},
            "success with a missing key": {"ok": True, "pages": 1},
            "ok that is not a boolean": {"ok": "yes", "pages": 1, "bytes": 1, "sha256": "a", "basis": "server_counted"},
        }
        for label, answer in answers.items():
            with self.child(f"import json\nprint(json.dumps({answer!r}))\n"):
                self.assertEqual(runner.run_child(["inspect", "x"], timeout=10), {"ok": False, "code": "SPLIT_CHILD_FAILED"}, label)

    def test_a_refusal_may_carry_numbers_and_one_reason_word_and_nothing_else(self) -> None:
        for answer in ({"ok": False, "code": "PART_OVERSIZE", "bytes": 9, "pages": 2, "first_page": 3},
                       {"ok": False, "code": "SOURCE_MALFORMED", "reason": "xref_pointer"},
                       {"ok": False, "code": "SOURCE_PAGE_COUNT_EXCEEDED", "claimed_pages": 10_000_000}):
            with self.child(f"import json\nprint(json.dumps({answer!r}))\n"):
                self.assertEqual(runner.run_child(["inspect", "x"], timeout=10), answer)
        for label, bad in {"free text": {"ok": False, "code": "SOURCE_MALFORMED", "message": "see /etc/passwd"},
                           "text in a number field": {"ok": False, "code": "PART_OVERSIZE", "bytes": "9"},
                           "a boolean as a number": {"ok": False, "code": "PART_OVERSIZE", "bytes": True},
                           "a negative number": {"ok": False, "code": "PART_OVERSIZE", "bytes": -1},
                           "a reason with spaces": {"ok": False, "code": "SOURCE_MALFORMED", "reason": "read /etc/passwd"}}.items():
            with self.child(f"import json\nprint(json.dumps({bad!r}))\n"):
                self.assertEqual(runner.run_child(["inspect", "x"], timeout=10), {"ok": False, "code": "SPLIT_CHILD_FAILED"}, label)

    def test_a_well_formed_answer_over_the_size_cap_is_not_believed(self) -> None:
        # Valid JSON, a valid code, padded past the cap: only the read cap and the length check refuse it.
        body = f"import json\nprint(json.dumps({{'ok': False, 'code': 'SOURCE_EMPTY', 'reason': 'x' * {CHILD_STDOUT_MAX_BYTES * 4}}}))\n"
        with self.child(body):
            self.assertEqual(runner.run_child(["inspect", "x"], timeout=10), {"ok": False, "code": "SPLIT_CHILD_FAILED"})

    def test_a_good_answer_from_a_child_that_then_exits_nonzero_is_not_believed(self) -> None:
        with self.child("import json, os, sys\nsys.stdout.write(json.dumps({'ok': False, 'code': 'SOURCE_EMPTY'}))\nsys.stdout.flush()\nos._exit(3)\n"):
            self.assertEqual(runner.run_child(["inspect", "x"], timeout=10), {"ok": False, "code": "SPLIT_CHILD_FAILED"})

    def test_a_success_answer_with_a_value_that_is_not_what_the_service_defines_is_not_believed(self) -> None:
        good = {"ok": True, "pages": 3, "bytes": 10, "sha256": "a" * 64, "basis": "server_counted"}
        for label, answer in {"text pages": {**good, "pages": "3"}, "negative bytes": {**good, "bytes": -1}, "bool pages": {**good, "pages": True},
                              "short digest": {**good, "sha256": "abc"}, "upper-case digest": {**good, "sha256": "A" * 64},
                              "another basis": {**good, "basis": "claimed"}, "a huge digest string": {**good, "sha256": "a" * 300_000}}.items():
            with self.child(f"import json\nprint(json.dumps({answer!r}))\n"):
                self.assertEqual(runner.run_child(["inspect", "x"], timeout=10), {"ok": False, "code": "SPLIT_CHILD_FAILED"}, label)
        with self.child(f"import json\nprint(json.dumps({good!r}))\n"):
            self.assertEqual(runner.run_child(["inspect", "x"], timeout=10), good)

    def test_an_endless_writer_is_cut_off_at_the_read_cap_long_before_the_wall_clock_bound(self) -> None:
        started = time.monotonic()
        with self.child("import sys\nwhile True:\n    sys.stdout.write('x' * 65536)\n    sys.stdout.flush()\n"):
            result = runner.run_child(["inspect", "x"], timeout=40)
        self.assertEqual(result, {"ok": False, "code": "SPLIT_CHILD_FAILED"}, "a flood is a failed child, not a timeout")
        self.assertLess(time.monotonic() - started, 15)

    def test_a_named_refusal_passes_through_unchanged(self) -> None:
        with self.child("import json\nprint(json.dumps({'ok': False, 'code': 'SOURCE_ENCRYPTED'}))\n"):
            self.assertEqual(runner.run_child(["inspect", "x"], timeout=10), {"ok": False, "code": "SOURCE_ENCRYPTED"})

    def test_the_child_environment_carries_no_service_secret(self) -> None:
        seen = self.dir / "env.json"
        body = f"import json, os\nopen({str(seen)!r}, 'w').write(json.dumps(sorted(os.environ)))\nprint(json.dumps({{'ok': False, 'code': 'RANGE_INVALID'}}))\n"
        secrets = {"TAVONEL_SPLIT_HMAC": "s" * 40, "TAVONEL_SPLIT_ALLOWED_HOST_SUFFIXES": ".r2.example", "AWS_SECRET_ACCESS_KEY": "k"}
        with mock.patch.dict(os.environ, secrets), self.child(body):
            runner.run_child(["inspect", "x"], timeout=10)
        names = json.loads(seen.read_text())
        for name in secrets:
            self.assertNotIn(name, names)

    def test_a_child_that_cannot_start_is_unavailable_which_is_the_only_retryable_start_failure(self) -> None:
        with mock.patch.object(runner.subprocess, "Popen", side_effect=OSError("no process")):
            self.assertEqual(runner.run_child(["inspect", "x"], timeout=1), {"ok": False, "code": "SPLIT_UNAVAILABLE"})

    def test_every_code_the_runner_can_emit_is_in_the_vocabulary(self) -> None:
        for code in ("SPLIT_TIMEOUT", "SPLIT_CHILD_FAILED", "SPLIT_UNAVAILABLE"):
            self.assertIn(code, REFUSAL_CODES)


if __name__ == "__main__":
    unittest.main()
