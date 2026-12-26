import { ProofSurface } from "@/components/v34/ui/proof-surface";
import { readPublicCorpus } from "@/lib/v34/public-corpus";
import { PUBLIC_WORLD_SOURCE } from "@/lib/v34/route-provenance";
import type { CorpusNode, WorldCorpus } from "@/lib/v34/world-geometry";
import s from "./world-thumb.module.css";

/*
  WorldThumb: a static, server-rendered card schematic of one record of the public reference corpus and
  the relationships that touch it. No client JS, no animation, no figure of its own.

  SERVER-ONLY, like the corpus reader it calls. Every record and every relationship is the corpus's own:
  a view picks records by a predicate over the corpus, never by hand, and the card shows the one of them
  with the most relationships.
*/

/** How many related records a card stack shows: enough to read as a chain, few enough to read at all. */
export const THUMB_MAX_LINKS = 3;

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

/** The records a route's thumb may draw from: the part of the public corpus its subject is about. */
export const THUMB_VIEWS = {
  federation: { what: "Every domain except Standards", pick: (c) => new Set(c.nodes.filter((n) => n.domain !== "Standards").map((n) => n.id)) },
  marketplace: { what: "Creative domain", pick: byDomain("Creative") },
  governance: { what: "Standards domain", pick: byDomain("Standards") },
  teams: { what: "Science domain", pick: byDomain("Science") },
  studio: { what: "Standards changes and the records they connect to", pick: (c) => new Set(c.nodes.filter((n) => n.kind === "Change" && n.domain === "Standards").map((n) => n.id)) },
  catalog: { what: "Source records", pick: (c) => new Set(c.nodes.filter((n) => n.kind === "Source").map((n) => n.id)) },
  outcomes: { what: "Claims and changes with the records they touch", pick: withNeighbours("Claim", "Change") },
} as const satisfies Record<string, View>;

export type ThumbView = keyof typeof THUMB_VIEWS;

export type ThumbLink = {
  node: CorpusNode;
  relation: string;
  /** True when the relationship starts at the focus record. */
  outgoing: boolean;
};

export type ThumbSchematic = { focus: CorpusNode; links: ThumbLink[] };

/**
  The view's record with the most relationships (ties by id) and up to THUMB_MAX_LINKS of them.
  Relationships whose other end is also in the view come first; corpus order otherwise.
*/
export function thumbSchematic(corpus: WorldCorpus, view: ThumbView): ThumbSchematic {
  const ids = THUMB_VIEWS[view].pick(corpus);
  const degree = new Map<string, number>();
  for (const e of corpus.edges) {
    degree.set(e.a, (degree.get(e.a) ?? 0) + 1);
    degree.set(e.b, (degree.get(e.b) ?? 0) + 1);
  }
  const focusId = [...ids].sort((a, b) => (degree.get(b) ?? 0) - (degree.get(a) ?? 0) || (a < b ? -1 : 1))[0]!;
  const byId = new Map(corpus.nodes.map((n) => [n.id, n]));
  const links = corpus.edges
    .filter((e) => e.a === focusId || e.b === focusId)
    .map((e) => ({ node: byId.get(e.a === focusId ? e.b : e.a)!, relation: e.relation, outgoing: e.a === focusId }))
    .sort((x, y) => Number(ids.has(y.node.id)) - Number(ids.has(x.node.id)))
    .slice(0, THUMB_MAX_LINKS);
  return { focus: byId.get(focusId)!, links };
}

export function WorldThumb({ view }: { view: ThumbView }) {
  const { focus, links } = thumbSchematic(readPublicCorpus(), view);
  const { what } = THUMB_VIEWS[view];
  return (
    <div className={s.thumb} data-world-thumb={view}>
      <ProofSurface
        assetClass="compiled-proof"
        source={PUBLIC_WORLD_SOURCE}
        caption={`${what}: one record and how it connects`}
      >
        <div className={s.board}>
          <div className={s.focus} data-thumb-record={focus.id}>
            <p className={s.kind}>{focus.kind} · {focus.domain}</p>
            <p className={s.title}>{focus.label}</p>
          </div>
          <ul className={s.links}>
            {links.map((link) => (
              <li key={`${link.node.id}:${link.relation}:${link.outgoing}`} className={s.link} data-thumb-link={link.node.id}>
                <p className={s.relation}>
                  <span aria-hidden="true">{link.outgoing ? "↓" : "↑"} </span>
                  {link.relation}
                  <span className={s.visuallyHidden}>{link.outgoing ? " (from the record above)" : " (to the record above)"}</span>
                </p>
                <div className={s.card}>
                  <p className={s.kind}>{link.node.kind}</p>
                  <p className={s.title}>{link.node.label}</p>
                </div>
              </li>
            ))}
          </ul>
        </div>
      </ProofSurface>
    </div>
  );
}
