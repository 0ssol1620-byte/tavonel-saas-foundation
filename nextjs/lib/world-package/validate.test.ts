import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { validateCompiledWorldPackage } from "../../scripts/compiled-world/validate.mjs";
import { createExportSigner } from "../export-signing";
import { checkDescriptors } from "./paths";
import { inspectZipCentralDirectory, readZipPackage } from "./zip";
import { validateWorldPackage } from "./validate";
import { EXPORT_MANIFEST_PATH, EXPORT_SIGNATURE_PATH, WORLD_PACKAGE_LIMITS, WORLD_PACKAGE_PATH } from "./types";
import type { EntryDescriptor, PackageEntry, ValidateOptions } from "./types";
import {
  FIXTURE_NOW, OTHER_TEST_KEY, buildTestPackage, canonicalJsonText, entryText, fixtureSha256, replaceEntry, textBytes,
  trustStoreFor, type BuildOptions,
} from "./fixtures/build";

const codes = (result: { errors: ReadonlyArray<{ code: string }> }) => result.errors.map((error) => error.code);
const run = (build: BuildOptions = {}, override: Partial<ValidateOptions> = {}) => {
  const built = buildTestPackage(build);
  return validateWorldPackage(built.entries, { ...built.options, ...override });
};
const refused = (result: ReturnType<typeof validateWorldPackage>, code: string) => {
  expect(result.ok, JSON.stringify(result.errors)).toBe(false);
  expect(codes(result)).toContain(code);
};

describe("valid packages", () => {
  it("full: signed by a TAVONEL key in the trust store", () => {
    const result = run({ kind: "full" });
    expect(result.errors).toEqual([]);
    expect(result.summary).toMatchObject({
      kind: "full", signer: "tavonel", signatureVerified: true, tavonelSigned: true, devicePinned: false,
      displayTrust: "TAVONEL_COMPILED", worldId: "example-full-world",
    });
  });

  it("catalog: licence, rights, release binding, read-only mount, active under an active envelope", () => {
    const result = run({ kind: "catalog" });
    expect(result.errors).toEqual([]);
    expect(result.summary.kind).toBe("catalog");
  });

  it("local, signed by a device key: valid, never TAVONEL-signed, displayed as LOCAL_UNVERIFIED", () => {
    const result = run({ kind: "local" });
    expect(result.errors).toEqual([]);
    expect(result.summary).toMatchObject({ signer: "local-device", signatureVerified: true, tavonelSigned: false, devicePinned: false, displayTrust: "LOCAL_UNVERIFIED" });
  });

  it("local, unsigned: valid, signer none", () => {
    const result = run({ kind: "local", signWith: "none" });
    expect(result.errors).toEqual([]);
    expect(result.summary).toMatchObject({ signer: "none", signatureVerified: false, tavonelSigned: false, displayTrust: "LOCAL_UNVERIFIED" });
  });

  it("a device key the person pinned is reported as pinned, and is still not TAVONEL", () => {
    const built = buildTestPackage({ kind: "local" });
    const receipt = JSON.parse(entryText(built.entries, EXPORT_SIGNATURE_PATH)) as { publicKeySpkiSha256: string };
    const result = validateWorldPackage(built.entries, { ...built.options, trustedDeviceFingerprints: [receipt.publicKeySpkiSha256] });
    expect(result.errors).toEqual([]);
    expect(result.summary).toMatchObject({ devicePinned: true, tavonelSigned: false, displayTrust: "LOCAL_UNVERIFIED" });
  });

  it("the package's own content check runs only after everything else is clean", () => {
    const built = buildTestPackage({ kind: "full" });
    let seen: string[] = [];
    const ok = validateWorldPackage(built.entries, { ...built.options, contentValidator: (files) => { seen = [...files.keys()]; return { ok: true, errors: [] }; } });
    expect(ok.errors).toEqual([]);
    expect(seen).toContain("rag/chunks.jsonl");
    const bad = validateWorldPackage(built.entries, {
      ...built.options, contentValidator: () => ({ ok: false, errors: [{ code: "GRAPH_DISAGREEMENT", detail: "x" }] }),
    });
    refused(bad, "CONTENT_INVALID");
    let called = false;
    validateWorldPackage(replaceEntry(built.entries, "rag/chunks.jsonl", "tampered\n"), {
      ...built.options, contentValidator: () => { called = true; return { ok: true, errors: [] }; },
    });
    expect(called, "content was parsed although its digest did not match").toBe(false);
  });
});

