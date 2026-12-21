// A1 of the SOTA1 memory-benchmark design (nextjs/docs/research/SOTA1_MEMORY_DESIGN_2026-12-13.md):
// pull the exact-match material out of a question -- quoted strings, capitalised multi-word names
// and numbers (including 1-digit numbers and years, which lexical-tokens.ts drops because its
// token regex needs 2+ characters) -- and emit a deterministic plan a future phrase/AND tsquery
// RPC (A2) can run. Pure code: no I/O, no clock, no model. NOT wired into retrieval; lexical-tokens.ts
// and lexical-search.ts are untouched.
//
// Plan shape:
//   terms   -- single tokens that must each appear: numbers, and one-token quoted strings
//   phrases -- space-joined token runs that must appear adjacent and in order: capitalised
//              multi-word names and multi-token quoted strings (feed to phraseto_tsquery)
// Both are lowercase NFKC tokens made only of letters/digits (the same SAFE_TOKEN rule as
// lexical-search.ts), so no output can carry tsquery syntax (& | ! ( ) : * < > ' \ whitespace).
// Callers must still pass them as bound parameters to plainto/phraseto_tsquery, never splice.
//
// Rules, fixed here rather than guessed per call site:
//   - Input is clipped to 2000 chars; output is capped at 8 terms and 6 phrases (first
//     occurrences in question order, deduplicated), phrases at 8 tokens, tokens at 64 chars.
//   - Quotes: "..." and curly/guillemet/CJK-bracket pairs. Single quotes are never quote
//     marks (apostrophes: "Caroline's"). Quoted text is removed before names/numbers are read.
//   - A number is a digit run not touching a Latin letter/digit/./,/_/- on its left, and not followed by
//     a digit, by .digit/,digit (decimals and thousands are skipped, not mangled), or by a Latin
//     letter ("3rd", "10am", "mp3" would index as different tokens). Hangul/CJK may follow ("3명",
//     "2023년"). ISO dates (2023-05-17) are left to relative-date.ts and emit nothing.
//   - A name is 2+ consecutive Title-case words after stripping leading/trailing NOT_A_NAME
//     words (question words, months, weekdays...). A lone capitalised word is NOT emitted: it is
//     indistinguishable from a sentence starter, and the OR lexical channel already carries it.
//     ponytail: multi-word names only; single proper nouns need sentence-position context, add
//     when the A3 measurement shows single-name precision is the bottleneck.
//   - Hangul has no case, so Korean contributes quoted strings and numbers only.
//
// RECONCILE AT WIRING TIME: NOT_A_NAME below is a minimal local list. query-expansion.ts in
// 3707f53f (fix/locomo-retrieval-20261213, not merged) has the canonical NOT_A_NAME; when that
// branch has merged and A3 wires this module, replace this list with an import of that one so the
// two channels never disagree about what is a name.

import { matchAllUnlessBehind } from "./relative-date";

export type ExactTermsPlan = { terms: string[]; phrases: string[] };

const MAX_INPUT_CHARS = 2000;
const MAX_TERMS = 8;
const MAX_PHRASES = 6;
const MAX_PHRASE_TOKENS = 8;
const MAX_TOKEN_CHARS = 64;
const MAX_NUMBER_DIGITS = 12;

// Same rule as SAFE_TOKEN in lexical-search.ts.
const SAFE_TOKEN = /^[\p{L}\p{N}]+$/u;

const NOT_A_NAME = new Set([
  "january", "february", "march", "april", "may", "june", "july", "august", "september", "october",
  "november", "december", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday",
  "what", "when", "where", "who", "whom", "whose", "why", "how", "which", "did", "does", "do", "is",
  "are", "was", "were", "will", "would", "can", "could", "should", "has", "have", "had", "the", "a",
  "an", "in", "on", "at", "of", "for", "to", "and", "or", "but", "if", "after", "before", "during",
  "since", "until", "tell", "name", "list", "give", "show", "describe", "explain", "according",
]);

