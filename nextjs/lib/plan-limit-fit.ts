import { COMPILE_MAX_DOCUMENTS, CORPUS_MAX_DOCUMENTS } from "./compile-limits";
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

  Three states, not a tick and a dash, for the reason `/pricing`'s capability table has three: a
  corpus of forty sources is neither accepted whole nor refused -- it is compiled in parts, each
  part its own World reviewed on its own, and a checkmark there would promise one World. Only
  `within` earns the tick.

  Nothing here is typed. The three ceilings are imported from the modules that enforce them, so a
  ceiling change moves this calculator and `plan-limit-fit.test.ts` fails if a row stops reading
  the constant it reports.
*/

export type LimitState = "within" | "split" | "refused";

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
  rows: LimitFitRow[];
};

/** A whole number inside a range: a spinner can hand this an empty string, a float or a NaN. */
function clampInteger(value: number, low: number, high: number) {
  if (!Number.isFinite(value)) return low;
  return Math.min(high, Math.max(low, Math.floor(value)));
}

const n = (value: number) => value.toLocaleString("en-US");

const MAX_INPUT = 1_000_000;

/**
 * The fit of one corpus against the three ceilings a compile is measured by.
 *
 * `sources` and `pagesPerSource` are read from the two controls; both are clamped rather than
 * validated, because the surface is a calculator and a refusal there teaches nobody anything.
 * Neither the inputs nor their product is cut to a ceiling: the rows state what was asked for and
 * say when it is refused. `MAX_INPUT` only keeps the arithmetic inside safe integers.
 *
 * `totalPages` is optional and wins over the product when given. 26 files with a 20-page longest one
 * is at most 520 pages, not 520: quoting that ceiling as the volume sent a 45-page corpus to Team.
 * The longest file is then held between the average the total implies and the total itself.
 */
export function corpusFit(sources: number, pagesPerSource: number, totalPages?: number): CorpusFit {
  const safeSources = clampInteger(sources, 1, MAX_INPUT);
  const longest = clampInteger(pagesPerSource, 1, MAX_INPUT);
  const totalGiven = totalPages !== undefined && Number.isFinite(totalPages) && totalPages >= 1;
  const pages = totalGiven ? clampInteger(totalPages, 1, MAX_INPUT * MAX_INPUT) : safeSources * longest;
  const safePages = totalGiven ? Math.min(pages, Math.max(longest, Math.ceil(pages / safeSources))) : longest;
  const parts = Math.ceil(safeSources / COMPILE_MAX_DOCUMENTS);

  const rows: LimitFitRow[] = [
    {
      id: "pages-per-source",
      label: "Pages in one source",
      state: safePages > PROCESSING_CEILING.maxSourcePages ? "refused" : "within",
      value: n(safePages),
      ceiling: `${n(PROCESSING_CEILING.maxSourcePages)} per source, on every plan`,
    },
    {
      id: "sources-per-run",
      label: "Sources in one run",
      state: safeSources > CORPUS_MAX_DOCUMENTS
        ? "refused"
        : safeSources > COMPILE_MAX_DOCUMENTS
          ? "split"
          : "within",
      value: safeSources > CORPUS_MAX_DOCUMENTS
        ? n(safeSources)
        : `${n(safeSources)} in ${n(parts)} ${parts === 1 ? "part" : "parts"}`,
      ceiling: `${n(CORPUS_MAX_DOCUMENTS)} per run, compiled in parts of ${n(COMPILE_MAX_DOCUMENTS)}`,
    },
    {
      id: "pages-in-the-month",
      label: "Pages in the month",
      /* Volume past a plan's included pages is arranged, never refused before processing: the row is always within. */
      state: "within",
      value: n(pages),
      /* Conversion pass 2026-11-09: no per-page overage rate is published or billed, so the row says what /pricing's FAQ says. */
      ceiling: "Volume past the plan's included pages is arranged with us",
    },
  ];

  return { sources: safeSources, pagesPerSource: safePages, pages, totalGiven, parts, rows };
}

/** The glyph a state earns. Only `within` gets the checkmark; the others are not near-ticks. */
export const LIMIT_STATE_GLYPH: Record<LimitState, string> = {
  within: "✓",
  split: "▨",
  refused: "—",
};

/** The accessible name of a state is the state, never the glyph read aloud. */
export const LIMIT_STATE_LABEL: Record<LimitState, string> = {
  within: "Within the ceiling",
  split: "Compiled in parts",
  refused: "Refused before processing",
};
