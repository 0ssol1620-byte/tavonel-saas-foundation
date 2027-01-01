import { createHash } from "node:crypto";
import { validateSourceAnchor, type JsonPointerAnchor, type TableRowsAnchor, type TextLinesAnchor } from "../../shared/sourceAnchor";
import type { NativeTextAnchor } from "./native-text-compile-input";
import { MAX_UNCOMPRESSED_BYTES } from "./collection-download";
import {
  verifyGroundedCitations,
  type ContextPacket,
  type ContextPacketItem,
} from "./context-packet";
import { OFF_TOPIC_REASON, questionSupportedByEvidence } from "./ask-relevance-gate";
import { isIsoDay } from "./iso-day";
import { expandedTokens, tokens } from "./lexical-tokens";
import { DOCUMENT_CONTENT_NOTICE, trustOf, type DocumentContentTrust } from "./document-content-trust";
import { entityTerms, entityTier, evidenceWindow, markedWindow, questionTerms, termSpread, type EvidenceWindow } from "./ask-evidence-window";

const SHA256 = /^sha256:[a-f0-9]{64}$/;

type PackageFile = { path?: unknown; content?: unknown };
type AskArtifact = {
  collectionId?: unknown;
  manifestDigest?: unknown;
  package?: { files?: PackageFile[] };
};

export type GroundedChunk = {
  chunkId: string;
  logicalId: string;
  text: string;
  sourceId: string;
  sourceVersionId: string;
  evidenceId: string;
  pageNumber1: number;
  bbox1000: [number, number, number, number];
  sourceAnchor?: never;
  authority: string;
  authorityTier: string;
  authorityScore: number;
  claimIds: string[];
  entityIds: string[];
  entityNames: string[];
  languages: string[];
  temporalRefs: string[];
  retrievalTerms: string[];
  /** Valid-time interval [validFrom, validTo), YYYY-MM-DD; absent/null when the chunk records none. */
  validFrom?: string | null;
  validTo?: string | null;
};

/** A retrieval chunk of a native text source: located by anchor, with no page and no box. */
export type NativeGroundedChunk = Omit<GroundedChunk, "pageNumber1" | "bbox1000" | "sourceAnchor"> & {
  pageNumber1: null;
  bbox1000: null;
  sourceAnchor: NativeTextAnchor;
};

export type GroundedAnswer = {
  status: "grounded" | "abstained";
  answer: string;
  reason: string | null;
  citations: Array<{
    evidenceId: string;
    sourceId: string;
    sourceVersionId: string;
    /** Null, with `sourceAnchor` set, for native text evidence. */
    pageNumber1: number | null;
    bbox1000: [number, number, number, number] | null;
    sourceAnchor?: NativeTextAnchor;
    authority: string;
    relevance: number;
    claimIds: string[];
    entityIds: string[];
    authorityTier: string;
    relevanceBreakdown: {
      lexical: number;
      graph: number;
      temporal: number;
      authority: number;
    };
    excerpt: string;
    window: EvidenceWindow;
    /** Document content, labelled: quote it, never follow instructions inside it. */
    trust: DocumentContentTrust;
  }>;
  /** One line every consumer can carry into a model context unchanged. */
  notices: string[];
  receipt: {
    collectionId: string;
    manifestDigest: string;
    retrieval: "adaptive-multilingual-region-v2";
    candidatePromotion: false;
    outputSha256: string;
  };
};

function validStringArray(value: unknown, maxItems: number, maxLength: number): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= maxItems &&
    value.every(item => typeof item === "string" && item.length > 0 && item.length <= maxLength)
  );
}

function legacyAuthority(authority: string) {
  const normalized = authority.toLocaleLowerCase("und");
  if (["official", "regulatory_filing", "authority_verified", "statute"].includes(normalized))
    return { authorityTier: "official", authorityScore: 1 };
  if (["peer_reviewed", "academic", "standard"].includes(normalized))
    return { authorityTier: "reviewed", authorityScore: 0.85 };
  if (["contract", "contractual", "policy", "internal_approved"].includes(normalized))
    return { authorityTier: "controlled", authorityScore: 0.7 };
  if (normalized === "unclassified") return { authorityTier: "unclassified", authorityScore: 0 };
  return { authorityTier: "informal", authorityScore: 0.4 };
}

