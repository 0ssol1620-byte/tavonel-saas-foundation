import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/*
  Taste phase 1: the instrument edge, the motion budget and the type scale.

  Eight reference products (Linear, Cursor, Vercel, Stripe, Raycast, Resend, Palantir, Anthropic) were
  measured into taste canvases, and three disciplines came out of them for the dark instrument
  surfaces: an edge is a 1px inset ring at one of three alphas (9 / 16 / 5 per cent white) and no dark
  surface casts a shadow; a control spends one of four durations and hover moves nothing; and the type
  scale has three weights, 400 / 510 / 590, with tracking a function of the script.

  Each test below is the receipt for one of those claims. The paper side of the site is not touched
  by any of them. Newlines are normalised: CSS is checked out with CRLF on Windows and LF in CI.
*/

const root = fileURLToPath(new URL("../", import.meta.url));
const raw = readFileSync(join(root, "app/tavonel.css"), "utf8").replace(/\r\n/g, "\n");
const css = raw.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "));

/** Every innermost `selector { body }` pair, at-rule wrappers ignored. */
const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({
  selectors: m[1].split(",").map((s) => s.trim().replace(/\s+/g, " ")),
  body: m[2],
}));

const declarations = (name: string) => [...css.matchAll(new RegExp(`(?:^|[\\s;{])${name}\\s*:\\s*([^;}]+)`, "g"))].map((m) => m[1].trim());

describe("taste phase 1", () => {
  it("names the three instrument ring steps once each", () => {
    expect(declarations("--tv-rule-inst")).toEqual(["rgb(255 255 255 / 0.09)"]);
    expect(declarations("--tv-rule-inst-hi")).toEqual(["rgb(255 255 255 / 0.16)"]);
    expect(declarations("--tv-rule-inst-lo")).toEqual(["rgb(255 255 255 / 0.05)"]);
  });

  it("gives every instrument surface a ring, not a border", () => {
    /*
      Two mechanisms, one edge. A chip's children are its own text, so the ring is an inset shadow it
      owns. A panel's children reach its edge (a .panel-head with its own ground, or a gap:1px grid
      whose cells are filled) and would paint over an inset shadow, so the same 1px is drawn as an
      outline at -1px: above the children, following the radius, taking no space.
    */
    const insetRing = [".mini", ".q", ".src", ".frag", ".changelog-filter button", ".ask-result li"];
    const outlined = [".panel", ".chain", ".tiles", ".artifacts", ".chaos", ".reading", ".passes", ".tree"];
    for (const selector of insetRing) {
      const wearsRing = rules.some(
        (rule) =>
          rule.selectors.includes(selector) &&
          /border:\s*1px solid transparent/.test(rule.body) &&
          /box-shadow:\s*inset 0 0 0 1px var\(--tv-rule-inst\)/.test(rule.body),
      );
      expect({ selector, wearsRing }).toEqual({ selector, wearsRing: true });
    }
    for (const selector of outlined) {
      const wearsRing = rules.some(
        (rule) =>
          rule.selectors.includes(selector) &&
          /border:\s*1px solid transparent/.test(rule.body) &&
          /outline:\s*1px solid var\(--tv-rule-inst\)/.test(rule.body) &&
          /outline-offset:\s*-1px/.test(rule.body),
      );
      expect({ selector, wearsRing }).toEqual({ selector, wearsRing: true });
    }
    // The old single hairline is gone from every converted rule, in both spellings.
    const relapse = [...insetRing, ...outlined].filter((selector) =>
      rules.some((rule) => rule.selectors.includes(selector) && /border(-color)?:\s*1px?[^;]*var\(--hairline\)/.test(rule.body)),
    );
    expect(relapse).toEqual([]);
  });

  it("settles the type scale on 400 / 510 / 590", () => {
    expect(declarations("--tv-w-ui")).toEqual(["590"]);
    expect(css).not.toMatch(/"wght"\s*560/);
  });

  it("names the motion budget: 90 / 140 / 200 / 280ms and 4px of travel", () => {
    // The four amounts read the --dur scale, so the one reduced-motion override that zeroes it collapses them too.
    const dur = ["--dur-1", "--dur-2", "--dur-3", "--dur-4"].map((name) => declarations(name)[0]);
    expect(dur).toEqual(["90ms", "140ms", "200ms", "280ms"]);
    const budget = ["--tv-t-press", "--tv-t-hover", "--tv-t-panel", "--tv-t-enter"].map((name) => declarations(name));
    expect(budget).toEqual([["var(--dur-1)"], ["var(--dur-2)"], ["var(--dur-3)"], ["var(--dur-4)"]]);
    expect(declarations("--tv-travel-panel")).toEqual(["4px"]);
  });

  it("presses to 0.98 and never moves anything on hover", () => {
    const press = rules.find((rule) => rule.selectors.includes(".btn:active"));
    expect(press?.body).toMatch(/transform:\s*scale\(0\.98\)/);
    // One press depth: three .97 rules and one .98 was four opinions, and the budget names one.
    expect(css).not.toMatch(/scale\(0\.97\)/);
    const hoverMoves = rules.filter((rule) => rule.selectors.some((s) => s.includes(":hover")) && /\btransform\s*:/.test(rule.body));
    expect(hoverMoves.map((rule) => rule.selectors.join(", "))).toEqual([]);
  });

  it("lands on the end state under reduced motion, and Hangul keeps its own tracking", () => {
    const at = [...css.matchAll(/@media[^{]*prefers-reduced-motion:\s*reduce[^{]*\{/g)];
    expect(at).toHaveLength(1);
    let depth = 1;
    let end = (at[0].index ?? 0) + at[0][0].length;
    while (depth > 0 && end < css.length) depth += css[end++] === "{" ? 1 : css[end - 1] === "}" ? -1 : 0;
    const block = css.slice((at[0].index ?? 0) + at[0][0].length, end);
    expect(block).toMatch(/--dur-1:\s*0ms/);
    expect(block).toMatch(/--tv-t-move:\s*0ms/);
    const korean = rules.find((rule) => rule.selectors.includes('[lang|="ko"]'));
    expect(korean?.body).toMatch(/--tv-track-display:\s*-0\.012em/);
    expect(korean?.body).toMatch(/--tv-track-label:\s*0\s*;/);
  });
});
