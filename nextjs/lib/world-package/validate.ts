/*
  WO-CN-01 — `validateWorldPackage`: is this package intact, who signed it, and does it say only what the signer can back.

  Pure and offline: entries in, a result out. No file system, no network, no clock except the one passed in. The package is
  hostile input (T-8), so nothing is hashed, parsed or decoded until the names and sizes have passed `checkDescriptors`, and
  nothing in the World description is believed until its digest matches the signed inventory.

  Order, which is also the order of the spec (docs/world-package-v1.md section 7):
    1 names and sizes   2 the two envelope files   3 inventory digests   4 the World description's shape
    5 signature         6 the description's rules  7 bindings           8 the existing content validator

  The existing envelope (manifest/export-manifest.json, signatures/export-manifest.ed25519.json) is read exactly as
  tavonel-verify-export.mjs reads it, so everything this accepts is also accepted there.
*/
import { createHash } from "node:crypto";
import {
  verifyExportSignature, verifyExportSignatureWithTrustStore,
  type ExportSignature, type ExportTrustStore, type SignatureScope,
} from "../export-signing";
import type { WorldPackageFailureCode } from "./failure-codes";
import { checkManifestRules, parseWorldPackageManifest } from "./manifest";
import { checkDescriptors, isCount, pathProblem } from "./paths";
import {
  EXPORT_MANIFEST_PATH, EXPORT_MANIFEST_SCHEMA, EXPORT_SIGNATURE_PATH, LOCAL_DEVICE_SIGNATURE_SCOPE, PACKAGE_KINDS,
  SUPPORTED_ONTOLOGY_VERSIONS, TAVONEL_SIGNATURE_SCOPE, WORLD_PACKAGE_LIMITS as LIMITS, WORLD_PACKAGE_PATH,
  WORLD_PACKAGE_READER_VERSION,
} from "./types";
import type {
  EntryDescriptor, Failure, PackageEntry, PackageSummary, SignerClass, ValidateOptions, WorldPackageManifestV1,
  WorldPackageResult,
} from "./types";

const SHA256 = /^sha256:[a-f0-9]{64}$/;
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const CLOCK_SKEW_MS = 5 * 60_000;

function digest(bytes: Uint8Array) {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function instant(value: unknown): number | null {
  return typeof value === "string" && INSTANT.test(value) && new Date(value).toISOString() === value ? Date.parse(value) : null;
}

/** JSON the way the exporter writes it, and refused if it is anything else: one reading of the bytes, no duplicate keys. */
function readCanonicalJson(bytes: Uint8Array, path: string): { value: unknown } | { failure: Failure } {
  if (bytes.byteLength > LIMITS.maxManifestBytes) return { failure: { code: "MANIFEST_TOO_LARGE", path } };
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return { failure: { code: "FILE_NOT_PARSEABLE", path } };
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { failure: { code: "FILE_NOT_PARSEABLE", path } };
  }
  if (`${JSON.stringify(value, null, 2)}\n` !== text) return { failure: { code: "JSON_NOT_CANONICAL", path } };
  return { value };
}

type Signature = { failures: Failure[]; signer: SignerClass; verified: boolean; tavonel: boolean; devicePinned: boolean };

