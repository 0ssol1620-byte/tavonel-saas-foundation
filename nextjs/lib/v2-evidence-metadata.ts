/*
  Structured metadata of one cited region, for the cross-World verdict. Pure and deterministic.

  Two documents giving different figures under one key are reported as a conflict, so this reads only a whole sentence of
  one of two forms and nulls everything else. A qualifier it does not know ("Data Center revenue", "about", "up 5%",
  "not") leaves the sentence unread.

    [In <period>,] [<issuer>'s | our | the company's] [total] <metric> was <figure>.
    <subject> accounted for <n>% of <base revenue|sales|assets|expenses>.

  ponytail: English sentences and a closed metric list. Tables, other languages and longer sentences are never compared.
*/

import type { Period } from "./v2-cross-world-verdict";

export type Issuer = Readonly<{ entityId: string; aliases: readonly string[] }>;

export type EvidenceMetadata = {
  entityId: string | null;
  metric: string | null;
  unit: string | null;
  value: string | null;
  denominator: string | null;
  period: Period | null;
};

const LEGAL_SUFFIX = /[\s,]+(?:inc\.?|incorporated|corporation|corp\.?|company|co\.|ltd\.?|limited|plc|ag|n\.v\.|s\.a\.|holdings)$/i;
const plain = (text: string) => text.normalize("NFKC").replace(/[’‘]/g, "'").replace(/\s+/g, " ").trim();
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const wordIn = (text: string, word: string) => new RegExp(`(?:^|[^\\p{L}\\p{N}])${escape(word)}(?![\\p{L}\\p{N}])`, "iu").test(text);

/**
 * The company a World is about, from names that end in a legal form ("Apple Inc. — Form 10-K"). A name without one is
 * not taken for a company, and names of two companies give none.
 */
