import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CompilerBody } from "@/components/v34/routes/compiler/compiler";
import { PlatformBody } from "@/components/v34/routes/platform/platform";

/*
  Guards for the inline SVG diagrams on /compiler and /platform (components/v34/ui/diagram.*, and
  the two *-art.tsx files). They hold the rules that keep a drawing honest: every drawing is
  labelled for a screen reader, carries no figure, takes its colours from tokens, and has no
  accent bar on an edge.
*/

const root = fileURLToPath(new URL("../../", import.meta.url));
const read = (path: string) => readFileSync(join(root, path), "utf8");
const strip = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/.*$/gm, "$1");

const artFiles = [
  "components/v34/routes/compiler/compiler-diagrams-art.tsx",
  "components/v34/routes/platform/platform-diagrams-art.tsx",
  "components/v34/ui/diagram.tsx",
];
const sheet = strip(read("components/v34/ui/diagram.module.css"));

describe.each([
  ["compiler", CompilerBody],
  ["platform", PlatformBody],
])("the %s diagrams", (_name, Body) => {
  const html = renderToStaticMarkup(createElement(Body));
  const svgs = [...html.matchAll(/<svg\b[^>]*>/g)].map((m) => m[0]);

  it("draws two diagrams, each as a wide and a tall drawing", () => {
    expect(svgs).toHaveLength(4);
  });

  it("gives every drawing role=img and a spoken label of a real sentence", () => {
    for (const tag of svgs) {
      expect(tag).toContain('role="img"');
      const label = /aria-label="([^"]*)"/.exec(tag)?.[1] ?? "";
      expect(label.length, tag).toBeGreaterThan(40);
      expect(label).not.toMatch(/undefined|NaN|\[object/);
    }
  });

  it("labels the wide and the tall drawing of one diagram identically, so a reader hears it once", () => {
    const labels = svgs.map((tag) => /aria-label="([^"]*)"/.exec(tag)![1]);
    expect(labels[0]).toBe(labels[1]);
    expect(labels[2]).toBe(labels[3]);
    expect(labels[0]).not.toBe(labels[2]);
  });

  it("leaves room beside a page-wide drawing, so no box or label touches the frame", () => {
    for (const tag of svgs.filter((t) => /viewBox="[^"]* (?:220|210)"/.test(t))) {
      expect(tag).toMatch(/viewBox="-32 0 1024 /);
    }
  });

  it("sits in a figure with a caption", () => {
    expect(html.match(/<figure\b/g)!.length).toBeGreaterThanOrEqual(2);
    expect(html.match(/<figcaption\b/g)!.length).toBeGreaterThanOrEqual(2);
  });

  it("prints no digit inside a drawing: no figure, no KPI", () => {
    for (const [svg] of html.matchAll(/<svg\b[\s\S]*?<\/svg>/g)) {
      const text = [...svg.matchAll(/<(?:text|tspan)\b[^>]*>([^<]*)</g)].map((m) => m[1]).join(" ");
      expect(text).not.toMatch(/\d/);
      expect(text.length).toBeGreaterThan(0);
    }
  });
});

describe("the diagram sources", () => {
  it("use no colour literal and read only V34 tokens", () => {
    for (const file of [...artFiles, "components/v34/ui/diagram.module.css"]) {
      const text = strip(read(file));
      expect(text, file).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
      expect(text, file).not.toMatch(/\b(?:rgba?|hsla?|oklch|color-mix)\(/i);
    }
    for (const [, name] of sheet.matchAll(/var\(\s*(--[\w-]+)/g)) expect(name).toMatch(/^--v34-/);
  });

  it("draw the mint from the lime token and the ground from the deep ground token", () => {
    expect(sheet).toContain("var(--v34-lime)");
    expect(sheet).toMatch(/\.ground \{[^}]*background: var\(--v34-d-ground\)/);
  });

  it("put no accent bar on an edge: no left or right border, no inline-start rule", () => {
    expect(sheet).not.toMatch(/border-(?:left|right|inline-start|inline-end)\b/);
    for (const file of artFiles) expect(strip(read(file)), file).not.toMatch(/border-(?:left|right)|borderLeft|borderRight/);
  });

  it("set a foreground wherever they paint a background, and keep a forced-colours rule", () => {
    for (const [, selector, body] of sheet.matchAll(/([^{}@][^{}]*)\{([^{}]*)\}/g)) {
      if (/(?:^|;|\s)background(?:-color)?\s*:/.test(body!)) expect(body, selector!.trim()).toMatch(/(?:^|;|\s)color\s*:/);
    }
    expect(sheet).toContain("@media (forced-colors: active)");
  });

  it("do not move and do not hide overflow", () => {
    expect(sheet).not.toMatch(/\b(?:animation|transition|@keyframes)\b/);
    expect(sheet).not.toMatch(/overflow(?:-[xy])?\s*:\s*hidden/);
  });
});
