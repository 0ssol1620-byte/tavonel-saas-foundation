import { applyFocus, buildMesh, cameraMatrix, depthLight, depthScale, edgeFlows, EDGE_FLOATS, EDGE_FOCUS, glowAlpha, GLOW_SPREAD, KIND_COLORS, NODE_FLOATS, projectPoint, stageUnit, WORLD_GROUND, WORLD_KINDS } from "@/lib/v34/world-geometry";
import type { Camera, WorldKind, WorldLayout, WorldMesh } from "@/lib/v34/world-geometry";
import { WORLD_BUDGET } from "@/lib/v34/world-budget";
import type { WorldRenderer } from "./renderer-types";

/*
  Canvas2D renderer: the same mesh and the same matrix as WebGL. The compatible graphics mode for devices
  without WebGL, and where the island lands after a lost GL context. Each kind is drawn from one cached glow sprite
  with additive blending, so a frame is one drawImage per record and per source sub-particle and never builds a
  gradient. The 1,500-point backdrop is left out on purpose: that would be 1,500 more drawImage calls a frame on the
  devices least able to afford them. Edges stay hairlines here, and the flowing 8 % each carry one short bright dash.
*/

const SPRITE = 64;
const smooth = (t: number) => t * t * (3 - 2 * t);

/** Alpha 1 at the centre, a smoothstep falloff to 0 at the edge, the core warmed toward white: the WebGL fragment shader's glow. */
function glowSprite(hex: string): HTMLCanvasElement {
  const c = document.createElement("canvas");
  c.width = c.height = SPRITE;
  const g = c.getContext("2d")!;
  const rgb = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  const gradient = g.createRadialGradient(SPRITE / 2, SPRITE / 2, 0, SPRITE / 2, SPRITE / 2, SPRITE / 2);
  for (const t of [0, 0.11, 0.22, 0.36, 0.5, 0.75, 1]) {
    const white = 0.35 * (1 - smooth(Math.min(1, t / 0.22)));
    gradient.addColorStop(t, `rgba(${rgb.map((v) => Math.round(v + (247 - v) * white)).join(",")},${glowAlpha(t)})`);
  }
  g.fillStyle = gradient;
  g.fillRect(0, 0, SPRITE, SPRITE);
  return c;
}

type Buckets = Map<string, number[]>;

const rgba = (arr: Float32Array, i: number, a = arr[i + 6]!) => `rgba(${Math.round(arr[i + 3]! * 255)},${Math.round(arr[i + 4]! * 255)},${Math.round(arr[i + 5]! * 255)},${a})`;

/** Line vertices grouped by colour, so each colour is one path and one stroke call rather than one per segment. */
function bucket(arr: Float32Array): Buckets {
  const out: Buckets = new Map();
  for (let i = 0; i < arr.length; i += NODE_FLOATS * 2) {
    const key = rgba(arr, i);
    const list = out.get(key);
    if (list) list.push(i);
    else out.set(key, [i]);
  }
  return out;
}

const lit = (bit: number, on: number) => (on === 0 || bit ? 1 : WORLD_BUDGET.focus.dim);