describe("integrity refusals", () => {
  it("a tampered file", () => {
    const built = buildTestPackage();
    const same = replaceEntry(built.entries, "rag/chunks.jsonl", entryText(built.entries, "rag/chunks.jsonl").replace("one", "two"));
    refused(validateWorldPackage(same, built.options), "DIGEST_MISMATCH");
    const longer = replaceEntry(built.entries, "rag/chunks.jsonl", `${entryText(built.entries, "rag/chunks.jsonl")}more\n`);
    refused(validateWorldPackage(longer, built.options), "SIZE_MISMATCH");
  });

  it("a tampered World description is caught by the inventory before it is believed", () => {
    const built = buildTestPackage({ kind: "local" });
    const original = entryText(built.entries, WORLD_PACKAGE_PATH);
    const longer = validateWorldPackage(replaceEntry(built.entries, WORLD_PACKAGE_PATH, original.replace('"verified": false', '"verified": true')), built.options);
    refused(longer, "SIZE_MISMATCH");
    expect(longer.summary.kind).toBeNull();
    // Same length, one character different: only the digest can tell.
    const sameSize = validateWorldPackage(replaceEntry(built.entries, WORLD_PACKAGE_PATH, original.replace('"state": "candidate"', '"state": "candidatf"')), built.options);
    refused(sameSize, "DIGEST_MISMATCH");
    expect(sameSize.summary.kind).toBeNull();
  });

  it("a missing digest on the signed list", () => {
    refused(run({ mutateEnvelope: (envelope) => { delete envelope.files[0].sha256; } }), "DIGEST_MISSING");
    refused(run({ mutateEnvelope: (envelope) => { envelope.files[0].sha256 = "md5:abc"; } }), "DIGEST_MISSING");
  });

  it("an extra file that is not on the signed list", () => {
    const built = buildTestPackage();
    refused(validateWorldPackage([...built.entries, { path: "source/extra.txt", bytes: textBytes("x") }], built.options), "EXTRA_FILE");
  });

  it("a file the list names that is not there", () => {
    const built = buildTestPackage();
    refused(validateWorldPackage(replaceEntry(built.entries, "README.md", null), built.options), "INVENTORY_FILE_MISSING");
  });

  it("the World description missing, or outside the signed list", () => {
    const built = buildTestPackage();
    refused(validateWorldPackage(replaceEntry(built.entries, WORLD_PACKAGE_PATH, null), built.options), "WORLD_MANIFEST_MISSING");
    refused(validateWorldPackage(replaceEntry(built.entries, EXPORT_MANIFEST_PATH, null), built.options), "EXPORT_MANIFEST_MISSING");
    const unlisted = run({ mutateEnvelope: (envelope) => { envelope.files = envelope.files.filter((file: { path: string }) => file.path !== WORLD_PACKAGE_PATH); } });
    refused(unlisted, "WORLD_MANIFEST_NOT_IN_INVENTORY");
    refused(unlisted, "EXTRA_FILE");
  });

  it("a description that is not canonical JSON, or not JSON, even when signed", () => {
    refused(run({ worldText: (text) => text.replace('"kind": "full"', '"kind":   "full"') }), "JSON_NOT_CANONICAL");
    refused(run({ worldText: () => "{ not json" }), "FILE_NOT_PARSEABLE");
    refused(run({ worldText: (text) => text.replace('"title"', '"title": "dup",\n  "title"') }), "JSON_NOT_CANONICAL");
  });

  it("an envelope in a version it does not read, or with a malformed list", () => {
    refused(run({ mutateEnvelope: (envelope) => { envelope.schemaVersion = "tavonel.signed_export_manifest.v2"; } }), "EXPORT_MANIFEST_SCHEMA_UNSUPPORTED");
    refused(run({ mutateEnvelope: (envelope) => { envelope.files = []; } }), "INVENTORY_INVALID");
    refused(run({ mutateEnvelope: (envelope) => { envelope.files.push({ ...envelope.files[0] }); } }), "INVENTORY_INVALID");
    refused(run({ mutateEnvelope: (envelope) => { envelope.files[0].path = "../escape.txt"; } }), "INVENTORY_INVALID");
  });

  it("entries whose inflated size differs from what the container declared", () => {
    const built = buildTestPackage();
    const entries = built.entries.map((entry) => (entry.path === "README.md" ? { ...entry, declaredSize: 3 } : entry));
    refused(validateWorldPackage(entries, built.options), "ENTRY_SIZE_DISAGREES");
  });

  it("bindings: collection, digest, evidence index, declared limits", () => {
    refused(run({ mutateManifest: (m) => { m.collectionId = `collection-${"f0".repeat(16)}`; } }), "COLLECTION_BINDING_MISMATCH");
    refused(run({ mutateManifest: (m) => { m.manifestDigest = `sha256:${"0".repeat(64)}`; } }), "COLLECTION_BINDING_MISMATCH");
    refused(run({ mutateManifest: (m) => { m.evidenceIndex.count = 4; } }), "EVIDENCE_INDEX_MISMATCH");
    refused(run({ mutateManifest: (m) => { m.evidenceIndex.sha256 = `sha256:${"0".repeat(64)}`; } }), "EVIDENCE_INDEX_MISMATCH");
    refused(run({ mutateManifest: (m) => { m.evidenceIndex.path = "rag/missing.jsonl"; } }), "EVIDENCE_INDEX_MISMATCH");
    refused(run({ mutateManifest: (m) => { m.limits.entries = 2; } }), "LIMITS_UNDERSTATED");
    refused(run({ mutateManifest: (m) => { m.limits.uncompressedBytes = 10; } }), "LIMITS_UNDERSTATED");
  });
});

