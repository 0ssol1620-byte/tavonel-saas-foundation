/*
  Ask's relevance floor (s56 live MCP E2E). Dense retrieval always returns nearest neighbours, so a
  question the World says nothing about still filled the packet and was reported grounded.

  The floor is mainly lexical because the reranker's scores are not calibrated: bge-reranker-base
  has scored a usable region below 0.001. A high score is trusted to admit (paraphrase the words
  cannot see); a low one never refuses by itself.

  Refused: no strong reranker score AND fewer than half of the question's content words occur
  anywhere in the cited evidence. Not judged, so admitted as before: a question with no content
  word, one that names a known financial concept, and Chinese or Japanese words.

  A Korean question over evidence with no Hangul (an English filing) cannot be matched word for
  word, and used to be admitted unjudged (live: a subway fare grounded in Apple's 10-Q). It now
  fails closed: at least half of its subject words must translate, through KOREAN_BRIDGE, to words
  the evidence holds, or the reranker must score a region at CROSS_SCRIPT_RERANKER_SCORE. The
  ordinary strong score is not trusted across languages. A product or company name (ENTITY_STEMS)
  cannot carry that half alone: when the question also asks something about it, one of the other
  words must translate too (live: "아이폰 19 출시일은?" passed on "아이폰" at a score of 0.025).

  Guidance and launch dates are refused unless a cited region mentions them or the reranker reaches
  CROSS_SCRIPT_RERANKER_SCORE: "Apple revenue guidance" is otherwise half made of words any filing has.

  Two attributes are checked before any of that (pay or net worth, and birth date), because such a question is built from words the
  evidence does use (launch QA: "IAMGOLD CEO Renaud Adams's annual salary in 2024?" over a quarterly
  report): such a question is refused unless a cited region mentions the attribute, and, when
  the question names a role or a person, mentions that role or person in the same region. Neither a
  high reranker score nor a financial concept overrides it.

  Known ceiling: an off-topic question built from words the evidence happens to use is admitted,
  unless it asks for one of the attributes above. A Korean question about something KOREAN_BRIDGE
  does not list is refused over English evidence unless the reranker is confident.
*/
import { expandFinancialConcepts } from "./financial-concept-expansion";
import { bm25Tokens, expandedTokens, normalizeBm25Tokens } from "./lexical-tokens";

export const OFF_TOPIC_REASON = "QUESTION_NOT_SUPPORTED_BY_EVIDENCE";
export const STRONG_RERANKER_SCORE = 0.01;
export const MIN_TERM_COVERAGE = 0.5;
// ponytail: uncalibrated on cross-language pairs; measure Korean-over-English scores before lowering.
export const CROSS_SCRIPT_RERANKER_SCORE = 0.5;

/*
  Both bars are read against bge-reranker-base probabilities. Another serving reranker scores on its
  own distribution: measure it and pass its own thresholds instead of editing these.
*/
export type RerankerScoreThresholds = Readonly<{
  /** Admits same-script evidence on the score alone. */
  strong: number;
  /** Admits on the score alone across scripts, for guidance or launch dates, and across Worlds. */
  crossScript: number;
}>;
export const BGE_RERANKER_BASE_THRESHOLDS: RerankerScoreThresholds = Object.freeze({
  strong: STRONG_RERANKER_SCORE,
  crossScript: CROSS_SCRIPT_RERANKER_SCORE,
});

/* Words that ask for something without naming what: they match or miss regardless of the subject. */
export const ASKING_WORDS: ReadonlySet<string> = new Set([
  "answer", "best", "current", "describe", "explain", "find", "give", "good", "know", "list", "make",
  "many", "much", "please", "say", "show", "summarize", "summary", "tell", "today", "want", "way",
  "알려줘", "알려주세요", "설명", "인가요", "뭐야", "언제", "며칠", "얼마", "얼마야", "얼마인가요",
]);

// Chinese and Japanese have no word boundaries here, so their terms are never judged.
const SCRIPTS = [/\p{Script=Latin}/u, /\p{Script=Hangul}/u];
const HANGUL = /\p{Script=Hangul}/u;

/*
  The shared stemmer is conservative on purpose (ranking); presence only asks whether the subject is
  there, so word family counts: endings come off and retain/retention, maintain/maintenance meet.
*/
const root = (token: string) => token
  .replace(/^([a-z]{3,}?)(?:ations?|itions?|tions?|ments?|ances?|ences?|ings?|als?|ed|es|e|s|y)$/, "$1")
  .replace(/tain$/, "ten");
const sameFamily = (a: string, b: string) =>
  a === b || (Math.min(a.length, b.length) >= 5 && (a.startsWith(b) || b.startsWith(a)));

