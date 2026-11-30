/*
  WO-CN-01 — World Package v1: the types, the vocabularies and the limits.

  Normative text: docs/world-package-v1.md. Machine form of the manifest: manifest.v1.schema.json (a test keeps the two
  vocabularies identical). One type-only import (the failure codes); the bridge, the server and the importer all read this file.
*/
import type { WorldPackageFailureCode } from "./failure-codes";

export const WORLD_PACKAGE_SCHEMA = "tavonel.world-package.v1" as const;
export const WORLD_PACKAGE_PATH = "manifest/world-package.json" as const;
export const EXPORT_MANIFEST_PATH = "manifest/export-manifest.json" as const;
export const EXPORT_SIGNATURE_PATH = "signatures/export-manifest.ed25519.json" as const;
export const EXPORT_MANIFEST_SCHEMA = "tavonel.signed_export_manifest.v1" as const;

/** The version of the reader contract this module implements. A package's `compatibility.minReader` is compared with it. */
export const WORLD_PACKAGE_READER_VERSION = "1.0.0" as const;

/** The one ontology the compiler emits today (tavonel-verify-package.mjs SUPPORTED_BLUEPRINTS). */
export const SUPPORTED_ONTOLOGY_VERSIONS = ["generic-mixed-corpus@1.0.0"] as const;
export const CANONICAL_MODEL_SCHEMA = "akc.canonical-knowledge-model.v1" as const;

export const PACKAGE_KINDS = ["full", "catalog", "local"] as const;
export type PackageKind = (typeof PACKAGE_KINDS)[number];

export const ORIGIN_KINDS = ["tavonel-compiled", "local-compiled", "contributed"] as const;
export type OriginKind = (typeof ORIGIN_KINDS)[number];

export const TRUST_LEVELS = ["TAVONEL_COMPILED", "LOCAL_UNVERIFIED", "CONTRIBUTED_REVIEWED"] as const;
export type TrustLevel = (typeof TRUST_LEVELS)[number];

export const COMPILER_MODES = ["core-v2", "local-v0"] as const;
export type CompilerMode = (typeof COMPILER_MODES)[number];

export const LIFECYCLE_STATES = ["candidate", "active", "withdrawn"] as const;
export type LifecycleState = (typeof LIFECYCLE_STATES)[number];

export const GATE_STATUSES = ["passed", "failed", "not_run"] as const;
export const REDISTRIBUTION = ["none", "internal", "as-stated"] as const;
export const PERMITTED_USES = ["read", "search", "ask", "internal-copy", "derive", "training", "benchmark"] as const;
export const RIGHTS_PUBLICATION = ["cleared", "private"] as const;
export const UPDATE_POLICIES = ["pinned", "follow"] as const;

/** `tavonel.signed_export_manifest.v1` is the existing export scope; a TAVONEL signature. `local-device.v1` is never one. */
export const TAVONEL_SIGNATURE_SCOPE = "tavonel.signed_export_manifest.v1" as const;
export const LOCAL_DEVICE_SIGNATURE_SCOPE = "local-device.v1" as const;
export type SignerClass = "tavonel" | "local-device" | "none";

/**
  Engineering ceilings, not calibrated numbers. The first three are the ones tavonel-verify-export.mjs already enforces,
  so a package this module accepts is one the published verifier can also read. The ratio caps are new; real packages
  deflate at roughly 3x to 10x (lib/compiler-contract.test.ts), so 100x on a large entry is bomb territory.
*/
export const WORLD_PACKAGE_LIMITS = {
  maxArchiveBytes: 128 * 1024 * 1024,
  maxUncompressedBytes: 256 * 1024 * 1024,
  maxEntries: 2048,
  maxEntryBytes: 64 * 1024 * 1024,
  maxManifestBytes: 1024 * 1024,
  maxPathLength: 240,
  maxSegmentLength: 120,
  maxPathDepth: 12,
  /** The ratio checks apply only to entries and archives past this size; a tiny file can deflate to nothing honestly. */
  ratioFloorBytes: 1024 * 1024,
  maxEntryRatio: 100,
  maxArchiveRatio: 50,
  maxExtensionsBytes: 16 * 1024,
} as const;

/** Top-level names a package may contain (tavonel-verify-package.mjs PACKAGE_ROOTS; the v1 manifest sits in `manifest/`). */
export const PACKAGE_ROOTS = [
  "source", "canonical", "obsidian", "ontology", "graph", "rag", "provenance", "validation",
  "manifest", "signatures", "delivery", "README.md", "AGENTS.md",
] as const;

export type Sha256 = `sha256:${string}`;

export type WorldPackageLicence = {
  licenceId: string;
  termsUrl: string | null;
  /** Pinned terms: a licence block with no digest of its terms is not a licence, so this is never null. */
  termsSha256: Sha256;
  permittedUse: Array<(typeof PERMITTED_USES)[number]>;
  redistribution: (typeof REDISTRIBUTION)[number];
  noTrainingUse: boolean;
  attribution: string | null;
};