describe("signature refusals", () => {
  it("a bad signature", () => {
    refused(run({ mutateReceipt: (receipt) => { receipt.signatureBase64 = Buffer.alloc(64, 7).toString("base64"); } }), "SIGNATURE_INVALID");
  });

  it("a signature by a key the trust store does not know, or knows under another key", () => {
    refused(run({ signWith: "other" }), "SIGNATURE_KEY_UNKNOWN");
    refused(run({ signWith: "tavonel", keyId: "fixture-unknown-2026" }), "SIGNATURE_KEY_UNKNOWN");
    refused(run({}, { trust: trustStoreFor(OTHER_TEST_KEY) }), "SIGNATURE_KEY_UNKNOWN");
  });

  it("a revoked key, an expired signature, a signature from the future", () => {
    refused(run({}, { trust: trustStoreFor(undefined, undefined, "revoked") }), "SIGNATURE_KEY_REVOKED");
    expect(run({}, { trust: trustStoreFor(undefined, undefined, "retired") }).errors, "a retired key still verifies what it signed").toEqual([]);
    refused(run({}, { now: new Date("2027-05-02T00:00:00.000Z") }), "SIGNATURE_EXPIRED");
    refused(run({}, { now: new Date("2026-11-28T00:00:00.000Z") }), "SIGNATURE_NOT_YET_VALID");
  });

  it("a TAVONEL signature with no trust store to check it against", () => {
    refused(run({}, { trust: null }), "TRUST_STORE_REQUIRED");
  });

  it("a receipt that is not canonical, not v2, or is for another purpose", () => {
    refused(run({ mutateReceipt: (receipt) => { receipt.schemaVersion = "tavonel.export_signature.v3"; } }), "SIGNATURE_SCHEMA_UNSUPPORTED");
    refused(run({ mutateReceipt: (receipt) => { delete receipt.keyVersion; } }), "SIGNATURE_SCHEMA_UNSUPPORTED");
    refused(run({ signatureScope: "tavonel.signed_world_release.v1" }), "SIGNATURE_SCOPE_UNSUPPORTED");
    refused(run({ signatureScope: "tavonel.signed_answer_receipt.v1" }), "SIGNATURE_SCOPE_UNSUPPORTED");
    const built = buildTestPackage();
    refused(validateWorldPackage(replaceEntry(built.entries, EXPORT_SIGNATURE_PATH, JSON.stringify(JSON.parse(entryText(built.entries, EXPORT_SIGNATURE_PATH)))), built.options), "JSON_NOT_CANONICAL");
  });

  it("a signature required and absent, for every kind but local", () => {
    refused(run({ kind: "full", signWith: "none" }), "SIGNATURE_MISSING");
    refused(run({ kind: "catalog", signWith: "none" }), "SIGNATURE_MISSING");
    refused(run({ kind: "local", signWith: "none" }, { requireSignature: true }), "SIGNATURE_MISSING");
  });

  it("downgrade attack: a valid old signature kept over a new manifest", () => {
    const old = buildTestPackage({ kind: "full" });
    const next = buildTestPackage({ kind: "full", mutateManifest: (m) => { m.title = "Reissued World"; m.lifecycle.state = "withdrawn"; } });
    const replayed = replaceEntry(next.entries, EXPORT_SIGNATURE_PATH, entryText(old.entries, EXPORT_SIGNATURE_PATH));
    const result = validateWorldPackage(replayed, next.options);
    refused(result, "SIGNATURE_PAYLOAD_MISMATCH");
    expect(result.summary).toMatchObject({ signatureVerified: false, tavonelSigned: false, displayTrust: "LOCAL_UNVERIFIED" });
    // The same replay from an older, active catalog release onto a catalog World that was withdrawn and re-signed.
    const oldCatalog = buildTestPackage({ kind: "catalog" });
    const newCatalog = buildTestPackage({ kind: "catalog", mutateManifest: (m) => { m.licence.permittedUse = ["read", "search", "ask", "internal-copy", "derive"]; } });
    refused(validateWorldPackage(replaceEntry(newCatalog.entries, EXPORT_SIGNATURE_PATH, entryText(oldCatalog.entries, EXPORT_SIGNATURE_PATH)), newCatalog.options), "SIGNATURE_PAYLOAD_MISMATCH");
  });

  it("downgrade attack: the same bytes under a v1 receipt, which carries no scope, key version or lifetime", () => {
    const built = buildTestPackage();
    const v1 = {
      schemaVersion: "tavonel.export_signature.v1", algorithm: "Ed25519", keyId: "fixture-tavonel-2026",
      publicKeySpkiDerBase64: "", publicKeySpkiSha256: "", signedPayloadSha256: "", signatureBase64: "",
    };
    refused(validateWorldPackage(replaceEntry(built.entries, EXPORT_SIGNATURE_PATH, canonicalJsonText(v1)), built.options), "SIGNATURE_DOWNGRADE");
  });

  it("device key: fingerprint that does not match the key it carries", () => {
    refused(run({ kind: "local", mutateReceipt: (receipt) => { receipt.publicKeySpkiSha256 = `sha256:${"0".repeat(64)}`; } }), "DEVICE_KEY_MISMATCH");
    refused(run({ kind: "local", mutateReceipt: (receipt) => { receipt.publicKeySpkiDerBase64 = OTHER_TEST_KEY.spki.toString("base64"); receipt.publicKeySpkiSha256 = `sha256:${"0".repeat(64)}`; } }), "DEVICE_KEY_MISMATCH");
    refused(run({ kind: "local", mutateReceipt: (receipt) => { receipt.signatureBase64 = Buffer.alloc(64, 1).toString("base64"); } }), "SIGNATURE_INVALID");
  });
});

