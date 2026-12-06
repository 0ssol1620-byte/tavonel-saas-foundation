/*
  WO-CN-01 — deterministic World Package fixtures, built the way a producer would build them.

  TEST ONLY. The two Ed25519 keys here come from fixed public seeds so the goldens do not move; they are not secrets and sign
  nothing that exists. The content is a tiny synthetic corpus ("example"); no customer data, no real filing, no real licence
  review. A fixture says what the format can express, not that any of it is cleared.
*/
import { createHash, createPrivateKey, createPublicKey } from "node:crypto";
import { createExportSigner, type ExportSignature, type SignatureScope } from "../../export-signing";
import {
  EXPORT_MANIFEST_PATH, EXPORT_SIGNATURE_PATH, LOCAL_DEVICE_SIGNATURE_SCOPE, TAVONEL_SIGNATURE_SCOPE, WORLD_PACKAGE_PATH,
} from "../types";
import type { PackageEntry, PackageKind, TrustStore, ValidateOptions, WorldPackageManifestV1 } from "../types";

export const FIXTURE_NOW = new Date("2026-11-30T12:00:00.000Z");
export const FIXTURE_COLLECTION_ID = `collection-${"a1".repeat(16)}`;
export const FIXTURE_MANIFEST_DIGEST = `sha256:${"b2".repeat(32)}`;

// PKCS#8 prefix for an Ed25519 private key, then the 32-byte seed.
const PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
function keyFromSeed(seedHex: string) {
  const der = Buffer.concat([PKCS8_PREFIX, Buffer.from(seedHex, "hex")]);
  const spki = createPublicKey(createPrivateKey({ key: der, format: "der", type: "pkcs8" })).export({ format: "der", type: "spki" });
  return { pkcs8Base64: der.toString("base64"), spki };
}
export const TAVONEL_TEST_KEY = keyFromSeed("11".repeat(32));
export const OTHER_TEST_KEY = keyFromSeed("22".repeat(32));
export const DEVICE_TEST_KEY = keyFromSeed("33".repeat(32));

const KEY_NOT_BEFORE = "2026-01-01T00:00:00.000Z";
const KEY_EXPIRES = "2027-06-01T00:00:00.000Z";
const SIGNED_AT = "2026-11-29T00:00:01.000Z";
const SIGNATURE_EXPIRES = "2027-05-01T00:00:00.000Z";

const sha256 = (value: string | Uint8Array): `sha256:${string}` => `sha256:${createHash("sha256").update(value).digest("hex")}`;
const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
const bytes = (text: string) => new TextEncoder().encode(text);

export function trustStoreFor(key = TAVONEL_TEST_KEY, keyId = "fixture-tavonel-2026", status: "active" | "retired" | "revoked" = "active"): TrustStore {
  return {
    schemaVersion: "tavonel.export_trust.v2",
    minimumSignatureVersion: 2,
    activeKeyId: keyId,
    keys: [{
      keyId, keyVersion: 1, algorithm: "Ed25519", status, notBefore: KEY_NOT_BEFORE, expiresAt: KEY_EXPIRES,
      publicKeySpkiDerBase64: key.spki.toString("base64"), publicKeySpkiSha256: sha256(key.spki),
    }],
  };
}

export const CHUNKS_JSONL = [
  { chunkId: "chunk-1", evidenceId: `evidence-${"c3".repeat(16)}`, pageNumber1: 1, bbox1000: [80, 120, 920, 320], text: "Example paragraph one." },
  { chunkId: "chunk-2", evidenceId: `evidence-${"c4".repeat(16)}`, pageNumber1: 2, bbox1000: [80, 120, 920, 320], text: "Example paragraph two." },
  { chunkId: "chunk-3", evidenceId: `evidence-${"c5".repeat(16)}`, pageNumber1: 2, bbox1000: [80, 400, 920, 700], text: "Example paragraph three." },
].map((row) => JSON.stringify(row)).join("\n") + "\n";

