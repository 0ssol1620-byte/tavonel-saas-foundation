import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { GET } from "@/app/v34/world-layers.svg/route";
import { publicCorpusIdsSha256, readPublicCorpus } from "./public-corpus";
import { WORLD_BUDGET } from "./world-budget";
import {
  applyFocus,
  buildMesh,
  buildStories,
  cameraMatrix,
  CINEMATIC_SECONDS,
  cinematicCamera,
  COMPANIES,
  DEFAULT_CAMERA,
  depthLight,
  depthScale,
  edgeFlows,
  effectiveDistance,
  EDGE_FLOATS,
  NODE_FLOATS,
  projectPoint,
  stageUnit,
  storyAt,
  describe as describeRecord,
  describeOverview,
  fnv1a,
  idsDigest,
  idsDigestInput,
  incidentRelationCount,
  KIND_COLORS,
  layoutWorld,
  PICK_RADIUS_PX,
  pick,
  projectLayout,
  projectStatic,
  recordSource,
  relatedIds,
  renderStaticSvg,
  stageAt,
  WORLD_KINDS,
} from "./world-geometry";
import type { WorldCorpus, WorldMode } from "./world-geometry";

const corpus = readPublicCorpus();
const modes: WorldMode[] = ["layers", "world"];

describe("layoutWorld", () => {
  it("is deterministic: the same corpus gives the same coordinates", () => {
    for (const mode of modes) expect(layoutWorld(corpus, mode)).toEqual(layoutWorld(corpus, mode));
  });

  it("seeds placement by record identity, not by order", () => {
    const reversed: WorldCorpus = { ...corpus, nodes: [...corpus.nodes].reverse() };
    const a = new Map(layoutWorld(corpus, "world").nodes.map((n) => [n.id, n]));
    const b = new Map(layoutWorld(reversed, "world").nodes.map((n) => [n.id, n]));
    // World mode depends only on the id; Layers mode also depends on a record's index within its layer.
    for (const [id, n] of a) expect(b.get(id)).toEqual(n);
  });

  it("produces finite coordinates for every record in both modes, and covers all 567", () => {
    for (const mode of modes) {
      const layout = layoutWorld(corpus, mode);
      expect(layout.nodes).toHaveLength(567);
      expect(layout.edges).toHaveLength(1513);
      expect(new Set(layout.nodes.map((n) => n.id)).size).toBe(567);
      for (const n of layout.nodes) {
        expect([n.x, n.y, n.z, n.r].every(Number.isFinite)).toBe(true);
      }
    }
  });

  it("puts the five kinds on five layers, Source through Change", () => {
    const layout = layoutWorld(corpus, "layers");
    for (const n of layout.nodes) expect(n.layer).toBe(WORLD_KINDS.indexOf(n.kind) + 1);
    const meanX = (kind: string) => {
      const xs = layout.nodes.filter((n) => n.kind === kind).map((n) => n.x);
      return xs.reduce((s, x) => s + x, 0) / xs.length;
    };
    const means = WORLD_KINDS.map(meanX);
    expect([...means].sort((p, q) => p - q)).toEqual(means);
  });

  it("matches the target's FNV-1a on known values", () => {
    expect(fnv1a("")).toBeCloseTo(2166136261 / 4294967296, 12);
    expect(fnv1a("a")).toBe(((Math.imul(2166136261 ^ 97, 16777619)) >>> 0) / 4294967296);
    expect(fnv1a("x")).toBeGreaterThanOrEqual(0);
    expect(fnv1a("x")).toBeLessThan(1);
  });

  it("refuses an unknown kind and a dangling relationship instead of dropping them", () => {
    const first = corpus.nodes[0]!;
    expect(() => layoutWorld({ ...corpus, nodes: [{ ...first, kind: "Mystery" }] })).toThrow(/unknown record kind/);
    expect(() => layoutWorld({ ...corpus, edges: [{ a: first.id, b: "nope", relation: "x" }] })).toThrow(/not in the corpus/);
  });
});