describe("status and trust refusals (the signer decides what the package may claim)", () => {
  it("a local package that says it is active or verified", () => {
    // Make the envelope agree, so the lie is the only thing wrong.
    const result = run({ kind: "local", exportLifecycle: "active", mutateManifest: (m) => { m.lifecycle.state = "active"; m.trust.verified = true; } });
    refused(result, "STATUS_LIE");
    expect(result.summary.displayTrust).toBe("LOCAL_UNVERIFIED");
    refused(run({ kind: "local", mutateManifest: (m) => { m.trust.gates = [{ name: "schema-valid", status: "passed", calibrated: false }]; } }), "STATUS_LIE");
  });

  it("a local package that claims TAVONEL_COMPILED: the device signature is never counted as TAVONEL's", () => {
    const forged = run({
      kind: "local",
      mutateManifest: (m) => {
        m.kind = "full"; m.provenance.origin = "tavonel-compiled"; m.compiler.mode = "core-v2"; m.trust.level = "TAVONEL_COMPILED"; m.trust.verified = true;
      },
    });
    refused(forged, "TRUST_NOT_BACKED_BY_SIGNATURE");
    expect(forged.summary).toMatchObject({ signer: "local-device", tavonelSigned: false, displayTrust: "LOCAL_UNVERIFIED" });
  });

  it("the same forgery, signed with a key that is not TAVONEL's, and unsigned", () => {
    refused(run({ kind: "full", signWith: "other" }), "SIGNATURE_KEY_UNKNOWN");
    refused(run({ kind: "full", signWith: "device" }), "TRUST_NOT_BACKED_BY_SIGNATURE");
    refused(run({ kind: "full", signWith: "none" }), "TRUST_NOT_BACKED_BY_SIGNATURE");
  });

  it("a LOCAL_UNVERIFIED package under a TAVONEL signature is refused too (reserved for a later import path)", () => {
    refused(run({ kind: "local", signWith: "tavonel" }), "TRUST_SIGNER_MISMATCH");
  });

  it("kind, licence and rights rules reach the validator result", () => {
    refused(run({ kind: "full" }, { acceptKinds: ["local"] }), "KIND_NOT_ACCEPTED");
    refused(run({ kind: "catalog", mutateManifest: (m) => { m.licence = null; } }), "LICENCE_MISSING");
    // A licence block with no pinned terms is not a licence.
    refused(run({ kind: "catalog", mutateManifest: (m) => { m.licence.termsSha256 = null; } }), "FIELD_INVALID");
    refused(run({ kind: "catalog", mutateManifest: (m) => { m.licence.termsUrl = null; m.licence.termsSha256 = null; } }), "FIELD_INVALID");
    refused(run({ kind: "catalog", mutateManifest: (m) => { delete m.licence.termsSha256; } }), "FIELD_MISSING");
    refused(run({ kind: "catalog", mutateManifest: (m) => { m.rights = []; } }), "RIGHTS_MISSING");
    refused(run({ kind: "catalog", exportLifecycle: "candidate" }), "LIFECYCLE_CONFLICT");
    refused(run({ kind: "full", mutateManifest: (m) => { m.schema = "tavonel.world-package.v2"; } }), "SCHEMA_UNSUPPORTED");
    refused(run({ kind: "full", mutateManifest: (m) => { m.extra = 1; } }), "UNKNOWN_FIELD");
    refused(run({ kind: "full", mutateManifest: (m) => { m.ontology.version = "other-pack@9.0.0"; } }), "ONTOLOGY_UNSUPPORTED");
    refused(run({ kind: "full", mutateManifest: (m) => { m.compatibility.minReader = "9.0.0"; } }), "COMPATIBILITY_UNSUPPORTED");
  });
});

describe("path refusals", () => {
  const withEntry = (path: string, extra: Partial<PackageEntry> = {}) => {
    const built = buildTestPackage();
    return validateWorldPackage([...built.entries, { path, bytes: textBytes("x"), ...extra }], built.options);
  };

  it("traversal, absolute and drive paths, backslashes, NUL, empty and dot segments", () => {
    for (const path of ["source/a:stream", "source/a.txt:Zone.Identifier", "source/a::$DATA", "../evil.txt", "source/../../evil.txt", "/etc/passwd", "C:/Windows/x", "source\\a.txt", "source/a\u0000.txt", "source//a.txt", "source/./a.txt", "source/a?.txt", "source/a:stream"]) {
      refused(withEntry(path), "PATH_UNSAFE");
    }
  });

  it("device names, hidden files, trailing dots and spaces, 8.3 short names", () => {
    for (const path of [
      "source/CON", "source/con.txt", "source/NUL.json", "source/COM1", "source/.env", "source/.git", "source/a.", "source/a ", "source/PROGRA~1.txt",
      "source/COM¹", "source/COM².txt", "source/COM³", "source/LPT¹.json", "source/CONIN$", "source/conout$.txt", "source/CLOCK$",
      "source/ＣＯＮ.txt", "source/CON .txt", "source/NUL.", "source/a. ", "source/a .", "source/a ", "source/COM1.tar.gz",
    ]) {
      refused(withEntry(path), "PATH_RESERVED_NAME");
    }
  });

  it("names a file system would collapse: case, and unicode normalization", () => {
    const built = buildTestPackage();
    const twin = [...built.entries, { path: "README.MD", bytes: textBytes("x") }];
    refused(validateWorldPackage(twin, built.options), "PATH_DUPLICATE");
    refused(withEntry("source/e\u0301.txt"), "PATH_UNSAFE");
    refused(withEntry("source/\u202Ega.txt"), "PATH_UNSAFE");
  });

  it("an unknown root, a root used as a file, a name or path that is too long or too deep", () => {
    refused(withEntry("scripts/run.sh"), "PATH_ROOT_UNKNOWN");
    refused(withEntry("source"), "PATH_ROOT_UNKNOWN");
    refused(withEntry("README.md/extra"), "PATH_ROOT_UNKNOWN");
    refused(withEntry(`source/${"a".repeat(130)}.txt`), "PATH_TOO_LONG");
    refused(withEntry(`source/${"a/".repeat(20)}x.txt`), "PATH_UNSAFE");
  });

  it("symlink and encrypted entries", () => {
    refused(withEntry("source/link", { kind: "symlink" }), "ENTRY_SYMLINK");
    refused(withEntry("source/locked.bin", { encrypted: true }), "ENCRYPTED_ENTRY");
  });
});

