/*
  World catalog discovery (v2 router foundation). Pure functions: no I/O, no clock, no model call.

  The one caller is the find_worlds remote MCP tool (lib/remote-mcp-v2-tools.ts), served only while TAVONEL_WORLD_ROUTER is on.

  Access control is the CALLER's: pass only the catalog rows the user may read. Scores depend on one row and the
  request alone (no corpus statistics), and the result carries no total, so a row that was not passed in cannot
  change what comes out.
*/

import { BM25_STOP_WORDS } from "./lexical-tokens";

/** Off unless the value is exactly `true`; unset, `false`, `1` and typos all keep today's behaviour. */
export function worldRouterEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.TAVONEL_WORLD_ROUTER === "true";
}

/** One `world_catalog` row the caller has already authorized. */
export interface WorldCatalogEntry {
  workspaceKey: string;
  collectionId: string;
  title: string;
  issuerSummary: string;
  periodSummary: string;
  docCount: number;
  updatedAt: string;
  /** Words from the sources beyond the name (keywords, tags, summary). Matched by `query` only, and never returned. */
  topicSummary?: string;
}

export interface FindWorldsRequest {
  query?: string;
  /** Company or other entity name. Every word of it must appear, or the world is left out. */
  entity?: string;
  /** For example `Q1 2025`, `FY2025` or `2025년 1분기`. Every word of it must appear. */
  period?: string;
  /** Where `entity` must appear: `issuer` reads the issuer summary only; `any` (the default) also reads the title. */
  role?: "issuer" | "any";
  limit?: number;
}

export interface WorldMatch {
  collectionId: string;
  title: string;
  issuerSummary: string;
  periodSummary: string;
  docCount: number;
  updatedAt: string;
  score: number;
  matchedTerms: string[];
}

export const FIND_WORLDS_DEFAULT_LIMIT = 5;
export const FIND_WORLDS_MAX_LIMIT = 20;

const STOPWORDS = new Set(["a", "an", "and", "for", "form", "of", "the"]);
const WEIGHT = { title: 3, issuer: 2, period: 1, topic: 1 } as const;
// Hangul, kana and Han words carry suffixes without a space (`애플의`), so these match inside a word.
const UNSPACED_SCRIPT = /[\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u;

function terms(text: string): string[] {
  const normalized = text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/['’]s(?![\p{L}\p{N}])/gu, "")
    // `10-Q`, `10 Q` and `10Q` are one filing type; likewise 10-K, 8-K, 20-F and 6-K.
    .replace(/(^|[^\p{L}\p{N}])(10|20|8|6)[\s‐-―-]*([qkf])(?![a-z0-9])/gu, "$1$2$3")
    .replace(/(^|[^\p{L}\p{N}])fy[\s-]*(?=(?:19|20)\d\d(?!\d))/gu, "$1")
    .replace(/((?:19|20)\d\d)\s*년/gu, "$1 ")
    .replace(/(^|\D)([1-4])\s*분기/gu, "$1 q$2 ")
    .replace(/(^|[^\p{L}\p{N}])([1-4])q(?![a-z0-9])/gu, "$1q$2");
  const words = normalized.match(/[\p{L}\p{N}]+/gu) ?? [];
  return [...new Set(words.filter((word) => !STOPWORDS.has(word)))];
}

/** The query words that name a subject: what a World's source text is asked whether it holds. */
export function subjectTerms(query: string): string[] {
  return terms(query).filter((term) => !BM25_STOP_WORDS.has(term));
}

// One trailing Korean particle, longest first. Many nouns end in the same letters (`제주도`), see has().
const PARTICLE = /(?:에서|으로|의|은|는|이|가|을|를|에|로|와|과|도|만)$/u;

function has(words: readonly string[], term: string): boolean {
  if (words.some((word) => word === term || (UNSPACED_SCRIPT.test(term) && term.length > 1 && word.includes(term)))) {
    return true;
  }
  const stem = term.replace(PARTICLE, "");
  if (stem === term || stem.length < 2) return false;
  // A two-letter stem must be a whole word: `제주도` must not find `제주항공`.
  return words.some((word) => word === stem || (stem.length > 2 && word.includes(stem)));
}

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function boundedLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isInteger(limit) || limit < 1) return FIND_WORLDS_DEFAULT_LIMIT;
  return Math.min(limit, FIND_WORLDS_MAX_LIMIT);
}

