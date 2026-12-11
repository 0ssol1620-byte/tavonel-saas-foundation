import Image from "next/image";
import { PUBLIC_CORPUS_PATH, PUBLIC_CORPUS_SRI, PUBLIC_CORPUS_STATS, publicCorpusIdsSha256, readPublicCorpus } from "@/lib/v34/public-corpus";
import { describeOverview, KIND_COLORS, worldAltText } from "@/lib/v34/world-geometry";
import { WorldIsland } from "./world-island";
import { WorldIslandFull } from "./world-full";
import styles from "./world.module.css";

const count = (n: number) => n.toLocaleString("en-US");

/*
  The public reference corpus as a projection: the home hero (`variant="hero"`) and /world
  (`variant="full"`). Server component. Every number on it is computed from the verified corpus
  file. Without JavaScript, the static SVG and these counts are the whole instrument.
*/
export function WorldInstrument({ variant = "hero" }: { variant?: "hero" | "full" }) {
  const corpus = readPublicCorpus();
  const stats = PUBLIC_CORPUS_STATS(corpus);
  // /world's controls ride in their own client file, so the home hero never downloads them.
  const Island = variant === "full" ? WorldIslandFull : WorldIsland;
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
        Public reference corpus · {count(stats.records)} records · {count(stats.relations)} relationships
      </p>
      <Island
        variant={variant}
        corpusPath={PUBLIC_CORPUS_PATH}
        corpusIntegrity={PUBLIC_CORPUS_SRI}
        expected={{ records: stats.records, relations: stats.relations, idsSha: publicCorpusIdsSha256(corpus) }}
        overview={describeOverview(corpus, "layers")}
        legend={stats.layers.map((l) => ({ kind: l.kind, layer: l.layer, color: KIND_COLORS[l.kind], count: l.count }))}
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
        <Image className={styles.fallbackImage} src="/v34/world-layers.svg" width={900} height={620} alt={worldAltText(corpus)} unoptimized priority fetchPriority="high" />
      </Island>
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