describe("size, count and bomb limits", () => {
  const descriptor = (path: string, uncompressedSize: number, compressedSize?: number): EntryDescriptor => ({
    path, kind: "file", uncompressedSize, ...(compressedSize !== undefined ? { compressedSize } : {}),
  });
  const MIB = 1024 * 1024;

  it("too many entries, one entry too large, a total too large, an archive too large", () => {
    expect(checkDescriptors(Array.from({ length: WORLD_PACKAGE_LIMITS.maxEntries + 1 }, (_, index) => descriptor(`source/f${index}.txt`, 1))).map((f) => f.code)).toEqual(["ENTRY_COUNT_EXCEEDED"]);
    expect(checkDescriptors([descriptor("source/a.bin", WORLD_PACKAGE_LIMITS.maxEntryBytes + 1)]).map((f) => f.code)).toContain("ENTRY_TOO_LARGE");
    expect(checkDescriptors(Array.from({ length: 5 }, (_, index) => descriptor(`source/f${index}.bin`, 60 * MIB))).map((f) => f.code)).toEqual(["UNCOMPRESSED_TOTAL_EXCEEDED"]);
    expect(checkDescriptors([descriptor("source/a.txt", 1)], WORLD_PACKAGE_LIMITS.maxArchiveBytes + 1).map((f) => f.code)).toEqual(["ARCHIVE_TOO_LARGE"]);
  });

  it("through validateWorldPackage: an oversize archive is refused before anything is hashed", () => {
    const built = buildTestPackage();
    refused(validateWorldPackage(built.entries, { ...built.options, archiveBytes: WORLD_PACKAGE_LIMITS.maxArchiveBytes + 1 }), "ARCHIVE_TOO_LARGE");
  });

  it("a bomb by ratio: a large entry that is almost nothing compressed, and an archive that expands far past its size", () => {
    expect(checkDescriptors([descriptor("source/zeros.bin", 50 * MIB, 40 * 1024)]).map((f) => f.code)).toContain("DECOMPRESSION_RATIO_EXCEEDED");
    expect(checkDescriptors([descriptor("source/real.jsonl", 8 * MIB, 1 * MIB)])).toEqual([]);
    expect(checkDescriptors([descriptor("source/small.txt", 500, 5)])).toEqual([]);
    expect(checkDescriptors([descriptor("source/a.bin", 40 * MIB), descriptor("source/b.bin", 40 * MIB)], 1 * MIB).map((f) => f.code)).toContain("DECOMPRESSION_RATIO_EXCEEDED");
    const built = buildTestPackage();
    const bomb = built.entries.map((entry) => (entry.path === "README.md" ? { ...entry, bytes: new Uint8Array(2 * MIB), compressedSize: 2 * 1024 } : entry));
    refused(validateWorldPackage(bomb, built.options), "DECOMPRESSION_RATIO_EXCEEDED");
  });
});

