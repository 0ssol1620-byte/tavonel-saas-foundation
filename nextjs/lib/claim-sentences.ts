/*
  Abbreviation-aware sentence splitting for claim extraction.

  collection-compiler's claimsFor split text after any of . ! ? 。 plus the whitespace that follows, which cuts after every
  full stop, including the one in "FIG." of "FIG. 1". A patent paragraph such as
  "...the system is shown in FIG. 1." then compiled into the claim "...the system is shown in
  FIG." (the sentence that names a figure, without its number) plus a leftover that starts
  with "1" and, when long enough, a second claim without its subject.

  Wave 2 R5 q-a10 ("In FIG. 1, what numerals label the brake pedal...") packed three such
  dangling claims ("This condition is shown in FIG.", "2 shows the apparatus of FIG.",
  "...positioned as shown in FIG.") into the reader's ten slots. They carry no evidence --
  the figure number is the evidence -- and they displaced passages that do.

  This splitter keeps the same sentence boundary rule and only re-joins a boundary that is
  provably not a sentence end:

    - a reference abbreviation that is always followed by an identifier ("FIG. 1", "No. 5",
      "col. 7", "Eq. 3", "Sec. 2", "p. 4"): joined when the next piece starts with a digit,
      a roman numeral or a single letter-digit label ("2a)", "IV", "A1");
    - a personal title ("Dr. Kim", "Mr. Lee", "St. Paul"): joined when the next piece starts
      with a capital letter;
    - an inline Latin abbreviation ("e.g.", "i.e.", "et al.", "cf."): joined when the next
      piece starts with a lowercase letter or a digit;
    - a patent-citation abbreviation ("Pat.", "Ser.", "Appl."): joined when the next piece is a
      number label ("No. 3,754,303", "Nos. 4,915,459", "294,690");
    - "U.S." inside a citation ("U.S. Pat. No. ...", "U.S. Ser. No. ..."): joined when the next piece
      is one of those citation words, or starts with a lowercase letter or a digit ("U.S. companies");
    - a month abbreviation ("Aug. 1, 1988", "Jul. 1971"): joined when the next piece starts with a digit.

  Everything else, including "etc." and "Inc." at the end of a sentence, splits exactly as
  before, so ordinary prose is unaffected.
*/

// A full stop and the whitespace after it. Written without a lookbehind (unsupported before Safari 16.4,
// where it would take the client chunk this module can reach down with it): the stop stays with its piece.
const SENTENCE_BOUNDARY = /[.!?。]\s+/gu;

/** Splits after each full stop and its whitespace, as a lookbehind split would: the same pieces, the same trailing "" included. */
function splitAtBoundaries(text: string): string[] {
  const pieces: string[] = [];
  let start = 0;
  for (const match of text.matchAll(SENTENCE_BOUNDARY)) {
    pieces.push(text.slice(start, match.index + 1));
    start = match.index + match[0].length;
  }
  pieces.push(text.slice(start));
  return pieces;
}

const IDENTIFIER_ABBREVIATIONS = new Set([
  "fig", "figs", "no", "nos", "ref", "refs", "col", "cols", "cl", "eq", "eqs",
  "sec", "secs", "para", "paras", "pp", "p", "vol", "vols", "art", "arts", "ch", "tbl", "ex",
]);
const TITLE_ABBREVIATIONS = new Set(["dr", "mr", "mrs", "ms", "prof", "st", "jr", "sr", "mt"]);
const INLINE_ABBREVIATIONS = new Set(["e.g", "i.e", "et al", "cf", "viz", "approx", "ca"]);
// Patent citations: "U.S. Pat. No. 5,004,302", "application Ser. No. 294,690", "Appl. No. 07/123,456".
const CITATION_ABBREVIATIONS = new Set(["pat", "pats", "ser", "appl"]);
// "May" is left out: it is an ordinary word, so "in May. 5 patients" is not worth guessing.
const MONTH_ABBREVIATIONS = new Set(["jan", "feb", "mar", "apr", "jun", "jul", "aug", "sep", "sept", "oct", "nov", "dec"]);

// Two or more roman letters only: a lone "I" after "No." or "p." is the pronoun, not a numeral.
const TAIL_CHARS = 24;
const IDENTIFIER_START =/^(?:\d|[IVXLC]{2,6}\b|[A-Za-z]\d)/u;
const CAPITAL_START = /^\p{Lu}/u;
// "No.", "Nos." (also OCR'd "No,") or a number such as "3,754,303" / "07/123,456".
const NUMBER_LABEL_START = /^(?:Nos?\b|\d)/u;
const CITATION_START = /^(?:Pats?|Ser|Appl)\b/u;
const DIGIT_START = /^\d/u;
const LOWER_OR_DIGIT_START = /^[\p{Ll}\d]/u;

/** The trailing word of `piece` without its final period, lowercased ("...in FIG." -> "fig"). */
function trailingAbbreviation(piece: string): string | null {
  if (!piece.endsWith(".")) return null;
  // Only the tail can hold the abbreviation, so a megabyte region costs O(1) per boundary. A cut
  // tail may open mid-word; drop that first token rather than match its suffix.
  const tail = piece.length > TAIL_CHARS ? piece.slice(-TAIL_CHARS).replace(/^\S*\s+/u, "") : piece;
  const match = /(?:^|[\s(\[])((?:[A-Za-z]\.){1,3}[A-Za-z]|[A-Za-z]+(?: al)?)\.$/u.exec(tail);
  return match ? match[1]!.toLowerCase() : null;
}

/** True when the full stop that ends `previous` belongs to an abbreviation and `next` (the text after it) continues the sentence. */
export function continuesSentence(previous: string, next: string): boolean {
  const abbreviation = trailingAbbreviation(previous);
  if (abbreviation === null) return false;
  if (IDENTIFIER_ABBREVIATIONS.has(abbreviation)) return IDENTIFIER_START.test(next);
  if (TITLE_ABBREVIATIONS.has(abbreviation)) return CAPITAL_START.test(next);
  if (INLINE_ABBREVIATIONS.has(abbreviation)) return LOWER_OR_DIGIT_START.test(next);
  if (CITATION_ABBREVIATIONS.has(abbreviation)) return NUMBER_LABEL_START.test(next);
  if (abbreviation === "u.s") return CITATION_START.test(next) || LOWER_OR_DIGIT_START.test(next);
  if (MONTH_ABBREVIATIONS.has(abbreviation)) return DIGIT_START.test(next);
  return false;
}

/** Sentences of `text` at `.`/`!`/`?`/`。` boundaries, except where the full stop ends an abbreviation. */
export function splitClaimSentences(text: string): string[] {
  const pieces = splitAtBoundaries(text);
  const sentences: string[] = [];
  for (const piece of pieces) {
    const last = sentences.length - 1;
    if (last >= 0 && continuesSentence(sentences[last]!, piece)) {
      sentences[last] = `${sentences[last]} ${piece}`;
    } else {
      sentences.push(piece);
    }
  }
  return sentences;
}
