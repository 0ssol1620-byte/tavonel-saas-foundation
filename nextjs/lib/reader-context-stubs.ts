/*
  Reader-context stub detection.

  The compiled index holds more than answer passages: entity-view units whose recorded text is
  only the entity label (compileEntityViewUnits stores `text: label`), and OCR region fragments
  that are a bare greeting ("Hey John", "Hey Tim", "Hey Jolene"). Neither carries evidence, yet
  both are ordinary hydrated candidates that can enter the World Gate's eligible list, take an
  entity-tier boost (a label matching a question entity ranks in the top tier), be picked by
  MMR and be packed into the reader context ahead of substantive passages.

  Wave 2 R4 measured the cost: q-c03 packed 9 units, 3 of them label-only entity units
  ("Compensation Committee", "OI", "Activision Blizzard"); locomo_c04_q015 packed 10 units,
  2 of them greetings ("Hey John", "Hey Tim"); locomo_c07_q000 packed 8 units, 1 greeting
  ("Hey Jolene"). The reader receives a smaller, cleaner packet when those slots go to real
  passages.

  This predicate is deliberately narrow so it cannot drop legitimate short evidence (e.g. a
  claim unit "The fee is 10%." or a short fixture passage):
    - entity units: only label-shaped text (short, at most 4 words, no sentence-ending
      punctuation). A descriptive entity unit ("Entity profile: ...") is not a stub.
    - section units: only a single short greeting line, the OCR fragment shape above.
    - claim and section units: also a short sentence that ends on a reference abbreviation
      with its number cut off ("This condition is shown in FIG."). Worlds compiled before
      claim-sentences.ts split "FIG. 1" at the full stop, leaving a stub whose only evidence,
      the figure number, sits in the next claim. Wave 2 R5 q-a10 packed three of these in its
      ten slots. A longer sentence that merely ends that way ("... as shown in FIG.", 8+
      words) still carries evidence and is kept.
    - every other unit type: never a stub.
*/

const ENTITY_LABEL_MAX_CHARS = 40;
const ENTITY_LABEL_MAX_WORDS = 4;
const SECTION_GREETING_STUB = /^(?:hey|hi|hello|hiya)\b[^\n]{0,24}$/iu;
// Only abbreviations that cannot end a real sentence on their own: not "no." ("The answer is no.")
// and not "sec." ("Heat for 5 sec.").
const DANGLING_REFERENCE = /\b(?:figs?|refs?|cols?|cl|eqs?|paras?)\.$/iu;
// Citation and date abbreviations whose number or year sits in the next claim (40Q audit F3/stub):
// "... exemplified by U.S." / "... disclosed in U.S. Pat." / "... filed on Aug." / "... Appl.".
// Each is anchored to the word that introduces a citation or a date, so a sentence that really ends
// on the abbreviation ("Sales grew in the U.S.", "Hello Pat.", "Heat for 5 sec.") is not flagged:
//   - "U.S." only directly after a citing word ("by", "see", "disclosed in"...), never after "the",
//     "and" or a bare "in" ("in the U.S.", "Canada and U.S." are complete);
//   - "Pat."/"Pats." only after "U.S." or a citing word, never a bare first name;
//   - "Ser."/"Appl."/"Vol." are only ever reference labels;
//   - a month abbreviation only after a date-introducing word, never "May" (a real word).
const CITING_WORD = "(?:by|see|(?:cited|disclosed|described|issued|exemplified|shown|taught|claimed|incorporated|referenced)\\s+in)";
const DATE_WORD = "(?:on|in|of|since|until|from|dated|filed|issued|published|ended|by|before|after)";
const MONTH_ABBREVIATION = "(?:jan|feb|mar|apr|jun|jul|aug|sept?|oct|nov|dec)";
const DANGLING_CITATION = new RegExp(
  `(?:\\b${CITING_WORD}\\s+u\\.s\\.|\\bu\\.s\\.\\s+pats?\\.|\\b${CITING_WORD}\\s+pats?\\.|\\b(?:ser|appl|vol)\\.|\\b${DATE_WORD}\\s+${MONTH_ABBREVIATION}\\.)$`,
  "iu",
);
const DANGLING_REFERENCE_MAX_WORDS = 7;

export function isReaderContextStub(unitType: string, text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0) return true;
  if (unitType === "entity") {
    return trimmed.length < ENTITY_LABEL_MAX_CHARS
      && !/[.!?]$/u.test(trimmed)
      && trimmed.split(/\s+/u).length <= ENTITY_LABEL_MAX_WORDS;
  }
  if (unitType === "section" && SECTION_GREETING_STUB.test(trimmed)) return true;
  if (unitType === "claim" || unitType === "section") {
    return !trimmed.includes("\n")
      && (DANGLING_REFERENCE.test(trimmed) || DANGLING_CITATION.test(trimmed))
      && trimmed.split(/\s+/u).length <= DANGLING_REFERENCE_MAX_WORDS;
  }
  return false;
}

/**
 * Keep substantive candidates when any exist; if every candidate is a stub (a corpus that
 * genuinely holds only short units), return the input unchanged rather than emptying the
 * context. Ordering is preserved.
 */
export function preferSubstantiveReaderCandidates<T>(
  candidates: readonly T[],
  describe: (candidate: T) => { unitType: string; text: string },
): T[] {
  const substantive = candidates.filter((candidate) => {
    const { unitType, text } = describe(candidate);
    return !isReaderContextStub(unitType, text);
  });
  return substantive.length > 0 ? substantive : [...candidates];
}