/** Throws when the canvas cannot give a 2D context (the island then keeps the static image). */
export function createCanvas2dRenderer(canvas: HTMLCanvasElement): WorldRenderer {
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas 2D unavailable");
  const sprites = WORLD_KINDS.map((kind: WorldKind) => glowSprite(KIND_COLORS[kind]));
  let layout: WorldLayout | null = null;
  let mesh: WorldMesh | null = null;
  let planes: Buckets = new Map();
  let edges: Buckets = new Map();
  let focus: string | null = null;
  let previous: string | null = null;
  let dprCap = 2;
  let disposed = false;

  const stroke = (groups: Buckets, ends: (i: number) => [number[], number[]], m: Float32Array, width: number, height: number, lineWidth: number) => {
    ctx.lineWidth = lineWidth;
    for (const [style, offsets] of groups) {
      ctx.strokeStyle = style;
      ctx.beginPath();
      for (const i of offsets) {
        const [from, to] = ends(i);
        const a = projectPoint(m, from[0]!, from[1]!, from[2]!, width, height);
        const b = projectPoint(m, to[0]!, to[1]!, to[2]!, width, height);
        if (!a || !b) continue;
        ctx.moveTo(a[0], a[1]);
        ctx.lineTo(b[0], b[1]);
      }
      ctx.stroke();
    }
  };

  return {
    kind: "canvas2d",
    setScene(next: WorldLayout, to: string | null, from: string | null = null) {
      layout = next;
      mesh = buildMesh(next);
      applyFocus(mesh, next, to, from);
      focus = to;
      previous = from;
      planes = bucket(mesh.planes);
      // Edges change colour with the focus at once (the records ease): an edge on the focus is the amber one, the rest sink.
      edges = new Map();
      next.edges.forEach((edge, i) => {
        const base = i * 4 * EDGE_FLOATS + 6;
        const touches = focus !== null && (edge.a === focus || edge.b === focus);
        const [r, g, b, a] = touches ? EDGE_FOCUS : (mesh!.edges.slice(base, base + 4) as unknown as number[]);
        const key = `rgba(${Math.round(r! * 255)},${Math.round(g! * 255)},${Math.round(b! * 255)},${touches || !focus ? a : a * WORLD_BUDGET.focus.dim})`;
        const list = edges.get(key);
        if (list) list.push(i);
        else edges.set(key, [i]);
      });
    },
    setDprCap(cap: number) {
      dprCap = cap;
    },
    draw(camera: Camera, time = 0, ease = 1) {
      if (disposed || !mesh || !layout) return;
      const rect = canvas.getBoundingClientRect();
      if (rect.width < 4 || rect.height < 4) return;
      const dpr = Math.min(window.devicePixelRatio || 1, dprCap);
      const w = Math.round(rect.width * dpr);
      const h = Math.round(rect.height * dpr);
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.fillStyle = WORLD_GROUND;
      ctx.fillRect(0, 0, rect.width, rect.height);
      const m = cameraMatrix(camera, rect.width / rect.height);
      const lay = layout;
      stroke(planes, (i) => [[mesh!.planes[i]!, mesh!.planes[i + 1]!, mesh!.planes[i + 2]!], [mesh!.planes[i + NODE_FLOATS]!, mesh!.planes[i + NODE_FLOATS + 1]!, mesh!.planes[i + NODE_FLOATS + 2]!]], m, rect.width, rect.height, 0.8);
      const at = (i: number) => lay.nodes[lay.edges[i]!.ia]!;
      const to = (i: number) => lay.nodes[lay.edges[i]!.ib]!;
      stroke(edges, (i) => [[at(i).x, at(i).y, at(i).z], [to(i).x, to(i).y, to(i).z]], m, rect.width, rect.height, 0.65);

      // The flowing edges: one short bright dash behind a head that travels low layer to high at the edge's own speed.
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = "rgba(255,244,230,0.6)";
      ctx.beginPath();
      edgeFlows(lay).forEach((flow, i) => {
        if (!flow) return;
        const [from, end] = flow.flip ? [to(i), at(i)] : [at(i), to(i)];
        const a = projectPoint(m, from.x, from.y, from.z, rect.width, rect.height);
        const b = projectPoint(m, end.x, end.y, end.z, rect.width, rect.height);
        if (!a || !b) return;
        const head = (time * flow.speed + flow.phase) % 1;
        const tail = Math.max(0, head - 0.18);
        ctx.moveTo(a[0] + (b[0] - a[0]) * tail, a[1] + (b[1] - a[1]) * tail);
        ctx.lineTo(a[0] + (b[0] - a[0]) * head, a[1] + (b[1] - a[1]) * head);
      });
      ctx.stroke();

      // Glows add, so the records need no depth sort. Records first, then each source's sub-particles; never the backdrop.
      const arr = mesh.nodes;
      ctx.globalCompositeOperation = "lighter";
      const unit = stageUnit(rect.width);
      const act = [focus ? 1 : 0, previous ? 1 : 0] as const;
      const drawn = mesh.records + mesh.particles;
      let ringAt: [number, number, number] | null = null;
      for (let n = 0; n < drawn; n++) {
        const i = n * NODE_FLOATS;
        const p = projectPoint(m, arr[i]!, arr[i + 1]!, arr[i + 2]!, rect.width, rect.height);
        if (!p) continue;
        const bits = mesh.nodeFocus[n]!;
        const breath = arr[i + 8]! < 0 ? 0 : Math.sin(time * 1.5708 + arr[i + 8]! * 6.2832);
        const size = arr[i + 7]! * (1 + 0.12 * breath);
        const s = depthScale(p[3]) * unit;
        const d = size * GLOW_SPREAD * 2 * s;
        const was = lit(bits & 2, act[1]);
        ctx.globalAlpha = Math.min(1, arr[i + 6]! * (was + (lit(bits & 1, act[0]) - was) * ease) * (1 + 0.2 * breath)) * depthLight(p[3]);
        ctx.drawImage(sprites[n < mesh.records ? lay.nodes[n]!.layer - 1 : 0]!, p[0] - d / 2, p[1] - d / 2, d, d);
        if (focus && n < mesh.records && lay.nodes[n]!.id === focus) ringAt = [p[0], p[1], size * unit * depthScale(p[3]) * 1.9];
      }
      ctx.globalCompositeOperation = "source-over";
      if (ringAt) {
        ctx.globalAlpha = 0.02 + 0.98 * ease;
        ctx.lineWidth = WORLD_BUDGET.focus.ringWidthPx;
        ctx.strokeStyle = "#f5f7eb";
        ctx.beginPath();
        ctx.arc(ringAt[0], ringAt[1], ringAt[2], 0, Math.PI * 2);
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
    },
    stats() {
      return { nodes: mesh ? mesh.records : 0, edges: layout ? layout.edges.length : 0 };
    },
    dispose() {
      disposed = true;
      mesh = null;
      layout = null;
      planes = new Map();
      edges = new Map();
    },
  };
}
