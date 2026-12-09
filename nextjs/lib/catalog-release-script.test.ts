import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { zipSync } from "fflate";
import { afterAll, describe, expect, it } from "vitest";
import { buildCatalogRelease, main, signerFromSignature, stableJson, writeOnce } from "../scripts/build-catalog-release.mjs";
import type { CatalogCandidate, CatalogClearance } from "./catalog-listings";
import { WORLD_RELEASE_SIGNATURE_SCOPE, createExportSigner, type SignatureScope } from "./export-signing";
import { verifyWorldRelease, type WorldRelease } from "./world-release";
import {
  FIXTURE_NOW, OTHER_TEST_KEY, TAVONEL_TEST_KEY, buildTestPackage, fixtureSha256, replaceEntry, textBytes, trustStoreFor, type BuildOptions,
} from "./world-package/fixtures/build";

// Same values as the fixture builder's private constants: a key valid for the fixture clock.
const KEY_NOT_BEFORE = "2026-01-01T00:00:00.000Z";
const SIGNATURE_EXPIRES = "2027-05-01T00:00:00.000Z";
const SIGNED_AT = "2026-11-29T00:00:01.000Z";
const FOUNDATION_SHA = "4e7f679c37e8aeefa3bc492e571b8dcb9c94efda";
const SCRIPT = resolve(import.meta.dirname, "../scripts/build-catalog-release.mjs");
const ROOT = resolve(import.meta.dirname, "..");
const sha = (bytes: Uint8Array | string) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const pass = () => ({ ok: true, errors: [] });
const scratch: string[] = [];
const tmp = () => { const dir = mkdtempSync(join(tmpdir(), "catl2-")); scratch.push(dir); return dir; };
afterAll(() => { for (const dir of scratch) rmSync(dir, { recursive: true, force: true }); });

function signer(scope: SignatureScope = WORLD_RELEASE_SIGNATURE_SCOPE, key = TAVONEL_TEST_KEY, keyId = "fixture-tavonel-2026") {
  const made = createExportSigner({
    keyId, keyVersion: 1, privateKeyPkcs8DerBase64: key.pkcs8Base64, notBefore: KEY_NOT_BEFORE, expiresAt: SIGNATURE_EXPIRES, issuedAt: SIGNED_AT, signatureScope: scope,
  });
  if (!made) throw new Error("fixture signer refused its key");
  return made;
}

const TRUST_FILE_SHA = sha("the trust store file as the operator passed it");

function inputs(over: { build?: Partial<BuildOptions>; candidate?: Partial<CatalogCandidate>; mutateBytes?: (entries: ReturnType<typeof buildTestPackage>["entries"]) => ReturnType<typeof buildTestPackage>["entries"] } = {}) {
  const built = buildTestPackage({ kind: "catalog", ...over.build });
  const entries = over.mutateBytes ? over.mutateBytes(built.entries) : built.entries;
  // fflate stamps every entry with the wall clock unless it is told otherwise, so two builds a
  // second apart produced different archives and the byte-reproducibility check measured the
  // clock rather than the builder. The fixture clock is the only instant this input may carry.
  const packageBytes = zipSync(Object.fromEntries(entries.map((entry) => [entry.path, entry.bytes])), { level: 6, mtime: FIXTURE_NOW });
  const row = built.manifest.rights[0]!;
  const candidate: CatalogCandidate = {
    listingId: "example-catalog-world", sourceManifestHash: fixtureSha256("source-manifest"), licenceSummary: "Free to read and search.",
    sources: [{ sourceRef: row.sourceRef, mediaType: "application/json", uri: "https://example.test/catalog.json" }],
    licenceAxes: { dataset: "cleared", code: "not_applicable", modelWeights: "not_applicable", hostedApi: "not_applicable" }, ...over.candidate,
  };
  const clearance: CatalogClearance = {
    decision: "D-7", ledgerRow: "L-example", listingId: candidate.listingId,
    termsSha256: built.manifest.licence?.termsSha256 ?? "", licenceSummarySha256: sha("Free to read and search."),
    sources: [{ sourceRef: row.sourceRef, snapshotSha256: row.snapshotSha256, mediaType: "application/json" }],
  };
  const validate = { now: FIXTURE_NOW, trust: trustStoreFor(), container: "archive" as const, contentValidator: pass };
  return { candidate, clearance, packageBytes, validate, signer: signer(), foundationSha: FOUNDATION_SHA, trustFileSha256: TRUST_FILE_SHA };
}

