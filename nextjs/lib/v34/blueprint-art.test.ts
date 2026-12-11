import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PHOTO_HEIGHT, PHOTO_WIDTH, PHOTOS, PhotoSection, type PhotoName } from "@/components/v34/ui/photo-section";

/*
  The five concept photographs of the V34 blueprint (WO-UI-E): the files are the ones public/art/MANIFEST.json
  names, /research alone still places its own between the hero and the body (the other four routes carry no photo band, PR-9), and each carries a real alt text, an
  intrinsic size (no layout shift) and a caption that says what it is.
*/

const root = fileURLToPath(new URL("../../", import.meta.url));
const manifest = JSON.parse(readFileSync(join(root, "public/art/MANIFEST.json"), "utf8")) as {
  images: { file: string; sha256: string; bytes: number; width: number; height: number }[];
};
const names = Object.keys(PHOTOS) as PhotoName[];
const sha256 = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

describe("public/art", () => {
  it("lists every photograph and its 960-wide variant, and nothing else", () => {
    expect(manifest.images.map((i) => i.file).sort()).toEqual(names.flatMap((n) => [`${n}.webp`, `${n}-960.webp`]).sort());
  });

  it("holds each file at the hash and size the manifest records, under 180 KB", () => {
    for (const image of manifest.images) {
      const path = join(root, "public/art", image.file);
      expect(existsSync(path), image.file).toBe(true);
      expect(sha256(path), image.file).toBe(image.sha256);
      expect(statSync(path).size, image.file).toBe(image.bytes);
      expect(image.bytes, image.file).toBeLessThanOrEqual(180_000);
    }
  });

  it("records the intrinsic size the component declares", () => {
    for (const n of names) {
      const full = manifest.images.find((i) => i.file === `${n}.webp`)!;
      expect([full.width, full.height]).toEqual([PHOTO_WIDTH, PHOTO_HEIGHT]);
    }
  });
});

const routeSource = (name: string) => readFileSync(join(root, "components/v34/routes", name, `${name}.tsx`), "utf8");

/** PR-9: the generated photo band is off these four marketing routes. /research keeps it until the evidence band (#340) replaces it. */
const photoFree = names.filter((n) => n !== "research");

describe("the route bodies", () => {
  for (const name of photoFree) {
    it(`/${name} renders no photo band and imports no photo component`, () => {
      const source = routeSource(name);
      expect(source).not.toContain("PhotoSection");
      expect(source).not.toContain("photo-section");
      expect(source).not.toContain("/art/");
    });
  }

  it("/research places its photograph after the hero and before the body", () => {
    const source = routeSource("research");
    expect(source).toContain(`<PhotoSection name="research" />`);
    expect(source.indexOf("<Hero")).toBeLessThan(source.indexOf(`<PhotoSection name="research"`));
    expect(source.indexOf(`<PhotoSection name="research"`)).toBeLessThan(source.indexOf("<Section"));
  });

  for (const name of names) {
    it(`renders ${name} with a size, a lazy decode, a real alt and a caption that carries the disclosure, with no genre pill`, () => {
      const html = renderToStaticMarkup(createElement(PhotoSection, { name }));
      const img = html.match(/<img\b[^>]*>/)![0];
      expect(img).toContain(`src="/art/${name}.webp"`);
      expect(img).toContain(`/art/${name}-960.webp 960w`);
      expect(img).toContain(`width="${PHOTO_WIDTH}"`);
      expect(img).toContain(`height="${PHOTO_HEIGHT}"`);
      expect(img).toContain('loading="lazy"');
      expect(img).toContain('decoding="async"');
      const alt = img.match(/alt="([^"]*)"/)?.[1] ?? "";
      expect(alt.trim().length).toBeGreaterThan(20);
      expect(html).not.toContain("Concept image");
      expect(PHOTOS[name].caption).toContain("Original concept artwork");
    });
  }

  it("keeps every alt and caption free of defensive wording", () => {
    for (const { alt, caption } of Object.values(PHOTOS)) {
      expect(`${alt} ${caption}`).not.toMatch(/\bnot\b|\bnever\b|disclaimer|customer/i);
    }
  });
});