/**
 * Ranks authorized catalog rows. Order: most query words matched, then weighted score (title over issuer over
 * period), then newest, then collection id. With no query, entity or period it lists the rows newest first.
 * A request that was given but holds no searchable word matches nothing rather than everything.
 */
export function findWorlds(catalog: readonly WorldCatalogEntry[], request: FindWorldsRequest = {}): WorldMatch[] {
  const { query, entity, period, role = "any" } = request;
  if (role !== "any" && role !== "issuer") return [];

  const wanted = [query, entity, period].map((value) => (value?.trim() ? terms(value) : null));
  if (wanted.some((list) => list !== null && list.length === 0)) return [];
  const [queryTerms, entityTerms, periodTerms] = wanted;

  const ranked: { match: WorldMatch; coverage: number; workspaceKey: string }[] = [];
  for (const row of catalog) {
    const title = terms(row.title);
    const issuer = terms(row.issuerSummary);
    const periods = terms(row.periodSummary);
    const topics = terms(row.topicSummary ?? "");
    // Page words are many and loose, so they count only when they hold every subject word of the query.
    const subjects = query?.trim() ? subjectTerms(query) : [];
    const onTopic = subjects.length > 0 && subjects.every((term) => [title, issuer, topics].some((words) => has(words, term)));

    const entityFields = role === "issuer" ? [issuer] : [issuer, title];
    if (entityTerms && !entityTerms.every((term) => entityFields.some((words) => has(words, term)))) continue;
    if (periodTerms && !periodTerms.every((term) => has(periods, term) || has(title, term))) continue;

    const matched = new Set<string>();
    let score = 0;
    let coverage = 0;
    const all = new Set([...(queryTerms ?? []), ...(entityTerms ?? []), ...(periodTerms ?? [])]);
    for (const term of all) {
      const weight =
        (has(title, term) ? WEIGHT.title : 0) + (has(issuer, term) ? WEIGHT.issuer : 0) + (has(periods, term) ? WEIGHT.period : 0)
        + (onTopic && subjects.includes(term) && has(topics, term) ? WEIGHT.topic : 0);
      if (!weight) continue;
      score += weight;
      matched.add(term);
      if (queryTerms?.includes(term)) coverage += 1;
    }
    if (queryTerms && coverage === 0) continue;

    ranked.push({
      coverage,
      workspaceKey: row.workspaceKey,
      match: {
        collectionId: row.collectionId,
        title: row.title,
        issuerSummary: row.issuerSummary,
        periodSummary: row.periodSummary,
        docCount: row.docCount,
        updatedAt: row.updatedAt,
        score,
        matchedTerms: [...matched].sort(compare),
      },
    });
  }

  const time = (value: string): number => Date.parse(value) || 0;
  ranked.sort(
    (a, b) =>
      b.coverage - a.coverage ||
      b.match.score - a.match.score ||
      time(b.match.updatedAt) - time(a.match.updatedAt) ||
      compare(a.match.collectionId, b.match.collectionId) ||
      compare(a.workspaceKey, b.workspaceKey),
  );
  return ranked.slice(0, boundedLimit(request.limit)).map((entry) => entry.match);
}

export interface ScopeFilterInput {
  documentIds?: readonly string[] | null;
  issuerEntityId?: string | null;
  fiscalPeriod?: string | null;
}

/** `null` means "no restriction on this field", which is what every caller got before scope filters existed. */
export interface ScopeFilter {
  documentIds: string[] | null;
  issuerEntityId: string | null;
  fiscalPeriod: string | null;
}

/*
  A filter must never widen by accident. An empty document list stays empty (no documents, not all of them), and a
  value of the wrong type or a blank string is an error rather than a dropped restriction.
*/
function scopeText(value: unknown, field: string): string {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) throw new TypeError(`invalid_scope_filter: ${field}`);
  return text;
}

export function normalizeScopeFilter(input?: ScopeFilterInput | null): ScopeFilter {
  const { documentIds, issuerEntityId, fiscalPeriod } = input ?? {};
  if (documentIds != null && !Array.isArray(documentIds)) throw new TypeError("invalid_scope_filter: documentIds");
  return {
    documentIds:
      documentIds == null ? null : [...new Set(documentIds.map((id) => scopeText(id, "documentIds")))].sort(compare),
    issuerEntityId: issuerEntityId == null ? null : scopeText(issuerEntityId, "issuerEntityId"),
    fiscalPeriod: fiscalPeriod == null ? null : scopeText(fiscalPeriod, "fiscalPeriod"),
  };
}
