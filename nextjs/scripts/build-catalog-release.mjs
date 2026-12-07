// WO-CATL-2: build the signed catalog release and the catalog data receipt for ONE first-party listing.
// It compiles nothing. Inputs are explicit files; nothing is read from the environment, the clock or the network.
//
//   node --experimental-transform-types --import ./scripts/router/register-ts-loader.mjs scripts/build-catalog-release.mjs \
//     --candidate=<json> --clearance=<json: the D-7 ledger row> --package=<signed world package .zip> --trust=<trust store json> \
//     --signature=<json: the TAVONEL release signature over the payload from --emit-payload> --now=<ISO instant> \
//     --foundation-sha=<40 hex> --public-dir=<dir> --receipt-dir=<dir> [--emit-payload=<path>]
//
// The signature is made by the holder of the TAVONEL release key (this script never sees a private key). Run once with
// --emit-payload to get the exact bytes to sign; run again with --signature.
// A refusal writes catalog-data-receipt.refused.json and nothing else. The ok receipt is only ever written with the files it lists.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { registerCatalogListing } from "../lib/catalog-listings.ts";
import { canonicalJson } from "../lib/change-notify.ts";
import { WORLD_RELEASE_SIGNATURE_SCOPE } from "../lib/export-signing.ts";
import { readZipPackage } from "../lib/world-package/zip.ts";
import { buildWorldRelease, verifyWorldRelease } from "../lib/world-release.ts";

export const CATALOG_RECEIPT_SCHEMA = "tavonel.catalog_data_receipt.v1";
export const RECEIPT_OK_NAME = "catalog-data-receipt.json";
export const RECEIPT_REFUSED_NAME = "catalog-data-receipt.refused.json";
const COMMIT = /^[a-f0-9]{40}$/;
const SHA256_DIGEST = /^sha256:[a-f0-9]{64}$/;

const sha256 = (bytes) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const sorted = (value) => Array.isArray(value) ? value.map(sorted)
  : value && typeof value === "object" ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, sorted(value[key])])) : value;
/** Sorted keys, two-space indent, one trailing newline: the same input is the same bytes. */
export const stableJson = (value) => `${JSON.stringify(sorted(value), null, 2)}\n`;

function refusedReceipt(refusals, foundationSha) {
  return { schema: CATALOG_RECEIPT_SCHEMA, status: "refused", foundationSha: COMMIT.test(foundationSha ?? "") ? foundationSha : null, refusals };
}

/**
 * Pure: bytes in, bytes out. `validate` is the World Package validator's options (clock, trust store, content validator).
 * `signer` is an ExportSigner, or null (then the run can only refuse or emit the payload).
 * @returns {{ ok: boolean, refusals: Array<{ code: string, detail?: string }>, receipt: any, files: Array<{ path: string, bytes: Buffer }>, payload?: string, listing?: any }}
 */
