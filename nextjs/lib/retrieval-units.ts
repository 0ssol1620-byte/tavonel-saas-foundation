import { canonicalize, sha256, stableId, type CollectionCandidateArtifact } from "./collection-compiler";
import { coreCollectionSourceBinding, isCoreCollectionPackage } from "./collection-source-access";
import { parseChunks, type GroundedChunk, type NativeGroundedChunk } from "./grounded-ask";
import type { NativeTextAnchor } from "./native-text-compile-input";
import {
  annotateRelativeDates,
  extractReferenceDate,
  normalizeTemporalTextWithReferenceDates,
} from "./relative-date";
import type { RetrievalViewKind } from "./retrieval-profile";
import { normalizeMarkdownTableGroupLabels } from "./table-normalization";

// A RetrievalUnit is a derived, rebuildable projection of the Compiled World — never a
// canonical fact. Deleting every unit for a compile run and recompiling from the same
// (collectionId, worldManifestDigest) must reproduce them byte-for-byte (contentDigest
// exists to make that reproducibility checkable). See
// supabase/migrations/0020_retrieval_foundation.sql for the storage shape this mirrors.
export type RetrievalUnit = {
  unitId: string;
  unitType: RetrievalViewKind;
  collectionId: string;
  worldManifestDigest: string;
  documentId: string;
  documentVersionKey: string;
  text: string;
  pageNumber1: number | null;
  bbox1000: [number, number, number, number] | null;
  claimIds: string[];
  entityIds: string[];
  evidenceIds: string[];
  authority: string | null;
  authorityScore: number | null;
  contentDigest: string;
  /** Only on native text evidence, which has no page and no box; omitted elsewhere. */
  sourceAnchor?: NativeTextAnchor;
  /** Valid-time interval [validFrom, validTo), YYYY-MM-DD; omitted when the source chunk carries none. */
  validFrom?: string | null;
  validTo?: string | null;
};

function buildUnit(
  candidate: CollectionCandidateArtifact,
  unitType: RetrievalViewKind,
  discriminator: string,
  fields: {
    documentId: string;
    documentVersionKey: string;
    text: string;
    pageNumber1: number | null;
    bbox1000: [number, number, number, number] | null;
    claimIds: string[];
    entityIds: string[];
    evidenceIds: string[];
    authority: string | null;
    authorityScore: number | null;
    validFrom?: string | null;
    validTo?: string | null;
    sourceAnchor?: NativeTextAnchor;
  },
): RetrievalUnit {
  const { validFrom, validTo, sourceAnchor, ...baseFields } = fields;
  // Only non-null validity enters the digest: adding the columns must not change the
  // contentDigest (or unit identity) of every undated unit already compiled.
  const validity = {
    ...(validFrom ? { validFrom } : {}),
    ...(validTo ? { validTo } : {}),
  };
  const withoutDigest = {
    unitType,
    collectionId: candidate.collectionId,
    worldManifestDigest: candidate.manifestDigest,
    ...baseFields,
    ...validity,
    // As with validity: present only when the unit has one, so no PDF unit's digest moves.
    ...(sourceAnchor ? { sourceAnchor } : {}),
  };
  return {
    unitId: stableId("retrieval-unit", candidate.collectionId, unitType, discriminator),
    contentDigest: `sha256:${sha256(canonicalize(withoutDigest))}`,
    ...withoutDigest,
  };
}


/*
  Storage refuses a unit whose text is outside 1..20,000 characters
  (foundation_retrieval_units, migration 0020). A 10-K region chunk can carry
  far more than that -- parseChunks admits 200,000 -- so copying chunk text
  into a section unit made the whole index write fail with
  RETRIEVAL_COMPILE_UNIT_WRITE_FAILED (FinanceBench, 2026-12-13). Oversize
  text is split into consecutive units at paragraph, sentence, then word
  boundaries, never clipped: every character stays retrievable, and each part
  keeps the same document/page/bbox/evidence provenance. A text that fits
  keeps its original discriminator, so unit ids of existing Worlds do not
  move; split parts are discriminated `#part-N` in order.
*/
const MAX_UNIT_TEXT_LENGTH = 20_000;

function splitUnitText(text: string): string[] {
  if (text.trim().length === 0) return [];
  if (text.length <= MAX_UNIT_TEXT_LENGTH) return [text];
  const parts: string[] = [];
  let rest = text;
  while (rest.length > MAX_UNIT_TEXT_LENGTH) {
    const window = rest.slice(0, MAX_UNIT_TEXT_LENGTH);
    const boundary = Math.max(
      window.lastIndexOf("\n\n"),
      window.lastIndexOf("\n"),
      window.lastIndexOf(". "),
      window.lastIndexOf(" "),
    );
    const cut = boundary > MAX_UNIT_TEXT_LENGTH / 2 ? boundary + 1 : MAX_UNIT_TEXT_LENGTH;
    const part = rest.slice(0, cut).trimEnd();
    if (part.length > 0) parts.push(part);
    rest = rest.slice(cut).trimStart();
  }
  if (rest.trim().length > 0) parts.push(rest);
  return parts;
}