const codes = (result: { refusals: Array<{ code: string }> }) => result.refusals.map((refusal) => refusal.code);

describe("a release that builds", () => {
  const result = buildCatalogRelease(inputs());

  it("signs the release under the world-release scope, verifies it, and lists every file it wrote by digest", () => {
    expect(result.ok, JSON.stringify(result.refusals)).toBe(true);
    expect(result.receipt).toMatchObject({
      schema: "tavonel.catalog_data_receipt.v1", status: "ok", foundationSha: FOUNDATION_SHA, releaseId: "example-release-1",
      signature: { keyId: "fixture-tavonel-2026", scope: WORLD_RELEASE_SIGNATURE_SCOPE },
      package: { verdict: "pass", kind: "catalog", signer: "tavonel", contentChecked: true, trustStoreFileSha256: TRUST_FILE_SHA },
      licenceSummary: { text: "Free to read and search.", sha256: sha("Free to read and search.") },
      clearance: { decision: "D-7", ledgerRow: "L-example" },
    });
    const listed = (result.receipt as { files: Array<{ path: string; sha256: string; bytes: number }> }).files;
    expect(listed.map((file) => file.path)).toEqual(["catalog/example-release-1.json", "catalog/example-release-1.sig", "catalog/example-release-1.package.zip"]);
    for (const file of result.files) expect(listed.find((entry) => entry.path === file.path)).toMatchObject({ sha256: sha(file.bytes), bytes: file.bytes.byteLength });
  });

  it("verifies offline with verifyWorldRelease, and a changed byte of the release is refused", () => {
    const release = JSON.parse(result.files[0]!.bytes.toString("utf8")) as WorldRelease;
    const signature = JSON.parse(result.files[1]!.bytes.toString("utf8"));
    expect(verifyWorldRelease(release, signature, trustStoreFor(), FIXTURE_NOW, new Map())).toEqual({ ok: true });
    expect(verifyWorldRelease({ ...release, snapshot_hash: fixtureSha256("other") }, signature, trustStoreFor(), FIXTURE_NOW, new Map())).toEqual({ ok: false, reason: "bad_signature" });
  });

  it("is byte-reproducible: two runs give equal sha256 for every file and the receipt", () => {
    const again = buildCatalogRelease(inputs());
    expect(again.ok).toBe(true);
    expect(sha(stableJson(again.receipt))).toBe(sha(stableJson(result.receipt)));
    again.files.forEach((file, index) => expect(sha(file.bytes)).toBe(sha(result.files[index]!.bytes)));
  });

  it("carries no price, no clock reading and no secret in the receipt", () => {
    const text = stableJson(result.receipt);
    expect(text).not.toMatch(/price|amount|currency|\bfee\b|checkout|privateKey|pkcs8/i);
    expect(JSON.stringify(result.receipt)).toContain("2026-11-30T12:00:00.000Z");
  });
});

