import { depthLight, depthScale, glowAlpha, GLYPH, glyphSize, glyphUnit, GLOW_SPREAD } from "@/lib/v34/world-sprite";
import { buildMesh, cameraMatrix, KIND_COLORS, projectPoint, stageUnit, VERTEX_FLOATS, WORLD_GROUND, WORLD_KINDS } from "@/lib/v34/world-geometry";
import type { Camera, WorldKind, WorldLayout, WorldMesh } from "@/lib/v34/world-geometry";
import type { WorldRenderer } from "./renderer-types";

/*
  Canvas2D renderer: the same mesh and the same matrix as WebGL. The compatible graphics mode for devices
  without WebGL, and where the island lands after a lost GL context. Each kind is drawn from one cached sprite
  (a glow, or the page glyph for a source) with additive blending, so a frame is 567 drawImage calls and never
  builds a gradient.
*/

const SPRITE = 64;
const GLYPH_SCALE = 4;
const smooth = (t: number) => t * t * (3 - 2 * t);

function sprite(width: number, height: number): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const c = document.createElement("canvas");
  c.width = width;
  c.height = height;
  return [c, c.getContext("2d")!];
}

/** Alpha 1 at the centre, a smoothstep falloff to 0 at the edge, the core warmed toward white: the WebGL fragment shader's glow. */
function glowSprite(hex: string): HTMLCanvasElement {
  const [c, g] = sprite(SPRITE, SPRITE);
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

/** The source page at 8 nominal px, drawn at GLYPH_SCALE times its size: a rounded page, a folded corner, two text lines. */
function pageSprite(hex: string): HTMLCanvasElement {
  const { w, h } = glyphSize(8);
  const [c, g] = sprite(Math.ceil(w * GLYPH_SCALE), Math.ceil(h * GLYPH_SCALE));
  g.scale(GLYPH_SCALE, GLYPH_SCALE);
  g.fillStyle = hex;
  g.beginPath();
  g.roundRect(0, 0, w, h, 1.2);
  g.fill();
  const f = h * GLYPH.fold;
  g.globalCompositeOperation = "destination-out";
  g.fill(new Path2D(`M${w - f},0h${f}v${f}z`));
  g.globalAlpha = 0.6;
  g.lineWidth = 0.7;
  g.stroke(new Path2D(GLYPH.lines.map((t) => `M${GLYPH.inset},${t * h}H${w - GLYPH.inset}`).join("")));
  g.globalCompositeOperation = "source-over";
  g.globalAlpha = 0.5;
  g.fill(new Path2D(`M${w - f},0v${f}h${f}z`));
  return c;
}

type Buckets = Map<string, number[]>;

const rgba = (arr: Float32Array, i: number) =>
  `rgba(${Math.round(arr[i + 3]! * 255)},${Math.round(arr[i + 4]! * 255)},${Math.round(arr[i + 5]! * 255)},${arr[i + 6]})`;

/** Line vertices grouped by colour, so each colour is one path and one stroke call rather than one per segment. */
function bucket(arr: Float32Array): Buckets {
  const out: Buckets = new Map();
  for (let i = 0; i < arr.length; i += VERTEX_FLOATS * 2) {
    const key = rgba(arr, i);
    const list = out.get(key);
    if (list) list.push(i);
    else out.set(key, [i]);
  }
  return out;
}

/** Throws when the canvas cannot give a 2D context (the island then keeps the static image). */
export function createCanvas2dRenderer(canvas: HTMLCanvasElement): WorldRenderer {
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas 2D unavailable");
  const sprites = WORLD_KINDS.map((kind: WorldKind) => (kind === "Source" ? pageSprite(KIND_COLORS[kind]) : glowSprite(KIND_COLORS[kind])));
  let nodeSprites: HTMLCanvasElement[] = [];
  let dprCap = 2;
  let mesh: WorldMesh | null = null;
  let planes: Buckets = new Map();
  let edges: Buckets = new Map();
  let disposed = false;

  const stroke = (arr: Float32Array, groups: Buckets, m: Float32Array, width: number, height: number, lineWidth: number) => {
    ctx.lineWidth = lineWidth;
    for (const [style, offsets] of groups) {
      ctx.strokeStyle = style;
      ctx.beginPath();
      for (const i of offsets) {
        const a = projectPoint(m, arr[i]!, arr[i + 1]!, arr[i + 2]!, width, height);
        const b = projectPoint(m, arr[i + VERTEX_FLOATS]!, arr[i + VERTEX_FLOATS + 1]!, arr[i + VERTEX_FLOATS + 2]!, width, height);
        if (!a || !b) continue;
        ctx.moveTo(a[0], a[1]);
        ctx.lineTo(b[0], b[1]);
      }
      ctx.stroke();
    }
  };

  return {
    kind: "canvas2d",
    setScene(layout: WorldLayout, focus: string | null) {
      mesh = buildMesh(layout, focus);
      nodeSprites = layout.nodes.map((n) => sprites[n.layer - 1]!);
      planes = bucket(mesh.planes);
      edges = bucket(mesh.edges);
    },
    setDprCap(cap: number) {
      dprCap = cap;
    },
    draw(camera: Camera) {
      if (disposed || !mesh) return;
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
      stroke(mesh.planes, planes, m, rect.width, rect.height, 0.8);
      stroke(mesh.edges, edges, m, rect.width, rect.height, 0.65);

      // Glows add, so the records need no depth sort. Each record's sprite is its kind's.
      const arr = mesh.nodes;
      ctx.globalCompositeOperation = "lighter";
      const unit = stageUnit(rect.width);
      for (let i = 0; i < arr.length; i += VERTEX_FLOATS) {
        const p = projectPoint(m, arr[i]!, arr[i + 1]!, arr[i + 2]!, rect.width, rect.height);
        if (!p) continue;
        const size = arr[i + 7]!;
        const s = depthScale(p[3]) * (size < 0 ? glyphUnit(unit) : unit);
        const { w, h } = size < 0 ? glyphSize(-size) : { w: size * GLOW_SPREAD * 2, h: size * GLOW_SPREAD * 2 };
        ctx.globalAlpha = arr[i + 6]! * depthLight(p[3]);
        ctx.drawImage(nodeSprites[i / VERTEX_FLOATS]!, p[0] - (w * s) / 2, p[1] - (h * s) / 2, w * s, h * s);
      }
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = "source-over";
    },
    stats() {
      return { nodes: mesh ? mesh.nodes.length / VERTEX_FLOATS : 0, edges: mesh ? mesh.edges.length / (2 * VERTEX_FLOATS) : 0 };
    },
    dispose() {
      disposed = true;
      mesh = null;
      planes = new Map();
      edges = new Map();
    },
  };
}
