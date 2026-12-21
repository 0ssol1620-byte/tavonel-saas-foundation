import { tokens } from "./lexical-tokens";
import { SOTA_SEMANTIC_ANCHOR_K } from "./sota-fusion";

/*
  Anchor-3 dynamic packing for the SOTAWIRE measurement arm (research Patch 5).

  The cross-encoder rerank stage hands over a ranked list of candidates, but the
  reader has a fixed small token budget (1,000-1,450 tokens). Two failure modes
  survive plain top-K truncation:

    1. Near-duplicate clusters (cosine >= 0.88 on the embedding vectors) can take
       several of the limited slots with the same statement.
    2. Low-relevance candidates (below tau_min = 0.25) take slots ahead of better
       evidence and dilute the context the reader actually needs.

  This module composes five deterministic steps:

    1. Pin up to Anchor-3 candidates first (highest cross-encoder scores; the
       caller already excludes stubs shorter than 20 chars).
    2. Pack the caller's preferred order (backfillIds, e.g. the MMR top-K) next,
       regardless of tau_min. A candidate the caller's relevance+diversity
       selection already chose must not lose its slot to a non-preferred
       candidate that merely clears an uncalibrated absolute floor: on Wave 2 R2
       q-a10, eight non-anchor passages cleared 0.25 (several content-free FIG.
       stubs) and took eight of ten slots, leaving one backfill slot and dropping
       the wheel 14/15 passages that the MMR selection had ranked into the
       top-10.
    3. Greedily pack the remaining candidates in rerank order, deferring any
       non-anchor whose normalized reranker probability is below tau_min.
    4. Backfill free slots (up to the limit) from the deferred candidates in
       rank order. tau_min orders candidates; it never empties a slot.
       bge-reranker-base raw scores are not calibrated to an absolute floor: as a
       hard drop, 0.25 removed every non-anchor on 9 of 20 canary questions.
    5. Drop any candidate whose cosine similarity to an already-selected
       candidate is >= duplicateCosineThreshold (0.88), and skip candidates that
       would exceed the token budget (per-unit overhead 16 tokens). A
       near-duplicate is kept when it carries a figure label (FIG. 2a) or
       reference numeral (wheels 14 and 15) that the kept candidate lacks:
       drawing and callout passages differ mainly by those references, so
       embedding similarity must not collapse them.

  Filing boilerplate (cover page, signature block, bare exhibit list, 8-K checkbox
  framing, Date of Report line) can outscore the body of a filing while carrying
  little of its content. Such an anchor is deprioritized, not discarded: one
  substantive substitute per boilerplate anchor is promoted (best reranker
  probability first) and packed ahead of it. Demoted boilerplate anchors stay
  exempt from tau_min but are packed after the caller's preferred order and the
  other candidates, so they cannot spend the packing budget that preferred or
  substantive units need; they still enter when slots and budget allow.

  Embedding vectors are preferred for the cosine check. When the caller has no
  usable vectors (missing/unavailable embeddings), the module falls back to a
  deterministic token-frequency cosine over the same text so near-identical
  chunks are still suppressed; it never treats a missing vector as a duplicate.
  Reranker scores are accepted either as an already-normalized probability in
  [0, 1] (TEI / Workers AI adapters) or as a raw logit outside that range, which
  is mapped through the logistic sigmoid.
*/

/** Anchor slots pinned ahead of the greedy pack. Matches SOTA_SEMANTIC_ANCHOR_K (3). */
export const ANCHOR_PACKING_ANCHOR_K = SOTA_SEMANTIC_ANCHOR_K;

/** Default reader token budget for the packed context. */
export const ANCHOR_PACKING_TOKEN_BUDGET = 1250;

/** Default first-pass score floor for non-anchor candidates. */
export const ANCHOR_PACKING_TAU_MIN = 0.25;

/** Slots backfilled past the score floor when the caller sets no limit. */
export const ANCHOR_PACKING_MIN_KEEP = 10;

