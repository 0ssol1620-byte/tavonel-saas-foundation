/*
  World geometry: the one projection the home hero and /world draw, shared by all three renderers
  (WebGL, Canvas2D, the static SVG). Pure functions over the public reference corpus.

  Ported from the target's World29 renderer (site.js, "TAVONEL V29") and kept numerically
  identical where it matters: the FNV-1a placement, the layer planes, the model-view-projection
  matrix and the 15 px picking radius. Nothing here is inferred. A position is a function of a
  record's id and kind, and the only lines are the corpus's own edges.

  The only import is the budget (pure numbers), and the TypeScript is erasable (no enums, namespaces or
  parameter properties), so a Node type-stripping run can load these two files directly.
*/

import type { Stage } from "@/components/v34/world/renderer-types";
import { WORLD_BUDGET } from "./world-budget";

export type WorldKind = "Source" | "Entity" | "Concept" | "Claim" | "Change";
export type WorldMode = "layers" | "world";

/** Layer order: layer 1..5 is the index in this list plus one. */
export const WORLD_KINDS: readonly WorldKind[] = ["Source", "Entity", "Concept", "Claim", "Change"];

export const KIND_PLURAL: Readonly<Record<WorldKind, string>> = {
  Source: "sources",
  Entity: "entities",
  Concept: "concepts",
  Claim: "claims",
  Change: "changes",
};

/**
  Legend colours; each is at least 9:1 on the instrument ground. A claim is neutral amber, never the brand
  green: the public corpus carries no verified status (current 557, changed 9, uncertain 1), so a colour must
  not read as a verification the data does not have.
*/
export const KIND_COLORS: Readonly<Record<WorldKind, string>> = {
  Source: "#66c2eb",
  Entity: "#b9a8ee",
  Concept: "#4dd6ba",
  Claim: "#e9c46a",
  Change: "#f6a14c",
};

export const WORLD_GROUND = "#07100e";

const KIND_RGB: Readonly<Record<WorldKind, readonly [number, number, number]>> = {
  Source: [0.4, 0.76, 0.91],
  Entity: [0.73, 0.66, 0.94],
  Concept: [0.3, 0.84, 0.73],
  Claim: [0.914, 0.769, 0.416],
  Change: [0.97, 0.63, 0.3],
};


/** Every other record is a glow with a CSS-pixel radius from 2.0 (a leaf) to 7.5 (the busiest record), by relationship count. */
export function nodeRadius(degree: number, maxDegree: number): number {
  return 2 + 5.5 * Math.sqrt(maxDegree > 0 ? degree / maxDegree : 0);
}

/** The halo's radius is this many times the node's radius. */
export const GLOW_SPREAD = 1.6;

/** The stage width at which a node's radius is exactly its CSS-pixel value (the home hero's stage at 1440 px). */
const UNIT_WIDTH = 760;

/** Nodes scale with the stage so a phone-sized stage is not packed solid: 1 at 760 px wide, half at 380 px, a fifth more at 912 px and up. */
export const stageUnit = (width: number): number => Math.min(1.2, Math.max(0.5, width / UNIT_WIDTH));

/** A glow's alpha at `t` (0 at the centre, 1 at the halo's edge): 1 in the middle, a smoothstep falloff, squared so the halo stays faint and a dense layer does not fuse. */
export function glowAlpha(t: number): number {
  const s = Math.min(1, Math.max(0, t));
  return (1 - s * s * (3 - 2 * s)) ** 2;
}

/** A record nearer or farther than the default camera distance grows or shrinks by up to a quarter. */
export const depthScale = (w: number): number => Math.min(1.25, Math.max(0.8, 10.5 / w));

/** Brightness by view depth: full up to 9 units away, half from 14. */
export const depthLight = (w: number): number => Math.min(1, Math.max(0.5, 1 - (w - 9) * 0.1));

/* ---- corpus shape (the byte-exact public JSON) ---- */

export type CorpusNode = {
  id: string;
  label: string;
  kind: string;
  domain: string;
  source: string;
  note: string;
  status: string;
};

export type CorpusEdge = { a: string; b: string; relation: string };

/** `[title, date or revision, url, kind]` */
export type CorpusSource = readonly [string, string, string, string];

export type WorldCorpus = {
  sources: Readonly<Record<string, CorpusSource>>;
  nodes: readonly CorpusNode[];
  edges: readonly CorpusEdge[];
};

/* ---- layout ---- */

export type LayoutNode = {
  id: string;
  kind: WorldKind;
  /** 1..5, Source..Change. */
  layer: number;
  x: number;
  y: number;
  z: number;
  /** Base size: a CSS-pixel radius (a source is one small fixed dot, the centre of its particle constellation). */
  r: number;
  /** The relationships this record is an endpoint of. */
  degree: number;
};

export type LayoutEdge = { a: string; b: string; relation: string; ia: number; ib: number };

export type WorldLayout = {
  mode: WorldMode;
  /** The most relationships any record has, sources included. */
  maxDegree: number;
  nodes: readonly LayoutNode[];
  edges: readonly LayoutEdge[];
};

