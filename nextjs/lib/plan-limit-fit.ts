import { BILLING_OFFERS } from "./billing-catalog";
import { COMPILE_MAX_DOCUMENTS, CORPUS_MAX_DOCUMENTS } from "./compile-limits";
import { MAX_UNITS_PER_PAGE, STANDARD_UNITS_PER_PAGE } from "./usage-pricing";
import { PROCESSING_CEILING } from "../../shared/intakeCeiling";

/*
  Gap #5 (V-5). The plan-times-limit half of the pricing calculator.

  The estimator above it answers "what does this corpus cost". It never answered the question a
  buyer asks first, which is whether the corpus can be compiled here at all -- and the answer to
  that is not on the plan. Every ceiling in this deployment is a property of the reading chain,
  not of the subscription: `PROCESSING_CEILING` is what the CDR accepts, `CORPUS_MAX_DOCUMENTS`
  and `COMPILE_MAX_DOCUMENTS` are the corpus contract, and none of the published plans moves
  any of them. So the comparator states that outcome rather than dressing it up as a difference:
  a row lands in the same state for every plan, and the plan totals beside it are the only column
  that moves.

  The ceiling states are not a tick and a dash, for the reason `/pricing`'s capability table has three: a
  corpus of forty sources is neither accepted whole nor refused -- it is compiled in parts, each
  part its own World reviewed on its own, and a checkmark there would promise one World. Only
  `within` earns the tick.

  Nothing here is typed. The three ceilings are imported from the modules that enforce them, so a
  ceiling change moves this calculator and `plan-limit-fit.test.ts` fails if a row stops reading
  the constant it reports.
*/

/**
 * `conditional`: standard pages are covered, the complex-page maximum is not.
 * `over`: past every plan's included pages. `invalid`: the inputs cannot describe one selection.
 */
export type LimitState = "within" | "conditional" | "split" | "refused" | "over" | "invalid";

export type LimitFitRow = {
  id: "pages-per-source" | "sources-per-run" | "pages-in-the-month";
  label: string;
  state: LimitState;
  /** What this corpus asks for. */
  value: string;
  /** The ceiling it is measured against, or the absence of one. */
  ceiling: string;
};

export type CorpusFit = {
  sources: number;
  pagesPerSource: number;
  /** What the money estimate is quoted over: the reader's own total, else sources times the longest file. */
  pages: number;
  /** True where the reader typed a total, so `pages` is theirs and not the sources-times-longest ceiling. */
  totalGiven: boolean;
  /** How many compile runs the corpus contract splits this selection into. */
  parts: number;
  /** Why these inputs describe no real selection, in the reader's words. No plan is named while this is set. */
  problem: string | null;
  rows: LimitFitRow[];
};

/** A whole number inside a range: a spinner can hand this an empty string, a float or a NaN. */
function clampInteger(value: number, low: number, high: number) {
  if (!Number.isFinite(value)) return low;
  return Math.min(high, Math.max(low, Math.floor(value)));
}

const n = (value: number) => value.toLocaleString("en-US");
export const plural = (value: number, word: string) => `${n(value)} ${word}${value === 1 ? "" : "s"}`;

const MAX_INPUT = 1_000_000;

const isCount = (value: number, high: number) => Number.isInteger(value) && value >= 1 && value <= high;

/**
 * What a required count field holds once the reader leaves it: the number that is computed, never a
 * different one. The optional total is not rewritten: an invalid total stays and names no plan.
 */
export function normalizeCount(raw: string, high = MAX_INPUT): string {
  const value = Math.floor(Number(raw));
  if (raw.trim() === "" || !Number.isFinite(value) || value < 1) return "1";
  return String(Math.min(high, value));
}

/**
 * Why the three numbers cannot describe one selection, or null. Every file has at least one page and
 * one file is the longest, so a total lies between longest + files - 1 and files x longest.
 */
function inputProblem(sources: number, longest: number, totalPages?: number): string | null {
  const range = `a whole number from 1 to ${n(MAX_INPUT)}`;
  if (!isCount(sources, MAX_INPUT)) return `Number of files must be ${range}.`;
  if (!isCount(longest, MAX_INPUT)) return `Pages in the longest file must be ${range}.`;
  if (totalPages === undefined) return null;
  if (!isCount(totalPages, Number.MAX_SAFE_INTEGER)) return "Total pages must be a whole number of 1 or more, or left empty.";
  const low = longest + sources - 1;
  const high = sources * longest;
  if (totalPages >= low && totalPages <= high) return null;
  const allowed = low === high ? plural(low, "page") : `${n(low)} to ${n(high)} pages`;
  return `Check your numbers: ${plural(sources, "file")} with a longest file of ${plural(longest, "page")} can total ${allowed}, not ${n(totalPages)}.`;
}

/** The current plans in catalog order, the order the recommendation walks. */
const CURRENT_OFFERS = Object.values(BILLING_OFFERS).filter((offer) => offer.status !== "retired");

/** The most standard pages of allowance one complex page can use. Derived, never typed. */
export const COMPLEX_PAGE_MAX_STANDARD_PAGES = MAX_UNITS_PER_PAGE / STANDARD_UNITS_PER_PAGE;

const cheapestCovering = (pages: number) => CURRENT_OFFERS.find((offer) => pages <= offer.includedPages) ?? null;