const QUOTED = /"([^"]{1,200})"|“([^”]{1,200})”|«([^»]{1,200})»|「([^」]{1,200})」|『([^』]{1,200})』/gu;
const ISO_DATE = /\b\d{4}-\d{2}-\d{2}\b/g;
const TITLE_WORD_RUN = /\p{Lu}\p{Ll}+(?:[ \t]+\p{Lu}\p{Ll}+)+(?![\p{L}\p{N}])/gu;
const NUMBER = /\p{Nd}+(?![\p{N}]|[.,]\p{N}|[A-Za-z])/gu;
// Label forms the number pass skips because a Latin letter follows the digits (40Q audit F6):
// "FIG. 6a", "FIGS. 8a, 8b", "step 3b". Exactly ONE trailing letter, then a boundary: "3rd", "10am" and
// "mp3" still index as different tokens and stay out. The token is the digits plus the letter ("6a"),
// which is how exactTokens() in sota-wiring.ts reads the same label in a unit.
const LABEL_SUFFIXED = /\p{Nd}+[A-Za-z](?![\p{L}\p{N}])/gu;
// Letter labels after a labelling noun: "elements c and d", "elements a through e", "paragraph (c)".
// lexical-tokens.ts drops every 1-character token, so "c" and "d" were invisible to retrieval; the
// exact channel keeps 1-character tokens (exactTokens), so they are emitted here. Bare letters need a
// list of 2+ items ("claims a patent" is not a label); a parenthesised "(c)" may stand alone.
// "a" and "i" are never emitted: as terms they are the article and the pronoun, present in nearly
// every unit, so they would rank by noise. Plain digits ("claim 5") are the number pass's job.
const LABEL_NOUN = "(?:figs?|figures?|claims?|steps?|tables?|eqs?|equations?|formulas?|formulae|items?|elements?|paragraphs?|sections?|panels?|parts?|options?|embodiments?|examples?|exhibits?|clauses?|components?)";
const LABEL_ITEM = "\\(?(?:\\p{Nd}+[a-z]?|[a-z])\\)?(?![\\p{L}\\p{N}])";
const LABEL_SEPARATOR = "(?:\\s*,\\s*(?:and\\s+|or\\s+)?|\\s*;\\s*|\\s*&\\s*|\\s+(?:and|or|through|thru|to)\\s+|\\s*[-\u2013]\\s*)";
const LABEL_LIST = new RegExp(
  `\\b${LABEL_NOUN}\\.?\\s*(?:nos?\\.?\\s*)?(${LABEL_ITEM}(?:${LABEL_SEPARATOR}${LABEL_ITEM})*)`,
  "giu",
);
const LABEL_LIST_ITEM = /(\()?(\p{Nd}+[a-z]?|[a-z])\)?(?![\p{L}\p{N}])/giu;
const LABEL_RANGE_SEPARATOR = /^(?:\s+(?:through|thru|to)\s+|\s*[-\u2013]\s*)$/iu;
const LABEL_NEVER_TERMS = new Set(["a", "i"]);
const MAX_LABEL_RANGE = 10;
// "FY2019"/"FY 2022" carry a 4-digit year whose digits the number pass skips: the "Y" directly
// before the digits is a Latin letter, so NUMBER_BEHIND rejects it. Emit the bare year as a term
// (the form filings and the exact channel use) instead of the "FY" prefix.
const FINANCIAL_YEAR = /fy\s?(\d{4})(?![\p{N}]|[.,]\p{N}|[A-Za-z])/giu;

// "Not preceded by" is checked on the prefix (matchAllUnlessBehind), never with a lookbehind: see relative-date.ts.
const TITLE_BEHIND = /[\p{L}\p{N}]$/u;
const NUMBER_BEHIND = /[\p{Script=Latin}\p{N}.,_-]$/u;
const FINANCIAL_YEAR_BEHIND = /[\p{L}\p{N}]$/u;

type Hit = { index: number; kind: "term" | "phrase"; value: string };

function safeTokens(raw: string): string[] {
  return (raw.normalize("NFKC").toLocaleLowerCase("und").match(/[\p{L}\p{N}]+/gu) ?? [])
    .filter((token) => token.length <= MAX_TOKEN_CHARS && SAFE_TOKEN.test(token));
}

/** Replace a matched span with newlines (never read as a name separator) so indices stay valid. */
function blank(text: string, start: number, length: number): string {
  return text.slice(0, start) + "\n".repeat(length) + text.slice(start + length);
}

