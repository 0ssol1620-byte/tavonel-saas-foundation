import { byCodeUnit, edgeIsTeal, EDGE_RUST, EDGE_TEAL, KIND_COLORS, KIND_RGB, layoutWorld, projectStatic, STATIC_VIEW, UNIT_WIDTH, WORLD_GROUND, WORLD_KINDS, worldAltText } from "./world-geometry";
import type { WorldCorpus, WorldKind } from "./world-geometry";
import { depthLight, depthScale, f1, GLOW_SPREAD, glowAlpha, glyphDetail, glyphSize, glyphUnit, smoothstep } from "./world-sprite";

/* The static SVG: the pre-hydration image and last fallback. Server only (the /v34/world-layers.svg route). */

const escapeXml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[c]!);
const round2 = (n: number) => (Math.round(n * 100) / 100).toString();
const hex = (c: readonly number[]) => "#" + c.slice(0, 3).map((v) => Math.round(v * 255).toString(16).padStart(2, "0")).join("");

/** A glow's radial gradient: alpha 1 at the centre, a smoothstep falloff to 0 at the halo's edge, the core warmed toward white. */
function glowGradient(kind: WorldKind): string {
  const c = KIND_RGB[kind];
  const stops = [0, 0.22, 0.5, 0.75, 1].map((t) => {
    const white = 0.35 * (1 - smoothstep(0, 0.22, t));
    return `<stop offset="${t}" stop-color="${hex(c.map((v) => v + (0.97 - v) * white))}" stop-opacity="${f1(glowAlpha(t))}"/>`;
  });
  return `<radialGradient id="g${kind[0]}">${stops.join("")}</radialGradient>`;
}

/** The pre-hydration image and last fallback: Layers mode at the default camera, every record and relationship. */
export function renderStaticSvg(corpus: WorldCorpus, options: { idsSha?: string } = {}): string {
  const layout = layoutWorld(corpus, "layers");
  const view = projectStatic(layout);
  const desc = worldAltText(corpus);
  const teal: string[] = [];
  const rust: string[] = [];
  for (const e of view.edges) {
    const line = `<line x1="${f1(e.x1)}" y1="${f1(e.y1)}" x2="${f1(e.x2)}" y2="${f1(e.y2)}" data-a="${escapeXml(e.a)}" data-b="${escapeXml(e.b)}"/>`;
    (edgeIsTeal(e.relation) ? teal : rust).push(line);
  }
  // Glows add, so their order does not matter; sorted for a stable file.
  const glows = new Map<WorldKind, string[]>();
  const pages: string[] = [];
  const cuts: string[] = [];
  const flaps: string[] = [];
  const lines: string[] = [];
  for (const n of [...view.nodes].sort((p, q) => q.depth - p.depth || byCodeUnit(p.id, q.id))) {
    const unit = STATIC_VIEW.width / UNIT_WIDTH; // the image is 900 units wide where the live stage is 760 px
    const s = depthScale(n.w);
    const light = depthLight(n.w);
    const tone = light < 0.995 ? ` opacity="${Math.round(light * 100) / 100}"` : "";
    if (n.kind === "Source") {
      // The rectangle is centred on the record's rounded centre, which is where its relationships' lines end.
      const g = glyphSize(n.r);
      const [cx, cy, w, h] = [n.x, n.y, g.w * s * glyphUnit(unit), g.h * s * glyphUnit(unit)].map((v) => Number(f1(v)));
      const d = glyphDetail(cx!, cy!, w!, h!);
      pages.push(`<rect x="${round2(cx! - w! / 2)}" y="${round2(cy! - h! / 2)}" width="${w}" height="${h}" rx="${f1(1.2 * s * glyphUnit(unit))}"${tone} data-id="${escapeXml(n.id)}" data-kind="Source"/>`);
      cuts.push(d.cut);
      flaps.push(d.flap);
      lines.push(d.lines);
    } else {
      const list = glows.get(n.kind) ?? [];
      list.push(`<circle cx="${f1(n.x)}" cy="${f1(n.y)}" r="${f1(n.r * GLOW_SPREAD * s * unit)}"${tone} data-id="${escapeXml(n.id)}" data-kind="${n.kind}"/>`);
      glows.set(n.kind, list);
    }
  }
  const glowKinds = WORLD_KINDS.filter((k) => k !== "Source");
  const planes = view.planes.map((p) => `<polygon points="${p.points.map((q) => `${f1(q[0])},${f1(q[1])}`).join(" ")}" data-layer="${p.layer}"/>`);
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${view.width} ${view.height}" width="${view.width}" height="${view.height}" role="img" aria-labelledby="t d" data-node-count="${view.nodes.length}" data-edge-count="${view.edges.length}"${options.idsSha ? ` data-ids-sha="${options.idsSha}"` : ""}>`,
    `<title id="t">Public reference corpus, rendered as five knowledge layers</title>`,
    `<desc id="d">${escapeXml(desc)}</desc>`,
    `<defs>${glowKinds.map(glowGradient).join("")}</defs>`,
    `<rect width="${view.width}" height="${view.height}" fill="${WORLD_GROUND}"/>`,
    `<g fill="#163b34" fill-opacity=".12" stroke="#477268" stroke-width=".8">${planes.join("")}</g>`,
    `<g stroke="${hex(EDGE_TEAL)}" stroke-opacity="${EDGE_TEAL[3]}" stroke-width=".65">${teal.join("")}</g>`,
    `<g stroke="${hex(EDGE_RUST)}" stroke-opacity="${EDGE_RUST[3]}" stroke-width=".65">${rust.join("")}</g>`,
    ...glowKinds.map((k) => `<g fill="url(#g${k[0]})" style="mix-blend-mode:plus-lighter">${(glows.get(k) ?? []).join("")}</g>`),
    `<g fill="${KIND_COLORS.Source}">${pages.join("")}</g>`,
    `<path fill="${WORLD_GROUND}" d="${cuts.join("")}"/>`,
    `<path fill="${KIND_COLORS.Source}" fill-opacity=".5" d="${flaps.join("")}"/>`,
    `<path fill="none" stroke="${WORLD_GROUND}" stroke-opacity=".6" stroke-width=".7" d="${lines.join("")}"/>`,
    `</svg>`,
  ].join("\n");
}
