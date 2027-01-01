import { createHash } from "node:crypto";
import { strToU8, zipSync } from "fflate";
import { COLLECTION_CANDIDATE_SCHEMA } from "./collection-compiler";
import { buildAiPackageGuidance } from "./ai-package-guidance";
import type { ExportSigner } from "./export-signing";
import { DeliveryError, renderDelivery } from "@/public/developer/tavonel-mcp.mjs";

const MAX_PACKAGE_FILES = 200;

/**
 * The most uncompressed package bytes one download may materialise, and what it protects.
 *
 * Not a quality limit and not a plan tier. `app/api/collections/[id]/download/route.ts` loads a
 * stored artifact out of object storage and then, in one synchronous pass inside one function
 * invocation, SHA-256s every file's content, copies each into a `Uint8Array`, `zipSync`s the lot
 * and buffers the finished archive so it can set `Content-Length`. Peak memory is a small
 * multiple of this number per concurrent request, and what it is spent on is *stored data*. This
 * is therefore the bound that stops one large or tampered artifact from turning a single
 * authenticated request into an out-of-memory event, and the reason it is enforced during
 * validation rather than after: `validateReviewableCollectionArtifact` returns `null` the moment
 * the running total passes it, and the route answers 422 instead of streaming a partial package.
 * That refusal is the fail-closed behaviour and it does not move.
 *
 * Re-derived 2026-09-08 from 16 MiB, measured rather than argued (program §24, matrix item 2).
 * The measurement is Apple's five 2025/2026 SEC filings, the largest corpus this product has
 * compiled: 290 pages, 1,281 regions, 6,300 candidate objects, every one of them emitted, whole
 * package 14,046,999 B (13.40 MiB).
 *
 *   - a budget that compiles that corpus whole has to be at least 6,300.
 *     `EXTRACTION_CANDIDATE_BUDGET` is 7,000, a round number above it rather than one tuned to
 *     the corpus that motivated the change;
 *   - the per-object worst case stays what it always was: a 500-character claim label
 *     materialised into four graph serialisations plus a directory entry, ~2.5 KiB. Measured on
 *     this corpus the object-scaled files (canonical model, both ontologies, both graph CSVs)
 *     come to 11,220,523 B, i.e. 1,781 B per object -- so the 2.5 KiB worst case is a real upper
 *     bound and not an optimistic one;
 *   - the rest of the package does not scale with objects. Measured on the same corpus the
 *     region text, source binding, provenance and validation files come to 2,826,476 B;
 *   - so the requirement is 7,000 x 2,560 + 2,826,476 = 20,746,476 B = 19.79 MiB. 24 MiB is the
 *     next round size above it and leaves 4.21 MiB of headroom.
 *
 * At 16 MiB the same arithmetic supports 5,449 objects, which is why the two constants had to
 * move together: raising only the budget would have compiled a World whose package the download
 * route then refuses.
 *
 * This raises peak per-request memory by half. That is the cost of the change and it is the
 * reason the number was derived rather than doubled: the control is meant to bind, and a ceiling
 * nothing ever reaches is not a control. The alternatives are recorded in the lane report --
 * splitting the package per SourceVersion breaks the single signed export manifest, and bounding
 * the compiler by measured package bytes instead of by object count is the right long-term fix
 * and a compiler change with production blast radius.
 *
 * Exported so `collection-compiler.ts` can name the number its budget is derived from instead of
 * restating it, and so a test can assert the derivation still holds.
 */
/*
 * Re-derived 2026-11-10 from 24 MiB, from the Core output budget it now has to serve (PR #237 /
 * AKC #163). Core refuses a candidate over `TAVONEL_CORE_OUTPUT_BUDGET_BYTES`, and the package is
 * 0.535 of the candidate it travels in (6 synthetic manuals, 6,072 regions: package 46,830,331 B
 * of candidate 87,530,520 B; measurement receipt
 * sha256:194cf730c204f1e427e30af930fdd12ad44dcfa984674892bc54e6db6a157c4b, kept with the rollout evidence).
 * At the 96 MiB budget that made the largest package 0.535 x 100,663,296 = 53.9 MB = 51.4 MiB and
 * this bound 56 MiB; at 24 MiB the 96 MiB Core had compiled and stored a 12-source World
 * (cjob-7b3bd740, 2026-11-10) that every read route then refused as COLLECTION_PACKAGE_INVALID.
 * Raised with the budget to 128 MiB (2026-12-12, after a dense 257-page 10-K candidate of
 * 105,628,327 B refused against 96 MiB): the largest package becomes 0.535 x 134,217,728 =
 * 71.8 MB = 68.5 MiB, and 72 MiB is the next round size above it. The two numbers move together
 * or not at all -- raising the env alone compiles Worlds whose package read routes then refuse.
 *
 * Past it the refusal is `COLLECTION_PACKAGE_TOO_LARGE` with the bytes and this bound
 * (`collectionPackageSizeRefusal`), never the generic invalid-package code.
 */