export function buildCatalogRelease({ candidate, clearance, packageBytes, validate, signer, foundationSha, trustFileSha256, taken = undefined }) {
  /** @type {Array<{ code: string, detail?: string }>} */
  const refusals = [];
  if (!candidate) refusals.push({ code: "INPUT_MISSING", detail: "candidate" });
  if (!packageBytes) refusals.push({ code: "INPUT_MISSING", detail: "package" });
  if (!validate?.trust) refusals.push({ code: "INPUT_MISSING", detail: "trust" });
  if (!(validate?.now instanceof Date) || Number.isNaN(validate.now.getTime())) refusals.push({ code: "INPUT_MISSING", detail: "now" });
  if (!COMMIT.test(foundationSha ?? "")) refusals.push({ code: "INPUT_MISSING", detail: "foundation-sha" });
  if (!SHA256_DIGEST.test(trustFileSha256 ?? "")) refusals.push({ code: "INPUT_MISSING", detail: "trust-file-sha256" });
  if (!clearance) refusals.push({ code: "CLEARANCE_MISSING" });
  if (refusals.some((r) => r.code === "INPUT_MISSING")) {
    return { ok: false, refusals, receipt: refusedReceipt(refusals, foundationSha), files: [] };
  }

  const archive = readZipPackage(packageBytes);
  if (archive.failures.length > 0) {
    const reasons = [...refusals, { code: "PACKAGE_NOT_VERIFIED", detail: archive.failures.map((failure) => failure.code).join(",") }];
    return { ok: false, refusals: reasons, receipt: refusedReceipt(reasons, foundationSha), files: [] };
  }
  const registered = registerCatalogListing({
    candidate, entries: archive.entries, clearance: clearance ?? null, taken,
    validate: { ...validate, container: "archive", archiveBytes: packageBytes.byteLength },
  });
  if (!registered.ok) {
    const reasons = registered.refusals;
    return { ok: false, refusals: reasons, receipt: refusedReceipt(reasons, foundationSha), files: [] };
  }
  const { listing } = registered;

  const release = {
    release_id: listing.releaseId, publisher_id: listing.publisher, world_id: listing.worldId, snapshot_hash: listing.snapshotHash,
    source_manifest_hash: listing.sourceManifestHash, license_id: listing.licence.licenceId,
    rights_policy_version: `${listing.clearance.decision}@${listing.clearance.ledgerRow}`, review_status: "clearance-row-recorded", withdrawn_at: null,
  };
  const payload = canonicalJson(release);
  const sources = listing.rights.map((row) => ({
    sourceId: row.sourceRef,
    rights: { basis: row.rightsClass, jurisdiction: "Not assessed", attribution: listing.licence.attribution ?? "", publication: "cleared" },
  }));
  let built;
  try {
    built = buildWorldRelease({ release, sources }, signer ?? null);
  } catch {
    const reasons = [{ code: "RELEASE_SIGN_FAILED", detail: "the supplied signature is not for this payload" }];
    return { ok: false, refusals: reasons, receipt: refusedReceipt(reasons, foundationSha), files: [], payload };
  }
  if (!built.ok) {
    const reasons = [{ code: `RELEASE_${built.reason.toUpperCase()}` }];
    return { ok: false, refusals: reasons, receipt: refusedReceipt(reasons, foundationSha), files: [], payload };
  }
  const verified = verifyWorldRelease(release, built.signature, validate.trust, validate.now, new Map());
  if (!verified.ok) {
    const reasons = [{ code: "RELEASE_VERIFY_FAILED", detail: verified.reason }];
    return { ok: false, refusals: reasons, receipt: refusedReceipt(reasons, foundationSha), files: [], payload };
  }

  const releaseBytes = Buffer.from(stableJson(release));
  const signatureBytes = Buffer.from(stableJson(built.signature));
  const files = [
    { path: `catalog/${listing.releaseId}.json`, bytes: releaseBytes },
    { path: `catalog/${listing.releaseId}.sig`, bytes: signatureBytes },
    { path: `catalog/${listing.releaseId}.package.zip`, bytes: Buffer.from(packageBytes) },
  ];
  const receipt = {
    schema: CATALOG_RECEIPT_SCHEMA, status: "ok", foundationSha,
    listingId: listing.listingId, releaseId: listing.releaseId, worldId: listing.worldId,
    snapshotHash: listing.snapshotHash, sourceManifestHash: listing.sourceManifestHash,
    validatedAt: validate.now.toISOString(),
    package: {
      sha256: sha256(packageBytes), bytes: packageBytes.byteLength, worldPackageSha256: listing.packageRef.manifestSha256,
      collectionId: listing.packageRef.collectionId, manifestDigest: listing.packageRef.manifestDigest,
      validator: "tavonel.world-package.v1", verdict: "pass", kind: "catalog", signer: "tavonel", contentChecked: true,
      trustStoreFileSha256: trustFileSha256,
    },
    licenceSummary: { text: listing.licenceSummary, sha256: listing.licenceSummarySha256 },
    release: { payloadSha256: sha256(Buffer.from(payload)), file: files[0].path },
    signature: {
      keyId: built.signature.keyId, keyVersion: built.signature.keyVersion, scope: WORLD_RELEASE_SIGNATURE_SCOPE,
      signedPayloadSha256: built.signature.signedPayloadSha256, file: files[1].path,
    },
    licence: {
      licenceId: listing.licence.licenceId, termsSha256: listing.licence.termsSha256, termsUrl: listing.licence.termsUrl,
      redistribution: listing.licence.redistribution, permittedUse: listing.licence.permittedUse,
    },
    licenceAxes: listing.licenceAxes,
    rights: listing.rights.map((row) => ({ sourceRef: row.sourceRef, rightsClass: row.rightsClass, snapshotSha256: row.snapshotSha256, mediaType: row.mediaType })),
    clearance: listing.clearance,
    files: files.map((file) => ({ path: file.path, sha256: sha256(file.bytes), bytes: file.bytes.byteLength })),
  };
  return { ok: true, refusals: [], receipt, files, payload, listing };
}