/** FNV-1a 32-bit over a string, mapped to [0, 1). Same loop as the target. */
export function fnv1a(text: string): number {
  let x = 2166136261;
  for (const c of text) {
    x ^= c.charCodeAt(0);
    x = Math.imul(x, 16777619);
  }
  return (x >>> 0) / 4294967296;
}

const LAYER_X_SPACING = 1.62;
const PLANE_HALF_Y = 1.83;
const PLANE_HALF_Z = 1.69;

function isWorldKind(kind: string): kind is WorldKind {
  return (WORLD_KINDS as readonly string[]).includes(kind);
}

/**
  Deterministic placement seeded by record identity. Throws on a node whose kind is not one of the
  five layers and on an edge whose endpoint is not a node: the corpus is verified before it gets
  here, so a miss is a defect to surface, not a record to drop quietly.
*/
export function layoutWorld(corpus: WorldCorpus, mode: WorldMode = "layers"): WorldLayout {
  const groupSize = new Map<WorldKind, number>();
  for (const node of corpus.nodes) {
    if (!isWorldKind(node.kind)) throw new Error(`world layout: unknown record kind "${node.kind}" on ${node.id}`);
    groupSize.set(node.kind, (groupSize.get(node.kind) ?? 0) + 1);
  }
  const degrees = new Map<string, number>();
  for (const edge of corpus.edges) for (const end of [edge.a, edge.b]) degrees.set(end, (degrees.get(end) ?? 0) + 1);
  let maxDegree = 0;
  let maxSized = 0;
  for (const node of corpus.nodes) {
    const d = degrees.get(node.id) ?? 0;
    maxDegree = Math.max(maxDegree, d);
    // A source is never sized by degree, and the busiest one (371) would flatten every other record to a leaf.
    if (node.kind !== "Source") maxSized = Math.max(maxSized, d);
  }
  const seen = new Map<WorldKind, number>();
  const index = new Map<string, number>();
  const nodes: LayoutNode[] = corpus.nodes.map((node, at) => {
    const kind = node.kind as WorldKind;
    const layer = WORLD_KINDS.indexOf(kind);
    const n = groupSize.get(kind) ?? 0;
    const i = seen.get(kind) ?? 0;
    seen.set(kind, i + 1);
    index.set(node.id, at);

    const side = Math.ceil(Math.sqrt(n));
    const jitter = fnv1a(node.id) - 0.5;
    let x = (layer - 2) * LAYER_X_SPACING;
    let y = ((i % side) / Math.max(1, side - 1) - 0.5) * 3.1;
    let z = (Math.floor(i / side) / Math.max(1, Math.ceil(n / side) - 1) - 0.5) * 2.9;
    if (n <= 5) {
      y = (i - (n - 1) / 2) * 0.55;
      z = (fnv1a(node.id + "z") - 0.5) * 1.7;
    }
    if (mode === "world") {
      const a = fnv1a(node.id + "a") * Math.PI * 2;
      const b = Math.acos(2 * fnv1a(node.id + "b") - 1);
      const r = 1.15 + fnv1a(node.id + "r") * 2.15;
      x = Math.sin(b) * Math.cos(a) * r;
      y = Math.cos(b) * r;
      z = Math.sin(b) * Math.sin(a) * r;
    }
    const degree = degrees.get(node.id) ?? 0;
    const r = kind === "Source" ? WORLD_BUDGET.node.sourceRadiusPx : nodeRadius(degree, maxSized);
    return { id: node.id, kind, layer: layer + 1, x: x + jitter * 0.04, y: y + jitter * 0.07, z: z + jitter * 0.07, r, degree };
  });
  if (index.size !== corpus.nodes.length) throw new Error("world layout: duplicate record id");

  const edges: LayoutEdge[] = corpus.edges.map((edge) => {
    const ia = index.get(edge.a);
    const ib = index.get(edge.b);
    if (ia === undefined || ib === undefined) throw new Error(`world layout: relationship ${edge.a} -> ${edge.b} names a record that is not in the corpus`);
    return { a: edge.a, b: edge.b, relation: edge.relation, ia, ib };
  });
  return { mode, maxDegree, nodes, edges };
}

/* ---- camera and projection ---- */

export type Camera = { yaw: number; pitch: number; distance: number };

export const DEFAULT_CAMERA: Readonly<Camera> = { yaw: -0.57, pitch: 0.23, distance: 10.5 };
export const CAMERA_LIMITS = { pitch: 1.1, distanceMin: 6.5, distanceMax: 16, zoomStep: 0.8 } as const;

export const FOV = 0.68;
const NEAR = 0.2;
const FAR = 50;

export function clampCamera(camera: Camera): Camera {
  return {
    yaw: camera.yaw,
    pitch: Math.max(-CAMERA_LIMITS.pitch, Math.min(CAMERA_LIMITS.pitch, camera.pitch)),
    distance: Math.max(CAMERA_LIMITS.distanceMin, Math.min(CAMERA_LIMITS.distanceMax, camera.distance)),
  };
}

function mul(a: Float32Array, b: Float32Array): Float32Array {
  const c = new Float32Array(16);
  for (let col = 0; col < 4; col++) for (let row = 0; row < 4; row++) for (let k = 0; k < 4; k++) c[4 * col + row]! += a[4 * k + row]! * b[4 * col + k]!;
  return c;
}