export function issuerOf(labels: readonly string[]): Issuer | null {
  const found = new Map<string, Set<string>>();
  for (const label of labels) {
    const name = plain(label).split(/\s+[—–|-]\s+|:\s+|\s*\(/)[0]!;
    let core = name;
    while (LEGAL_SUFFIX.test(core)) core = core.replace(LEGAL_SUFFIX, "");
    if (core === name || !core) continue;
    const key = core.toLowerCase();
    const aliases = found.get(key) ?? new Set([key]);
    // "Taiwan Semiconductor Manufacturing Company Limited" is asked about as TSMC.
    const initials = name.replace(/[\s,]+(?:inc\.?|ltd\.?|limited|plc)$/i, "").split(/[\s,]+/).map((word) => word[0]).join("").toLowerCase();
    if (initials.length >= 3) aliases.add(initials);
    found.set(key, aliases);
  }
  if (found.size !== 1) return null;
  const [entityId, aliases] = [...found][0]!;
  return { entityId, aliases: [...aliases] };
}

/** The companies a comparing question names, out of those the caller's Worlds are about. Fewer than two is no comparison. */
export function comparisonSides(question: string, issuers: readonly Issuer[]): { entityId: string }[] {
  const asked = plain(question);
  if (!/\b(?:compar(?:e|es|ed|ing|ison)|versus|vs\.?|than|difference between)(?![a-z])/i.test(asked)) return [];
  const named = new Set(issuers.filter((issuer) => issuer.aliases.some((alias) => wordIn(asked, alias))).map((issuer) => issuer.entityId));
  return named.size < 2 ? [] : [...named].sort().map((entityId) => ({ entityId }));
}

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const ENDED = `(?:${MONTHS.join("|")}) \\d{1,2}, \\d{4}`;
const ORDINALS = ["first", "second", "third", "fourth"];

type Span = { start: string; endExclusive: string };

/** The day after "September 27, 2025", or null for a day that does not exist. */
function dayAfter(printed: string): string | null {
  const [, month, day, year] = /^(\w+) (\d+), (\d+)$/.exec(printed)!;
  const index = MONTHS.indexOf(month!.toLowerCase());
  const date = new Date(Date.UTC(Number(year), index, Number(day)));
  if (date.getUTCMonth() !== index) return null;
  return new Date(date.getTime() + 86_400_000).toISOString().slice(0, 10);
}

/*
  No dates are invented. A fiscal or bare quarter label means a different range for each company, so it is kept as the
  company's own label: it matches only the same label of the same company.
*/
const PERIODS: ReadonlyArray<readonly [string, (match: RegExpExecArray, entityId: string) => Span | null]> = [
  [`(?:the )?(?:fiscal )?(year|quarter|three months) ended (${ENDED})`, (match) => {
    const end = dayAfter(match[2]!);
    if (!end) return null;
    if (match[1]!.toLowerCase() !== "year") return { start: "quarter-ended", endExclusive: end };
    return end.endsWith("-01-01") ? { start: `${Number(end.slice(0, 4)) - 1}-01-01`, endExclusive: end } : { start: "year-ended", endExclusive: end };
  }],
  [`(?:the )?(${ORDINALS.join("|")}) quarter of (?:(?:fiscal(?: year)?|FY) ?)?(\\d{4})`, (match, entity) =>
    ({ start: `label:${entity}`, endExclusive: `Q${ORDINALS.indexOf(match[1]!.toLowerCase()) + 1}-${match[2]}` })],
  [`Q([1-4]) (?:(?:fiscal(?: year)?|FY) ?)?(\\d{4})`, (match, entity) => ({ start: `label:${entity}`, endExclusive: `Q${match[1]}-${match[2]}` })],
  [`calendar(?: year)? (\\d{4})`, (match) => ({ start: `${match[1]}-01-01`, endExclusive: `${Number(match[1]) + 1}-01-01` })],
  [`(?:fiscal(?: year)? ?|FY ?)(\\d{4})`, (match, entity) => ({ start: `label:${entity}`, endExclusive: `FY${match[1]}` })],
  // A bare year may be fiscal or calendar: the sentence is read, the period stays unknown.
  [`(?:in|for|during) \\d{4}(?!\\d)`, () => null],
];

/** Takes the first period phrase out of the sentence. A second one stays in and stops the sentence being read. */
function takePeriod(sentence: string, entityId: string): { rest: string; period: Period | null } {
  for (const [source, read] of PERIODS) {
    const match = new RegExp(`(?:\\b(?:in|for|during) )?\\b${source}`, "i").exec(sentence);
    if (!match) continue;
    // The optional preposition is not one of the source's groups, so group numbers are unchanged.
    const rest = `${sentence.slice(0, match.index)}${sentence.slice(match.index + match[0].length)}`
      .replace(/^\s*,\s*/, "").replace(/\s*,\s*(?=\.?$)/, "").replace(/\s+/g, " ").replace(/ (?=[.,])/g, "").trim();
    return { rest, period: read(match, entityId) };
  }
  return { rest: sentence, period: null };
}

const METRICS: ReadonlyArray<readonly [string, string]> = [
  ["net revenues?|revenues?|net sales", "revenue"],
  ["net income", "net_income"],
  ["operating income", "operating_income"],
  ["gross profit", "gross_profit"],
  ["gross margin", "gross_margin"],
  ["operating margin", "operating_margin"],
  ["diluted earnings per share", "diluted_eps"],
  ["research and development expenses?", "rnd_expense"],
];

const FIGURE = "-?(?:(?:US\\$|NT\\$|\\$|€|£) ?)?-?(?:\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.\\d+)?(?: ?(?:thousand|million|billion|trillion|bn|[KMBT])\\b| ?%)?";
const UNITS: ReadonlyArray<readonly [RegExp, string]> = [[/%$/, "percent"], [/NT\$/, "TWD"], [/\$/, "USD"], [/€/, "EUR"], [/£/, "GBP"]];
const unitOf = (figure: string) => UNITS.find(([pattern]) => pattern.test(figure))?.[1] ?? null;

type Fact = Omit<EvidenceMetadata, "entityId">;

function factOf(sentence: string, issuer: Issuer): Fact | null {
  const { rest, period } = takePeriod(sentence, issuer.entityId);
  const names = issuer.aliases.map(escape).join("|");
  // The issuer may be written with its legal form.
  const self = `(?:(?:${names})(?:,? (?:inc|incorporated|corporation|corp|company|ltd|limited|plc))?(?:'s)?|our|the company's)`;
  for (const [words, metric] of METRICS) {
    const match = new RegExp(`^(?:${self} )?(?:total )?(?:${words}) (?:was|were|totaled|totalled) (${FIGURE})\\.$`, "i").exec(rest);
    if (match) return { metric, unit: unitOf(match[1]!), value: match[1]!, denominator: null, period };
  }
  const share = new RegExp(
    `^([\\p{L}\\p{N}' -]{2,60}?) (?:accounted for|represented|was|were) (\\d+(?:\\.\\d+)? ?%) of (?:${self} |the )?((?:[\\p{L}-]+ ){0,3}?(?:revenues?|sales|assets|expenses))\\.$`, "iu",
  ).exec(rest);
  // "One customer" or "it" does not say which one, so two such sentences are not one metric.
  if (!share || /^(?:a|an|one|another|it|this|that|each|no|the other|other|our largest|the largest)\b(?! [A-Z]\b)/i.test(share[1]!)) return null;
  const base = share[3]!.toLowerCase().replace(/revenues?$|sales$/, "revenue");
  return {
    metric: `share:${share[1]!.toLowerCase()}`,
    unit: "percent",
    value: share[2]!,
    denominator: `${issuer.entityId}:${/^(?:total )?(?:net )?revenue$/.test(base) ? "total_revenue" : base}`,
    period,
  };
}

/**
 * `cited` is the text the answer cites. The company is the World's issuer unless the text names another one of `others`;
 * figures are read only when exactly one sentence states one.
 */
export function extractEvidenceMetadata(cited: string, issuer: Issuer | null, others: readonly Issuer[] = []): EvidenceMetadata {
  const none: EvidenceMetadata = { entityId: null, metric: null, unit: null, value: null, denominator: null, period: null };
  const text = plain(cited).replace(/\b(Inc|Corp|Co|Ltd)\./g, "$1");
  if (!issuer || others.some((other) => other.entityId !== issuer.entityId && other.aliases.some((alias) => wordIn(text, alias)))) return none;
  const facts = (text.match(/.+?(?:[.!?](?=\s|$)|$)/g) ?? []).flatMap((sentence) => factOf(sentence.trim(), issuer) ?? []);
  return { ...none, entityId: issuer.entityId, ...(facts.length === 1 ? facts[0] : {}) };
}