export function extractExactTerms(question: string): ExactTermsPlan {
  let text = question.normalize("NFKC").slice(0, MAX_INPUT_CHARS);
  const hits: Hit[] = [];

  for (const match of [...text.matchAll(QUOTED)]) {
    const tokens = safeTokens(match[1] ?? match[2] ?? match[3] ?? match[4] ?? match[5] ?? "");
    if (tokens.length === 0 || tokens.length > MAX_PHRASE_TOKENS) {
      text = blank(text, match.index, match[0].length);
      continue;
    }
    hits.push({ index: match.index, kind: tokens.length === 1 ? "term" : "phrase", value: tokens.join(" ") });
    text = blank(text, match.index, match[0].length);
  }

  for (const match of [...text.matchAll(ISO_DATE)]) text = blank(text, match.index, match[0].length);

  for (const match of matchAllUnlessBehind(text, TITLE_WORD_RUN, TITLE_BEHIND)) {
    const words = match[0].split(/[ \t]+/);
    while (words.length > 0 && NOT_A_NAME.has(words[0].toLowerCase())) words.shift();
    while (words.length > 0 && NOT_A_NAME.has(words[words.length - 1].toLowerCase())) words.pop();
    if (words.length < 2 || words.length > MAX_PHRASE_TOKENS) continue;
    const tokens = safeTokens(words.join(" "));
    if (tokens.length === words.length) hits.push({ index: match.index, kind: "phrase", value: tokens.join(" ") });
  }

  for (const match of matchAllUnlessBehind(text, FINANCIAL_YEAR, FINANCIAL_YEAR_BEHIND)) {
    const token = match[1] ?? "";
    if (token) hits.push({ index: match.index, kind: "term", value: token });
  }

  for (const match of matchAllUnlessBehind(text, NUMBER, NUMBER_BEHIND)) {
    if (match[0].length > MAX_NUMBER_DIGITS) continue;
    const [token] = safeTokens(match[0]);
    if (token) hits.push({ index: match.index, kind: "term", value: token });
  }

  for (const match of matchAllUnlessBehind(text, LABEL_SUFFIXED, NUMBER_BEHIND)) {
    const [token] = safeTokens(match[0]);
    if (token) hits.push({ index: match.index, kind: "term", value: token });
  }

  for (const match of text.matchAll(LABEL_LIST)) {
    const list = match[1] ?? "";
    const listStart = match.index + match[0].length - list.length;
    const items = [...list.matchAll(LABEL_LIST_ITEM)].filter((item) => item.index === 0 || !/[\p{L}\p{N}]/u.test(list[item.index - 1] ?? ""));
    let previous: { letter: string; end: number } | undefined;
    for (const item of items) {
      const value = (item[2] ?? "").toLowerCase();
      const isLetter = /^[a-z]$/u.test(value);
      const start = listStart + item.index;
      if (isLetter) {
        const standalone = items.length >= 2 || item[1] !== undefined;
        // "elements a through e": the letters between the ends are labels too.
        if (standalone && previous && LABEL_RANGE_SEPARATOR.test(list.slice(previous.end, item.index))) {
          const from = previous.letter.charCodeAt(0);
          const to = value.charCodeAt(0);
          if (to > from && to - from <= MAX_LABEL_RANGE) {
            for (let code = from + 1; code < to; code += 1) {
              const between = String.fromCharCode(code);
              if (!LABEL_NEVER_TERMS.has(between)) hits.push({ index: start, kind: "term", value: between });
            }
          }
        }
        if (standalone && !LABEL_NEVER_TERMS.has(value)) hits.push({ index: start, kind: "term", value });
        previous = { letter: value, end: item.index + item[0].length };
      } else {
        previous = undefined;
      }
    }
  }

  hits.sort((a, b) => a.index - b.index);
  const terms = new Set<string>();
  const phrases = new Set<string>();
  for (const hit of hits) {
    if (hit.kind === "term" && terms.size < MAX_TERMS) terms.add(hit.value);
    if (hit.kind === "phrase" && phrases.size < MAX_PHRASES) phrases.add(hit.value);
  }
  return { terms: [...terms], phrases: [...phrases] };
}
