import type { Camera, WorldLayout } from "@/lib/v34/world-geometry";

/** What the island needs from either renderer. Both draw the same mesh from `buildMesh`. */
export type WorldRenderer = {
  readonly kind: "webgl" | "canvas2d";
  /** Replaces the scene (layout and focus); `previous` is the focus being eased away from. Redraws on the next `draw`. */
  setScene(layout: WorldLayout, focus: string | null, previous?: string | null): void;
  /** `time` is seconds of running motion (0 for a still frame, so a frozen frame is deterministic); `ease` is 0..1 from the previous focus to the current one (the default, 1, is the focus fully applied; the workspace picture draws that way). */
  draw(camera: Camera, time?: number, ease?: number): void;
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
