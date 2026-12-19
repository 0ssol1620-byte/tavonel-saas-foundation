// C1 compile-stage contract, Top 4 (P1) of the 2026-12-19 deep research
// (deliverables/gemini_competitor_sota_deep_research_20261219.md, sections 2 and 5):
// Late-Filtering compile + Dual-Role narrative preservation + retrieval key expansion +
// defensive JSON unwrap.
//
// Pure module: no I/O, no clock, no model call, no storage change. Like conversation-turns.ts
// this is a compile-side contract slice; wiring it into a stored index needs an index-text
// column (foundation_retrieval_units.text carries only the reader payload today), so nothing
// here changes production behaviour by itself.
//
// Why late filtering. MemOS's ablation collapsed LoCoMo multi-hop from 40.8 to 5.0 when the
// write path pre-filtered facts (Fine Memorize). The raw verbatim span is therefore ALWAYS
// kept as the reader payload; model-extracted narrative facts only enrich the retrieval
// index keys. A model response that is malformed, a top-level JSON list, or the wrong shape
// must never drop the region or throw out of the compile: the verbatim text still indexes
// and still reads.
//
// Dual-Role narrative preservation. Extraction covers BOTH user and assistant turns (Mem0
// v3 ADD-only; LongMemEval assistant recall 98.2% self-reported). Named speakers stay
// explicit: a generic "user" placeholder is replaced by the region's named speaker when one
// is known, so multi-speaker conversations do not collapse every turn into one "user" node
// (Hindsight issue #7376). Role-named transcripts ("user" / "assistant", LongMemEval) keep
// both roles and an empty "who" falls back to the turn's speaker rather than losing it.
//
// Retrieval key expansion (LongMemEval). index_text_for_bm25_and_bge_m3 carries the
// verbatim text plus "[KEYS] <what> [<occurred_start>] (<who>)" per fact, joined by " | ";
// reader_payload_text stays the verbatim text alone, so the reader token budget is unchanged.
// pageNumber1, bbox1000 and sourceVersionId are carried through untouched.
//
// Defensive JSON unwrap (Hindsight issue #2543). A cheap extractor may return a top-level
// JSON array instead of {"facts": [...]}, or name the array "memories". Raw JSON, a ```json
// fence, all three shapes and their empty forms are accepted; everything else yields zero
// facts without throwing.

import type { ConversationTurn } from "./conversation-turns";

export const COMPILE_EXTRACT_RULES = `Extract 2-5 self-contained narrative facts per turn/region from BOTH user and assistant (or full document region + table headers).
- NEVER sacrifice a proper noun, title, number, date, or specific detail for brevity.
- Resolve relative dates using Observation Date (NOT current date) into ISO YYYY-MM-DD.
- Always use explicit speaker/entity names (e.g. "Alice", "NVIDIA") instead of generic "user" when named.
- Keep verbatim_span intact; do NOT paraphrase figures or proper nouns.
Return JSON: {"facts": [{"what": ..., "who": [...], "occurred_start": "YYYY-MM-DD|null", "occurred_end": "YYYY-MM-DD|null", "verbatim_span": ...}]}`;

export type Bbox1000 = readonly [number, number, number, number];

/** One narrative fact as the compile extractor is asked to return it. */
export type NarrativeFact = {
  what: string;
  who: string[];
  occurred_start: string | null;
  occurred_end: string | null;
  /** Verbatim source span; kept exactly as returned. Never paraphrased by this module. */
  verbatim_span: string;
};

/** A region / turn offered to the late-filtering compile. */
export type LateFilterRegion = {
  /** Raw region text. The reader receives exactly this string, untouched. */
  verbatim_text: string;
  pageNumber1: number | null;
  bbox1000: Bbox1000 | null;
  sourceVersionId: string;
  /** Explicit speaker for this turn/region when the source names one ("Alice", "assistant"). */
  speaker?: string;
};

/** Index payload and reader payload are deliberately separate (key expansion contract). */
export type ExpandedIndexKeys = {
  index_text_for_bm25_and_bge_m3: string;
  reader_payload_text: string;
  pageNumber1: number | null;
  bbox1000: Bbox1000 | null;
  sourceVersionId: string;
};

export type ExtractionOutcome = "parsed" | "empty" | "malformed";

export type LateFilteredRegion = ExpandedIndexKeys & {
  facts: NarrativeFact[];
  extraction: ExtractionOutcome;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

type JsonParse = { ok: true; value: unknown } | { ok: false };

/** Accept raw JSON or a single ```json ... ``` fence; anything else is a parse failure. */
function parseJsonLoosely(raw: string): JsonParse {
  if (typeof raw !== "string") return { ok: false };
  let text = raw.replace(/^\uFEFF/, "").trim();
  if (text.length === 0) return { ok: false };
  const fence = /^```(?:[A-Za-z0-9_-]+)?[ \t]*\r?\n?([\s\S]*?)\r?\n?```$/.exec(text);
  if (fence) {
    text = fence[1].trim();
    if (text.length === 0) return { ok: false };
  }
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false };
  }
}

