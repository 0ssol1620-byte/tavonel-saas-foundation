"use client";

import Link from "next/link";
import type { Route } from "next";
import { useId, useState, type CSSProperties } from "react";
import {
  columnLeft, lineage, NODE_HEIGHT, NODE_WIDTH, STAGE_HEIGHT,
  type GraphEdge, type GraphNode, type NodeKind, type OntologyGraphData,
} from "./lineage";
import s from "./ontology-graph.module.css";

/** Relations the wide inspector holds at its fixed height, so a click there moves nothing below it. */
const TRAIL_ROOM = 6;

/**
 * A left-to-right lineage drawing of typed nodes and named relations. Hover or keyboard focus previews a
 * node's strands; a click (or Enter/Space, these are buttons) keeps it and fills the inspector. Under the
 * wide breakpoint the columns stack and the drawn lines give way to the relation names on each tier.
 * Server-rendered with the initial node selected, so it reads without script.
 */
export function OntologyGraph({ graph }: { graph: OntologyGraphData }) {
  const [selected, setSelected] = useState(graph.initial);
  const [preview, setPreview] = useState<string | null>(null);
  const [filter, setFilter] = useState<NodeKind | null>(null);
  const inspectorId = useId();

  const byId = new Map(graph.nodes.map((node) => [node.id, node]));
  const node = (id: string) => byId.get(id)!;
  const columnOf = (n: GraphNode) => graph.tiers.findIndex((tier) => tier.kind === n.kind);

  const focused = node(preview ?? selected);
  const focus = lineage(graph.edges, focused.id);
  // A legend pill shows one type on its own; pointing at a node takes over until the pointer leaves.
  const filtering = filter !== null && preview === null;
  const nodeLit = (n: GraphNode) => (filtering ? n.kind === filter : focus.nodes.has(n.id));
  const edgeLit = (e: GraphEdge) => !filtering && focus.edges.has(e);

  /** The line and its label's place, left column to right; two nodes of one column join top to bottom. */
  const shape = (edge: GraphEdge) => {
    const [a, b] = [node(edge.from), node(edge.to)].sort((x, y) => columnOf(x) - columnOf(y) || x.y - y.y) as [GraphNode, GraphNode];
    if (columnOf(a) === columnOf(b)) {
      const x = columnLeft(columnOf(a)) + NODE_WIDTH / 2;
      const [top, bottom] = [a.y + NODE_HEIGHT / 2, b.y - NODE_HEIGHT / 2];
      return { d: `M ${x * 10} ${top} L ${x * 10} ${bottom}`, left: x, top: (top + bottom) / 2 };
    }
    const [x1, x2] = [columnLeft(columnOf(a)) + NODE_WIDTH, columnLeft(columnOf(b))];
    const mid = (x1 + x2) / 2;
    return { d: `M ${x1 * 10} ${a.y} C ${mid * 10} ${a.y}, ${mid * 10} ${b.y}, ${x2 * 10} ${b.y}`, left: mid, top: (a.y + b.y) / 2 };
  };

  // Lit lines are drawn last, so a dim one never crosses over them.
  const edges = [...graph.edges].sort((a, b) => Number(edgeLit(a)) - Number(edgeLit(b)));
  const titleOf = (n: GraphNode) => (n.figure ? <span data-filing-figure="">{n.title}</span> : n.title);
  const picked = node(selected);
  // A shared node sits on most of the graph: past the inspector's room it lists only its own relations.
  const strands = graph.edges.filter((e) => lineage(graph.edges, selected).edges.has(e));
  const shared = strands.length > TRAIL_ROOM;
  const trail = shared ? strands.filter((e) => e.from === selected || e.to === selected) : strands;

  return (
    <div className={s.graph} data-ontology="" data-focus={filtering ? undefined : focused.tone}>
      <div className={s.toolbar}>
        <p className={s.toolbarLabel}>Object types</p>
        <div className={s.legend} role="group" aria-label="Filter by node type">
          {graph.tiers.map((tier) => (
            <button
              key={tier.kind}
              type="button"
              className={s.pill}
              aria-pressed={filter === tier.kind}
              onClick={() => setFilter(filter === tier.kind ? null : tier.kind)}
            >
              <span className={s.glyph} data-kind={tier.kind} aria-hidden="true" />
              {tier.legend} ({graph.nodes.filter((n) => n.kind === tier.kind).length})
            </button>
          ))}
        </div>
      </div>

      <div className={s.canvas}>
        <div className={s.stage} style={{ "--v34-stage": `${STAGE_HEIGHT}px` } as CSSProperties}>
          <svg className={s.edges} viewBox={`0 0 1000 ${STAGE_HEIGHT}`} preserveAspectRatio="none" aria-hidden="true" focusable="false">
            {edges.map((edge) => (
              <path key={`${edge.from} ${edge.to}`} className={s.edge} d={shape(edge).d} data-thread={edge.thread} data-lit={edgeLit(edge)} />
            ))}
          </svg>
          {edges.map((edge) => {
            const at = shape(edge);
            return (
              <span key={`${edge.from} ${edge.to}`} className={s.edgeLabel} style={{ left: `${at.left}%`, top: at.top }} data-thread={edge.thread} data-lit={edgeLit(edge)} aria-hidden="true">
                {edge.label}
              </span>
            );
          })}
          {graph.tiers.map((tier, column) => {
            // The relation names that arrive in this tier: what the drawn lines say, for the stacked layout.
            const arriving = [...new Set(graph.edges.filter((e) => Math.max(columnOf(node(e.from)), columnOf(node(e.to))) === column).map((e) => e.label))];
            return (
              <div key={tier.kind} className={s.tier}>
                <h3 className={s.tierTitle} style={{ left: `${columnLeft(column)}%` }}>
                  {String(column + 1).padStart(2, "0")} {tier.title}
                  {arriving.length ? <span className={s.tierVia}>{arriving.join(" · ")}</span> : null}
                </h3>
                <ul className={s.nodes}>
                  {graph.nodes.filter((n) => n.kind === tier.kind).map((n) => (
                    <li key={n.id} className={s.slot} style={{ left: `${columnLeft(column)}%`, top: n.y - NODE_HEIGHT / 2 }}>
                      <button
                        type="button"
                        className={s.node}
                        data-node={n.id}
                        data-tone={n.tone}
                        data-outcome={n.kind === "outcome" ? n.tone : undefined}
                        data-lit={nodeLit(n)}
                        data-in={column > 0 ? "" : undefined}
                        data-out={column < graph.tiers.length - 1 ? "" : undefined}
                        aria-pressed={n.id === selected}
                        aria-controls={inspectorId}
                        aria-label={`${n.type}: ${n.title}. ${n.meta}`}
                        onClick={() => { setSelected(n.id); setFilter(null); setPreview(null); }}
                        onPointerEnter={(event) => { if (event.pointerType !== "touch") setPreview(n.id); }}
                        onPointerLeave={() => setPreview(null)}
                        onFocus={(event) => { if (event.currentTarget.matches(":focus-visible")) setPreview(n.id); }}
                        onBlur={() => setPreview(null)}
                      >
                        <span className={s.type}><span className={s.glyph} data-kind={n.kind} aria-hidden="true" />{n.type}</span>
                        <span className={s.title}>{titleOf(n)}</span>
                        <span className={s.meta}>{n.meta}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            );
          })}
        </div>
      </div>

      <div id={inspectorId} className={s.inspector} role="region" aria-label="Inspector" data-inspector="" data-tone={picked.tone}>
        <div className={s.identity} aria-live="polite">
          <p className={s.inspectorType}>{picked.type}</p>
          <p className={s.inspectorTitle}>{titleOf(picked)}</p>
          <p className={s.status}>{picked.status}</p>
          <p className={s.links}>
            {picked.source ? <a className={s.link} href={picked.source.href}>{picked.source.label}</a> : null}
            {graph.links.map((link) => <Link key={link.href} className={s.link} href={link.href as Route} prefetch={false}>{link.label}</Link>)}
          </p>
        </div>
        <dl className={s.facts}>
          {picked.facts.map(([term, value]) => (
            <div key={term} className={s.fact}>
              <dt className={s.term}>{term}</dt>
              <dd className={s.value}>{value}</dd>
            </div>
          ))}
        </dl>
        <div className={s.trailBlock}>
          <p className={s.trailTitle}>{shared ? "Direct relations" : "Relation trail"}</p>
          <ol className={s.trail}>
            {trail.map((edge) => (
              <li key={`${edge.from} ${edge.to}`} className={s.hop}>
                {titleOf(node(edge.from))} <span className={s.relation} data-thread={edge.thread}>{edge.label} →</span> {titleOf(node(edge.to))}
              </li>
            ))}
          </ol>
        </div>
      </div>
    </div>
  );
}