export const MAX_UNCOMPRESSED_BYTES = 72 * 1024 * 1024;

export const COLLECTION_PACKAGE_TOO_LARGE = "COLLECTION_PACKAGE_TOO_LARGE" as const;

/**
 * Why a stored package that failed validation failed, when the reason is its size. Called only on
 * the refusal branch, so a valid package pays nothing for it. Counts the content actually stored,
 * not the declared `sizeBytes`, and answers only for a package whose every file still matches its
 * own sha256: a damaged package stays `COLLECTION_PACKAGE_INVALID` whatever its size, so an
 * integrity alarm keyed on that code still sees it.
 */
export function collectionPackageSizeRefusal(
  value: unknown,
): { code: typeof COLLECTION_PACKAGE_TOO_LARGE; bytes: number; bound: number } | null {
  const files = (value as { package?: { files?: unknown } } | null)?.package?.files;
  if (!Array.isArray(files)) return null;
  let bytes = 0;
  for (const file of files) {
    const { content, sha256: declared } = (file ?? {}) as { content?: unknown; sha256?: unknown };
    if (typeof content !== "string" || declared !== sha256(content)) return null;
    bytes += Buffer.byteLength(content, "utf8");
  }
  return bytes > MAX_UNCOMPRESSED_BYTES ? { code: COLLECTION_PACKAGE_TOO_LARGE, bytes, bound: MAX_UNCOMPRESSED_BYTES } : null;
}
/**
 * Exported so /developers can list what a package contains from the code that writes it.
 *
 * The page described the export in prose. A published list of files is a promise about bytes,
 * and the only version worth publishing is one that fails a check when the writer changes:
 * `brand-copy.test.ts` asserts every path the page prints is a path this module produces.
 */
export const REQUIRED_PACKAGE_PATHS = [
  "ontology/knowledge.jsonld",
  "ontology/knowledge.ttl",
  "graph/nodes.csv",
  "graph/relationships.csv",
  "rag/documents.jsonl",
  "rag/chunks.jsonl",
  "provenance/activities.jsonl",
  "validation/report.json",
] as const;

type PackageFile = {
  path: string;
  mediaType: string;
  sizeBytes: number;
  sha256: string;
  content: string;
};

export type ReviewableCollectionArtifact = {
  schemaVersion: typeof COLLECTION_CANDIDATE_SCHEMA;
  collectionId: string;
  manifestDigest: string;
  lifecycle: "candidate" | "review_required";
  candidatePromotion: false;
  directoryPlan: unknown[];
  package: { files: PackageFile[] };
  validation: {
    status: "passed" | "review_required";
    fullRebuildEquivalence?: "passed" | "failed" | "not_run";
    reviewReasons?: string[];
  };
  reviewReasons?: string[];
  sourceDocuments?: Array<Record<string, unknown>>;
  coreExecution: {
    status: "completed" | "review_required";
    runtime: string;
    worldStateId?: string | null;
    receipt: {
      requestId: string;
      outputSha256: string;
      candidatePromotion: false;
      equivalence?: "passed" | "failed" | "not_run";
    };
  };
};

export type PromotableCollectionArtifact = ReviewableCollectionArtifact & {
  lifecycle: "candidate";
  validation: ReviewableCollectionArtifact["validation"] & { status: "passed" };
  coreExecution: ReviewableCollectionArtifact["coreExecution"] & { status: "completed" };
};

export type DownloadableCollectionArtifact = ReviewableCollectionArtifact;

const SHA256 = /^sha256:[a-f0-9]{64}$/;

function sha256(value: string) {
  return `sha256:${createHash("sha256").update(value, "utf8").digest("hex")}`;
}

