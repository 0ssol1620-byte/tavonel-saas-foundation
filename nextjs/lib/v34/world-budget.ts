/*
  The performance budget the World overhaul is held to, written down before any of it is drawn.

  These are not aspirations with a name: each number below is either (a) a gate that already exists and must not
  move (LCP 3,000 ms, CLS 0.1, TBT 300 ms, the `/` script ratchet), or (b) a target this program set for itself
  and records in the PR-0 baseline (`perf-baseline-2026-12-11.json`) so a later run can be compared rather than
  argued with. The distinction is the point: a target that fails is a red build of the design, a gate that moves is
  a bent rule — and `scripts/launch-qa/lighthouse-budgets.mjs` says in its own comment that a ratchet is never
  raised to make a run go green.

  Geometry, motion and focus numbers come from the overhaul plan §4.2–§4.4 and §8. If a later PR needs a different
  number it changes it here, in the same commit as the change that needs it, and the suite says so.
*/

export type WorldBudget = {
  /** What the public corpus holds; the renderer must draw all of it, on every viewport. */
  readonly corpus: { readonly records: number; readonly relations: number; readonly sourceRecords: number; readonly documents: number };
  /** Draw calls per frame, from plan §4.2: fog, layer planes, edges, nodes, focus ring. */
  readonly drawCalls: number;
  /** Vertices per frame, the ceiling the quad-based edge and sprite layers are built to stay under. */
  readonly vertexBudget: number;
  readonly edge: { readonly flowFraction: number; readonly flowSpeedMin: number; readonly flowSpeedMax: number; readonly verticesPerEdge: number };
  readonly node: { readonly baseRadiusPx: number; readonly degreeWeight: number; readonly spriteMinPx: number; readonly spriteMaxPx: number; readonly sourceRadiusPx: number };
  /** Scale from density, not icons: sub-particles around each Source record, and a faint backdrop through the five layer planes. */
  readonly particles: { readonly perSource: number; readonly backdrop: number };
  readonly drift: { readonly yawRadiansPerFrame: number; readonly frameMs: number; readonly pitchAmplitude: number; readonly pitchPeriodMs: number };
  readonly focus: { readonly cycleMs: number; readonly easeMs: number; readonly dim: number; readonly ringWidthPx: number };
  /** Frame and loop ceilings. p95 is measured by the island's own `data-frame-ms`. */
  readonly frames: { readonly desktopP95Ms: number; readonly mobileP95Ms: number; readonly mobileRafCeilingPerMinute: number };
  /** How many entities must be legible at 1440 px (§3.1 success criterion 1). */
  readonly visibleEntities: number;
  /** Existing gates, repeated here so a test can compare them with the files that own them. */
  readonly gates: { readonly lcpMs: number; readonly cls: number; readonly tbtMs: number; readonly homeScriptRatchetBytes: number; readonly lcpTargetMs: number };
};

/*
  The groups the client draws from are exported on their own, with a pure annotation, so a bundler can drop the groups
  (corpus, gates, frames) that only tests read: importing WORLD_BUDGET itself would ship all of it to every visitor.
*/
export const EDGE_BUDGET = /*#__PURE__*/ Object.freeze({ flowFraction: 0.08, flowSpeedMin: 0.3, flowSpeedMax: 0.8, verticesPerEdge: 4 });
export const NODE_BUDGET = /*#__PURE__*/ Object.freeze({ baseRadiusPx: 2.0, degreeWeight: 5.5, spriteMinPx: 2.2, spriteMaxPx: 6, sourceRadiusPx: 1.7 });
export const PARTICLE_BUDGET = /*#__PURE__*/ Object.freeze({ perSource: 7, backdrop: 1_500 });
export const DRIFT_BUDGET = /*#__PURE__*/ Object.freeze({ yawRadiansPerFrame: 0.0025, frameMs: 25, pitchAmplitude: 0.006, pitchPeriodMs: 17_000 });
export const FOCUS_BUDGET = /*#__PURE__*/ Object.freeze({ cycleMs: 6_000, easeMs: 900, dim: 0.35, ringWidthPx: 1.2 });

export const WORLD_BUDGET: WorldBudget = Object.freeze({
  corpus: Object.freeze({ records: 567, relations: 1513, sourceRecords: 92, documents: 31 }),
  drawCalls: 5,
  vertexBudget: 20_000,
  edge: EDGE_BUDGET,
  node: NODE_BUDGET,
  particles: PARTICLE_BUDGET,
  drift: DRIFT_BUDGET,
  focus: FOCUS_BUDGET,
  frames: Object.freeze({ desktopP95Ms: 6, mobileP95Ms: 12, mobileRafCeilingPerMinute: 1_900 }),
  visibleEntities: 300,
  gates: Object.freeze({ lcpMs: 3_000, cls: 0.1, tbtMs: 300, homeScriptRatchetBytes: 166_912, lcpTargetMs: 2_600 }),
});

/** 0.0025 rad per 25 ms, in degrees per second: the single number the plan quotes as 5.7°/s. */
export const driftDegreesPerSecond = (drift = WORLD_BUDGET.drift): number =>
  (drift.yawRadiansPerFrame / (drift.frameMs / 1000)) * (180 / Math.PI);

/**
 * Vertices one frame asks the GPU for, under the plan's own accounting (each sprite counted as a quad, so it stays a
 * ceiling): an indexed quad per edge, one quad per record, per source sub-particle and per backdrop point, and the
 * focus ring as a short triangle fan.
 */
export const worldVerticesPerFrame = (budget: WorldBudget = WORLD_BUDGET): number => {
  const edges = budget.corpus.relations * budget.edge.verticesPerEdge;
  const nodes = budget.corpus.records * 4;
  const particles = (budget.corpus.sourceRecords * budget.particles.perSource + budget.particles.backdrop) * 4;
  const ring = 24;
  return edges + nodes + particles + ring;
};
