import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/*
  PR-10 dead-code cleanup: the five V34 blueprint concept photographs (WO-UI-E) left the
  marketing routes in PR-9, and the component, its stylesheet and the public/art files
  (10 webp + MANIFEST.json) left the repository with them. What remains is the guard:
  no route body may bring a photo band back, and the deleted paths stay deleted.
*/

const root = fileURLToPath(new URL("../../", import.meta.url));
const routes = ["personal", "creators", "realestate", "research", "trading"] as const;

describe("the retired blueprint photographs", () => {
  it("keeps the component, its stylesheet and the art files out of the repository", () => {
    expect(existsSync(join(root, "components/v34/ui/photo-section.tsx"))).toBe(false);
    expect(existsSync(join(root, "components/v34/ui/photo-section.module.css"))).toBe(false);
    expect(existsSync(join(root, "public/art"))).toBe(false);
  });

  for (const name of routes) {
    it(`/${name} renders no photo band and imports no photo component`, () => {
      const source = readFileSync(join(root, "components/v34/routes", name, `${name}.tsx`), "utf8");
      expect(source).not.toContain("PhotoSection");
      expect(source).not.toContain("photo-section");
      expect(source).not.toContain("/art/");
    });
  }
});