describe("an absent number never lets a check pass", () => {
  const MIB = 1024 * 1024;
  const archive = (extra: Partial<ValidateOptions> = {}, edit: (entry: PackageEntry) => PackageEntry = (entry) => entry) => {
    const built = buildTestPackage();
    const entries = built.entries.map((entry) => edit({ ...entry, compressedSize: entry.bytes.byteLength, declaredSize: entry.bytes.byteLength }));
    return validateWorldPackage(entries, { ...built.options, container: "archive", archiveBytes: 4096, ...extra });
  };

  it("an archive that supplies every size is checked and passes", () => {
    expect(archive().errors).toEqual([]);
  });

  it("an archive without its own size, or any entry without a compressed or declared size, is refused", () => {
    refused(archive({ archiveBytes: undefined }), "CONTAINER_SIZES_MISSING");
    refused(archive({}, (entry) => (entry.path === "README.md" ? { path: entry.path, bytes: entry.bytes, declaredSize: entry.bytes.byteLength } : entry)), "CONTAINER_SIZES_MISSING");
    refused(archive({}, (entry) => (entry.path === "README.md" ? { path: entry.path, bytes: entry.bytes, compressedSize: 1 } : entry)), "CONTAINER_SIZES_MISSING");
  });

  it("a bomb cannot hide by leaving its compressed size out", () => {
    const built = buildTestPackage();
    const hidden = built.entries.map((entry) => (entry.path === "README.md" ? { path: entry.path, bytes: new Uint8Array(2 * MIB) } : entry));
    refused(validateWorldPackage(hidden, { ...built.options, container: "archive", archiveBytes: 2048 }), "CONTAINER_SIZES_MISSING");
    // A caller that forgets to say where the entries came from is treated as an archive, not as a folder.
    refused(validateWorldPackage(hidden, { ...built.options, container: undefined as unknown as "archive", archiveBytes: 2048 }), "CONTAINER_SIZES_MISSING");
  });

  it("a trust store that is not the v2 shape is refused instead of read as having no minimum", () => {
    const built = buildTestPackage();
    const { minimumSignatureVersion: _dropped, ...partial } = trustStoreFor();
    void _dropped;
    refused(validateWorldPackage(built.entries, { ...built.options, trust: partial as unknown as ValidateOptions["trust"] }), "TRUST_STORE_REQUIRED");
    refused(validateWorldPackage(built.entries, { ...built.options, trust: { ...trustStoreFor(), schemaVersion: "tavonel.export_trust.v1" } as unknown as ValidateOptions["trust"] }), "TRUST_STORE_REQUIRED");
  });

  it("an evidence index must point at a file whose rows can be counted", () => {
    const listFile = canonicalJsonText([{ documentId: "document-example", name: "example.txt" }]);
    refused(run({ mutateManifest: (m) => { m.evidenceIndex.path = "source/collection-files.json"; m.evidenceIndex.sha256 = fixtureSha256(listFile); } }), "EVIDENCE_INDEX_MISMATCH");
  });

  it("the summary says whether the layout's content was checked at all", () => {
    expect(run({ kind: "full" }).summary.contentChecked).toBe(false);
    const built = buildTestPackage();
    expect(validateWorldPackage(built.entries, { ...built.options, contentValidator: () => ({ ok: true, errors: [] }) }).summary.contentChecked).toBe(true);
  });
});

describe("a size or count that is not a real count is refused, never compared", () => {
  // NaN, Infinity and strings make every `>` false: each would have walked past a limit check.
  const NOT_COUNTS: unknown[] = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, 1.5, 2 ** 53, "5", "1e3", null, {}, [], true];
  const sized = (override: Partial<PackageEntry>) => {
    const built = buildTestPackage();
    const entries = built.entries.map((entry) => ({ ...entry, compressedSize: entry.bytes.byteLength, declaredSize: entry.bytes.byteLength,
      ...(entry.path === "README.md" ? override : {}) }));
    return { entries, options: built.options };
  };

  it("an entry's compressed size, in an archive and in a folder", () => {
    for (const bad of NOT_COUNTS) {
      const { entries, options } = sized({ compressedSize: bad as number });
      refused(validateWorldPackage(entries, { ...options, container: "archive", archiveBytes: 4096 }), "SIZE_INVALID");
      refused(validateWorldPackage(entries, options), "SIZE_INVALID");
    }
  });

  it("an entry's declared size", () => {
    for (const bad of NOT_COUNTS) {
      const { entries, options } = sized({ declaredSize: bad as number });
      refused(validateWorldPackage(entries, { ...options, container: "archive", archiveBytes: 4096 }), "SIZE_INVALID");
    }
  });

  it("the archive size", () => {
    for (const bad of NOT_COUNTS) {
      const { entries, options } = sized({});
      refused(validateWorldPackage(entries, { ...options, container: "archive", archiveBytes: bad as number }), "SIZE_INVALID");
    }
  });

  it("checkDescriptors refuses a bad uncompressed size, compressed size or archive size on its own", () => {
    for (const bad of NOT_COUNTS) {
      const failures = (descriptor: Partial<EntryDescriptor>, archiveBytes?: number) =>
        checkDescriptors([{ path: "source/a.txt", kind: "file", uncompressedSize: 10, ...descriptor } as EntryDescriptor], archiveBytes).map((failure) => failure.code);
      expect(failures({ uncompressedSize: bad as number }), String(bad)).toEqual(["SIZE_INVALID"]);
      expect(failures({ compressedSize: bad as number }), String(bad)).toEqual(["SIZE_INVALID"]);
      expect(failures({}, bad as number), String(bad)).toEqual(["SIZE_INVALID"]);
    }
    expect(checkDescriptors([{ path: "source/a.txt", kind: "file", uncompressedSize: 0, compressedSize: 0 }], 0)).toEqual([]);
  });

  it("a bomb with a NaN compressed size does not slip past the ratio check", () => {
    const bomb = { path: "source/zeros.bin", kind: "file" as const, uncompressedSize: 50 * 1024 * 1024 };
    expect(checkDescriptors([{ ...bomb, compressedSize: Number.NaN }]).map((failure) => failure.code)).toEqual(["SIZE_INVALID"]);
    expect(checkDescriptors([{ ...bomb, compressedSize: 1 }]).map((failure) => failure.code)).toContain("DECOMPRESSION_RATIO_EXCEEDED");
  });

  it("an entry that is not a path, bytes and a known kind", () => {
    const built = buildTestPackage();
    for (const bad of [{ path: "README.md", bytes: "text" }, { path: 5, bytes: new Uint8Array(1) }, { path: "README.md", bytes: new Uint8Array(1), kind: "socket" }, null]) {
      refused(validateWorldPackage([...built.entries, bad as unknown as PackageEntry], built.options), "ENTRY_INVALID");
    }
  });

  it("a clock or reader version that cannot be compared", () => {
    const built = buildTestPackage();
    refused(validateWorldPackage(built.entries, { ...built.options, now: new Date(Number.NaN) }), "OPTIONS_INVALID");
    refused(validateWorldPackage(built.entries, { ...built.options, now: "2026-11-30" as unknown as Date }), "OPTIONS_INVALID");
    for (const readerVersion of ["", "1", "1.0", "one.two.three", "1.0.0-beta", "01.0.0"]) {
      refused(validateWorldPackage(built.entries, { ...built.options, readerVersion }), "OPTIONS_INVALID");
    }
  });
});