function perspective(fov: number, aspect: number, near: number, far: number): Float32Array {
  const s = 1 / Math.tan(fov / 2);
  return new Float32Array([s / aspect, 0, 0, 0, 0, s, 0, 0, 0, 0, (far + near) / (near - far), -1, 0, 0, (2 * far * near) / (near - far), 0]);
}

const rotY = (a: number) => new Float32Array([Math.cos(a), 0, -Math.sin(a), 0, 0, 1, 0, 0, Math.sin(a), 0, Math.cos(a), 0, 0, 0, 0, 1]);
const rotX = (a: number) => new Float32Array([1, 0, 0, 0, 0, Math.cos(a), Math.sin(a), 0, 0, -Math.sin(a), Math.cos(a), 0, 0, 0, 0, 1]);
const translation = (x: number, y: number, z: number) => new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1]);

/**
  A stage narrower than the default one widens the field of view so the five layers still fit across it. It is measured
  at the default distance so that zooming keeps working, and at 900 x 620 (or anything wider) it is exactly FOV.
*/
const FIT_HALF_WIDTH = 3.9;
const fovFor = (aspect: number): number => 2 * Math.atan(Math.max(Math.tan(FOV / 2), FIT_HALF_WIDTH / (DEFAULT_CAMERA.distance * aspect)));

/** Column-major MVP: perspective x translate(0,0,-distance) x rotX(pitch) x rotY(yaw). The WebGL shader consumes this matrix as is. */
export function cameraMatrix(camera: Camera, aspect: number): Float32Array {
  return mul(perspective(fovFor(aspect), aspect, NEAR, FAR), mul(translation(0, 0, -camera.distance), mul(rotX(camera.pitch), rotY(camera.yaw))));
}

/* ---- the hero cinematic: one corpus, three acts, then a scale model ---- */

/** Seconds of the timeline on a desktop; a phone plays the same one in 6.4 s (the island stretches its clock). */
export const CINEMATIC_SECONDS = 9.2;
/** The four outer companies' final centres, in world units on the camera-facing plane: the plan's (-27,-7) (26,7) (-13,14) (14,-14) drawn in 8 % so the far one clears the stage edge. The renderer draws its faint links from the same list. */
export const COMPANIES = [[-24.84, -6.44], [23.92, 6.44], [-11.96, 12.88], [12.88, -12.88]] as const;
/**
 * The ring's six bearings (in 15° steps): the plan's hexagon turned 45°, in arrival order, opposite pairs first. A stage is wider than it is tall and a
 * world is wider than it is tall, so at 3.4 s the two copies that fit unclipped and clear of the real world sit on the diagonals.
 */
const RING_BEARINGS = [3, 15, 7, 19, 11, 23]; // in twelfths of a half turn (15°)
/** Each leg of the pull-back: from, to (seconds), and the distance the camera would stand at either end. */
const LEGS = [[2.4, 4, 9, 19], [4, 5.7, 19, 32], [5.7, 8.5, 32, 72]] as const;

const smooth = (x: number) => smoothstep(0, 1, x);

/** Where the camera would have to stand to see the scene at this time: each leg log-eased, so it stops at both ends. */
export function effectiveDistance(t: number, phone = false): number {
  let d = 9;
  for (const [a, b, d0, d1] of LEGS) if (t >= a) d = d0 * Math.pow(d1 / d0, smooth((t - a) / (b - a)));
  // A phone has four times the room, not eight: the same curve in log space, two thirds of the way (72 -> 36).
  return phone ? 9 * Math.pow(d / 9, 2 / 3) : d;
}

/** The cinematic's own camera: a fixed distance and a turn of at most 0.08 rad of yaw and 0.04 of pitch over the whole run. No roll. */
export const cinematicCamera = (t: number): Camera => {
  const p = smooth(t / CINEMATIC_SECONDS);
  return { yaw: -0.3 + 0.08 * p, pitch: 0.12 + 0.04 * p, distance: 9 };
};

const STAGE = { worlds: [] } as Partial<Stage> as Stage;

/**
 * The scene at time `t` (desktop seconds; the phone's clock is stretched by the caller). Fixed bearings, structure not
 * chance: the real world, a ring of six copies, then four outer companies of three. A world only fades in (450 ms), and
 * its own frame (size, orientation, detail) never changes; what moves is the model's spacing. The copies keep their
 * final bearing and recede outward as the scale expands (`spread`, 0.42 at 2.45 s, 1 at 7.45 s), so each new ring of
 * worlds is first met close by and then falls away, instead of waiting off the edge of the stage. `limit` is the quality
 * ladder's cap on how many are drawn. The result is one shared object.
 */