/**
 * Top-level list, {"facts": [...]}, or {"memories": [...]} in that order of preference.
 * Mirrors Python's `obj.get("facts") or obj.get("memories") or []`: a non-empty facts list
 * wins, an empty facts list falls through to memories, and neither present is unsupported.
 */
function factsEntries(value: unknown): unknown[] | null {
  if (Array.isArray(value)) return value;
  if (!isRecord(value)) return null;
  const facts = Array.isArray(value.facts) ? value.facts : null;
  const memories = Array.isArray(value.memories) ? value.memories : null;
  if (facts && facts.length > 0) return facts;
  if (memories && memories.length > 0) return memories;
  if (facts) return facts;
  if (memories) return memories;
  return null;
}

function dedupeNames(names: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of names) {
    const name = raw.trim();
    if (name.length === 0) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(name);
  }
  return out;
}

function normalizeWho(input: unknown): string[] {
  if (typeof input === "string") return dedupeNames([input]);
  if (!Array.isArray(input)) return [];
  return dedupeNames(input.filter((item): item is string => typeof item === "string"));
}

/** A YYYY-MM-DD calendar date in 1000..9000, or null. Never guesses and never shifts overflow dates. */
function normalizeIsoDate(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1000 || year > 9000) return null;
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return trimmed;
}

function normalizeFacts(entries: readonly unknown[]): NarrativeFact[] {
  const facts: NarrativeFact[] = [];
  for (const entry of entries) {
    if (!isRecord(entry)) continue;
    const what = typeof entry.what === "string" ? entry.what.trim() : "";
    if (what.length === 0) continue;
    facts.push({
      what,
      who: normalizeWho(entry.who),
      occurred_start: normalizeIsoDate(entry.occurred_start),
      occurred_end: normalizeIsoDate(entry.occurred_end),
      verbatim_span: typeof entry.verbatim_span === "string" ? entry.verbatim_span : "",
    });
  }
  return facts;
}

function readFacts(raw: string): { facts: NarrativeFact[]; outcome: ExtractionOutcome } {
  const parsed = parseJsonLoosely(raw);
  if (!parsed.ok) return { facts: [], outcome: "malformed" };
  const entries = factsEntries(parsed.value);
  if (entries === null) return { facts: [], outcome: "malformed" };
  const facts = normalizeFacts(entries);
  return { facts, outcome: facts.length > 0 ? "parsed" : "empty" };
}

/**
 * Defensive unwrap for a cheap extractor's JSON output (Hindsight issue #2543).
 *
 * - Top-level JSON array: non-object entries are dropped.
 * - Object with "facts" (or "memories" when "facts" is absent or empty).
 * - Markdown ```json fences and a leading BOM are unwrapped.
 * - Malformed JSON, unsupported shapes and non-string input return [] instead of throwing;
 *   the caller still keeps the verbatim region (late filtering).
 * - Each surviving fact needs a non-empty "what"; "who" is normalised to a deduped string
 *   array, dates to real YYYY-MM-DD or null, and "verbatim_span" is kept verbatim.
 */
export function parseFactsDefensively(rawJsonStr: string): NarrativeFact[] {
  return readFacts(rawJsonStr).facts;
}

const GENERIC_SPEAKER_NAMES = new Set([
  "user",
  "the user",
  "assistant",
  "the assistant",
  "ai",
  "the ai",
  "bot",
  "the bot",
  "speaker",
  "the speaker",
  "unknown",
]);

/** True for role/placeholder speaker words that must not collapse named multi-speaker turns. */
export function isGenericSpeakerName(name: string): boolean {
  return typeof name === "string" && GENERIC_SPEAKER_NAMES.has(name.trim().toLowerCase());
}

/**
 * Keep dual-role speaker attribution on extracted facts.
 *
 * When the region has an explicit named speaker (not "user"/"assistant"/other generic role),
 * generic placeholders in `who` become that name, and an empty `who` becomes [speaker].
 * When the speaker is itself a role (LongMemEval's "user"/"assistant"), the model's `who` is
 * preserved and an empty `who` falls back to that role so assistant turns keep attribution.
 */
export function preserveDualRoleSpeakers(
  extractedFacts: readonly NarrativeFact[],
  regionSpeaker: string | undefined,
): NarrativeFact[] {
  const facts = Array.isArray(extractedFacts) ? extractedFacts : [];
  const speaker = typeof regionSpeaker === "string" ? regionSpeaker.trim() : "";
  const hasNamedSpeaker = speaker.length > 0 && !isGenericSpeakerName(speaker);
  return facts.map((fact) => {
    const who = normalizeWho(fact.who);
    if (hasNamedSpeaker) {
      const resolved = who.length === 0 ? [speaker] : who.map((name) => (isGenericSpeakerName(name) ? speaker : name));
      return { ...fact, who: dedupeNames(resolved) };
    }
    return { ...fact, who: who.length > 0 ? who : speaker.length > 0 ? [speaker] : [] };
  });
}

