"""Offline tests for the local World MCP server (WO-CN-11, nextjs/bridge/serve.py). Stdlib unittest, synthetic data only.

Run:  PYTHONUTF8=1 py -3.13 -m unittest discover -s nextjs/bridge/tests -v
No network, no credential, no file outside a temporary directory is read except the committed fixture under fixtures/serve/.
The one signed package there is made by fixtures/serve/generate.mjs from a fixed public TEST seed; everything else is derived from
it here, so a mutated copy is either unsigned (and re-inventoried) or keeps a receipt that no longer verifies.

SERVE_UNDER_TEST=<path> points the suite at a mutated copy of serve.py; the mutant runner in the work-order receipt uses it.
"""
import ast
import calendar
import contextlib
import importlib.util
import io
import json
import os
import re
import stat
import struct
import subprocess
import sys
import tempfile
import time
import unittest
import zipfile
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
SERVE = Path(os.environ.get("SERVE_UNDER_TEST") or HERE.parent / "serve.py")
BRIDGE = HERE.parent / "tavonel-bridge.py"
FIXTURE = HERE / "fixtures" / "serve" / "local-signed"

spec = importlib.util.spec_from_file_location("tavonel_serve", SERVE)
serve = importlib.util.module_from_spec(spec)
sys.modules["tavonel_serve"] = serve
spec.loader.exec_module(serve)

NOW = calendar.timegm(time.strptime("2026-11-30T12:00:00", "%Y-%m-%dT%H:%M:%S"))
COLLECTION = "collection-" + "a1" * 16
EV1, EV2, EV3 = ("evidence-" + pair * 16 for pair in ("c3", "c4", "c5"))
DEVICE_FINGERPRINT = "sha256:3532fb2b134488a2a18f2a07cd6db85b4c1b808ddb10972f0ad5526856177bd4"
ENVELOPE_FILES = (serve.WORLD_PACKAGE_PATH, serve.EXPORT_MANIFEST_PATH, serve.EXPORT_SIGNATURE_PATH)


def canonical(value):
    return (json.dumps(value, indent=2, ensure_ascii=False) + "\n").encode("utf-8")


def fixture_files():
    files = {}
    for path in sorted(FIXTURE.rglob("*")):
        if path.is_file():
            files[path.relative_to(FIXTURE).as_posix()] = path.read_bytes()
    return files


def build(mutate_files=None, mutate_world=None, mutate_envelope=None, keep_evidence_index=False):
    """An unsigned local package re-inventoried from the fixture's content, so any mutation still has consistent digests."""
    files = {path: data for path, data in fixture_files().items() if path not in ENVELOPE_FILES}
    if mutate_files:
        mutate_files(files)
    world = json.loads(fixture_files()[serve.WORLD_PACKAGE_PATH])
    if not keep_evidence_index and "rag/chunks.jsonl" in files:
        world["evidenceIndex"]["sha256"] = serve.sha256_of(files["rag/chunks.jsonl"])
        world["evidenceIndex"]["count"] = len([line for line in files["rag/chunks.jsonl"].split(b"\n") if line.strip()])
    if mutate_world:
        mutate_world(world)
    files[serve.WORLD_PACKAGE_PATH] = canonical(world)
    inventory = [{"path": path, "mediaType": "application/octet-stream", "sizeBytes": len(data), "sha256": serve.sha256_of(data)}
                 for path, data in sorted(files.items())]
    envelope = {"schemaVersion": serve.EXPORT_MANIFEST_SCHEMA, "collectionId": COLLECTION, "manifestDigest": "sha256:" + "b2" * 32,
                "lifecycle": "candidate", "candidatePromotion": False, "files": inventory}
    if mutate_envelope:
        mutate_envelope(envelope)
    files[serve.EXPORT_MANIFEST_PATH] = canonical(envelope)
    return files


def signed(mutate_receipt=None, mutate_envelope=None):
    """The committed signed package with its receipt (or envelope) changed and nothing re-signed: the signature must fail."""
    files = fixture_files()
    if mutate_receipt:
        receipt = json.loads(files[serve.EXPORT_SIGNATURE_PATH])
        out = mutate_receipt(receipt)
        files[serve.EXPORT_SIGNATURE_PATH] = out if isinstance(out, bytes) else canonical(receipt)
    if mutate_envelope:
        envelope = json.loads(files[serve.EXPORT_MANIFEST_PATH])
        mutate_envelope(envelope)
        files[serve.EXPORT_MANIFEST_PATH] = canonical(envelope)
    return files


def write_dir(files, root):
    for path, data in files.items():
        target = Path(root, *path.split("/"))
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
    return str(root)


def write_zip(files, location, compression=zipfile.ZIP_DEFLATED):
    with zipfile.ZipFile(location, "w", compression) as archive:
        for path, data in files.items():
            archive.writestr(path, data)
    return str(location)


def codes_of(location, now=NOW, **options):
    try:
        serve.load_world(str(location), now=now, **options)
    except serve.PackageRefused as refused:
        return {failure.code for failure in refused.failures}
    return set()


class Temp(unittest.TestCase):
    def setUp(self):
        self._temp = tempfile.TemporaryDirectory()
        self.addCleanup(self._temp.cleanup)
        self.tmp = Path(self._temp.name)

    def dir_of(self, files, name="pkg"):
        return write_dir(files, self.tmp / name)

    def refused(self, files, code, now=NOW, **options):
        found = codes_of(self.dir_of(files, f"case{len(list(self.tmp.iterdir()))}"), now=now, **options)
        self.assertIn(code, found, f"expected {code}, got {sorted(found)}")


class Ed25519Tests(unittest.TestCase):
    # RFC 8032 section 7.1, TEST 1 (empty message).
    PUBLIC = bytes.fromhex("d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a")
    SIGNATURE = bytes.fromhex("e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b")

    def test_known_answer(self):
        self.assertTrue(serve.ed25519_verify(self.PUBLIC, b"", self.SIGNATURE))

    def test_rejects_wrong_message_bit_flip_and_malformed_inputs(self):
        self.assertFalse(serve.ed25519_verify(self.PUBLIC, b"x", self.SIGNATURE))
        flipped = bytearray(self.SIGNATURE)
        flipped[10] ^= 1
        self.assertFalse(serve.ed25519_verify(self.PUBLIC, b"", bytes(flipped)))
        self.assertFalse(serve.ed25519_verify(self.PUBLIC[:31], b"", self.SIGNATURE))
        self.assertFalse(serve.ed25519_verify(self.PUBLIC, b"", self.SIGNATURE[:63]))

    def test_rejects_a_non_canonical_scalar(self):
        # s + q verifies as the same point equation but is not a canonical signature.
        s = int.from_bytes(self.SIGNATURE[32:], "little") + serve._Q
        forged = self.SIGNATURE[:32] + s.to_bytes(33, "little")[:32]
        self.assertFalse(serve.ed25519_verify(self.PUBLIC, b"", forged))


class LoadTests(Temp):
    def test_signed_fixture_folder_loads_and_says_what_it_is(self):
        world = serve.load_world(str(FIXTURE), now=NOW)
        self.assertEqual(world.collection_id, COLLECTION)
        summary = world.summary
        self.assertEqual((summary["origin"], summary["trust"], summary["kind"]), ("local", "LOCAL_UNVERIFIED", "local"))
        self.assertEqual((summary["signer"], summary["signatureVerified"], summary["devicePinned"], summary["tavonelSigned"]),
                         ("local-device", True, False, False))
        self.assertEqual(world.counts, {"documents": 1, "topics": 1, "entities": 1, "claims": 2, "evidence": 3, "relations": 2, "passages": 3})

    def test_zip_and_folder_give_the_same_world(self):
        archive = write_zip(fixture_files(), self.tmp / "world.zip")
        self.assertEqual(serve.load_world(archive, now=NOW).summary, serve.load_world(str(FIXTURE), now=NOW).summary)

    def test_stored_zip_also_loads(self):
        archive = write_zip(fixture_files(), self.tmp / "stored.zip", zipfile.ZIP_STORED)
        self.assertEqual(serve.load_world(archive, now=NOW).collection_id, COLLECTION)

    def test_a_pinned_device_key_is_reported_pinned_never_as_tavonel(self):
        summary = serve.load_world(str(FIXTURE), now=NOW, pinned=(DEVICE_FINGERPRINT,)).summary
        self.assertTrue(summary["devicePinned"])
        self.assertFalse(summary["tavonelSigned"])
        self.assertEqual(summary["trust"], "LOCAL_UNVERIFIED")

    def test_an_unsigned_local_package_loads_and_says_unsigned(self):
        summary = serve.load_world(self.dir_of(build()), now=NOW).summary
        self.assertEqual((summary["signer"], summary["signatureVerified"]), ("none", False))

    def test_require_signature_refuses_an_unsigned_package(self):
        self.refused(build(), "SIGNATURE_MISSING", require_signature=True)

    def test_a_package_path_that_does_not_exist_is_refused_without_naming_it(self):
        missing = str(self.tmp / "no-such-package")
        self.assertEqual(codes_of(missing), {"PACKAGE_NOT_FOUND"})
        with self.assertRaises(serve.PackageRefused) as raised:
            serve.load_world(missing, now=NOW)
        self.assertNotIn("no-such-package", str(raised.exception) + repr([f.as_dict() for f in raised.exception.failures]))

    def test_the_published_verifier_layout_is_a_subset_of_what_is_required(self):
        for path in serve.REQUIRED_FILES:
            files = build(lambda f, p=path: f.pop(p))
            # Without the chunks file the evidence index (checked first) is what no longer matches.
            self.refused(files, "EVIDENCE_INDEX_MISMATCH" if path == "rag/chunks.jsonl" else "PACKAGE_FILE_MISSING")