// ---- CLI (file system only here) ----

function argValue(argv, name) {
  const hit = argv.find((value) => value.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : null;
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

/** Never replace a different file: a published release is historical evidence. Same bytes are a no-op (re-runs are free). */
export function writeOnce(path, bytes) {
  if (existsSync(path)) {
    if (sha256(readFileSync(path)) === sha256(bytes)) return "unchanged";
    throw new Error(`OUTPUT_EXISTS_DIFFERENT: ${path}`);
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
  return "written";
}

/** The release signature file already made by the key holder, offered as the one signature this run may use. */
export function signerFromSignature(signature) {
  return {
    keyId: signature.keyId, keyVersion: signature.keyVersion,
    publicKeySpkiDerBase64: signature.publicKeySpkiDerBase64, publicKeySpkiSha256: signature.publicKeySpkiSha256,
    signPayload(payload) {
      if (sha256(payload) !== signature.signedPayloadSha256) throw new Error("signature_is_for_a_different_payload");
      return signature;
    },
  };
}

export async function main(argv, { contentValidator } = {}) {
  const get = (name) => argValue(argv, name);
  const optionalJson = (name) => (get(name) ? readJson(resolve(get(name))) : null);
  const { validateCompiledWorldPackage } = contentValidator ? {} : await import("./compiled-world/validate.mjs");
  const trustPath = get("trust") ? resolve(get("trust")) : null;
  const trustBytes = trustPath ? readFileSync(trustPath) : null;
  const trust = trustBytes ? JSON.parse(trustBytes.toString("utf8")) : null;
  const signature = optionalJson("signature");
  const now = get("now") ? new Date(get("now")) : null;
  const packageBytes = get("package") ? readFileSync(resolve(get("package"))) : null;
  const result = buildCatalogRelease({
    candidate: optionalJson("candidate"), clearance: optionalJson("clearance"), packageBytes,
    validate: {
      now, trust, container: "archive",
      contentValidator: contentValidator ?? ((files) => { const checked = validateCompiledWorldPackage(files); return { ok: checked.ok, errors: checked.errors }; }),
    },
    signer: signature ? signerFromSignature(signature) : null, foundationSha: get("foundation-sha"),
    trustFileSha256: trustBytes ? sha256(trustBytes) : null,
  });
  const receiptDir = resolve(get("receipt-dir") ?? ".");
  if (get("emit-payload") && result.payload) writeFileSync(resolve(get("emit-payload")), result.payload);
  if (!result.ok) {
    // A refusal is a status note, not evidence of a release: it may be rewritten by the next run.
    mkdirSync(receiptDir, { recursive: true });
    writeFileSync(join(receiptDir, RECEIPT_REFUSED_NAME), stableJson(result.receipt));
    process.stderr.write(`refused: ${result.refusals.map((r) => r.code + (r.detail ? `(${r.detail})` : "")).join(", ")}\n`);
    return 2;
  }
  const publicDir = resolve(get("public-dir") ?? "public");
  // Every target is checked before the first is written, so a refusal leaves no half-published release.
  const targets = [...result.files.map((file) => [join(publicDir, file.path), file.bytes]), [join(receiptDir, RECEIPT_OK_NAME), Buffer.from(stableJson(result.receipt))]];
  for (const [path, bytes] of targets) if (existsSync(path) && sha256(readFileSync(path)) !== sha256(bytes)) throw new Error(`OUTPUT_EXISTS_DIFFERENT: ${path}`);
  for (const [path, bytes] of targets) writeOnce(path, bytes);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (error) => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
}