function verifySignature(manifestBytes: Uint8Array, receiptBytes: Uint8Array, options: ValidateOptions): Signature {
  const refuse = (code: WorldPackageFailureCode, detail?: string): Signature => ({
    failures: [{ code, path: EXPORT_SIGNATURE_PATH, ...(detail ? { detail } : {}) }],
    signer: "none", verified: false, tavonel: false, devicePinned: false,
  });
  const parsed = readCanonicalJson(receiptBytes, EXPORT_SIGNATURE_PATH);
  if ("failure" in parsed) return { ...refuse(parsed.failure.code), failures: [parsed.failure] };
  const receipt = parsed.value;
  if (!isObject(receipt)) return refuse("SIGNATURE_SCHEMA_UNSUPPORTED");
  // An old (v1) receipt signs the manifest bytes alone and carries no scope, key version or lifetime: refused, not mapped.
  if (receipt.schemaVersion === "tavonel.export_signature.v1") return refuse("SIGNATURE_DOWNGRADE");
  const textFields = ["signatureScope", "keyId", "publicKeySpkiDerBase64", "publicKeySpkiSha256", "signedPayloadSha256", "signatureBase64"];
  const issuedAt = instant(receipt.issuedAt);
  const expiresAt = instant(receipt.expiresAt);
  if (receipt.schemaVersion !== "tavonel.export_signature.v2" || receipt.algorithm !== "Ed25519"
    || textFields.some((field) => typeof receipt[field] !== "string") || !Number.isSafeInteger(receipt.keyVersion)
    || (receipt.keyVersion as number) < 1 || issuedAt === null || expiresAt === null || expiresAt <= issuedAt) {
    return refuse("SIGNATURE_SCHEMA_UNSUPPORTED");
  }
  const signature = receipt as unknown as Extract<ExportSignature, { schemaVersion: "tavonel.export_signature.v2" }>;
  // The downgrade attack: an old, valid receipt kept next to a manifest that has since changed.
  if (signature.signedPayloadSha256 !== digest(manifestBytes)) return refuse("SIGNATURE_PAYLOAD_MISMATCH");
  const now = options.now.getTime();
  if (issuedAt > now + CLOCK_SKEW_MS) return refuse("SIGNATURE_NOT_YET_VALID");
  if (now >= expiresAt) return refuse("SIGNATURE_EXPIRED");

  const scope: string = signature.signatureScope;
  if (scope === TAVONEL_SIGNATURE_SCOPE) {
    const trust = options.trust as ExportTrustStore | null;
    if (!trust) return refuse("TRUST_STORE_REQUIRED");
    const key = trust.keys.find((candidate) => candidate.keyId === signature.keyId && candidate.keyVersion === signature.keyVersion);
    if (!key || key.publicKeySpkiSha256 !== signature.publicKeySpkiSha256 || key.publicKeySpkiDerBase64 !== signature.publicKeySpkiDerBase64) {
      return refuse("SIGNATURE_KEY_UNKNOWN");
    }
    if (key.status === "revoked") return refuse("SIGNATURE_KEY_REVOKED");
    const notBefore = instant(key.notBefore);
    const keyExpires = instant(key.expiresAt);
    if (notBefore === null || keyExpires === null || issuedAt < notBefore || issuedAt >= keyExpires || expiresAt > keyExpires) {
      return refuse("SIGNATURE_INVALID", "outside the key's lifetime");
    }
    if (!verifyExportSignatureWithTrustStore(manifestBytes, signature, trust, options.now, TAVONEL_SIGNATURE_SCOPE)) {
      return refuse("SIGNATURE_INVALID");
    }
    return { failures: [], signer: "tavonel", verified: true, tavonel: true, devicePinned: false };
  }

  if (scope === LOCAL_DEVICE_SIGNATURE_SCOPE) {
    // A device key is the package's own: it proves the bytes are the bytes that key signed, and nothing about who the key is.
    const der = Buffer.from(signature.publicKeySpkiDerBase64, "base64");
    if (digest(der) !== signature.publicKeySpkiSha256 || der.toString("base64") !== signature.publicKeySpkiDerBase64) {
      return refuse("DEVICE_KEY_MISMATCH");
    }
    if (!verifyExportSignature(manifestBytes, signature, der, LOCAL_DEVICE_SIGNATURE_SCOPE as SignatureScope)) return refuse("SIGNATURE_INVALID");
    const pinned = options.trustedDeviceFingerprints?.includes(signature.publicKeySpkiSha256) ?? false;
    return { failures: [], signer: "local-device", verified: true, tavonel: false, devicePinned: pinned };
  }
  return refuse("SIGNATURE_SCOPE_UNSUPPORTED", scope);
}