describe("a release that is refused writes nothing and says why", () => {
  const refusedWith = (result: ReturnType<typeof buildCatalogRelease>, code: string) => {
    expect(result.ok, JSON.stringify(result.refusals)).toBe(false);
    expect(codes(result)).toContain(code);
    expect(result.files).toEqual([]);
    expect(result.receipt).toMatchObject({ status: "refused" });
  };

  it("names every missing input, and a missing clearance row", () => {
    const none = buildCatalogRelease({ candidate: null, clearance: null, packageBytes: null, validate: null, signer: null, foundationSha: null, trustFileSha256: null });
    expect(none.refusals.filter((refusal) => refusal.code === "INPUT_MISSING").map((refusal) => refusal.detail).sort()).toEqual(["candidate", "foundation-sha", "now", "package", "trust", "trust-file-sha256"]);
    refusedWith(none, "CLEARANCE_MISSING");
    refusedWith(buildCatalogRelease({ ...inputs(), clearance: null }), "CLEARANCE_MISSING");
  });

  it("refuses when no signer is available, and when the supplied signature is for another payload", () => {
    refusedWith(buildCatalogRelease({ ...inputs(), signer: null }), "RELEASE_SIGNER_UNAVAILABLE");
    const other = signer().signPayload(textBytes("something else"));
    refusedWith(buildCatalogRelease({ ...inputs(), signer: signerFromSignature(other) }), "RELEASE_SIGN_FAILED");
  });

  it("refuses a signature under another scope, and one by a key that is not in the trust store", () => {
    refusedWith(buildCatalogRelease({ ...inputs(), signer: signer("tavonel.signed_export_manifest.v1") }), "RELEASE_SIGNER_NOT_V2_RELEASE_SCOPE");
    const stranger = buildCatalogRelease({ ...inputs(), signer: signer(WORLD_RELEASE_SIGNATURE_SCOPE, OTHER_TEST_KEY, "fixture-other-2026") });
    refusedWith(stranger, "RELEASE_VERIFY_FAILED");
  });

  it("refuses a package with a changed byte, and an archive that is not a zip", () => {
    refusedWith(buildCatalogRelease(inputs({ mutateBytes: (entries) => replaceEntry(entries, "rag/chunks.jsonl", textBytes("{}\n")) })), "PACKAGE_NOT_VERIFIED");
    refusedWith(buildCatalogRelease({ ...inputs(), packageBytes: textBytes("not a zip") }), "PACKAGE_NOT_VERIFIED");
  });

  it("refuses a PDF inside the signed package, and a licence summary that quotes a price", () => {
    const withPdf = inputs({ build: { mutateFiles: (files) => { files.set("source/nist-sp-800-53r5.2.0.pdf", "%PDF-1.7\n"); } } });
    refusedWith(buildCatalogRelease(withPdf), "PDF_NOT_CLEARED");
    refusedWith(buildCatalogRelease(inputs({ candidate: { licenceSummary: "Free, then $9/month" } })), "LICENCE_SUMMARY_INVALID");
  });

  it("refuses a run that does not say which trust file it used", () => {
    refusedWith(buildCatalogRelease({ ...inputs(), trustFileSha256: null }), "INPUT_MISSING");
  });

  it("refuses the PDF", () => {
    const base = inputs();
    refusedWith(buildCatalogRelease({ ...base, candidate: { ...base.candidate, sources: [{ ...base.candidate.sources[0]!, uri: "https://example.test/NIST.SP.800-53r5.pdf" }] } }), "PDF_NOT_CLEARED");
  });
});

