/*
  Ask's relevance floor (s56 live MCP E2E). Dense retrieval always returns nearest neighbours, so a
  question the World says nothing about still filled the packet and was reported grounded.

  The floor is mainly lexical because the reranker's scores are not calibrated: bge-reranker-base
  has scored a usable region below 0.001. A high score is trusted to admit (paraphrase the words
  cannot see); a low one never refuses by itself.

  Refused: no strong reranker score AND fewer than half of the question's content words occur
  anywhere in the cited evidence. Not judged, so admitted as before: a question with no content
  word, one that names a known financial concept, and words in a script the evidence does not use
  (a Korean question over an English filing).

  One attribute is checked before any of that, because such a question is built from words the
  evidence does use (launch QA: "IAMGOLD CEO Renaud Adams's annual salary in 2024?" over a quarterly
  report): a question about pay or net worth is refused unless a cited region mentions it, and, when
  the question names a role or a person, mentions that role or person in the same region. Neither a
  high reranker score nor a financial concept overrides it.

  Known ceiling: an off-topic question built from words the evidence happens to use is admitted,
  unless it asks for one of the attributes above.
*/
import { expandFinancialConcepts } from "./financial-concept-expansion";
import { bm25Tokens, expandedTokens, normalizeBm25Tokens } from "./lexical-tokens";

export const OFF_TOPIC_REASON = "QUESTION_NOT_SUPPORTED_BY_EVIDENCE";
export const STRONG_RERANKER_SCORE = 0.01;
export const MIN_TERM_COVERAGE = 0.5;

/* Words that ask for something without naming what: they match or miss regardless of the subject. */
const ASKING_WORDS: ReadonlySet<string> = new Set([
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

/** False when the question asks for a person's pay or net worth and no cited region states anything of the kind. */
function askedAttributePresent(question: string, texts: readonly string[]): boolean {
  if (/\bnet worth\b|순자산가치/i.test(question)) return texts.some((text) => /\bnet worth\b|순자산/i.test(text));
  const roles = ROLES.filter((role) => role.test(question));
  if (!PAY_QUESTION.test(question) && !PAID_QUESTION.test(question)) return true;
  const surnames = [...question.matchAll(/(\p{Lu}\p{Ll}+)\s+(\p{Lu}\p{Ll}+)/gu)]
    .filter(([, first]) => !NOT_A_NAME.has(first!))
    .map(([, , last]) => last!);
  const named = (text: string) =>
    (roles.length === 0 && surnames.length === 0) || roles.some((role) => role.test(text)) || surnames.some((name) => text.includes(name));
  return texts.some((text) => PAY_EVIDENCE.test(text) && named(text));
}

export function questionSupportedByEvidence(
  question: string,
  evidence: ReadonlyArray<{ text: string; rerankerScore?: number | null }>,
): boolean {
  if (!askedAttributePresent(question, evidence.map((item) => item.text))) return false;
  if (evidence.some((item) => (item.rerankerScore ?? 0) >= STRONG_RERANKER_SCORE)) return true;
  if (expandFinancialConcepts(question).matches.length > 0) return true;
  const text = evidence.map((item) => item.text).join("\n");
  const held = [...new Set(bm25Tokens(text).map(root))];
  const usedScripts = SCRIPTS.filter((script) => script.test(text));
  const terms = [...new Set(bm25Tokens(question))].filter((term) =>
    // Numbers and years occur in any filing, so they are no evidence of subject.
    !/\p{N}/u.test(term) && !ASKING_WORDS.has(term) && usedScripts.some((script) => script.test(term)));
  if (terms.length === 0) return true;
  // Korean endings stay glued to the word, so its first two syllables are enough.
  const matched = terms.filter((term) => (HANGUL.test(term) && text.includes(term.slice(0, 2))) ||
    normalizeBm25Tokens(expandedTokens(term)).concat(term).map(root)
      .some((form) => held.some((other) => sameFamily(form, other))));
  return matched.length >= terms.length * MIN_TERM_COVERAGE;
}