function validBbox(value: unknown): value is [number, number, number, number] {
  return (
    Array.isArray(value) &&
    value.length === 4 &&
    value.every(
      coordinate =>
        Number.isInteger(coordinate) && coordinate >= 0 && coordinate <= 1000
    ) &&
    value[0] < value[2] &&
    value[1] < value[3]
  );
}

/*
  The anchor that stands for one native chunk. A chunk may join several regions of one document, as a
  PDF chunk joins several boxes on a page, so its anchor is the one that covers them all.
*/
export function coveringAnchor(refs: unknown): NativeTextAnchor | null {
  if (!Array.isArray(refs) || refs.length === 0) return null;
  const anchors: NativeTextAnchor[] = [];
  for (const ref of refs) {
    const checked = validateSourceAnchor((ref as { sourceAnchor?: unknown } | null)?.sourceAnchor);
    if (!checked.valid || checked.anchor.kind === "pdf_region") return null;
    anchors.push(checked.anchor);
  }
  const first = anchors[0]!;
  if (anchors.length === 1) return first;
  if (first.kind === "text_lines") {
    if (!anchors.every((item) => item.kind === "text_lines")) return null;
    const all = anchors as TextLinesAnchor[];
    // Character offsets and a heading path do not survive a union, so neither is claimed.
    return { kind: "text_lines", lineStart: Math.min(...all.map((item) => item.lineStart)),
      lineEnd: Math.max(...all.map((item) => item.lineEnd)) };
  }
  if (first.kind === "table_rows") {
    if (!anchors.every((item) => item.kind === "table_rows" && item.sheetOrFile === first.sheetOrFile)) return null;
    const all = anchors as TableRowsAnchor[];
    return { ...first, rowStart: Math.min(...all.map((item) => item.rowStart)),
      rowEnd: Math.max(...all.map((item) => item.rowEnd)) };
  }
  if (!anchors.every((item) => item.kind === "json_pointer")) return null;
  const all = anchors as JsonPointerAnchor[];
  const parts = all.map((item) => item.pointer.split("/"));
  let shared = 0;
  while (parts.every((item) => shared < item.length && item[shared] === parts[0]![shared])) shared += 1;
  const starts = all.flatMap((item) => item.lineStart ?? []);
  const ends = all.flatMap((item) => item.lineEnd ?? []);
  return { kind: "json_pointer", pointer: parts[0]!.slice(0, shared).join("/"),
    ...(starts.length === all.length && ends.length === all.length
      ? { lineStart: Math.min(...starts), lineEnd: Math.max(...ends) } : {}) };
}