function sameStrings(left: string[], right: string[]) {
  if (left.length !== right.length) return false;
  const sortedRight = [...right].sort();
  return [...left].sort().every((value, index) => value === sortedRight[index]);
}

export function isSafeArchivePath(path: string) {
  return (
    path.length > 0 &&
    path.length <= 240 &&
    !path.startsWith("/") &&
    !path.includes("\\") &&
    !path.includes("\0") &&
    path.split("/").every((part) => part.length > 0 && part !== "." && part !== "..")
  );
}

export function validateReviewableCollectionArtifact(
  value: unknown,
  expectedCollectionId: string,
): ReviewableCollectionArtifact | null {
  if (!value || typeof value !== "object") return null;
  const artifact = value as Partial<ReviewableCollectionArtifact>;
  if (
    artifact.schemaVersion !== COLLECTION_CANDIDATE_SCHEMA ||
    artifact.collectionId !== expectedCollectionId ||
    !SHA256.test(artifact.manifestDigest ?? "") ||
    (artifact.lifecycle !== "candidate" && artifact.lifecycle !== "review_required") ||
    artifact.candidatePromotion !== false ||
    (artifact.validation?.status !== "passed" && artifact.validation?.status !== "review_required") ||
    (artifact.coreExecution?.status !== "completed" && artifact.coreExecution?.status !== "review_required") ||
    typeof artifact.coreExecution.runtime !== "string" ||
    artifact.coreExecution.runtime.length === 0 ||
    typeof artifact.coreExecution.receipt?.requestId !== "string" ||
    artifact.coreExecution.receipt.requestId.length === 0 ||
    !SHA256.test(artifact.coreExecution.receipt.outputSha256 ?? "") ||
    artifact.coreExecution.receipt?.candidatePromotion !== false ||
    !Array.isArray(artifact.directoryPlan) ||
    !Array.isArray(artifact.package?.files) ||
    artifact.package.files.length === 0 ||
    artifact.package.files.length > MAX_PACKAGE_FILES
  ) {
    return null;
  }

  const reviewReasons = artifact.reviewReasons ?? artifact.validation.reviewReasons ?? [];
  if (
    !Array.isArray(reviewReasons) ||
    new Set(reviewReasons).size !== reviewReasons.length ||
    reviewReasons.some((reason) => typeof reason !== "string" || reason.length === 0 || reason.length > 500) ||
    (artifact.reviewReasons !== undefined && artifact.validation.reviewReasons !== undefined &&
      !sameStrings(artifact.reviewReasons, artifact.validation.reviewReasons)) ||
    (artifact.lifecycle === "candidate" && (
      artifact.validation.status !== "passed" ||
      artifact.coreExecution.status !== "completed" ||
      reviewReasons.length !== 0 ||
      artifact.coreExecution.receipt.equivalence === "failed" ||
      artifact.validation.fullRebuildEquivalence === "failed"
    )) ||
    (artifact.lifecycle === "review_required" && (
      artifact.validation.status !== "review_required" ||
      artifact.coreExecution.status !== "review_required" ||
      reviewReasons.length === 0
    ))
  ) {
    return null;
  }
  // Review evidence is carried inside the signed candidate-world download.
  // Check every v3 source: one valid source must not hide a second damaged one.
  const conflictReasons = reviewReasons.filter((reason) => reason.startsWith("OCR_RECOGNITION_CONFLICT:"));
  const expectedConflictReasonIds = new Set(conflictReasons);
  const sources = artifact.sourceDocuments;
  if (conflictReasons.length && (!Array.isArray(sources) || sources.length === 0)) return null;
  const sourceManifest = artifact.package.files.find((file) => file.path === "source/collection-files.json");
  if (!sourceManifest) return null;
  let coreSourceRows: Array<Record<string, unknown>>;
  try {
    const parsed = JSON.parse(sourceManifest.content) as unknown;
    if (!Array.isArray(parsed) || parsed.length === 0 ||
        parsed.some((row) => !row || typeof row !== "object" || Array.isArray(row))) return null;
    coreSourceRows = parsed as Array<Record<string, unknown>>;
  } catch { return null; }
  const v3CoreRows = coreSourceRows.filter((row) =>
    row.ocrSchemaVersion !== undefined || row.readerRevision !== undefined ||
    row.readerBindingSha256 !== undefined || row.recognitionConflictCount !== undefined);
  // The required-v3 route rejects a complete metadata downgrade even when the
  // OCR disagreement count is zero. The mandatory Core source manifest detects
  // a missing projection-side sourceDocuments array in either rollout state.
  // A native text source has no OCR read, so no reader binding. Only a source this artifact records
  // as text, under the text key named by its own digest, is counted out.
  const textDigests = new Set((sources ?? []).filter((source) => source.sourceKind === "native_text" &&
    typeof source.textKey === "string" && typeof source.inputSha256 === "string" &&
    source.textKey.endsWith(`/${source.inputSha256.slice("sha256:".length)}/sanitized.utf8`))
    .map((source) => source.inputSha256));
  if (process.env.FOUNDATION_OCR_CONFLICT_V3_REQUIRED === "true" &&
      v3CoreRows.length !== coreSourceRows.filter((row) => !textDigests.has(row.sourceSha256)).length) return null;
  if (v3CoreRows.length && (!Array.isArray(sources) || sources.length !== coreSourceRows.length)) return null;
  for (const row of v3CoreRows) {
    if (Object.keys(row).sort().join(",") !==
        "documentId,documentVersionId,immutableObjectKey,ocrObjectKey,ocrSchemaVersion,readerBindingSha256,readerRevision,recognitionConflictCount,sourceSha256" ||
        row.ocrSchemaVersion !== "tavonel.ocr_result.v3" ||
        !SHA256.test(String(row.readerRevision ?? "")) ||
        !SHA256.test(String(row.readerBindingSha256 ?? "")) ||
        !SHA256.test(String(row.sourceSha256 ?? "")) ||
        typeof row.recognitionConflictCount !== "number" ||
        !Number.isInteger(row.recognitionConflictCount) ||
        row.recognitionConflictCount < 0 || row.recognitionConflictCount > 128 ||
        typeof row.immutableObjectKey !== "string" || !row.immutableObjectKey ||
        typeof row.ocrObjectKey !== "string" || !row.ocrObjectKey ||
        sources?.filter((source) => source.coreSourceId === row.documentId &&
          source.inputSha256 === row.sourceSha256 &&
          source.sanitizedKey === row.immutableObjectKey &&
          source.ocrJsonKey === row.ocrObjectKey &&
          source.readerRevision === row.readerRevision &&
          source.readerBindingSha256 === row.readerBindingSha256 &&
          source.recognitionConflictCount === row.recognitionConflictCount).length !== 1) return null;
  }
  const carriedConflictReasonIds = new Set<string>();
  for (const source of sources ?? []) {
    const v3 = source.recognitionConflictCount !== undefined || source.recognitionConflicts !== undefined ||
      source.readerRevision !== undefined || source.readerBindingSha256 !== undefined;
    if (!v3) continue;
    const conflicts = source.recognitionConflicts;
    if (!/^src_[a-f0-9]{64}$/.test(String(source.coreSourceId ?? "")) ||
        !coreSourceRows.some((row) => row.documentId === source.coreSourceId &&
          row.sourceSha256 === source.inputSha256 && row.ocrSchemaVersion === "tavonel.ocr_result.v3") ||
        !SHA256.test(String(source.inputSha256 ?? "")) ||
        !SHA256.test(String(source.readerRevision ?? "")) ||
        !SHA256.test(String(source.readerBindingSha256 ?? "")) ||
        typeof source.recognitionConflictCount !== "number" ||
        !Number.isInteger(source.recognitionConflictCount) ||
        source.recognitionConflictCount < 0 || source.recognitionConflictCount > 128 ||
        !Array.isArray(conflicts) || conflicts.length !== source.recognitionConflictCount) return null;
    for (const raw of conflicts) {
      if (!raw || typeof raw !== "object") return null;
      const conflict = raw as Record<string, unknown>;
      const candidates = conflict.candidates;
      const reasonId = `OCR_RECOGNITION_CONFLICT:${source.coreSourceId}:${conflict.regionId}`;
      if (Object.keys(conflict).sort().join(",") !== "bbox1000,candidates,pageIndex0,regionId,sourceSha256" ||
          conflict.sourceSha256 !== source.inputSha256 ||
          typeof conflict.regionId !== "string" ||
          typeof conflict.pageIndex0 !== "number" ||
          !Number.isInteger(conflict.pageIndex0) || conflict.pageIndex0 < 0 ||
          !Array.isArray(conflict.bbox1000) || conflict.bbox1000.length !== 4 ||
          !Array.isArray(candidates) || candidates.length !== 2 ||
          !expectedConflictReasonIds.has(reasonId) || carriedConflictReasonIds.has(reasonId)) return null;
      carriedConflictReasonIds.add(reasonId);
      const engines = new Set<string>();
      const texts = new Set<string>();
      for (const rawCandidate of candidates) {
        if (!rawCandidate || typeof rawCandidate !== "object") return null;
        const candidate = rawCandidate as Record<string, unknown>;
        if (Object.keys(candidate).sort().join(",") !== "confidence,engineId,modelSha256,polygon,text" ||
            (candidate.engineId !== "general-ppocrv6" && candidate.engineId !== "korean-ppocrv5") ||
            engines.has(candidate.engineId) ||
            candidate.modelSha256 !== (candidate.engineId === "general-ppocrv6"
              ? "sha256:6f327246b50388f3c176ae304bd95767ea6dc0c9ae92153ef8cbe210b3c14884"
              : "sha256:cd6e2ea50f6943ca7271eb8c56a877a5a90720b7047fe9c41a2e541a25773c9b") ||
            typeof candidate.text !== "string" || !candidate.text.trim() || candidate.text.length > 2_000 ||
            typeof candidate.confidence !== "number" || !Number.isFinite(candidate.confidence) ||
            candidate.confidence < 0 || candidate.confidence > 1 ||
            !Array.isArray(candidate.polygon) || candidate.polygon.length < 3 || candidate.polygon.length > 8 ||
            candidate.polygon.some((point) => !Array.isArray(point) || point.length !== 2 ||
              point.some((coordinate) => typeof coordinate !== "number" || !Number.isFinite(coordinate) || coordinate < 0))) return null;
        engines.add(candidate.engineId);
        texts.add(candidate.text);
      }
      if (engines.size !== 2 || texts.size !== 2) return null;
    }
  }
  if (carriedConflictReasonIds.size !== expectedConflictReasonIds.size ||
      [...expectedConflictReasonIds].some((reason) => !carriedConflictReasonIds.has(reason))) return null;

  const paths = new Set<string>();
  let totalBytes = 0;
  for (const file of artifact.package.files) {
    if (
      !file ||
      typeof file.path !== "string" ||
      !isSafeArchivePath(file.path) ||
      paths.has(file.path) ||
      typeof file.mediaType !== "string" ||
      typeof file.content !== "string" ||
      typeof file.sizeBytes !== "number" ||
      !Number.isSafeInteger(file.sizeBytes) ||
      file.sizeBytes !== Buffer.byteLength(file.content, "utf8") ||
      file.sha256 !== sha256(file.content)
    ) {
      return null;
    }
    paths.add(file.path);
    totalBytes += file.sizeBytes;
    if (totalBytes > MAX_UNCOMPRESSED_BYTES) return null;
  }
  if (REQUIRED_PACKAGE_PATHS.some((path) => !paths.has(path))) return null;

  const validationFile = artifact.package.files.find((file) => file.path === "validation/report.json")!;
  try {
    const report = JSON.parse(validationFile.content) as {
      status?: unknown;
      reviewReasons?: unknown;
      documents?: unknown;
      documentCount?: unknown;
    };
    if (report.status !== artifact.validation.status) return null;
    if (report.documentCount !== undefined && report.documentCount !== coreSourceRows.length) return null;
    if (
      artifact.lifecycle === "review_required" &&
      (!Array.isArray(report.reviewReasons) || !sameStrings(reviewReasons, report.reviewReasons))
    ) return null;
    /*
      Audit U05: the per-document list has to describe this package's own binding.

      Checked only when it is present, because the live engine writes its own report at that path
      and this key is the fallback compiler's. When it is present it is cross-checked against
      `source/collection-files.json` and has to name exactly those documents: a list that names a
      document the binding does not, or omits one it does, is a package whose own two answers
      disagree about what was compiled. A `documents` list with no binding to check it against is
      refused for the same reason -- an unverifiable per-document claim is worse than none,
      because a customer can quote it back.
    */
    if (report.documents !== undefined) {
      const bindingFile = artifact.package.files.find((file) => file.path === "source/collection-files.json");
      if (!bindingFile || !Array.isArray(report.documents)) return null;
      const ids = (rows: unknown[]) => {
        const read = rows.map((row) => (row && typeof row === "object"
          ? (row as { documentId?: unknown }).documentId : null));
        return read.every((id) => typeof id === "string" && id.length > 0)
          ? (read as string[]).slice().sort()
          : null;
      };
      const binding = JSON.parse(bindingFile.content) as unknown;
      if (!Array.isArray(binding)) return null;
      const listed = ids(report.documents);
      const bound = ids(binding);
      if (!listed || !bound || !sameStrings(listed, bound)) return null;
    }
  } catch {
    return null;
  }
  return artifact as ReviewableCollectionArtifact;
}

