import { ProofSurface } from "@/components/v34/ui/proof-surface";
import { sourcePageRaster, sourceRegionRaster } from "@/lib/source-page-rasters";
import { PUBLIC_CORPUS_PATH, PUBLIC_CORPUS_SRI, PUBLIC_CORPUS_STATS, publicCorpusIdsSha256, readPublicCorpus } from "@/lib/v34/public-corpus";
import { PUBLIC_WORLD_SOURCE } from "@/lib/v34/route-provenance";
import { describeOverview, KIND_COLORS, worldAltText } from "@/lib/v34/world-geometry";
import { exploreHrefForRecord } from "@/lib/v34/world-explore-bridge";
import { WorldIsland } from "./world-island";
import type { WorldClaimPanel } from "./world-island";
import styles from "./world.module.css";

const count = (n: number) => n.toLocaleString("en-US");

/*
  The page each public Claim was read from. The corpus carries no page, box or digest on a Claim record, so this table
  says where they are, and `world-budget.test.ts` proves it is true rather than typed: it compiles nothing here (this
  route must never import the compiler) but the test imports the compiled sample World and checks every row against
  the region it names: document digest, page, bbox1000 and the first words of its text.

  Both Claims ("FY2025 net sales", "FY2025 operating income") were read out of one region of the 2026 DEF 14A, whose
  first sentence carries both figures. `excerpt` is that region's own text, cut at a word boundary and marked.
  A row throws at build time when its page or crop was never rendered (scripts/render-source-pages.mjs), so a page
  can never be published without its picture.
*/
const PROXY_P45 = {
  regionId: "evidence-5a70ec70f7b1a1726a25ed51a5dc716a:chunk-082ce02b8918c504dfd9be4da32e5dad",
  source: "apple-2026-proxy-def14a-reference.pdf",
  sourceSha256: "sha256:aa84ce73eb0f181844ccd0bb8a4a53f670fae6a007c086ccdb55f705f8d7a0c2",
  page: 45,
  pageCount: 103,
  bbox1000: [62, 466, 949, 621],
  excerpt:
    "For 2025, we reported net sales of $416.2 billion and operating income of $133.1 billion, representing a year-over-year increase of six percent ($25.2 billion) and eight percent ($9.9 billion), respectively. …",
} as const;

function rasters(row: typeof PROXY_P45) {
  const page = sourcePageRaster(row.sourceSha256, row.page);
  const crop = sourceRegionRaster(row.sourceSha256, row.page, row.bbox1000);
  if (!page || !crop) throw new Error(`world: no committed raster for ${row.source} p.${row.page} region ${row.bbox1000.join(",")}; run scripts/render-source-pages.mjs`);
  return { page: page.file, crop: { file: crop.file, width: crop.width, height: crop.height } };
}

export const CLAIM_PAGE_EVIDENCE = {
  sales: { ...PROXY_P45, raster: rasters(PROXY_P45) },
  income: { ...PROXY_P45, raster: rasters(PROXY_P45) },
} as const;

/** One panel per Claim, drawn on the server so the island ships no markup for it: the crop is inside the ProofSurface, with the compiler's own bbox. */
function claimPanels(corpus: ReturnType<typeof readPublicCorpus>): WorldClaimPanel[] {
  return Object.entries(CLAIM_PAGE_EVIDENCE).map(([recordId, row]) => {
    const record = corpus.nodes.find((n) => n.id === recordId && n.kind === "Claim");
    if (!record) throw new Error(`world: ${recordId} is not a Claim record of the public corpus`);
    const pageLabel = `p.${row.page} of ${row.pageCount}`;
    const bboxLabel = `bbox ${row.bbox1000.join(",")} (per mille)`;
    return {
      recordId,
      panel: (
        <ProofSurface
          assetClass="source-evidence"
          evidence={{ source: row.source, page: row.page, bbox1000: row.bbox1000, coordinateSpace: "bbox1000" }}
          source={PUBLIC_WORLD_SOURCE}
          caption={`${record.label} · ${pageLabel} · ${bboxLabel} · sha256 ${row.sourceSha256.slice(7, 15)}…`}
        >
          {/* A plain img on purpose: next/image would add script weight to the home route, and explicit width and height keep CLS at 0. */}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img className={styles.claimCrop} src={row.raster.crop.file} width={row.raster.crop.width} height={row.raster.crop.height} alt="" loading="lazy" decoding="async" />
        </ProofSurface>
      ),
      meta: { label: record.label, pageLabel: `Source page ${pageLabel}`, bboxLabel, excerpt: row.excerpt, exploreHref: exploreHrefForRecord(recordId) },
    };
  });
}