/* Korean word stems a filing question uses, each with how an English filing writes it. */
const KOREAN_BRIDGE: ReadonlyArray<readonly [string, RegExp]> = [
  ["매출", /\b(?:revenues?|sales)\b/i], ["수익", /\b(?:revenues?|income|earnings|profit)\b/i],
  ["순이익", /\b(?:net income|net earnings|profit)\b/i], ["영업이익", /\boperating (?:income|profit)\b/i],
  ["이익", /\b(?:income|profit|earnings|margin)\b/i], ["마진", /\bmargins?\b/i],
  ["비용", /\b(?:costs?|expenses?)\b/i], ["원가", /\bcosts?\b/i], ["자산", /\bassets?\b/i],
  ["부채", /\b(?:debt|liabilit\w+)\b/i], ["차입", /\b(?:debt|borrowings?|notes)\b/i], ["현금", /\bcash\b/i],
  ["자본", /\b(?:capital|equity)\b/i], ["주식", /\b(?:shares?|stock)\b/i], ["자사주", /\brepurchas\w+/i],
  ["배당", /\bdividends?\b/i], ["재고", /\binventor\w+/i], ["직원", /\bemployees?\b/i],
  ["임직원", /\bemployees?\b/i], ["연구", /\bresearch\b/i], ["개발", /\bdevelopment\b/i],
  ["투자", /\binvest\w*/i], ["세금", /\btax(?:es)?\b/i], ["법인세", /\btax(?:es)?\b/i], ["세율", /\btax rate\b/i],
  ["계약", /\b(?:contracts?|agreements?)\b/i], ["해지", /\bterminat\w+/i], ["소송", /\b(?:litigation|lawsuits?|legal)\b/i],
  ["위험", /\brisks?\b/i], ["리스크", /\brisks?\b/i], ["관세", /\btariffs?\b/i], ["환율", /\b(?:exchange rates?|currenc\w+)\b/i],
  ["제품", /\bproducts?\b/i], ["서비스", /\bservices?\b/i], ["아이폰", /\biphone\b/i], ["생산", /\bproduc\w+/i],
  ["이연", /\bdeferred\b/i], ["증가", /\b(?:increas\w+|grow\w+|higher)\b/i], ["감소", /\b(?:decreas\w+|declin\w+|lower)\b/i],
  ["판매", /\b(?:sales|sold)\b/i], ["실적", /\b(?:results|performance|sales|revenues?)\b/i],
  ["성장", /\b(?:increas\w+|grow\w+)\b/i], ["가격", /\bpric\w+/i], ["수요", /\bdemand\b/i], ["공급", /\bsuppl\w+/i],
  ["애플", /\bapple\b/i], ["아이패드", /\bipad\b/i],
  ["보수", /\b(?:salar\w+|compensation|remunerat\w+)\b/i], ["연봉", /\b(?:salar\w+|compensation|remunerat\w+)\b/i],
  ["급여", /\b(?:salar\w+|wages?|compensation|payroll)\b/i], ["임금", /\b(?:salar\w+|wages?|compensation|payroll)\b/i],
  ["순자산", /\bnet worth\b/i], ["대표", /\b(?:chief executive|ceo)\b/i], ["설립", /\b(?:founded|incorporated|established)\b/i],
];
/* Names that say which thing is asked about, not what is asked about it. */
const ENTITY_STEMS: ReadonlySet<string> = new Set(["애플", "아이폰", "아이패드"]);
/* Korean words that frame a question without naming its subject. */
const KOREAN_FRAMING = /^(?:얼마|어떻|어떤|무슨|뭐|언제|어디|누구|있|없|되|됐|인가|였|했|알려|설명|말해|보여|궁금|정리|요약|회사|기업|회계|분기|연도|올해|작년|전년|지난|이번|대비|예상|보고|문서|주요|내용|관련|대해|기준)/;

/* Roles a pay question names, each with the other ways a filing writes it. */
const ROLES: readonly RegExp[] = [
  /\bceo\b|chief executive|최고\s?경영자|대표이사/i,
  /\bcfo\b|chief financial|최고\s?재무책임자/i,
  /\bcoo\b|chief operating|최고\s?운영책임자/i,
  /\bchair(?:man|woman|person)?\b|회장|의장/i,
  /\bpresident\b|사장/i,
  /\bdirectors?\b|이사/i,
  /\bexecutives?\b|임원/i,
];
const PAY_QUESTION = /\b(?:salary|salaries|wages?|remuneration|compensation|base pay|pay package)\b|연봉|급여|임금/i;
/* "How much was X paid" and "what does the CEO earn" ask for pay without a pay noun. */
const PAID_QUESTION = /\bhow much (?:is|was|are|were)\b.{0,40}\bpaid\b|\b(?:does|did) (?:the )?(?:ceo|cfo|coo|chief \w+ officer|president|chair\w*)\b.{0,30}\b(?:earn|make)\b/i;
const PAY_EVIDENCE = /\b(?:salary|salaries|wages?|remunerat\w*|compensation|base pay|pay package|payroll|bonus(?:es)?)\b|연봉|급여|임금|보수|보상/i;
/* Two capitalised words in a row read as a person's name; these open questions and are not one. */
const NOT_A_NAME: ReadonlySet<string> = new Set(["Are", "Did", "Does", "How", "Is", "The", "Was", "Were", "What", "Who"]);

const BIRTH = /\b(?:date of birth|birth ?date|birthday|born)\b|생년월일|생일|출생|태어/i;