export const validateDownloadableCollectionArtifact = validateReviewableCollectionArtifact;

/**
 * The strict structural predicate: a `candidate` that passed, completed and carries no review reason. It is NOT the
 * activation gate. Whether a candidate may be activated -- including a `review_required` one whose contradiction reasons a
 * person has each decided on this digest -- is `evaluateActivationGate` (review-clearance.ts) behind `gateStoredCandidate`
 * (review-clearance-store.ts), which the promote, ask, rollback and active-World reads use. This stays strict for the one
 * caller that really means "a clean candidate" (collection-patch.ts: a patch never clears `review_required`).
 */
export function validatePromotableCollectionArtifact(
  value: unknown,
  expectedCollectionId: string,
): PromotableCollectionArtifact | null {
  const artifact = validateReviewableCollectionArtifact(value, expectedCollectionId);
  return artifact?.lifecycle === "candidate" &&
    artifact.validation.status === "passed" &&
    artifact.coreExecution.status === "completed"
    ? artifact as PromotableCollectionArtifact
    : null;
}

/** Where an AI with folder access starts reading: the delivery manifest, which names every part. */
export const DELIVERY_MANIFEST_PATH = "delivery/manifest.txt";

/**
 * `rag/chunks.jsonl` in the delivery format (`renderDelivery` in public/developer/tavonel-mcp.mjs):
 * page order, one chunk per line headed by its page and evidence id, numbered parts that each fit
 * one Read, and a manifest naming every part with its sha256. The JSONL stays the machine format;
 * this is the copy an agent can read in full. A chunk file that cannot be rendered whole throws
 * DeliveryError and no archive is built -- never a truncated or partial delivery.
 */
