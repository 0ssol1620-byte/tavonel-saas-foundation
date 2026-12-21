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
      piece starts with a lowercase letter or a digit.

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

// Two or more roman letters only: a lone "I" after "No." or "p." is the pronoun, not a numeral.
const TAIL_CHARS = 24;
const IDENTIFIER_START =/^(?:\d|[IVXLC]{2,6}\b|[A-Za-z]\d)/u;
const CAPITAL_START = /^\p{Lu}/u;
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

function continuesSentence(previous: string, next: string): boolean {
  const abbreviation = trailingAbbreviation(previous);
  if (abbreviation === null) return false;
  if (IDENTIFIER_ABBREVIATIONS.has(abbreviation)) return IDENTIFIER_START.test(next);
  if (TITLE_ABBREVIATIONS.has(abbreviation)) return CAPITAL_START.test(next);
  if (INLINE_ABBREVIATIONS.has(abbreviation)) return LOWER_OR_DIGIT_START.test(next);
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