describe("projection and picking", () => {
  const layout = layoutWorld(corpus, "layers");

  it("projects every record at the default camera in both modes", () => {
    for (const mode of modes) {
      const view = projectStatic(layoutWorld(corpus, mode));
      expect(view.nodes).toHaveLength(567);
      expect(view.edges).toHaveLength(1513);
      for (const n of view.nodes) {
        expect(Number.isFinite(n.x) && Number.isFinite(n.y) && Number.isFinite(n.depth)).toBe(true);
        expect(n.x).toBeGreaterThanOrEqual(0);
        expect(n.x).toBeLessThanOrEqual(view.width);
        expect(n.y).toBeGreaterThanOrEqual(0);
        expect(n.y).toBeLessThanOrEqual(view.height);
      }
    }
    expect(projectStatic(layout).planes).toHaveLength(5);
    expect(projectStatic(layoutWorld(corpus, "world")).planes).toHaveLength(0);
  });

  it("projectStatic and projectLayout agree for the same camera and size", () => {
    expect(projectStatic(layout).nodes).toEqual(projectLayout(layout, DEFAULT_CAMERA, 900, 620));
  });

  it("returns the nearest record within the radius, and null outside it", () => {
    const nodes = projectLayout(layout, DEFAULT_CAMERA, 900, 620);
    const target = nodes[300]!;
    expect(pick(nodes, target.x, target.y)).toBe(target.id);
    // Slightly off, still the nearest.
    const near = pick(nodes, target.x + 2, target.y - 1);
    const nearest = [...nodes].sort((p, q) => Math.hypot(p.x - target.x - 2, p.y - target.y + 1) - Math.hypot(q.x - target.x - 2, q.y - target.y + 1))[0]!;
    expect(near).toBe(nearest.id);
    expect(pick(nodes, -500, -500)).toBeNull();
    expect(pick(nodes, target.x + PICK_RADIUS_PX * 4, target.y + PICK_RADIUS_PX * 4, 1)).toBeNull();
  });

  it("honours the radius as an inclusive bound and prefers the record nearer the camera on a tie", () => {
    const pts = [
      { id: "far", x: 10, y: 0, depth: 0.9 },
      { id: "close", x: 10, y: 0, depth: 0.2 },
    ];
    expect(pick(pts, 0, 0, 10)).toBe("close");
    expect(pick(pts, 0, 0, 9.99)).toBeNull();
    expect(pick([], 0, 0)).toBeNull();
  });
});

describe("digest", () => {
  it("is stable across calls and modes, and independent of record order", () => {
    const a = idsDigestInput(layoutWorld(corpus, "layers"));
    expect(a).toBe(idsDigestInput(layoutWorld(corpus, "layers")));
    expect(a).toBe(idsDigestInput(layoutWorld(corpus, "world")));
    const shuffled: WorldCorpus = { ...corpus, nodes: [...corpus.nodes].reverse(), edges: [...corpus.edges].reverse() };
    expect(idsDigestInput(layoutWorld(shuffled, "layers"))).toBe(a);
  });

  it("lists every id and every relationship once", () => {
    const [ids, edges] = idsDigestInput(layoutWorld(corpus)).split("\n\n");
    expect(ids!.split("\n")).toHaveLength(567);
    expect(edges!.split("\n")).toHaveLength(1513);
  });

  it("changes when a relationship changes", () => {
    const changed: WorldCorpus = { ...corpus, edges: corpus.edges.slice(1) };
    expect(idsDigestInput(layoutWorld(changed))).not.toBe(idsDigestInput(layoutWorld(corpus)));
  });

  it("is the same in the browser path (crypto.subtle) and the server path (node:crypto)", async () => {
    const layout = layoutWorld(corpus);
    expect(await idsDigest(layout)).toBe(publicCorpusIdsSha256(corpus));
    expect(await idsDigest(layout)).toBe(createHash("sha256").update(idsDigestInput(layout)).digest("hex"));
  });
});