/* What a question asks about, and how a region that answers it says so. */
const PREDICATES: ReadonlyArray<{ asked: RegExp; stated: RegExp }> = [
  {
    asked: /\b(?:revenue|sales|earnings|eps|margin|income|profit|production) (?:guidance|outlook)\b|\b(?:guidance|outlook) for\b|가이던스/i,
    stated: /\b(?:guidance|outlook|forecasts?)\b|가이던스|전망/i,
  },
  {
    asked: /\b(?:launch|release) date\b|출시\s?(?:일|날짜|시기|예정)|언제.{0,10}출시|출시.{0,6}언제/i,
    stated: /\b(?:launch\w*|introduc\w+|unveil\w*|release date|on sale)\b|출시/i,
  },
];
/* "Accounting guidance" is a standard, not a forecast. */
const ACCOUNTING_STANDARD = /\b(?:FASB|ASU|accounting (?:standards?|guidance|pronouncements?))\b/i;

/** False when the question asks for guidance or a launch date and no cited region mentions one. */
function askedPredicatePresent(question: string, texts: readonly string[]): boolean {
  return PREDICATES.every(({ asked, stated }) => !asked.test(question) ||
    texts.some((text) => !ACCOUNTING_STANDARD.test(text) && stated.test(text)));
}

/** False when the question asks for a person's pay, net worth or birth date and no cited region states anything of the kind. */
function askedAttributePresent(question: string, texts: readonly string[]): boolean {
  if (/\bnet worth\b|순자산가치/i.test(question)) return texts.some((text) => /\bnet worth\b|순자산/i.test(text));
  const roles = ROLES.filter((role) => role.test(question));
  const birth = BIRTH.test(question);
  if (!birth && !PAY_QUESTION.test(question) && !PAID_QUESTION.test(question)) return true;
  const surnames = [...question.matchAll(/(\p{Lu}\p{Ll}+)\s+(\p{Lu}\p{Ll}+)/gu)]
    .filter(([, first]) => !NOT_A_NAME.has(first!))
    .map(([, , last]) => last!);
  const named = (text: string) =>
    (roles.length === 0 && surnames.length === 0) || roles.some((role) => role.test(text)) || surnames.some((name) => text.includes(name));
  const stated = birth ? BIRTH : PAY_EVIDENCE;
  return texts.some((text) => stated.test(text) && named(text));
}

export function questionSupportedByEvidence(
  question: string,
  evidence: ReadonlyArray<{ text: string; rerankerScore?: number | null }>,
  thresholds: RerankerScoreThresholds = BGE_RERANKER_BASE_THRESHOLDS,
): boolean {
  if (!askedAttributePresent(question, evidence.map((item) => item.text))) return false;
  const text = evidence.map((item) => item.text).join("\n");
  if (!evidence.some((item) => (item.rerankerScore ?? 0) >= thresholds.crossScript)
    && !askedPredicatePresent(question, evidence.map((item) => item.text))) return false;
  // "Apple의" is two words: left glued, its first two letters alone would count as a match.
  const spaced = question.normalize("NFKC")
    .replace(/(\p{Script=Latin})(?=\p{Script=Hangul})|(\p{Script=Hangul})(?=\p{Script=Latin})/gu, "$& ");
  const crossScript = HANGUL.test(spaced) && !HANGUL.test(text);
  const strong = crossScript ? thresholds.crossScript : thresholds.strong;
  if (evidence.some((item) => (item.rerankerScore ?? 0) >= strong)) return true;
  if (expandFinancialConcepts(question).matches.length > 0) return true;
  if (crossScript) {
    const subjects = [...new Set(bm25Tokens(spaced))].filter((term) =>
      HANGUL.test(term) && !/\p{N}/u.test(term) && !ASKING_WORDS.has(term) && !KOREAN_FRAMING.test(term));
    const translates = (term: string) =>
      KOREAN_BRIDGE.some(([stem, english]) => term.includes(stem) && english.test(text));
    const bridged = subjects.filter(translates);
    if (bridged.length < subjects.length * MIN_TERM_COVERAGE) return false;
    const asked = subjects.filter((term) => ![...ENTITY_STEMS].some((name) => term.startsWith(name)));
    if (asked.length > 0 && !asked.some(translates)) return false;
  }
  const held = [...new Set(bm25Tokens(text).map(root))];
  const usedScripts = SCRIPTS.filter((script) => script.test(text));
  const terms = [...new Set(bm25Tokens(spaced))].filter((term) =>
    // Numbers and years occur in any filing, so they are no evidence of subject.
    !/\p{N}/u.test(term) && !ASKING_WORDS.has(term) && usedScripts.some((script) => script.test(term)));
  if (terms.length === 0) return true;
  // Korean endings stay glued to the word, so its first two syllables are enough.
  const matched = terms.filter((term) => (HANGUL.test(term) && text.includes(term.slice(0, 2))) ||
    normalizeBm25Tokens(expandedTokens(term)).concat(term).map(root)
      .some((form) => held.some((other) => sameFamily(form, other))));
  return matched.length >= terms.length * MIN_TERM_COVERAGE;
}
