import { ProofSurface } from "@/components/v34/ui/proof-surface";
import { PUBLIC_CORPUS_SHA256, readPublicCorpus } from "@/lib/v34/public-corpus";
import { PUBLIC_WORLD_SOURCE } from "@/lib/v34/route-provenance";
import { KIND_COLORS, layoutWorld, projectStatic, stageUnit } from "@/lib/v34/world-geometry";
import type { CorpusNode, WorldCorpus } from "@/lib/v34/world-geometry";
import s from "./world-thumb.module.css";

/*
  WorldThumb: a static, server-rendered SVG of a subset of the public reference corpus, drawn with the
  same layout and camera as the home hero (lib/v34/world-geometry.ts). No client JS, no animation.

  SERVER-ONLY, like the corpus reader it calls. Every record and every line is the corpus's own: a view
  picks records by a predicate over the corpus, never by hand, and every figure in the caption is counted
  from what was picked. The provenance line under the drawing is computed by ProofSurface from the
  corpus digest (lib/v34/route-provenance.ts).
*/

/** A thumb is a handful of records, not the graph: past this the drawing is a smear and the markup is heavy. */
export const THUMB_MAX_RECORDS = 72;
const THUMB_HUBS = 8;
const VIEW_BOX = { width: 600, height: 340 } as const;

type View = { what: string; pick: (corpus: WorldCorpus) => Set<string> };

const byDomain = (...domains: string[]) => (c: WorldCorpus) => new Set(c.nodes.filter((n) => domains.includes(n.domain)).map((n) => n.id));

/** Every record of the given kinds and every record one relationship away from them. */
const withNeighbours = (...kinds: string[]) => (c: WorldCorpus) => {
  const core = new Set(c.nodes.filter((n) => kinds.includes(n.kind)).map((n) => n.id));
  const out = new Set(core);
  for (const e of c.edges) {
    if (core.has(e.a)) out.add(e.b);
    if (core.has(e.b)) out.add(e.a);
  }
  return out;
};

/** The records a route's thumb may draw: the part of the public corpus its subject is about. */
export const THUMB_VIEWS = {
  world: { what: "All domains", pick: (c) => new Set(c.nodes.map((n) => n.id)) },
  federation: { what: "Every domain except Standards", pick: (c) => new Set(c.nodes.filter((n) => n.domain !== "Standards").map((n) => n.id)) },
  marketplace: { what: "Creative domain", pick: byDomain("Creative") },
  governance: { what: "Standards domain", pick: byDomain("Standards") },
  teams: { what: "Science domain", pick: byDomain("Science") },
  studio: { what: "Entity records with the records they connect to", pick: withNeighbours("Entity") },
  catalog: { what: "Source records", pick: (c) => new Set(c.nodes.filter((n) => n.kind === "Source").map((n) => n.id)) },
  outcomes: { what: "Claims and changes with the records they touch", pick: withNeighbours("Claim", "Change") },
} as const satisfies Record<string, View>;

export type ThumbView = keyof typeof THUMB_VIEWS;

export type ThumbSubset = {
  /** Records drawn, in corpus order. */
  nodes: CorpusNode[];
  /** Relationships whose two ends are both drawn. */
  edges: WorldCorpus["edges"][number][];
  /** Records the view matched before the cap. */
  matched: number;
};

/**
  The view's records, capped at THUMB_MAX_RECORDS. Over the cap each domain gets an even share of the
  cap and keeps its best-connected records plus an even share of each one's neighbours, so every
  domain the view reaches is drawn and what is drawn stays connected.
  ponytail: first-edges-win neighbour pick; a different cap rule is a decision, not a tweak.
*/
export function thumbSubset(corpus: WorldCorpus, view: ThumbView): ThumbSubset {
  const ids = THUMB_VIEWS[view].pick(corpus);
  const inside = corpus.edges.filter((e) => ids.has(e.a) && ids.has(e.b));
  let keep = ids;
  if (ids.size > THUMB_MAX_RECORDS) {
    const domain = new Map(corpus.nodes.map((n) => [n.id, n.domain]));
    const groups = new Map<string, string[]>();
    for (const id of ids) groups.set(domain.get(id)!, [...(groups.get(domain.get(id)!) ?? []), id]);
    const near = new Map<string, string[]>();
    for (const e of inside) {
      if (domain.get(e.a) !== domain.get(e.b)) continue;
      near.set(e.a, [...(near.get(e.a) ?? []), e.b]);
      near.set(e.b, [...(near.get(e.b) ?? []), e.a]);
    }
    const quota = Math.floor(THUMB_MAX_RECORDS / groups.size);
    keep = new Set();
    for (const group of groups.values()) {
      if (group.length <= quota) {
        for (const id of group) keep.add(id);
        continue;
      }
      const hubs = [...group].sort((a, b) => (near.get(b)?.length ?? 0) - (near.get(a)?.length ?? 0) || (a < b ? -1 : 1)).slice(0, THUMB_HUBS);
      const share = Math.floor((quota - hubs.length) / hubs.length);
      for (const hub of hubs) keep.add(hub);
      for (const hub of hubs) for (const n of (near.get(hub) ?? []).filter((id) => !keep.has(id)).slice(0, share)) keep.add(n);
    }
  }
  return {
    nodes: corpus.nodes.filter((n) => keep.has(n.id)),
    edges: inside.filter((e) => keep.has(e.a) && keep.has(e.b)),
    matched: ids.size,
  };
}

const px = (n: number) => Math.round(n * 10) / 10;

export function WorldThumb({ view }: { view: ThumbView }) {
  const corpus = readPublicCorpus();
  const picked = thumbSubset(corpus, view);
  const layout = layoutWorld({ sources: corpus.sources, nodes: picked.nodes, edges: picked.edges }, "layers");
  const { width, height } = VIEW_BOX;
  const projected = projectStatic(layout, { width, height });
  const unit = stageUnit(width);
  const lines = `${picked.nodes.length.toLocaleString("en-US")} of ${picked.matched.toLocaleString("en-US")} records and ${picked.edges.length.toLocaleString("en-US")} relations drawn`;
  const { what } = THUMB_VIEWS[view];
  const label = `Static view of the public reference corpus. ${what}: ${lines}.`;
  return (
    <div className={s.thumb} data-world-thumb={view}>
      <ProofSurface
        assetClass="compiled-proof"
        source={PUBLIC_WORLD_SOURCE}
        caption={`${what}: ${lines}`}
      >
        <svg className={s.svg} viewBox={`0 0 ${width} ${height}`} role="img" aria-label={label} data-corpus-sha256={PUBLIC_CORPUS_SHA256.slice(0, 8)}>
          <g className={s.edges}>
            {projected.edges.map((e) => <line key={`${e.a}>${e.b}>${e.relation}`} x1={px(e.x1)} y1={px(e.y1)} x2={px(e.x2)} y2={px(e.y2)} />)}
          </g>
          {/* One dot per record, at the radius the layout gives it: a source is the small fixed dot that
              anchors its particle constellation in the instrument (world-geometry.ts), every other record a
              glow sized by its relationships. A static thumb has no particles, so the dot is all there is. */}
          {[...projected.nodes].sort((a, b) => b.depth - a.depth).map((n) => (
            <circle key={n.id} cx={px(n.x)} cy={px(n.y)} r={px(n.r * unit)} fill={KIND_COLORS[n.kind]} />
          ))}
        </svg>
      </ProofSurface>
    </div>
  );
}