export function stageAt(t: number, phone: boolean, limit: number): Stage {
  // A phone has less room across, so it opens 38 % less.
  const spread = (0.42 + 0.58 * smooth((t - 2.45) / 5)) * (phone ? 0.62 : 1);
  for (let i = 0; i < 19; i++) {
    const w = (STAGE.worlds[i] ??= {} as Stage["worlds"][0]);
    const ring = i > 0 && i < 7;
    const outer = i > 6;
    const c = Math.floor((i - 7) / 3);
    const k = outer ? (i - 7) % 3 : 0;
    const [hx, hy] = COMPANIES[c] ?? [0, 0];
    const turn = ring ? (Math.PI * RING_BEARINGS[i - 1]!) / 12 : (Math.PI * 2 * k) / 3;
    const r = ring ? 8.8 * spread : outer ? 4.2 : 0;
    w.x = hx * spread + r * Math.cos(turn);
    w.y = hy * spread + r * Math.sin(turn);
    w.z = ring ? 0.8 * spread * Math.sin(2 * turn) : 0;
    w.s = outer ? 0.48 : 1;
    w.lod = outer ? 2 : i ? 1 : 0;
    // The first two copies arrive with the second act, the other four with the first leg of the pull-back, the companies after 5.7 s.
    const tau = ring ? (i < 3 ? 2.2 + 0.25 * i : 0.28 * i + 3.06) : 5.75 + 0.45 * c + 0.1 * k;
    w.a = i >= limit ? 0 : i ? (ring ? (i < 3 ? 0.7 : 0.58) : 0.36) * smooth((t - tau) / 0.45) : 1;
  }
  STAGE.scale = 9 / effectiveDistance(t, phone);
  STAGE.build = smooth((t - 0.2) / 1.3);
  STAGE.spread = spread;
  STAGE.links = t >= 5.7;
  return STAGE;
}

/** Screen position (CSS px), normalised depth and view depth `w`, or null when the point is behind the camera. */
export function projectPoint(m: Float32Array, x: number, y: number, z: number, width: number, height: number): [number, number, number, number] | null {
  const w = m[3]! * x + m[7]! * y + m[11]! * z + m[15]!;
  if (!(w > 0)) return null;
  const cx = m[0]! * x + m[4]! * y + m[8]! * z + m[12]!;
  const cy = m[1]! * x + m[5]! * y + m[9]! * z + m[13]!;
  const cz = m[2]! * x + m[6]! * y + m[10]! * z + m[14]!;
  return [(cx / w * 0.5 + 0.5) * width, (0.5 - cy / w * 0.5) * height, cz / w, w];
}

export type ProjectedNode = { index: number; id: string; kind: WorldKind; layer: number; x: number; y: number; depth: number; w: number; r: number };
export type ProjectedEdge = { a: string; b: string; relation: string; x1: number; y1: number; x2: number; y2: number };
export type ProjectedPlane = { layer: number; points: readonly (readonly [number, number])[] };
export type ProjectedWorld = { width: number; height: number; nodes: ProjectedNode[]; edges: ProjectedEdge[]; planes: ProjectedPlane[] };

/** Nodes only: what picking needs, recomputed per pointer-up so a renderer never has to expose its matrix. */
export function projectLayout(layout: WorldLayout, camera: Camera, width: number, height: number): ProjectedNode[] {
  const m = cameraMatrix(camera, width / height);
  const out: ProjectedNode[] = [];
  layout.nodes.forEach((node, index) => {
    const p = projectPoint(m, node.x, node.y, node.z, width, height);
    if (p) out.push({ index, id: node.id, kind: node.kind, layer: node.layer, x: p[0], y: p[1], depth: p[2], w: p[3], r: node.r });
  });
  return out;
}

export const STATIC_VIEW = { width: 900, height: 620 } as const;

/**
  The static frame: the default camera at 900 x 620. The static SVG, the Canvas2D first frame and
  the WebGL starting camera all read from this, so the three modes open on the same picture.
*/
export function projectStatic(layout: WorldLayout, options: { width?: number; height?: number; camera?: Camera } = {}): ProjectedWorld {
  const width = options.width ?? STATIC_VIEW.width;
  const height = options.height ?? STATIC_VIEW.height;
  const camera = options.camera ?? DEFAULT_CAMERA;
  const m = cameraMatrix(camera, width / height);
  const nodes = projectLayout(layout, camera, width, height);
  const edges: ProjectedEdge[] = [];
  for (const edge of layout.edges) {
    const A = layout.nodes[edge.ia]!;
    const B = layout.nodes[edge.ib]!;
    const p = projectPoint(m, A.x, A.y, A.z, width, height);
    const q = projectPoint(m, B.x, B.y, B.z, width, height);
    if (p && q) edges.push({ a: edge.a, b: edge.b, relation: edge.relation, x1: p[0], y1: p[1], x2: q[0], y2: q[1] });
  }
  const planes: ProjectedPlane[] = [];
  if (layout.mode === "layers") {
    for (let l = 0; l < WORLD_KINDS.length; l++) {
      const points: [number, number][] = [];
      for (const [x, y, z] of layerPlaneCorners(l)) {
        const p = projectPoint(m, x, y, z, width, height);
        if (p) points.push([p[0], p[1]]);
      }
      planes.push({ layer: l + 1, points });
    }
  }
  return { width, height, nodes, edges, planes };
}

export const PICK_RADIUS_PX = 15;

/** The nearest projected record within `radiusPx` of (x, y), or null. Ties go to the nearer-to-camera record. */
export function pick(nodes: readonly { id: string; x: number; y: number; depth: number }[], x: number, y: number, radiusPx: number = PICK_RADIUS_PX): string | null {
  let best: string | null = null;
  let bestDistance = Infinity;
  let bestDepth = Infinity;
  for (const node of nodes) {
    const d = Math.hypot(node.x - x, node.y - y);
    if (d > radiusPx) continue;
    if (d < bestDistance || (d === bestDistance && node.depth < bestDepth)) {
      best = node.id;
      bestDistance = d;
      bestDepth = node.depth;
    }
  }
  return best;
}