/* Size by relationship count, sources as one small dot each (scale comes from density, not icons), claims in neutral amber (never the brand green). */
describe("node size", () => {
  const layout = layoutWorld(corpus, "layers");
  const degree = new Map<string, number>();
  for (const e of corpus.edges) for (const id of [e.a, e.b]) degree.set(id, (degree.get(id) ?? 0) + 1);
  const sized = layout.nodes.filter((n) => n.kind !== "Source");

  it("counts both endpoints of every relationship as the record's degree, and keeps the corpus-wide maximum", () => {
    for (const n of layout.nodes) expect(n.degree).toBe(degree.get(n.id) ?? 0);
    expect(layout.maxDegree).toBe(Math.max(...degree.values()));
    expect(layout.nodes.reduce((s, n) => s + n.degree, 0)).toBe(2 * corpus.edges.length);
  });

  it("sizes entities, concepts, claims and changes by degree: 2.0 for a leaf up to 7.5 for the busiest, never beyond", () => {
    const busiest = Math.max(...sized.map((n) => n.degree));
    for (const n of sized) expect(n.r).toBeCloseTo(2 + 5.5 * Math.sqrt(n.degree / busiest), 10);
    expect(Math.max(...sized.map((n) => n.r))).toBeCloseTo(7.5, 10);
    expect(Math.min(...sized.map((n) => n.r))).toBeGreaterThanOrEqual(2);
    expect(Math.max(...sized.map((n) => n.r)) - Math.min(...sized.map((n) => n.r))).toBeGreaterThan(3);
  });

  it("keeps every source one small fixed size whatever its degree, and draws no page glyph", () => {
    const sources = layout.nodes.filter((n) => n.kind === "Source");
    expect(sources).toHaveLength(92);
    expect(new Set(sources.map((n) => n.r))).toEqual(new Set([WORLD_BUDGET.node.sourceRadiusPx]));
    expect(new Set(sources.map((n) => n.degree)).size).toBeGreaterThan(1);
    // No glyph anywhere: no negative size in the mesh, and no rectangle in the static image.
    const mesh = buildMesh(layout);
    for (let i = 0; i < mesh.nodes.length / NODE_FLOATS; i++) expect(mesh.nodes[i * NODE_FLOATS + 7]).toBeGreaterThan(0);
    expect(renderStaticSvg(corpus)).not.toContain("<rect x=");
  });

  it("draws the claims in neutral amber, in the legend, the mesh and the static image", () => {
    expect(KIND_COLORS.Claim).toBe("#e9c46a");
    // The brand green is the verified state's colour; no record in the corpus carries one, so none may wear it.
    expect(Object.values(KIND_COLORS)).not.toContain("#c9f2a5");
    expect(layout.nodes.filter((n) => n.kind === "Claim")).toHaveLength(2);
    const mesh = buildMesh(layout);
    const i = layout.nodes.findIndex((n) => n.kind === "Claim");
    expect([...mesh.nodes.slice(i * NODE_FLOATS + 3, i * NODE_FLOATS + 6)].map((v) => Math.round(v * 255))).toEqual([0xe9, 0xc4, 0x6a]);
    expect(renderStaticSvg(corpus)).toContain('stop-color="#e9c46a"');
    // Three kinds start with C: each gradient has its own id, so a Claim is drawn amber and not in the Concept's teal.
    const ids = [...renderStaticSvg(corpus).matchAll(/<radialGradient id="([^"]+)"/g)].map((m) => m[1]);
    expect(new Set(ids).size).toBe(5);
    expect(renderStaticSvg(corpus)).toMatch(/<g fill="url\(#gCl\)"[^>]*><circle [^>]*data-kind="Claim"/);
  });

  it("scales a node with the stage it is drawn on", () => {
    expect(stageUnit(760)).toBe(1);
    expect(stageUnit(600)).toBeCloseTo(600 / 760, 10);
    expect(stageUnit(354)).toBe(0.5);
    expect(stageUnit(100)).toBe(0.5);
    expect(stageUnit(4000)).toBe(1.2);
  });

  it("shrinks a record far from the camera and dims it, and the other way round", () => {
    expect(depthScale(7)).toBe(1.25);
    expect(depthScale(15)).toBe(0.8);
    expect(depthScale(10.5)).toBe(1);
    expect(depthLight(9)).toBe(1);
    expect(depthLight(14)).toBeCloseTo(0.5, 10);
    expect(depthLight(30)).toBe(0.5);
  });
});

