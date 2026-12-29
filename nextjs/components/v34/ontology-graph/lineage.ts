/*
  The shape of the landing's lineage graph and its two pure rules: which nodes and relations a focused
  node lights, and where a node sits. No data here (content.ts holds it, on the server), so the client
  component can import this without pulling the filings into the bundle.
*/

export type NodeKind = "document" | "entity" | "claim" | "outcome";

/** One strand of lineage, from a source to an outcome. Every relation belongs to exactly one. */
export type Thread = "exact" | "rounded" | "rounding" | "conflict" | "abstain";

export type Tone = "plain" | "cited" | "conflict" | "abstain";

export interface GraphNode {
  readonly id: string;
  readonly kind: NodeKind;
  /** The type badge drawn on the node. */
  readonly type: string;
  readonly title: string;
  /** The title is a figure printed in a filing: each place it is drawn marks it as one. */
  readonly figure?: boolean;
  readonly meta: string;
  readonly tone: Tone;
  /** Vertical centre in the wide drawing, in px. */
  readonly y: number;
  readonly status: string;
  readonly facts: readonly (readonly [term: string, value: string])[];
  /** The committed source file, at its cited page where it has one. */
  readonly source?: { readonly href: string; readonly label: string };
}

/** `from` → `to` is the direction the relation reads in; which side is drawn left follows the columns. */
export interface GraphEdge {
  readonly from: string;
  readonly to: string;
  readonly label: string;
  readonly thread: Thread;
}

export interface GraphTier {
  readonly kind: NodeKind;
  /** The column heading. */
  readonly title: string;
  /** The legend pill's word. */
  readonly legend: string;
}

export interface OntologyGraphData {
  /** Left to right. */
  readonly tiers: readonly GraphTier[];
  readonly nodes: readonly GraphNode[];
  readonly edges: readonly GraphEdge[];
  /** The node inspected on load. */
  readonly initial: string;
  readonly links: readonly { readonly href: string; readonly label: string }[];
}

/**
 * Everything on the same strands as `id`: the relations of every thread that touches it, and their
 * ends. A shared node (a metric two filings state) lights every strand through it; a cited page lights
 * only its own. The rounding between two claims also lights whenever both claims do.
 */
export function lineage(edges: readonly GraphEdge[], id: string) {
  const threads = new Set(edges.filter((e) => e.from === id || e.to === id).map((e) => e.thread));
  const lit = edges.filter((e) => threads.has(e.thread));
  const nodes = new Set([id, ...lit.flatMap((e) => [e.from, e.to])]);
  const joined = edges.filter((e) => e.thread === "rounding" && nodes.has(e.from) && nodes.has(e.to));
  return { edges: new Set([...lit, ...joined]), nodes };
}

/* The wide drawing: four columns across a stage of fixed height, so nothing moves when it hydrates. */
export const NODE_WIDTH = 17;
export const NODE_HEIGHT = 76;
export const STAGE_HEIGHT = 470;
/** Left edge of a column, in percent of the stage. */
export const columnLeft = (column: number) => column * (NODE_WIDTH + (100 - 4 * NODE_WIDTH) / 3);
