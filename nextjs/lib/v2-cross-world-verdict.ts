/*
  The cross-World verdict: what may be said after the same question was put to several Worlds.

  Pure and deterministic. It searches nothing, calls no model and computes no number: it reads what each World's own
  retrieval and abstention gate returned and decides which statements the evidence carries. The rows of the decision
  table it implements are tested one by one in v2-cross-world-verdict.test.ts.

  The caller's duties, which this module cannot check:
  - `routedWorldIds` holds only Worlds the person asking may read. An unreadable World must look like one that does not
    exist, so it is never named here; `forbidden` is for access lost between routing and search.
  - a derived number (ratio, product, sum, difference) is declared in `proposedDerivations`. Prose is not parsed, so an
    undeclared figure written by a later synthesis step is not caught here.

  Whether a region bears on the question at all is offTopicWorlds, run by the caller before the table.

  Called by the ask_across_worlds remote MCP tool (lib/remote-mcp-v2-tools.ts), behind TAVONEL_CROSS_WORLD_ASK.
*/

import {
  ASKING_WORDS, BGE_RERANKER_BASE_THRESHOLDS, questionSupportedByEvidence, type RerankerScoreThresholds,
} from "./ask-relevance-gate";
import { bm25Tokens } from "./lexical-tokens";

/** Start value, uncalibrated. The fan_out_count CHECK in migration 20261229070000 holds the same number. */
export const MAX_CROSS_WORLD_FANOUT = 8;

export type Period = Readonly<{ start: string; endExclusive: string }>;

export type Evidence = Readonly<{
  citationId: string;
  worldId: string;
  worldRevisionId: string;
  indexBuildId: string;
  /** 64 hex characters, with or without a `sha256:` prefix. */
  documentSha256: string;
  regionId: string;
  regionTextSha256: string;
  pageNumber: number | null;
  /** State of the entity link this evidence was reached through. Only `confirmed` evidence is used. */
  link: "confirmed" | "proposed" | "ambiguous";
  entityId: string | null;
  /**
   * What exactly was measured, down to the line item: customer A's share and customer B's share are two metrics.
   * Two documents giving different figures under one key are reported as a conflict, so null it when unsure.
   */
  metric: string | null;
  unit: string | null;
  /** The figure as printed, such as "36", "-4.5", "1,000", "$416.2 billion" or "36%". Anything else is never compared. */
  value: string | null;
  /** The population a share or rate is taken of, e.g. "nvidia:total_revenue". Null when the value is not a share. */
  denominator: string | null;
  /** Null when the period is unknown or unconfirmed. */
  period: Period | null;
  /** A later filing restated this one. It is still shown. */
  superseded?: boolean;
  /** False when the caller found the region does not bear on the question (offTopicWorlds). It is then set aside. */
  onTopic?: boolean;
}>;

export type WorldFailure = "timeout" | "forbidden" | "conflict" | "error" | "stale" | "index_incomplete" | "not_searched";

/** `searched` with no evidence means not found. Every other status means nobody knows. */
export type WorldResult =
  | Readonly<{ worldId: string; status: "searched"; evidence: readonly Evidence[] }>
  | Readonly<{ worldId: string; status: WorldFailure }>;

export type Derivation = Readonly<{
  derivationId: string;
  operation: "ratio" | "product" | "sum" | "difference";
  operandCitationIds: readonly string[];
}>;

export type CrossWorldQuestion = Readonly<{
  /** `universal` covers "none of them" and "all of them": true only if everything was searched. */
  shape: "single" | "comparison" | "universal";
  /** For a comparison: the two or more things compared. */
  sides?: readonly Readonly<{ entityId: string; period?: Period }>[];
  periodScoped?: boolean;
  /** Set when the question names something that resolves to more than one entity. */
  ambiguousEntityCandidates?: readonly string[];
}>;