describe("mesh", () => {
  const layout = layoutWorld(corpus, "layers");
  const { perSource, backdrop } = WORLD_BUDGET.particles;

  it("is one vertex per record, then the source particles, then the backdrop; four vertices and six indices per relationship; planes in Layers mode only", () => {
    const mesh = buildMesh(layout);
    expect(mesh.records).toBe(567);
    expect(mesh.particles).toBe(92 * perSource);
    expect(mesh.backdrop).toBe(backdrop);
    expect(mesh.nodes.length / NODE_FLOATS).toBe(567 + 92 * perSource + backdrop);
    expect(mesh.nodeFocus.length).toBe(mesh.nodes.length / NODE_FLOATS);
    expect(mesh.edges.length / EDGE_FLOATS).toBe(1513 * 4);
    expect(mesh.edgeIndex.length).toBe(1513 * 6);
    expect(Math.max(...mesh.edgeIndex)).toBe(1513 * 4 - 1);
    expect(mesh.planes.length / NODE_FLOATS).toBe(5 * 24);
    expect(buildMesh(layoutWorld(corpus, "world")).planes).toHaveLength(0);
    expect([...mesh.nodes, ...mesh.edges, ...mesh.planes].every(Number.isFinite)).toBe(true);
  });

  it("is built once per layout and is the same on every build: particles come from hashed ids, never a random number", () => {
    expect(buildMesh(layout)).toBe(buildMesh(layout));
    const again = buildMesh(layoutWorld(corpus, "layers"));
    expect([...again.nodes]).toEqual([...buildMesh(layout).nodes]);
    expect([...again.edges]).toEqual([...buildMesh(layout).edges]);
  });

  it("keeps every vertex of a frame inside the budget the plan states", () => {
    const mesh = buildMesh(layout);
    const drawn = mesh.nodes.length / NODE_FLOATS + mesh.edges.length / EDGE_FLOATS + mesh.planes.length / NODE_FLOATS + 1;
    expect(drawn).toBeLessThan(WORLD_BUDGET.vertexBudget);
  });

  it("scatters 7 particles round each source and a backdrop through the five planes", () => {
    const mesh = buildMesh(layout);
    const sources = layout.nodes.flatMap((n, i) => (n.kind === "Source" ? [i] : []));
    sources.forEach((index, s) => {
      const parent = layout.nodes[index]!;
      for (let k = 0; k < perSource; k++) {
        const at = (mesh.records + s * perSource + k) * NODE_FLOATS;
        expect(mesh.parents[s * perSource + k]).toBe(index);
        expect(Math.abs(mesh.nodes[at]! - parent.x)).toBeLessThanOrEqual(0.05 + 1e-6);
        expect(Math.abs(mesh.nodes[at + 1]! - parent.y)).toBeLessThanOrEqual(0.13 + 1e-6);
      }
    });
    const xs = new Set<number>();
    for (let k = 0; k < backdrop; k++) {
      const at = (mesh.records + mesh.particles + k) * NODE_FLOATS;
      xs.add(Math.round((mesh.nodes[at]! + 3.24) / 1.62));
      expect(Math.abs(mesh.nodes[at + 1]!)).toBeLessThanOrEqual(1.83);
      expect(mesh.nodes[at + 6]).toBeLessThan(0.25);
    }
    expect([...xs].sort()).toEqual([0, 1, 2, 3, 4]);
  });

  it("makes a Claim and a Change breathe (a phase of its own) and nothing else", () => {
    const mesh = buildMesh(layout);
    layout.nodes.forEach((n, i) => {
      const phase = mesh.nodes[i * NODE_FLOATS + 8]!;
      if (n.kind === "Claim" || n.kind === "Change") expect(phase).toBeGreaterThanOrEqual(0);
      else expect(phase).toBe(-1);
    });
  });

  it("writes what the focus does into two bit arrays and leaves the vertex data alone", () => {
    const mesh = buildMesh(layout);
    const before = [...mesh.nodes];
    const focus = "star";
    const related = relatedIds(layout, focus);
    expect(related.has(focus)).toBe(true);
    expect(related.size).toBe(1 + new Set(corpus.edges.filter((e) => e.a === focus || e.b === focus).flatMap((e) => [e.a, e.b]).filter((id) => id !== focus)).size);
    applyFocus(mesh, layout, focus, null);
    layout.nodes.forEach((n, i) => expect(mesh.nodeFocus[i]).toBe(related.has(n.id) ? 1 : 0));
    // The backdrop is never lit; a source's particles follow it.
    expect(mesh.nodeFocus.slice(mesh.records + mesh.particles).every((v) => v === 0)).toBe(true);
    layout.edges.forEach((e, i) => expect(mesh.edgeFocus[i * 4]).toBe(e.a === focus || e.b === focus ? 1 : 0));
    // The previous focus is bit 2, which is what the shader eases from.
    applyFocus(mesh, layout, "release", focus);
    const was = relatedIds(layout, focus);
    const now = relatedIds(layout, "release");
    layout.nodes.forEach((n, i) => expect(mesh.nodeFocus[i]).toBe((now.has(n.id) ? 1 : 0) + (was.has(n.id) ? 2 : 0)));
    expect([...mesh.nodes]).toEqual(before);
  });
});

