// Figure references ("FIG. 1", "FIGS. 8a and 8b", "Figure 6a"). tokens() drops one-character runs, so
// "FIG. 1" reaches a lexical channel as the bare word "fig" and the figure number is lost. A question that
// points at a figure often has its answer on a drawing sheet, whose OCR is mostly reference numerals plus
// the label "FIG. N", with none of the question's words. This module makes the label itself matchable.
//
// Pure, deterministic, no I/O. Used by the SOTA in-memory BM25 channel (sota-wiring.ts) on both sides:
// the query's figure labels and the unit's figure labels become the same `fig<id>` tokens.

const FIGURE_LABEL = /\bfig(?:ure)?s?\.?\s*((?:\d+[a-z]?)(?:\s*(?:,|and|&|to|-|–)\s*\d+[a-z]?){0,7})/giu;
const FIGURE_ID = /\d+[a-z]?/giu;

/** Distinct `fig<id>` tokens for every figure label in the text, in order of appearance. */
export function figureReferenceTokens(text: string): string[] {
  const out: string[] = [];
  for (const label of text.normalize("NFKC").toLowerCase().matchAll(FIGURE_LABEL)) {
    for (const id of label[1]!.match(FIGURE_ID) ?? []) {
      const token = `fig${id}`;
      if (!out.includes(token)) out.push(token);
    }
  }
  return out;
}

/** A drawing sheet is mostly numerals (reference numbers). */
export const DRAWING_SHEET_NUMERAL_RATIO = 0.5;

export function isNumeralDense(unitTokens: readonly string[]): boolean {
  if (unitTokens.length === 0) return false;
  let numerals = 0;
  for (const token of unitTokens) if (/^\d+$/u.test(token)) numerals += 1;
  return numerals / unitTokens.length >= DRAWING_SHEET_NUMERAL_RATIO;
}

/**
 * Bonus for a numeral-dense unit that carries one of the question's figure labels, as a multiple of the best
 * score in the pool: such a unit ties the best lexical match. Relative to the pool so it does not depend on
 * BM25's absolute scale (idf/corpus size). Measured 0.5 to 2.0 all give the same 40Q result; 1.0 is the
 * neutral reading ("as good as the best textual match"), not a tuned value.
 */
export const FIGURE_SHEET_BONUS_FRACTION = 1;
