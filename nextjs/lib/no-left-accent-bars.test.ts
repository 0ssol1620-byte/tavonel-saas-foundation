import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/*
  No coloured vertical stripe down the left edge of a card, callout, quote or list row.

  A 2-4px bar on one side of an otherwise plain box is the single most recognisable "generated UI"
  tell, and TAVONEL had accumulated about thirty of them (the "On hold for review" card on
  /workspace and the "01 Answer" step of the Home proof trace were the ones that got noticed). A
  status is carried by a dot, a written label, a tinted full border and a faint surface tint instead.

  The scan covers every stylesheet under app/ and components/, rule by rule, and fails on:
    - border-left / border-inline-start (shorthand or -width) of 2px / 0.125rem or more,
    - a box-shadow layer that is a hard side stripe, `inset Npx 0 0 ...` or `-Npx 0 0 ...`, in px,
      rem or em, wherever it sits in a comma list,
    - an absolutely positioned left-edge bar: left / inset-inline-start 0, a 2-6px width and a
      full-height span (height 100%, or top and bottom 0).
  1px hairlines are allowed (column dividers, tree guides). So is the CSS-triangle disclosure marker,
  whose wide border-inline-start sits beside transparent border-block edges: that draws an arrow.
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

/** 2px and up, or 0.125rem/em and up. */
const WIDE = "(?:(?:[2-9]|[1-9]\\d+)(?:\\.\\d+)?px|(?:0?\\.1[2-9]\\d*|0?\\.[2-9]\\d*|[1-9]\\d*(?:\\.\\d+)?)(?:rem|em))";
const WIDE_RE = new RegExp(`^${WIDE}$`);
const BORDER_LEFT = new RegExp(`(?:^|[;\\s])border-(?:left|inline-start)(?:-width)?\\s*:\\s*${WIDE}(?![\\w.])`, "g");
const DISCLOSURE_TRIANGLE = /border-(?:block|top|bottom)(?:-[a-z]+)?\s*:[^;]*transparent/;

/** Split on commas that are not inside parentheses (a box-shadow list). */
function topLevelList(value: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = "";
  for (const ch of value) {
    if (ch === "(") depth += 1;
    if (ch === ")") depth -= 1;
    if (ch === "," && depth === 0) {
      parts.push(current);
      current = "";
    } else current += ch;
  }
  parts.push(current);
  return parts.map((part) => part.trim());
}

/** A side stripe is a shadow layer with a wide x offset and no y offset and no blur. */
function shadowStripe(layer: string): boolean {
  const tokens = layer.replace(/\([^)]*\)/g, "c").split(/\s+/).filter(Boolean);
  const inset = tokens[0] === "inset";
  const lengths = tokens.filter((token) => /^-?[\d.]+(?:px|rem|em)?$/.test(token));
  if (lengths.length < 3) return false;
  const [x, y, blur] = lengths;
  if (parseFloat(y) !== 0 || parseFloat(blur) !== 0) return false;
  const width = x.replace(/^-/, "");
  return inset ? WIDE_RE.test(width) : x.startsWith("-") && WIDE_RE.test(width);
}

export function leftStripesIn(rawCss: string): string[] {
  const css = stripComments(rawCss);
  const found: string[] = [];
  for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const body = match[2];
    const line = css.slice(0, (match.index ?? 0) + match[1].length).split("\n").length;
    const report = (label: string, text: string) => found.push(`line ${line} ${label}: ${text.trim().replace(/\s+/g, " ")}`);
    if (!DISCLOSURE_TRIANGLE.test(body)) {
      for (const hit of body.matchAll(BORDER_LEFT)) report("border-left >= 2px", hit[0].replace(/^[;\s]/, ""));
    }
    for (const decl of body.matchAll(/box-shadow\s*:\s*([^;]+)/g)) {
      for (const layer of topLevelList(decl[1])) if (shadowStripe(layer)) report("side-stripe box-shadow", layer);
    }
    const leftEdge = /(?:^|[;\s])(?:left|inset-inline-start)\s*:\s*0(?:px)?\s*(?:;|$)/.test(body);
    const narrow = /(?:^|[;\s])width\s*:\s*(?:[2-6]px|0?\.(?:1[2-9]|[2-3]\d*)\d*rem)\s*(?:;|$)/.test(body);
    const fullHeight =
      /height\s*:\s*100%/.test(body) || (/(?:^|[;\s])top\s*:\s*0/.test(body) && /(?:^|[;\s])bottom\s*:\s*0/.test(body));
    if (leftEdge && narrow && fullHeight) report("absolute left-edge bar", match[1]);
  }
  return found;
}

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
      for (const hit of leftStripesIn(readFileSync(file, "utf8"))) offenders.push(`${rel} ${hit}`);
    }
    expect(offenders).toEqual([]);
  });

  it("keeps the allow-list honest: every allowed file still has a stripe to allow", () => {
    for (const rel of ALLOWED) {
      expect(leftStripesIn(readFileSync(join(root, rel), "utf8")).length, rel).toBeGreaterThan(0);
    }
  });

  it("recognises each way a left stripe gets drawn", () => {
    const bad = [
      ".a { border-left: 3px solid red; }",
      ".a { border-inline-start: 0.25rem solid red; }",
      ".a { border-left-width: 4px; }",
      ".a { box-shadow: inset 3px 0 0 var(--x); }",
      ".a { box-shadow: 0 0 0 1px #fff, inset 0.25rem 0 0 var(--x); }",
      ".a { box-shadow: -3px 0 0 var(--x); }",
      '.a::before { content: ""; position: absolute; left: 0; top: 0; bottom: 0; width: 3px; background: red; }',
      ".a::before { position: absolute; inset-inline-start: 0; height: 100%; width: 0.25rem; }",
    ];
    for (const css of bad) expect(leftStripesIn(css), css).not.toEqual([]);
  });

  it("leaves hairlines, a bottom rule, an arrow marker and a top-edge glow alone", () => {
    const fine = [
      ".a { border-left: 1px solid var(--hairline); }",
      ".a { border-left: 0; border-top: 1px solid var(--hairline); }",
      ".a { border-bottom: 3px solid red; }",
      '.a::before { content: ""; border-block: 0.3125rem solid transparent; border-inline-start: 0.5rem solid var(--ink); }',
      ".a { box-shadow: 0 0 0 1px var(--x), 0 34px 90px var(--y); }",
      ".a { box-shadow: inset 0 -3px 0 var(--x); }",
      ".a::before { position: absolute; top: -1px; left: 20%; width: 60%; height: 1px; }",
    ];
    for (const css of fine) expect(leftStripesIn(css), css).toEqual([]);
  });
});
