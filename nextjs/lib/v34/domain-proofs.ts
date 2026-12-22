import type { PublicCorpus } from "./public-corpus";

/*
  What the two domain proof cards read from the public reference corpus.

  /engineering opens on a control revision diff (NIST SP 800-53 Release 5.2.0); /research opens on a
  claim -> evidence -> limitation trace (the TRAPPIST-1 thread and one record from a different system).
  Both are read here and nowhere typed: a record the card needs and the corpus does not hold is an
  error, not a blank, so the page fails closed. Only the connecting words are written in the components.

  Pure functions of a corpus, so the tests can hand them a corpus with a record removed.
*/

type Node = PublicCorpus["nodes"][number];

function need<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`public corpus has no ${what}`);
  return value;
}

/* ---- /engineering: control revision diff ---- */

export type RevisionMark = "added" | "revised" | "unchanged";

export interface RevisionRow {
  readonly id: string;
  readonly label: string;
  readonly mark: RevisionMark;
  /** The corpus's own sentence for the record. */
  readonly note: string;
  /** "NIST SP 800-53 publication" and the version the source entry carries. */
  readonly source: { readonly label: string; readonly version: string; readonly href: string };
}

export interface ControlRevision {
  readonly release: { readonly label: string; readonly note: string; readonly date: string; readonly href: string; readonly sourceLabel: string };
  /** Controls and enhancements, in the order the corpus relates them to the release. */
  readonly controls: readonly RevisionRow[];
  /** Everything else the release addresses: baselines, assessment procedures, control families. */
  readonly related: readonly RevisionRow[];
}

/** How a record's own note reads its change. The note is the corpus's statement; this only sorts it. */
export function revisionMark(node: Pick<Node, "note" | "status">): RevisionMark {
  if (/^New control\b/i.test(node.note)) return "added";
  if (/^No changes\b/i.test(node.note) || node.status === "current") return "unchanged";
  return "revised";
}

/** "A, B and C". */
const list = (items: readonly string[]): string => (items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`);

const CONTROL_ID = /^[A-Z]{2}-\d{2}(?:\(\d+\))?$/;

export function readControlRevision(corpus: PublicCorpus): ControlRevision {
  const byId = new Map(corpus.nodes.map((n) => [n.id, n]));
  const release = need(byId.get("release"), "release record");
  if (release.kind !== "Change") throw new Error("public corpus release record is not a Change record");
  const releaseSource = need(corpus.sources[release.source], `source entry for ${release.source}`);
  const addressed = corpus.edges.filter((e) => e.a === release.id && e.relation === "addresses").map((e) => need(byId.get(e.b), e.b));
  if (addressed.length === 0) throw new Error("public corpus release record addresses nothing");
  const row = (node: Node): RevisionRow => {
    const [label, version, href] = need(corpus.sources[node.source], `source entry for ${node.source}`);
    return { id: node.id, label: node.label, mark: revisionMark(node), note: node.note, source: { label, version, href } };
  };
  const rows = addressed.filter((n) => n.id !== "software").map(row);
  return {
    release: { label: release.label, note: release.note, date: releaseSource[1], href: releaseSource[2], sourceLabel: releaseSource[0] },
    controls: rows.filter((r) => CONTROL_ID.test(r.label)),
    related: rows.filter((r) => !CONTROL_ID.test(r.label)),
  };
}

/* ---- /research: claim -> evidence -> limitation ---- */

export interface TraceSource {
  readonly id: string;
  readonly label: string;
  /** The corpus's label for what the source is: "2017 discovery", "Webb observations". */
  readonly kind: string;
  readonly href: string;
  /** How the corpus relates the source to the record: "describes", "documents". */
  readonly relation: string;
}

export interface ClaimTraceRow {
  readonly id: string;
  /** The record whose own note is the claim. */
  readonly claimLabel: string;
  readonly claim: string;
  readonly sources: readonly TraceSource[];
  /** Records the claim rests on, as the corpus counts them. */
  readonly records: { readonly count: number; readonly noun: string; readonly labels: readonly string[] };
  readonly limitation: string;
  readonly limitationStatus: string;
}

export interface ClaimTrace {
  readonly rows: readonly ClaimTraceRow[];
  /** How many distinct sources the card draws on. */
  readonly sourceCount: number;
}

export function readClaimTrace(corpus: PublicCorpus): ClaimTrace {
  const byId = new Map(corpus.nodes.map((n) => [n.id, n]));
  const star = need(byId.get("star"), "TRAPPIST-1 star record");
  const zone = need(byId.get("hz"), "habitable zone record");
  const other = need(byId.get("kepler186"), "Kepler-186f record");
  const planets = corpus.nodes.filter((n) => n.kind === "Entity" && n.id.startsWith("planet-")).sort((a, b) => (a.id < b.id ? -1 : 1));
  if (planets.length === 0) throw new Error("public corpus has no planet records for the star");
  const inZone = planets.filter((p) => corpus.edges.some((e) => e.a === p.id && e.b === zone.id && e.relation === "located in"));

  const source = (id: string, relationTo: string): TraceSource => {
    const [label, kind, href] = need(corpus.sources[id], `source entry for ${id}`);
    const edge = corpus.edges.find((e) => e.a === id && e.b === relationTo);
    return { id, label, kind, href, relation: need(edge, `relation from ${id} to ${relationTo}`).relation };
  };

  // The planet records all cite one source; the star record cites another. Both are shown, because the claim spans them.
  const planetSource = need(planets[0], "planet record").source;
  if (planets.some((p) => p.source !== planetSource)) throw new Error("public corpus planet records cite more than one source");

  // Nothing in the corpus ties the second system to the first. The card says so from the edge list, not from a typed sentence.
  const thread = new Set([star.id, zone.id, ...planets.map((p) => p.id)]);
  const crossLinks = corpus.edges.filter((e) => (e.a === other.id && thread.has(e.b)) || (e.b === other.id && thread.has(e.a))).length;

  const rows: ClaimTraceRow[] = [
    {
      id: star.id,
      claimLabel: star.label,
      claim: star.note,
      sources: [source(star.source, star.id), source(planetSource, planets[0]!.id)],
      records: { count: planets.length, noun: "planet records", labels: planets.map((p) => p.label) },
      limitation: "The planet records state a name and a note, not measurements. The corpus counts planets; it does not re-observe them.",
      limitationStatus: star.status,
    },
    {
      id: zone.id,
      claimLabel: zone.label,
      claim: `${list(inZone.map((p) => p.label))} sit in the ${zone.label.toLowerCase()} record.`,
      sources: [source(planetSource, inZone[0]?.id ?? planets[0]!.id)],
      records: { count: inZone.length, noun: "relations", labels: inZone.map((p) => p.label) },
      limitation: zone.note,
      limitationStatus: zone.status,
    },
    {
      id: other.id,
      claimLabel: other.label,
      claim: other.note,
      sources: [source(other.source, other.id)],
      records: { count: crossLinks, noun: "relations to the TRAPPIST-1 records", labels: [] },
      limitation: "A different star. It cites its own source and is not combined with the claims above.",
      limitationStatus: other.status,
    },
  ];
  return { rows, sourceCount: new Set(rows.flatMap((r) => r.sources.map((s) => s.id))).size };
}