function buildUnits(
  candidate: CollectionCandidateArtifact,
  unitType: RetrievalViewKind,
  discriminator: string,
  fields: Parameters<typeof buildUnit>[3],
): RetrievalUnit[] {
  const parts = splitUnitText(fields.text);
  return parts.map((text, index) =>
    buildUnit(
      candidate,
      unitType,
      parts.length === 1 ? discriminator : `${discriminator}#part-${index + 1}`,
      { ...fields, text },
    ));
}

function nodeLabel(candidate: CollectionCandidateArtifact, nodeId: string): string | null {
  return candidate.ontology.nodes.find((node) => node.id === nodeId)?.label ?? null;
}

/** The chunk rows a view is compiled from: page evidence, and native text evidence. */
type RetrievalChunk = GroundedChunk | NativeGroundedChunk;

function anchorOf(chunk: RetrievalChunk) {
  return "sourceAnchor" in chunk ? { sourceAnchor: chunk.sourceAnchor } : {};
}

// One SectionView unit per OCR region (the finest document-structure granularity
// currently available — see collection-compiler.ts's per-region rag chunk emission).
// True hierarchical sections (heading levels, numbered clauses like "3.2 Payment Terms")
// require Reader-layer structure detection that does not exist yet; this is the honest v1
// approximation, not the final shape.
export function compileSectionViewUnits(candidate: CollectionCandidateArtifact, chunks: RetrievalChunk[]): RetrievalUnit[] {
  return chunks.flatMap((chunk) => {
    // OCR markdown tables cannot carry rowspans, so Mistral places a merged first-column
    // group label on whichever row it anchored to. Re-align those labels before the
    // region text becomes a retrievable unit; anything not confidently recognized is
    // returned byte-for-byte unchanged (see table-normalization.ts).
    // A native text is quoted as written: nothing was read off a page, so nothing is re-aligned.
    const text = "sourceAnchor" in chunk ? chunk.text : normalizeMarkdownTableGroupLabels(chunk.text).text;
    return buildUnits(candidate, "section", chunk.chunkId, {
      documentId: chunk.sourceId,
      documentVersionKey: chunk.sourceVersionId,
      text,
      pageNumber1: chunk.pageNumber1,
      bbox1000: chunk.bbox1000,
      claimIds: chunk.claimIds,
      entityIds: chunk.entityIds,
      evidenceIds: [chunk.evidenceId],
      authority: chunk.authority,
      authorityScore: chunk.authorityScore,
      validFrom: chunk.validFrom ?? null,
      validTo: chunk.validTo ?? null,
      ...anchorOf(chunk),
    });
  });
}

// One ClaimView unit per (claim, region-it-was-found-in) pair. Claim IDs are document-
// scoped by construction (see collection-compiler.ts's claimsFor/stableId), so a claim
// never spans documents; it can span more than one region only if the same sentence is
// repeated verbatim, in which case each occurrence gets its own unit with its own
// provenance rather than one unit arbitrarily picking a "first" location.
export function compileClaimViewUnits(
  candidate: CollectionCandidateArtifact,
  chunks: RetrievalChunk[],
  chunkReferenceDates?: ReadonlyMap<string, string>,
): RetrievalUnit[] {
  const units: RetrievalUnit[] = [];
  for (const chunk of chunks) {
    const refDate = chunkReferenceDates?.get(chunk.chunkId);
    for (const claimId of chunk.claimIds) {
      const label = nodeLabel(candidate, claimId);
      if (label === null) continue;
      const entityIds = chunk.entityIds.filter((entityId) => {
        const entityLabel = nodeLabel(candidate, entityId);
        return entityLabel !== null && label.includes(entityLabel);
      });
      const text = refDate ? annotateRelativeDates(label, refDate).text : label;
      units.push(...buildUnits(candidate, "claim", `${chunk.chunkId}:${claimId}`, {
        documentId: chunk.sourceId,
        documentVersionKey: chunk.sourceVersionId,
        text,
        pageNumber1: chunk.pageNumber1,
        bbox1000: chunk.bbox1000,
        claimIds: [claimId],
        entityIds,
        evidenceIds: [chunk.evidenceId],
        authority: chunk.authority,
        authorityScore: chunk.authorityScore,
        validFrom: chunk.validFrom ?? null,
        validTo: chunk.validTo ?? null,
        ...anchorOf(chunk),
      }));
    }
  }
  return units;
}