/** The manifest a producer writes for each kind. Digests that depend on the files are filled by `buildTestPackage`. */
export function manifestTemplate(kind: PackageKind, evidenceSha256: `sha256:${string}`): WorldPackageManifestV1 {
  const common = {
    schema: "tavonel.world-package.v1" as const,
    worldId: `example-${kind}-world`,
    title: `Example ${kind} World`,
    language: ["en"],
    createdAt: "2026-11-29T00:00:00.000Z",
    asOf: "2026-11-01T00:00:00.000Z",
    collectionId: FIXTURE_COLLECTION_ID,
    manifestDigest: FIXTURE_MANIFEST_DIGEST as `sha256:${string}`,
    ontology: { version: "generic-mixed-corpus@1.0.0", model: "akc.canonical-knowledge-model.v1" as const },
    compatibility: { minReader: "1.0.0", maxReaderMajor: null },
    evidenceIndex: { path: "rag/chunks.jsonl", sha256: evidenceSha256, count: 3, coordinates: "bbox1000-page1" as const },
    limits: { entries: 64, uncompressedBytes: 16 * 1024 * 1024 },
  };
  if (kind === "local") {
    return {
      ...common,
      kind: "local", releaseId: null, snapshotHash: null,
      compiler: { release: "local-v0.1", digest: null, mode: "local-v0", ocr: "none" },
      provenance: { origin: "local-compiled", workspaceRef: null, bridgeVersion: "0.1.0",
        tools: [{ name: "tavonel-bridge", version: "0.1.0" }, { name: "native-parsers", version: "0.1.0" }], receipts: [] },
      trust: { level: "LOCAL_UNVERIFIED", verified: false, gates: [] },
      lifecycle: { state: "candidate", supersedes: null },
      licence: null, rights: [],
      mounting: { mountable: false, readOnly: true, updatePolicy: "pinned", exportable: false },
    };
  }
  const tavonel = {
    ...common,
    compiler: { release: "core-v2-2026.11", digest: sha256("example-core-v2-release"), mode: "core-v2" as const, ocr: "cloud-gpu" },
    provenance: { origin: "tavonel-compiled" as const, workspaceRef: "ws-example-0001", bridgeVersion: null, tools: [],
      receipts: [{ kind: "compile", id: "compile-example-0001", sha256: sha256("example-compile-receipt") }] },
    trust: { level: "TAVONEL_COMPILED" as const, verified: true, gates: [{ name: "schema-valid", status: "passed" as const, calibrated: false as const }] },
  };
  if (kind === "full") {
    return {
      ...tavonel,
      kind: "full", releaseId: null, snapshotHash: null,
      lifecycle: { state: "candidate", supersedes: null },
      licence: null, rights: [],
      mounting: { mountable: false, readOnly: true, updatePolicy: "pinned", exportable: false },
    };
  }
  return {
    ...tavonel,
    kind: "catalog", releaseId: "example-release-1", snapshotHash: sha256("example-snapshot"),
    lifecycle: { state: "active", supersedes: null },
    licence: {
      licenceId: "example-licence-1", termsUrl: "https://example.test/terms/example-licence-1", termsSha256: sha256("example-terms"),
      permittedUse: ["read", "search", "ask", "internal-copy"], redistribution: "internal", noTrainingUse: true,
      attribution: "Example publisher",
    },
    rights: [{ sourceRef: "source-example-0001", rightsClass: "example-class", snapshotSha256: sha256("example-rights"), publication: "cleared" }],
    mounting: { mountable: true, readOnly: true, updatePolicy: "pinned", exportable: false },
  };
}

export type BuildOptions = {
  kind?: PackageKind;
  /** Who signs. Defaults: full and catalog by the TAVONEL test key, local by the device test key. */
  signWith?: "tavonel" | "other" | "device" | "none";
  signatureScope?: string;
  mutateManifest?: (manifest: Record<string, any>) => void; // eslint-disable-line @typescript-eslint/no-explicit-any
  mutateEnvelope?: (envelope: Record<string, any>) => void; // eslint-disable-line @typescript-eslint/no-explicit-any
  mutateFiles?: (files: Map<string, string>) => void;
  /** Rewrites the canonical text of world-package.json before it is inventoried and signed (a non-canonical, signed file). */
  worldText?: (canonical: string) => string;
  mutateReceipt?: (receipt: Record<string, any>) => void; // eslint-disable-line @typescript-eslint/no-explicit-any
  exportLifecycle?: string;
  keyId?: string;
};

export type BuiltPackage = {
  entries: PackageEntry[];
  options: ValidateOptions;
  manifest: WorldPackageManifestV1;
};