describe("edges as quads, and the flowing 8 %", () => {
  const layout = layoutWorld(corpus, "layers");
  const flows = edgeFlows(layout);
  const flowing = flows.flatMap((f, i) => (f ? [i] : []));

  it("gives every relationship four vertices that agree on both ends, widened across the edge by the shader", () => {
    const mesh = buildMesh(layout);
    layout.edges.forEach((edge, i) => {
      const v = (n: number) => [...mesh.edges.slice((i * 4 + n) * EDGE_FLOATS, (i * 4 + n + 1) * EDGE_FLOATS)];
      expect([v(0)[10], v(1)[10], v(2)[10], v(3)[10]]).toEqual([-1, 1, -1, 1]);
      expect([v(0)[11], v(1)[11], v(2)[11], v(3)[11]]).toEqual([0, 0, 1, 1]);
      expect(v(0).slice(0, 3)).toEqual(v(1).slice(0, 3));
      expect(v(0).slice(0, 3)).toEqual(v(2).slice(3, 6));
      expect(v(2).slice(0, 3)).toEqual(v(0).slice(3, 6));
      const ends = [layout.nodes[edge.ia]!, layout.nodes[edge.ib]!].map((n) => [n.x, n.y, n.z].map((c) => Math.fround(c)));
      expect([v(0).slice(0, 3), v(2).slice(0, 3)]).toSatisfy((got: number[][]) => (got[0]!.join() === ends[0]!.join() && got[1]!.join() === ends[1]!.join()) || (got[0]!.join() === ends[1]!.join() && got[1]!.join() === ends[0]!.join()));
    });
  });

  it("selects exactly 8 % of the relationships, the same ones on every call, with no random number", () => {
    expect(flowing).toHaveLength(Math.round(WORLD_BUDGET.edge.flowFraction * 1513));
    expect(edgeFlows(layoutWorld(corpus, "layers")).map((f) => f && [f.speed, f.phase, f.flip])).toEqual(flows.map((f) => f && [f.speed, f.phase, f.flip]));
    const random = vi.spyOn(Math, "random");
    edgeFlows(layoutWorld(corpus, "layers"));
    expect(random).not.toHaveBeenCalled();
    random.mockRestore();
  });

  it("gives a flowing edge a speed in the budget's range and a phase in [0, 1)", () => {
    for (const i of flowing) {
      const f = flows[i]!;
      expect(f.speed).toBeGreaterThanOrEqual(WORLD_BUDGET.edge.flowSpeedMin);
      expect(f.speed).toBeLessThanOrEqual(WORLD_BUDGET.edge.flowSpeedMax);
      expect(f.phase).toBeGreaterThanOrEqual(0);
      expect(f.phase).toBeLessThan(1);
    }
  });

  it("only flows between two different layers, and starts the pulse on the lower one so it travels left to right", () => {
    const mesh = buildMesh(layout);
    for (const i of flowing) {
      const edge = layout.edges[i]!;
      const [la, lb] = [layout.nodes[edge.ia]!.layer, layout.nodes[edge.ib]!.layer];
      expect(la).not.toBe(lb);
      const start = [mesh.edges[(i * 4) * EDGE_FLOATS]!, mesh.edges[(i * 4) * EDGE_FLOATS + 1]!, mesh.edges[(i * 4) * EDGE_FLOATS + 2]!];
      const low = layout.nodes[la < lb ? edge.ia : edge.ib]!;
      expect(start).toEqual([low.x, low.y, low.z].map((c) => Math.fround(c)));
    }
  });

  it("leans toward the right-most layers: the flow ends on Concepts, Claims and Changes more often than the edges do", () => {
    const endsRight = (i: number) => Math.max(layout.nodes[layout.edges[i]!.ia]!.layer, layout.nodes[layout.edges[i]!.ib]!.layer) >= 3;
    const share = (ids: number[]) => ids.filter(endsRight).length / ids.length;
    expect(share(flowing)).toBeGreaterThan(share(layout.edges.map((_, i) => i)));
  });

  it("leaves a non-flowing edge with speed 0", () => {
    const mesh = buildMesh(layout);
    layout.edges.forEach((_, i) => expect(mesh.edges[i * 4 * EDGE_FLOATS + 13]).toBe(flows[i] ? Math.fround(flows[i]!.speed) : 0));
  });
});

describe("the focus cycle's stories", () => {
  const layout = layoutWorld(corpus, "layers");
  const stories = buildStories(layout);

  it("is derived from the corpus: the two Claims, then the Changes and the busiest Entities", () => {
    expect(stories.claims).toEqual(layout.nodes.filter((n) => n.kind === "Claim").map((n) => n.id));
    expect(stories.claims).toHaveLength(2);
    expect(stories.others.slice(0, 3)).toEqual(layout.nodes.filter((n) => n.kind === "Change").map((n) => n.id));
    const entities = stories.others.slice(3).map((id) => layout.nodes.find((n) => n.id === id)!);
    expect(entities.every((n) => n.kind === "Entity")).toBe(true);
    expect(entities.map((n) => n.degree)).toEqual([...entities.map((n) => n.degree)].sort((p, q) => q - p));
    const best = Math.max(...layout.nodes.filter((n) => n.kind === "Entity").map((n) => n.degree));
    expect(entities[0]!.degree).toBe(best);
  });

  it("never puts a Claim more than one step away, and keeps returning to both", () => {
    const seq = Array.from({ length: 40 }, (_, n) => storyAt(stories, n));
    expect(seq.every((id) => id !== null)).toBe(true);
    seq.forEach((id, n) => {
      if (n % 2 === 0) expect(stories.claims).toContain(id);
      else expect(stories.claims).not.toContain(id);
    });
    expect(new Set(seq.filter((_, n) => n % 2 === 0))).toEqual(new Set(stories.claims));
    // Every other story is visited too, and the Claim steps repeat.
    expect(new Set(seq.filter((_, n) => n % 2 === 1))).toEqual(new Set(stories.others));
    expect(storyAt({ claims: [], others: ["a"] }, 3)).toBe("a");
    expect(storyAt({ claims: [], others: [] }, 0)).toBeNull();
  });
});