export type CrossWorldInput = Readonly<{
  question: CrossWorldQuestion;
  routedWorldIds: readonly string[];
  results: readonly WorldResult[];
  proposedDerivations?: readonly Derivation[];
}>;

export type Verdict = "answered" | "partial" | "conflict" | "juxtaposed" | "abstained" | "needs_disambiguation";

export type VerdictCode =
  | "NO_WORLD_IN_SCOPE"
  | "SCOPE_TOO_BROAD"
  | "NO_EVIDENCE"
  | "SIDE_MISSING"
  | "PERIOD_DIFFERS"
  | "PERIOD_UNKNOWN"
  | "UNIT_DIFFERS"
  | "DENOMINATOR_DIFFERS"
  | "METRIC_UNCONFIRMED"
  | "VALUE_NOT_COMPARABLE"
  | "LINK_UNCONFIRMED"
  | "CITATION_INVALID"
  | "EVIDENCE_OFF_TOPIC"
  | "STALE"
  | "INDEX_INCOMPLETE"
  | "WORLD_UNAVAILABLE"
  | "UNIVERSAL_CLAIM_INCOMPLETE"
  | "incomplete_coverage"
  | "missing_evidence"
  | "unestablished_cross_denominator"
  | "cross_world_arithmetic_refused"
  | "derivation_unsupported";

export type ClaimRelation = "corroborated" | "conflict" | "single_source" | "juxtaposed";

export type Claim = Readonly<{
  entityId: string | null;
  metric: string | null;
  relation: ClaimRelation;
  citationIds: readonly string[];
  supersededCitationIds: readonly string[];
  /** Distinct documents behind the claim. The same file in two Worlds is one. */
  independentSources: number;
}>;

export type CrossWorldVerdict = Readonly<{
  verdict: Verdict;
  label: "cross-world" | "single-world" | "single-source" | null;
  codes: readonly VerdictCode[];
  coverage: "complete" | "incomplete_coverage";
  worlds: readonly Readonly<{ worldId: string; status: "evidence" | "not_found" | WorldFailure }>[];
  claims: readonly Claim[];
  refusedDerivations: readonly Readonly<{ derivationId: string; code: VerdictCode }>[];
  missingSides: readonly string[];
  /** Readable Worlds holding evidence that a confirmed entity link could add. */
  pendingLinkWorldIds: readonly string[];
  disambiguationCandidates: readonly string[];
}>;

/**
 * What one searched World returned, as text: its labels and region texts. `context` marks a retrieved region the answer
 * does not cite.
 */
export type WorldTopic = Readonly<{
  worldId: string;
  labels: readonly string[];
  regions: readonly Readonly<{ text: string; rerankerScore?: number | null; context?: boolean }>[];
}>;

// Capitalised words that do not name a subject a region has to repeat.
const NOT_A_SUBJECT: ReadonlySet<string> = new Set(["us", "usa", "uk", "fy", "ceo", "cfo", "yoy", "qoq"]);

