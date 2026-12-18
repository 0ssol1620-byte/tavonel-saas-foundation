import type { Route } from "next";
import { EXPLORE_CTA } from "@/lib/site-navigation";
import { v34Route, type V34RouteKey } from "@/lib/v34/routes";

/*
  The home page's four-step pipeline: what happens to a file the reader brings, and where to go next.

  Every claim here is one the site already makes elsewhere, so the band adds no new promise:
  - scan: the compiler reads a sanitized PDF copy of the file (/compiler), and each cited result
    points back to the original, whose hash can be checked (/evidence).
  - approve: processing is quoted in pages with a maximum charge before a compile starts (the
    billing documentation), and a candidate stays inactive until an authorized person approves it
    (/security). The compile-plan approval routes are not described here: they are behind a flag.
  - compile: the compile engine turns verified regions into typed records and relationships that
    keep their page number and box (/compiler).
  - ask: a World is read as compact compiled context over MCP or the HTTP API (/connect) and a
    cited result points to a region (/evidence).
  There is no number in this file. A destination is a registry key, except the compiled sample, a
  retained page whose address the site navigation owns.
*/

export const PIPELINE_STEP_IDS = ["scan", "approve", "compile", "ask"] as const;
export type PipelineStepId = (typeof PIPELINE_STEP_IDS)[number];

export interface PipelineStep {
  readonly id: PipelineStepId;
  /** "01".."04", counted from the position. */
  readonly ordinal: string;
  /** One word. */
  readonly label: string;
  readonly heading: string;
  /** What happens and what the reader can check. */
  readonly body: string;
  /** The one thing a reader can inspect about this step. */
  readonly proof: string;
}

const STEPS = [
  {
    id: "scan", label: "Scan",
    heading: "Your file is preserved as it is.",
    body: "Your original file is preserved untouched and read from a sanitized copy. Every extracted paragraph keeps its exact page number and bounding box.",
    proof: "Check the original's file hash against your own copy.",
  },
  {
    id: "approve", label: "Approve",
    heading: "A person approves before anything compiles.",
    body: "Processing is quoted in pages, with a hard maximum before a run starts. Automated verification holds uncertain passages for review until a person approves activation.",
    proof: "Read the quoted pages and the maximum charge before you approve.",
  },
  {
    id: "compile", label: "Compile",
    heading: "Pages become records with evidence.",
    body: "The Tavonel compile engine compiles verified regions into typed objects, claims and relationships. Each claim keeps its raw snippet, page number and bounding box, and revisions record version and supersede history without overwriting prior state.",
    proof: "Open a record and follow its region to the page it came from.",
  },
  {
    id: "ask", label: "Ask",
    heading: "Every answer cites its region.",
    body: "Your agent reads compact compiled context over the HTTP API or twenty-three read-only remote MCP tools. Every answer cites its raw snippet and bounding box, or abstains.",
    proof: "Open the region an answer cites and read the original text.",
  },
] as const satisfies readonly Omit<PipelineStep, "ordinal">[];

export const PIPELINE_STEPS: readonly PipelineStep[] = STEPS.map((step, index) => ({
  ...step,
  ordinal: String(index + 1).padStart(2, "0"),
}));

export const PIPELINE_SECTION = {
  title: "Inside the Tavonel compile engine.",
  lead: "From raw files to a proof-backed World ready for your AI—four stages, each leaving an artifact you can inspect.",
  /** The accessible name of the step list. */
  tablistLabel: "From file to cited answer",
} as const;

export type PipelineCtaKey = "explore" | "pricing" | "compare";

export interface PipelineLink {
  readonly key: PipelineCtaKey;
  readonly href: Route;
  readonly label: string;
  /** The `data-analytics` value. */
  readonly analytics: string;
}

const to = (key: V34RouteKey): Route => v34Route(key).path;

/*
  Explore is a retained page, not a registry route, so its address is the navigation's own
  `EXPLORE_CTA`. Pricing and compare are registry keys: a held route cannot be linked from here, the
  release guard in the tests reads `PIPELINE_DESTINATIONS`.
*/
export interface PipelineCta {
  readonly primary: PipelineLink;
  readonly secondary: PipelineLink;
  readonly tertiary: PipelineLink;
}

export const PIPELINE_CTA = {
  primary: { key: "explore", href: EXPLORE_CTA.href as Route, label: "Walk the three-minute proof →", analytics: "pipeline-explore" },
  secondary: { key: "pricing", href: to("pricing"), label: "See plans →", analytics: "pipeline-pricing" },
  tertiary: { key: "compare", href: to("compare"), label: "Compare with a plain file upload →", analytics: "pipeline-compare" },
} as const satisfies PipelineCta;

/** Every registry destination the band can render, for the release guard. */
export const PIPELINE_DESTINATIONS: readonly Route[] = [PIPELINE_CTA.secondary.href, PIPELINE_CTA.tertiary.href];
