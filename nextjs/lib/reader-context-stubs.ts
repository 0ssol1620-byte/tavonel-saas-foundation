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
    - every other unit type: never a stub.
*/

const ENTITY_LABEL_MAX_CHARS = 40;
const ENTITY_LABEL_MAX_WORDS = 4;
const SECTION_GREETING_STUB = /^(?:hey|hi|hello|hiya)\b[^\n]{0,24}$/iu;

export function isReaderContextStub(unitType: string, text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0) return true;
  if (unitType === "entity") {
    return trimmed.length < ENTITY_LABEL_MAX_CHARS
      && !/[.!?]$/u.test(trimmed)
      && trimmed.split(/\s+/u).length <= ENTITY_LABEL_MAX_WORDS;
  }
  if (unitType === "section") return SECTION_GREETING_STUB.test(trimmed);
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