export function buildPackageDelivery(artifact: ReviewableCollectionArtifact): Array<{ path: string; text: string }> {
  const chunks = artifact.package.files.find((file) => file.path === "rag/chunks.jsonl");
  if (!chunks) throw new DeliveryError("DELIVERY_PACKET_INVALID", "the package has no rag/chunks.jsonl");
  const units = chunks.content.split("\n").filter((line) => line.length > 0).map((line, index) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      throw new DeliveryError("DELIVERY_PACKET_INVALID", `rag/chunks.jsonl line ${index + 1} is not JSON`);
    }
    // `null`, a number or an array parses but is no chunk: a refusal with its reason, not a 500.
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new DeliveryError("DELIVERY_PACKET_INVALID", `rag/chunks.jsonl line ${index + 1} is not a JSON object`);
    }
    const chunk = parsed as Record<string, unknown>;
    return {
      unitId: chunk.chunkId,
      text: chunk.text,
      sourceVersionId: chunk.sourceVersionId,
      evidenceIds: typeof chunk.evidenceId === "string" ? [chunk.evidenceId] : [],
      pageNumber1: chunk.pageNumber1,
      bbox1000: chunk.bbox1000,
    };
  });
  const delivery = renderDelivery(units, {
    heading: [
      `Collection ${artifact.collectionId}, manifest ${artifact.manifestDigest}, lifecycle ${artifact.lifecycle}.`,
      "Every retrieval chunk in this package, not a search result.",
    ],
    machineFormat: "rag/chunks.jsonl in this package",
  });
  return [delivery.manifest, ...(delivery.indexes ?? []), ...delivery.parts]
    .map((file) => ({ path: `delivery/${file.name}`, text: file.text }));
}