describe("a narrow stage", () => {
  it("is exactly the old projection at the default 900 x 620 and wider, and widens the view so five layers fit on a phone", () => {
    // m[0] times the aspect is the horizontal focal scale: unchanged from 900 x 620 up, larger (a wider view) below.
    const scale = (aspect: number) => cameraMatrix(DEFAULT_CAMERA, aspect)[0]! * aspect;
    expect(scale(900 / 620)).toBeCloseTo(scale(3), 6);
    expect(scale(4 / 5)).toBeLessThan(scale(900 / 620));
    const edgeLayer = (aspect: number) => projectPoint(cameraMatrix(DEFAULT_CAMERA, aspect), 3.24, 0, 0, 100, 100)!;
    // The outermost layer's centre stays on screen at a portrait 4:5 as it does at 900 x 620.
    expect(Math.abs(edgeLayer(4 / 5)[0] - 50)).toBeLessThan(50);
    expect(Math.abs(edgeLayer(900 / 620)[0] - 50)).toBeLessThan(50);
  });
});

describe("accessible text", () => {
  it("describes a record with its kind, domain, relationship count, source and note", () => {
    const node = corpus.nodes.find((n) => n.id === "star")!;
    const text = describeRecord(node, corpus);
    expect(text).toContain("TRAPPIST-1.");
    expect(text).toContain("Entity record in Science");
    expect(text).toContain(`${incidentRelationCount(corpus, "star")} relationships`);
    expect(text).toContain(`Source: ${corpus.sources[node.source]![0]}`);
    expect(text).not.toMatch(/\.\./);
  });

  it("links only to an https source", () => {
    const node = corpus.nodes.find((n) => n.id === "star")!;
    expect(recordSource(corpus, node)?.url).toMatch(/^https:\/\//);
    expect(recordSource({ ...corpus, sources: { [node.source]: ["t", "d", "http://x", "k"] } }, node)).toBeNull();
  });

  it("states the overview from the data", () => {
    expect(describeOverview(corpus, "layers")).toBe("567 records · 1,513 relationships · Grouped by record type of the public reference corpus.");
  });
});

describe("static SVG", () => {
  it("renders every record and relationship, with title and description", () => {
    const svg = renderStaticSvg(corpus, { idsSha: "x" });
    // 567 dots: a source is a small faint dot like the other layers, not a page.
    expect(svg.match(/<circle /g)).toHaveLength(567);
    expect(svg.match(/<circle [^>]*data-kind="Source"/g)).toHaveLength(92);
    expect(svg).not.toContain("<rect x=");
    expect(svg.match(/<circle [^>]*data-id=/g)).toHaveLength(567);
    expect(svg.match(/<line /g)).toHaveLength(1513);
    expect(svg).toContain("<title");
    expect(svg).toContain("<desc");
    expect(svg).toContain('viewBox="0 0 900 620"');
    // The source gradient ends at the layer colour (its core is warmed toward white, like every other kind's).
    expect(svg).toMatch(/<radialGradient id="gSo">.*stop-color="#[0-9a-f]{6}" stop-opacity="0"/);
    for (const kind of WORLD_KINDS) expect(svg).toContain(`id="g${kind.slice(0, 2)}"`);
  });

  it("is served by the route handler with the corpus's own ids and relationships and the same digest", async () => {
    const response = GET(new Request("http://localhost/v34/world-layers.svg"));
    expect(response.headers.get("content-type")).toBe("image/svg+xml");
    const svg = await response.text();
    const ids = [...svg.matchAll(/<circle [^>]*data-id="([^"]*)"/g)].map((m) => m[1]!);
    expect(ids).toHaveLength(567);
    expect(new Set(ids)).toEqual(new Set(corpus.nodes.map((n) => n.id)));
    const lines = [...svg.matchAll(/<line [^>]*data-a="([^"]*)" data-b="([^"]*)"/g)].map((m) => [m[1]!, m[2]!] as const);
    expect(lines).toHaveLength(1513);
    // Digest recomputed from what the SVG draws: relation names come from the corpus by endpoint pair.
    const relationOf = new Map<string, string[]>();
    for (const e of corpus.edges) relationOf.set(`${e.a}|${e.b}`, [...(relationOf.get(`${e.a}|${e.b}`) ?? []), e.relation]);
    const drawn = new Set(lines.map(([a, b]) => `${a}|${b}`));
    expect(drawn).toEqual(new Set(relationOf.keys()));
    expect(svg).toContain(`data-ids-sha="${publicCorpusIdsSha256(corpus)}"`);
    expect(svg).toContain('data-node-count="567"');
    expect(svg).toContain('data-edge-count="1513"');
  });
});

/*
  WO-CI-1: `next start` does not compress app-route responses, so the home LCP image left the server at
  ~196 KB. The handler negotiates gzip itself. Every case decodes to the exact bytes the renderer draws.
*/
describe("static SVG transfer encoding", () => {
  const expected = Buffer.from(renderStaticSvg(corpus, { idsSha: publicCorpusIdsSha256(corpus) }), "utf8");

  async function fetchWith(acceptEncoding: string | null) {
    const headers = new Headers();
    if (acceptEncoding !== null) headers.set("accept-encoding", acceptEncoding);
    const response = GET(new Request("http://localhost/v34/world-layers.svg", { headers }));
    const sent = Buffer.from(await response.arrayBuffer());
    const encoding = response.headers.get("content-encoding");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/svg+xml");
    expect(response.headers.get("cache-control")).toBe("s-maxage=31536000");
    expect(response.headers.get("vary")).toBe("Accept-Encoding");
    expect(response.headers.get("content-length")).toBe(String(sent.length));
    expect(encoding === null || encoding === "gzip").toBe(true);
    const decoded = encoding === "gzip" ? gunzipSync(sent) : sent;
    expect(decoded.equals(expected)).toBe(true);
    return { encoding, sent };
  }

  it.each([["gzip"], ["gzip, deflate, br"], ["GZIP"], ["br;q=1.0, gzip;q=0.8"], ["gzip;q=1"], ["gzip;Q=0.001"]])("compresses for %j", async (header) => {
    const { encoding, sent } = await fetchWith(header);
    expect(encoding).toBe("gzip");
    expect(sent.length).toBeLessThan(expected.length / 4);
  });

  it.each([[null], [""], ["gzip;q=0"], ["gzip;q=0.000"], ["identity"], ["br"], ["deflate"], ["*"], ["*;q=1, identity;q=0"], ["xgzip"], ["gzipx"], ["gzip;q=abc"], ["gzip;q=1.5"], ["gzip;q="], ["gzip;q=0, gzip"], ["br, gzip;q=0"]])(
    "sends identity for %j",
    async (header) => {
      const { encoding } = await fetchWith(header);
      expect(encoding).toBeNull();
    },
  );

  it("answers every Accept-Encoding header it can be sent with a decodable body and true headers", async () => {
    // Deterministic fuzz over the header grammar and its malformed neighbours (mulberry32, fixed seed).
    let seed = 0x5eed;
    const rand = () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;
    const codings = ["gzip", "GZip", "x-gzip", "br", "deflate", "identity", "*", "compress", "zstd", "", " ", "gzip ", "g zip", "ü"];
    const params = ["", ";q=0", ";q=1", ";q=0.5", ";q=0.000", ";q=1.000", ";q=1.001", ";q=-1", ";q=NaN", ";q=", ";q", "; q = 0.3", ";level=1", ";;", ";q=0.5;q=0"];
    const seps = [",", ", ", " ,", ",,", ";", "\t,"];
    for (let i = 0; i < 400; i += 1) {
      const parts = Array.from({ length: 1 + Math.floor(rand() * 4) }, () => pick(codings) + pick(params));
      const header = parts.map((p, j) => (j === 0 ? p : pick(seps) + p)).join("");
      const { encoding } = await fetchWith(header);
      if (encoding === "gzip") expect(header.toLowerCase()).toContain("gzip");
      if (!/gzip/i.test(header)) expect(encoding).toBeNull();
    }
  });
});

describe("the hero cinematic", () => {
  const shown = (t: number, phone = false, limit = 19) => stageAt(t, phone, limit).worlds.filter((w) => w.a > 0).length;

  it("holds the camera at 9 for Act I and draws back to 19, 32 and 72, stopping at each boundary", () => {
    expect(effectiveDistance(0)).toBe(9);
    expect(effectiveDistance(2.4)).toBe(9);
    expect(effectiveDistance(4)).toBeCloseTo(19, 10);
    expect(effectiveDistance(5.7)).toBeCloseTo(32, 10);
    expect(effectiveDistance(8.5)).toBeCloseTo(72, 10);
    expect(effectiveDistance(9.2)).toBeCloseTo(72, 10);
    // Eased in log space, so it never goes backwards and is flat at both ends of a leg.
    let last = 0;
    for (let t = 0; t <= 9.2; t += 0.05) {
      expect(effectiveDistance(t)).toBeGreaterThanOrEqual(last);
      last = effectiveDistance(t);
    }
    expect(effectiveDistance(4.001) - 19).toBeLessThan(0.01);
  });

  it("scales the scene instead of moving the camera: 1, 0.474, 0.281, 0.125", () => {
    expect(stageAt(0, false, 19).scale).toBe(1);
    expect(stageAt(4, false, 19).scale).toBeCloseTo(0.474, 3);
    expect(stageAt(5.7, false, 19).scale).toBeCloseTo(0.281, 3);
    expect(stageAt(9.2, false, 19).scale).toBeCloseTo(0.125, 3);
  });

  it("gives a phone the same curve at half the zoom (72 -> 36) and no outer companies", () => {
    expect(effectiveDistance(9.2, true)).toBeCloseTo(36, 10);
    expect(stageAt(9.2, true, 7).scale).toBeCloseTo(0.25, 10);
    expect(shown(9.2, true, 7)).toBe(7);
  });

  it("shows 1, 3, 7 and 19 worlds at the four stages, and never more than the ladder allows", () => {
    expect([shown(1.5), shown(3.2), shown(5), shown(9.2)]).toEqual([1, 3, 7, 19]);
    expect(shown(9.2, false, 13)).toBe(13);
    expect(shown(9.2, false, 1)).toBe(1);
  });

  it("fades a world in over 450 ms", () => {
    const at = (t: number) => stageAt(t, false, 19).worlds[1]!.a;
    expect(at(2.4)).toBe(0);
    expect(at(2.45 + 0.225)).toBeCloseTo(0.7 / 2, 2);
    expect(at(2.45 + 0.45)).toBeCloseTo(0.7, 10);
    expect(stageAt(9.2, false, 19).worlds.map((w) => w.a)).toEqual([1, ...Array(2).fill(0.7), ...Array(4).fill(0.58), ...Array(12).fill(0.36)]);
  });

  it("widens the model as it scales: spacing 0.42 -> 1 by 7.45 s (x0.62 on a phone), each world keeping its own frame", () => {
    // stageAt returns one shared object, so read what each call says before the next.
    const read = (t: number, phone: boolean) => {
      const st = stageAt(t, phone, 19);
      return { spread: st.spread, ring: Math.hypot(st.worlds[1]!.x, st.worlds[1]!.y), s: st.worlds[1]!.s };
    };
    const [near, far, phone] = [read(2.45, false), read(7.45, false), read(7.45, true)];
    expect([near.spread, far.spread, phone.spread]).toEqual([0.42, 1, 0.62]);
    expect(read(9.2, false).spread).toBe(1);
    expect([near.ring, far.ring, phone.ring]).toEqual([8.8 * 0.42, 8.8, 8.8 * 0.62].map((v) => expect.closeTo(v, 10)));
    expect(near.s).toBe(far.s);
  });

  it("places 6 copies on a ring of 8.8 and 4 companies of 3 at scale 0.48, and keeps the real world at the origin", () => {
    const worlds = stageAt(9.2, false, 19).worlds;
    expect(worlds).toHaveLength(19);
    expect(worlds[0]).toMatchObject({ x: 0, y: 0, z: 0, s: 1, a: 1, lod: 0 });
    for (const w of worlds.slice(1, 7)) expect(Math.hypot(w.x, w.y)).toBeCloseTo(8.8, 10);
    expect(worlds.slice(1, 7).every((w) => w.lod === 1 && w.s === 1)).toBe(true);
    COMPANIES.forEach(([cx, cy], c) => {
      for (const w of worlds.slice(7 + 3 * c, 10 + 3 * c)) {
        expect(Math.hypot(w.x - cx, w.y - cy)).toBeCloseTo(4.2, 10);
        expect([w.s, w.lod]).toEqual([0.48, 2]);
      }
    });
  });

  it("condenses the layer axis in Act I and draws the links only from 5.7 s", () => {
    expect(stageAt(0, false, 19).build).toBe(0);
    expect(stageAt(1.5, false, 19).build).toBe(1);
    expect(stageAt(5.69, false, 19).links).toBe(false);
    expect(stageAt(5.7, false, 19).links).toBe(true);
  });

  it("turns its own camera by at most 0.08 rad of yaw and 0.04 of pitch in all, and never leaves distance 9", () => {
    const [first, last] = [cinematicCamera(0), cinematicCamera(CINEMATIC_SECONDS)];
    expect(first).toEqual({ yaw: -0.3, pitch: 0.12, distance: 9 });
    expect(last.yaw - first.yaw).toBeCloseTo(0.08, 10);
    expect(last.pitch - first.pitch).toBeCloseTo(0.04, 10);
    for (let t = 0; t <= 9.2; t += 0.1) expect(cinematicCamera(t).distance).toBe(9);
  });
});