/** Default cosine threshold at or above which a candidate is a near-duplicate. */
export const ANCHOR_PACKING_DUP_COSINE_THRESHOLD = 0.88;

/** Per-unit framing overhead added to the estimated text token count. */
export const ANCHOR_PACKING_PER_UNIT_TOKEN_OVERHEAD = 16;

export type AnchorPackingCandidate = {
  id: string;
  text: string;
  /** Cross-encoder score: probability in [0, 1] or raw logit; null/undefined means unscored. */
  rerankScore: number | null | undefined;
  /** Optional unit embedding for the cosine duplicate check. */
  embedding?: readonly number[] | null;
};

export type AnchorPackingOptions = {
  /** Candidate ids exempt from tau_min; filing boilerplate among them is demoted behind preferred and other candidates. */
  anchorIds?: readonly string[];
  /**
   * Caller's preferred order (e.g. the MMR top-K). Listed candidates are packed
   * right after the anchors ahead of the tau_min floor and keep this order;
   * candidates not listed keep rank order and remain subject to tau_min.
   */
  backfillIds?: readonly string[];
  /**
   * Best candidate of each decomposed aspect (sub-question / formula operand), in aspect order. A multi-part
   * question needs one unit per part; a rank-ordered pack lets the first part's units spend the whole budget
   * (Wave 2 R5 q-c03: three revenue/segment tables took 1228 of 1250 tokens, the unit holding the second input
   * of the ratio was dropped by budget). Aspect winners are packed right after the anchors, ahead of the caller's
   * preferred order and of tau_min. Ids that are absent, repeated or already anchors are ignored.
   */
  aspectIds?: readonly string[];
  /**
   * Query-focused compaction hook. When an anchor or aspect winner does not fit the remaining budget, the packer
   * asks for a shorter form of that unit instead of dropping it: `fits(text)` says whether a candidate text fits
   * the remaining budget; return null to decline. When an aspect winner cannot fit even compacted, already-packed
   * units larger than ANCHOR_PACKING_COMPACT_MIN_TOKENS are compacted (largest first) to make room. Never called
   * for units that fit, so a pack with no budget pressure is identical to one without the hook.
   */
  compact?: (id: string, fits: (text: string) => boolean) => string | null;
  tokenBudget?: number;
  tauMin?: number;
  duplicateCosineThreshold?: number;
  /**
   * Optional hard slot cap (e.g. the API contextLimit), also the backfill target.
   * Unset = no slot cap, backfill up to ANCHOR_PACKING_MIN_KEEP.
   */
  limit?: number;
};

export type AnchorPackingResult = {
  selectedIds: string[];
  anchorsSelected: string[];
  usedTokens: number;
  /** Below-tauMin candidates that were not backfilled because no slot was left. */
  droppedByTauMinIds: string[];
  droppedByDuplicateIds: string[];
  droppedByBudgetIds: string[];
  /** Compacted reader text by unit id, for units packed in a shortened form. Empty when nothing was compacted. */
  compactedTextById: Record<string, string>;
};

/** A packed unit must exceed this many tokens before it is compacted to make room for an aspect winner. */
export const ANCHOR_PACKING_COMPACT_MIN_TOKENS = 150;
/**
 * Room an aspect winner needs to be useful in compacted form (title, table header and a few matching rows). Making
 * room stops as soon as this much is free, so already-packed units are cut no more than necessary. Measured on the
 * OCR text of the two Wave 2 R5 q-c03 statements (page title block + header rows + one row): the row the ratio needs
 * survives from 79 (balance sheet) and 88 (income statement) tokens, so 100 leaves a margin; at the earlier 80 the
 * income statement kept its header and no revenue row.
 */
export const ANCHOR_PACKING_MIN_COMPACT_ROOM = 100;
/** A unit compacted to make room is cut to at most this fraction of its original cost. */
const MAKE_ROOM_COST_FRACTION = 0.6;

