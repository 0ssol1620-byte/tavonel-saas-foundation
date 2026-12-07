import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { V36_LEGACY_ROUTES, V36_SCREENS, V36_TRUTH_STATES } from "./route-map";

const root = join(__dirname, "..", "..");
const shell = readFileSync(join(root, "components", "workspace-ultimate-shell.tsx"), "utf8");

const titles = shell.slice(shell.indexOf("export const SURFACE_TITLES"));

/** A path is real when a page.tsx serves it, or it is a workspace surface in SURFACE_TITLES. */
function resolves(path: string): boolean {
  if (path === "/") return existsSync(join(root, "app", "page.tsx"));
  const parts = path.split("/").filter(Boolean);
  if (parts[0] === "workspace" && parts.length === 2) return new RegExp(`^  ${parts[1]}: "`, "m").test(titles);
  return existsSync(join(root, "app", ...parts, "page.tsx"));
}

describe("V36 route map (W36-22)", () => {
  it("holds all 49 inherited routes exactly once", () => {
    expect(V36_LEGACY_ROUTES).toHaveLength(49);
    expect(new Set(V36_LEGACY_ROUTES.map((r) => r.name)).size).toBe(49);
  });

  it("points every inherited route at a page that exists", () => {
    const missing = V36_LEGACY_ROUTES.filter((r) => !resolves(r.path)).map((r) => `${r.name} -> ${r.path}`);
    expect(missing).toEqual([]);
  });

  it("covers the sixteen V36 screens with existing routes only", () => {
    expect(V36_SCREENS).toHaveLength(16);
    expect(new Set(V36_SCREENS.map((s) => s.id)).size).toBe(16);
    const missing = V36_SCREENS.flatMap((s) => s.routes.filter((p) => !resolves(p)).map((p) => `${s.id} -> ${p}`));
    expect(missing).toEqual([]);
  });

  it("states a gap whenever coverage is not complete, and never claims past CODE", () => {
    const ceiling = V36_TRUTH_STATES.indexOf("CODE");
    for (const s of V36_SCREENS) {
      expect(s.gap === "", `${s.id} gap text`).toBe(s.coverage === "present");
      expect(V36_TRUTH_STATES.indexOf(s.evidence), `${s.id} evidence`).toBeLessThanOrEqual(ceiling);
    }
  });
});
