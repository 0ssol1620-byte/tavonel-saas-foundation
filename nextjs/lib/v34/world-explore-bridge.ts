/*
  Which /world records open onto a source passage in the /explore sample, and where.

  The /explore sample is five Apple SEC filings. Of the 567 public-corpus records only two are
  claims whose cited document is one of those filings, so only those two have a passage to open:
  `sales` and `income`, both read off the 2026 proxy statement's page 45. Every other record
  returns `null`, and a caller renders no link at all for `null` -- never a guessed region.

  The table is declared, not computed. The net sales figure appears in five regions of the proxy, and
  two of them also carry the operating income figure, so "the one unique match" does not
  exist; the choice of p45-r114 (its first sentence states both figures together) is a curation
  and lives here as a row. `world-explore-bridge.test.ts` re-proves every row against the compiled
  sample on each run, and fails when a Claim appears in the corpus that this table does not decide.

  Pure data and three functions. No `node:fs`, no `node:crypto`, no compiler import: the
  compiler stays on the server in `lib/explore-sample`, and this module is safe to import from
  anything, including a client component.
*/
export type ExploreBridgeRow = {
  /** The public-corpus record id. */
  recordId: string;
  /** The compiled evidence region id `/explore?evidence=` resolves (`evidence-<id>:chunk-<id>`). */
  regionId: string;
  /** The document the region belongs to, in the sample's source record. */
  documentId: string;
  /** The compiler input's own region id: the human-readable form of `regionId`. */
  inputRegionId: string;
  page: number;
  bbox1000: readonly [number, number, number, number];
};

const PROXY_P45_R114 = {
  regionId: "evidence-5a70ec70f7b1a1726a25ed51a5dc716a:chunk-082ce02b8918c504dfd9be4da32e5dad",
  documentId: "apple-2026-proxy-def14a",
  inputRegionId: "apple-2026-proxy-def14a-p45-r114",
  page: 45,
  bbox1000: [62, 466, 949, 621],
} as const;

export const EXPLORE_BRIDGE: readonly ExploreBridgeRow[] = [
  { recordId: "sales", ...PROXY_P45_R114 },
  { recordId: "income", ...PROXY_P45_R114 },
];

/** Every region the bridge points at, once each: what `/explore` must keep in the browser's model. */
export const EXPLORE_BRIDGE_REGION_IDS: readonly string[] = [...new Set(EXPLORE_BRIDGE.map((row) => row.regionId))];

/** The /explore URL that opens one evidence region. The same shape the landing page links. */
export function exploreEvidenceHref(regionId: string): string {
  return `/explore?act=evidence&evidence=${encodeURIComponent(regionId)}`;
}

/** The /explore URL for a public-corpus record, or `null` when the sample holds no passage for it. */
export function exploreHrefForRecord(recordId: string): string | null {
  // A scan over declared rows, not a lookup on an object: "constructor" and "__proto__" are unknown ids.
  const row = EXPLORE_BRIDGE.find((item) => item.recordId === recordId);
  return row ? exploreEvidenceHref(row.regionId) : null;
}
