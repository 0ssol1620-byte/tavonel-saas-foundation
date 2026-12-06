/*
  WO-CN-01 — `manifest/world-package.json`: the shape check and the cross-field rules.

  Two functions, both pure:
    parseWorldPackageManifest  strict shape: every field, every pattern, unknown fields refused (only `extensions` is open).
    checkManifestRules         what the fields must agree on, given the facts the validator learned from the signature.

  The hand-written shape check is the reference; manifest.v1.schema.json is the same contract for other languages, and
  a test keeps the vocabularies identical. No dependency: a reader that needs `pnpm install` is not a reader.
*/
import { pathProblem } from "./paths";
import {
  COMPILER_MODES, GATE_STATUSES, LIFECYCLE_STATES, ORIGIN_KINDS, PACKAGE_KINDS, PERMITTED_USES, REDISTRIBUTION,
  RIGHTS_PUBLICATION, TRUST_LEVELS, UPDATE_POLICIES, WORLD_PACKAGE_LIMITS as LIMITS, WORLD_PACKAGE_SCHEMA,
  CANONICAL_MODEL_SCHEMA,
} from "./types";
import type { Failure, SignerClass, WorldPackageManifestV1 } from "./types";

const SHA256 = /^sha256:[a-f0-9]{64}$/;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const WORLD_ID = /^[a-z0-9][a-z0-9._-]{2,80}$/;
const COLLECTION_ID = /^[a-z-]+-[a-f0-9]{32}$/;
const LANGUAGE = /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,3}$/;
const ONTOLOGY_VERSION = /^[a-z0-9-]{3,60}@\d+\.\d+\.\d+$/;
const OCR = /^(?:none|cloud-gpu|local-cpu:[A-Za-z0-9._-]{1,60}@[A-Za-z0-9._+-]{1,40})$/;
const OPAQUE_REF = /^[A-Za-z0-9._:/-]{1,120}$/;
const TOOL_NAME = /^[A-Za-z0-9._-]{1,60}$/;
const TOOL_VERSION = /^[A-Za-z0-9._+-]{1,40}$/;
const LABEL = /^[a-z0-9._-]{1,60}$/;
const LICENCE_ID = /^[A-Za-z0-9.+:@_-]{2,80}$/;
const HTTPS_URL = /^https:\/\/[^\s\u0000-\u001f]{3,490}$/;
const EXTENSION_KEY = /^x-[a-z0-9.-]{1,60}$/;
// Visible text a person will read: no control characters, no bidi overrides, no zero-width.
const INVISIBLE = /[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩﻿]/;

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isInstant(value: unknown): value is string {
  return typeof value === "string" && INSTANT.test(value) && new Date(value).toISOString() === value;
}

class Reader {
  readonly failures: Failure[] = [];

  fail(code: "FIELD_MISSING" | "FIELD_INVALID" | "UNKNOWN_FIELD" | "EXTENSIONS_INVALID", path: string, detail?: string) {
    this.failures.push({ code, path, ...(detail ? { detail } : {}) });
  }

  object(value: unknown, path: string, required: readonly string[], optional: readonly string[] = []): Json | null {
    if (!isObject(value)) {
      this.fail(value === undefined ? "FIELD_MISSING" : "FIELD_INVALID", path, "expected an object");
      return null;
    }
    const known = new Set([...required, ...optional]);
    for (const key of Object.keys(value)) if (!known.has(key)) this.fail("UNKNOWN_FIELD", `${path}.${key}`);
    for (const key of required) if (!(key in value)) this.fail("FIELD_MISSING", `${path}.${key}`);
    return value;
  }

  text(value: unknown, path: string, max: number, pattern?: RegExp): boolean {
    const ok = typeof value === "string" && value.length >= 1 && value.length <= max && !INVISIBLE.test(value)
      && (!pattern || pattern.test(value));
    if (!ok) this.fail("FIELD_INVALID", path);
    return ok;
  }

  nullableText(value: unknown, path: string, max: number, pattern?: RegExp) {
    if (value !== null) this.text(value, path, max, pattern);
  }

  oneOf(value: unknown, path: string, allowed: readonly string[]) {
    if (typeof value !== "string" || !allowed.includes(value)) this.fail("FIELD_INVALID", path, `one of ${allowed.join(", ")}`);
  }

  int(value: unknown, path: string, min: number, max: number) {
    if (!Number.isSafeInteger(value) || (value as number) < min || (value as number) > max) this.fail("FIELD_INVALID", path);
  }

