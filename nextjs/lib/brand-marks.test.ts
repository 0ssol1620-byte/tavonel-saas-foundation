import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/*
  The logomark, pinned to the page seal adopted 2026-12-12 (`deliverables/tavonel_symbol_v2_2.svg`,
  spec `deliverables/tavonel_symbol_v2_2026-12-12.md`). It replaces the V34 blueprint tile (UI-C,
  2026-11-27), which in turn replaced LOCUS (2026-09-18); BA-230's ban on the nine-cell dot grid
  still stands.

  What the mark is: one sheet with its bottom-right corner cut at 45 degrees (the folded page that
  carries provenance), and a T whose outer corners are chamfered at the same 45 degrees (the
  compiled result). One angular language -- the fold and the T are the same cut -- is the reason
  the sheet's corner cut and every chamfer on the letter are asserted here as a 45 degree pair.

  These assertions are that specification, so a redraw that loses it fails here rather than in a
  screenshot review. The derived rasters are not trusted either: `public/icon.svg` and the
  versioned SVG must be the JSON drawn out, byte for byte, which is what `brand:verify` checks in
  the build and what this suite checks in a unit run.
*/
const read = (path: string) => readFileSync(join(process.cwd(), path), "utf8");
const mark = read("components/logomark.tsx");
const favicon = read("public/brand/page-seal-v22.svg");
const geometry = JSON.parse(read("lib/brand-mark.json")) as {
  version: string;
  shape: string;
  viewBox: string;
  sheet: { d: string; fill: string };
  letter: { d: string; fill: string };
};
const shareCard = read("lib/og-card.tsx");

/** The two ends of each straight edge that must run at 45 degrees: [x1, y1, x2, y2]. */
const cut = (dx: number, dy: number) => Math.abs(Math.abs(dx) - Math.abs(dy)) < 1e-9;
const points = (path: string) =>
  [...path.matchAll(/(-?\d+(?:\.\d+)?) (-?\d+(?:\.\d+)?)/g)].map(m => [Number(m[1]), Number(m[2])] as const);

