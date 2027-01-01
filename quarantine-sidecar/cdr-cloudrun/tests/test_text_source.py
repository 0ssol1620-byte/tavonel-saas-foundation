"""Native text sources: the shared fixtures, the gated route, and what ships in the image."""

from __future__ import annotations

import base64
import dataclasses
import hashlib
import json
import os
import re
import secrets
import subprocess
import sys
import unittest
from datetime import UTC, datetime
from pathlib import Path
from unittest.mock import patch

SERVICE_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(SERVICE_ROOT))
sys.path.insert(0, str(Path(__file__).resolve().parent))
os.environ.setdefault("TAVONEL_CDR_HMAC", "fixture-cdr-hmac-secret-that-is-long-enough-123")

from clamd_stub import FakeClamd  # noqa: E402

for _name, _value in FakeClamd("clean").start().env().items():
    os.environ.setdefault(_name, _value)

from fastapi.testclient import TestClient  # noqa: E402

import app as app_module  # noqa: E402
import text_source  # noqa: E402

FIXTURES = SERVICE_ROOT.parents[1] / "shared" / "textSourceFixtures.json"


def fixture_bytes(entry: dict) -> bytes:
    return base64.b64decode(entry["base64"]) if "base64" in entry else entry["text"].encode("utf-8")


def digest(data: bytes) -> str:
    return f"sha256:{hashlib.sha256(data).hexdigest()}"


class SharedFixtureTest(unittest.TestCase):
    """The same file is run by nextjs/lib/text-source-fixtures.test.ts."""

    def setUp(self) -> None:
        # Fail closed: a missing file means the two implementations were never compared.
        self.fixtures = json.loads(FIXTURES.read_text(encoding="utf-8"))

    def test_accepted(self) -> None:
        for entry in self.fixtures["accepted"]:
            with self.subTest(entry["name"]):
                source = fixture_bytes(entry)
                canonical = entry["canonical"].encode("utf-8")
                result = text_source.parse(source, entry["format"])
                self.assertIsInstance(result, text_source.Parsed)
                self.assertEqual(result.canonical, canonical)
                self.assertEqual(result.manifest, {
                    "schema": "tavonel.sanitized_text.v1",
                    "format": entry["format"],
                    "sourceSha256": digest(source),
                    "sourceByteLength": len(source),
                    "sha256": digest(canonical),
                    "byteLength": len(canonical),
                    "lineCount": entry["lineCount"],
                    "recordCount": entry["recordCount"],
                    "bomRemoved": entry["bomRemoved"],
                    "newlinesNormalized": entry["newlinesNormalized"],
                })

    def test_refused(self) -> None:
        for entry in self.fixtures["refused"]:
            with self.subTest(entry["name"]):
                self.assertEqual(
                    text_source.parse(fixture_bytes(entry), entry["format"]),
                    text_source.Refusal(entry["code"], entry["line"]),
                )

    def test_classified(self) -> None:
        for entry in self.fixtures["classified"]:
            with self.subTest(entry["filename"], mime=entry["mime"]):
                self.assertEqual(text_source.classify(entry["filename"], entry["mime"]), entry["format"])

    def test_bounds(self) -> None:
        self.assertEqual(text_source.parse(b"abcd", "txt", max_bytes=3), text_source.Refusal("SOURCE_TOO_LARGE"))
        depth = text_source.MAX_JSON_DEPTH
        nested = lambda n: ("[" * n + '"[[{"' + "]" * n).encode()  # noqa: E731
        self.assertIsInstance(text_source.parse(nested(depth), "json"), text_source.Parsed)
        self.assertEqual(text_source.parse(nested(depth + 1), "json"), text_source.Refusal("JSON_TOO_DEEP"))