/*
  The public reference corpus as a projection: the home hero (`variant="hero"`) and /world
  (`variant="full"`). Server component. Every number on it is computed from the verified corpus
  file. Without JavaScript, the static SVG and these counts are the whole instrument.
*/
export function WorldInstrument({ variant = "hero" }: { variant?: "hero" | "full" }) {
  const corpus = readPublicCorpus();
  const stats = PUBLIC_CORPUS_STATS(corpus);
  return (
    <section className={styles.instrument} aria-label="Public reference corpus" data-world-instrument="" data-variant={variant}>
      {/*
        The hero image is the home LCP element, and `priority` on an `unoptimized` source emits no
        preload: the served HTML carried `as="image"` zero times (2026-12-08) and the browser found
        the file only when the parser reached the `<img>` at byte 15,322 of a 103,393-byte document,
        which is the 526 ms of Load Delay the hosted Lighthouse run reported. This one line starts
        the fetch beside the stylesheets instead of behind them. WebGL, Canvas2D and the static image
        are the same file, so a second request is never made.
      */}
      <link rel="preload" as="image" href="/v34/world-layers.svg" fetchPriority="high" />
      <p className={styles.caption}>
        Public reference corpus · {count(stats.records)} records · {count(stats.relations)} relationships ·{" "}
        {count(stats.sources.total)} public sources ({count(stats.sources.loaded)} source documents + {count(stats.sources.referenceOnly)} catalog references)
      </p>
      <WorldIsland
        variant={variant}
        corpusPath={PUBLIC_CORPUS_PATH}
        corpusIntegrity={PUBLIC_CORPUS_SRI}
        expected={{ records: stats.records, relations: stats.relations, idsSha: publicCorpusIdsSha256(corpus) }}
        overview={describeOverview(corpus, "layers")}
        legend={stats.layers.map((l) => ({ kind: l.kind, layer: l.layer, color: KIND_COLORS[l.kind], count: l.count }))}
        claims={claimPanels(corpus)}
      >
        {/*
          Eager, at high priority, on both variants. The image is the LCP element on `/` and the
          first thing `/world` shows, and `priority` alone preloads it at Low (WO-CI-16c). The
          `full` variant used to inherit next/image's default `loading="lazy"`, which told the
          browser to defer the one image the page is built around: an audit of `/world` scored
          `perf-lazy-above-fold` and `perf-lcp-hints` at zero (2026-12-10). The preload above is
          emitted for either variant, and WebGL, Canvas2D and the static image are one file, so no
          second request is made.
        */}
        {/* A plain img on purpose, like the claim crop above: the source is an unoptimized SVG, so
            next/image optimizes nothing and only ships its client runtime (a 13.9 kB chunk,
            5.3 kB gzipped) to every home visitor. Eager + fetchPriority + the manual preload
            above are exactly what `priority` emitted. */}
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img className={styles.fallbackImage} src="/v34/world-layers.svg" width={900} height={620} alt={worldAltText(corpus)} loading="eager" decoding="async" fetchPriority="high" />
      </WorldIsland>
      <ul className={styles.domains} aria-label="Records by domain">
        {stats.domains.map((d) => (
          <li key={d.domain} className={styles.domain}>
            {d.domain} <b className={styles.domainCount}>{count(d.count)}</b>
          </li>
        ))}
      </ul>
    </section>
  );
}
