/*
  What only the Canvas2D renderer and the static SVG draw with: the glow and page-glyph sprites, the depth
  curves and the rounding they share. Kept out of world-geometry.ts so the WebGL path (which has its own GLSL
  copy of these numbers) and the island do not ship them. Pure functions, no imports.
*/

export const f1 = (n: number) => (Math.round(n * 10) / 10).toString();

export const smoothstep = (a: number, b: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/** The page glyph at a nominal size: 8 is 7 x 9 px, and 12 (focused) is 10.5 x 13.5 px. */
export function glyphSize(size: number): { w: number; h: number } {
  return { w: size * 0.875, h: size * 1.125 };
}

/** The halo's radius is this many times the node's radius. */
export const GLOW_SPREAD = 1.6;

/** A page glyph shrinks less than a glow, so it stays readable as a page: never under 0.8 of its size. */
export const glyphUnit = (unit: number): number => Math.max(0.8, unit);

/** A glow's alpha at `t` (0 at the centre, 1 at the halo's edge): 1 in the middle, a smoothstep falloff, squared so the halo stays faint and a dense layer does not fuse. */
export const glowAlpha = (t: number): number => (1 - smoothstep(0, 1, t)) ** 2;

/** A record nearer or farther than the default camera distance grows or shrinks by up to a quarter. */
export const depthScale = (w: number): number => Math.min(1.25, Math.max(0.8, 10.5 / w));

/** Brightness by view depth: full up to 9 units away, half from 14. */
export const depthLight = (w: number): number => Math.min(1, Math.max(0.5, 1 - (w - 9) * 0.1));

/** The page glyph's corner fold (a share of its height), text lines (shares of its height) and their inset, shared by the SVG and the Canvas2D sprite. */
export const GLYPH = { fold: 0.256, lines: [0.5, 0.72], inset: 1.2 } as const;

/** The page glyph's corner fold and text lines at (x, y), as three path fragments: the cut corner, the folded flap, the lines. */
export function glyphDetail(x: number, y: number, w: number, h: number): { cut: string; flap: string; lines: string } {
  const f = h * GLYPH.fold;
  const left = x - w / 2;
  const top = y - h / 2;
  const right = x + w / 2;
  return {
    cut: `M${f1(right - f)},${f1(top)}h${f1(f)}v${f1(f)}z`,
    flap: `M${f1(right - f)},${f1(top)}v${f1(f)}h${f1(f)}z`,
    lines: GLYPH.lines.map((t) => `M${f1(left + GLYPH.inset)},${f1(top + t * h)}H${f1(right - GLYPH.inset)}`).join(""),
  };
}