class FlagTest(unittest.TestCase):
    def test_unset_and_zero_are_off_and_anything_unreadable_refuses_the_boot(self) -> None:
        self.assertFalse(text_source.native_text_enabled({}))
        self.assertFalse(text_source.native_text_enabled({text_source.ENABLED_ENV: "0"}))
        self.assertTrue(text_source.native_text_enabled({text_source.ENABLED_ENV: "1"}))
        with self.assertRaises(RuntimeError):
            text_source.native_text_enabled({text_source.ENABLED_ENV: "true"})

    def test_the_service_definition_ships_it_off(self) -> None:
        definition = (SERVICE_ROOT / "service.yaml").read_text(encoding="utf-8")
        self.assertRegex(definition, r'name: TAVONEL_CDR_NATIVE_TEXT\s+value: "0"')

    def test_the_image_copies_every_local_module_app_imports(self) -> None:
        source = (SERVICE_ROOT / "app.py").read_text(encoding="utf-8")
        imported = {a or b for a, b in re.findall(r"^(?:import (\w+)|from (\w+) import)", source, re.MULTILINE)}
        local = {name for name in imported if (SERVICE_ROOT / f"{name}.py").is_file()}
        dockerfile = (SERVICE_ROOT / "Dockerfile").read_text(encoding="utf-8")
        copied = " ".join(line for line in dockerfile.splitlines() if line.startswith("COPY "))
        self.assertIn("text_source", local)
        self.assertEqual([name for name in sorted(local) if f"{name}.py" not in copied], [])


ROUTE_SCRIPT = """
import sys, unittest
sys.path.insert(0, sys.argv[1]); sys.path.insert(0, sys.argv[2])
import test_text_source
suite = unittest.defaultTestLoader.loadTestsFromTestCase(test_text_source.EnabledRouteTest)
sys.exit(0 if unittest.TextTestRunner().run(suite).wasSuccessful() else 1)
"""


class RouteGateTest(unittest.TestCase):
    @unittest.skipIf(app_module.NATIVE_TEXT_ENABLED, "this process booted with the flag on")
    def test_off_registers_nothing(self) -> None:
        self.assertNotIn(text_source.PATH, [route.path for route in app_module.app.routes])
        self.assertEqual(TestClient(app_module.app).post(text_source.PATH).status_code, 404)

    def test_on_in_a_fresh_process(self) -> None:
        # The flag is read at boot, so the enabled service needs its own interpreter.
        completed = subprocess.run(
            [sys.executable, "-c", ROUTE_SCRIPT, str(SERVICE_ROOT), str(Path(__file__).resolve().parent)],
            env={**os.environ, text_source.ENABLED_ENV: "1"},
            capture_output=True, text=True, timeout=120,
        )
        self.assertEqual(completed.returncode, 0, completed.stderr)


