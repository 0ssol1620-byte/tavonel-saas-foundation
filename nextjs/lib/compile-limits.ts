import { PROCESSING_CEILING, PROCESSING_CEILING_MIB } from "../../shared/intakeCeiling";

/**
 * The corpus size contract, declared once.
 *
 * Two limits used to be written independently in five places and they did not match. Intake
 * accepted 128 files; the compile route and the compiler both rejected anything outside 2..12.
 * A customer could therefore upload 128 sources, wait through sanitization and OCR on all of
 * them, and only then be told the set was unqualified — after the expensive part had run. The
 * one-document case failed the same way for the opposite reason: a single file uploaded and
 * read fine, then produced no world at all, because the compiler demanded at least two.
 *
 * Both are now one exported pair, and the failure is moved to selection time.
 *
 * COMPILE_MIN_DOCUMENTS is 1. A single document is a legitimate first world and is how most
 * people will try the product; refusing it was a compiler implementation detail, not a
 * product decision.
 *
 * COMPILE_MAX_DOCUMENTS stays at the pilot ceiling and is not the answer to "how many sources
 * can a customer compile". It is how many documents one compile carries: one Core request,
 * one function invocation, one artifact. A larger selection is partitioned into parts of this
 * size by `corpus-batching.ts` and compiled as a corpus, which is what CORPUS_MAX_DOCUMENTS
 * governs. Raising this number instead would put a hundred documents' OCR output inside a
 * single request, which is the shape the durable job exists to replace.
 */

export const COMPILE_MIN_DOCUMENTS = 1;
export const COMPILE_MAX_DOCUMENTS = 12;

/**
 * The largest selection a workspace may submit in one run.
 *
 * Here rather than in `corpus-batching.ts` because this file is where the size contract is
 * declared, and splitting the pair across two modules is how the two numbers drift. Matched to
 * the archive intake ceiling in `archive-expand.ts`: dropping a 128-file ZIP and pressing
 * Compile are the same customer action seen from two ends, and a smaller number here recreates
 * the gap the corpus path exists to close.
 */
export const CORPUS_MAX_DOCUMENTS = 128;

export type CompileSetVerdict =
  | { ok: true; count: number }
  | { ok: false; code: "DOCUMENT_SET_EMPTY" | "DOCUMENT_SET_TOO_LARGE"; count: number; message: string };

/**
 * Judge a selection against the contract and say, in customer language, what is wrong.
 * Callers on both sides of the network boundary use this so the API and the UI cannot drift.
 */
export function judgeCompileSet(count: number): CompileSetVerdict {
  if (!Number.isSafeInteger(count) || count < COMPILE_MIN_DOCUMENTS) {
    return {
      ok: false,
      code: "DOCUMENT_SET_EMPTY",
      count,
      message: "Select at least one prepared source to compile.",
    };
  }
  if (count > COMPILE_MAX_DOCUMENTS) {
    return {
      ok: false,
      code: "DOCUMENT_SET_TOO_LARGE",
      count,
      message:
        `This evaluation compiles up to ${COMPILE_MAX_DOCUMENTS} sources at a time. ` +
        "Remove some, or connect a source to work through a larger corpus with us.",
    };
  }
  return { ok: true, count };
}

/**
 * The limits sentence shown before a customer picks files, not after they fail.
 *
 * The archive ceiling is a parameter because it is not a constant any more: expansion runs in
 * a worker where one can be built and on this thread where one cannot, and those are different
 * sizes. Printing the larger number to a browser that will refuse at the smaller one would be
 * a promise the page cannot keep, so the workspace passes what its own environment can do.
 */
/*
  The per-source ceiling leads, because it is the one a long manual meets. It used to be stated only
  on /pricing and in the refusal, so a folder of device manuals was chosen, uploaded and refused
  file by file (founder, 2026-11-10: 12 of 18 manuals over 80 pages, after upload).
*/
/** The per-file ceiling on its own, for the free evaluation's line (WO-FIRST5-P1), which drops the corpus and archive parts. */
export const PER_FILE_LIMIT_SENTENCE = `Each file up to ${PROCESSING_CEILING_MIB} MB and ${PROCESSING_CEILING.maxSourcePages} pages; ` +
  "a longer file is refused, never cut short.";

/*
  INTAKE-1: the other places a limit is spoken, in this module so a number cannot be typed twice.

  Every sentence below is built from the constants above or from `shared/intakeCeiling`, and
  `lib/intake/limits-wording.test.ts` fails when product source states one of these numbers as a
  literal outside this file (the known exceptions are pinned there, not skipped).
*/

/** "5 MB and 80 pages": the per-file ceiling as a noun phrase. */
export const PER_FILE_CEILING_PHRASE = `${PROCESSING_CEILING_MIB} MB and ${PROCESSING_CEILING.maxSourcePages} pages`;