/* ---- layer planes and the vertex mesh both GPU/2D renderers share ---- */

export function layerPlaneCorners(layer: number): [number, number, number][] {
  const x = (layer - 2) * LAYER_X_SPACING;
  return [
    [x, -PLANE_HALF_Y, -PLANE_HALF_Z],
    [x, PLANE_HALF_Y, -PLANE_HALF_Z],
    [x, PLANE_HALF_Y, PLANE_HALF_Z],
    [x, -PLANE_HALF_Y, PLANE_HALF_Z],
  ];
}

/*
  Vertex layouts. A record, a source sub-particle, a backdrop point and a plane vertex are all one POINTS/LINES vertex:
    node  x y z r g b a size phase   (9 floats; `phase` >= 0 makes the point breathe, -1 does not)
  A relationship is a screen-space quad of four of these (the vertex shader widens it to ~1.5 CSS px, so it survives DPR 3):
    edge  x y z  ox oy oz  r g b a  side t phase speed   (14 floats; o* is the far end, side -1|+1, t 0..1 along the edge)
  What the focus does to a vertex lives in a separate one-float-per-vertex array (`nodeFocus`, `edgeFocus`), so a focus
  change uploads 35 kB instead of 470 kB. It holds two bits: 1 = lit under the current focus, 2 = lit under the previous
  one, which is what lets the shader ease between the two over the focus ease.
*/
export const NODE_FLOATS = 9;
export const EDGE_FLOATS = 14;

export type WorldMesh = {
  /** Records (in layout order), then source sub-particles, then the backdrop field. */
  nodes: Float32Array;
  nodeFocus: Float32Array;
  /** Four vertices per relationship. */
  edges: Float32Array;
  edgeFocus: Float32Array;
  /** Six indices per relationship: two triangles. */
  edgeIndex: Uint16Array;
  /** Two vertices per plane segment (Layers mode only), in the node layout. */
  planes: Float32Array;
  /** How many vertices of `nodes` are records, source sub-particles and backdrop points, in that order. */
  records: number;
  particles: number;
  backdrop: number;
  /** The parent record's index for each source sub-particle. */
  parents: Uint16Array;
};

const EDGE_TEAL = [0.35, 0.77, 0.84, 0.095] as const;
const EDGE_RUST = [0.77, 0.42, 0.31, 0.08] as const;
export const EDGE_FOCUS = [0.98, 0.66, 0.36, 0.94] as const;
const PLANE_RIM = [0.56, 0.78, 0.74, 0.22] as const;
const PLANE_GRID = [0.4, 0.64, 0.61, 0.07] as const;

/** The target varies edge hue by a hash of the relation name. It is decoration and carries no meaning. */
export function edgeIsTeal(relation: string): boolean {
  return fnv1a(relation || "relation") > 0.55;
}

/** The records that stay lit when `focus` is set: the focus and every record it shares a relationship with. */
export function relatedIds(layout: WorldLayout, focus: string | null): Set<string> {
  const related = new Set<string>(focus ? [focus] : []);
  if (focus) for (const edge of layout.edges) if (edge.a === focus || edge.b === focus) related.add(edge.a).add(edge.b);
  return related;
}

/* ---- L2: which relationships carry a travelling pulse ---- */

export type EdgeFlow = { speed: number; phase: number; /** True when the edge's second endpoint is the lower layer, so the pulse starts there. */ flip: boolean };

const flowCache = new WeakMap<WorldLayout, (EdgeFlow | null)[]>();

/**
  The flowing 8 % of relationships, chosen without a random number: every relationship between two different layers is
  scored by a hash of its index, lowered by how far right it ends (an edge that ends on a Concept, Claim or Change wins
  over one that ends on an Entity), and the lowest scores are taken. Direction is the layers' own order, low to high, so a
  visible pulse always travels left to right and ends on the right-most layer it touches. The data stays undirected.
*/
export function edgeFlows(layout: WorldLayout): (EdgeFlow | null)[] {
  const cached = flowCache.get(layout);
  if (cached) return cached;
  const { flowFraction, flowSpeedMin, flowSpeedMax } = WORLD_BUDGET.edge;
  const ranked: { i: number; score: number; flip: boolean }[] = [];
  layout.edges.forEach((edge, i) => {
    const la = layout.nodes[edge.ia]!.layer;
    const lb = layout.nodes[edge.ib]!.layer;
    if (la !== lb) ranked.push({ i, score: fnv1a("flow" + i) - 0.12 * (Math.max(la, lb) - 2), flip: lb < la });
  });
  ranked.sort((p, q) => p.score - q.score || p.i - q.i);
  const out: (EdgeFlow | null)[] = layout.edges.map(() => null);
  for (const { i, flip } of ranked.slice(0, Math.round(flowFraction * layout.edges.length))) {
    out[i] = { speed: flowSpeedMin + (flowSpeedMax - flowSpeedMin) * fnv1a("speed" + i), phase: fnv1a("phase" + i), flip };
  }
  flowCache.set(layout, out);
  return out;
}