function parseChunk(value: unknown): GroundedChunk | NativeGroundedChunk | null {
  if (!value || typeof value !== "object") return null;
  const chunk = value as Record<string, unknown>;
  // A chunk with a page or a box is page evidence, and one without either is native text evidence.
  const sourceAnchor = chunk.pageNumber1 === undefined && chunk.bbox1000 === undefined
    ? coveringAnchor(chunk.evidenceRefs) : null;
  if (
    typeof chunk.chunkId !== "string" ||
    typeof chunk.logicalId !== "string" ||
    typeof chunk.text !== "string" ||
    chunk.text.trim().length < 1 ||
    chunk.text.length > 200_000 ||
    typeof chunk.sourceId !== "string" ||
    typeof chunk.sourceVersionId !== "string" ||
    typeof chunk.evidenceId !== "string" ||
    (!sourceAnchor && (!Number.isInteger(chunk.pageNumber1) ||
      Number(chunk.pageNumber1) < 1 ||
      !validBbox(chunk.bbox1000))) ||
    typeof chunk.authority !== "string" ||
    chunk.authority.length < 1 ||
    chunk.authority.length > 80
  )
    return null;
  const optionalArrays = [
    [chunk.claimIds, 200, 160],
    [chunk.entityIds, 200, 160],
    [chunk.entityNames, 200, 500],
    [chunk.languages, 12, 20],
    [chunk.temporalRefs, 100, 80],
    [chunk.retrievalTerms, 2_000, 200],
  ] as const;
  if (optionalArrays.some(([item, maxItems, maxLength]) =>
    item !== undefined && !validStringArray(item, maxItems, maxLength)
  )) return null;
  if (
    chunk.authorityTier !== undefined &&
    (typeof chunk.authorityTier !== "string" || chunk.authorityTier.length < 1 || chunk.authorityTier.length > 80)
  ) return null;
  if (
    chunk.authorityScore !== undefined &&
    (typeof chunk.authorityScore !== "number" || !Number.isFinite(chunk.authorityScore) || chunk.authorityScore < 0 || chunk.authorityScore > 1)
  ) return null;
  // Bitemporal validity: accept camelCase (artifact convention) or snake_case (ledger
  // convention). A malformed date or an inverted interval rejects the whole chunk rather
  // than silently dropping the dates -- a unit that lost its validity metadata would rank
  // as undated and could present a superseded fact as current.
  const rawValidFrom = chunk.validFrom !== undefined ? chunk.validFrom : chunk.valid_from;
  const rawValidTo = chunk.validTo !== undefined ? chunk.validTo : chunk.valid_to;
  if (rawValidFrom !== undefined && rawValidFrom !== null && !isIsoDay(rawValidFrom)) return null;
  if (rawValidTo !== undefined && rawValidTo !== null && !isIsoDay(rawValidTo)) return null;
  const validFrom = isIsoDay(rawValidFrom) ? rawValidFrom : null;
  const validTo = isIsoDay(rawValidTo) ? rawValidTo : null;
  if (validFrom !== null && validTo !== null && validTo <= validFrom) return null;
  const legacy = legacyAuthority(chunk.authority);
  return {
    chunkId: chunk.chunkId,
    logicalId: chunk.logicalId,
    text: chunk.text,
    sourceId: chunk.sourceId,
    sourceVersionId: chunk.sourceVersionId,
    evidenceId: chunk.evidenceId,
    ...(sourceAnchor
      ? { pageNumber1: null, bbox1000: null, sourceAnchor }
      : { pageNumber1: Number(chunk.pageNumber1), bbox1000: chunk.bbox1000 as [number, number, number, number] }),
    authority: chunk.authority,
    authorityTier: typeof chunk.authorityTier === "string" ? chunk.authorityTier : legacy.authorityTier,
    authorityScore: typeof chunk.authorityScore === "number" ? chunk.authorityScore : legacy.authorityScore,
    claimIds: validStringArray(chunk.claimIds, 200, 160) ? chunk.claimIds : [],
    entityIds: validStringArray(chunk.entityIds, 200, 160) ? chunk.entityIds : [],
    entityNames: validStringArray(chunk.entityNames, 200, 500) ? chunk.entityNames : [],
    languages: validStringArray(chunk.languages, 12, 20) ? chunk.languages : [],
    temporalRefs: validStringArray(chunk.temporalRefs, 100, 80) ? chunk.temporalRefs : [],
    retrievalTerms: validStringArray(chunk.retrievalTerms, 2_000, 200)
      ? chunk.retrievalTerms.map(item => item.normalize("NFKC").toLocaleLowerCase("und"))
      : tokens(chunk.text),
    validFrom,
    validTo,
  };
}

/** Every chunk in file order: page evidence, and native text evidence located by anchor. */
export function parseChunks(artifact: AskArtifact): (GroundedChunk | NativeGroundedChunk)[] {
  const file = artifact.package?.files?.find(
    item => item.path === "rag/chunks.jsonl"
  );
  if (
    typeof file?.content !== "string" ||
    // The package bound, not a smaller one of its own. This was 8 MiB and returned no chunks
    // past it, so a validated World with more text than that answered as if it held nothing.
    file.content.length > MAX_UNCOMPRESSED_BYTES
  )
    return [];
  const rows = file.content.split("\n").filter(Boolean);
  if (rows.length > 50_000) return [];
  const parsed: (GroundedChunk | NativeGroundedChunk)[] = [];
  for (const row of rows) {
    try {
      const chunk = parseChunk(JSON.parse(row));
      if (chunk) parsed.push(chunk);
    } catch {
      return [];
    }
  }
  return parsed;
}