export type WorldPackageManifestV1 = {
  schema: typeof WORLD_PACKAGE_SCHEMA;
  kind: PackageKind;
  worldId: string;
  releaseId: string | null;
  snapshotHash: Sha256 | null;
  title: string;
  language: string[];
  createdAt: string;
  asOf: string | null;
  collectionId: string;
  manifestDigest: Sha256;
  ontology: { version: string; model: typeof CANONICAL_MODEL_SCHEMA };
  compatibility: { minReader: string; maxReaderMajor: number | null };
  compiler: { release: string; digest: Sha256 | null; mode: CompilerMode; ocr: string };
  provenance: {
    origin: OriginKind;
    workspaceRef: string | null;
    bridgeVersion: string | null;
    tools: Array<{ name: string; version: string }>;
    receipts: Array<{ kind: string; id: string; sha256: Sha256 }>;
  };
  trust: {
    level: TrustLevel;
    verified: boolean;
    gates: Array<{ name: string; status: (typeof GATE_STATUSES)[number]; calibrated: false }>;
  };
  lifecycle: { state: LifecycleState; supersedes: Sha256 | null };
  licence: WorldPackageLicence | null;
  rights: Array<{ sourceRef: string; rightsClass: string; snapshotSha256: Sha256; publication: (typeof RIGHTS_PUBLICATION)[number] }>;
  evidenceIndex: { path: string; sha256: Sha256; count: number; coordinates: "bbox1000-page1" };
  mounting: { mountable: boolean; readOnly: true; updatePolicy: (typeof UPDATE_POLICIES)[number]; exportable: boolean };
  limits: { entries: number; uncompressedBytes: number };
  extensions?: Record<string, unknown>;
};

/** One file of a package, as a reader sees it. `kind` and `compressedSize` come from the container (see zip.ts). */
export type PackageEntry = {
  path: string;
  bytes: Uint8Array;
  compressedSize?: number;
  /** What the container's directory said this entry expands to; a different length after inflating is a refusal. */
  declaredSize?: number;
  kind?: "file" | "directory" | "symlink";
  encrypted?: boolean;
};

/** What a container reader knows before it inflates anything. Cheap to check first. */
export type EntryDescriptor = {
  path: string;
  kind: "file" | "directory" | "symlink";
  uncompressedSize: number;
  compressedSize?: number;
  encrypted?: boolean;
};

export type TrustKey = {
  keyId: string;
  keyVersion: number;
  algorithm: "Ed25519";
  status: "active" | "retired" | "revoked";
  notBefore: string;
  expiresAt: string;
  publicKeySpkiDerBase64: string;
  publicKeySpkiSha256: string;
};

/** The shape GET /api/export/trust serves when a lifecycle store is configured (`tavonel.export_trust.v2`). */
export type TrustStore = {
  schemaVersion: "tavonel.export_trust.v2";
  minimumSignatureVersion: 2;
  activeKeyId: string;
  keys: TrustKey[];
};

export type ContentValidator = (files: ReadonlyMap<string, string>) => {
  ok: boolean;
  errors: ReadonlyArray<{ code: string; detail?: string }>;
};

export type ValidateOptions = {
  /** Injected so a check is repeatable and a test can hold the clock. */
  now: Date;
  /** TAVONEL's published keys. Without it, no TAVONEL signature can be accepted. */
  trust: TrustStore | null;
  /** Fingerprints (`sha256:...`) of device keys the person pinned themselves. A pinned key is reported as pinned, never as TAVONEL. */
  trustedDeviceFingerprints?: readonly string[];
  readerVersion?: string;
  supportedOntologies?: readonly string[];
  /** Default true except for a `local` package. */
  requireSignature?: boolean;
  /** Restrict what the caller will accept, e.g. an importer that only takes `local`. */
  acceptKinds?: readonly PackageKind[];
  /**
    Where the entries came from. `archive` (anything but `directory`, so a caller that forgets is fail-closed) requires
    `archiveBytes` and, on every file entry, `compressedSize` and `declaredSize`: the ratio and size checks never skip because
    a number was left out. `directory` is for entries read from a folder, where nothing was compressed.
  */
  container: "archive" | "directory";
  /** The size of the archive file; required when `container` is `archive`. */
  archiveBytes?: number;
  /** The content check of the existing layout, normally `validateCompiledWorldPackage` from tavonel-verify-package.mjs. */
  contentValidator?: ContentValidator;
};

export type Failure = { code: WorldPackageFailureCode; path?: string; detail?: string };

export type PackageSummary = {
  kind: PackageKind | null;
  trustLevelClaimed: TrustLevel | null;
  /** What the signature supports, regardless of what the manifest claims. */
  signer: SignerClass;
  signatureVerified: boolean;
  /** True only for a signature under a TAVONEL key in the supplied trust store. */
  tavonelSigned: boolean;
  /** A local-device key the person pinned. Self-signed otherwise. */
  devicePinned: boolean;
  /** The label a UI may show. `LOCAL_UNVERIFIED` unless the signature backs a stronger claim. */
  displayTrust: TrustLevel;
  /** True only when a `contentValidator` ran and passed. Absent validator = the layout's content was not checked, and this says so. */
  contentChecked: boolean;
  entries: number;
  uncompressedBytes: number;
  collectionId: string | null;
  worldId: string | null;
};

export type WorldPackageResult = {
  ok: boolean;
  errors: Failure[];
  warnings: Failure[];
  summary: PackageSummary;
};