/**
 * The one calculation the recommendation and the month row both read: the cheapest plan that covers the
 * selection as standard pages, the PCU it can need if every page is complex, and the cheapest plan that
 * covers that too. A plan is null where no published plan covers the figure.
 */
export function planCover(pages: number) {
  const maxPcu = Math.ceil(pages * COMPLEX_PAGE_MAX_STANDARD_PAGES);
  return { standard: cheapestCovering(pages), maxPcu, complex: cheapestCovering(maxPcu) };
}

/** The month row: measured against the cheapest plan that covers the pages, or the largest one passed. */
function monthRow(pages: number, problem: string | null, refused: boolean): LimitFitRow {
  const row = { id: "pages-in-the-month" as const, label: "Pages in the month" };
  if (problem) return { ...row, state: "invalid", value: "—", ceiling: "Not measured until the numbers above agree" };
  /* A refused selection gets no plan, so there is no month to measure and no tick to give. */
  if (refused) return { ...row, state: "refused", value: "—", ceiling: "Not measured: this selection is refused before processing" };
  const { standard, maxPcu } = planCover(pages);
  const largest = CURRENT_OFFERS.reduce((a, b) => (b.includedPages > a.includedPages ? b : a));
  /* Volume past a plan's included pages is arranged with us, never refused: the state says it is past, not refused. */
  if (!standard) {
    return { ...row, state: "over", value: n(pages), ceiling: `Past ${largest.label}'s ${n(largest.includedPages)} included pages: more is arranged with us` };
  }
  if (maxPcu > standard.includedPages) {
    return {
      ...row,
      state: "conditional",
      value: n(pages),
      ceiling: `Standard pages fit ${standard.label}'s ${n(standard.includedPages)}; complex pages can require up to ${n(maxPcu)} PCU`,
    };
  }
  return { ...row, state: "within", value: n(pages), ceiling: `Within ${standard.label}'s ${n(standard.includedPages)} included pages` };
}

/**
 * The fit of one corpus against the three ceilings a compile is measured by.
 *
 * Nothing is cut to a ceiling: the rows state what was asked for and say when it is refused.
 * `pagesPerSource` is always the longest file the reader typed; a total never replaces it. Inputs that
 * contradict each other set `problem`; the clamps only keep the arithmetic inside safe integers then.
 *
 * `totalPages` is optional and wins over the product when given. 26 files with a 20-page longest one
 * is at most 520 pages, not 520: quoting that ceiling as the volume sent a 45-page corpus to Team.
 */
export function corpusFit(sources: number, pagesPerSource: number, totalPages?: number): CorpusFit {
  const problem = inputProblem(sources, pagesPerSource, totalPages);
  const safeSources = clampInteger(sources, 1, MAX_INPUT);
  const longest = clampInteger(pagesPerSource, 1, MAX_INPUT);
  const totalGiven = totalPages !== undefined && Number.isFinite(totalPages) && totalPages >= 1;
  const pages = totalGiven ? clampInteger(totalPages, 1, MAX_INPUT * MAX_INPUT) : safeSources * longest;
  const parts = Math.ceil(safeSources / COMPILE_MAX_DOCUMENTS);
  const sourcesValid = isCount(sources, MAX_INPUT);
  const longestValid = isCount(pagesPerSource, MAX_INPUT);
  const pageState: LimitState = !longestValid ? "invalid" : longest > PROCESSING_CEILING.maxSourcePages ? "refused" : "within";
  const runState: LimitState = !sourcesValid
    ? "invalid"
    : safeSources > CORPUS_MAX_DOCUMENTS
      ? "refused"
      : safeSources > COMPILE_MAX_DOCUMENTS
        ? "split"
        : "within";

  const rows: LimitFitRow[] = [
    {
      id: "pages-per-source",
      label: "Pages in one source",
      state: pageState,
      value: longestValid ? n(longest) : "—",
      ceiling: `${n(PROCESSING_CEILING.maxSourcePages)} per source, on every plan`,
    },
    {
      id: "sources-per-run",
      label: "Sources in one run",
      state: runState,
      value: !sourcesValid
        ? "—"
        : safeSources > CORPUS_MAX_DOCUMENTS
          ? n(safeSources)
          : `${n(safeSources)} in ${plural(parts, "part")}`,
      ceiling: `${n(CORPUS_MAX_DOCUMENTS)} per run, compiled in parts of ${n(COMPILE_MAX_DOCUMENTS)}`,
    },
    monthRow(pages, problem, pageState === "refused" || runState === "refused"),
  ];

  return { sources: safeSources, pagesPerSource: longest, pages, totalGiven, parts, problem, rows };
}

/** The glyph a state earns. Only `within` gets the checkmark; the others are not near-ticks. */
export const LIMIT_STATE_GLYPH: Record<LimitState, string> = {
  within: "✓",
  conditional: "◐",
  split: "▨",
  refused: "—",
  over: "▲",
  invalid: "!",
};

/** The accessible name of a state is the state, never the glyph read aloud. */
export const LIMIT_STATE_LABEL: Record<LimitState, string> = {
  within: "Within the ceiling",
  conditional: "Depends on page mix",
  split: "Compiled in parts",
  refused: "Refused before processing",
  over: "Past included pages",
  invalid: "Check your numbers",
};