/** Latin proper nouns and acronyms in the question. The first word is one only when it is all capitals. */
function namedTerms(question: string): string[] {
  const words = question.normalize("NFKC").replace(/['’]s\b/g, "").match(/[\p{L}\p{N}]+/gu) ?? [];
  return [...new Set(words.filter((word, index) => word.length > 1
    && /^\p{Script=Latin}+$/u.test(word)
    && (/^\p{Lu}+$/u.test(word) || (index > 0 && /^\p{Lu}/u.test(word)))
    && !NOT_A_SUBJECT.has(word.toLowerCase())
    && bm25Tokens(word).length > 0))];
}

/**
 * A word is held as written (plural or not); an acronym also when its words are spelled out as a capitalised name:
 * ECB, European Central Bank. Lower-case runs do not count, or "estimates can be" would be the ECB.
 */
function holds(text: string, name: string): boolean {
  // The leading boundary is consumed, not looked behind: Safari before 16.4 cannot parse a lookbehind.
  if (new RegExp(`(?:^|[^\\p{L}\\p{N}])${name}(?:s|es)?(?![\\p{L}\\p{N}])`, "iu").test(text)) return true;
  if (!/^[A-Z]{2,6}$/.test(name)) return false;
  const spelled = [...name].map((letter) => `${letter}[A-Za-z]+`);
  return new RegExp(`\\b${spelled.join("[\\s-]+(?:(?:of|the|and|for)[\\s-]+)?")}\\b`).test(text);
}

// "Who won" is answered only by a region that names a winner; a mention of the event is not one. "won't" is not "won".
const ASKS_WINNER = /\bwho\s+(?:has\s+)?(?:won|wins|will\s+win)\b/i;
const STATES_WINNER = /\b(?:won(?!['’]t)|wins?|winners?|champions?|defeated|beat)\b/i;

/** Question words that name a subject or an attribute of it, as opposed to asking for one. */
function contentTerms(question: string): string[] {
  return [...new Set(bm25Tokens(question.normalize("NFKC").replace(/['’]s\b/g, "")))]
    .filter((term) => !/\p{N}/u.test(term) && !ASKING_WORDS.has(term));
}

/**
 * The Worlds whose cited regions do not bear on the question. Stricter than one World's own Ask floor, which trusts a
 * low reranker score to admit: retrieval always returns neighbours, and several Worlds side by side would present them
 * as answers.
 *   - At least one name in the question must occur in a label or cited region of some World asked, and every name in
 *     some returned text, or none of them answers. The second half is waived for a question split across Worlds (two
 *     Worlds each show a name the other does not): there a name no retrieval surfaced does not drop the Worlds that
 *     show their own, and such a World is kept whatever share of the whole question it holds. An uncited region alone anchors nothing: a passing mention there
 *     would let an answer that never shows the name through. Beside an anchored name, another may be uncited only.
 *     Capitalised words side by side ("World Cup") anchor only when all of them are shown.
 *   - A "who won" question needs a region that states a winner.
 *   - A World then passes on Ask's lexical floor (ask-relevance-gate.ts; only a reranker score at the cross-script bar
 *     counts) if it holds one of the names, or the question has none.
 *   - A question with names may span Worlds, each answering one part: a World also passes on two of its content words.
 * ponytail: lexical. A paraphrase with no shared word is refused; an off-topic question written in lower case with the
 * evidence's own words still passes, as does another company's World sharing two words with a question about one; a
 * calibrated relevance model is the upgrade.
 */
export function offTopicWorlds(
  question: string,
  worlds: readonly WorldTopic[],
  thresholds: RerankerScoreThresholds = BGE_RERANKER_BASE_THRESHOLDS,
): Set<string> {
  const names = namedTerms(question);
  const terms = contentTerms(question);
  const texts = worlds.map((world) => [...world.labels, ...world.regions.map((region) => region.text)].join("\n"));
  const shown = worlds.map((world) =>
    [...world.labels, ...world.regions.filter((region) => !region.context).map((region) => region.text)].join("\n"));
  const isShown = (name: string) => shown.some((text) => holds(text, name));
  // "World Cup" is one name to anchor on: a cited "world economy" does not show it.
  const runs = question.normalize("NFKC").match(/\p{Lu}\p{Ll}+(?:[\s-]+\p{Lu}\p{Ll}+)+/gu) ?? [];
  const broken = new Set(runs.map((run) => run.split(/[\s-]+/).filter((word) => names.includes(word)))
    .filter((words) => !words.every(isShown)).flat());
  const anchors = shown.map((text) => names.filter((name) => !broken.has(name) && holds(text, name)));
  const split = anchors.some((one) => anchors.some((other) =>
    one.some((name) => !other.includes(name)) && other.some((name) => !one.includes(name))));
  const unheld = names.length > 0 && (!anchors.some((held) => held.length > 0)
    || (!split && !names.every((name) => texts.some((text) => holds(text, name)))));
  const trusted = (score: number | null | undefined) => ((score ?? 0) >= thresholds.crossScript ? score : null);
  return new Set(worlds.filter((world, index) => {
    const text = texts[index]!;
    if (unheld || (ASKS_WINNER.test(question) && !STATES_WINNER.test(text))) return true;
    if (split && anchors[index]!.length > 0) return false;
    if (names.length > 0 && terms.filter((term) => holds(text, term)).length >= 2) return false;
    if (names.length > 0 && !names.some((name) => holds(text, name))) return true;
    return !questionSupportedByEvidence(question, [
      ...world.regions.map((region) => ({ text: region.text, rerankerScore: trusted(region.rerankerScore) })),
      ...world.labels.map((label) => ({ text: label })),
    ], thresholds);
  }).map((world) => world.worldId));
}

// A share of one named thing in another: "Y's share of X revenue", "X 매출 중 Y 비중".
const ASKS_SHARE = /비중|점유율|중.{0,30}몇\s*(?:%|퍼센트|프로)|\b(?:share|portion|proportion|fraction|percent(?:age)?) of\b/i;
const COMPARES = /비교|각각|\b(?:compar\w*|versus|vs)\b/i;
// How much one thing changed another: all three of an amount, a change and a cause.
const ASKS_AMOUNT = /몇\s*(?:%|퍼센트|프로)|얼마나|\bby (?:how much|what (?:percent(?:age)?|fraction))\b|\bhow much (?:did|has|have|does|will)\b|\bwhat percent(?:age)?\b/i;
const CHANGE = /감소|줄[였었어이]|하락|증가|늘[었어린]|상승|\b(?:reduc|declin|decreas|cut|lower|fall|fell|drop|increas|rais|boost|grew|grow)\w*/i;
const ASKS_CAUSE = /때문|인해|영향|(?:통제|규제|관세|제재|금지|정책|조치)(?:가|이|로|은|는|에)|\b(?:due to|because|as a result|result of|impact of|effect of|caused|attributable)\b|\bdid\b.{1,80}\b(?:reduce|cut|lower|raise|increase|boost)\b/i;
const STATES_CAUSE = /때문|인해|영향|통제|규제|관세|제재|\b(?:due to|because|as a result|result(?:ed)? (?:of|in)|impact\w*|caus\w+|attributable|led to|export|controls?|restrictions?|tariffs?|sanctions?|regulations?|ban|licens\w+)\b/i;
const PERCENT = /\d\s*(?:%|percent\b|퍼센트)/i;

/**
 * True when the question asks for a relation between things (a share of one in another, or how much one changed another)
 * and no sentence of the cited texts states it. Neighbouring figures (a customer concentration, a segment's revenue) are
 * not that figure. False for every other question.
 * ponytail: lexical, one sentence at a time. A relation stated only across sentences or in a table is refused.
 */
export function askedRelationUnstated(
  question: string,
  worlds: readonly Readonly<{ aliases: readonly string[]; texts: readonly string[] }>[],
): boolean {
  // "NVIDIA의" is two words, or the name is missed.
  const spaced = question.normalize("NFKC").replace(/(\p{Script=Latin})(?=\p{Script=Hangul})/gu, "$1 ");
  const names = namedTerms(spaced);
  const share = names.length >= 2 && ASKS_SHARE.test(spaced) && !COMPARES.test(spaced);
  const change = ASKS_AMOUNT.test(spaced) && CHANGE.test(spaced) && ASKS_CAUSE.test(spaced);
  if (!share && !change) return false;
  return !worlds.some((world) => world.texts.some((text) => text.split(/[.!?。](?=\s|$)|\n{2,}/).some((sentence) => {
    if (!PERCENT.test(sentence)) return false;
    if (change) return CHANGE.test(sentence) && STATES_CAUSE.test(sentence);
    // A filer need not name itself, so that one name may be left unsaid; never the other side of the relation. A World
    // with no single issuer is taken at its "we".
    const missing = names.filter((name) => !holds(sentence, name));
    return missing.length === 0 || (missing.length === 1 && (world.aliases.length > 0
      ? world.aliases.includes(missing[0]!.toLowerCase())
      : /\b(?:we|our|us|the company)\b/i.test(sentence)));
  })));
}

/** Run before searching: duplicates collapse, and more than the ceiling is refused rather than truncated. */
export function planFanout(worldIds: readonly string[]): { ok: boolean; worldIds: string[] } {
  const unique = [...new Set(worldIds)].sort();
  return { ok: unique.length <= MAX_CROSS_WORLD_FANOUT, worldIds: unique };
}

const DIGEST = /^(?:sha256:)?([a-f0-9]{64})$/;
const bare = (digest: string) => DIGEST.exec(digest)?.[1] ?? null;

// Sign, currency, digits (thousands grouped properly or not at all), then a scale word or a percent sign.
const FIGURE = /^(-)?(?:(?:US\$|NT\$|\$|€|£) ?)?(-)?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,12}))?(?: ?(thousand|million|billion|trillion|bn|[KMBT])| ?%)?$/i;
const SCALE: Readonly<Record<string, number>> = { k: 3, thousand: 3, m: 6, million: 6, b: 9, bn: 9, billion: 9, t: 12, trillion: 12 };
const PLACES = 12;

/** The figure and the size of its last printed digit, both in units of 10^-12. No float is involved. */
function parseFigure(value: string): { amount: bigint; step: bigint } | null {
  const match = FIGURE.exec(value.trim());
  if (!match || (match[1] && match[2])) return null;
  const whole = match[3]!.replace(/,/g, "");
  const fraction = match[4] ?? "";
  const scale = match[5] ? SCALE[match[5].toLowerCase()]! : 0;
  const step = BigInt(`1${"0".repeat(PLACES - fraction.length + scale)}`);
  const amount = BigInt(whole + fraction) * step;
  return { amount: match[1] || match[2] ? -amount : amount, step };
}

/** Same figure: "36" and "36.00", "1.5B" and "1,500 million". The unit is compared separately. */
export function canonicalValue(value: string): string | null {
  const figure = parseFigure(value);
  if (!figure) return null;
  const negative = figure.amount < BigInt(0);
  const digits = String(negative ? -figure.amount : figure.amount).padStart(PLACES + 1, "0");
  const fraction = digits.slice(-PLACES).replace(/0+$/, "");
  return `${negative ? "-" : ""}${digits.slice(0, -PLACES)}${fraction ? `.${fraction}` : ""}`;
}

/** "$416.2 billion" and "$416,161 million" may be one figure rounded, so they are not called a contradiction. */
function withinRounding(values: readonly string[]): boolean {
  const figures = values.map((value) => parseFigure(value)!);
  return figures.every((a) => figures.every((b) => {
    const gap = a.amount > b.amount ? a.amount - b.amount : b.amount - a.amount;
    return gap * BigInt(2) <= (a.step > b.step ? a.step : b.step);
  }));
}

const periodKey = (period: Period | null) => (period ? `${period.start}/${period.endExclusive}` : null);
const sorted = <T extends string>(values: Iterable<T>): T[] => [...new Set(values)].sort();

/** Documents counted once: two items share a source if they share a file or the same region text. */
function independentSources(items: readonly Evidence[]): number {
  const parent = new Map<string, string>();
  const root = (key: string): string => {
    const up = parent.get(key);
    if (up === undefined || up === key) return key;
    const top = root(up);
    parent.set(key, top);
    return top;
  };
  for (const item of items) {
    const file = root(`file:${bare(item.documentSha256)}`);
    const region = root(`region:${bare(item.regionTextSha256)}`);
    parent.set(file, file);
    parent.set(region, file);
  }
  return new Set(items.map((item) => root(`file:${bare(item.documentSha256)}`))).size;
}

function claim(items: readonly Evidence[], relation: ClaimRelation): Claim {
  return {
    entityId: items[0]!.entityId,
    metric: items[0]!.metric,
    relation,
    citationIds: sorted(items.map((item) => item.citationId)),
    supersededCitationIds: sorted(items.filter((item) => item.superseded).map((item) => item.citationId)),
    independentSources: independentSources(items),
  };
}

function groupBy<T>(items: readonly T[], key: (item: T) => string): T[][] {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const name = key(item);
    const group = groups.get(name);
    if (group) group.push(item);
    else groups.set(name, [item]);
  }
  return [...groups.keys()].sort().map((name) => groups.get(name)!);
}

/**
 * Claims are put against each other only when entity, metric, unit, denominator and period are all the same. The period
 * rule is stricter than "overlapping": a fiscal year and a calendar year that share nine months are shown side by side.
 */
function compare(items: readonly Evidence[], codes: Set<VerdictCode>): { claims: Claim[]; juxtaposed: boolean } {
  const claims: Claim[] = [];
  let juxtaposed = false;
  const named = items.filter((item) => item.entityId && item.metric);
  const unnamed = items.filter((item) => !item.entityId || !item.metric);

  // Figures whose entity or metric cannot be established are never called agreeing or contradicting.
  const unnamedValues = unnamed.filter((item) => item.value !== null);
  if (unnamedValues.length > 0 && items.filter((item) => item.value !== null).length > 1) {
    codes.add("METRIC_UNCONFIRMED");
    juxtaposed = true;
  }
  for (const item of unnamed) claims.push(claim([item], item.value === null ? "single_source" : "juxtaposed"));

  for (const subject of groupBy(named, (item) => JSON.stringify([item.entityId, item.metric]))) {
    const comparableSets = groupBy(subject, (item) => JSON.stringify([item.unit, item.denominator, periodKey(item.period)]));
    if (comparableSets.length > 1) {
      periodCodes(subject, codes);
      if (new Set(subject.flatMap((item) => item.unit ?? [])).size > 1) codes.add("UNIT_DIFFERS");
      else if (new Set(subject.map((item) => item.unit)).size > 1) codes.add("VALUE_NOT_COMPARABLE");
      if (new Set(subject.map((item) => item.denominator)).size > 1) codes.add("DENOMINATOR_DIFFERS");
      juxtaposed = true;
    }
    for (const set of comparableSets) {
      const sources = independentSources(set);
      const values = set.map((item) => (item.value === null ? null : canonicalValue(item.value)));
      const distinct = new Set(values);
      const comparable = set[0]!.period !== null && set[0]!.unit !== null && !values.includes(null);
      let relation: ClaimRelation;
      if (sources < 2) {
        // One file, however many Worlds hold it: two readings of it are an extraction problem, not a contradiction.
        relation = distinct.size > 1 ? "juxtaposed" : "single_source";
      } else if (comparable && !(distinct.size > 1 && withinRounding(set.map((item) => item.value!)))) {
        relation = distinct.size > 1 ? "conflict" : "corroborated";
      } else {
        relation = "juxtaposed";
        if (set[0]!.period === null) codes.add("PERIOD_UNKNOWN");
        else codes.add("VALUE_NOT_COMPARABLE");
      }
      if (relation === "juxtaposed") juxtaposed = true;
      claims.push(claim(set, relation));
    }
  }
  return { claims, juxtaposed };
}

/** A missing period is unknown, not a different one. */
function periodCodes(items: readonly Evidence[], codes: Set<VerdictCode>): void {
  if (items.some((item) => !item.period)) codes.add("PERIOD_UNKNOWN");
  if (new Set(items.flatMap((item) => periodKey(item.period) ?? [])).size > 1) codes.add("PERIOD_DIFFERS");
}

function refuseDerivation(derivation: Derivation, byCitation: ReadonlyMap<string, Evidence>): VerdictCode | null {
  const operands = derivation.operandCitationIds.map((id) => byCitation.get(id));
  if (operands.length === 0 || operands.some((operand) => !operand)) return "derivation_unsupported";
  const found = operands as Evidence[];
  const crossWorld = new Set(found.map((operand) => operand.worldId)).size > 1;
  const denominators = found.map((operand) => operand.denominator);
  const scaling = derivation.operation === "ratio" || derivation.operation === "product";
  const crossEntity = new Set(found.map((operand) => operand.entityId)).size > 1;
  // Across Worlds or entities an unknown denominator is as bad as a different one.
  const mismatched = new Set(denominators).size > 1 || ((crossWorld || crossEntity) && denominators.includes(null));
  if (scaling && mismatched) return "unestablished_cross_denominator";
  return crossWorld ? "cross_world_arithmetic_refused" : null;
}

export function crossWorldVerdict(input: CrossWorldInput): CrossWorldVerdict {
  const { question } = input;
  const plan = planFanout(input.routedWorldIds);
  const nothing: CrossWorldVerdict = {
    verdict: "abstained", label: null, codes: [], coverage: "complete", worlds: [], claims: [],
    refusedDerivations: [], missingSides: [], pendingLinkWorldIds: [], disambiguationCandidates: [],
  };

  if (question.ambiguousEntityCandidates?.length) {
    return { ...nothing, verdict: "needs_disambiguation", disambiguationCandidates: sorted(question.ambiguousEntityCandidates) };
  }
  if (!plan.ok) return { ...nothing, codes: ["SCOPE_TOO_BROAD"] };
  if (plan.worldIds.length === 0) return { ...nothing, codes: ["NO_WORLD_IN_SCOPE"] };
  if (question.shape === "comparison" && (question.sides?.length ?? 0) < 2) {
    throw new Error("A comparison needs at least two sides.");
  }

  const results = new Map<string, WorldResult>();
  for (const result of input.results) {
    if (!plan.worldIds.includes(result.worldId)) throw new Error("A result names a World that was not routed.");
    if (results.has(result.worldId)) throw new Error("A World has two results.");
    results.set(result.worldId, result);
  }

  const codes = new Set<VerdictCode>();
  const usable: Evidence[] = [];
  const pendingLinks = new Set<string>();
  let excluded = false;
  let incomplete = false;
  const citationIds = new Set<string>();

  const worlds = plan.worldIds.map((worldId) => {
    // A routed World with no result was not searched. It is never read as holding nothing.
    const result = results.get(worldId) ?? { worldId, status: "not_searched" as const };
    if (result.status !== "searched") {
      incomplete = true;
      codes.add(result.status === "stale" ? "STALE" : result.status === "index_incomplete" ? "INDEX_INCOMPLETE" : "WORLD_UNAVAILABLE");
      return { worldId, status: result.status };
    }
    for (const item of result.evidence) {
      if (item.worldId !== worldId) throw new Error("Evidence is filed under another World.");
      if (citationIds.has(item.citationId)) throw new Error("Two evidence items share a citation id.");
      citationIds.add(item.citationId);
      let reason: VerdictCode | null = null;
      if (!item.citationId || !item.regionId || !item.worldRevisionId || !item.indexBuildId
        || !bare(item.documentSha256) || !bare(item.regionTextSha256)) reason = "CITATION_INVALID";
      else if (item.onTopic === false) reason = "EVIDENCE_OFF_TOPIC";
      else if (item.link !== "confirmed") {
        reason = "LINK_UNCONFIRMED";
        pendingLinks.add(worldId);
      } else if (question.periodScoped && !item.period) reason = "PERIOD_UNKNOWN";
      if (reason) {
        codes.add(reason);
        excluded = true;
      } else usable.push(item);
    }
    return { worldId, status: result.evidence.some((item) => item.onTopic !== false) ? "evidence" as const : "not_found" as const };
  });

  if (incomplete) codes.add("incomplete_coverage");
  usable.sort((a, b) => (a.citationId < b.citationId ? -1 : 1));
  const byCitation = new Map(usable.map((item) => [item.citationId, item]));
  const refusedDerivations = (input.proposedDerivations ?? []).flatMap((derivation) => {
    const code = refuseDerivation(derivation, byCitation);
    if (!code) return [];
    codes.add(code);
    codes.add("missing_evidence");
    return [{ derivationId: derivation.derivationId, code }];
  });

  const sides = question.shape === "comparison" ? question.sides! : [];
  const missingSides = sides
    .filter((side) => !usable.some((item) => item.entityId === side.entityId
      && (!side.period || periodKey(item.period) === periodKey(side.period))))
    .map((side) => side.entityId);
  if (missingSides.length) {
    codes.add("SIDE_MISSING");
    codes.add("missing_evidence");
  }

  const base = {
    ...nothing,
    coverage: incomplete ? "incomplete_coverage" as const : "complete" as const,
    worlds,
    refusedDerivations,
    missingSides: sorted(missingSides),
    pendingLinkWorldIds: sorted(pendingLinks),
  };
  const abstain = () => ({ ...base, codes: sorted(codes) });

  if (question.shape === "universal" && (incomplete || excluded)) {
    codes.add("UNIVERSAL_CLAIM_INCOMPLETE");
    return abstain();
  }
  if (usable.length === 0) {
    // "No evidence" is said only when every World was searched and nothing had to be set aside.
    if (!incomplete && !excluded) codes.add("NO_EVIDENCE");
    codes.add("missing_evidence");
    return abstain();
  }

  const compared = compare(usable, codes);
  let { juxtaposed } = compared;
  // Across different entities the same metric is only ever set side by side; what stops a like-for-like reading is named.
  for (const same of groupBy(usable.filter((item) => item.entityId && item.metric), (item) => item.metric!)) {
    if (new Set(same.map((item) => item.entityId)).size < 2) continue;
    const found = new Set<VerdictCode>();
    periodCodes(same, found);
    if (new Set(same.flatMap((item) => item.unit ?? [])).size > 1) found.add("UNIT_DIFFERS");
    // Each company's own total is the same kind of base; "total revenue" and "segment revenue" are not.
    if (new Set(same.map((item) => item.denominator?.slice(item.denominator.indexOf(":") + 1) ?? null)).size > 1) found.add("DENOMINATOR_DIFFERS");
    for (const code of found) codes.add(code);
    if (found.size) juxtaposed = true;
  }

  const worldCount = new Set(usable.map((item) => item.worldId)).size;
  const sourceCount = independentSources(usable);
  const verdict: Verdict = compared.claims.some((item) => item.relation === "conflict") ? "conflict"
    : incomplete || missingSides.length || refusedDerivations.length ? "partial"
      : juxtaposed ? "juxtaposed"
        : "answered";
  return {
    ...base,
    verdict,
    label: worldCount < 2 ? "single-world" : sourceCount < 2 ? "single-source" : "cross-world",
    codes: sorted(codes),
    claims: compared.claims,
  };
}

export type CitationPin = Readonly<{ documentSha256: string; regionId: string; regionTextSha256: string; indexBuildId: string }>;

/**
 * Re-check a saved citation against the World's current index. `current` is null when the World could not be read,
 * which is not the same as the evidence being gone.
 */
export function revalidateCitation(
  saved: CitationPin,
  current: Readonly<{ indexBuildId: string; regions: readonly Omit<CitationPin, "indexBuildId">[] }> | null,
): "valid" | "valid_repinned" | "citation_stale" | "unverifiable" {
  if (!current) return "unverifiable";
  const digest = bare(saved.documentSha256);
  const text = bare(saved.regionTextSha256);
  const found = digest !== null && text !== null && current.regions.some((region) => region.regionId === saved.regionId
    && bare(region.documentSha256) === digest && bare(region.regionTextSha256) === text);
  if (!found) return "citation_stale";
  return current.indexBuildId === saved.indexBuildId ? "valid" : "valid_repinned";
}