// One EntityView unit per (entity, region-mentioning-it) pair. Unlike claims, the same
// entity is deliberately deduplicated to one canonical ID across every document in the
// collection (see collection-compiler.ts's shared entityIds map) — so an entity mentioned
// in three documents gets three units here, each with its own document/page/bbox
// provenance, rather than one unit that could only point at a single location.
export function compileEntityViewUnits(candidate: CollectionCandidateArtifact, chunks: RetrievalChunk[]): RetrievalUnit[] {
  const units: RetrievalUnit[] = [];
  for (const chunk of chunks) {
    for (const entityId of chunk.entityIds) {
      const label = nodeLabel(candidate, entityId);
      if (label === null) continue;
      const claimIds = chunk.claimIds.filter((claimId) => {
        const claimLabel = nodeLabel(candidate, claimId);
        return claimLabel !== null && claimLabel.includes(label);
      });
      units.push(...buildUnits(candidate, "entity", `${chunk.chunkId}:${entityId}`, {
        documentId: chunk.sourceId,
        documentVersionKey: chunk.sourceVersionId,
        text: label,
        pageNumber1: chunk.pageNumber1,
        bbox1000: chunk.bbox1000,
        claimIds,
        entityIds: [entityId],
        evidenceIds: [chunk.evidenceId],
        authority: chunk.authority,
        authorityScore: chunk.authorityScore,
        validFrom: chunk.validFrom ?? null,
        validTo: chunk.validTo ?? null,
        ...anchorOf(chunk),
      }));
    }
  }
  return units;
}

// Forward-compatible stub: CollectionOcrRegion.blockType is only ever "paragraph" today
// (see collection-compiler.ts), so no table structure exists to project yet. This always
// returns [] rather than fabricating table boundaries from paragraph text — TableView
// becomes real once the Reader layer adds table-region detection, at which point this is
// the only function that needs to change.
export function compileTableViewUnits(): RetrievalUnit[] {
  return [];
}

const VIEW_COMPILERS: Record<RetrievalViewKind, (candidate: CollectionCandidateArtifact, chunks: RetrievalChunk[]) => RetrievalUnit[]> = {
  section: compileSectionViewUnits,
  claim: compileClaimViewUnits,
  entity: compileEntityViewUnits,
  table: () => compileTableViewUnits(),
  event: () => [],
  graph_neighborhood: () => [],
  summary: () => [],
};

export type RetrievalUnitCompileResult = {
  units: RetrievalUnit[];
  skippedViews: RetrievalViewKind[];
  /** Set when this package's sources cannot be named in the product's namespace. */
  refusal?: "SOURCE_BINDING_UNRESOLVED";
};

/**
 * Translate a chunk row's source ids into the namespace the rest of the product resolves.
 *
 * A Core V2 package's `rag/chunks.jsonl` names its sources with the Core's own `src_` / `dv_`
 * identifiers. A retrieval unit's `documentId` and `documentVersionKey` are what a citation
 * carries out to a customer and what `/api/documents/<id>/source` is asked to open, so storing
 * the Core's ids there builds an index whose every citation points at a document this product
 * cannot find — the same namespace mistake the connector ACL had, one layer down.
 *
 * The translation is `coreCollectionSourceBinding`'s, imported rather than re-derived: one join
 * on the content digest both sides record, in one module. `null` means "not a Core package",
 * which is the fallback engine's case and needs no translation. A Core package whose join fails
 * is a refusal rather than a fallback, and the caller below makes it one.
 */
function coreSourceTranslation(candidate: CollectionCandidateArtifact) {
  const binding = coreCollectionSourceBinding(candidate);
  if (!binding) return null;
  return new Map(binding.map((row) => [
    `${row.documentId}\n${row.versionKey}`,
    { documentId: row.productDocumentId, documentVersionKey: row.productVersionKey },
  ]));
}

function inProductNamespace(
  chunks: RetrievalChunk[],
  translation: ReadonlyMap<string, { documentId: string; documentVersionKey: string }>,
): RetrievalChunk[] | null {
  const mapped: RetrievalChunk[] = [];
  for (const chunk of chunks) {
    const product = translation.get(`${chunk.sourceId}\n${chunk.sourceVersionId}`);
    // A row naming a source the manifest does not bind is refused, never guessed at.
    if (!product) return null;
    mapped.push({ ...chunk, sourceId: product.documentId, sourceVersionId: product.documentVersionKey });
  }
  return mapped;
}