  array(value: unknown, path: string, max: number, min = 0): unknown[] {
    if (!Array.isArray(value) || value.length < min || value.length > max) {
      this.fail("FIELD_INVALID", path, `an array of ${min} to ${max}`);
      return [];
    }
    return value;
  }
}

const TOP_REQUIRED = [
  "schema", "kind", "worldId", "releaseId", "snapshotHash", "title", "language", "createdAt", "asOf", "collectionId",
  "manifestDigest", "ontology", "compatibility", "compiler", "provenance", "trust", "lifecycle", "licence", "rights",
  "evidenceIndex", "mounting", "limits",
] as const;

/** The strict shape check. Returns the typed manifest only when there is not a single failure. */
export function parseWorldPackageManifest(value: unknown): { manifest: WorldPackageManifestV1 | null; failures: Failure[] } {
  const r = new Reader();
  const top = r.object(value, "$", TOP_REQUIRED, ["extensions"]);
  if (!top) return { manifest: null, failures: r.failures };

  if (top.schema !== WORLD_PACKAGE_SCHEMA) {
    return { manifest: null, failures: [{ code: "SCHEMA_UNSUPPORTED", path: "$.schema", detail: String(top.schema) }] };
  }
  r.oneOf(top.kind, "$.kind", PACKAGE_KINDS);
  r.text(top.worldId, "$.worldId", 81, WORLD_ID);
  r.nullableText(top.releaseId, "$.releaseId", 81, WORLD_ID);
  if (top.snapshotHash !== null) r.text(top.snapshotHash, "$.snapshotHash", 71, SHA256);
  r.text(top.title, "$.title", 200);
  for (const [index, language] of r.array(top.language, "$.language", 8, 1).entries()) r.text(language, `$.language[${index}]`, 20, LANGUAGE);
  if (!isInstant(top.createdAt)) r.fail("FIELD_INVALID", "$.createdAt", "a canonical UTC instant");
  if (top.asOf !== null && !isInstant(top.asOf)) r.fail("FIELD_INVALID", "$.asOf", "a canonical UTC instant or null");
  r.text(top.collectionId, "$.collectionId", 120, COLLECTION_ID);
  r.text(top.manifestDigest, "$.manifestDigest", 71, SHA256);

  const ontology = r.object(top.ontology, "$.ontology", ["version", "model"]);
  if (ontology) {
    r.text(ontology.version, "$.ontology.version", 80, ONTOLOGY_VERSION);
    if (ontology.model !== CANONICAL_MODEL_SCHEMA) r.fail("FIELD_INVALID", "$.ontology.model", CANONICAL_MODEL_SCHEMA);
  }
  const compatibility = r.object(top.compatibility, "$.compatibility", ["minReader", "maxReaderMajor"]);
  if (compatibility) {
    r.text(compatibility.minReader, "$.compatibility.minReader", 20, SEMVER);
    if (compatibility.maxReaderMajor !== null) r.int(compatibility.maxReaderMajor, "$.compatibility.maxReaderMajor", 1, 1000);
  }
  const compiler = r.object(top.compiler, "$.compiler", ["release", "digest", "mode", "ocr"]);
  if (compiler) {
    r.text(compiler.release, "$.compiler.release", 40, TOOL_VERSION);
    if (compiler.digest !== null) r.text(compiler.digest, "$.compiler.digest", 71, SHA256);
    r.oneOf(compiler.mode, "$.compiler.mode", COMPILER_MODES);
    r.text(compiler.ocr, "$.compiler.ocr", 120, OCR);
  }
  const provenance = r.object(top.provenance, "$.provenance", ["origin", "workspaceRef", "bridgeVersion", "tools", "receipts"]);
  if (provenance) {
    r.oneOf(provenance.origin, "$.provenance.origin", ORIGIN_KINDS);
    r.nullableText(provenance.workspaceRef, "$.provenance.workspaceRef", 80, /^[A-Za-z0-9._:-]{4,80}$/);
    r.nullableText(provenance.bridgeVersion, "$.provenance.bridgeVersion", 40, TOOL_VERSION);
    r.array(provenance.tools, "$.provenance.tools", 32).forEach((tool, index) => {
      const item = r.object(tool, `$.provenance.tools[${index}]`, ["name", "version"]);
      if (item) { r.text(item.name, `$.provenance.tools[${index}].name`, 60, TOOL_NAME); r.text(item.version, `$.provenance.tools[${index}].version`, 40, TOOL_VERSION); }
    });
    r.array(provenance.receipts, "$.provenance.receipts", 64).forEach((receipt, index) => {
      const item = r.object(receipt, `$.provenance.receipts[${index}]`, ["kind", "id", "sha256"]);
      if (item) {
        r.text(item.kind, `$.provenance.receipts[${index}].kind`, 40, LABEL);
        r.text(item.id, `$.provenance.receipts[${index}].id`, 120, OPAQUE_REF);
        r.text(item.sha256, `$.provenance.receipts[${index}].sha256`, 71, SHA256);
      }
    });
  }
  const trust = r.object(top.trust, "$.trust", ["level", "verified", "gates"]);
  if (trust) {
    r.oneOf(trust.level, "$.trust.level", TRUST_LEVELS);
    if (typeof trust.verified !== "boolean") r.fail("FIELD_INVALID", "$.trust.verified", "a boolean");
    r.array(trust.gates, "$.trust.gates", 64).forEach((gate, index) => {
      const item = r.object(gate, `$.trust.gates[${index}]`, ["name", "status", "calibrated"]);
      if (item) {
        r.text(item.name, `$.trust.gates[${index}].name`, 60, LABEL);
        r.oneOf(item.status, `$.trust.gates[${index}].status`, GATE_STATUSES);
        // No threshold in this repository is calibrated (CLAUDE.md); a package cannot say otherwise until a corpus is named.
        if (item.calibrated !== false) r.fail("FIELD_INVALID", `$.trust.gates[${index}].calibrated`, "false");
      }
    });
  }
  const lifecycle = r.object(top.lifecycle, "$.lifecycle", ["state", "supersedes"]);
  if (lifecycle) {
    r.oneOf(lifecycle.state, "$.lifecycle.state", LIFECYCLE_STATES);
    if (lifecycle.supersedes !== null) r.text(lifecycle.supersedes, "$.lifecycle.supersedes", 71, SHA256);
  }
  if (top.licence !== null) {
    const licence = r.object(top.licence, "$.licence",
      ["licenceId", "termsUrl", "termsSha256", "permittedUse", "redistribution", "noTrainingUse", "attribution"]);
    if (licence) {
      r.text(licence.licenceId, "$.licence.licenceId", 80, LICENCE_ID);
      r.nullableText(licence.termsUrl, "$.licence.termsUrl", 500, HTTPS_URL);
      // Pinned terms are what make the block a licence: no digest, no licence.
      r.text(licence.termsSha256, "$.licence.termsSha256", 71, SHA256);
      for (const [index, use] of r.array(licence.permittedUse, "$.licence.permittedUse", PERMITTED_USES.length, 1).entries()) {
        r.oneOf(use, `$.licence.permittedUse[${index}]`, PERMITTED_USES);
      }
      r.oneOf(licence.redistribution, "$.licence.redistribution", REDISTRIBUTION);
      if (typeof licence.noTrainingUse !== "boolean") r.fail("FIELD_INVALID", "$.licence.noTrainingUse", "a boolean");
      r.nullableText(licence.attribution, "$.licence.attribution", 500);
    }
  }
  r.array(top.rights, "$.rights", 2048).forEach((entry, index) => {
    const item = r.object(entry, `$.rights[${index}]`, ["sourceRef", "rightsClass", "snapshotSha256", "publication"]);
    if (item) {
      r.text(item.sourceRef, `$.rights[${index}].sourceRef`, 120, OPAQUE_REF);
      r.text(item.rightsClass, `$.rights[${index}].rightsClass`, 40, /^[a-z0-9_-]{1,40}$/);
      r.text(item.snapshotSha256, `$.rights[${index}].snapshotSha256`, 71, SHA256);
      r.oneOf(item.publication, `$.rights[${index}].publication`, RIGHTS_PUBLICATION);
    }
  });
  const evidence = r.object(top.evidenceIndex, "$.evidenceIndex", ["path", "sha256", "count", "coordinates"]);
  if (evidence) {
    if (typeof evidence.path !== "string" || pathProblem(evidence.path) !== null) r.fail("FIELD_INVALID", "$.evidenceIndex.path", "a safe package path");
    r.text(evidence.sha256, "$.evidenceIndex.sha256", 71, SHA256);
    r.int(evidence.count, "$.evidenceIndex.count", 0, 100_000_000);
    if (evidence.coordinates !== "bbox1000-page1") r.fail("FIELD_INVALID", "$.evidenceIndex.coordinates", "bbox1000-page1");
  }
  const mounting = r.object(top.mounting, "$.mounting", ["mountable", "readOnly", "updatePolicy", "exportable"]);
  if (mounting) {
    if (typeof mounting.mountable !== "boolean") r.fail("FIELD_INVALID", "$.mounting.mountable", "a boolean");
    if (mounting.readOnly !== true) r.fail("FIELD_INVALID", "$.mounting.readOnly", "true: a mount never writes");
    r.oneOf(mounting.updatePolicy, "$.mounting.updatePolicy", UPDATE_POLICIES);
    if (typeof mounting.exportable !== "boolean") r.fail("FIELD_INVALID", "$.mounting.exportable", "a boolean");
  }
  const limits = r.object(top.limits, "$.limits", ["entries", "uncompressedBytes"]);
  if (limits) {
    r.int(limits.entries, "$.limits.entries", 1, 1_000_000);
    r.int(limits.uncompressedBytes, "$.limits.uncompressedBytes", 1, Number.MAX_SAFE_INTEGER);
  }
  if ("extensions" in top) {
    const extensions = top.extensions;
    if (!isObject(extensions) || Object.keys(extensions).some((key) => !EXTENSION_KEY.test(key))
      || JSON.stringify(extensions).length > LIMITS.maxExtensionsBytes) {
      r.fail("EXTENSIONS_INVALID", "$.extensions", "keys start with x- and the whole object stays under 16 KiB");
    }
  }
  return r.failures.length === 0
    ? { manifest: value as WorldPackageManifestV1, failures: [] }
    : { manifest: null, failures: r.failures };
}