/* ---- L3: the stories the focus cycle visits ---- */

export type Stories = { claims: readonly string[]; others: readonly string[] };

const STORY_ENTITIES = 6;

/** Derived from the loaded corpus, never a list of ids: the Claims, then the Changes and the busiest Entities. */
export function buildStories(layout: WorldLayout): Stories {
  const of = (kind: WorldKind) => layout.nodes.filter((n) => n.kind === kind);
  const entities = of("Entity").sort((p, q) => q.degree - p.degree || (p.id < q.id ? -1 : 1)).slice(0, STORY_ENTITIES);
  return { claims: of("Claim").map((n) => n.id), others: [...of("Change"), ...entities].map((n) => n.id) };
}

/** Step n of the cycle: even steps are Claims in turn, odd steps the other stories in turn, so a Claim is never more than one step away. */
export function storyAt(stories: Stories, n: number): string | null {
  const { claims, others } = stories;
  if (claims.length === 0) return others.length ? others[n % others.length]! : null;
  if (others.length === 0) return claims[n % claims.length]!;
  return n % 2 === 0 ? claims[(n / 2) % claims.length]! : others[((n - 1) / 2) % others.length]!;
}

/* ---- the mesh ---- */

const meshCache = new WeakMap<WorldLayout, WorldMesh>();

/**
  Everything the renderers draw, built once per layout. Nothing in it depends on the focus (see `applyFocus`).
  Particles are placed by hashing record ids, never by a random number, so a frozen frame is the same on every load.
*/
export function buildMesh(layout: WorldLayout): WorldMesh {
  const cached = meshCache.get(layout);
  if (cached) return cached;
  const { perSource, backdrop } = WORLD_BUDGET.particles;
  const sources = layout.nodes.flatMap((node, i) => (node.kind === "Source" ? [i] : []));
  const records = layout.nodes.length;
  const particles = sources.length * perSource;
  const nodes = new Float32Array((records + particles + backdrop) * NODE_FLOATS);
  const parents = new Uint16Array(particles);
  const put = (at: number, x: number, y: number, z: number, kind: WorldKind, alpha: number, size: number, phase: number) =>
    nodes.set([x, y, z, ...KIND_RGB[kind], alpha, size, phase], at * NODE_FLOATS);

  layout.nodes.forEach((node, i) => {
    // Claims and Changes breathe (shader-side, ~4 s, a phase of their own); the rest hold still.
    put(i, node.x, node.y, node.z, node.kind, node.kind === "Source" ? 0.85 : 1, node.r, node.layer >= 4 ? fnv1a(node.id + "breath") : -1);
  });
  sources.forEach((index, s) => {
    const node = layout.nodes[index]!;
    for (let k = 0; k < perSource; k++) {
      const h = (axis: string) => fnv1a(node.id + axis + k);
      parents[s * perSource + k] = index;
      put(records + s * perSource + k, node.x + (h("x") - 0.5) * 0.1, node.y + (h("y") - 0.5) * 0.26, node.z + (h("z") - 0.5) * 0.26, "Source", 0.3 + h("a") * 0.4, 0.8 + h("s") * 0.7, -1);
    }
  });
  // The backdrop: the pages behind the records. Seeded from the corpus's own ids, spread through the same five planes.
  for (let k = 0; k < backdrop; k++) {
    const base = layout.nodes[k % records]!.id;
    const h = (axis: string) => fnv1a(base + axis + k);
    const layer = Math.min(4, Math.floor(h("l") * 5));
    let [x, y, z] = [(layer - 2) * LAYER_X_SPACING + (h("x") - 0.5) * 0.12, (h("y") - 0.5) * 2 * PLANE_HALF_Y, (h("z") - 0.5) * 2 * PLANE_HALF_Z];
    if (layout.mode === "world") {
      const a = h("a") * Math.PI * 2;
      const b = Math.acos(2 * h("b") - 1);
      const r = 1.15 + h("r") * 2.15;
      [x, y, z] = [Math.sin(b) * Math.cos(a) * r, Math.cos(b) * r, Math.sin(b) * Math.sin(a) * r];
    }
    put(records + particles + k, x, y, z, WORLD_KINDS[layer]!, 0.1 + h("v") * 0.12, 0.7 + h("s") * 0.5, -1);
  }

  const flows = edgeFlows(layout);
  const edges = new Float32Array(layout.edges.length * 4 * EDGE_FLOATS);
  const edgeIndex = new Uint16Array(layout.edges.length * 6);
  layout.edges.forEach((edge, i) => {
    const flow = flows[i];
    const [P, Q] = flow?.flip ? [layout.nodes[edge.ib]!, layout.nodes[edge.ia]!] : [layout.nodes[edge.ia]!, layout.nodes[edge.ib]!];
    const c = edgeIsTeal(edge.relation) ? EDGE_TEAL : EDGE_RUST;
    const vertex = (v: number, from: LayoutNode, to: LayoutNode, side: number, t: number) =>
      edges.set([from.x, from.y, from.z, to.x, to.y, to.z, c[0], c[1], c[2], c[3], side, t, flow?.phase ?? 0, flow?.speed ?? 0], (i * 4 + v) * EDGE_FLOATS);
    vertex(0, P, Q, -1, 0);
    vertex(1, P, Q, 1, 0);
    vertex(2, Q, P, -1, 1);
    vertex(3, Q, P, 1, 1);
    edgeIndex.set([i * 4, i * 4 + 1, i * 4 + 2, i * 4 + 2, i * 4 + 1, i * 4 + 3], i * 6);
  });

  const planeVertices: number[] = [];
  const push = (p: readonly number[], c: readonly number[]) => planeVertices.push(p[0]!, p[1]!, p[2]!, c[0]!, c[1]!, c[2]!, c[3]!, 1, -1);
  if (layout.mode === "layers") {
    for (let l = 0; l < WORLD_KINDS.length; l++) {
      const x = (l - 2) * LAYER_X_SPACING;
      const corners = layerPlaneCorners(l);
      for (let i = 0; i < 4; i++) {
        push(corners[i]!, PLANE_RIM);
        push(corners[(i + 1) % 4]!, PLANE_RIM);
      }
      for (let j = 1; j < 5; j++) {
        const a = -PLANE_HALF_Y + (j * 2 * PLANE_HALF_Y) / 5;
        const b = -PLANE_HALF_Z + (j * 2 * PLANE_HALF_Z) / 5;
        push([x, a, -PLANE_HALF_Z], PLANE_GRID);
        push([x, a, PLANE_HALF_Z], PLANE_GRID);
        push([x, -PLANE_HALF_Y, b], PLANE_GRID);
        push([x, PLANE_HALF_Y, b], PLANE_GRID);
      }
    }
  }
  const mesh: WorldMesh = {
    nodes,
    nodeFocus: new Float32Array(nodes.length / NODE_FLOATS),
    edges,
    edgeFocus: new Float32Array(layout.edges.length * 4),
    edgeIndex,
    planes: new Float32Array(planeVertices),
    records,
    particles,
    backdrop,
    parents,
  };
  meshCache.set(layout, mesh);
  return mesh;
}