/** Shortest text that may be promoted into a vacated anchor slot (same floor as the pipeline's anchors). */
const SUBSTITUTE_ANCHOR_MIN_CHARS = 20;

/** Prose longer than this under an exhibit heading is treated as substantive content. */
const EXHIBIT_LIST_MAX_PROSE_CHARS = 200;

/**
 * True for SEC filing framing: a cover page, a signature block, an exhibit list
 * with no narrative, the Form 8-K checkbox instructions, or a bare Date of
 * Report line. A unit that also carries an Item other than 9.01 is never
 * boilerplate, so a chunk that merges framing with body text keeps its rank.
 */
export function isFilingBoilerplate(text: string): boolean {
  if (/^[#\s]*Item\s+(?!9\.01)\d{1,2}\.\d{2}/im.test(text)) return false;
  const head = text.replace(/^[#*\s]+/, "");
  if (/^UNITED\s+STATES[#*\s]+SECURITIES\s+AND\s+EXCHANGE\s+COMMISSION/i.test(head)) return true;
  if (/^SIGNATURES?\b[\s\S]{0,80}?Pursuant\s+to\s+the\s+requirements\s+of/i.test(head)) return true;
  if (/^Check\s+the\s+appropriate\s+box\s+below\s+if\s+the\s+Form\s+(?:8-K|10-K|10-Q)\s+filing\b/i.test(head)) return true;
  if (/^Date\s+of\s+Report(?:\s*\([^)\n]*\))?\s*:[^\n]*(?:\n\s*)?$/i.test(head)) return true;
  if (!/^(?:Item\s+9\.01\b|EXHIBIT\s+INDEX\b)/i.test(head)) return false;
  const prose = head
    .split("\n")
    .filter((line) => !/^\s*(?:\||#|Item\s+9\.01|Financial\s+Statements\s+and\s+Exhibits|EXHIBIT\s+INDEX|\(d\)\s*Exhibits)/i.test(line))
    .join(" ")
    .trim();
  return prose.length <= EXHIBIT_LIST_MAX_PROSE_CHARS;
}

function isFiniteVector(vector: readonly number[] | null | undefined): vector is readonly number[] {
  return Array.isArray(vector) && vector.length > 0 && vector.every((value) => typeof value === "number" && Number.isFinite(value));
}

/** Cosine similarity; empty, mismatched-dimension or non-finite vectors are incomparable and return 0. */
export function cosineSimilarity(
  left: readonly number[] | null | undefined,
  right: readonly number[] | null | undefined,
): number {
  if (!isFiniteVector(left) || !isFiniteVector(right) || left.length !== right.length) return 0;
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]!;
    const b = right[index]!;
    dot += a * b;
    leftNorm += a * a;
    rightNorm += b * b;
  }
  if (leftNorm === 0 || rightNorm === 0) return 0;
  return dot / (Math.sqrt(leftNorm) * Math.sqrt(rightNorm));
}

/**
 * Normalize a reranker score to a [0, 1] probability. Hosted adapters with
 * normalized outputs already emit probabilities; raw logits are passed through
 * the logistic sigmoid (the convention of the reference recipe).
 */
export function rerankProbability(score: number | null | undefined): number {
  if (typeof score !== "number" || !Number.isFinite(score)) return 0;
  if (score >= 0 && score <= 1) return score;
  if (score >= 700) return 1;
  if (score <= -700) return 0;
  return 1 / (1 + Math.exp(-score));
}

const CJK_CHAR_PATTERN = /[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/gu;

/**
 * Deterministic budget token estimator (no model tokenizer is loaded in the
 * request runtime): CJK characters count one token each and the remaining text
 * is charged at four characters per token. The four-chars-per-token density
 * matches the reader's context estimate and typical BPE tokenization. Charging
 * every ASCII symbol (`|`, `*`, `-`, punctuation) as its own token instead
 * overcharged Markdown tables by ~1.6x, so the packer rejected high-ranked
 * table units while lower-ranked prose filled the remaining budget (Wave 2 R2
 * q-d05: five financial table units dropped by budget).
 */
export function estimateTokenCount(text: string): number {
  let cjk = 0;
  const rest = text.replace(CJK_CHAR_PATTERN, () => {
    cjk += 1;
    return "";
  }).trim();
  return cjk + (rest.length === 0 ? 0 : Math.ceil(rest.length / 4));
}

/** Token cost charged against the packing budget for one candidate. */
export function anchorPackingTokenCost(text: string): number {
  return estimateTokenCount(text) + ANCHOR_PACKING_PER_UNIT_TOKEN_OVERHEAD;
}

function tokenFrequencyVector(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const token of tokens(text)) counts.set(token, (counts.get(token) ?? 0) + 1);
  return counts;
}

function sparseCosine(left: ReadonlyMap<string, number>, right: ReadonlyMap<string, number>): number {
  if (left.size === 0 || right.size === 0) return 0;
  const [smaller, larger] = left.size <= right.size ? [left, right] : [right, left];
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (const value of left.values()) leftNorm += value * value;
  for (const value of right.values()) rightNorm += value * value;
  for (const [token, value] of smaller) {
    const other = larger.get(token);
    if (other !== undefined) dot += value * other;
  }
  if (leftNorm === 0 || rightNorm === 0) return 0;
  return dot / (Math.sqrt(leftNorm) * Math.sqrt(rightNorm));
}

/** Token-frequency cosine, used only when embeddings are unavailable. */
export function textCosineSimilarity(left: string, right: string): number {
  return sparseCosine(tokenFrequencyVector(left), tokenFrequencyVector(right));
}

const FIGURE_REFERENCE_PATTERN = /\bfig(?:ure)?s?\.?\s*(\d+[a-z]?)\b/gi;
const REFERENCE_NUMERAL_PATTERN = /(\d{1,4})(?![A-Za-z0-9_]|[.,]\d)/g;
const REFERENCE_NUMERAL_BLOCKER = /[A-Za-z0-9_.,]/;

/**
 * Figure labels ("FIG. 2a") and reference numerals ("wheels 14 and 15") that
 * distinguish drawing/callout passages with near-identical prose. Numbers inside
 * a figure label are not counted again as reference numerals.
 */
function referenceTokens(text: string): ReadonlySet<string> {
  const refs = new Set<string>();
  const residual = text.replace(FIGURE_REFERENCE_PATTERN, (_match, label: string) => {
    refs.add(`fig:${label.toLowerCase()}`);
    return " ";
  });
  for (const match of residual.matchAll(REFERENCE_NUMERAL_PATTERN)) {
    const index = match.index ?? 0;
    if (index > 0 && REFERENCE_NUMERAL_BLOCKER.test(residual[index - 1])) continue;
    refs.add(`num:${match[1]}`);
  }
  return refs;
}

const LIST_ITEM_LINE = /^\s*(?:[-•*–—]|\d+[.)])\s+(.+?)\s*$/u;

/** Normalized list-item lines (bullets/numbered items) long enough to carry a distinct fact. */
function listItemTexts(text: string): string[] {
  const items: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const match = LIST_ITEM_LINE.exec(line);
    if (!match) continue;
    const normalized = match[1]!.toLowerCase().replace(/\s+/g, " ").trim();
    if (normalized.length >= 12) items.push(normalized);
  }
  return items;
}

/**
 * True when `candidate` adds a bullet/numbered list item that no picked candidate's text
 * contains. Two chunks that share a lead-in and boilerplate but carry different list entries
 * are different aspects, not near-duplicates (Wave 2 R4 q-d02: pages 34 and 36 both list
 * "One-time COVID-19 vaccine manufacturing exit related costs ... currency impacts ..." with
 * different segment drivers). Without this, cosine dedup can drop the whole second list.
 */
function introducesListItem(candidate: AnchorPackingCandidate, picked: AnchorPackingCandidate): boolean {
  const items = listItemTexts(candidate.text);
  if (items.length === 0) return false;
  const pickedText = picked.text.toLowerCase().replace(/\s+/g, " ");
  return items.some((item) => !pickedText.includes(item));
}

function assertOptions(options: AnchorPackingOptions): Required<Omit<AnchorPackingOptions, "limit" | "compact">> & { limit?: number; compact?: AnchorPackingOptions["compact"] } {
  const tokenBudget = options.tokenBudget ?? ANCHOR_PACKING_TOKEN_BUDGET;
  if (!Number.isInteger(tokenBudget) || tokenBudget < 1) {
    throw new Error("anchor packing tokenBudget must be a positive integer");
  }
  const tauMin = options.tauMin ?? ANCHOR_PACKING_TAU_MIN;
  if (!Number.isFinite(tauMin) || tauMin <= 0 || tauMin > 1) {
    throw new Error("anchor packing tauMin must be a finite number in (0, 1]");
  }
  const duplicateCosineThreshold = options.duplicateCosineThreshold ?? ANCHOR_PACKING_DUP_COSINE_THRESHOLD;
  if (!Number.isFinite(duplicateCosineThreshold) || duplicateCosineThreshold <= 0 || duplicateCosineThreshold > 1) {
    throw new Error("anchor packing duplicateCosineThreshold must be a finite number in (0, 1]");
  }
  if (options.limit !== undefined && (!Number.isInteger(options.limit) || options.limit < 0)) {
    throw new Error("anchor packing limit must be a non-negative integer");
  }
  return {
    anchorIds: options.anchorIds ?? [],
    backfillIds: options.backfillIds ?? [],
    aspectIds: options.aspectIds ?? [],
    ...(options.compact !== undefined ? { compact: options.compact } : {}),
    tokenBudget,
    tauMin,
    duplicateCosineThreshold,
    ...(options.limit !== undefined ? { limit: options.limit } : {}),
  };
}

export function selectAnchorPacked(
  candidates: readonly AnchorPackingCandidate[],
  options: AnchorPackingOptions = {},
): AnchorPackingResult {
  const { anchorIds, backfillIds, aspectIds, compact, tokenBudget, tauMin, duplicateCosineThreshold, limit } = assertOptions(options);
  const byId = new Map<string, AnchorPackingCandidate>();
  for (const candidate of candidates) {
    if (!byId.has(candidate.id)) byId.set(candidate.id, candidate);
  }

  const pinned = [...new Set(anchorIds)]
    .map((id) => byId.get(id))
    .filter((candidate): candidate is AnchorPackingCandidate => candidate !== undefined);
  const demoted = pinned.filter((candidate) => isFilingBoilerplate(candidate.text));
  const substitutes = [...byId.values()]
    .filter((candidate) => !pinned.includes(candidate)
      && candidate.text.trim().length >= SUBSTITUTE_ANCHOR_MIN_CHARS
      && !isFilingBoilerplate(candidate.text))
    .sort((left, right) => rerankProbability(right.rerankScore) - rerankProbability(left.rerankScore))
    .slice(0, demoted.length);
  const anchors = [...pinned.filter((candidate) => !demoted.includes(candidate)), ...substitutes];

  const anchorSet = new Set([...anchors, ...demoted]);
  const nonAnchors = [...byId.values()].filter((candidate) => !anchorSet.has(candidate));
  // The caller's preferred order is packed ahead of the tau floor. Ignore ids
  // that are absent, repeated, or already handled as anchors.
  const aspects = [...new Set(aspectIds)]
    .map((id) => byId.get(id))
    .filter((candidate): candidate is AnchorPackingCandidate => candidate !== undefined && !anchorSet.has(candidate)
      && candidate.text.trim().length >= SUBSTITUTE_ANCHOR_MIN_CHARS);
  const aspectSet = new Set(aspects);
  const preferred = [...new Set(backfillIds)]
    .map((id) => byId.get(id))
    .filter((candidate): candidate is AnchorPackingCandidate => candidate !== undefined && !anchorSet.has(candidate) && !aspectSet.has(candidate));
  const preferredSet = new Set(preferred);

  const ordered: Array<{ candidate: AnchorPackingCandidate; isAnchor: boolean; isPreferred: boolean; isAspect: boolean }> = [
    ...anchors.map((candidate) => ({ candidate, isAnchor: true, isPreferred: false, isAspect: false })),
    ...aspects.map((candidate) => ({ candidate, isAnchor: false, isPreferred: true, isAspect: true })),
    ...preferred.map((candidate) => ({ candidate, isAnchor: false, isPreferred: true, isAspect: false })),
    ...nonAnchors
      .filter((candidate) => !preferredSet.has(candidate) && !aspectSet.has(candidate))
      .map((candidate) => ({ candidate, isAnchor: false, isPreferred: false, isAspect: false })),
    // Demoted boilerplate anchors are exempt from tau_min but come last, so
    // they cannot preempt the preferred order or substantive units' budget.
    ...demoted.map((candidate) => ({ candidate, isAnchor: true, isPreferred: false, isAspect: false })),
  ];

  const useEmbeddings = ordered.length > 0 && ordered.every(({ candidate }) => isFiniteVector(candidate.embedding));
  const sparseById = new Map<string, Map<string, number>>();
  if (!useEmbeddings) {
    for (const { candidate } of ordered) sparseById.set(candidate.id, tokenFrequencyVector(candidate.text));
  }

  const similarity = (left: AnchorPackingCandidate, right: AnchorPackingCandidate): number =>
    useEmbeddings
      ? cosineSimilarity(left.embedding, right.embedding)
      : sparseCosine(sparseById.get(left.id)!, sparseById.get(right.id)!);

  const referenceTokensById = new Map<string, ReadonlySet<string>>();
  const refsOf = (candidate: AnchorPackingCandidate): ReadonlySet<string> => {
    let refs = referenceTokensById.get(candidate.id);
    if (refs === undefined) {
      refs = referenceTokens(candidate.text);
      referenceTokensById.set(candidate.id, refs);
    }
    return refs;
  };
  const introducesReference = (candidate: AnchorPackingCandidate, picked: AnchorPackingCandidate): boolean => {
    const candidateRefs = refsOf(candidate);
    if (candidateRefs.size === 0) return false;
    const pickedRefs = refsOf(picked);
    for (const ref of candidateRefs) {
      if (!pickedRefs.has(ref)) return true;
    }
    return false;
  };

  const selected: AnchorPackingCandidate[] = [];
  const anchorsSelected: string[] = [];
  const droppedByDuplicateIds: string[] = [];
  const droppedByBudgetIds: string[] = [];
  const deferred: AnchorPackingCandidate[] = [];
  let usedTokens = 0;

  // Packed text per id: absent = the original text, present = the compacted form. Cost is charged on the packed text.
  const packedText = new Map<string, string>();
  const costOf = (candidate: AnchorPackingCandidate): number => anchorPackingTokenCost(packedText.get(candidate.id) ?? candidate.text);
  const compactedTextById: Record<string, string> = {};

  /** A shorter form of `candidate` that fits `room` tokens, or null (no hook, declined, or does not fit). */
  const compactToFit = (candidate: AnchorPackingCandidate, room: number): string | null => {
    if (compact === undefined) return null;
    const fits = (text: string): boolean => anchorPackingTokenCost(text) <= room;
    const shorter = compact(candidate.id, fits);
    return shorter !== null && shorter.length > 0 && shorter.length < candidate.text.length && fits(shorter) ? shorter : null;
  };

  /** Compact already-packed large units, largest first, until `needed` more tokens are free. */
  const makeRoom = (needed: number): void => {
    const bySize = selected
      .map((picked) => ({ picked, cost: costOf(picked) }))
      .filter(({ cost }) => cost > ANCHOR_PACKING_COMPACT_MIN_TOKENS)
      .sort((left, right) => right.cost - left.cost);
    for (const { picked, cost } of bySize) {
      if (tokenBudget - usedTokens >= needed) return;
      if (packedText.has(picked.id)) continue;
      const shorter = compactToFit(picked, Math.floor(cost * MAKE_ROOM_COST_FRACTION));
      if (shorter === null) continue;
      usedTokens -= cost - anchorPackingTokenCost(shorter);
      packedText.set(picked.id, shorter);
      compactedTextById[picked.id] = shorter;
    }
  };

  const tryAdd = (candidate: AnchorPackingCandidate, mustHave = false, compactRoomCap = Number.POSITIVE_INFINITY): boolean => {
    if (selected.some((picked) =>
      similarity(candidate, picked) >= duplicateCosineThreshold
      && !introducesReference(candidate, picked)
      && !introducesListItem(candidate, picked))) {
      droppedByDuplicateIds.push(candidate.id);
      return false;
    }
    const cost = anchorPackingTokenCost(candidate.text);
    if (usedTokens + cost > tokenBudget) {
      // Anchors and aspect winners are the units the answer needs: shorten rather than drop.
      const shorter = mustHave ? compactToFit(candidate, Math.min(tokenBudget - usedTokens, compactRoomCap)) : null;
      if (shorter === null) {
        droppedByBudgetIds.push(candidate.id);
        return false;
      }
      packedText.set(candidate.id, shorter);
      compactedTextById[candidate.id] = shorter;
      selected.push(candidate);
      usedTokens += anchorPackingTokenCost(shorter);
      return true;
    }
    selected.push(candidate);
    usedTokens += cost;
    return true;
  };

  let aspectsLeft = aspects.length;
  for (const { candidate, isAnchor, isPreferred, isAspect } of ordered) {
    if (limit !== undefined && selected.length >= limit) break;

    if (!isAnchor && !isPreferred && rerankProbability(candidate.rerankScore) < tauMin) {
      deferred.push(candidate);
      continue;
    }

    if (isAspect && usedTokens + anchorPackingTokenCost(candidate.text) > tokenBudget && compact !== undefined) {
      // An aspect winner that does not fit even compacted into what is left frees room from larger packed units.
      const wanted = Math.min(anchorPackingTokenCost(candidate.text), ANCHOR_PACKING_MIN_COMPACT_ROOM);
      // Also when what is left is below the useful minimum: a header-only remainder "fits" but carries no row.
      if (tokenBudget - usedTokens < wanted || compactToFit(candidate, tokenBudget - usedTokens) === null) makeRoom(wanted);
    }
    // A compacted aspect winner takes an equal share of what is left, not all of it: compaction fills whatever room
    // it is offered with lower-scoring lines, and the first aspect of a ratio used to leave the second one (the other
    // statement) a header-only remainder.
    const compactRoomCap = isAspect
      ? Math.max(ANCHOR_PACKING_MIN_COMPACT_ROOM, Math.floor((tokenBudget - usedTokens) / Math.max(1, aspectsLeft)))
      : Number.POSITIVE_INFINITY;
    if (isAspect) aspectsLeft -= 1;
    if (tryAdd(candidate, isAnchor || isAspect, compactRoomCap) && isAnchor) anchorsSelected.push(candidate.id);
  }

  const backfillTarget = limit ?? ANCHOR_PACKING_MIN_KEEP;
  const droppedByTauMinIds: string[] = [];
  for (const candidate of deferred) {
    if (selected.length >= backfillTarget) droppedByTauMinIds.push(candidate.id);
    else tryAdd(candidate);
  }

  return {
    selectedIds: selected.map((candidate) => candidate.id),
    anchorsSelected,
    usedTokens,
    droppedByTauMinIds,
    droppedByDuplicateIds,
    droppedByBudgetIds,
    compactedTextById,
  };
}