/** What the validator learned from outside the manifest: the signature, the signed envelope, the reader. */
export type ManifestFacts = {
  signer: SignerClass;
  tavonelSigned: boolean;
  exportLifecycle: string | null;
  readerVersion: string;
  supportedOntologies: readonly string[];
  acceptKinds: readonly string[];
  now: Date;
};

function compareSemver(left: string, right: string) {
  const a = left.split(".").map(Number);
  const b = right.split(".").map(Number);
  for (let index = 0; index < 3; index += 1) if ((a[index] ?? 0) !== (b[index] ?? 0)) return (a[index] ?? 0) - (b[index] ?? 0);
  return 0;
}

export function checkManifestRules(manifest: WorldPackageManifestV1, facts: ManifestFacts): Failure[] {
  const failures: Failure[] = [];
  const add = (code: Failure["code"], detail: string, path?: string) => failures.push({ code, detail, ...(path ? { path } : {}) });
  const { kind, trust, compiler, provenance, lifecycle, licence, mounting } = manifest;

  if (!facts.acceptKinds.includes(kind)) add("KIND_NOT_ACCEPTED", kind, "$.kind");

  // Kind, origin, builder and trust label have to tell one story.
  if (kind === "local" && (provenance.origin !== "local-compiled" || compiler.mode !== "local-v0" || trust.level !== "LOCAL_UNVERIFIED")) {
    add("KIND_ORIGIN_MISMATCH", "a local World is local-compiled by local-v0 and LOCAL_UNVERIFIED", "$.kind");
  }
  if (kind !== "local" && (provenance.origin === "local-compiled" || trust.level === "LOCAL_UNVERIFIED")) {
    add("KIND_ORIGIN_MISMATCH", `a ${kind} World is not locally compiled or unverified`, "$.kind");
  }
  if (trust.level === "TAVONEL_COMPILED" && (compiler.mode !== "core-v2" || provenance.origin !== "tavonel-compiled")) {
    add("TRUST_COMPILER_MISMATCH", "TAVONEL_COMPILED needs mode core-v2 and origin tavonel-compiled", "$.trust.level");
  }
  if (trust.level === "CONTRIBUTED_REVIEWED" && provenance.origin !== "contributed") {
    add("TRUST_COMPILER_MISMATCH", "CONTRIBUTED_REVIEWED needs origin contributed", "$.trust.level");
  }
  if (compiler.mode === "local-v0" && compiler.ocr === "cloud-gpu") {
    add("TRUST_COMPILER_MISMATCH", "local-v0 never runs the cloud OCR", "$.compiler.ocr");
  }

  // A World built without TAVONEL's checks never claims a result of them.
  if (trust.level === "LOCAL_UNVERIFIED") {
    if (trust.verified) add("STATUS_LIE", "verified is true", "$.trust.verified");
    if (lifecycle.state === "active") add("STATUS_LIE", "state is active", "$.lifecycle.state");
    if (trust.gates.some((gate) => gate.status !== "not_run")) add("STATUS_LIE", "a gate reports a result it never ran", "$.trust.gates");
    if (facts.signer === "tavonel") add("TRUST_SIGNER_MISMATCH", "LOCAL_UNVERIFIED under a TAVONEL signature", "$.trust.level");
  } else if (!facts.tavonelSigned) {
    add("TRUST_NOT_BACKED_BY_SIGNATURE", `${trust.level} without a verified TAVONEL signature`, "$.trust.level");
  }

  // The signed envelope has the last word on lifecycle: a candidate export cannot hold an active World.
  const exportLifecycle = facts.exportLifecycle;
  if ((lifecycle.state === "active" && exportLifecycle !== "active")
    || (lifecycle.state === "candidate" && exportLifecycle !== "candidate" && exportLifecycle !== "review_required")) {
    add("LIFECYCLE_CONFLICT", `world-package says ${lifecycle.state}, the signed export manifest says ${String(exportLifecycle)}`, "$.lifecycle.state");
  }

  if (kind === "catalog") {
    if (!licence) add("LICENCE_MISSING", "a catalog World carries a licence", "$.licence");
    if (manifest.rights.length === 0) add("RIGHTS_MISSING", "a catalog World lists its rights", "$.rights");
    if (manifest.rights.some((right) => right.publication !== "cleared")) add("RIGHTS_PRIVATE_IN_CATALOG", "a source is not cleared for publication", "$.rights");
    if (!manifest.releaseId || !manifest.snapshotHash) add("RELEASE_BINDING_MISSING", "releaseId and snapshotHash are required", "$.releaseId");
  } else if (manifest.releaseId !== null || manifest.snapshotHash !== null) {
    add("FIELD_INVALID", "only a catalog World names a release", "$.releaseId");
  }

  if (licence) {
    const uses = new Set<string>(licence.permittedUse);
    if (uses.size !== licence.permittedUse.length) add("LICENCE_INCONSISTENT", "permittedUse repeats a value", "$.licence.permittedUse");
    if (licence.noTrainingUse && (uses.has("training") || uses.has("benchmark"))) {
      add("LICENCE_INCONSISTENT", "noTrainingUse is set and permittedUse allows training or benchmark", "$.licence");
    }
    if (licence.redistribution === "none" && mounting.exportable) add("MOUNTING_INCONSISTENT", "exportable under redistribution none", "$.mounting.exportable");
  } else if (mounting.exportable) {
    add("MOUNTING_INCONSISTENT", "exportable without a licence", "$.mounting.exportable");
  }
  if (mounting.mountable && kind !== "catalog") add("MOUNTING_INCONSISTENT", "only a catalog World is mounted", "$.mounting.mountable");

  if (!facts.supportedOntologies.includes(manifest.ontology.version)) add("ONTOLOGY_UNSUPPORTED", manifest.ontology.version, "$.ontology.version");
  const { minReader, maxReaderMajor } = manifest.compatibility;
  // Written as negated "ok" tests so a NaN (a malformed version, an invalid date) fails closed instead of comparing false.
  if (!(compareSemver(facts.readerVersion, minReader) >= 0) || (maxReaderMajor !== null && !(Number(facts.readerVersion.split(".")[0]) <= maxReaderMajor))) {
    add("COMPATIBILITY_UNSUPPORTED", `reader ${facts.readerVersion} outside ${minReader}..${maxReaderMajor ?? "any"}`, "$.compatibility");
  }
  if (!(manifest.limits.entries <= LIMITS.maxEntries) || !(manifest.limits.uncompressedBytes <= LIMITS.maxUncompressedBytes)) {
    add("LIMITS_EXCEEDED", `${manifest.limits.entries} entries, ${manifest.limits.uncompressedBytes} bytes`, "$.limits");
  }
  if (manifest.asOf !== null && !(Date.parse(manifest.asOf) <= Date.parse(manifest.createdAt))) {
    add("FIELD_INVALID", "asOf is after createdAt", "$.asOf");
  }
  if (!(Date.parse(manifest.createdAt) <= facts.now.getTime() + 5 * 60_000)) add("FIELD_INVALID", "createdAt is in the future", "$.createdAt");
  return failures;
}