export function buildSignedCollectionZip(artifact: ReviewableCollectionArtifact, signer: ExportSigner) {
  const entries: Record<string, Uint8Array> = {};
  for (const file of artifact.package.files) entries[file.path] = strToU8(file.content);
  const delivery = buildPackageDelivery(artifact);
  for (const file of delivery) entries[file.path] = strToU8(file.text);
  const candidateWorld = `${JSON.stringify(artifact, null, 2)}\n`;
  const readme = [
    `TAVONEL signed ${artifact.lifecycle === "candidate" ? "candidate" : "human-review"} knowledge package`,
    `Collection: ${artifact.collectionId}`,
    `Manifest: ${artifact.manifestDigest}`,
    `Core receipt: ${artifact.coreExecution.receipt.requestId}`,
    `Export signer: ${signer.keyId}`,
    `Public key fingerprint: ${signer.publicKeySpkiSha256}`,
    `Lifecycle: ${artifact.lifecycle}`,
    "candidatePromotion=false",
    "",
    "Formats: Markdown, JSON, JSON-LD, Turtle, CSV and JSON Lines.",
    "This package is reviewable output. It is not a human-approved world or a semantic-quality benchmark.",
    "Every listed file was SHA-256 checked, then the exact export manifest bytes were signed with Ed25519.",
    "Verify manifest/export-manifest.json against signatures/export-manifest.ed25519.json before import.",
    "",
  ].join("\n");
  entries["manifest/candidate-world.json"] = strToU8(candidateWorld);
  entries["manifest/DOWNLOAD_README.txt"] = strToU8(readme);
  const aiGuidance = buildAiPackageGuidance({
    collectionId: artifact.collectionId,
    manifestDigest: artifact.manifestDigest,
    lifecycle: artifact.lifecycle,
    worldStateId: artifact.coreExecution.worldStateId ?? null,
  });
  const aiEntrypointJson = `${JSON.stringify(aiGuidance.entrypoint, null, 2)}\n`;
  entries["README.md"] = strToU8(aiGuidance.readme);
  entries["AGENTS.md"] = strToU8(aiGuidance.agents);
  entries["manifest/ai-entrypoint.json"] = strToU8(aiEntrypointJson);

  const files = [
    ...artifact.package.files.map((file) => ({ path: file.path, mediaType: file.mediaType, sizeBytes: file.sizeBytes, sha256: file.sha256 })),
    { path: "manifest/candidate-world.json", mediaType: "application/json", sizeBytes: Buffer.byteLength(candidateWorld), sha256: sha256(candidateWorld) },
    { path: "manifest/DOWNLOAD_README.txt", mediaType: "text/plain; charset=utf-8", sizeBytes: Buffer.byteLength(readme), sha256: sha256(readme) },
    { path: "README.md", mediaType: "text/markdown; charset=utf-8", sizeBytes: Buffer.byteLength(aiGuidance.readme, "utf8"), sha256: sha256(aiGuidance.readme) },
    { path: "AGENTS.md", mediaType: "text/markdown; charset=utf-8", sizeBytes: Buffer.byteLength(aiGuidance.agents, "utf8"), sha256: sha256(aiGuidance.agents) },
    { path: "manifest/ai-entrypoint.json", mediaType: "application/json", sizeBytes: Buffer.byteLength(aiEntrypointJson, "utf8"), sha256: sha256(aiEntrypointJson) },
    ...delivery.map((file) => ({ path: file.path, mediaType: "text/plain; charset=utf-8", sizeBytes: Buffer.byteLength(file.text, "utf8"), sha256: sha256(file.text) })),
  ].sort((left, right) => left.path.localeCompare(right.path));
  const exportManifest = {
    schemaVersion: "tavonel.signed_export_manifest.v1",
    collectionId: artifact.collectionId,
    manifestDigest: artifact.manifestDigest,
    lifecycle: artifact.lifecycle,
    candidatePromotion: false,
    core: {
      runtime: artifact.coreExecution.runtime,
      requestId: artifact.coreExecution.receipt.requestId,
      outputSha256: artifact.coreExecution.receipt.outputSha256,
    },
    formats: ["text/markdown", "application/json", "application/ld+json", "text/turtle", "text/csv", "application/x-ndjson", "text/plain"],
    files,
  } as const;
  const manifestBytes = strToU8(`${JSON.stringify(exportManifest, null, 2)}\n`);
  const signature = signer.signPayload(manifestBytes);
  entries["manifest/export-manifest.json"] = manifestBytes;
  entries["signatures/export-manifest.ed25519.json"] = strToU8(`${JSON.stringify(signature, null, 2)}\n`);
  return {
    archive: zipSync(entries, { level: 6, mtime: new Date("1980-01-01T00:00:00.000Z") }),
    signature,
    exportManifest,
  };
}