function signerFor(who: "tavonel" | "other" | "device", scope: string, keyId?: string) {
  const key = who === "device" ? DEVICE_TEST_KEY : who === "other" ? OTHER_TEST_KEY : TAVONEL_TEST_KEY;
  const id = keyId ?? (who === "device" ? "device-fixture-0001" : "fixture-tavonel-2026");
  const signer = createExportSigner({
    keyId: id, keyVersion: 1, privateKeyPkcs8DerBase64: key.pkcs8Base64, notBefore: KEY_NOT_BEFORE, expiresAt: SIGNATURE_EXPIRES,
    issuedAt: SIGNED_AT, signatureScope: scope as SignatureScope,
  });
  if (!signer) throw new Error("fixture signer refused its own key");
  return signer;
}

export function buildTestPackage(build: BuildOptions = {}): BuiltPackage {
  const kind = build.kind ?? "full";
  const files = new Map<string, string>([
    ["source/collection-files.json", json([{ documentId: "document-example", name: "example.txt" }])],
    ["rag/chunks.jsonl", CHUNKS_JSONL],
    ["README.md", "# Example World\n"],
  ]);
  build.mutateFiles?.(files);

  const manifest = manifestTemplate(kind, sha256(files.get("rag/chunks.jsonl") ?? ""));
  build.mutateManifest?.(manifest as unknown as Record<string, unknown>);
  files.set(WORLD_PACKAGE_PATH, build.worldText ? build.worldText(json(manifest)) : json(manifest));

  const inventory = [...files].map(([path, text]) => ({
    path, mediaType: path.endsWith(".json") ? "application/json" : "text/plain; charset=utf-8",
    sizeBytes: bytes(text).byteLength, sha256: sha256(text),
  })).sort((left, right) => left.path.localeCompare(right.path));
  const envelope: Record<string, unknown> = {
    schemaVersion: "tavonel.signed_export_manifest.v1",
    collectionId: FIXTURE_COLLECTION_ID,
    manifestDigest: FIXTURE_MANIFEST_DIGEST,
    lifecycle: build.exportLifecycle ?? (manifest.lifecycle.state === "active" ? "active" : "candidate"),
    candidatePromotion: false,
    core: { runtime: kind === "local" ? "local-v0" : "tavonel-foundation-core-deterministic-v1", requestId: "example-request", outputSha256: FIXTURE_MANIFEST_DIGEST },
    formats: ["application/json", "application/x-ndjson", "text/plain"],
    files: inventory,
  };
  build.mutateEnvelope?.(envelope);
  const envelopeText = json(envelope);

  const entries: PackageEntry[] = [...files].map(([path, text]) => ({ path, bytes: bytes(text) }));
  entries.push({ path: EXPORT_MANIFEST_PATH, bytes: bytes(envelopeText) });

  const who = build.signWith ?? (kind === "local" ? "device" : "tavonel");
  if (who !== "none") {
    const scope = build.signatureScope ?? (who === "device" ? LOCAL_DEVICE_SIGNATURE_SCOPE : TAVONEL_SIGNATURE_SCOPE);
    const receipt = signerFor(who, scope, build.keyId).signPayload(bytes(envelopeText)) as ExportSignature & Record<string, unknown>;
    const mutable = { ...receipt } as Record<string, unknown>;
    build.mutateReceipt?.(mutable);
    entries.push({ path: EXPORT_SIGNATURE_PATH, bytes: bytes(json(mutable)) });
  }
  return { entries, manifest, options: { now: FIXTURE_NOW, trust: trustStoreFor(), container: "directory" } };
}

export function replaceEntry(entries: readonly PackageEntry[], path: string, next: Uint8Array | string | null): PackageEntry[] {
  const rest = entries.filter((entry) => entry.path !== path);
  return next === null ? rest : [...rest, { path, bytes: typeof next === "string" ? bytes(next) : next }];
}

export function entryText(entries: readonly PackageEntry[], path: string) {
  const entry = entries.find((candidate) => candidate.path === path);
  if (!entry) throw new Error(`fixture has no ${path}`);
  return new TextDecoder().decode(entry.bytes);
}

export { json as canonicalJsonText, bytes as textBytes, sha256 as fixtureSha256 };
