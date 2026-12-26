/**
 * Reference walkthroughs: four steps over public sources. Plain module, safe on server and client.
 *
 * `WALKTHROUGH_STEPS` is the home page's "How it works" band: Apple's fiscal 2025 filings, the same figure and files the
 * proof trace above it shows (lib/v34/home-benchmarks.ts, public/explore-sample/sec-corpus-manifest.json).
 * `STANDARDS_STEPS` is /studio's: NIST SP 800-53 Rev. 5 and its Release 5.2.0 / SA-24 change, from
 * the public reference corpus records `nist`, `release` and `sa24`.
 */

export const WALKTHROUGH_LABEL = "Reference walkthrough";
export const WALKTHROUGH_ANSWER_LABEL = "Reference answer";
/** Corpus record ids the steps cite; the test checks them against the corpus snapshot. */
export const WALKTHROUGH_RECORD_IDS = ["sec25", "apple", "secproxy"] as const;
export const STANDARDS_RECORD_IDS = ["nist", "release", "sa24"] as const;

const TEN_K_URL = "https://www.sec.gov/Archives/edgar/data/320193/000032019325000079/aapl-20250927.htm";
const PROXY_URL = "https://www.sec.gov/Archives/edgar/data/320193/000130817926000008/aapl014016-def14a.htm";
/** The page the net sales figure is read from, in the committed public sample. */
const TEN_K_PAGE_URL = "/explore-sample/apple-2025-form-10-k.pdf#page=32";

const NEWS_URL = "https://csrc.nist.gov/News/2025/nist-releases-revision-to-sp-800-53-controls";
const PUBLICATION_URL = "https://csrc.nist.gov/pubs/sp/800/53/r5/upd1/final";

export interface WalkthroughRecord {
  /** Kind label shown on the record card. */
  readonly kind: string;
  readonly title: string;
  /** Date / relation line under the title. */
  readonly meta: string;
  readonly url: string;
  readonly linkLabel: string;
  /** The same figure as two filings print it, listed under the title. */
  readonly figures?: readonly { readonly source: string; readonly value: string }[];
}

export interface WalkthroughStep {
  readonly label: string;
  readonly heading: string;
  readonly body: string;
  /** The one thing a reader can inspect about this step. */
  readonly check?: string;
  readonly record: WalkthroughRecord;
  /** Action label that moves to the following step; the last one returns to the first. */
  readonly nextLabel: string;
}

export const WALKTHROUGH_STEPS: readonly WalkthroughStep[] = [
  {
    label: "Connect",
    heading: "Start with what you already have.",
    body: "Your original file is preserved untouched and read from a sanitized copy, with its source and version.",
    check: "Check the original's file hash against your own copy.",
    record: {
      kind: "Source record",
      title: "Apple FY2025 Form 10-K",
      meta: "Annual report · filed October 2025",
      url: TEN_K_URL,
      linkLabel: "Read the filing on SEC.gov",
    },
    nextLabel: "Next: Compile",
  },
  {
    label: "Compile",
    heading: "Make the figure addressable.",
    body: "Verified regions become typed records that keep their page number and box. Processing is quoted in pages with a hard maximum, and a person approves before the result goes live.",
    check: "Open a record and follow its region to the page it came from.",
    record: {
      kind: "Knowledge object",
      title: "Total net sales · $416,161 million",
      meta: "Fiscal year ended September 27, 2025 · income statement, page 32",
      url: TEN_K_PAGE_URL,
      linkLabel: "Open the cited page",
    },
    nextLabel: "Next: Keep current",
  },
  {
    label: "Keep current",
    heading: "A new filing adds to what you know.",
    body: "Four 2026 filings arrived after the 10-K. The same World takes them in, and revisions keep version history without overwriting prior state.",
    check: "Compare the rounded figure with the one on the income statement.",
    record: {
      kind: "Later filing",
      title: "Same figure, rounded",
      meta: "FY2025 net sales. The proxy statement, filed January 8, 2026, rounds what the 10-K states.",
      figures: [
        { source: "FY2025 Form 10-K", value: "$416,161 million" },
        { source: "2026 Proxy Statement", value: "$416.2 billion" },
      ],
      url: PROXY_URL,
      linkLabel: "Inspect the later filing",
    },
    nextLabel: "Next: Use with AI",
  },
  {
    label: "Use with AI",
    heading: "Give your agent the evidence.",
    body: "Your agent reads the World over the HTTP API or read-only remote MCP tools. An answer cites the passages and regions it rests on, or abstains.",
    check: "Open the region an answer cites and read the original text.",
    record: {
      kind: WALKTHROUGH_ANSWER_LABEL,
      title: "Apple's fiscal 2025 net sales were $416,161 million.",
      meta: "Source: FY2025 Form 10-K, page 32.",
      url: TEN_K_PAGE_URL,
      linkLabel: "Verify the answer",
    },
    nextLabel: "Start again",
  },
];

export const STANDARDS_STEPS: readonly WalkthroughStep[] = [
  {
    label: "Connect",
    heading: "Start with what you already have.",
    body: "A document is more than text. Preserve its original identity, source and revision.",
    record: {
      kind: "Source record",
      title: "NIST SP 800-53 / Rev. 5",
      meta: "Official announcement · August 27, 2025",
      url: NEWS_URL,
      linkLabel: "Read the official release",
    },
    nextLabel: "Next: Compile",
  },
  {
    label: "Compile",
    heading: "Make the meaning addressable.",
    body: "Separate source, revision and concept so an agent can reuse a precise record rather than a loose summary.",
    record: {
      kind: "Knowledge object",
      title: "SA-24 · Design for Cyber Resiliency",
      meta: "Concept · new control in Release 5.2.0",
      url: PUBLICATION_URL,
      linkLabel: "Inspect the publication",
    },
    nextLabel: "Next: Keep current",
  },
  {
    label: "Keep current",
    heading: "A revision changes what you know.",
    body: "The release and control are explicitly linked. A review can follow that dependency without deciding compliance automatically.",
    record: {
      kind: "Recorded relationship",
      title: "Release 5.2.0 → SA-24",
      meta: "Relation: addresses · status: changed",
      url: NEWS_URL,
      linkLabel: "Inspect the change",
    },
    nextLabel: "Next: Use with AI",
  },
  {
    label: "Use with AI",
    heading: "Give your agent the evidence.",
    body: "A scoped answer returns the source passages it rests on, each with its location in the source.",
    record: {
      kind: WALKTHROUGH_ANSWER_LABEL,
      title: "SA-24 was added in Release 5.2.0.",
      meta: "Applicability to a particular organization needs review.",
      url: NEWS_URL,
      linkLabel: "Verify the answer",
    },
    nextLabel: "Start again",
  },
];