function summarizeFacts(extractedFacts: readonly NarrativeFact[]): string {
  if (!Array.isArray(extractedFacts)) return "";
  const parts: string[] = [];
  for (const fact of extractedFacts) {
    if (!isRecord(fact)) continue;
    const what = typeof fact.what === "string" ? fact.what.trim() : "";
    if (what.length === 0) continue;
    const start = normalizeIsoDate(fact.occurred_start) ?? "";
    const who = normalizeWho(fact.who);
    parts.push(`${what} [${start}] (${who.join(", ")})`);
  }
  return parts.join(" | ");
}

/**
 * LongMemEval key expansion: enrich the BM25 / bge-m3 index text with extracted narrative
 * facts while the reader payload stays the verbatim span alone. With no usable facts the
 * index text is the verbatim text (no empty "[KEYS]" marker is appended).
 */
export function buildExpandedIndexKeys(
  region: LateFilterRegion,
  extractedFacts: readonly NarrativeFact[],
): ExpandedIndexKeys {
  if (!isRecord(region) || typeof region.verbatim_text !== "string") {
    throw new TypeError("buildExpandedIndexKeys: region.verbatim_text must be a string");
  }
  const summary = summarizeFacts(extractedFacts);
  const indexText = summary.length > 0 ? `${region.verbatim_text}\n[KEYS] ${summary}` : region.verbatim_text;
  const bbox = region.bbox1000 === null || region.bbox1000 === undefined
    ? null
    : ([...region.bbox1000] as [number, number, number, number]);
  return {
    index_text_for_bm25_and_bge_m3: indexText,
    reader_payload_text: region.verbatim_text,
    pageNumber1: region.pageNumber1 ?? null,
    bbox1000: bbox,
    sourceVersionId: region.sourceVersionId,
  };
}

/**
 * Late-filtering compile for one region: parse the extractor output defensively, keep named
 * speakers, and expand the index keys without touching the verbatim reader payload. A
 * malformed or empty extraction returns the region with its verbatim text intact and an
 * explicit `extraction` outcome; it never throws and never drops the region.
 */
export function compileLateFilteredRegion(region: LateFilterRegion, rawExtraction: string): LateFilteredRegion {
  const { facts: parsed, outcome } = readFacts(rawExtraction);
  const facts = preserveDualRoleSpeakers(parsed, region?.speaker);
  return {
    ...buildExpandedIndexKeys(region, facts),
    facts,
    extraction: outcome,
  };
}

export type RegionExtractionPromptInput = {
  regionText: string;
  /** YYYY-MM-DD observation date used to resolve relative expressions; required, never "today". */
  observationDate: string;
  knownSpeakers?: readonly string[];
};

/** Builds the extractor prompt with the shared rules and an explicit observation date. */
export function buildRegionExtractionPrompt(input: RegionExtractionPromptInput): string {
  if (!isRecord(input) || typeof input.regionText !== "string") {
    throw new TypeError("buildRegionExtractionPrompt: regionText must be a string");
  }
  const observationDate = normalizeIsoDate(input.observationDate);
  if (observationDate === null) {
    throw new RangeError("buildRegionExtractionPrompt: observationDate must be a real YYYY-MM-DD calendar date");
  }
  const speakers = Array.isArray(input.knownSpeakers)
    ? dedupeNames(input.knownSpeakers.filter((name): name is string => typeof name === "string"))
    : [];
  const lines = [COMPILE_EXTRACT_RULES, "", `Observation Date: ${observationDate}`];
  if (speakers.length > 0) lines.push(`Known speakers/entities: ${speakers.join(", ")}`);
  lines.push("Region:", input.regionText);
  return lines.join("\n");
}

export type DualRole = "user" | "assistant" | "named";

export type DualRoleTurnRegion = {
  regionId: string;
  sessionId: string;
  turnId: string;
  ordinal: number;
  speaker: string;
  role: DualRole;
  observationDate: string;
  verbatim_text: string;
};

/**
 * Compile conversation turns into regions without dropping either role: every user,
 * assistant and named-speaker turn is kept verbatim, its session date becomes the
 * observation date, and named speakers stay named (no collapse into a single "user").
 */
export function compileDualRoleTurnRegions(
  turns: readonly ConversationTurn[],
  options?: { idPrefix?: string },
): DualRoleTurnRegion[] {
  const prefix = typeof options?.idPrefix === "string" && options.idPrefix.length > 0 ? options.idPrefix : "conversation";
  return (Array.isArray(turns) ? turns : []).map((turn) => {
    const speaker = typeof turn.speaker === "string" ? turn.speaker.trim() : "";
    const role: DualRole = speaker.toLowerCase() === "user" ? "user" : speaker.toLowerCase() === "assistant" ? "assistant" : "named";
    return {
      regionId: `${prefix}:${turn.ordinal}:${turn.sessionId}:${turn.turnId}`,
      sessionId: turn.sessionId,
      turnId: turn.turnId,
      ordinal: turn.ordinal,
      speaker,
      role,
      observationDate: turn.sessionDate,
      verbatim_text: turn.text,
    };
  });
}