describe("what reaches the disk", () => {
  it("never replaces a different file; the same bytes are a no-op", () => {
    const dir = tmp();
    const path = join(dir, "x.json");
    expect(writeOnce(path, Buffer.from("one"))).toBe("written");
    expect(writeOnce(path, Buffer.from("one"))).toBe("unchanged");
    expect(() => writeOnce(path, Buffer.from("two"))).toThrow(/OUTPUT_EXISTS_DIFFERENT/);
    expect(readFileSync(path, "utf8")).toBe("one");
  });

  it("main(): a refusal writes only the refused receipt; an ok run writes the release, the package and the receipt, twice the same", async () => {
    const base = inputs();
    const dir = tmp();
    const write = (name: string, value: unknown) => { const path = join(dir, name); writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value)); return path; };
    const packagePath = join(dir, "world.zip");
    writeFileSync(packagePath, base.packageBytes);
    const common = [`--candidate=${write("candidate.json", base.candidate)}`, `--package=${packagePath}`, `--trust=${write("trust.json", trustStoreFor())}`,
      `--now=${FIXTURE_NOW.toISOString()}`, `--foundation-sha=${FOUNDATION_SHA}`, `--public-dir=${join(dir, "public")}`, `--receipt-dir=${join(dir, "receipts")}`,
      `--emit-payload=${join(dir, "payload.json")}`];
    const options = { contentValidator: pass };

    // Without clearance: refused, nothing but the refused receipt.
    expect(await main(common, options)).toBe(2);
    expect(existsSync(join(dir, "receipts", "catalog-data-receipt.refused.json"))).toBe(true);
    expect(existsSync(join(dir, "receipts", "catalog-data-receipt.json"))).toBe(false);
    expect(existsSync(join(dir, "public"))).toBe(false);
    expect(existsSync(join(dir, "payload.json"))).toBe(false);

    // Phase two: clearance present, no signature yet: refused, and the exact payload to sign is emitted.
    const clearancePath = write("clearance.json", base.clearance);
    expect(await main([...common, `--clearance=${clearancePath}`], options)).toBe(2);
    expect(JSON.parse(readFileSync(join(dir, "receipts", "catalog-data-receipt.refused.json"), "utf8")).refusals).toEqual([{ code: "RELEASE_SIGNER_UNAVAILABLE" }]);
    expect(existsSync(join(dir, "public"))).toBe(false);
    const emitted = readFileSync(join(dir, "payload.json"));
    expect(emitted.byteLength).toBeGreaterThan(0);
    const signaturePath = write("signature.json", signer().signPayload(emitted));
    const full = [...common, `--clearance=${clearancePath}`, `--signature=${signaturePath}`];
    expect(await main(full, options)).toBe(0);
    const snapshot = () => ["receipts/catalog-data-receipt.json", "public/catalog/example-release-1.json", "public/catalog/example-release-1.sig", "public/catalog/example-release-1.package.zip"]
      .map((name) => sha(readFileSync(join(dir, name))));
    const first = snapshot();
    const receipt = JSON.parse(readFileSync(join(dir, "receipts", "catalog-data-receipt.json"), "utf8"));
    expect(receipt.package.trustStoreFileSha256).toBe(sha(readFileSync(join(dir, "trust.json"))));
    expect(await main(full, options)).toBe(0);
    expect(snapshot()).toEqual(first);

    // A different clock changes the receipt: refused before any file is touched, nothing replaced.
    await expect(main(full.map((arg) => (arg.startsWith("--now=") ? "--now=2026-11-30T13:00:00.000Z" : arg)), options)).rejects.toThrow(/OUTPUT_EXISTS_DIFFERENT/);
    expect(snapshot()).toEqual(first);
    expect(readdirSync(join(dir, "public", "catalog"))).toHaveLength(3);
  });

  it("main(): one conflicting target stops the run before anything is written (no half-published release)", async () => {
    const base = inputs();
    const dir = tmp();
    const packagePath = join(dir, "world.zip");
    writeFileSync(packagePath, base.packageBytes);
    const file = (name: string, value: unknown) => { const path = join(dir, name); writeFileSync(path, JSON.stringify(value)); return path; };
    const emitted = buildCatalogRelease(base).payload as string;
    const args = [`--candidate=${file("candidate.json", base.candidate)}`, `--clearance=${file("clearance.json", base.clearance)}`, `--package=${packagePath}`,
      `--trust=${file("trust.json", trustStoreFor())}`, `--signature=${file("signature.json", signer().signPayload(Buffer.from(emitted)))}`,
      `--now=${FIXTURE_NOW.toISOString()}`, `--foundation-sha=${FOUNDATION_SHA}`, `--public-dir=${join(dir, "public")}`, `--receipt-dir=${join(dir, "receipts")}`];
    const planted = join(dir, "public", "catalog", "example-release-1.package.zip");
    mkdirSync(join(dir, "public", "catalog"), { recursive: true });
    writeFileSync(planted, "a different, earlier file");
    await expect(main(args, { contentValidator: pass })).rejects.toThrow(/OUTPUT_EXISTS_DIFFERENT/);
    expect(readdirSync(join(dir, "public", "catalog"))).toEqual(["example-release-1.package.zip"]);
    expect(readFileSync(planted, "utf8")).toBe("a different, earlier file");
    expect(existsSync(join(dir, "receipts", "catalog-data-receipt.json"))).toBe(false);
  });

  it("writes JSON with sorted keys whatever the insertion order", () => {
    expect(stableJson({ b: 1, a: { d: 1, c: 2 } })).toBe("{\n  \"a\": {\n    \"c\": 2,\n    \"d\": 1\n  },\n  \"b\": 1\n}\n");
  });

  it("the command line itself: no inputs is exit 2 and a refused receipt, with the repo's TypeScript loader", () => {
    const dir = tmp();
    const run = spawnSync(process.execPath, ["--experimental-transform-types", "--import", "./scripts/router/register-ts-loader.mjs", "scripts/build-catalog-release.mjs", `--receipt-dir=${dir}`], { cwd: ROOT, encoding: "utf8", timeout: 120_000 });
    expect(run.status, run.stderr).toBe(2);
    expect(run.stderr).toContain("refused:");
    const receipt = JSON.parse(readFileSync(join(dir, "catalog-data-receipt.refused.json"), "utf8"));
    expect(receipt).toMatchObject({ status: "refused", foundationSha: null });
    expect(receipt.refusals.map((r: { code: string }) => r.code)).toContain("CLEARANCE_MISSING");
  });
});

describe("the script stays offline and deterministic", () => {
  it("reads no environment, clock, network or randomness", () => {
    const code = readFileSync(SCRIPT, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/.*$/gm, "$1");
    expect(code).not.toMatch(/process\.env|Date\.now|new Date\(\)|Math\.random|randomBytes|fetch\(|node:https?|node:net/);
  });
});
