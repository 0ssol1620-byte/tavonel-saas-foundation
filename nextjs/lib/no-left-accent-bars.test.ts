import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/*
  No coloured vertical stripe down the left edge of a card, callout, quote or list row.

  A 2-4px bar on one side of an otherwise plain box is the single most recognisable "generated UI"
  tell, and TAVONEL had accumulated about thirty of them (the "On hold for review" card on
  /workspace was the one that got noticed). A status is carried by a dot, a written label, a
  tinted full border and a faint surface tint instead.

  The scan covers every stylesheet under app/ and components/ and fails on:
    - border-left / border-inline-start with a width of 2px or more,
    - border-left-width / border-inline-start-width of 2px or more,
    - an `inset Npx 0 ...` box-shadow with N >= 2 (the same stripe drawn as a shadow).
  1px hairlines are allowed: those are column dividers and tree guides, not accents.
*/

const root = fileURLToPath(new URL("../", import.meta.url));

/** Navigation rails, not cards: the docs table-of-contents marks the current heading on its rail. */
const ALLOWED = new Set(["components/docs/page-toc.module.css"]);

function cssFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...cssFiles(path));
    else if (name.endsWith(".css")) out.push(path);
  }
  return out;
}

const stripComments = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, " "));

const WIDE = "(?:[2-9]|[1-9]\\d+)(?:\\.\\d+)?px";
const PATTERNS: Array<[string, RegExp]> = [
  ["border-left shorthand >= 2px", new RegExp(`border-(?:left|inline-start)\\s*:\\s*${WIDE}`, "g")],
  ["border-left-width >= 2px", new RegExp(`border-(?:left|inline-start)-width\\s*:\\s*${WIDE}`, "g")],
  ["inset box-shadow stripe >= 2px", new RegExp(`box-shadow\\s*:\\s*inset\\s+${WIDE}\\s+0(?:px)?\\b`, "g")],
];

describe("no coloured left-edge accent bars", () => {
  const files = ["app", "components"].flatMap((dir) => cssFiles(join(root, dir)));

  it("finds the stylesheets it is meant to police", () => {
    expect(files.length).toBeGreaterThan(50);
  });

  it("has no left stripe wider than a hairline on any card, callout, quote or row", () => {
    const offenders: string[] = [];
    for (const file of files) {
      const rel = relative(root, file).replace(/\\/g, "/");
      if (ALLOWED.has(rel)) continue;
      const css = stripComments(readFileSync(file, "utf8"));
      for (const [label, pattern] of PATTERNS) {
        for (const match of css.matchAll(pattern)) {
          const line = css.slice(0, match.index).split("\n").length;
          offenders.push(`${rel}:${line} ${label}: ${match[0]}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("keeps the allow-list honest: every allowed file still has a stripe to allow", () => {
    for (const rel of ALLOWED) {
      const css = stripComments(readFileSync(join(root, rel), "utf8"));
      expect(PATTERNS.some(([, pattern]) => new RegExp(pattern.source).test(css)), rel).toBe(true);
    }
  });
});
