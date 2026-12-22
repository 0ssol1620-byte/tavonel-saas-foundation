import type { ReactNode } from "react";
import s from "./diagram.module.css";

/**
 * The frame the route diagrams share. A diagram is drawn twice from the same data, once wide and once
 * tall, because one drawing cannot hold 16px text on a 390px screen and a 1100px column at the same
 * time. CSS shows one of the two; the one that is hidden leaves the accessibility tree, so a reader
 * hears the label once. Colours are the V34 tokens through `diagram.module.css`; nothing here moves.
 */
export type DiagramView = { width: number; height: number; children: ReactNode };

export function Diagram({ label, wide, narrow }: { label: string; wide: DiagramView; narrow: DiagramView }) {
  return (
    <>
      <svg className={`${s.ground} ${s.wide}`} viewBox={`0 0 ${wide.width} ${wide.height}`} role="img" aria-label={label} xmlns="http://www.w3.org/2000/svg">
        {wide.children}
      </svg>
      <svg className={`${s.ground} ${s.narrow}`} viewBox={`0 0 ${narrow.width} ${narrow.height}`} role="img" aria-label={label} xmlns="http://www.w3.org/2000/svg">
        {narrow.children}
      </svg>
    </>
  );
}

/** Break a label on word boundaries so that no line is longer than `max` characters. */
export function wrap(text: string, max: number): string[] {
  const lines: string[] = [];
  for (const word of text.split(/\s+/)) {
    const last = lines.at(-1);
    if (last !== undefined && last.length + 1 + word.length <= max) lines[lines.length - 1] = `${last} ${word}`;
    else lines.push(word);
  }
  return lines;
}

/** A text block that starts at (x, y) and steps down `step` units per line. */
export function Lines({ x, y, step, lines, className, anchor }: {
  x: number;
  y: number;
  step: number;
  lines: readonly string[];
  className: string;
  anchor?: "start" | "middle";
}) {
  return (
    <text className={className} x={x} y={y} textAnchor={anchor}>
      {lines.map((line, index) => (
        <tspan key={line} x={x} dy={index === 0 ? 0 : step}>{line}</tspan>
      ))}
    </text>
  );
}

/** A straight arrow from (x1, y1) to (x2, y2), with a head at the end, for horizontal or vertical runs. */
export function Arrow({ x1, y1, x2, y2 }: { x1: number; y1: number; x2: number; y2: number }) {
  const horizontal = y1 === y2;
  const sign = horizontal ? Math.sign(x2 - x1) : Math.sign(y2 - y1);
  const head = horizontal
    ? `M${x2 - sign * 9} ${y2 - 7}L${x2} ${y2}L${x2 - sign * 9} ${y2 + 7}`
    : `M${x2 - 7} ${y2 - sign * 9}L${x2} ${y2}L${x2 + 7} ${y2 - sign * 9}`;
  return <path className={s.arrow} d={`M${x1} ${y1}L${x2} ${y2}${head}`} />;
}