/**
  Writes what the focus does into the mesh's two focus arrays: bit 1 = lit under `focus`, bit 2 = lit under `previous`.
  A record is lit when it is the focus or shares a relationship with it, a relationship when it touches the focus; the
  backdrop is never lit. With no focus nothing is dimmed (the shader is told, by uniform, whether a focus is set).
*/
export function applyFocus(mesh: WorldMesh, layout: WorldLayout, focus: string | null, previous: string | null): void {
  const now = relatedIds(layout, focus);
  const was = relatedIds(layout, previous);
  const bits = (id: string) => (now.has(id) ? 1 : 0) + (was.has(id) ? 2 : 0);
  layout.nodes.forEach((node, i) => (mesh.nodeFocus[i] = bits(node.id)));
  mesh.parents.forEach((parent, k) => (mesh.nodeFocus[mesh.records + k] = mesh.nodeFocus[parent]!));
  mesh.nodeFocus.fill(0, mesh.records + mesh.particles);
  const touches = (edge: LayoutEdge, id: string | null) => id !== null && (edge.a === id || edge.b === id);
  layout.edges.forEach((edge, i) => mesh.edgeFocus.fill((touches(edge, focus) ? 1 : 0) + (touches(edge, previous) ? 2 : 0), i * 4, i * 4 + 4));
}

/* ---- accessible text ---- */

function sentence(text: string): string {
  const t = text.trim();
  return t === "" ? "" : /[.!?]$/.test(t) ? t : `${t}.`;
}

export function incidentRelationCount(corpus: WorldCorpus, id: string): number {
  let n = 0;
  for (const edge of corpus.edges) if (edge.a === id || edge.b === id) n++;
  return n;
}