describe("the zip container", () => {
  const zipOf = (files: Record<string, Uint8Array | [Uint8Array, Record<string, unknown>]>) => zipSync(files as Parameters<typeof zipSync>[0]);

  it("reads a real archive of a valid package, and the result validates", () => {
    const built = buildTestPackage({ kind: "catalog" });
    const archive = zipOf(Object.fromEntries(built.entries.map((entry) => [entry.path, entry.bytes])));
    const read = readZipPackage(archive);
    expect(read.failures).toEqual([]);
    const result = validateWorldPackage(read.entries, { ...built.options, container: "archive", archiveBytes: archive.byteLength });
    expect(result.errors).toEqual([]);
  });

  it("a zip bomb: a few megabytes of zeros is refused by ratio, and nothing is inflated", () => {
    const archive = zipOf({ "source/zeros.bin": new Uint8Array(3 * 1024 * 1024) });
    const read = readZipPackage(archive);
    expect(read.entries).toEqual([]);
    expect(read.failures.map((failure) => failure.code)).toContain("DECOMPRESSION_RATIO_EXCEEDED");
  });

  it("a directory that lies about an entry's size: the declared size is the ceiling", () => {
    const archive = zipOf({ "source/a.txt": textBytes("a".repeat(5000)) });
    const view = new DataView(archive.buffer, archive.byteOffset, archive.byteLength);
    const central = inspectZipCentralDirectory(archive)[0];
    expect(central?.uncompressedSize).toBe(5000);
    let at = -1;
    for (let offset = 0; offset < archive.byteLength - 4; offset += 1) if (view.getUint32(offset, true) === 0x02014b50) at = offset;
    view.setUint32(at + 24, 12, true);
    const read = readZipPackage(archive);
    expect(read.entries).toEqual([]);
    expect(read.failures.map((failure) => failure.code)).toEqual(["ENTRY_SIZE_DISAGREES"]);
  });

  it("symlink entries, traversal names and duplicate names are refused at the central directory", () => {
    const symlink = zipOf({ "source/link": [textBytes("/etc/passwd"), { os: 3, attrs: (0o120777 << 16) >>> 0 }] });
    expect(readZipPackage(symlink).failures.map((failure) => failure.code)).toContain("ENTRY_SYMLINK");
    const traversal = zipOf({ "source/../../evil.txt": textBytes("x") });
    expect(readZipPackage(traversal).failures.map((failure) => failure.code)).toContain("PATH_UNSAFE");
    const absolute = zipOf({ "/etc/passwd": textBytes("x") });
    expect(readZipPackage(absolute).failures.map((failure) => failure.code)).toContain("PATH_UNSAFE");
  });

  it("not a zip, a truncated zip, and a zip with no entries are refused, not thrown", () => {
    expect(readZipPackage(textBytes("this is not a zip file at all, not even close")).failures.map((f) => f.code)).toEqual(["ZIP_MALFORMED"]);
    expect(readZipPackage(new Uint8Array(0)).failures.map((f) => f.code)).toEqual(["ZIP_MALFORMED"]);
    const archive = zipOf({ "source/a.txt": textBytes("hello") });
    expect(readZipPackage(archive.subarray(0, archive.byteLength - 10)).failures.length).toBeGreaterThan(0);
  });
});