export type CompileTemporalNormalizationOptions = {
  /** Explicit reference date (YYYY-MM-DD) per documentId, used before/without an inline session or document date header. */
  documentReferenceDates?: ReadonlyMap<string, string> | Readonly<Record<string, string>>;
  /** When true, annotate unambiguous relative date expressions inline with canonical ISO dates at compile time. */
  annotateText?: boolean;
};

export type CompileRetrievalUnitsOptions = {
  temporalNormalization?: CompileTemporalNormalizationOptions;
};

function readDocumentReferenceDate(
  source: CompileTemporalNormalizationOptions["documentReferenceDates"],
  documentId: string,
): string | null {
  if (!source) return null;
  if (source instanceof Map) return source.get(documentId) ?? null;
  return (source as Readonly<Record<string, string>>)[documentId] ?? null;
}

function lastReferenceDateInText(text: string): string | null {
  let latest: string | null = null;
  for (const line of text.split(/\r?\n/)) {
    const found = extractReferenceDate(line);
    if (found !== null) latest = found;
  }
  return latest;
}

function normalizeChunksForCompile(
  chunks: RetrievalChunk[],
  options: CompileTemporalNormalizationOptions,
): { chunks: RetrievalChunk[]; chunkReferenceDates: Map<string, string> } {
  const activeDateByDoc = new Map<string, string | null>();
  const chunkReferenceDates = new Map<string, string>();
  const normalized = chunks.map((chunk) => {
    const activeDate = activeDateByDoc.has(chunk.sourceId)
      ? activeDateByDoc.get(chunk.sourceId)!
      : readDocumentReferenceDate(options.documentReferenceDates, chunk.sourceId);
    const result = normalizeTemporalTextWithReferenceDates(chunk.text, activeDate);
    const updatedDate = lastReferenceDateInText(chunk.text) ?? activeDate;
    activeDateByDoc.set(chunk.sourceId, updatedDate);
    if (updatedDate !== null) chunkReferenceDates.set(chunk.chunkId, updatedDate);
    return result.text === chunk.text ? chunk : { ...chunk, text: result.text };
  });
  return { chunks: normalized, chunkReferenceDates };
}

// Compiles every view a RetrievalProfile asks for, from a Compiled World candidate
// artifact's own rag/chunks.jsonl (the same page/bbox-bound chunks grounded-ask.ts
// requires — reusing its parser keeps the two paths from silently drifting apart again,
// which is exactly the regression Wave 0 fixed). Views with no compiler yet (event,
// graph_neighborhood, summary) are reported as skipped rather than silently ignored.
export function compileRetrievalUnits(
  candidate: CollectionCandidateArtifact,
  views: RetrievalViewKind[],
  options?: CompileRetrievalUnitsOptions,
): RetrievalUnitCompileResult {
  // A document is either PDF or native text, so appending keeps each document's own chunk order.
  const parsed: RetrievalChunk[] = parseChunks(candidate);
  const translation = coreSourceTranslation(candidate);
  const translatedChunks = translation ? inProductNamespace(parsed, translation) : parsed;
  if (!translatedChunks) return { units: [], skippedViews: [], refusal: "SOURCE_BINDING_UNRESOLVED" };
  if (isCoreCollectionPackage(candidate) && !translation) {
    // A Core package whose manifest cannot be joined to the product's documents. Indexing it
    // would publish citations in an identity scheme nothing else here can resolve.
    return { units: [], skippedViews: [], refusal: "SOURCE_BINDING_UNRESOLVED" };
  }
  const temporal = options?.temporalNormalization?.annotateText
    ? normalizeChunksForCompile(translatedChunks, options.temporalNormalization)
    : null;
  const chunks = temporal ? temporal.chunks : translatedChunks;
  const units: RetrievalUnit[] = [];
  const skippedViews: RetrievalViewKind[] = [];
  for (const view of views) {
    const compiled = view === "claim" && temporal
      ? compileClaimViewUnits(candidate, chunks, temporal.chunkReferenceDates)
      : VIEW_COMPILERS[view](candidate, chunks);
    const unimplemented: RetrievalViewKind[] = ["table", "event", "graph_neighborhood", "summary"];
    if (compiled.length === 0 && unimplemented.includes(view)) {
      skippedViews.push(view);
      continue;
    }
    units.push(...compiled);
  }
  // unit_id is part of the primary key, so one repeat fails the whole index write. Packages compiled before
  // the compiler deduplicated its chunk ids (and other engines' packages) can still repeat one; first wins.
  const unique = new Map<string, RetrievalUnit>();
  for (const unit of units) if (!unique.has(unit.unitId)) unique.set(unit.unitId, unit);
  return { units: [...unique.values()], skippedViews };
}