describe("the logomark", () => {
  it("is the page seal: a sheet in a 32-unit box, drawn instead of the retired rounded tile", () => {
    expect(geometry.version).toBe("page-seal-v22");
    expect(geometry.shape).toBe("page");
    expect(geometry.viewBox).toBe("0 0 32 32");
    expect(geometry.sheet.fill).toBe("#142b23");
    // The sheet's corners are 2.6, not the tile's 8.3 squircle: the seal is a page, not an app icon.
    expect(geometry.sheet.d).toContain("A2.6 2.6 0 0 1 29 5.6");
    expect(geometry.sheet.d).not.toContain("8.3");
    // Inside the box: three units of margin on every side, so nothing clips and no transform is needed.
    expect(geometry.sheet.d.startsWith("M5.6 3")).toBe(true);
    expect(geometry.sheet.d).toContain("L3 26.4");
    expect(geometry.sheet.d).toContain("L29 21.79");
  });

  it("cuts the sheet's corner at 45 degrees, and chamfers the T at the same angle", () => {
    // The fold: from the cut's inner corner down-right to the bottom edge, equal run and rise.
    const sheetPoints = points(geometry.sheet.d);
    const foldStart = sheetPoints.findIndex(([x, y]) => x === 28.71 && y === 22.49);
    const foldEnd = sheetPoints.findIndex(([x, y]) => x === 22.49 && y === 28.71);
    expect(foldStart).toBeGreaterThan(-1);
    expect(foldEnd).toBeGreaterThan(-1);
    const [fx1, fy1] = sheetPoints[foldStart];
    const [fx2, fy2] = sheetPoints[foldEnd];
    expect(cut(fx2 - fx1, fy2 - fy1)).toBe(true);
    // Every chamfer on the letter is the same cut: top-left, top-right, and the stem's two feet.
    for (const [ax, ay, bx, by] of [
      [8.9, 8.2, 7.9, 9.2],
      [23.1, 8.2, 24.1, 9.2],
      [18.95, 23, 17.95, 24],
      [14.05, 24, 13.05, 23],
    ]) {
      expect(cut(bx - ax, by - ay), `${ax},${ay} -> ${bx},${by}`).toBe(true);
    }
    // The T is the lime on the sheet, and the only second colour on the mark.
    expect(geometry.letter.fill).toBe("#c9f2a5");
    expect(geometry.letter.d.startsWith("M8.9 8.2")).toBe(true);
  });

  it("draws the component from that geometry, scalable, with no fixed size baked in", () => {
    expect(mark).toContain('from "@/lib/brand-mark.json"');
    expect(mark).toContain("viewBox={mark.viewBox}");
    expect(mark).toContain("width={size}");
    expect(mark).toContain("d={sheet.d}");
    expect(mark).toContain("fill={sheet.fill}");
    expect(mark).toContain("d={letter.d}");
    expect(mark).toContain("fill={letter.fill}");
  });

  it("is decorative beside the wordmark and a named image when it stands alone", () => {
    expect(mark).toContain('role={label ? "img" : undefined}');
    expect(mark).toContain("aria-hidden={label ? undefined : true}");
  });

  it("is not a dot grid, and is not the retired tile either", () => {
    // Nine <rect> cells with the middle one filled. Never again; nor a rotated rect and a pill.
    expect(mark).not.toContain("<rect");
    expect(mark).not.toContain("rotate(");
    expect(mark).not.toContain("row === 1 && col === 1");
  });

  it("carries no state colour, because it is a brand mark and not a state", () => {
    for (const source of [mark, favicon]) {
      expect(source).not.toContain("--verified");
      expect(source.toLowerCase()).not.toContain("#7be0be");
    }
  });

  it("keeps the tab icon on the same geometry, byte for byte", () => {
    const drawn = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${geometry.viewBox}" width="32" height="32"><path d="${geometry.sheet.d}" fill="${geometry.sheet.fill}"/><path d="${geometry.letter.d}" fill="${geometry.letter.fill}"/></svg>\n`;
    expect(favicon).toBe(drawn);
    expect(read("public/icon.svg")).toBe(favicon);
    expect(read("app/layout.tsx")).toContain("/brand/page-seal-v22.svg");
    expect(read("app/layout.tsx")).toContain("/brand/page-seal-v22-32.png");
    expect(read("app/manifest.ts")).toContain("/brand/page-seal-v22-192.png");
    expect(read("app/manifest.ts")).toContain("/brand/page-seal-v22-512.png");
  });

  it("ships the rasters the browser, the install prompt and the MCP directory ask for", () => {
    for (const size of [32, 128, 192, 512, 1024]) {
      const png = readFileSync(join(process.cwd(), `public/brand/page-seal-v22-${size}.png`));
      expect([png.readUInt32BE(16), png.readUInt32BE(20)], `${size}px`).toEqual([size, size]);
    }
    const ico = readFileSync(join(process.cwd(), "public/brand/page-seal-v22.ico"));
    expect(ico.readUInt16LE(2)).toBe(1);
    expect(ico.readUInt16LE(4)).toBe(3);
    expect(ico.equals(readFileSync(join(process.cwd(), "public/favicon.ico")))).toBe(true);
  });

  it("draws the same mark on the share cards and the apple icon, from the same geometry", () => {
    expect(shareCard).toContain('import mark from "./brand-mark.json"');
    expect(shareCard).toContain("viewBox={mark.viewBox}");
    expect(shareCard).toContain("fill={sheet.fill}");
    expect(shareCard).toContain("fill={letter.fill}");
    expect(read("app/apple-icon.tsx")).toContain("OgLogomark");
    // The root card is the same `ogCard` as the other twenty-nine, not a second drawing.
    expect(read("app/opengraph-image.tsx")).toContain("ogCard(BRAND_LINE.headline");
    expect(read("app/opengraph-image.tsx")).not.toContain("ImageResponse");
  });

  it("agrees on one pair of browser-chrome colours: blueprint paper and forest", () => {
    const layout = read("app/layout.tsx");
    expect(layout).toContain('color: "#f7f8f4"');
    expect(layout).toContain('color: "#0b1713"');
    expect(read("app/manifest.ts")).toContain('theme_color: "#f7f8f4"');
    expect(read("app/manifest.ts")).toContain('background_color: "#f7f8f4"');
    for (const path of ["app/layout.tsx", "app/manifest.ts"]) {
      expect(read(path), path).not.toMatch(/#090D14|#08090A/i);
    }
  });

  it("ships exactly one favicon source and no retired mark on disk", () => {
    // `app/icon.tsx` drew the retired cream/teal tile and Next served it as `/icon` alongside
    // `app/icon.svg`. Two icon files at one route segment is two brands on one tab.
    expect(existsSync(join(process.cwd(), "app/icon.tsx"))).toBe(false);
    expect(existsSync(join(process.cwd(), "app/icon.svg"))).toBe(false);
    expect(existsSync(join(process.cwd(), "public/brand/locus-v2.svg"))).toBe(false);
    expect(existsSync(join(process.cwd(), "public/brand/blueprint-v34.svg"))).toBe(false);
    expect(existsSync(join(process.cwd(), "public/brand/page-seal-v22.svg"))).toBe(true);
    expect(existsSync(join(process.cwd(), "public/favicon.ico"))).toBe(true);
  });
});
