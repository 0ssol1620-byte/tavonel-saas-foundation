import type { Camera, WorldLayout } from "@/lib/v34/world-geometry";

/**
 * The hero cinematic's view of the scene: one mesh drawn at several places and sizes. Absent (the default) is one
 * world at scale 1, exactly what every other caller draws. Only WebGL reads it; Canvas2D has no stage.
 */
export type Stage = {
  /** 1 (one world fills the stage) down to 0.125. The camera never moves; the whole scene shrinks, so orbit and depth cues stay intact. */
  scale: number;
  /** How far the model has opened, 0.42..1 (0.26..0.62 on a phone): copies and companies sit at their final bearing times this, so they recede outward as the scale expands. */
  spread: number;
  /** 0..1: how far Act I has condensed the layer axis (x) from a flat sheet into the five planes. */
  build: number;
  /** Centre, size, opacity and detail of each world; `a` 0 is not drawn. Index 0 is the real corpus, the rest copy its mesh. */
  worlds: { x: number; y: number; z: number; s: number; a: number; lod: 0 | 1 | 2 }[];
  /** The faint links from the middle world to the outer companies (Act III). */
  links: boolean;
};

/** What the island needs from either renderer. Both draw the same mesh from `buildMesh`. */
export type WorldRenderer = {
  readonly kind: "webgl" | "canvas2d";
  /** Replaces the scene (layout and focus); `previous` is the focus being eased away from. Redraws on the next `draw`. */
  setScene(layout: WorldLayout, focus: string | null, previous?: string | null): void;
  /** `time` is seconds of running motion (0 for a still frame, so a frozen frame is deterministic); `ease` is 0..1 from the previous focus to the current one (the default, 1, is the focus fully applied; the workspace picture draws that way). */
  draw(camera: Camera, time?: number, ease?: number, stage?: Stage): void;
  /** The most device pixels per CSS pixel the canvas may use; the island lowers it when frames run long. */
  setDprCap(cap: number): void;
  /** What was actually put into the vertex data: records (not the particles around them), relationships. Used for the QA data attributes. */
  stats(): { nodes: number; edges: number };
  /** Releases every listener and GL resource. Safe to call twice. */
  dispose(): void;
};

export type RendererOptions = {
  /** WebGL only: the context was lost. The island drops to Canvas2D on a fresh canvas. */
  onContextLost?: () => void;
};