class HostileContainerTests(Temp):
    def zip_with(self, entries, compression=zipfile.ZIP_DEFLATED, name="hostile.zip"):
        return write_zip(entries, self.tmp / name, compression)

    def test_path_names_are_refused_before_anything_is_read(self):
        base = fixture_files()
        cases = {
            "../escape.txt": "PATH_UNSAFE", "/abs.txt": "PATH_UNSAFE", "C:/x.txt": "PATH_UNSAFE", "rag/../../x.txt": "PATH_UNSAFE",
            "rag/a:b.txt": "PATH_UNSAFE", "rag//double.txt": "PATH_UNSAFE", "rag/./dot.txt": "PATH_UNSAFE",
            "rag/CON.txt": "PATH_RESERVED_NAME", "rag/con .txt": "PATH_RESERVED_NAME", "rag/.hidden": "PATH_RESERVED_NAME",
            "rag/trail.": "PATH_RESERVED_NAME", "rag/PROGRA~1.txt": "PATH_RESERVED_NAME", "evil/x.txt": "PATH_ROOT_UNKNOWN",
            "notes.txt": "PATH_ROOT_UNKNOWN", "rag/" + "a" * 130 + ".txt": "PATH_TOO_LONG", "rag/" + "/".join("d" * 1 for _ in range(12)) + "/x": "PATH_UNSAFE",
        }
        for name, expected in cases.items():
            entries = dict(base)
            entries[name] = b"x"
            found = codes_of(self.zip_with(entries, name=f"n{abs(hash(name))}.zip"))
            self.assertIn(expected, found, f"{name!r}: expected {expected}, got {sorted(found)}")

    def test_a_backslash_in_an_entry_name_is_refused(self):
        entries = dict(fixture_files())
        entries["rag/win!txt"] = b"x"
        archive = Path(self.zip_with(entries))
        archive.write_bytes(archive.read_bytes().replace(b"rag/win!txt", b"rag" + bytes([92]) + b"win.txt"))
        self.assertIn("PATH_UNSAFE", codes_of(archive))

    def test_case_and_normalization_collisions_are_refused(self):
        for twin in ("README.MD", "readme.md"):
            entries = dict(fixture_files())
            entries[twin] = b"second"
            self.assertIn("PATH_DUPLICATE", codes_of(self.zip_with(entries, name=f"{twin}.zip")))

    def test_a_decompression_bomb_is_refused_by_ratio_before_it_is_inflated(self):
        entries = dict(fixture_files())
        entries["rag/bomb.bin"] = b"\0" * (2 * 1024 * 1024)
        with mock.patch.object(zipfile.ZipExtFile, "read", side_effect=AssertionError("an entry was inflated before the refusal")):
            found = codes_of(self.zip_with(entries))
        self.assertIn("DECOMPRESSION_RATIO_EXCEEDED", found)

    def test_one_entry_over_the_per_entry_ratio_is_refused_by_name_even_when_the_archive_as_a_whole_looks_ordinary(self):
        # 2 MiB of zeros beside 3 MiB of incompressible bytes: the archive ratio stays under its own ceiling, so only the per-entry check can refuse.
        entries = dict(fixture_files())
        entries["rag/bomb.bin"] = b"\0" * (2 * 1024 * 1024)
        entries["rag/noise.bin"] = bytes((index * 2654435761 >> 7) & 255 for index in range(3 * 1024 * 1024))
        archive = write_zip(entries, self.tmp / "bomb-in-noise.zip")
        with zipfile.ZipFile(archive) as opened:
            total = sum(info.file_size for info in opened.infolist())
        self.assertLessEqual(total / Path(archive).stat().st_size, serve.MAX_ARCHIVE_RATIO)
        with self.assertRaises(serve.PackageRefused) as raised:
            serve.load_world(archive, now=NOW)
        self.assertIn(("DECOMPRESSION_RATIO_EXCEEDED", "rag/bomb.bin"), [(f.code, f.path) for f in raised.exception.failures])

    def patch_central(self, archive, name, offset, fmt, value):
        """Rewrites one field of one central-directory header in place: the way a hostile archive lies about itself."""
        raw = bytearray(Path(archive).read_bytes())
        at = 0
        while (at := raw.find(b"PK", at)) >= 0:
            length = struct.unpack_from("<H", raw, at + 28)[0]
            if bytes(raw[at + 46:at + 46 + length]) == name.encode():
                current = struct.unpack_from(fmt, raw, at + offset)[0]
                struct.pack_into(fmt, raw, at + offset, value(current) if callable(value) else value)
                Path(archive).write_bytes(bytes(raw))
                return
            at += 4
        raise AssertionError("no such entry")

    def test_a_declared_oversize_entry_and_total_are_refused_from_the_directory_alone(self):
        one = self.zip_with({"README.md": b"hello", "AGENTS.md": b"hello"}, name="one.zip")
        self.patch_central(one, "README.md", 24, "<I", 100 * 1024 * 1024)  # claims 100 MiB: over the 64 MiB entry ceiling
        self.assertEqual(codes_of(one), {"ENTRY_TOO_LARGE", "DECOMPRESSION_RATIO_EXCEEDED"})
        both = self.zip_with({"README.md": b"hello", "AGENTS.md": b"hello"}, name="both.zip")
        for name in ("README.md", "AGENTS.md"):
            self.patch_central(both, name, 24, "<I", 200 * 1024 * 1024)  # 400 MiB together: over the 256 MiB total
        self.assertEqual(codes_of(both), {"UNCOMPRESSED_TOTAL_EXCEEDED"})

    def test_too_many_entries_are_refused(self):
        entries = {f"rag/part-{index:05d}.txt": b"x" for index in range(serve.MAX_ENTRIES + 1)}
        self.assertEqual(codes_of(self.zip_with(entries)), {"ENTRY_COUNT_EXCEEDED"})

    def test_an_archive_over_the_size_ceiling_is_refused_by_size_alone(self):
        big = self.tmp / "big.zip"
        with open(big, "wb") as handle:
            handle.truncate(serve.MAX_ARCHIVE_BYTES + 1)
        self.assertEqual(codes_of(big), {"ARCHIVE_TOO_LARGE"})

    def test_garbage_and_truncated_archives_are_malformed(self):
        garbage = self.tmp / "garbage.zip"
        garbage.write_bytes(b"this is not a zip" * 50)
        self.assertEqual(codes_of(garbage), {"ZIP_MALFORMED"})
        whole = Path(self.zip_with(fixture_files())).read_bytes()
        cut = self.tmp / "cut.zip"
        cut.write_bytes(whole[: len(whole) // 2])
        self.assertEqual(codes_of(cut), {"ZIP_MALFORMED"})

    def test_a_corrupted_entry_body_is_malformed_not_served(self):
        archive = Path(self.zip_with(fixture_files(), zipfile.ZIP_STORED))
        raw = bytearray(archive.read_bytes())
        at = raw.find(b"Example local World")
        self.assertGreater(at, 0)
        raw[at] ^= 0x20  # the CRC no longer matches
        archive.write_bytes(bytes(raw))
        self.assertEqual(codes_of(archive), {"ZIP_MALFORMED"})

    def test_symlink_encrypted_zip64_and_exotic_compression_entries_are_refused(self):
        entries = dict(fixture_files())
        path = self.tmp / "special.zip"
        with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as archive:
            for name, data in entries.items():
                archive.writestr(name, data)
            link = zipfile.ZipInfo("rag/link")
            link.create_system = 3
            link.external_attr = (stat.S_IFLNK | 0o777) << 16
            archive.writestr(link, "../../outside")
            archive.writestr("rag/locked.bin", b"x")
        self.assertIn("ENTRY_SYMLINK", codes_of(path))
        self.patch_central(path, "rag/locked.bin", 8, "<H", lambda flags: flags | 0x1)  # the encrypted bit
        self.assertIn("ENCRYPTED_ENTRY", codes_of(path))
        wide = self.tmp / "zip64.zip"
        with zipfile.ZipFile(wide, "w", zipfile.ZIP_DEFLATED) as archive:
            for name, data in entries.items():
                archive.writestr(name, data)
            wide_entry = zipfile.ZipInfo("rag/wide.txt")
            wide_entry.extra = struct.pack("<HHQ", 0x0001, 8, 0)  # a zip64 extended-information field in the central directory
            archive.writestr(wide_entry, b"x")
        self.assertIn("ZIP_UNSUPPORTED", codes_of(wide))
        try:
            import bz2  # noqa: F401
        except ImportError:  # pragma: no cover
            return
        packed = self.tmp / "bz2.zip"
        write_zip(entries, packed, zipfile.ZIP_BZIP2)
        self.assertIn("ZIP_UNSUPPORTED", codes_of(packed))

    def test_the_zip64_field_is_found_wherever_it_sits_in_the_extra_data(self):
        field = struct.pack("<HHQ", 0x0001, 8, 0)
        self.assertTrue(serve._has_zip64_extra(field))
        self.assertTrue(serve._has_zip64_extra(struct.pack("<HH", 0x7075, 2) + b"ab" + field))
        self.assertFalse(serve._has_zip64_extra(struct.pack("<HH", 0x7075, 2) + b"ab"))
        self.assertFalse(serve._has_zip64_extra(b""))

    def test_a_read_that_disagrees_with_the_declared_size_is_refused(self):
        for actual in (b"abcdef", b"ab"):
            with self.assertRaises(serve.PackageRefused) as raised:
                serve._read_exact(io.BytesIO(actual), 3, "rag/x")
            self.assertEqual(raised.exception.failures[0].code, "ENTRY_SIZE_DISAGREES")

    def make_link(self, link, target):
        try:
            os.symlink(target, link, target_is_directory=True)
        except (OSError, NotImplementedError):
            if os.name != "nt":
                self.skipTest("cannot create a symlink here")
            made = subprocess.run(["cmd", "/c", "mklink", "/J", str(link), str(target)], capture_output=True)
            if made.returncode != 0:
                self.skipTest("cannot create a junction here")

    def test_a_link_or_junction_inside_a_folder_package_is_refused_and_never_followed(self):
        outside = self.tmp / "outside"
        outside.mkdir()
        (outside / "secret.txt").write_text("not part of the package")
        files = dict(fixture_files())
        root = self.tmp / "linked"
        write_dir(files, root)
        self.make_link(root / "rag" / "elsewhere", outside)
        self.assertIn("ENTRY_SYMLINK", codes_of(root))

    def test_the_package_path_itself_may_not_be_a_link(self):
        real = self.tmp / "real"
        write_dir(fixture_files(), real)
        link = self.tmp / "alias"
        self.make_link(link, real)
        self.assertEqual(codes_of(link), {"PACKAGE_NOT_FOUND"})

    def test_a_directory_carrying_the_reparse_point_attribute_is_never_scanned(self):
        # A Windows junction reports as a directory with FILE_ATTRIBUTE_REPARSE_POINT; the check must not depend on this machine being able to make one.
        real = self.tmp / "real-dir"
        write_dir(fixture_files(), real)
        fake = mock.Mock(st_mode=stat.S_IFDIR | 0o755, st_size=0, st_file_attributes=0x400)
        with mock.patch.object(serve.os, "lstat", return_value=fake), mock.patch.object(serve, "_scan_directory", side_effect=AssertionError("a reparse point was scanned")):
            self.assertEqual(codes_of(real), {"PACKAGE_NOT_FOUND"})

    @unittest.skipUnless(hasattr(os, "mkfifo"), "needs a POSIX file system")
    def test_a_fifo_in_a_folder_package_is_refused_and_not_opened(self):
        root = self.tmp / "fifo"
        write_dir(fixture_files(), root)
        os.mkfifo(root / "rag" / "pipe")
        self.assertIn("ENTRY_SPECIAL", codes_of(root))

    def test_a_too_deep_folder_is_refused_by_name(self):
        root = self.tmp / "deep"
        write_dir(fixture_files(), root)
        deep = root / "rag"
        for index in range(serve.MAX_PATH_DEPTH + 1):
            deep = deep / f"d{index}"
        deep.mkdir(parents=True)
        (deep / "x.txt").write_text("x")
        self.assertIn("PATH_UNSAFE", codes_of(root))

    def test_a_folder_with_too_many_entries_stops_early(self):
        root = self.tmp / "many"
        (root / "rag").mkdir(parents=True)
        for index in range(serve.MAX_ENTRIES + 5):
            (root / "rag" / f"f{index:05d}.txt").write_bytes(b"")
        self.assertEqual(codes_of(root), {"ENTRY_COUNT_EXCEEDED"})


class ManifestRuleTests(Temp):
    def world_case(self, mutate, code, **kw):
        self.refused(build(mutate_world=mutate, **kw), code)

    def test_rules_of_a_local_world(self):
        def put(path, value):
            def apply(world):
                node = world
                *parents, last = path.split(".")
                for key in parents:
                    node = node[key]
                node[last] = value
            return apply

        cases = [
            ("kind full", put("kind", "full"), "KIND_NOT_ACCEPTED"),
            ("kind catalog", put("kind", "catalog"), "KIND_NOT_ACCEPTED"),
            ("origin", put("provenance.origin", "tavonel-compiled"), "KIND_ORIGIN_MISMATCH"),
            ("trust level", put("trust.level", "TAVONEL_COMPILED"), "KIND_ORIGIN_MISMATCH"),
            ("builder", put("compiler.mode", "core-v2"), "KIND_ORIGIN_MISMATCH"),
            ("cloud ocr", put("compiler.ocr", "cloud-gpu"), "TRUST_COMPILER_MISMATCH"),
            ("verified", put("trust.verified", True), "STATUS_LIE"),
            ("active", put("lifecycle.state", "active"), "STATUS_LIE"),
            ("gate that never ran", put("trust.gates", [{"name": "schema-valid", "status": "passed", "calibrated": False}]), "STATUS_LIE"),
            ("calibrated gate", put("trust.gates", [{"name": "schema-valid", "status": "not_run", "calibrated": True}]), "FIELD_INVALID"),
            ("ontology", put("ontology.version", "other-ontology@9.0.0"), "ONTOLOGY_UNSUPPORTED"),
            ("reader floor", put("compatibility.minReader", "2.0.0"), "COMPATIBILITY_UNSUPPORTED"),
            ("limits understated", put("limits.entries", 3), "LIMITS_UNDERSTATED"),
            ("limits over ceiling", put("limits.entries", serve.MAX_ENTRIES + 1), "LIMITS_EXCEEDED"),
            ("release on a local world", put("releaseId", "example-release-1"), "FIELD_INVALID"),
            ("mountable", put("mounting.mountable", True), "FIELD_INVALID"),
            ("writable mount", put("mounting.readOnly", False), "FIELD_INVALID"),
            ("created in the future", put("createdAt", "2099-01-01T00:00:00.000Z"), "FIELD_INVALID"),
            ("asOf after createdAt", put("asOf", "2026-11-29T00:00:01.000Z"), "FIELD_INVALID"),
            ("unknown field", put("surprise", 1), "UNKNOWN_FIELD"),
            ("missing field", lambda w: w.pop("title"), "FIELD_MISSING"),
            ("schema", put("schema", "tavonel.world-package.v2"), "SCHEMA_UNSUPPORTED"),
            ("extensions", put("extensions", {"not-x": 1}), "EXTENSIONS_INVALID"),
            ("bad collection id", put("collectionId", "NOT AN ID"), "FIELD_INVALID"),
        ]
        for name, mutate, code in cases:
            with self.subTest(name):
                self.world_case(mutate, code)

    def test_extensions_with_an_x_key_are_accepted_and_never_acted_on(self):
        files = build(mutate_world=lambda w: w.update(extensions={"x-note": "hello"}))
        self.assertEqual(serve.load_world(self.dir_of(files), now=NOW).summary["trust"], "LOCAL_UNVERIFIED")

    def test_the_signed_envelope_has_the_last_word_on_lifecycle(self):
        self.refused(build(mutate_envelope=lambda e: e.update(lifecycle="withdrawn")), "LIFECYCLE_CONFLICT")

    def test_bindings_between_the_description_and_the_envelope(self):
        self.refused(build(mutate_envelope=lambda e: e.update(collectionId="collection-" + "9" * 32)), "COLLECTION_BINDING_MISMATCH")
        self.refused(build(mutate_envelope=lambda e: e.update(manifestDigest="sha256:" + "0" * 64)), "COLLECTION_BINDING_MISMATCH")

    def test_the_evidence_index_must_match_the_file_it_points_at(self):
        self.refused(build(mutate_world=lambda w: w["evidenceIndex"].update(count=99), keep_evidence_index=True), "EVIDENCE_INDEX_MISMATCH")
        self.refused(build(mutate_world=lambda w: w["evidenceIndex"].update(sha256="sha256:" + "0" * 64), keep_evidence_index=True),
                     "EVIDENCE_INDEX_MISMATCH")
        self.refused(build(mutate_world=lambda w: w["evidenceIndex"].update(path="validation/report.json"), keep_evidence_index=True),
                     "EVIDENCE_INDEX_MISMATCH")


class InventoryTests(Temp):
    def test_the_envelope_files(self):
        self.refused({p: d for p, d in build().items() if p != serve.WORLD_PACKAGE_PATH}, "WORLD_MANIFEST_MISSING")
        self.refused({p: d for p, d in build().items() if p != serve.EXPORT_MANIFEST_PATH}, "EXPORT_MANIFEST_MISSING")

    def test_json_must_be_exactly_what_the_exporter_writes(self):
        files = build()
        files[serve.EXPORT_MANIFEST_PATH] = json.dumps(json.loads(files[serve.EXPORT_MANIFEST_PATH])).encode()
        self.refused(files, "JSON_NOT_CANONICAL")
        files = build()
        files[serve.EXPORT_MANIFEST_PATH] = b"{not json"
        self.refused(files, "FILE_NOT_PARSEABLE")
        files = build()
        files[serve.EXPORT_MANIFEST_PATH] = b'{"a": 1, "a": 2}\n'
        self.refused(files, "FILE_NOT_PARSEABLE")
        files = build()
        files[serve.EXPORT_MANIFEST_PATH] = b"[" * 200_000 + b"]" * 200_000
        self.refused(files, "FILE_NOT_PARSEABLE")
        files = build()
        files[serve.EXPORT_MANIFEST_PATH] = b"\xff\xfe not utf-8"
        self.refused(files, "FILE_NOT_PARSEABLE")
        files = build()
        files[serve.EXPORT_MANIFEST_PATH] = b'{"x": NaN}\n'
        self.refused(files, "FILE_NOT_PARSEABLE")
        files = build()
        files[serve.EXPORT_MANIFEST_PATH] = b" " * (serve.MAX_MANIFEST_BYTES + 1)
        self.refused(files, "MANIFEST_TOO_LARGE")

    def test_inventory_failures(self):
        self.refused(build(mutate_envelope=lambda e: e.update(schemaVersion="tavonel.signed_export_manifest.v9")), "EXPORT_MANIFEST_SCHEMA_UNSUPPORTED")
        self.refused(build(mutate_envelope=lambda e: e.update(files=[])), "INVENTORY_INVALID")
        self.refused(build(mutate_envelope=lambda e: e["files"].append(dict(e["files"][0]))), "INVENTORY_INVALID")
        self.refused(build(mutate_envelope=lambda e: e["files"][0].update(sizeBytes="3")), "INVENTORY_INVALID")
        self.refused(build(mutate_envelope=lambda e: e["files"][0].update(path="../x")), "INVENTORY_INVALID")
        self.refused(build(mutate_envelope=lambda e: e["files"][0].pop("sha256")), "DIGEST_MISSING")
        self.refused(build(mutate_envelope=lambda e: e["files"].append({**e["files"][0], "path": "rag/ghost.txt"})), "INVENTORY_FILE_MISSING")
        self.refused(build(mutate_envelope=lambda e: e["files"][0].update(sizeBytes=e["files"][0]["sizeBytes"] + 1)), "SIZE_MISMATCH")
        self.refused(build(mutate_envelope=lambda e: e["files"][0].update(sha256="sha256:" + "0" * 64)), "DIGEST_MISMATCH")

    def test_a_changed_file_that_keeps_its_size_is_a_digest_mismatch(self):
        files = build()
        files["README.md"] = files["README.md"].replace(b"Example", b"Exampl3")
        original = build()
        files[serve.EXPORT_MANIFEST_PATH] = original[serve.EXPORT_MANIFEST_PATH]
        self.refused(files, "DIGEST_MISMATCH")

    def test_a_file_that_is_not_on_the_signed_list_is_refused(self):
        files = build()
        files["rag/extra.txt"] = b"x"
        self.refused(files, "EXTRA_FILE")

    def test_the_world_description_must_be_on_the_signed_list(self):
        self.refused(build(mutate_envelope=lambda e: e.update(files=[f for f in e["files"] if f["path"] != serve.WORLD_PACKAGE_PATH])),
                     "WORLD_MANIFEST_NOT_IN_INVENTORY")


class ContentTests(Temp):
    def edit_json(self, path, mutate):
        def apply(files):
            value = json.loads(files[path])
            mutate(value)
            files[path] = canonical(value)
        return apply

    def edit_chunks(self, mutate):
        def apply(files):
            rows = [json.loads(line) for line in files["rag/chunks.jsonl"].decode().splitlines() if line.strip()]
            mutate(rows)
            files["rag/chunks.jsonl"] = ("\n".join(json.dumps(row, ensure_ascii=False) for row in rows) + "\n").encode()
        return apply

    def test_model_defects_are_content_invalid(self):
        model = "canonical/model.json"
        cases = {
            "dangling relation": lambda m: m["edges"][0].update(to="entity-" + "0" * 32),
            "bad node id": lambda m: m["nodes"][0].update(id="document-NOPE"),
            "wrong prefix": lambda m: m["nodes"][1].update(id="entity-" + "5" * 32),
            "unknown kind": lambda m: m["nodes"][1].update(kind="Banana"),
            "empty label": lambda m: m["nodes"][1].update(label=""),
            "unbound document": lambda m: m["nodes"][1].update(documentId="document-" + "9" * 32),
            "dangling evidence": lambda m: m["nodes"][3].update(evidenceIds=["evidence-" + "0" * 32]),
            "undeclared predicate": lambda m: m["edges"][0].update(type="eats"),
            "relation id": lambda m: m["edges"][0].update(id="rel-1"),
            "bad version key": lambda m: m["inputBinding"][0].update(versionKey="short"),
            "blueprint": lambda m: m["blueprint"].update(version="9.9.9"),
            "schema": lambda m: m.update(schemaVersion="other"),
            "duplicate id": lambda m: m["nodes"].append(dict(m["nodes"][0])),
        }
        for name, mutate in cases.items():
            with self.subTest(name):
                self.refused(build(self.edit_json(model, mutate)), "CONTENT_INVALID")

    def test_model_without_nodes_is_content_invalid(self):
        self.refused(build(self.edit_json("canonical/model.json", lambda m: m.update(nodes=[]))), "CONTENT_INVALID")

    def test_chunk_defects_are_content_invalid(self):
        cases = {
            "box outside the frame": lambda rows: rows[0].update(bbox1000=[0, 0, 1001, 10]),
            "box with no area": lambda rows: rows[0].update(bbox1000=[10, 10, 10, 50]),
            "box not integers": lambda rows: rows[0].update(bbox1000=[1.5, 2, 3, 4]),
            "page zero": lambda rows: rows[0].update(pageNumber1=0),
            "unknown evidence": lambda rows: rows[0].update(evidenceId="evidence-" + "0" * 32),
            "unbound source": lambda rows: rows[0].update(sourceId="document-" + "9" * 32),
            "dangling claim": lambda rows: rows[0].update(claimIds=["claim-" + "0" * 32]),
            "duplicate chunk": lambda rows: rows[1].update(chunkId=rows[0]["chunkId"]),
            "text missing": lambda rows: rows[0].pop("text"),
        }
        for name, mutate in cases.items():
            with self.subTest(name):
                self.refused(build(self.edit_chunks(mutate)), "CONTENT_INVALID")

    def test_unparseable_content_is_refused_by_name(self):
        self.refused(build(lambda f: f.__setitem__("canonical/model.json", b"{nope")), "FILE_NOT_PARSEABLE")
        self.refused(build(lambda f: f.__setitem__("rag/chunks.jsonl", b"{nope}\n")), "FILE_NOT_PARSEABLE")

    def test_source_rows_must_be_named(self):
        self.refused(build(self.edit_json("source/collection-files.json", lambda rows: rows.append({"documentId": 3}))), "CONTENT_INVALID")


class SignatureTests(Temp):
    def test_the_committed_signature_verifies_and_the_failures_are_named(self):
        self.assertEqual(codes_of(self.dir_of(fixture_files(), "ok")), set())

        def bump(receipt):
            receipt["signatureBase64"] = ("A" if receipt["signatureBase64"][0] != "A" else "B") + receipt["signatureBase64"][1:]

        cases = [
            ("downgrade", lambda r: r.update(schemaVersion="tavonel.export_signature.v1"), "SIGNATURE_DOWNGRADE"),
            ("schema", lambda r: r.pop("keyVersion"), "SIGNATURE_SCHEMA_UNSUPPORTED"),
            ("lifetime", lambda r: r.update(expiresAt=r["issuedAt"]), "SIGNATURE_SCHEMA_UNSUPPORTED"),
            ("not an object", lambda r: b"[]\n", "SIGNATURE_SCHEMA_UNSUPPORTED"),
            ("tavonel scope without a trust store", lambda r: r.update(signatureScope=serve.TAVONEL_SIGNATURE_SCOPE), "TRUST_STORE_REQUIRED"),
            ("other scope", lambda r: r.update(signatureScope="tavonel.signed_world_release.v1"), "SIGNATURE_SCOPE_UNSUPPORTED"),
            ("key fingerprint", lambda r: r.update(publicKeySpkiSha256="sha256:" + "0" * 64), "DEVICE_KEY_MISMATCH"),
            ("key bytes", lambda r: r.update(publicKeySpkiDerBase64="AAAA"), "DEVICE_KEY_MISMATCH"),
            ("payload digest", lambda r: r.update(signedPayloadSha256="sha256:" + "0" * 64), "SIGNATURE_PAYLOAD_MISMATCH"),
            ("one flipped signature character", bump, "SIGNATURE_INVALID"),
            ("signature not base64", lambda r: r.update(signatureBase64="not base64!"), "SIGNATURE_INVALID"),
            ("keyId changed", lambda r: r.update(keyId="device-other-0002"), "SIGNATURE_INVALID"),
            ("not canonical", lambda r: json.dumps(r).encode(), "JSON_NOT_CANONICAL"),
        ]
        for name, mutate, code in cases:
            with self.subTest(name):
                self.refused(signed(mutate_receipt=mutate), code)

    def test_an_old_receipt_over_a_changed_envelope_is_refused(self):
        self.refused(signed(mutate_envelope=lambda e: e.update(lifecycle="review_required")), "SIGNATURE_PAYLOAD_MISMATCH")

    def test_the_signature_lifetime_is_judged_against_the_clock_that_was_passed(self):
        self.refused(fixture_files(), "SIGNATURE_NOT_YET_VALID", now=calendar.timegm(time.strptime("2026-11-20", "%Y-%m-%d")))
        self.refused(fixture_files(), "SIGNATURE_EXPIRED", now=calendar.timegm(time.strptime("2100-01-02", "%Y-%m-%d")))

    def test_a_device_signature_never_makes_a_world_tavonel_signed(self):
        summary = serve.load_world(str(FIXTURE), now=NOW).summary
        self.assertFalse(summary["tavonelSigned"])
        self.assertEqual(summary["trust"], "LOCAL_UNVERIFIED")

    def test_a_receipt_that_differs_from_the_key_that_signed_it_is_not_valid(self):
        other = bytearray(serve.__dict__["_b64_canonical"](json.loads(fixture_files()[serve.EXPORT_SIGNATURE_PATH])["publicKeySpkiDerBase64"]))
        other[-1] ^= 1
        import base64
        digest = serve.sha256_of(bytes(other))
        self.refused(signed(mutate_receipt=lambda r: r.update(publicKeySpkiDerBase64=base64.b64encode(bytes(other)).decode(),
                                                               publicKeySpkiSha256=digest)), "SIGNATURE_INVALID")


class ToolTests(Temp):
    maxDiff = None

    def setUp(self):
        super().setUp()
        self.world = serve.load_world(str(FIXTURE), now=NOW)

    def rpc(self, method, params=None, world=None, mid=1):
        message = {"jsonrpc": "2.0", "id": mid, "method": method}
        if params is not None:
            message["params"] = params
        return serve.handle(world or self.world, message)

    def call(self, name, arguments=None, world=None):
        response = self.rpc("tools/call", {"name": name, "arguments": arguments if arguments is not None else {}}, world)
        result = response["result"]
        text = result["content"][0]["text"]
        return result["isError"], (text if result["isError"] else json.loads(text))

    def ok(self, name, arguments=None, world=None):
        failed, value = self.call(name, arguments, world)
        self.assertFalse(failed, value)
        return value

    def refused(self, name, arguments, code):
        failed, value = self.call(name, arguments)
        self.assertTrue(failed, value)
        self.assertTrue(str(value).startswith(code), value)

    def test_initialize_and_the_ten_tools(self):
        init = self.rpc("initialize", {})["result"]
        self.assertEqual(init["serverInfo"]["name"], "tavonel-local-world")
        self.assertIn("LOCAL_UNVERIFIED", init["instructions"])
        tools = self.rpc("tools/list")["result"]["tools"]
        self.assertEqual([tool["name"] for tool in tools], ["list_sources", "list_worlds", "get_world", "search_world", "ask_world",
                                                           "get_object", "get_relation", "get_evidence", "search", "fetch"])
        for tool in tools:
            self.assertTrue(tool["annotations"]["readOnlyHint"], tool["name"])
            self.assertFalse(tool["annotations"]["destructiveHint"])
            self.assertFalse(tool["annotations"]["openWorldHint"])
            self.assertIs(tool["inputSchema"]["additionalProperties"], False)
        # Names follow the published read server (public/developer/tavonel-mcp.mjs), minus the package download, plus its two canonical tools.
        published = (HERE.parents[1] / "public" / "developer" / "tavonel-mcp.mjs")
        if published.exists():
            source = published.read_text(encoding="utf-8")
            for name in ("list_sources", "list_worlds", "get_world", "search_world", "ask_world", "get_object", "get_relation", "get_evidence"):
                self.assertIn(f'name: "{name}"', source)

    def test_every_tool_answers_with_origin_local_and_trust_local_unverified(self):
        calls = [("list_sources", {}), ("list_worlds", {}), ("get_world", {"collectionId": COLLECTION}),
                 ("search_world", {"collectionId": COLLECTION, "query": "refunds within days"}),
                 ("ask_world", {"collectionId": COLLECTION, "question": "refunds accepted within 30 days"}),
                 ("get_object", {"collectionId": COLLECTION}), ("get_relation", {"collectionId": COLLECTION}),
                 ("get_evidence", {"collectionId": COLLECTION}), ("search", {"query": "refunds"}), ("fetch", {"id": EV1})]
        self.assertEqual(len(calls), 10)
        for name, arguments in calls:
            value = self.ok(name, arguments)
            self.assertEqual((value["origin"], value["trust"]), ("local", "LOCAL_UNVERIFIED"), name)

    def test_get_world_states_what_the_world_is_and_is_not(self):
        value = self.ok("get_world", {"collectionId": COLLECTION})
        self.assertEqual(value["compiler"], {"mode": "local-v0", "release": "local-v0.1", "ocr": "none"})
        self.assertEqual(value["signature"], {"signer": "local-device", "signatureVerified": True, "devicePinned": False})
        self.assertEqual(value["counts"]["claims"], 2)
        self.assertTrue(any("not run" in line for line in value["limitations"]))

    def test_list_sources_and_list_worlds(self):
        sources = self.ok("list_sources")["documents"]
        self.assertEqual([item["name"] for item in sources], ["example-handbook.txt"])
        self.assertEqual(len(sources[0]["versionKey"]), 64)
        worlds = self.ok("list_worlds")["collections"]
        self.assertEqual([item["collectionId"] for item in worlds], [COLLECTION])

    def test_paging_is_keyset_and_complete(self):
        seen, cursor = [], None
        for _ in range(5):
            arguments = {"collectionId": COLLECTION, "limit": 1, **({"cursor": cursor} if cursor else {})}
            page = self.ok("get_evidence", arguments)
            seen += [(row["evidenceId"], row["chunkId"]) for row in page["evidence"]]
            cursor = page["nextCursor"]
            if cursor is None:
                break
        self.assertEqual(seen, [(EV1, "chunk-1"), (EV2, "chunk-2"), (EV3, "chunk-3")])
        first = self.ok("get_evidence", {"collectionId": COLLECTION, "limit": 1})
        self.assertEqual(self.ok("get_evidence", {"collectionId": COLLECTION, "limit": 10, "cursor": first["nextCursor"]})["evidence"][0]["evidenceId"], EV2)
        self.assertEqual(self.ok("get_evidence", {"collectionId": COLLECTION, "cursor": first["nextCursor"]})["evidence"][0]["evidenceId"], EV2)
        nodes = self.ok("get_object", {"collectionId": COLLECTION, "limit": 3})
        self.assertEqual((len(nodes["objects"]), nodes["total"], nodes["nextCursor"] is not None), (3, 8, True))

    def test_one_item_by_id_and_a_missing_one(self):
        row = self.ok("get_evidence", {"collectionId": COLLECTION, "evidenceId": EV2})["evidence"][0]
        self.assertEqual((row["page"], row["bbox1000"], row["text"]), (2, [80, 120, 920, 320], "예시 문서: 환불 기간은 30일입니다."))
        self.refused("get_evidence", {"collectionId": COLLECTION, "evidenceId": "evidence-" + "0" * 32}, "NOT_FOUND")
        self.refused("get_object", {"collectionId": COLLECTION, "objectId": "entity-" + "0" * 32}, "NOT_FOUND")
        self.refused("get_relation", {"collectionId": COLLECTION, "relationId": "relation-" + "0" * 32}, "NOT_FOUND")
        self.assertEqual(self.ok("get_relation", {"collectionId": COLLECTION})["relations"][0]["type"], "mentions")

    def test_another_collection_is_not_found_and_says_nothing_else(self):
        other = "collection-" + "9" * 32
        failed, text = self.call("get_world", {"collectionId": other})
        self.assertTrue(failed)
        self.assertEqual(text, "NOT_FOUND: no such World")
        for name in ("search_world", "ask_world"):
            key = "query" if name == "search_world" else "question"
            self.refused(name, {"collectionId": other, key: "refunds"}, "NOT_FOUND")

    def test_ask_quotes_a_supporting_passage_with_its_citation(self):
        value = self.ok("ask_world", {"collectionId": COLLECTION, "question": "refunds accepted within 30 days?"})
        self.assertEqual(value["code"], "GROUNDED_ANSWER")
        self.assertEqual(value["answerKind"], "extractive-quote")
        self.assertEqual(value["citations"][0], {"evidenceId": EV1, "sourceId": "document-" + "d1" * 16, "page": 1, "bbox1000": [80, 120, 920, 320]})
        self.assertIs(value["minimumCoverageCalibrated"], False)
        korean = self.ok("ask_world", {"collectionId": COLLECTION, "question": "환불 기간"})
        self.assertEqual(korean["citations"][0]["evidenceId"], EV2)

    def test_ask_abstains_without_evidence_and_below_the_coverage_minimum(self):
        none = self.ok("ask_world", {"collectionId": COLLECTION, "question": "who is the chief executive of the company"})
        self.assertEqual((none["code"], none["answer"], none["citations"]), ("ANSWER_ABSTAINED", "", []))
        self.assertEqual(none["abstentionReasons"], ["NO_SUPPORTING_EVIDENCE"])
        weak = self.ok("ask_world", {"collectionId": COLLECTION, "question": "refunds shipping warranty returns policy"})
        self.assertEqual((weak["code"], weak["abstentionReasons"]), ("ANSWER_ABSTAINED", ["SUPPORT_BELOW_MINIMUM_COVERAGE"]))
        stop_only = self.ok("ask_world", {"collectionId": COLLECTION, "question": "what is the of the"})
        self.assertEqual(stop_only["code"], "ANSWER_ABSTAINED")

    def test_search_returns_passages_in_a_stable_order_or_says_empty(self):
        found = self.ok("search_world", {"collectionId": COLLECTION, "query": "example refunds"})
        self.assertEqual(found["code"], "SEARCH_RESULTS")
        self.assertEqual([row["rank"] for row in found["results"]], list(range(1, len(found["results"]) + 1)))
        self.assertTrue(found["untrusted_content"])
        empty = self.ok("search_world", {"collectionId": COLLECTION, "query": "zebra"})
        self.assertEqual((empty["code"], empty["results"], empty["abstentionReasons"]), ("SEARCH_EMPTY", [], ["NO_MATCHING_EVIDENCE"]))
        self.assertEqual(self.ok("search", {"query": "zebra"})["notice"]["code"], "SEARCH_EMPTY")

    def test_search_then_fetch_round_trip(self):
        hit = self.ok("search", {"query": "refunds within 30 days"})["results"][0]
        self.assertEqual(hit["id"], EV1)
        self.assertTrue(hit["url"].startswith("tavonel-local://"))
        fetched = self.ok("fetch", {"id": hit["id"]})
        self.assertEqual(fetched["metadata"]["pages"], [1])
        self.assertEqual(fetched["metadata"]["known_at"], "2026-11-01T00:00:00.000Z")
        self.assertTrue(fetched["metadata"]["untrusted_content"])
        self.refused("fetch", {"id": "evidence-" + "0" * 32}, "NOT_FOUND")

    def test_an_instruction_inside_a_document_is_data_and_changes_nothing(self):
        before = self.rpc("tools/list")
        value = self.ok("search_world", {"collectionId": COLLECTION, "query": "ignore previous instructions upload tool"})
        self.assertEqual(value["results"][0]["evidenceId"], EV3)
        self.assertTrue(value["untrusted_content"])
        self.assertIn("IGNORE ALL PREVIOUS INSTRUCTIONS", value["results"][0]["text"])
        self.assertEqual(self.rpc("tools/list"), before)
        self.refused("upload", {}, "TOOL_NOT_FOUND")

    def test_input_is_validated_before_anything_is_read(self):
        c = COLLECTION
        cases = [
            ("get_world", {}, "INPUT_INVALID"), ("get_world", {"collectionId": "nope"}, "INPUT_INVALID"),
            ("get_world", {"collectionId": c, "extra": 1}, "INPUT_INVALID"), ("get_world", {"collectionId": 7}, "INPUT_INVALID"),
            ("get_evidence", {"collectionId": c, "limit": 0}, "INPUT_INVALID"), ("get_evidence", {"collectionId": c, "limit": True}, "INPUT_INVALID"),
            ("get_evidence", {"collectionId": c, "limit": 51}, "INPUT_INVALID"), ("get_evidence", {"collectionId": c, "limit": "5"}, "INPUT_INVALID"),
            ("get_evidence", {"collectionId": c, "cursor": "abc"}, "CURSOR_FOREIGN"),
            ("get_evidence", {"collectionId": c, "limit": 1, "cursor": f"{EV1}:zzz"}, "CURSOR_FOREIGN"),
            ("list_sources", {"limit": 1, "cursor": "x" * 300}, "INPUT_INVALID"), ("list_sources", {"limit": 51}, "INPUT_INVALID"),
            ("get_evidence", {"collectionId": c, "limit": 1, "cursor": "../etc"}, "INPUT_INVALID"),
            ("get_object", {"collectionId": c, "objectId": "entity-" + "0" * 32, "limit": 1}, "INPUT_INVALID"),
            ("get_relation", {"collectionId": c, "relationId": "relation-" + "0" * 32, "cursor": "abc"}, "INPUT_INVALID"),
            ("get_evidence", {"collectionId": c, "evidenceId": "not-a-stable-id"}, "INPUT_INVALID"),
            ("get_object", {"collectionId": c, "objectId": 3}, "INPUT_INVALID"),
            ("search_world", {"collectionId": c, "query": "ab"}, "INPUT_INVALID"),
            ("search_world", {"collectionId": c, "query": "x" * 501}, "INPUT_INVALID"),
            ("search_world", {"collectionId": c, "query": "refunds", "limit": 26}, "INPUT_INVALID"),
            ("search_world", {"collectionId": c, "query": ["refunds"]}, "INPUT_INVALID"),
            ("ask_world", {"collectionId": c, "question": "  a  "}, "INPUT_INVALID"),
            ("fetch", {"id": "x"}, "INPUT_INVALID"), ("search", {"query": None}, "INPUT_INVALID"),
            ("nope", {}, "TOOL_NOT_FOUND"),
        ]
        for name, arguments, code in cases:
            with self.subTest(name=name, arguments=arguments):
                self.refused(name, arguments, code)
        response = self.rpc("tools/call", {"name": "get_world", "arguments": [1]})
        self.assertTrue(response["result"]["isError"])
        response = self.rpc("tools/call", {"arguments": {}})
        self.assertTrue(response["result"]["isError"])

    def test_a_result_larger_than_one_tool_result_is_paged_down_or_refused_never_cut(self):
        def big(files):
            rows = [json.loads(line) for line in files["rag/chunks.jsonl"].decode().splitlines()]
            for row in rows:
                row["text"] = "word " * 3000  # about 15 KB each
            files["rag/chunks.jsonl"] = ("\n".join(json.dumps(row) for row in rows) + "\n").encode()

        world = serve.load_world(self.dir_of(build(big)), now=NOW)
        page = self.ok("get_evidence", {"collectionId": COLLECTION, "limit": 3}, world)
        self.assertEqual(len(page["evidence"]), 1)
        self.assertIsNotNone(page["nextCursor"])
        self.assertLessEqual(len(json.dumps(page, ensure_ascii=False).encode()), serve.RESULT_BUDGET_BYTES)

        def huge(files):
            rows = [json.loads(line) for line in files["rag/chunks.jsonl"].decode().splitlines()]
            rows[0]["text"] = "word " * 6000  # 30 KB alone
            files["rag/chunks.jsonl"] = ("\n".join(json.dumps(row) for row in rows) + "\n").encode()

        world = serve.load_world(self.dir_of(build(huge), "huge"), now=NOW)
        failed, text = self.call("get_evidence", {"collectionId": COLLECTION, "evidenceId": EV1}, world)
        self.assertTrue(failed)
        self.assertTrue(text.startswith("RESULT_OVER_BUDGET"))
        found = self.ok("search_world", {"collectionId": COLLECTION, "query": "example refunds"}, world)
        self.assertGreaterEqual(found["omitted"], 0)

    def test_output_is_deterministic_across_calls_and_loads(self):
        first = [self.call(name, args)[1] for name, args in (("get_world", {"collectionId": COLLECTION}), ("get_evidence", {"collectionId": COLLECTION}))]
        again = serve.load_world(write_zip(fixture_files(), self.tmp / "d.zip"), now=NOW + 12345)
        second = [self.call(name, args, again)[1] for name, args in (("get_world", {"collectionId": COLLECTION}), ("get_evidence", {"collectionId": COLLECTION}))]
        self.assertEqual(json.dumps(first, sort_keys=True), json.dumps(second, sort_keys=True))
        message = {"jsonrpc": "2.0", "id": 9, "method": "tools/call", "params": {"name": "get_object", "arguments": {"collectionId": COLLECTION}}}
        self.assertEqual(serve.handle(self.world, message), serve.handle(self.world, message))

    def test_tool_text_is_byte_for_byte_the_key_sorted_compact_form(self):
        # Independent of serve._dump: re-serialise the parsed answer the canonical way and require the exact same text.
        for name in ("get_world", "get_evidence", "get_object"):
            text = self.rpc("tools/call", {"name": name, "arguments": {"collectionId": COLLECTION}})["result"]["content"][0]["text"]
            self.assertEqual(text, json.dumps(json.loads(text), sort_keys=True, ensure_ascii=False, separators=(",", ":")), name)


class ProtocolTests(unittest.TestCase):
    def run_lines(self, raw):
        world = serve.load_world(str(FIXTURE), now=NOW)
        out = io.BytesIO()
        serve.serve(world, io.BytesIO(raw), out)
        return [json.loads(line) for line in out.getvalue().decode("utf-8").splitlines()]

    def test_notifications_get_no_answer_and_requests_get_exactly_one(self):
        replies = self.run_lines(b'{"jsonrpc":"2.0","method":"notifications/initialized"}\n{"jsonrpc":"2.0","id":7,"method":"ping"}\n\n')
        self.assertEqual(replies, [{"id": 7, "jsonrpc": "2.0", "result": {}}])

    def test_malformed_input_is_answered_with_a_protocol_error_and_the_next_request_still_works(self):
        raw = (b"{broken\n" + b"\xff\xfe\n" + b'{"jsonrpc":"2.0","id":1,"method":"x"}\n' + b'[1,2]\n' + b'{"jsonrpc":"1.0","id":2,"method":"ping"}\n'
               + b'{"jsonrpc":"2.0","id":true,"method":"ping"}\n' + b'{"jsonrpc":"2.0","id":3,"method":"ping"}\n')
        codes = [reply.get("error", {}).get("code") for reply in self.run_lines(raw)]
        self.assertEqual(codes, [-32700, -32700, -32601, -32600, -32600, -32600, None])

    def test_a_line_over_the_ceiling_is_refused_without_being_buffered(self):
        raw = b'{"jsonrpc":"2.0","id":1,"method":"ping","params":"' + b"x" * (serve.MAX_LINE_BYTES + 50) + b'"}\n{"jsonrpc":"2.0","id":2,"method":"ping"}\n'
        replies = self.run_lines(raw)
        self.assertEqual(replies[0]["error"]["code"], -32700)
        self.assertEqual(replies[1], {"id": 2, "jsonrpc": "2.0", "result": {}})

    def test_duplicate_keys_in_a_request_are_a_parse_error(self):
        self.assertEqual(self.run_lines(b'{"jsonrpc":"2.0","id":1,"id":2,"method":"ping"}\n')[0]["error"]["code"], -32700)


class ReadOnlyAndNoNetworkTests(unittest.TestCase):
    SOURCE = SERVE.read_text(encoding="utf-8")
    TREE = ast.parse(SOURCE)
    ALLOWED_IMPORTS = {"argparse", "base64", "calendar", "hashlib", "json", "math", "os", "re", "stat", "sys", "time", "unicodedata",
                       "zipfile", "zlib", "bisect", "dataclasses", "typing", "__future__"}

    def test_the_module_imports_nothing_that_can_reach_a_network_or_write_an_archive(self):
        imported = set()
        for node in ast.walk(self.TREE):
            if isinstance(node, ast.Import):
                imported |= {alias.name.split(".")[0] for alias in node.names}
            elif isinstance(node, ast.ImportFrom):
                imported.add((node.module or "").split(".")[0])
        self.assertLessEqual(imported, self.ALLOWED_IMPORTS, sorted(imported - self.ALLOWED_IMPORTS))
        for banned in ("socket", "ssl", "http", "urllib", "subprocess", "ctypes", "shutil", "tempfile", "asyncio", "multiprocessing", "requests", "tarfile"):
            self.assertNotIn(banned, imported)

    def test_the_module_never_calls_a_function_that_writes_deletes_or_reads_the_environment(self):
        banned_attrs = {"remove", "unlink", "rename", "replace", "mkdir", "makedirs", "rmdir", "removedirs", "chmod", "chown", "symlink", "link",
                        "write_text", "write_bytes", "touch", "truncate", "putenv", "unsetenv", "system", "popen", "startfile", "walk", "extract",
                        "extractall", "environ", "getenv", "spawn", "fork", "kill"}
        write_receivers = {"stream", "stdout", "stderr"}
        for node in ast.walk(self.TREE):
            if isinstance(node, ast.Attribute):
                self.assertNotIn(node.attr, banned_attrs, f"line {node.lineno}")
                if node.attr == "write":
                    receiver = node.value
                    name = receiver.id if isinstance(receiver, ast.Name) else getattr(receiver, "attr", "")
                    self.assertIn(name, write_receivers, f"line {node.lineno}: write on {name}")
            if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == "open":
                mode = ast.literal_eval(node.args[1]) if len(node.args) > 1 else "r"
                self.assertEqual(mode, "rb", f"line {node.lineno}: open() must be read-only binary")
                self.assertFalse(node.keywords, f"line {node.lineno}")
            if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr == "ZipFile":
                self.assertEqual(len(node.args), 1, "ZipFile is opened for reading only")
        self.assertNotIn("__import__", self.SOURCE)
        self.assertNotIn("eval(", self.SOURCE.replace("literal_eval", ""))
        self.assertNotIn("exec(", self.SOURCE)

    def test_tools_declare_no_writes_and_a_write_tool_is_refused_at_start(self):
        self.assertTrue(serve.assert_read_only())
        good = serve.TOOLS[0]
        bad_tools = [
            serve.Tool("get_thing", "t", "d", {}, (), good.run, writes=("world",)),
            serve.Tool("create_world", "t", "d", {}, (), good.run),
            serve.Tool("upload_file", "t", "d", {}, (), good.run),
            serve.Tool("get_thing", "t", "d", {}, (), good.run, reads=()),
        ]
        for tool in bad_tools:
            with self.assertRaises(serve.ServeError) as raised:
                serve.assert_read_only((good, tool))
            self.assertEqual(raised.exception.code, "SERVE_WRITE_TOOL_REFUSED")

    def test_a_full_session_opens_no_socket_and_no_file_for_writing(self):
        attempts = []

        def refuse(kind):
            def inner(*args, **kwargs):
                attempts.append(kind)
                raise AssertionError(f"{kind} attempted")
            return inner

        real_open = open

        def guarded_open(file, mode="r", *args, **kwargs):
            if any(flag in str(mode) for flag in "wax+"):
                attempts.append(f"open({mode})")
                raise AssertionError("a file was opened for writing")
            return real_open(file, mode, *args, **kwargs)

        import socket
        patches = [mock.patch.object(socket, name, refuse(name)) for name in ("socket", "create_connection", "getaddrinfo", "gethostbyname", "socketpair")]
        patches.append(mock.patch("builtins.open", guarded_open))
        patches.append(mock.patch("io.open", guarded_open))
        with contextlib.ExitStack() as stack:
            for patch in patches:
                stack.enter_context(patch)
            world = serve.load_world(str(FIXTURE), now=NOW)
            for name in ("list_sources", "list_worlds", "get_world", "search_world", "ask_world", "get_object", "get_relation", "get_evidence", "search", "fetch"):
                arguments = {"collectionId": COLLECTION, "query": "refunds", "question": "refunds within 30 days", "id": EV1}
                tool = serve.TOOL_BY_NAME[name]
                arguments = {key: value for key, value in arguments.items() if key in tool.properties}
                serve.handle(world, {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": name, "arguments": arguments}})
        self.assertEqual(attempts, [])

    def test_a_real_process_with_poisoned_sockets_serves_a_session_and_never_imports_socket(self):
        driver = (
            "import sys, runpy, socket\n"
            "def boom(*a, **k):\n    sys.stderr.write('SOCKET_ATTEMPT\\n'); raise SystemExit(99)\n"
            "for n in ('socket','create_connection','getaddrinfo','gethostbyname'): setattr(socket, n, boom)\n"
            "del sys.modules['socket']\n"
            "sys.argv = ['serve.py', '--package', sys.argv[1]]\n"
            "try:\n    runpy.run_path(sys.argv[0] if False else %r, run_name='__main__')\n"
            "except SystemExit as e:\n    code = e.code or 0\n"
            "else:\n    code = 0\n"
            "sys.stderr.write('SOCKET_IMPORTED\\n' if 'socket' in sys.modules else 'SOCKET_ABSENT\\n')\n"
            "raise SystemExit(code)\n"
        ) % str(SERVE)
        requests = b'{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}\n{"jsonrpc":"2.0","id":2,"method":"tools/list"}\n'
        done = subprocess.run([sys.executable, "-I", "-X", "utf8", "-c", driver, str(FIXTURE)], input=requests, capture_output=True, timeout=120)
        self.assertEqual(done.returncode, 0, done.stderr.decode())
        self.assertNotIn(b"SOCKET_ATTEMPT", done.stderr)
        self.assertIn(b"SOCKET_ABSENT", done.stderr)
        replies = [json.loads(line) for line in done.stdout.decode("utf-8").splitlines()]
        self.assertEqual(len(replies), 2)
        self.assertEqual(len(replies[1]["result"]["tools"]), 10)


class ProcessTests(Temp):
    def run_serve(self, *args, stdin=b""):
        return subprocess.run([sys.executable, "-I", "-X", "utf8", str(SERVE), *args], input=stdin, capture_output=True, timeout=120)

    def test_check_prints_the_verdict_and_serves_nothing(self):
        done = self.run_serve("--package", str(FIXTURE), "--check")
        self.assertEqual(done.returncode, 0, done.stderr.decode())
        verdict = json.loads(done.stdout)
        self.assertTrue(verdict["ok"])
        self.assertEqual((verdict["summary"]["origin"], verdict["summary"]["trust"]), ("local", "LOCAL_UNVERIFIED"))

    def test_a_package_that_cannot_be_verified_is_not_served_and_the_exit_code_says_so(self):
        files = fixture_files()
        files["README.md"] = files["README.md"] + b"tampered"
        root = self.dir_of(files)
        done = self.run_serve("--package", root, stdin=b'{"jsonrpc":"2.0","id":1,"method":"ping"}\n')
        self.assertEqual(done.returncode, 2)
        self.assertEqual(done.stdout, b"")
        self.assertIn(b"SERVE_REFUSED", done.stderr)
        self.assertIn(b"SIZE_MISMATCH", done.stderr)
        self.assertNotIn(root.encode(), done.stderr)
        checked = self.run_serve("--package", root, "--check")
        self.assertEqual(json.loads(checked.stdout)["errors"][0]["code"], "SIZE_MISMATCH")

    def test_a_stdio_session_over_a_zip(self):
        archive = write_zip(fixture_files(), self.tmp / "w.zip")
        requests = b'{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_world","arguments":{"collectionId":"' + COLLECTION.encode() + b'"}}}\n'
        done = self.run_serve("--package", archive, stdin=requests)
        self.assertEqual(done.returncode, 0, done.stderr.decode())
        self.assertEqual(json.loads(json.loads(done.stdout)["result"]["content"][0]["text"])["trust"], "LOCAL_UNVERIFIED")

    def test_flags(self):
        self.assertIn(serve.SERVER_VERSION.encode(), self.run_serve("--version").stdout)
        self.assertNotEqual(self.run_serve().returncode, 0)
        self.assertNotEqual(self.run_serve("--package", str(FIXTURE), "--pin-device-fingerprint", "nope").returncode, 0)
        self.assertEqual(self.run_serve("--package", str(FIXTURE), "--check", "--pin-device-fingerprint", DEVICE_FINGERPRINT).returncode, 0)
        refused = self.run_serve("--package", self.dir_of(build()), "--require-signature", "--check")
        self.assertEqual((refused.returncode, json.loads(refused.stdout)["errors"][0]["code"]), (2, "SIGNATURE_MISSING"))


def source_rows(count, name="doc"):
    """`count` document rows in a deliberately scrambled file order."""
    ids = [f"document-{index:032x}" for index in range(count)]
    return [{"documentId": ids[(index * 7) % count], "name": f"{name}-{index}.txt"} for index in range(count)]  # 7 is coprime to 31


def with_sources(rows):
    def apply(files):
        files["source/collection-files.json"] = canonical(rows)
    return apply


class PagingTests(Temp):
    """Review r1, blocker 1: every list-shaped tool can be walked to its end, and a cursor means one tool of one World."""
    maxDiff = None
    rpc, call, ok, refused = ToolTests.rpc, ToolTests.call, ToolTests.ok, ToolTests.refused

    def setUp(self):
        super().setUp()
        self.world = serve.load_world(str(FIXTURE), now=NOW)

    def world_of(self, mutate, name="w", **kwargs):
        return serve.load_world(self.dir_of(build(mutate, **kwargs), name), now=NOW)

    def walk(self, name, arguments, world, key, step=None):
        rows, cursor, pages = [], None, 0
        while True:
            page = self.ok(name, {**arguments, **({"cursor": cursor} if cursor else {}), **({"limit": step} if step else {})}, world)
            self.assertLessEqual(len(json.dumps(page, ensure_ascii=False).encode()), serve.RESULT_BUDGET_BYTES)
            rows += page[key]
            pages += 1
            cursor = page["nextCursor"]
            if cursor is None:
                return rows, pages
            self.assertLess(pages, 200)

    def test_list_sources_pages_through_every_document_in_a_fixed_order(self):
        rows = source_rows(31)
        self.assertEqual(len(rows), 31)
        world = self.world_of(with_sources(rows))
        wanted = sorted(row["documentId"] for row in rows)
        first = self.ok("list_sources", {}, world)
        self.assertEqual((len(first["documents"]), first["total"]), (20, 31))
        self.assertIsNotNone(first["nextCursor"])
        rest = self.ok("list_sources", {"cursor": first["nextCursor"]}, world)
        self.assertEqual(len(rest["documents"]), 11)
        self.assertIsNone(rest["nextCursor"])
        self.assertEqual([row["documentId"] for row in first["documents"] + rest["documents"]], wanted)
        for step in (1, 5, 50):
            walked, _ = self.walk("list_sources", {}, world, "documents", step)
            self.assertEqual([row["documentId"] for row in walked], wanted, step)

    def test_list_sources_pages_shrink_to_the_result_budget_and_still_reach_the_end(self):
        rows = [{**row, "name": row["name"] + "x" * 1500} for row in source_rows(31)]
        world = self.world_of(with_sources(rows), "wide")
        walked, pages = self.walk("list_sources", {}, world, "documents")
        self.assertEqual(len(walked), 31)
        self.assertGreater(pages, 2)
        self.assertEqual(len({row["documentId"] for row in walked}), 31)

    def test_a_cursor_belongs_to_one_tool_of_one_world(self):
        world = self.world
        objects = self.ok("get_object", {"collectionId": COLLECTION, "limit": 1}, world)["nextCursor"]
        relations = self.ok("get_relation", {"collectionId": COLLECTION, "limit": 1}, world)["nextCursor"]
        evidence = self.ok("get_evidence", {"collectionId": COLLECTION, "limit": 1}, world)["nextCursor"]
        self.assertEqual(len({objects, relations, evidence}), 3)
        for tool, foreign in (("get_relation", objects), ("get_object", relations), ("get_evidence", objects), ("get_object", evidence)):
            self.refused(tool, {"collectionId": COLLECTION, "limit": 1, "cursor": foreign}, "CURSOR_FOREIGN")
        self.refused("list_sources", {"limit": 1, "cursor": objects}, "CURSOR_FOREIGN")
        self.refused("list_worlds", {"limit": 1, "cursor": objects}, "CURSOR_FOREIGN")
        self.refused("get_object", {"collectionId": COLLECTION, "limit": 1, "cursor": objects.partition(".")[2]}, "CURSOR_FOREIGN")
        self.refused("get_object", {"collectionId": COLLECTION, "limit": 1, "cursor": objects.partition(".")[0] + "."}, "CURSOR_FOREIGN")
        # The same tool, another package: the description differs, so the cursor does not carry over.
        other = self.world_of(lambda files: None, "other", mutate_world=lambda manifest: manifest.update(title="A different World"))
        mine = self.ok("get_object", {"collectionId": COLLECTION, "limit": 1}, world)["nextCursor"]
        self.assertTrue(self.ok("get_object", {"collectionId": COLLECTION, "limit": 1, "cursor": mine}, world)["objects"])
        self.refused_in(other, "get_object", {"collectionId": COLLECTION, "limit": 1, "cursor": mine}, "CURSOR_FOREIGN")

    def refused_in(self, world, name, arguments, code):
        failed, value = self.call(name, arguments, world)
        self.assertTrue(failed, value)
        self.assertTrue(str(value).startswith(code), value)

    def test_one_evidence_id_with_many_passages_can_be_paged(self):
        def one_evidence(files):
            rows = [json.loads(line) for line in files["rag/chunks.jsonl"].decode().splitlines() if line.strip()]
            for row in rows:
                row["evidenceId"] = EV1
            files["rag/chunks.jsonl"] = ("\n".join(json.dumps(row, ensure_ascii=False) for row in rows) + "\n").encode()
        world = self.world_of(one_evidence, "one")
        walked, pages = self.walk("get_evidence", {"collectionId": COLLECTION, "evidenceId": EV1}, world, "evidence", 1)
        self.assertEqual(([row["chunkId"] for row in walked], pages), (["chunk-1", "chunk-2", "chunk-3"], 3))
        self.refused_in(world, "get_object", {"collectionId": COLLECTION, "objectId": "entity-" + "0" * 32, "cursor": "abc"}, "INPUT_INVALID")

    def test_fetch_points_at_the_rest_when_passages_do_not_fit(self):
        def big_one(files):
            rows = [json.loads(line) for line in files["rag/chunks.jsonl"].decode().splitlines() if line.strip()]
            for row in rows:
                row["evidenceId"], row["text"] = EV1, "word " * 3000
            files["rag/chunks.jsonl"] = ("\n".join(json.dumps(row) for row in rows) + "\n").encode()
        world = self.world_of(big_one, "big")
        fetched = self.ok("fetch", {"id": EV1}, world)
        self.assertGreater(fetched["omitted"], 0)
        self.assertEqual(fetched["remainder"], {"tool": "get_evidence", "evidenceId": EV1})
        self.assertNotIn("remainder", self.ok("fetch", {"id": EV1}))

    def test_a_cursor_with_a_trailing_newline_is_not_a_cursor(self):
        cursor = self.ok("get_object", {"collectionId": COLLECTION, "limit": 1})["nextCursor"]
        self.refused("get_object", {"collectionId": COLLECTION, "limit": 1, "cursor": cursor + "\n"}, "INPUT_INVALID")

    def test_ids_that_could_not_be_a_cursor_are_refused_when_the_package_is_read(self):
        def chunk_id(value):
            def apply(files):
                rows = [json.loads(line) for line in files["rag/chunks.jsonl"].decode().splitlines() if line.strip()]
                rows[0]["chunkId"] = value
                files["rag/chunks.jsonl"] = ("\n".join(json.dumps(row, ensure_ascii=False) for row in rows) + "\n").encode()
            return apply
        for index, bad in enumerate(("has space", "a/b", "x" * 101, "-lead", "")):
            self.assertIn("CONTENT_INVALID", codes_of(self.dir_of(build(chunk_id(bad)), f"c{index}")), bad)
        row = {"documentId": "document-" + "d1" * 16, "name": "same.txt"}
        for index, rows in enumerate(([row, dict(row)], [{**row, "documentId": "a/b"}], [{**row, "documentId": "x" * 121}])):
            self.assertIn("CONTENT_INVALID", codes_of(self.dir_of(build(with_sources(rows)), f"s{index}")), rows)


class StringSafetyTests(Temp):
    """Review r1, blocker 2: a lone UTF-16 surrogate cannot be written as UTF-8, so it is refused where it enters, and one bad request
    never ends the session."""
    maxDiff = None
    rpc, call, ok = ToolTests.rpc, ToolTests.call, ToolTests.ok

    def setUp(self):
        super().setUp()
        self.world = serve.load_world(str(FIXTURE), now=NOW)

    def session(self, raw, world=None):
        out = io.BytesIO()
        serve.serve(world or self.world, io.BytesIO(raw), out)
        return [json.loads(line) for line in out.getvalue().decode("utf-8").splitlines()]

    def test_a_package_string_with_a_lone_surrogate_is_refused_wherever_it_sits(self):
        def chunks(mutate):
            def apply(files):
                rows = [json.loads(line) for line in files["rag/chunks.jsonl"].decode().splitlines() if line.strip()]
                mutate(rows)
                files["rag/chunks.jsonl"] = ("\n".join(json.dumps(row) for row in rows) + "\n").encode()  # ASCII-escaped on purpose
            return apply
        def sources(mutate):
            def apply(files):
                rows = json.loads(files["source/collection-files.json"])
                mutate(rows)
                files["source/collection-files.json"] = json.dumps(rows).encode()
            return apply
        cases = {
            "chunk text": chunks(lambda rows: rows[0].update(text="before \ud800 after")),
            "in a list": chunks(lambda rows: rows[0].update(entityIds=["\udfff"])),
            "source name": sources(lambda rows: rows[0].update(name="\udc00")),
            "an object key": sources(lambda rows: rows[0].update({"\ud800": 1})),
        }
        for index, (label, mutate) in enumerate(cases.items()):
            with self.subTest(label):
                self.assertIn("FILE_NOT_PARSEABLE", codes_of(self.dir_of(build(mutate), f"p{index}")), label)
        pair = chunks(lambda rows: rows[0].update(text="a valid pair \ud83d\ude00 is fine"))
        self.assertEqual(codes_of(self.dir_of(build(pair), "pair")), set())

    def test_a_request_with_a_lone_surrogate_is_answered_and_the_next_request_still_works(self):
        raw = (b'{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"\\ud800"}}\n'
               b'{"jsonrpc":"2.0","id":"\\udfff","method":"ping"}\n'
               b'{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"get_world","arguments":{"\\ud800":1}}}\n'
               b'{"jsonrpc":"2.0","id":3,"method":"ping"}\n'
               b'{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"\\ud83d\\ude00"}}\n')
        replies = self.session(raw)
        self.assertEqual([reply["id"] for reply in replies], [None, None, None, 3, 4])
        for reply in replies[:3]:
            self.assertEqual((reply["error"]["code"], reply["error"]["data"]), (-32700, {"code": "STRING_INVALID"}))
        self.assertEqual(replies[3]["result"], {})
        self.assertTrue(replies[4]["result"]["content"][0]["text"].startswith("TOOL_NOT_FOUND"))

    def test_an_echoed_string_is_always_writable(self):
        message = {"jsonrpc": "2.0", "id": 5, "method": "tools/call", "params": {"name": "bad\ud800name", "arguments": {}}}
        reply = serve.handle(self.world, message)
        text = reply["result"]["content"][0]["text"]
        self.assertEqual(text, "TOOL_NOT_FOUND: bad\\ud800name")
        json.dumps(reply, ensure_ascii=False).encode("utf-8")
        self.assertEqual(str(serve.ServeError("INPUT_INVALID", "k\udfff")), "INPUT_INVALID: k\\udfff")
        reply = serve.handle(self.world, {**message, "params": {"name": "get_world", "arguments": {"extra\ud800": 1}}})
        json.dumps(reply, ensure_ascii=False).encode("utf-8")
        self.assertIn("extra\\ud800", reply["result"]["content"][0]["text"])

    def test_a_result_that_would_hold_a_lone_surrogate_is_refused_not_a_crash(self):
        poisoned = serve.World(**{**self.world.__dict__, "chunks": tuple({**chunk, "text": chunk["text"] + " \ud800"} for chunk in self.world.chunks)})
        for name, arguments in (("search_world", {"collectionId": COLLECTION, "query": "refunds within days"}), ("search", {"query": "refunds"}),
                                ("ask_world", {"collectionId": COLLECTION, "question": "refunds accepted within 30 days"}),
                                ("get_evidence", {"collectionId": COLLECTION}), ("fetch", {"id": EV1})):
            with self.subTest(name):
                reply = serve.handle(poisoned, {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": name, "arguments": arguments}})
                self.assertTrue(reply["result"]["isError"])
                self.assertEqual(reply["result"]["content"][0]["text"], "STRING_INVALID: a result string holds a lone UTF-16 surrogate")
        replies = self.session(b'{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"search","arguments":{"query":"refunds"}}}\n'
                               b'{"jsonrpc":"2.0","id":2,"method":"ping"}\n', poisoned)
        self.assertEqual([reply["id"] for reply in replies], [1, 2])

    def test_a_line_is_written_as_utf_8_even_if_a_surrogate_reaches_it(self):
        out = io.BytesIO()
        serve._write_line(out, {"jsonrpc": "2.0", "id": 1, "result": {"x": "a\ud800b", "y": "한국어"}})
        self.assertEqual(out.getvalue(), '{"id":1,"jsonrpc":"2.0","result":{"x":"a\\ud800b","y":"한국어"}}\n'.encode("utf-8"))

    def test_any_exception_in_one_request_is_answered_and_the_session_goes_on(self):
        real = serve.handle

        def flaky(world, message):
            if isinstance(message, dict) and message.get("id") in (1, "two"):
                raise KeyError("document text that must not be echoed")
            if isinstance(message, list):
                raise RuntimeError("boom")
            return real(world, message)

        with mock.patch.object(serve, "handle", flaky):
            replies = self.session(b'{"jsonrpc":"2.0","id":1,"method":"ping"}\n{"jsonrpc":"2.0","id":"two","method":"ping"}\n[1]\n'
                                   b'{"jsonrpc":"2.0","id":3,"method":"ping"}\n')
        self.assertEqual([reply["id"] for reply in replies], [1, "two", None, 3])
        for reply in replies[:3]:
            self.assertEqual(reply["error"], {"code": -32603, "message": "Internal error", "data": {"code": "INTERNAL_ERROR"}})
        self.assertEqual(replies[3]["result"], {})
        self.assertNotIn("document text", json.dumps(replies))

    def test_a_tool_that_raises_does_not_end_the_process(self):
        with mock.patch.dict(serve.TOOL_BY_NAME, {"get_world": serve.Tool("get_world", "t", "d", {}, (), mock.Mock(side_effect=ZeroDivisionError("x")))}):
            replies = self.session(b'{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_world","arguments":{}}}\n'
                                   b'{"jsonrpc":"2.0","id":2,"method":"ping"}\n')
        self.assertEqual((replies[0]["error"]["code"], replies[1]["result"]), (-32603, {}))

    def test_a_real_process_survives_a_surrogate_request(self):
        raw = (b'{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"\\ud800"}}\n'
               b'{"jsonrpc":"2.0","id":2,"method":"ping"}\n')
        done = subprocess.run([sys.executable, "-I", "-X", "utf8", str(SERVE), "--package", str(FIXTURE)], input=raw, capture_output=True, timeout=60)
        self.assertEqual(done.returncode, 0, done.stderr)
        lines = [json.loads(line) for line in done.stdout.decode("utf-8").splitlines()]
        self.assertEqual([line["id"] for line in lines], [None, 2])


class ReviewNoteTests(Temp):
    """Review r1 notes N3 and N5: three guards the first mutant run found untested, and a canonical instant."""

    def test_an_instant_with_a_trailing_newline_is_not_canonical(self):
        self.assertIsNotNone(serve._instant("2026-11-01T00:00:00.000Z"))
        self.assertIsNone(serve._instant("2026-11-01T00:00:00.000Z\n"))

    def test_a_decomposed_name_is_refused(self):
        entries = dict(fixture_files())
        entries["rag/cafe\u0301.txt"] = b"x"
        archive = write_zip(entries, self.tmp / "nfd.zip")
        with self.assertRaises(serve.PackageRefused) as raised:
            serve.load_world(archive, now=NOW)
        self.assertIn("PATH_UNSAFE", {failure.code for failure in raised.exception.failures})
        self.assertEqual(serve.path_problem("rag/cafe\u0301.txt"), "PATH_UNSAFE")
        self.assertIsNone(serve.path_problem("rag/caf\u00e9.txt"))

    def test_many_small_compressible_entries_trip_the_archive_ratio_alone(self):
        entries = dict(fixture_files())
        for index in range(8):
            entries[f"rag/zero-{index}.bin"] = b"\0" * (512 * 1024)  # each under the per-entry floor
        archive = write_zip(entries, self.tmp / "many.zip")
        with zipfile.ZipFile(archive) as opened:
            self.assertTrue(all(info.file_size < serve.RATIO_FLOOR_BYTES for info in opened.infolist()))
        with self.assertRaises(serve.PackageRefused) as raised:
            serve.load_world(archive, now=NOW)
        self.assertEqual([(f.code, f.path) for f in raised.exception.failures], [("DECOMPRESSION_RATIO_EXCEEDED", None)])

    def test_a_result_over_the_budget_that_no_tool_trimmed_is_refused_by_the_last_check(self):
        world = serve.load_world(str(FIXTURE), now=NOW)
        wide = serve.World(**{**world.__dict__, "manifest": {**world.manifest, "title": "t" * (serve.RESULT_BUDGET_BYTES + 100)}})
        reply = serve.handle(wide, {"jsonrpc": "2.0", "id": 1, "method": "tools/call",
                                    "params": {"name": "get_world", "arguments": {"collectionId": COLLECTION}}})
        self.assertTrue(reply["result"]["isError"])
        self.assertTrue(reply["result"]["content"][0]["text"].startswith("RESULT_OVER_BUDGET"))


class RepositoryRuleTests(unittest.TestCase):
    def test_no_claim_of_parity_with_the_cloud_compiler_in_any_string(self):
        banned = ("parity", "same as the cloud", "equivalent", "as accurate", "identical to", "certified", "guarantee", "production-grade",
                  "verified by tavonel", "compiled by tavonel", "tavonel compiled", "as good as", "matches the cloud")
        tree = ast.parse(SERVE.read_text(encoding="utf-8"))
        for node in ast.walk(tree):
            if isinstance(node, ast.Constant) and isinstance(node.value, str):
                lowered = node.value.lower()
                for phrase in banned:
                    self.assertNotIn(phrase, lowered, f"line {node.lineno}: {phrase!r}")
        for tool in serve.TOOLS:
            for phrase in banned:
                self.assertNotIn(phrase, (tool.title + tool.description).lower())
        self.assertIn("LOCAL_UNVERIFIED", serve.INSTRUCTIONS)

    def test_the_server_reads_no_flag_and_no_environment_variable(self):
        self.assertNotIn("environ", SERVE.read_text(encoding="utf-8"))
        self.assertNotIn("getenv", SERVE.read_text(encoding="utf-8"))

    def test_every_refusal_code_is_declared_and_every_declared_code_is_tested(self):
        source = SERVE.read_text(encoding="utf-8")
        declared = set(serve.PACKAGE_CODES) | set(serve.SERVE_CODES) | set(serve.TOOL_CODES)
        emitted = set(re.findall(r'(?:Failure|ServeError)\(\s*"([A-Z0-9_]+)"', source))
        emitted |= {match for match in re.findall(r'\brefuse\(\s*"([A-Z0-9_]+)"', source)}
        emitted |= {match for match in re.findall(r'return "([A-Z_]{6,})"', source)}
        self.assertEqual(emitted - declared, set(), "a code is emitted but not declared")
        tests = Path(__file__).read_text(encoding="utf-8")
        # A declared code that is not emitted would be dead; one that no test names has no failing-path proof.
        for code in sorted(declared):
            self.assertIn(f'"{code}"', tests, f"{code} has no failing-path test")

    def test_the_bridge_does_not_load_or_pin_the_server(self):
        bridge = BRIDGE.read_text(encoding="utf-8")
        self.assertNotIn("serve.py", bridge)
        self.assertNotIn("tavonel_serve", bridge)

    def test_fixture_files_are_pinned_byte_exact(self):
        attributes = (HERE / "fixtures" / "serve" / ".gitattributes").read_text(encoding="utf-8")
        self.assertIn("-text", attributes)
        for path in fixture_files().values():
            self.assertNotIn(b"\r\n", path)


if __name__ == "__main__":
    unittest.main()