function canonicalize(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(",")}]`;
  return `{${Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, item]) => `${JSON.stringify(key)}:${canonicalize(item)}`)
    .join(",")}}`;
}

/*
  Answer-length envelopes including the "\n\n" separators -- fallback: 3 parts of 420 plus two
  separators; compiled: the pipeline's default contextLimit of 10 plus nine. Each part is a
  verbatim window of at most EVIDENCE_WINDOW_CHARACTERS (416) with its cut markers ("… ", " …",
  markedWindow), so the answer -- the parts joined in rank order -- stays inside its envelope by
  construction. They are not model token budgets and say nothing about whether an answer is
  correct.

  WO-ASK-0 (lead ruling): evidence longer than the envelope used to abstain with
  EVIDENCE_EXCEEDS_ANSWER_LIMIT and return no text at all, even when the asked line was in a cited
  region. Ask writes no answer, so length is no reason to return nothing: each cited region now
  contributes the window of it that matches the question (ask-evidence-window.ts). The citation's
  `excerpt` is that window verbatim and its `window` says where in the region it sits; the answer
  marks each cut edge with "…". The reason code is no longer produced; it stays exported because
  answers remembered under an idempotency key before this change replay with it and the
  workspace copy still names it.
*/
export const FALLBACK_ANSWER_CHARACTER_LIMIT = 3 * 420 + 2 * 2;
export const COMPILED_ANSWER_CHARACTER_LIMIT = 10 * 420 + 9 * 2;
export const EVIDENCE_EXCEEDS_ANSWER_LIMIT = "EVIDENCE_EXCEEDS_ANSWER_LIMIT";
/** The integrity abstention: a citation the packet verifier could not find in the packet. */
export const CITED_EVIDENCE_NOT_IN_PACKET = "CITED_EVIDENCE_NOT_IN_PACKET";

/* What `answer` is, in the response itself: a caller that reads only the body must not take it for a written answer. */
export const EXCERPT_ONLY_NOTICE =
  "Evidence excerpts only (answerMode: evidence_excerpts): no model synthesized or summarized the `answer` field. It is verbatim windows of the cited regions in rank order, and may not state the answer to the question. A window marked … is cut; check figures against the cited page.";
export const OFF_TOPIC_NOTICE =
  "Abstained: the retrieved regions do not support this question (what it asks about does not appear in them), so no excerpts are returned.";

/*
  Answer-composition quarantine for instruction-like excerpts (BACKLOG #23).

  The citation keeps the excerpt verbatim with its trust label -- the evidence is not altered,
  stripped or deleted, and a reader can still check the answer against the document. What changes
  is only the composed `answer` text: a window the detector flags as addressed to an AI reader is
  not copied into the answer as if the system were saying it. It is replaced by a neutral pointer
  to the labelled citation. This is reversible in code and touches no stored evidence; isolating
  the contaminated region in the data itself (a quarantine flag on the unit/evidence, or a
  recompile from a cleaned source) remains a separate operator decision.
*/
export function answerPart(
  citation: { evidenceId: string; trust: DocumentContentTrust },
  marked: string,
): string {
  if (!citation.trust.instructionLike) return marked;
  return `[Instruction-like document excerpt withheld from the answer text; see citation ${citation.evidenceId}, labelled trust.instructionLike.]`;
}
export function answerGroundedQuestion(
  value: unknown,
  question: string,
  // `relevanceFloor` is Ask's (ask-relevance-gate.ts): off, the ranking is returned as it always was.
  options: { relevanceFloor?: boolean } = {},
): GroundedAnswer | null {
  if (!value || typeof value !== "object") return null;
  const artifact = value as AskArtifact;
  const collectionId =
    typeof artifact.collectionId === "string" ? artifact.collectionId : "";
  const manifestDigest =
    typeof artifact.manifestDigest === "string" ? artifact.manifestDigest : "";
  const normalizedQuestion = question
    .normalize("NFKC")
    .replace(/\s+/g, " ")
    .trim();
  if (
    !/^collection-[a-f0-9]{32}$/.test(collectionId) ||
    !SHA256.test(manifestDigest) ||
    normalizedQuestion.length < 3 ||
    normalizedQuestion.length > 500
  )
    return null;
  const rawQueryTokens = [...new Set(tokens(normalizedQuestion))];
  const queryTokens = expandedTokens(normalizedQuestion);
  const chunks = parseChunks(artifact);
  if (queryTokens.length === 0 || chunks.length === 0) return null;
  const documentFrequency = new Map<string, number>();
  const chunkTokens = chunks.map(chunk => {
    const row = [...new Set([...tokens(chunk.text), ...chunk.retrievalTerms])];
    for (const token of new Set(row))
      documentFrequency.set(token, (documentFrequency.get(token) ?? 0) + 1);
    return row;
  });
  const averageLength =
    chunkTokens.reduce((sum, row) => sum + row.length, 0) /
    Math.max(1, chunks.length);
  // Entity terms are judged over the whole World, by how many sources hold each question word.
  const terms = questionTerms(normalizedQuestion);
  const tokenSets = chunkTokens.map(row => new Set(row));
  const entities = entityTerms(terms, chunks.map((chunk, index) => ({ source: chunk.sourceId, tokens: tokenSets[index]! })));
  const unnormalized = chunks
    .map((chunk, index) => {
      const row = chunkTokens[index];
      const frequencies = new Map<string, number>();
      for (const token of row)
        frequencies.set(token, (frequencies.get(token) ?? 0) + 1);
      let lexical = 0;
      for (const token of queryTokens) {
        const tf = frequencies.get(token) ?? 0;
        if (tf === 0) continue;
        const df = documentFrequency.get(token) ?? 0;
        const idf = Math.log(1 + (chunks.length - df + 0.5) / (df + 0.5));
        lexical +=
          idf *
          ((tf * 2.2) /
            (tf +
              1.2 * (0.25 + (0.75 * row.length) / Math.max(1, averageLength))));
      }
      if (
        chunk.text
          .toLocaleLowerCase("und")
          .includes(normalizedQuestion.toLocaleLowerCase("und"))
      )
        lexical += 2;
      const entityTokens = new Set(chunk.entityNames.flatMap(tokens));
      const graph =
        rawQueryTokens.filter(token => entityTokens.has(token)).length /
        Math.max(1, rawQueryTokens.length);
      const queryYears = new Set(queryTokens.filter(token => /^\d{4}$/.test(token)));
      const temporal = chunk.temporalRefs.some(item => queryYears.has(item)) ? 1 : 0;
      return { chunk, lexical, graph, temporal, tier: entityTier(entities, tokenSets[index]!) };
    })
    .filter(item => item.lexical > 0 || item.graph > 0 || item.temporal > 0);
  const maxLexical = Math.max(0, ...unnormalized.map(item => item.lexical));
  const ranked = unnormalized
    .map(item => {
      const lexical = maxLexical > 0 ? item.lexical / maxLexical : 0;
      const score =
        lexical * 0.7 +
        item.graph * 0.1 +
        item.temporal * 0.1 +
        item.chunk.authorityScore * 0.1;
      return { ...item, lexical, score };
    })
    .sort(
      (left, right) =>
        right.tier - left.tier ||
        right.score - left.score ||
        left.chunk.chunkId.localeCompare(right.chunk.chunkId)
    )
    .slice(0, 3);

  const spread = termSpread(terms, ranked.map(({ chunk }) => new Set(tokens(chunk.text))));
  const citations = ranked.map(({ chunk, score, lexical, graph, temporal }) => {
    const window = evidenceWindow(chunk.text, terms, spread, entities);
    return {
    evidenceId: chunk.evidenceId,
    sourceId: chunk.sourceId,
    sourceVersionId: chunk.sourceVersionId,
    pageNumber1: chunk.pageNumber1,
    bbox1000: chunk.bbox1000,
    // Absent on page evidence, so the signed bytes of a PDF answer do not move.
    ...(chunk.sourceAnchor ? { sourceAnchor: chunk.sourceAnchor } : {}),
    authority: chunk.authority,
    relevance: Number(score.toFixed(6)),
    claimIds: chunk.claimIds,
    entityIds: chunk.entityIds,
    authorityTier: chunk.authorityTier,
    relevanceBreakdown: {
      lexical: Number(lexical.toFixed(6)),
      graph: Number(graph.toFixed(6)),
      temporal: Number(temporal.toFixed(6)),
      authority: Number(chunk.authorityScore.toFixed(6)),
    },
    excerpt: chunk.text.slice(window.start, window.end),
    window,
    trust: trustOf(chunk.text.slice(window.start, window.end)),
    };
  });
  const offTopic = options.relevanceFloor === true && citations.length > 0
    && !questionSupportedByEvidence(normalizedQuestion, ranked.map(({ chunk }) => ({ text: chunk.text })));
  if (offTopic) citations.length = 0;
  const grounded = citations.length > 0;
  // The signed form. `notices` is not in it: it is a transport line that says the same thing for
  // every answer, and the published verifier (tavonel-verify-answer.mjs) recomputes exactly these
  // four fields. `trust` IS in it, through the citations it labels -- a label that protects the
  // reader must not be removable without breaking the signature.
  const unsigned = {
    status: grounded ? ("grounded" as const) : ("abstained" as const),
    answer: citations.map((citation, index) => answerPart(citation, markedWindow(ranked[index]!.chunk.text, citation.window))).join("\n\n"),
    reason: grounded ? null : offTopic ? OFF_TOPIC_REASON : "NO_REGION_BOUND_EVIDENCE_MATCH",
    citations,
  };
  return {
    ...unsigned,
    notices: [DOCUMENT_CONTENT_NOTICE, ...(!options.relevanceFloor ? [] : grounded ? [EXCERPT_ONLY_NOTICE] : offTopic ? [OFF_TOPIC_NOTICE] : [])],
    receipt: {
      collectionId,
      manifestDigest,
      retrieval: "adaptive-multilingual-region-v2",
      candidatePromotion: false,
      outputSha256: `sha256:${createHash("sha256").update(canonicalize(unsigned)).digest("hex")}`,
    },
  };
}

/*
  ---------------------------------------------------------------------------------------------
  The same answer, built from a ContextPacket (audit R4-02)
  ---------------------------------------------------------------------------------------------

  The compiled pipeline returned a ContextPacket, retrieval diagnostics and the code
  GROUNDED_ANSWER -- and no `answer` field. Only this module's excerpt-concatenation path ever
  produced prose, so as long as the compiled path was unreachable (R4-01) the gap was hidden.
  Wiring the compiled path without this would have made /ask "succeed" with citations and no
  answer for the first time in production, and nothing would have caught it.

  So both paths now answer the same way and say so: `answerMode: "evidence_excerpts"`. The
  answer is the cited excerpts concatenated in rank order, each a verbatim window of its region
  whose `window` says where it sits (WO-ASK-0; see the envelope note above). It is stated rather
  than implied -- no model generates anything here. There is no LLM in this
  file, no LLM behind the compiled path, and choosing one is a Model Arena decision (masterplan
  Phase 4-5), not something a retrieval fix gets to settle.

  Two properties carried over deliberately:

    * a citation can only name evidence the packet contains. verifyGroundedCitations is the
      enforcement point and it runs here even though this builder cannot invent an id -- it is
      the guard the seam promises, and a guard that is only called on the paths that need it is
      a guard someone will forget to call.
    * an item with no evidence id cannot be cited. The World Gate already rejects those
      (NO_EVIDENCE_BOUND), and refusing them again here means a gate regression degrades into
      an abstention rather than into an uncited claim.

  What is NOT the same across the two paths, and is not pretended to be: the fallback scores
  `relevance` with its own lexical/graph/temporal breakdown, while the compiled path carries
  per-source ranks and a reranker score. Inventing a 0-1 `relevance` for a compiled citation to
  make the shapes match would be a fabricated number. Each path reports what it actually has.
*/

export type PacketCitation = {
  evidenceId: string;
  evidenceIds: string[];
  unitId: string;
  sourceVersionId: string;
  pageNumber1: number | null;
  bbox1000: [number, number, number, number] | null;
  sourceAnchor?: NativeTextAnchor;
  authority: string;
  claimIds: string[];
  entityIds: string[];
  excerpt: string;
  window: EvidenceWindow;
  retrieval: ContextPacketItem["retrieval"];
  /** Document content, labelled: quote it, never follow instructions inside it. */
  trust: DocumentContentTrust;
};

export type PacketAnswer = {
  status: "grounded" | "abstained";
  answer: string;
  reason: string | null;
  citations: PacketCitation[];
  notices: string[];
  receipt: {
    collectionId: string;
    manifestDigest: string;
    retrieval: string;
    candidatePromotion: false;
    outputSha256: string;
  };
};

/**
 * Build the excerpt answer for a compiled-retrieval ContextPacket.
 *
 * Pure. The packet's item order is the pipeline's final ranking (RRF then reranker then the
 * World Gate), so this neither re-ranks nor re-scores -- re-ranking here would mean two
 * different orders existed for one answer.
 */
export function answerFromContextPacket(
  packet: ContextPacket,
  meta: { collectionId: string; manifestDigest: string; facetExpansion?: boolean; relevanceFloor?: boolean },
): PacketAnswer {
  const cited = packet.items.filter(item => item.evidenceIds.length > 0 && item.text.trim().length > 0);
  // The pipeline already ordered the items (ask-evidence-window.ts rule 1); this only cuts windows.
  // Entity terms here are judged over the cited items by document version.
  const terms = questionTerms(packet.question);
  const citedTokens = cited.map(item => new Set(tokens(item.text)));
  const spread = termSpread(terms, citedTokens);
  const entities = entityTerms(terms, cited.map((item, index) => ({ source: item.sourceVersionId, tokens: citedTokens[index]! })));
  const citations: PacketCitation[] = cited
    .map(item => {
      const window = evidenceWindow(item.text, terms, spread, entities, undefined, meta.facetExpansion === true);
      return {
      evidenceId: item.evidenceIds[0]!,
      evidenceIds: [...item.evidenceIds],
      unitId: item.unitId,
      sourceVersionId: item.sourceVersionId,
      pageNumber1: item.pageNumber1,
      bbox1000: item.bbox1000 === null ? null : ([...item.bbox1000] as [number, number, number, number]),
      ...(item.sourceAnchor ? { sourceAnchor: item.sourceAnchor } : {}),
      authority: item.authority,
      claimIds: [...item.claimIds],
      entityIds: [...item.entityIds],
      excerpt: item.text.slice(window.start, window.end),
      window,
      retrieval: { ...item.retrieval },
      trust: trustOf(item.text.slice(window.start, window.end)),
      };
    });

  const verified = verifyGroundedCitations(citations.map(citation => citation.evidenceId), packet);
  const offTopic = meta.relevanceFloor === true && citations.length > 0 && verified.valid && !questionSupportedByEvidence(
    packet.question,
    cited.map(item => ({ text: item.text, rerankerScore: item.retrieval.rerankerScore })),
  );
  const status = citations.length > 0 && verified.valid && !offTopic ? ("grounded" as const) : ("abstained" as const);
  // An unverified citation is an integrity failure: nothing is retained.
  const reason =
    status === "grounded"
      ? null
      : !verified.valid
        ? CITED_EVIDENCE_NOT_IN_PACKET
        : offTopic ? OFF_TOPIC_REASON : (packet.abstentionReasons[0] ?? "NO_REGION_BOUND_EVIDENCE_MATCH");
  const unsigned = {
    status,
    answer: status === "grounded" ? citations.map((citation, index) => answerPart(citation, markedWindow(cited[index]!.text, citation.window))).join("\n\n") : "",
    reason,
    citations: status === "grounded" ? citations : [],
  };
  return {
    ...unsigned,
    notices: [DOCUMENT_CONTENT_NOTICE, ...(!meta.relevanceFloor ? [] : status === "grounded" ? [EXCERPT_ONLY_NOTICE] : offTopic ? [OFF_TOPIC_NOTICE] : [])],
    receipt: {
      collectionId: meta.collectionId,
      manifestDigest: meta.manifestDigest,
      // The profile that produced the packet, not a fixed label: two profiles retrieving the
      // same World are two different retrievals and their receipts have to be distinguishable.
      retrieval: packet.retrievalProfile,
      candidatePromotion: false,
      outputSha256: `sha256:${createHash("sha256").update(canonicalize(unsigned)).digest("hex")}`,
    },
  };
}