@unittest.skipUnless(app_module.NATIVE_TEXT_ENABLED, "run by RouteGateTest with the flag on")
class EnabledRouteTest(unittest.TestCase):
    def post(self, data: bytes, filename: str, mime: str, *, signed_digest: str | None = None, signed: bool = True):
        signed_digest = signed_digest or digest(data)
        timestamp = datetime.now(UTC).isoformat()
        request_id = secrets.token_urlsafe(18)
        headers = {
            "x-tavonel-input-sha256": signed_digest,
            "x-tavonel-cdr-timestamp": timestamp,
            "x-tavonel-cdr-request-id": request_id,
            "x-tavonel-cdr-signature": app_module.cdr_request_signature(
                os.environ["TAVONEL_CDR_HMAC"], timestamp, request_id, signed_digest),
        } if signed else {}
        return TestClient(app_module.app).post(text_source.PATH, headers=headers, files={"source": (filename, data, mime)})

    def test_returns_canonical_bytes_and_manifest_without_rendering(self) -> None:
        data = "\ufeffid,note\r\n1,값\r\n".encode("utf-8")
        with patch.object(app_module, "convert_to_pdf", side_effect=AssertionError("rendered")):
            response = self.post(data, "ledger.csv", "text/csv")
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.content, "id,note\n1,값\n".encode("utf-8"))
        self.assertEqual(response.headers["content-type"], "text/plain; charset=utf-8")
        self.assertEqual(response.headers["x-tavonel-cdr-output-sha256"], digest(response.content))
        self.assertEqual(response.headers["x-tavonel-input-sha256"], digest(data))
        self.assertEqual(json.loads(response.headers["x-tavonel-text-manifest"])["recordCount"], 2)
        self.assertEqual(json.loads(response.headers["x-tavonel-malware-scan"])["verdict"], "clean")

    def test_refusals_carry_their_frozen_detail(self) -> None:
        for data, filename, mime, code in (
            (b"{", "a.json", "application/json", "JSON_INVALID"),
            (b"", "a.txt", "text/plain", "SOURCE_EMPTY"),
            (b"a", "a.pdf", "application/pdf", "FORMAT_UNQUALIFIED"),
        ):
            with self.subTest(code):
                response = self.post(data, filename, mime)
                self.assertEqual(response.status_code, 422)
                self.assertEqual(response.json()["detail"], text_source.REFUSAL_DETAIL[code])

    def assert_refused(self, response, status: int, detail: str) -> None:
        self.assertEqual(response.status_code, status, response.text[:200])
        self.assertEqual(response.json()["detail"], detail)
        for header in ("x-tavonel-cdr-status", "x-tavonel-cdr-output-sha256", "x-tavonel-text-manifest"):
            self.assertNotIn(header, response.headers)

    def test_bytes_that_are_not_utf8_text_are_refused(self) -> None:
        for name, data, code in (
            ("utf-16 le with a BOM", "\ufeff한글".encode("utf-16-le"), "ENCODING_UNSUPPORTED"),
            ("utf-16 be with a BOM", "\ufeff한글".encode("utf-16-be"), "ENCODING_UNSUPPORTED"),
            ("utf-16 without a BOM", "abc".encode("utf-16-le"), "CONTROL_CHARACTER"),
            ("cp949", "한글".encode("cp949"), "ENCODING_UNSUPPORTED"),
            ("overlong slash", b"a\xc0\xaf", "ENCODING_UNSUPPORTED"),
            ("encoded surrogate", b"a\xed\xa0\x80", "ENCODING_UNSUPPORTED"),
            ("truncated sequence", "한".encode("utf-8")[:2], "ENCODING_UNSUPPORTED"),
            ("binary under a text name", b"PK\x03\x04\x00\x00", "CONTROL_CHARACTER"),
        ):
            with self.subTest(name):
                self.assert_refused(self.post(data, "a.txt", "text/plain"), 422, text_source.REFUSAL_DETAIL[code])

    def test_the_size_limit_is_inclusive(self) -> None:
        response = self.post(b"a" * text_source.MAX_BYTES, "a.txt", "text/plain")
        self.assertEqual(response.status_code, 200, response.text[:200])
        self.assertEqual(len(response.content), text_source.MAX_BYTES)

    def test_one_byte_over_is_refused_at_either_intake_stage(self) -> None:
        data = b"a" * (text_source.MAX_BYTES + 1)
        # Stage "0": the service input ceiling is also 5 MiB and answers before the scanner.
        stage0 = dataclasses.replace(app_module.LIMITS, input_bytes=text_source.MAX_BYTES)
        with patch.object(app_module, "LIMITS", stage0), \
                patch.object(app_module, "scan_or_refuse", side_effect=AssertionError("scanned")):
            self.assert_refused(self.post(data, "a.txt", "text/plain"), 413,
                                "CDR source exceeds the controlled-beta size limit")
        # Stage "1" admits 25 MiB for a PDF. A text source still stops at 5 MiB.
        stage1 = dataclasses.replace(app_module.LIMITS, input_bytes=25 * 1024 * 1024)
        with patch.object(app_module, "LIMITS", stage1):
            self.assert_refused(self.post(data, "a.txt", "text/plain"), 422,
                                text_source.REFUSAL_DETAIL["SOURCE_TOO_LARGE"])

    def test_authentication_and_digest_come_first(self) -> None:
        self.assertEqual(self.post(b"a", "a.txt", "text/plain", signed=False).status_code, 401)
        response = self.post(b"a", "a.txt", "text/plain", signed_digest=digest(b"b"))
        self.assertEqual(response.json()["detail"], "CDR source digest does not match the uploaded body")

    def test_the_scan_runs_before_the_parser(self) -> None:
        refusal = app_module.HTTPException(503, "scanner down")
        with patch.object(app_module, "scan_or_refuse", side_effect=refusal), \
                patch.object(text_source, "parse", side_effect=AssertionError("parsed before the scan")):
            self.assertEqual(self.post(b"a", "a.txt", "text/plain").status_code, 503)


if __name__ == "__main__":
    unittest.main()