/** The page ceiling as an adjective, for "included in the approved maximum at the full ... processing ceiling". */
export const PAGE_CEILING_ADJECTIVE = `${PROCESSING_CEILING.maxSourcePages}-page`;

/** Why one approval cannot carry this many files. The approval route enforces the same count (`CORPUS_MAX_DOCUMENTS`). */
export const APPROVAL_FILE_COUNT_REFUSAL =
  `This approval supports at most ${CORPUS_MAX_DOCUMENTS} files. Reduce the selected set and review its new maximum.`;

/** A file's size for the person, two decimals of the same MB the limit is stated in. */
export function fileSizeLabel(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * The size of a file that is over the byte ceiling. Two decimals say it when the excess is visible
 * (6.00 MB); a file just over the line would round to the limit itself ("5.00 MB; up to 5 MB"), so
 * there the exact bytes are stated against the exact limit.
 */
function oversizeLabel(bytes: number): string {
  const label = fileSizeLabel(bytes);
  if (Number.parseFloat(label) > PROCESSING_CEILING_MIB) return label;
  return `${bytes.toLocaleString("en-US")} bytes, over the ${PROCESSING_CEILING.maxSourceBytes.toLocaleString("en-US")}-byte limit`;
}

/** A file past the per-file ceiling, before anything is uploaded. Says which limit it missed and what to do. */
export function overPerFileCeilingSentence(name: string, size: { bytes: number; pages: number | null }): string {
  const over: string[] = [];
  if (size.bytes > PROCESSING_CEILING.maxSourceBytes) over.push(oversizeLabel(size.bytes));
  if (size.pages !== null && size.pages > PROCESSING_CEILING.maxSourcePages) over.push(`${size.pages} pages`);
  return `${name} is too long for now (${over.join(" and ")}; each file can be up to ${PER_FILE_CEILING_PHRASE}). ` +
    "Split it into shorter files first, or use another route.";
}

/**
 * What a run of this many processable files turns into. Null when one compile carries them all.
 *
 * "Compiled as separate Worlds" is the truth today: the parts are not merged (`corpus-batching.ts`,
 * `/pricing`). It is not softened into "results merge into one World", and it is not hidden.
 */
export function corpusPartsSentence(sources: number): string | null {
  if (!Number.isSafeInteger(sources) || sources <= COMPILE_MAX_DOCUMENTS) return null;
  const parts = Math.ceil(sources / COMPILE_MAX_DOCUMENTS);
  return `${sources} files, processed in ${parts} batches of up to ${COMPILE_MAX_DOCUMENTS}. ` +
    `Compiled as ${parts} separate Worlds: the parts are not merged.`;
}

/** The one wording of the per-run ceiling. Every surface that states it (intake, /compare, /pricing) reads this. */
/*
  s56 PR-TRUTH: the evaluation admits `TRIAL_ALLOWANCE.files` files but activates one World, and one
  compile carries `COMPILE_MAX_DOCUMENTS` of them. Said without that, "50 files" reads as "50 files in
  one World". `admitCompile` refuses a larger evaluation selection, so the corpus split is a paid-plan
  behaviour. `TAVONEL_GLOBAL_COLLECTION_COMPILE` is off; turning it on changes this.
*/
export const TRIAL_COMPILE_SENTENCE =
  `One compile takes up to ${COMPILE_MAX_DOCUMENTS} files: the free evaluation refuses a larger selection, and a paid plan splits it into separate Worlds that are not merged.`;

export const TRIAL_WORLD_SENTENCE = `The free evaluation activates one World. ${TRIAL_COMPILE_SENTENCE}`;

/** `admitCompile`'s refusal, and the sentence the workspace shows for its code. */
export const TRIAL_COMPILE_SET_REFUSAL =
  `Your free evaluation compiles up to ${COMPILE_MAX_DOCUMENTS} files at a time, so nothing was started. Select ${COMPILE_MAX_DOCUMENTS} or fewer and compile again.`;

export const CORPUS_RUN_SENTENCE = `Up to ${CORPUS_MAX_DOCUMENTS} sources per run, compiled in parts of ${COMPILE_MAX_DOCUMENTS}.`;

export function compileLimitsNotice(archiveMb: number) {
  return `${PER_FILE_LIMIT_SENTENCE} ` +
    `${CORPUS_RUN_SENTENCE} ` +
    `ZIP archives up to ${archiveMb} MB. Larger corpus? Connect a source or talk to us.`;
}

/** The conservative default: what every browser can do, worker or not. */
export const COMPILE_LIMITS_NOTICE = compileLimitsNotice(25);