/** `null` unless the source URL is https, the only kind the inspector links to. */
export function recordSource(corpus: WorldCorpus, node: CorpusNode): { title: string; date: string; url: string; kind: string } | null {
  const s = corpus.sources[node.source];
  if (!s || !/^https:\/\//.test(s[2])) return null;
  return { title: s[0], date: s[1], url: s[2], kind: s[3] };
}

/** The title (the record label as a sentence) and the rest: what it is, how many relationships it has, where it comes from. */
export function describeParts(node: CorpusNode, corpus: WorldCorpus): { title: string; body: string } {
  const n = incidentRelationCount(corpus, node.id);
  const source = corpus.sources[node.source];
  return {
    title: sentence(node.label),
    body: [
      sentence(`${node.kind} record in ${node.domain}, status ${node.status}`),
      sentence(`${n.toLocaleString("en-US")} ${n === 1 ? "relationship" : "relationships"}`),
      source ? sentence(`Source: ${source[0]}, ${source[1]}`) : "",
      sentence(node.note),
    ]
      .filter(Boolean)
      .join(" "),
  };
}

/** One passage for a screen reader. */
export function describe(node: CorpusNode, corpus: WorldCorpus): string {
  const { title, body } = describeParts(node, corpus);
  return `${title} ${body}`;
}

export function describeOverview(corpus: WorldCorpus, mode: WorldMode): string {
  return `${corpus.nodes.length.toLocaleString("en-US")} records · ${corpus.edges.length.toLocaleString("en-US")} relationships · ${mode === "layers" ? "Grouped by record type" : "Spatial overview"} of the public reference corpus.`;
}

export function kindCounts(corpus: WorldCorpus): { kind: WorldKind; layer: number; count: number }[] {
  return WORLD_KINDS.map((kind, i) => ({ kind, layer: i + 1, count: corpus.nodes.filter((n) => n.kind === kind).length }));
}

/* ---- digest: the same string from every mode, so QA can compare what each one drew ---- */

const byCodeUnit = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Sorted record ids, a blank line, then sorted `a|relation|b` lines. */
export function idsDigestInput(layout: Pick<WorldLayout, "nodes" | "edges">): string {
  const ids = layout.nodes.map((n) => n.id).sort(byCodeUnit);
  const edges = layout.edges.map((e) => `${e.a}|${e.relation}|${e.b}`).sort(byCodeUnit);
  return `${ids.join("\n")}\n\n${edges.join("\n")}`;
}

/** SHA-256 hex of {@link idsDigestInput}; null when `crypto.subtle` is unavailable (insecure context). */
export async function idsDigest(layout: Pick<WorldLayout, "nodes" | "edges">): Promise<string | null> {
  const subtle = (globalThis as { crypto?: { subtle?: SubtleCrypto } }).crypto?.subtle;
  if (!subtle) return null;
  const bytes = await subtle.digest("SHA-256", new TextEncoder().encode(idsDigestInput(layout)));
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
}

/* ---- static SVG ---- */

const escapeXml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[c]!);
const f1 = (n: number) => (Math.round(n * 10) / 10).toString();
const hex = (c: readonly number[]) => "#" + c.slice(0, 3).map((v) => Math.round(v * 255).toString(16).padStart(2, "0")).join("");

/** The accessible name shared by the static SVG and its `<img>` alt. */
export function worldAltText(corpus: WorldCorpus): string {
  const counts = kindCounts(corpus).map((k) => `${k.count.toLocaleString("en-US")} ${KIND_PLURAL[k.kind]}`).join(", ");
  return `Public reference corpus, rendered as five knowledge layers: ${counts}; ${corpus.edges.length.toLocaleString("en-US")} relationships.`;
}

const smoothstep = (a: number, b: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/** A glow's radial gradient: alpha 1 at the centre, a smoothstep falloff to 0 at the halo's edge, the core warmed toward white. */
function glowGradient(kind: WorldKind): string {
  const c = KIND_RGB[kind];
  const stops = [0, 0.22, 0.5, 0.75, 1].map((t) => {
    const white = 0.35 * (1 - smoothstep(0, 0.22, t));
    return `<stop offset="${t}" stop-color="${hex(c.map((v) => v + (0.97 - v) * white))}" stop-opacity="${f1(glowAlpha(t))}"/>`;
  });
  return `<radialGradient id="g${kind.slice(0, 2)}">${stops.join("")}</radialGradient>`;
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
  for (const n of [...view.nodes].sort((p, q) => q.depth - p.depth || byCodeUnit(p.id, q.id))) {
    const unit = STATIC_VIEW.width / UNIT_WIDTH; // the image is 900 units wide where the live stage is 760 px
    const s = depthScale(n.w);
    const light = depthLight(n.w);
    const tone = light < 0.995 ? ` opacity="${Math.round(light * 100) / 100}"` : "";
    // A source is a small faint dot like the other layers, at the coordinates the live view uses.
    const list = glows.get(n.kind) ?? [];
    list.push(`<circle cx="${f1(n.x)}" cy="${f1(n.y)}" r="${f1(n.r * GLOW_SPREAD * s * unit)}"${tone} data-id="${escapeXml(n.id)}" data-kind="${n.kind}"/>`);
    glows.set(n.kind, list);
  }
  const planes = view.planes.map((p) => `<polygon points="${p.points.map((q) => `${f1(q[0])},${f1(q[1])}`).join(" ")}" data-layer="${p.layer}"/>`);
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${view.width} ${view.height}" width="${view.width}" height="${view.height}" role="img" aria-labelledby="t d" data-node-count="${view.nodes.length}" data-edge-count="${view.edges.length}"${options.idsSha ? ` data-ids-sha="${options.idsSha}"` : ""}>`,
    `<title id="t">Public reference corpus, rendered as five knowledge layers</title>`,
    `<desc id="d">${escapeXml(desc)}</desc>`,
    `<defs>${WORLD_KINDS.map(glowGradient).join("")}</defs>`,
    `<rect width="${view.width}" height="${view.height}" fill="${WORLD_GROUND}"/>`,
    `<g fill="#163b34" fill-opacity=".12" stroke="#477268" stroke-width=".8">${planes.join("")}</g>`,
    `<g stroke="${hex(EDGE_TEAL)}" stroke-opacity="${EDGE_TEAL[3]}" stroke-width=".65">${teal.join("")}</g>`,
    `<g stroke="${hex(EDGE_RUST)}" stroke-opacity="${EDGE_RUST[3]}" stroke-width=".65">${rust.join("")}</g>`,
    ...WORLD_KINDS.map((k) => `<g fill="url(#g${k.slice(0, 2)})" style="mix-blend-mode:plus-lighter">${(glows.get(k) ?? []).join("")}</g>`),
    `</svg>`,
  ].join("\n");
}