function emptySummary(): PackageSummary {
  return {
    kind: null, trustLevelClaimed: null, signer: "none", signatureVerified: false, tavonelSigned: false, devicePinned: false,
    displayTrust: "LOCAL_UNVERIFIED", contentChecked: false, entries: 0, uncompressedBytes: 0, collectionId: null, worldId: null,
  };
}

export function validateWorldPackage(input: Iterable<PackageEntry>, options: ValidateOptions): WorldPackageResult {
  const errors: Failure[] = [];
  const warnings: Failure[] = [];
  const summary = emptySummary();
  const done = (): WorldPackageResult => ({ ok: errors.length === 0, errors, warnings, summary });

  const all = [...input];
  const trust = options.trust as { schemaVersion?: unknown; minimumSignatureVersion?: unknown } | null;
  // Numbers and shapes the later guards compare: a NaN passes every `>` and `<`, so what is not usable is refused first.
  const nowMs = options.now instanceof Date ? options.now.getTime() : Number.NaN;
  if (!Number.isFinite(nowMs) || typeof (options.readerVersion ?? WORLD_PACKAGE_READER_VERSION) !== "string"
    || !SEMVER.test(options.readerVersion ?? WORLD_PACKAGE_READER_VERSION)) {
    errors.push({ code: "OPTIONS_INVALID", detail: "now must be a valid date and readerVersion a semantic version" });
  }
  for (const entry of all) {
    if (!isObject(entry) || typeof entry.path !== "string" || !(entry.bytes instanceof Uint8Array)
      || (entry.kind !== undefined && !["file", "directory", "symlink"].includes(entry.kind))) {
      errors.push({ code: "ENTRY_INVALID", detail: "an entry has no path, no bytes or an unknown kind" });
    } else if ((entry.declaredSize !== undefined && !isCount(entry.declaredSize))
      || (entry.compressedSize !== undefined && !isCount(entry.compressedSize))) {
      errors.push({ code: "SIZE_INVALID", path: entry.path });
    }
  }
  if (options.archiveBytes !== undefined && !isCount(options.archiveBytes)) errors.push({ code: "SIZE_INVALID", detail: "archive size" });
  if (errors.length > 0) return done();
  const files = all.filter((entry) => (entry.kind ?? "file") === "file");
  summary.entries = files.length;
  summary.uncompressedBytes = files.reduce((sum, entry) => sum + entry.bytes.byteLength, 0);

  /*
    0. Nothing that gates a limit may be absent. An archive's ratio and size checks need the archive size and, per file, the
    compressed and declared sizes; a caller that leaves them out is refused rather than waved through. A trust store
    that is not the v2 shape is refused the same way (an absent minimumSignatureVersion must not read as "no minimum").
  */
  if (options.container !== "directory"
    && (options.archiveBytes === undefined || files.some((entry) => entry.compressedSize === undefined || entry.declaredSize === undefined))) {
    errors.push({ code: "CONTAINER_SIZES_MISSING", detail: "archive size, or a compressed or declared entry size, was not supplied" });
  }
  if (trust && (trust.schemaVersion !== "tavonel.export_trust.v2" || trust.minimumSignatureVersion !== 2)) {
    errors.push({ code: "TRUST_STORE_REQUIRED", detail: "the supplied trust store is not tavonel.export_trust.v2 with minimumSignatureVersion 2" });
  }
  if (errors.length > 0) return done();

  /* 1. Names and sizes: nothing below runs on a package that fails this. */
  const descriptors: EntryDescriptor[] = all.map((entry) => ({
    path: entry.path, kind: entry.kind ?? "file", uncompressedSize: entry.bytes.byteLength,
    ...(entry.compressedSize !== undefined ? { compressedSize: entry.compressedSize } : {}),
    ...(entry.encrypted ? { encrypted: true } : {}),
  }));
  errors.push(...checkDescriptors(descriptors, options.archiveBytes));
  for (const entry of all) {
    if (entry.declaredSize !== undefined && entry.declaredSize !== entry.bytes.byteLength) errors.push({ code: "ENTRY_SIZE_DISAGREES", path: entry.path });
  }
  if (errors.length > 0) return done();
  const byPath = new Map(files.map((entry) => [entry.path, entry.bytes]));

  /* 2. The two envelope files and the World description must exist. */
  const worldBytes = byPath.get(WORLD_PACKAGE_PATH);
  const exportBytes = byPath.get(EXPORT_MANIFEST_PATH);
  const receiptBytes = byPath.get(EXPORT_SIGNATURE_PATH);
  if (!worldBytes) errors.push({ code: "WORLD_MANIFEST_MISSING", path: WORLD_PACKAGE_PATH });
  if (!exportBytes) errors.push({ code: "EXPORT_MANIFEST_MISSING", path: EXPORT_MANIFEST_PATH });
  if (!worldBytes || !exportBytes) return done();

  /* 3. The signed inventory: every file present, sized, digested; nothing present that is not listed. */
  const envelope = readCanonicalJson(exportBytes, EXPORT_MANIFEST_PATH);
  if ("failure" in envelope) { errors.push(envelope.failure); return done(); }
  const exportManifest = envelope.value;
  if (!isObject(exportManifest) || exportManifest.schemaVersion !== EXPORT_MANIFEST_SCHEMA) {
    errors.push({ code: "EXPORT_MANIFEST_SCHEMA_UNSUPPORTED", path: EXPORT_MANIFEST_PATH });
    return done();
  }
  const inventory = exportManifest.files;
  if (!Array.isArray(inventory) || inventory.length === 0 || inventory.length > LIMITS.maxEntries - 2
    || typeof exportManifest.collectionId !== "string" || typeof exportManifest.manifestDigest !== "string") {
    errors.push({ code: "INVENTORY_INVALID", path: EXPORT_MANIFEST_PATH });
    return done();
  }
  const listed = new Map<string, string>();
  for (const item of inventory) {
    const path = isObject(item) ? item.path : undefined;
    if (!isObject(item) || typeof path !== "string" || pathProblem(path) !== null || listed.has(path)
      || !Number.isSafeInteger(item.sizeBytes)) {
      errors.push({ code: "INVENTORY_INVALID", path: typeof path === "string" ? path : EXPORT_MANIFEST_PATH });
      continue;
    }
    if (typeof item.sha256 !== "string" || !SHA256.test(item.sha256)) {
      errors.push({ code: "DIGEST_MISSING", path });
      continue;
    }
    listed.set(path, item.sha256);
    const bytes = byPath.get(path);
    if (!bytes) { errors.push({ code: "INVENTORY_FILE_MISSING", path }); continue; }
    if (bytes.byteLength !== item.sizeBytes) errors.push({ code: "SIZE_MISMATCH", path });
    else if (digest(bytes) !== item.sha256) errors.push({ code: "DIGEST_MISMATCH", path });
  }
  for (const path of byPath.keys()) {
    if (!listed.has(path) && path !== EXPORT_MANIFEST_PATH && path !== EXPORT_SIGNATURE_PATH) errors.push({ code: "EXTRA_FILE", path });
  }
  if (!listed.has(WORLD_PACKAGE_PATH)) errors.push({ code: "WORLD_MANIFEST_NOT_IN_INVENTORY", path: WORLD_PACKAGE_PATH });
  // The description is only believed once its bytes match what was signed.
  if (errors.length > 0) return done();

  /* 4. The World description's shape. */
  const described = readCanonicalJson(worldBytes, WORLD_PACKAGE_PATH);
  if ("failure" in described) { errors.push(described.failure); return done(); }
  const parsed = parseWorldPackageManifest(described.value);
  if (!parsed.manifest) { errors.push(...parsed.failures); return done(); }
  const manifest: WorldPackageManifestV1 = parsed.manifest;
  summary.kind = manifest.kind;
  summary.trustLevelClaimed = manifest.trust.level;
  summary.collectionId = manifest.collectionId;
  summary.worldId = manifest.worldId;

  /* 5. The signature. A local package may be unsigned; every other kind may not. */
  const signatureRequired = options.requireSignature ?? manifest.kind !== "local";
  let signer: Signature = { failures: [], signer: "none", verified: false, tavonel: false, devicePinned: false };
  if (receiptBytes) {
    signer = verifySignature(exportBytes, receiptBytes, options);
    errors.push(...signer.failures);
  } else if (signatureRequired) {
    errors.push({ code: "SIGNATURE_MISSING", path: EXPORT_SIGNATURE_PATH });
  }
  summary.signer = signer.signer;
  summary.signatureVerified = signer.verified;
  summary.tavonelSigned = signer.tavonel;
  summary.devicePinned = signer.devicePinned;

  /* 6. What the description says must be only what the signer can back. */
  errors.push(...checkManifestRules(manifest, {
    signer: signer.signer,
    tavonelSigned: signer.tavonel,
    exportLifecycle: typeof exportManifest.lifecycle === "string" ? exportManifest.lifecycle : null,
    readerVersion: options.readerVersion ?? WORLD_PACKAGE_READER_VERSION,
    supportedOntologies: options.supportedOntologies ?? SUPPORTED_ONTOLOGY_VERSIONS,
    acceptKinds: options.acceptKinds ?? PACKAGE_KINDS,
    now: options.now,
  }));

  /* 7. Bindings between the description and the signed envelope. */
  if (manifest.collectionId !== exportManifest.collectionId || manifest.manifestDigest !== exportManifest.manifestDigest) {
    errors.push({ code: "COLLECTION_BINDING_MISMATCH", path: WORLD_PACKAGE_PATH });
  }
  const evidence = manifest.evidenceIndex;
  const evidenceBytes = byPath.get(evidence.path);
  if (!evidenceBytes || listed.get(evidence.path) !== evidence.sha256) {
    errors.push({ code: "EVIDENCE_INDEX_MISMATCH", path: evidence.path, detail: "path not in the inventory or digest differs" });
  } else if (!evidence.path.endsWith(".jsonl")) {
    // A count that cannot be re-derived is not a count a reader can trust.
    errors.push({ code: "EVIDENCE_INDEX_MISMATCH", path: evidence.path, detail: "the evidence index must point at a .jsonl file" });
  } else {
    const lines = new TextDecoder().decode(evidenceBytes).split("\n").filter((line) => line.trim() !== "").length;
    if (lines !== evidence.count) errors.push({ code: "EVIDENCE_INDEX_MISMATCH", path: evidence.path, detail: `${lines} rows, index says ${evidence.count}` });
  }
  if (summary.entries > manifest.limits.entries || summary.uncompressedBytes > manifest.limits.uncompressedBytes) {
    errors.push({ code: "LIMITS_UNDERSTATED", path: WORLD_PACKAGE_PATH });
  }

  /* 8. The existing layout's own content check, only on bytes that have earned being parsed. */
  if (errors.length === 0 && options.contentValidator) {
    const text = new Map(files.map((entry) => [entry.path, new TextDecoder().decode(entry.bytes)] as const));
    const content = options.contentValidator(text);
    summary.contentChecked = content.ok;
    if (!content.ok) for (const error of content.errors) errors.push({ code: "CONTENT_INVALID", detail: `${error.code}${error.detail ? `: ${error.detail}` : ""}` });
  }

  if (errors.length === 0 && signer.tavonel) summary.displayTrust = manifest.trust.level;
  return done();
}