/*
  The superset claim, on a real archive: compiled by the real compiler, packaged by the real exporter, signed by the real
  signer, then given a manifest/world-package.json and re-signed. The published verifiers must still accept it, and so must
  the existing content validator running as this module's contentValidator.
*/
describe("a real export, upgraded to World Package v1", () => {
  it("passes the published export verifier, the published package validator, and this validator", async () => {
    const { compileCollectionCandidate } = await import("../collection-compiler");
    const { buildSignedCollectionZip, validateDownloadableCollectionArtifact } = await import("../collection-download");

    const signer = createExportSigner({
      keyId: "fixture-tavonel-2026", keyVersion: 1, privateKeyPkcs8DerBase64: (await import("./fixtures/build")).TAVONEL_TEST_KEY.pkcs8Base64,
      notBefore: "2026-01-01T00:00:00.000Z", expiresAt: "2027-05-01T00:00:00.000Z", issuedAt: "2026-11-29T00:00:01.000Z",
    });
    if (!signer) throw new Error("fixture signer refused its key");
    const source = (documentId: string, versionKey: string, text: string) => {
      const key = `immutable/cn01/cn01/${documentId}/${versionKey}/sanitized.pdf`;
      return {
        documentId, versionKey, sanitizedKey: key, ocrJsonKey: `immutable/cn01/cn01/${documentId}/${versionKey}/ocr.json`, pageCount: 1, text,
        inputSha256: `sha256:${versionKey}`, sourceImmutableKey: key,
        regions: [{ regionId: `${documentId}-p1-b1`, pageIndex0: 0, pageNumber1: 1, order: 0, blockType: "paragraph" as const, text,
          bbox1000: [80, 120, 920, 320] as [number, number, number, number], confidence: 0.99, authority: "contractual" as const }],
      };
    };
    const compiled = compileCollectionCandidate([
      source("doc-one", "a".repeat(64), "Quarterly revenue increased after the reviewed policy change."),
      source("doc-two", "b".repeat(64), "Security research documented access control evidence."),
    ]);
    const candidate = {
      ...compiled,
      coreExecution: { status: "completed", runtime: "tavonel-foundation-core-deterministic-v1",
        receipt: { requestId: "cn01-probe", outputSha256: compiled.manifestDigest, candidatePromotion: false } },
    };
    const artifact = validateDownloadableCollectionArtifact(candidate, compiled.collectionId);
    if (!artifact) throw new Error("the compiled candidate is not a downloadable artifact");
    const original = buildSignedCollectionZip(artifact, signer);

    // Unpack the real archive and describe it.
    const unpacked = readZipPackage(original.archive);
    expect(unpacked.failures).toEqual([]);
    const body = new Map(unpacked.entries.map((entry) => [entry.path, entry.bytes]));
    const chunks = new TextDecoder().decode(body.get("rag/chunks.jsonl"));
    const { manifestTemplate, fixtureSha256 } = await import("./fixtures/build");
    const description = manifestTemplate("full", fixtureSha256(chunks));
    description.collectionId = compiled.collectionId;
    description.manifestDigest = compiled.manifestDigest as `sha256:${string}`;
    description.evidenceIndex.count = chunks.split("\n").filter((line) => line.trim() !== "").length;
    description.limits = { entries: 512, uncompressedBytes: 128 * 1024 * 1024 };
    body.set(WORLD_PACKAGE_PATH, textBytes(canonicalJsonText(description)));

    // Re-issue the signed envelope with the new file in its inventory, exactly as an exporter that knows v1 would.
    const envelope = JSON.parse(new TextDecoder().decode(body.get(EXPORT_MANIFEST_PATH))) as { files: Array<Record<string, unknown>> };
    const { createHash } = await import("node:crypto");
    const world = body.get(WORLD_PACKAGE_PATH) as Uint8Array;
    envelope.files.push({ path: WORLD_PACKAGE_PATH, mediaType: "application/json", sizeBytes: world.byteLength, sha256: `sha256:${createHash("sha256").update(world).digest("hex")}` });
    envelope.files.sort((left, right) => String(left.path).localeCompare(String(right.path)));
    const envelopeBytes = textBytes(canonicalJsonText(envelope));
    body.set(EXPORT_MANIFEST_PATH, envelopeBytes);
    body.set(EXPORT_SIGNATURE_PATH, textBytes(canonicalJsonText(signer.signPayload(envelopeBytes))));
    const archive = zipSync(Object.fromEntries(body) as Parameters<typeof zipSync>[0], { level: 6 });

    const reread = readZipPackage(archive);
    expect(reread.failures).toEqual([]);
    const result = validateWorldPackage(reread.entries, {
      now: FIXTURE_NOW, trust: trustStoreFor(), container: "archive", archiveBytes: archive.byteLength,
      contentValidator: (files) => {
        const checked = validateCompiledWorldPackage(files as Map<string, string>) as { ok: boolean; errors: Array<{ code: string; detail?: string }> };
        return { ok: checked.ok, errors: checked.errors };
      },
    });
    expect(result.errors).toEqual([]);
    expect(result.summary).toMatchObject({ kind: "full", tavonelSigned: true, displayTrust: "TAVONEL_COMPILED" });

    // The shipped verifiers, unmodified, on the upgraded archive.
    const directory = mkdtempSync(join(tmpdir(), "tavonel-cn01-"));
    try {
      const archivePath = join(directory, "world.zip");
      writeFileSync(archivePath, archive);
      const asset = (name: string) => resolve(import.meta.dirname, `../../public/developer/${name}`);
      const exec = (args: string[]) => spawnSync(process.execPath, args, { encoding: "utf8", timeout: 120_000 });
      const exported = exec([asset("tavonel-verify-export.mjs"), "--archive", archivePath, "--trusted-fingerprint", signer.publicKeySpkiSha256]);
      expect(exported.status, exported.stderr).toBe(0);
      const validated = exec([asset("tavonel-verify-package.mjs"), "--package", archivePath, "--require-signature", "--json"]);
      expect(validated.status, `${validated.stdout}${validated.stderr}`).toBe(0);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }

    // And the same real archive with a file changed after signing is refused here.
    const tampered = new Map(body);
    tampered.set("rag/chunks.jsonl", textBytes(`${chunks}tampered\n`));
    const tamperedEntries = [...tampered].map(([path, bytes]) => ({ path, bytes }));
    refused(validateWorldPackage(tamperedEntries, { now: FIXTURE_NOW, trust: trustStoreFor(), container: "directory" }), "SIZE_MISMATCH");
  }, 120_000);
});
