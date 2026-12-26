import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DEEP_THEME_COLOR } from "./route-metadata";

/*
  The contrast contract of components/v34/tokens.module.css (U46), computed from the file rather
  than restated: the sheet is parsed, every surface class is resolved to a background and a
  foreground, and each pair below is measured with the WCAG 2.x relative-luminance formula.
  Body text must reach 4.5:1. Large text and non-text controls (borders, focus rings) must reach
  3:1. The lists are explicit on purpose: adding a surface or a control without adding its pair
  fails the coverage test at the end.
*/

const root = fileURLToPath(new URL("../../", import.meta.url));
const v34Dir = join(root, "components/v34");
const tokensPath = join(v34Dir, "tokens.module.css");

const stripComments = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, "");

/** Removes every at-rule block (with nested braces) so only top-level rules remain. */
function stripAtRules(css: string): string {
  let out = "";
  for (let i = 0; i < css.length; i += 1) {
    if (css[i] !== "@") { out += css[i]; continue; }
    const open = css.indexOf("{", i);
    if (open === -1) break;
    let depth = 1;
    let j = open + 1;
    while (j < css.length && depth > 0) {
      if (css[j] === "{") depth += 1;
      else if (css[j] === "}") depth -= 1;
      j += 1;
    }
    i = j - 1;
  }
  return out;
}

const source = stripComments(readFileSync(tokensPath, "utf8").replace(/\r\n/g, "\n"));
const topLevel = stripAtRules(source);

type Decls = Map<string, string>;

function declarations(body: string): Decls {
  const map: Decls = new Map();
  for (const match of body.matchAll(/([\w-]+)\s*:\s*([^;]+);/g)) map.set(match[1], match[2].trim());
  return map;
}

/** Declarations per class, merged in file order across every rule whose selector list names it. */
function classDeclarations(css: string): Map<string, Decls> {
  const classes = new Map<string, Decls>();
  for (const rule of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const body = declarations(rule[2]);
    for (const selector of rule[1].split(",").map((part) => part.trim())) {
      if (!/^\.[A-Za-z][\w-]*$/.test(selector)) continue;
      const name = selector.slice(1);
      const merged = classes.get(name) ?? new Map();
      for (const [key, value] of body) merged.set(key, value);
      classes.set(name, merged);
    }
  }
  return classes;
}

const classes = classDeclarations(topLevel);
const siteBlock = classes.get("site");
if (!siteBlock) throw new Error("tokens.module.css has no .site block");
const site: Decls = siteBlock;
const tokenValue = (name: string): string => {
  const value = site.get(name);
  if (!value) throw new Error(`${name} is not declared on .site`);
  return value;
};

/** A value as a list of hex colours, following var() through the surface's own role variables first, then .site. */
function hexes(value: string, surface?: string, depth = 0): string[] {
  if (depth > 8) throw new Error(`var() cycle in ${value}`);
  const own = surface ? classes.get(surface) : undefined;
  const resolved = value.replace(/var\((--[\w-]+)\)/g, (_all, name: string) => own?.get(name) ?? site.get(name) ?? `unresolved(${name})`);
  if (resolved.includes("var(") || resolved.includes("unresolved(")) return hexes(resolved, surface, depth + 1);
  return [...new Set([...resolved.matchAll(/#[0-9a-fA-F]{6}\b/g)].map((m) => m[0].toLowerCase()))];
}

const hex1 = (value: string, surface?: string): string => {
  const found = hexes(value, surface);
  if (found.length !== 1) throw new Error(`"${value}" resolves to ${found.length} colours`);
  return found[0];
};

const channel = (c: number) => (c / 255 <= 0.03928 ? c / 255 / 12.92 : ((c / 255 + 0.055) / 1.055) ** 2.4);
const luminance = (hex: string) => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
};
const contrast = (a: string, b: string) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

const TEXT = 4.5;
const LARGE_OR_CONTROL = 3;

describe("the scanner this contract stands on", () => {
  it("computes the published WCAG ratios", () => {
    expect(contrast("#000000", "#ffffff")).toBeCloseTo(21, 5);
    expect(contrast("#18241e", "#f7f8f4")).toBeCloseTo(15.03, 1);
    expect(contrast("#a0afa5", "#f7f8f4")).toBeCloseTo(2.15, 1);
  });

  it("reads the stylesheet: tokens, surfaces and at-rules", () => {
    expect(site.get("--v34-ink")).toBe("#18241e");
    expect(classes.has("paper")).toBe(true);
    expect(classes.has("heroHome")).toBe(true);
    expect(topLevel).not.toContain("@media");
  });
});

describe("the declared palette", () => {
  /* Architecture 3.2, token table. A value changes here and in the sheet together, with its pairs re-measured. */
  const PALETTE: Record<string, string> = {
    "--v34-ink": "#18241e", "--v34-muted": "#465b4e", "--v34-body": "#3e5145", "--v34-label": "#415d4b", "--v34-link": "#205135",
    "--v34-paper": "#f7f8f4", "--v34-white": "#ffffff", "--v34-green": "#ebf0e7", "--v34-line": "#d8ded5", "--v34-rule": "#cbd3c8",
    "--v34-forest": "#0b1713", "--v34-dark": "#102922", "--v34-on-dark": "#eff6ef", "--v34-on-dark-muted": "#b8ccc0",
    "--v34-lime": "#6cf4c3", "--v34-lime-ink": "#062219", "--v34-step-bg": "#143629", "--v34-step-small": "#c8e6d3",
    "--v34-header-btn": "#0b1b15", "--v34-header-btn-hover": "#245338", "--v34-cases": "#e9eee4", "--v34-connect": "#10281e",
    "--v34-final": "#cce7bc", "--v34-world": "#07100e", "--v34-route-foot": "#e5ede0", "--v34-bridge": "#e6ece3",
    "--v34-focus": "#4880ba", "--v34-focus-dark": "#8ae0bc", "--v34-error": "#952d2b", "--v34-ok": "#256b39",
    "--v34-disabled-fg": "#52665a", "--v34-disabled-bg": "#e7ebe5",
  };

  it.each(Object.entries(PALETTE))("%s is %s", (name, value) => {
    expect(site.get(name)).toBe(value);
  });

  it("keeps the shell width at the architecture's 1260px", () => {
    expect(site.get("--v34-max")).toBe("1260px");
  });

  it("caps each display size's lower bound by viewport width, so the longest word fits at 320px", () => {
    for (const name of ["--v34-h1-home", "--v34-h1-sub", "--v34-h1-split", "--v34-h2"]) {
      expect(site.get(name), name).toMatch(/clamp\(min\(/);
    }
  });

  it("holds the 12px floor on the small type tokens", () => {
    expect(site.get("--v34-eyebrow")).toBe("0.75rem");
    expect(parseFloat(tokenValue("--v34-small"))).toBeGreaterThanOrEqual(0.75);
  });
});

describe("the dark palette (stage 0a, read by one surface only: .deep, the dark chrome of stage 1)", () => {
  /* Decision: lime/forest identity kept, ground #0b1012, Paper only for the raw-evidence viewer. */
  const DARK: Record<string, string> = {
    "--v34-d-ground": "#0b1012", "--v34-d-panel": "#0e0f11", "--v34-d-ink": "#f7f8f8", "--v34-d-ink-2": "#d0d6e0", "--v34-d-ink-3": "#9aa1ab",
    "--v34-d-signal": "#6cf4c3", "--v34-d-error": "#fb7185", "--v34-d-ok": "#86efac", "--v34-d-link": "#6cf4c3", "--v34-d-info": "#93c5fd", "--v34-d-control-border": "#6b7280",
  };
  const HAIRLINES: Record<string, string> = {
    "--v34-d-hair-05": "rgb(255 255 255 / 0.05)", "--v34-d-hair-08": "rgb(255 255 255 / 0.08)", "--v34-d-hair-16": "rgb(255 255 255 / 0.16)",
  };
  const grounds = ["--v34-d-ground", "--v34-d-panel"];

  it.each(Object.entries({ ...DARK, ...HAIRLINES }))("%s is %s", (name, value) => {
    expect(site.get(name)).toBe(value);
  });

  it("holds the three ink levels at 4.5:1 on both dark grounds", () => {
    for (const ink of ["--v34-d-ink", "--v34-d-ink-2", "--v34-d-ink-3"]) {
      for (const ground of grounds) expect(contrast(hex1(`var(${ink})`), hex1(`var(${ground})`)), `${ink} on ${ground}`).toBeGreaterThanOrEqual(TEXT);
    }
  });

  it("holds the dark state colours at 4.5:1 and the control border at 3:1 on both grounds", () => {
    for (const ground of grounds) {
      for (const state of ["--v34-d-error", "--v34-d-ok", "--v34-d-link", "--v34-d-info"]) {
        expect(contrast(hex1(`var(${state})`), hex1(`var(${ground})`)), `${state} on ${ground}`).toBeGreaterThanOrEqual(TEXT);
      }
      expect(contrast(hex1("var(--v34-d-control-border)"), hex1(`var(${ground})`)), `control border on ${ground}`).toBeGreaterThanOrEqual(LARGE_OR_CONTROL);
    }
  });

  it("keeps the lime a dot: it is the existing lime and is not a ground or a text token", () => {
    expect(site.get("--v34-d-signal")).toBe(tokenValue("--v34-lime"));
  });

  it("paints the link on a deep ground in the brand mint, the one the .dark surfaces already use, and no blue", () => {
    expect(site.get("--v34-d-link")).toBe("#6cf4c3");
    expect(site.get("--v34-d-link"), "the same value as the signal and the .dark link").toBe(tokenValue("--v34-lime"));
    expect(site.get("--v34-d-link")).not.toBe(site.get("--v34-d-info"));
  });

  it("keeps the former blue as --v34-d-info for the roles that are not a link, apart from the link and from --v34-d-ok", () => {
    // a "changed" mark must not read as the verified green or as a link: at least 1.2:1 from each, so the two never merge
    for (const other of ["--v34-d-link", "--v34-d-ok"]) {
      expect(contrast(hex1("var(--v34-d-info)"), hex1(`var(${other})`)), `info against ${other}`).toBeGreaterThanOrEqual(1.2);
    }
    // an evidence region (--source) must stay a different hue from --verified (lib/workspace-v34-tokens.test.ts): it is blue, never the mint link;
    // only a source LINK reads the mint, through --source-link
    for (const file of ["app/product-polish.css", "app/solutions/solutions.module.css", "app/tavonel-pricing.css", "app/workspace/workspace-ultimate.module.css", "components/evaluation-page.module.css", "components/explore/explore-stage.module.css", "components/public-site-chrome.module.css"]) {
      expect(readFileSync(join(root, file), "utf8"), file).not.toMatch(/--source\s*:\s*var\(--v34-d-link\)/);
    }
    // and no stylesheet reads the link token as a status colour any more
    for (const file of ["components/v34/routes/changes/changes.module.css", "components/v34/routes/contact/contact.module.css", "components/signed-product-demo.module.css", "components/explore/world-globe-layer.tsx"]) {
      expect(readFileSync(join(root, file), "utf8"), file).not.toMatch(/(--changed(?:-dim)?|--verified-dim|--demo-blue)\s*:\s*var\(--v34-d-link\)|stopColor="var\(--v34-d-link\)"/);
    }
  });

  it("keeps hairlines as translucent decoration: below 3:1 on the panel, so they can never be a control border", () => {
    for (const name of Object.keys(HAIRLINES)) {
      const alpha = Number(/\/\s*([\d.]+)\)/.exec(tokenValue(name))?.[1]);
      expect(alpha, name).toBeLessThanOrEqual(0.16);
      // white at this alpha over the panel, composited per sRGB channel the way the browser does
      const panel = hex1("var(--v34-d-panel)");
      const blended = "#" + [1, 3, 5].map((i) => Math.round(255 * alpha + parseInt(panel.slice(i, i + 2), 16) * (1 - alpha)).toString(16).padStart(2, "0")).join("");
      expect(contrast(blended, panel), name).toBeLessThan(LARGE_OR_CONTROL);
    }
  });

  it("changes no default surface: the site is still the paper ground, and .deep is opt-in", () => {
    expect(site.get("background")).toBe("var(--v34-paper)");
    expect(site.get("color-scheme")).toBe("light");
  });
});

describe("the world instrument's role tokens (values the sheet already painted)", () => {
  const WORLD: Record<string, string> = {
    "--v34-world-ink": "#f2f7f0", "--v34-world-link": "#8ae0bc", "--v34-world-line": "#2b4a40", "--v34-world-line-quiet": "#1f3a31",
    "--v34-world-control": "#12251f", "--v34-world-control-hover": "#1a352c", "--v34-world-control-line": "#5d8070", "--v34-world-control-line-hover": "#8fb3a0",
  };

  it.each(Object.entries(WORLD))("%s is %s", (name, value) => {
    expect(site.get(name)).toBe(value);
  });

  it("does not merge the world ink with the home hero's, which is one digit away", () => {
    expect(site.get("--v34-world-ink")).not.toBe(tokenValue("--v34-hero-ink"));
  });

  it("clears 4.5:1 for its text on the ground and the control fills it sits on", () => {
    for (const ground of ["--v34-world", "--v34-world-control", "--v34-world-control-hover"]) {
      expect(contrast(hex1("var(--v34-world-ink)"), hex1(`var(${ground})`)), `ink on ${ground}`).toBeGreaterThanOrEqual(TEXT);
    }
  });
});

/** Each surface and the two declarations it must make for itself: its background and its text colour. */
const SURFACES: Record<string, { background: string[]; color: string }> = {
  paper: { background: ["#f7f8f4"], color: "#18241e" },
  light: { background: ["#ffffff"], color: "#18241e" },
  green: { background: ["#ebf0e7"], color: "#18241e" },
  cases: { background: ["#e9eee4"], color: "#18241e" },
  routeFoot: { background: ["#e5ede0"], color: "#18241e" },
  bridge: { background: ["#e6ece3"], color: "#18241e" },
  final: { background: ["#cce7bc"], color: "#18241e" },
  nestedLight: { background: ["#f7f8f4"], color: "#18241e" },
  /* dark-theme stage 1: the dark chrome ground (header, drawer, footer of a page whose RouteDesign ground is deep), built from the --v34-d-* palette */
  deep: { background: ["#0b1012"], color: "#f7f8f8" },
  dark: { background: ["#102922"], color: "#eff6ef" },
  connect: { background: ["#10281e"], color: "#eff6ef" },
  forest: { background: ["#0b1713"], color: "#eff6ef" },
  world: { background: ["#07100e"], color: "#eff6ef" },
  /* the three stops of the radial gradient; text must clear the lightest, which is the weakest case for light text */
  heroHome: { background: ["#142d23", "#0a1712", "#06100d"], color: "#f3f7f0" },
};

/** The role variables a component reads, and the contrast each must reach on its surface. */
const ROLES: Array<{ role: string; min: number; what: string }> = [
  { role: "--v34-fg", min: TEXT, what: "body text" },
  // the site-wide h1-h3 rule reads --text-hi; every surface points it at its own text colour
  { role: "--text-hi", min: TEXT, what: "heading text" },
  { role: "--v34-fg-muted", min: TEXT, what: "secondary text" },
  { role: "--v34-fg-link", min: TEXT, what: "link text" },
  { role: "--v34-fg-border", min: LARGE_OR_CONTROL, what: "control border" },
  { role: "--v34-fg-focus", min: LARGE_OR_CONTROL, what: "focus ring" },
];

describe("every surface declares both colour and background itself", () => {
  it.each(Object.keys(SURFACES))("%s", (surface) => {
    const decls = classes.get(surface);
    expect(decls, `.${surface} exists`).toBeDefined();
    expect(decls?.has("color"), `.${surface} declares color`).toBe(true);
    expect(decls?.has("background") || decls?.has("background-color"), `.${surface} declares background`).toBe(true);
  });

  it("resolves to the pairs the architecture names", () => {
    for (const [surface, expected] of Object.entries(SURFACES)) {
      const decls = classes.get(surface) as Decls;
      const background = hexes((decls.get("background") ?? decls.get("background-color")) as string, surface);
      expect(background.sort(), `.${surface} background`).toEqual([...expected.background].sort());
      expect(hex1(decls.get("color") as string, surface), `.${surface} color`).toBe(expected.color);
    }
  });
});

describe("coverage", () => {
  it("measures every class the token sheet declares: a new surface cannot ship without its pairs", () => {
    // `.container` is not a surface: it is the layout-only wrapper, held by the next case.
    expect([...classes.keys()].filter((name) => name !== "site" && name !== "container").sort()).toEqual(Object.keys(SURFACES).sort());
  });

  /* Dark-theme stage 2.4 (the lead's Q3 decision A): the --v34-d-* palette is declared on `.site, .container` together, so the
     /explore stage, which stands inside the container wrapper and outside `.site`, reads it. This is the whole allowed addition. */
  const D_PALETTE = [
    "--v34-d-control-border", "--v34-d-error", "--v34-d-ground", "--v34-d-hair-05", "--v34-d-hair-08", "--v34-d-hair-16",
    "--v34-d-info", "--v34-d-ink", "--v34-d-ink-2", "--v34-d-ink-3", "--v34-d-link", "--v34-d-ok", "--v34-d-panel", "--v34-d-signal"];
  const LAYOUT = ["--chrome-edge", "--chrome-gutter", "--chrome-measure", "--v34-gutter", "--v34-max", "--v34-shell"];

  it("gives .container the container's custom properties and the dark palette's, and nothing else: no colour, no scheme, no font (WO-CI-19, decision 1; stage 2.4)", () => {
    const container = classes.get("container");
    expect(container, ".container exists").toBeDefined();
    expect([...(container as Decls).keys()].sort()).toEqual([...LAYOUT, ...D_PALETTE].sort());
    for (const [name, value] of container as Decls) expect(site.get(name), `.site and .container agree on ${name}`).toBe(value);
    // Every gutter step, wide and under each media query, is declared on both at once.
    const gutters = [...source.matchAll(/([^{}]*)\{[^{}]*--v34-gutter\s*:[^{}]*\}/g)].map((m) => m[1]!.trim());
    expect(gutters).toHaveLength(3);
    for (const selector of gutters) expect(selector).toBe(".site, .container");
    // Every rule anywhere in the sheet, at-rules included, that names .container: the wide one with the six layout
    // properties, the dark palette's (the 2.4 amendment: a fourth rule), and each media step with the gutter alone.
    const rules = [...source.matchAll(/([^{}]*)\{([^{}]*)\}/g)].filter((m) => /\.container(?![\w-])/.test(m[1]!));
    expect(rules.map((m) => m[1]!.trim()), "rules that name .container").toEqual([".site, .container", ".site, .container", ".site, .container", ".site, .container"]);
    // Split on `;` rather than `declarations()`, which skips a last declaration written without one.
    const keys = (body: string) => body.split(";").map((d) => d.trim()).filter(Boolean).map((d) => d.split(":")[0]!.trim()).sort();
    expect(rules.map((m) => keys(m[2]!))).toEqual([LAYOUT, D_PALETTE, ["--v34-gutter"], ["--v34-gutter"]]);
  });
});

describe("contrast of every surface pair", () => {
  const cases = Object.entries(SURFACES).flatMap(([surface, expected]) =>
    ROLES.map((role) => [surface, role.role, role.what, role.min, expected.background] as const));

  it.each(cases)("%s / %s (%s) reaches %s:1 on every ground it sits on", (surface, role, _what, min, backgrounds) => {
    const decls = classes.get(surface) as Decls;
    const roleValue = decls.get(role);
    expect(roleValue, `${role} reaches .${surface}`).toBeDefined();
    const foreground = hex1(roleValue as string, surface);
    for (const background of backgrounds) {
      expect(contrast(foreground, background), `${foreground} on ${background} in .${surface}`).toBeGreaterThanOrEqual(min);
    }
  });

  it("also clears the surface's own color declaration", () => {
    for (const [surface, expected] of Object.entries(SURFACES)) {
      for (const background of expected.background) {
        expect(contrast(expected.color, background), `.${surface}`).toBeGreaterThanOrEqual(TEXT);
      }
    }
  });
});

/* `.deep .nestedLight` is a compound selector, which classDeclarations() skips, so the dark card is measured here. */
describe("a nested panel inside a deep section is a dark card", () => {
  const rule = /\.deep \.nestedLight\s*\{([^{}]*)\}/.exec(topLevel);
  const card = declarations(rule?.[1] ?? "");
  const value = (name: string) => hex1(card.get(name) as string);

  it("paints the deep panel, not paper", () => {
    expect(rule, ".deep .nestedLight exists").not.toBeNull();
    expect(value("background")).toBe("#0e0f11");
    expect(value("--v34-surface")).toBe("#0e0f11");
  });

  it("re-points every role the light panel declares, so none stays a paper-ground ink", () => {
    const light = [...(classes.get("nestedLight") as Decls).keys()].filter((key) => key.startsWith("--"));
    expect(light.filter((key) => !card.has(key))).toEqual([]);
  });

  it.each(ROLES.map((role) => [role.what, role] as const))("%s clears its contrast on the panel", (_what, role) => {
    expect(contrast(value(role.role), value("background"))).toBeGreaterThanOrEqual(role.min);
  });
});

/** Token-against-token pairs that are not a surface's own: buttons, steps, states, labels. */
const PAIRS: Array<{ name: string; fg: string; bg: string; min: number }> = [
  { name: "header and primary button", fg: "--v34-white", bg: "--v34-header-btn", min: TEXT },
  { name: "header and primary button, hover", fg: "--v34-white", bg: "--v34-header-btn-hover", min: TEXT },
  { name: "header link hover on paper", fg: "--v34-header-btn-hover", bg: "--v34-paper", min: TEXT },
  { name: "primary on lime", fg: "--v34-lime-ink", bg: "--v34-lime", min: TEXT },
  { name: "primary on lime, hover", fg: "--v34-lime-ink", bg: "--v34-lime-hover", min: TEXT },
  { name: "selected step", fg: "--v34-white", bg: "--v34-step-bg", min: TEXT },
  { name: "selected step, small text", fg: "--v34-step-small", bg: "--v34-step-bg", min: TEXT },
  { name: "dark text on the secondary hover", fg: "--v34-ink", bg: "--v34-secondary-hover", min: TEXT },
  { name: "muted text on the secondary hover", fg: "--v34-muted", bg: "--v34-secondary-hover", min: TEXT },
  { name: "light text on the dark hover", fg: "--v34-on-dark", bg: "--v34-step-bg", min: TEXT },
  { name: "muted dark text on the dark hover", fg: "--v34-on-dark-muted", bg: "--v34-step-bg", min: TEXT },
  { name: "label on paper", fg: "--v34-label", bg: "--v34-paper", min: TEXT },
  { name: "label on pale green", fg: "--v34-label", bg: "--v34-green", min: TEXT },
  { name: "body on pale green", fg: "--v34-body", bg: "--v34-green", min: TEXT },
  { name: "body on the closing green", fg: "--v34-body", bg: "--v34-final", min: TEXT },
  { name: "disabled", fg: "--v34-disabled-fg", bg: "--v34-disabled-bg", min: TEXT },
  { name: "error on paper", fg: "--v34-error", bg: "--v34-paper", min: TEXT },
  { name: "error on white", fg: "--v34-error", bg: "--v34-white", min: TEXT },
  { name: "ok on paper", fg: "--v34-ok", bg: "--v34-paper", min: TEXT },
  { name: "ok on white", fg: "--v34-ok", bg: "--v34-white", min: TEXT },
  { name: "focus ring on white", fg: "--v34-focus", bg: "--v34-white", min: LARGE_OR_CONTROL },
  { name: "focus ring on the framed art", fg: "--v34-focus-dark", bg: "--v34-dark", min: LARGE_OR_CONTROL },
  { name: "framed art text", fg: "--v34-on-dark", bg: "--v34-dark", min: TEXT },
  { name: "light panel on dark, text", fg: "--v34-ink", bg: "--v34-paper", min: TEXT },
  { name: "light panel on dark, secondary", fg: "--v34-muted", bg: "--v34-paper", min: TEXT },
  { name: "light panel on dark, link", fg: "--v34-link", bg: "--v34-paper", min: TEXT },
];

describe("control, step and state pairs", () => {
  it.each(PAIRS.map((pair) => [pair.name, pair] as const))("%s", (_name, pair) => {
    expect(contrast(hex1(`var(${pair.fg})`), hex1(`var(${pair.bg})`)), `${pair.fg} on ${pair.bg}`).toBeGreaterThanOrEqual(pair.min);
  });
});

describe("pairs the design rules out", () => {
  /* Computed shortfalls from the architecture: each fails 4.5 on the ground it was seen on. */
  const FORBIDDEN = [
    { fg: "#a0afa5", bg: "#f7f8f4" },
    { fg: "#6b7d71", bg: "#f7f8f4" },
    { fg: "#5d7a68", bg: "#102922" },
  ];

  it.each(FORBIDDEN.map((pair) => [`${pair.fg} on ${pair.bg}`, pair] as const))("%s fails body contrast and is not in the sheets", (_name, pair) => {
    expect(contrast(pair.fg, pair.bg)).toBeLessThan(TEXT);
    for (const [file, css] of cssFiles()) expect(css.toLowerCase(), file).not.toContain(pair.fg);
  });

  it("never uses a decorative rule colour as a text colour", () => {
    for (const [file, css] of cssFiles()) {
      for (const match of css.matchAll(/(?<![\w-])color\s*:\s*([^;}]+)/g)) {
        expect(match[1], `${file}: color: ${match[1]}`).not.toMatch(/--v34-(?:line|rule|rule-dark|fg-rule)\b/);
      }
    }
  });
});

function cssFiles(): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".css")) out.push([full.slice(root.length), stripComments(readFileSync(full, "utf8"))]);
    }
  };
  walk(v34Dir);
  return out;
}

describe("the site footer is a light surface unless the page asks for dark chrome", () => {
  /* The footer closes every V34 route on the pale green ground, ruled off from the body: it is not a dark scene.
     A page whose RouteDesign row says ground "deep" (Home, stage 1) gets the deep ground instead. */
  const footerTsx = readFileSync(join(v34Dir, "shell/site-footer.tsx"), "utf8");
  const footerCss = stripComments(readFileSync(join(v34Dir, "shell/site-footer.module.css"), "utf8"));
  const consentCss = stripComments(readFileSync(join(root, "components/marketing-consent.module.css"), "utf8"));

  it("renders on tokens.green by default, on tokens.deep when asked, and on no other dark surface", () => {
    expect(footerTsx).toContain("<footer className={`${deep ? tokens.deep : tokens.green} ${s.footer}`}>");
    for (const dark of ["dark", "connect", "forest", "heroHome", "world"]) expect(footerTsx, `tokens.${dark}`).not.toContain(`tokens.${dark}`);
  });

  it("is closed from the body by a 1px top rule, and paints no ground of its own", () => {
    const rule = /\.footer\s*\{([^}]*)\}/.exec(footerCss);
    expect(declarations(rule?.[1] ?? "").get("border-top")).toBe("1px solid var(--v34-fg-rule)");
    expect(footerCss).not.toMatch(/\.footer\s*\{[^}]*background/);
  });

  it("gives the room under the footer, while the consent card is open, the footer's own ground", () => {
    const rule = /\[data-v34-site\]:has\(> footer\)\)::after\s*\{([^}]*)\}/.exec(consentCss);
    expect(declarations(rule?.[1] ?? "").get("background")).toBe("var(--v34-green)");
  });
});

describe("environment handling", () => {
  const raw = readFileSync(tokensPath, "utf8");

  it("sets the overscroll ground to the paper token, only on documents that hold a V34 wrapper", () => {
    const rule = /:global\(html\):has\(\.site\)\s*\{([^}]*)\}/.exec(raw);
    expect(rule, "html:has(.site) rule").not.toBeNull();
    const decls = declarations(rule?.[1] ?? "");
    expect(decls.get("background")).toBe(tokenValue("--v34-paper"));
    expect(decls.get("color-scheme")).toBe("light");
  });

  it("paints the document root and the body with the same deep ground, the --v34-d-ground value, so the overscroll bar and the body never differ by a step", () => {
    const rootRule = /:global\(html\):has\(\.site\[data-v34-chrome="deep"\]\)\s*\{([^}]*)\}/.exec(raw);
    const bodyRule = /:global\(body\):has\(\.site\[data-v34-chrome="deep"\]\)\s*\{([^}]*)\}/.exec(raw);
    expect(rootRule, "html:has(.site[data-v34-chrome=deep]) rule").not.toBeNull();
    expect(bodyRule, "body:has(.site[data-v34-chrome=deep]) rule").not.toBeNull();
    const rootBg = declarations(rootRule?.[1] ?? "").get("background");
    const bodyBg = declarations(bodyRule?.[1] ?? "").get("background");
    expect(bodyBg, "body ground equals the html ground").toBe(rootBg);
    expect(bodyBg, "and both are the --v34-d-ground token's value").toBe(tokenValue("--v34-d-ground"));
  });

  it("paints the wrapper and the document deep, with the --v34-d-ground value, only for a page whose ground is deep; the error scope restates the chrome deep block", () => {
    const root = /:global\(html\):has\(\.site\[data-v34-chrome="deep"\]\)\s*\{([^}]*)\}/.exec(raw);
    expect(root, "html:has(.site[data-v34-chrome=deep]) rule").not.toBeNull();
    const rootDecls = declarations(root?.[1] ?? "");
    expect(rootDecls.get("background"), "the literal must equal the token").toBe(tokenValue("--v34-d-ground"));
    expect(rootDecls.get("color-scheme")).toBe("dark");
    const wrapper = /\n\.site\[data-v34-chrome="deep"\]\s*\{([^}]*)\}/.exec(raw);
    expect(wrapper, ".site[data-v34-chrome=deep] rule").not.toBeNull();
    const wrapperDecls = declarations(wrapper?.[1] ?? "");
    expect(wrapperDecls.get("background")).toBe("var(--v34-d-ground)");
    expect(wrapperDecls.get("color")).toBe("var(--v34-d-ink)");
    // Dark stage 3-8b: the error boundary stands outside `.site`, so `.page.error-page` (app/product-polish.css) restates the
    // chrome deep block's custom properties (components/public-site-chrome.module.css). Equal, except the named exceptions.
    const chromeCss = stripComments(readFileSync(join(v34Dir, "..", "public-site-chrome.module.css"), "utf8").replace(/\r\n/g, "\n"));
    const polishCss = stripComments(readFileSync(join(v34Dir, "..", "..", "app/product-polish.css"), "utf8").replace(/\r\n/g, "\n"));
    // Global, and counted: a second block of either kind would be read as a cascade the first match never saw.
    const chromeDeepAll = [...chromeCss.matchAll(/:global\(\.page:not\(\.lv2\)\)\[data-v34-chrome="deep"\]:has\(> \.header, > \[data-v34-header\]\)\s*\{([^}]*)\}/g)];
    const errorScopeAll = [...polishCss.matchAll(/\n\.page\.error-page\s*\{([^}]*)\}/g)];
    expect(chromeDeepAll, "exactly one chrome deep block").toHaveLength(1);
    expect(errorScopeAll, "exactly one .page.error-page block").toHaveLength(1);
    const chromeDeep = chromeDeepAll[0];
    const errorScope = errorScopeAll[0];
    const customProps = (decls: Decls) => new Map([...decls].filter(([name]) => name.startsWith("--")));
    const chromeProps = customProps(declarations(chromeDeep?.[1] ?? ""));
    const errorProps = customProps(declarations(errorScope?.[1] ?? ""));
    // Named exception, B4=A: the chrome deep block does not set `--changed`; the error scope sets it to the scoped value `--v34-d-ink-2`.
    const NAMED_EXCEPTIONS = { "--changed": "var(--v34-d-ink-2)" } as const;
    for (const [name, value] of Object.entries(NAMED_EXCEPTIONS)) {
      expect(chromeProps.has(name), `${name} is an exception because the chrome deep block does not set it`).toBe(false);
      expect(errorProps.get(name), `${name} in the error scope`).toBe(value);
      errorProps.delete(name);
    }
    expect(chromeProps.size, "the chrome deep block's custom properties").toBeGreaterThan(0);
    expect(Object.fromEntries(errorProps)).toEqual(Object.fromEntries(chromeProps));
    // No colour literal in the scope: every colour is a --v34-d-* token.
    expect(errorScope?.[1], "no colour literal in the error scope").not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i);
  });

  it("gives the error boundary the module's container through a plain global class, so error.tsx imports no CSS-module class map", () => {
    const polishCss = stripComments(readFileSync(join(v34Dir, "..", "..", "app/product-polish.css"), "utf8").replace(/\r\n/g, "\n"));
    const frameAll = [...polishCss.matchAll(/\n\.error-frame\s*\{([^}]*)\}/g)];
    expect(frameAll, "exactly one .error-frame block").toHaveLength(1);
    const container = classes.get("container");
    expect(container, "the module's .container").toBeDefined();
    expect(Object.fromEntries(declarations(frameAll[0][1]))).toEqual(Object.fromEntries(container ?? new Map()));
    // the two gutter steps of the module's `.site, .container` media rules, restated for the frame
    for (const [max, gutter] of [["760", "18px"], ["360", "14px"]]) {
      expect(source, `module gutter at ${max}`).toMatch(new RegExp(`@media \\(max-width: ${max}px\\) \\{[^}]*\\.site, \\.container \\{ --v34-gutter: ${gutter}; \\}`));
      expect(polishCss, `frame gutter at ${max}`).toMatch(new RegExp(`@media \\(max-width: ${max}px\\) \\{\\s*\\.error-frame \\{ --v34-gutter: ${gutter}; \\}\\s*\\}`));
    }
    const errorTsx = readFileSync(join(v34Dir, "..", "..", "app/error.tsx"), "utf8");
    expect(errorTsx, "error.tsx imports no CSS module").not.toMatch(/\.module\.css/);
    expect(errorTsx, "the class list the rendered page had, with the global frame in place of the module class").toContain('className="page error-page error-frame"');
  });

  it("sets the 404's browser bar to the deep ground and the display tracking from the one token", () => {
    const notFound = readFileSync(join(v34Dir, "..", "..", "app/not-found.tsx"), "utf8");
    expect(notFound, "the 404 viewport is the deep palette, never a literal").toContain('export const viewport: Viewport = { colorScheme: "dark", themeColor: DEEP_THEME_COLOR };');
    expect(notFound).not.toMatch(/themeColor:\s*"/);
    expect(source).toMatch(/--v34-track-display:\s*-0\.04em;/);
    for (const file of ["hero", "corpus-stats", "plan-card"]) {
      const css = readFileSync(join(v34Dir, "ui", `${file}.module.css`), "utf8");
      expect(css, `${file}: display tracking reads the token`).toContain("letter-spacing: var(--v34-track-display);");
      expect(css, `${file}: no -0.04em literal left beside the token`).not.toMatch(/letter-spacing:\s*-0\.0[456]em/);
    }
  });

  it("restates colour, background and scheme under a dark OS instead of inheriting", () => {
    const block = /@media \(prefers-color-scheme: dark\)\s*\{\s*\.site\s*\{([^}]*)\}/.exec(raw);
    expect(block, "dark-OS block").not.toBeNull();
    const decls = declarations(block?.[1] ?? "");
    expect(decls.get("color-scheme")).toBe("light");
    expect(decls.get("color")).toBeDefined();
    expect(decls.get("background")).toBeDefined();
  });

  it("scopes dark scenes to the dark scheme and the rest to light", () => {
    const dark = /\.dark,\s*\.connect,\s*\.forest,\s*\.heroHome,\s*\.world\s*\{([^}]*)\}/.exec(raw);
    expect(declarations(dark?.[1] ?? "").get("color-scheme")).toBe("dark");
    expect(classes.get("paper")?.get("color-scheme")).toBe("light");
    expect(classes.get("deep")?.get("color-scheme")).toBe("dark");
  });

  it("points the focus ring at the system highlight under forced colours, and does not turn colour adjustment off", () => {
    const block = /@media \(forced-colors: active\)\s*\{([\s\S]*?)\n\}/.exec(raw);
    expect(block?.[1]).toContain("Highlight");
    expect(raw).not.toContain("forced-color-adjust: none");
  });

  it("drops motion under reduced-motion", () => {
    expect(raw).toMatch(/prefers-reduced-motion: reduce\)\s*\{[^}]*--v34-move: 0ms/);
  });
});

describe("what the V34 sheets are not allowed to contain", () => {
  /*
    The only global selectors: the overscroll ground, the drawer's scroll lock, the shared consent link's
    separator, and -- in the token sheet only, under the wrapper -- the legacy `.btn` a retained body
    still renders inside the V34 frame (WO-CI-19).
  */
  /* The legacy button classes the token sheet paints, read off the sheet (D17). */
  const WRAPPED_BTN = [".btn", ".btn-primary", ".btn-ghost", ".btn-secondary"];
  const tokensFile = tokensPath.slice(root.length);

  /** Splits a selector list at its top-level commas. */
  const members = (list: string) => {
    const out = [""];
    let depth = 0;
    for (const char of list) {
      if (char === "(") depth += 1;
      else if (char === ")") depth -= 1;
      if (char === "," && depth === 0) out.push("");
      else out[out.length - 1] += char;
    }
    return out;
  };

  /**
    The classes a selector paints when it is exactly `.site[data-v34-site] :global(X)` and X is one compound
    whose subject is a wrapped button class (or an `:is()` of them only), narrowed by nothing but more
    simple selectors; otherwise null. No combinator, no second `:global`, nothing outside the wrapper.
  */
  const wrappedBtn = (selector: string): string[] | null => {
    const inner = /^\.site\[data-v34-site\] :global\(([\s\S]*)\)$/.exec(selector.trim())?.[1];
    if (inner === undefined) return null;
    const subject = /^(?::is\(([^()]*)\)|(\.[\w-]+))/.exec(inner);
    if (!subject) return null;
    const names = subject[1] !== undefined ? subject[1].split(",").map((name) => name.trim()) : [subject[2]!];
    if (!names.every((name) => WRAPPED_BTN.includes(name))) return null;
    const tail = inner.slice(subject[0].length);
    if (!/^(?:[.:[]|$)/.test(tail) || tail.includes(":global")) return null;
    let depth = 0;
    for (const char of tail) {
      if (char === "(") depth += 1;
      else if (char === ")" && --depth < 0) return null;
      else if (depth === 0 && /[\s,>+~]/.test(char)) return null;
    }
    return depth === 0 ? names : null;
  };

  const withoutNamedGlobals = (file: string, css: string) => {
    const rest = css
      .replace(/:global\(html\):has\(\.site\)/g, "")
      .replace(/:global\(html\):has\(\.site\[data-v34-chrome="deep"\]\)/g, "")
      .replace(/:global\(body\):has\(\.site\[data-v34-chrome="deep"\]\)/g, "")
      .replace(/:global\(html\):has\(\.dialog\[open\]\)/g, "")
      .replace(/:global\(\.site-footer-legal-sep\)/g, "");
    if (file !== tokensFile) return rest;
    // Each wrapped-button member of a selector list goes; every other member, and everything else, stays.
    return rest.replace(/[^{}]+(?=\{)/g, (list) => members(list).filter((member) => !wrappedBtn(member)).join(","));
  };

  it("has no @import, no :root rule and no global selector beyond the six named ones", () => {
    for (const [file, css] of cssFiles()) {
      expect(css, file).not.toContain("@import");
      expect(css, file).not.toMatch(/:root\b/);
      expect(withoutNamedGlobals(file, css), file).not.toContain(":global");
    }
  });

  it("paints exactly the wrapped button classes the token sheet names, no other", () => {
    const sheet = cssFiles().find(([file]) => file === tokensFile);
    expect(sheet, "the token sheet is walked").toBeDefined();
    const painted = [...sheet![1].matchAll(/[^{}]+(?=\{)/g)].flatMap((list) => members(list[0]).flatMap((member) => wrappedBtn(member) ?? []));
    expect([...new Set(painted)].sort()).toEqual([...WRAPPED_BTN].sort());
  });

  it("allows the legacy .btn global only under the wrapper and only in the token sheet", () => {
    const under = '.site[data-v34-site] :global(.btn-ghost:not(:disabled):hover),\n.site[data-v34-site] :global(:is(.btn, .btn-primary):not(.ghost)) { color: red; }';
    expect(withoutNamedGlobals(tokensFile, under)).not.toContain(":global");
    expect(withoutNamedGlobals("components/v34/ui/other.module.css", under)).toContain(":global");
    // A file that only ends like the token sheet is another file.
    expect(withoutNamedGlobals(tokensFile.replace("tokens.module.css", "x-tokens.module.css"), under)).toContain(":global");
    const SLIPS = [
      ":global(.btn) { color: red; }",
      ".site[data-v34-site] :global(.nav a) { color: red; }",
      // review of 94ddb866, B1
      ".site[data-v34-site] :global(.a), :global(.btn) { color: red; }",
      ".site[data-v34-site] :global(.nav a), :global(body .btn) { color: red; }",
      ".site[data-v34-site] :global(.btn) :global(.x) { color: red; }",
      ".site[data-v34-site] :global(.nav a):not(.btn) { color: red; }",
      ".site[data-v34-site] :global(.nav .btn-x) { color: red; }",
      ".site[data-v34-site] :global(.btnx) { color: red; }",
      // one member of a list outside the wrapper, on the same line or the next
      ".site[data-v34-site] :global(.btn), :global(.btn) { color: red; }",
      ".site[data-v34-site] :global(.btn),\n:global(body) { color: red; }",
      ":global(body),\n.site[data-v34-site] :global(.btn-ghost) { color: red; }",
      ":global(body) .site[data-v34-site] :global(.btn) { color: red; }",
      // a non-button member inside :is(), a nested :is(), a class outside the list, a combinator inside the global
      ".site[data-v34-site] :global(:is(.btn, .nav a)) { color: red; }",
      ".site[data-v34-site] :global(:is(.btn, :is(.nav))) { color: red; }",
      ".site[data-v34-site] :global(.btn-danger) { color: red; }",
      ".site[data-v34-site] :global(.btn .nav) { color: red; }",
      ".site[data-v34-site] :global(.btn > a) { color: red; }",
      ".site[data-v34-site] :global(.btn:not(.x) a) { color: red; }",
      ".site[data-v34-site] :global(.btn:not(:global(.x))) { color: red; }",
      // a different wrapper, or a descendant of the wrapper's own compound
      ".site :global(.btn) { color: red; }",
      ".site[data-v34-site]:global(.btn) { color: red; }",
      "@media (max-width: 9px) { .site[data-v34-site] :global(.btn), :global(.nav) { color: red; } }",
    ];
    for (const css of SLIPS) expect(withoutNamedGlobals(tokensFile, css), css).toContain(":global");
  });

  it("has no font size under the 12px floor, in px or rem", () => {
    for (const [file, css] of cssFiles()) {
      for (const match of css.matchAll(/font-size\s*:\s*([\d.]+)(px|rem)/g)) {
        const px = parseFloat(match[1]) * (match[2] === "rem" ? 16 : 1);
        expect(px, `${file}: font-size ${match[1]}${match[2]}`).toBeGreaterThanOrEqual(12);
      }
    }
  });

  it("declares no tokens in a module other than the token sheet", () => {
    const offenders = cssFiles()
      .filter(([file]) => !file.endsWith("tokens.module.css"))
      .flatMap(([file, css]) => [...css.matchAll(/(--v34-[\w-]+)\s*:/g)].map((match) => `${file}: ${match[1]}`));
    expect(offenders).toEqual([]);
  });
});

describe("deep-ground follow-up: the action blue, and the error boundary's document colours", () => {
  const read = (path: string) => stripComments(readFileSync(join(root, path), "utf8").replace(/\r\n/g, "\n"));
  const legacyCss = read("app/tavonel.css");
  const legacyHex = (name: string): string => {
    const match = new RegExp(`${name}:\\s*(#[0-9a-fA-F]{6})\\b`).exec(legacyCss);
    if (!match) throw new Error(`${name} is not declared as a hex in app/tavonel.css`);
    return match[1].toLowerCase();
  };
  const ground = () => tokenValue("--v34-d-ground");
  const panel = () => tokenValue("--v34-d-panel");

  it("measures why: --tv-action misses 3:1 on the deep grounds, --tv-action-hover clears it on the deep grounds and on paper", () => {
    for (const deep of [ground(), panel()]) {
      expect(contrast(legacyHex("--tv-action"), deep), `--tv-action on ${deep}`).toBeLessThan(LARGE_OR_CONTROL);
      expect(contrast(legacyHex("--tv-action-hover"), deep), `--tv-action-hover on ${deep}`).toBeGreaterThanOrEqual(LARGE_OR_CONTROL);
    }
    expect(contrast(legacyHex("--tv-action-hover"), legacyHex("--tv-paper")), "--tv-action-hover on paper").toBeGreaterThanOrEqual(LARGE_OR_CONTROL);
  });

  it("paints no outline or border with the bare --tv-action in the two sheets whose paper cards sit on a deep ground", () => {
    for (const file of ["components/public-package-proof.module.css", "components/explore/evidence-workbench.module.css"]) {
      const css = read(file);
      expect(css, `${file}: an edge in --tv-action-hover, never --tv-action`).not.toMatch(/(?:outline|border[\w-]*)\s*:[^;}]*var\(--tv-action\)/);
    }
    expect(read("components/public-package-proof.module.css")).toMatch(/:focus-visible\s*\{\s*outline:\s*3px solid var\(--tv-action-hover\);/);
    expect(read("components/explore/evidence-workbench.module.css")).toMatch(/\.result > blockquote\s*\{[^}]*border:\s*1px solid color-mix\(in srgb, var\(--tv-action-hover\)/);
  });

  it("gives the deep /evaluation form's disabled button the global disabled pair, not the paper action fill", () => {
    const css = read("components/evaluation-page.module.css");
    const rule = /:global\(\[data-v34-chrome="deep"\]\) \.page :global\(\.evaluation-form \.btn\):disabled\s*\{([^}]*)\}/.exec(css);
    expect(rule, "the deep disabled-button rule").not.toBeNull();
    expect(Object.fromEntries(declarations(rule?.[1] ?? ""))).toEqual({ background: "var(--g2)", "border-color": "var(--hairline)", color: "var(--text-lo)" });
    // the legacy fill it out-ranks, still in the shared sheet this slice does not edit
    expect(read("app/paper-product.css")).toMatch(/\.evaluation-form \.btn\s*\{\s*background:\s*var\(--tv-action\)/);
    // and the names it reads resolve on the deep scope to colours that clear 3:1 against the form card (--g2 is the card)
    expect(css).toMatch(/:global\(\[data-v34-chrome="deep"\]\) \.page \{[^}]*--g2: var\(--v34-d-panel\);[^}]*--text-lo: var\(--v34-d-ink-3\);/);
    expect(contrast(tokenValue("--v34-d-ink-3"), panel()), "disabled label on the card").toBeGreaterThanOrEqual(LARGE_OR_CONTROL);
  });

  it("gives the error boundary's document the deep ground, as the 404 has it", () => {
    const polishCss = read("app/product-polish.css");
    const all = [...polishCss.matchAll(/\nhtml:has\(\.error-page\)\s*\{([^}]*)\}/g)];
    expect(all, "exactly one html:has(.error-page) block").toHaveLength(1);
    // a literal, because --v34-d-ground is declared on .error-frame and never reaches the root; held equal to the token and to the 404's html rule
    expect(declarations(all[0][1]).get("background")).toBe(ground());
    expect(declarations(/\n\.error-frame\s*\{([^}]*)\}/.exec(polishCss)?.[1] ?? "").get("--v34-d-ground")).toBe(ground());
    expect(/:global\(html\):has\(\.site\[data-v34-chrome="deep"\]\)\s*\{([^}]*)\}/.exec(source)?.[1]).toContain(`background: ${ground()};`);
  });

  it("sets the error boundary's browser bar to the deep ground while it is shown, and puts the failed route's value back", () => {
    const errorTsx = readFileSync(join(root, "app/error.tsx"), "utf8");
    expect(errorTsx).toContain(`meta.content = "${DEEP_THEME_COLOR}";`);
    expect(DEEP_THEME_COLOR, "the literal is the token").toBe(ground());
    expect(errorTsx, "writes every theme-color meta, light and dark").toContain("document.querySelectorAll<HTMLMetaElement>('meta[name=\"theme-color\"]')");
    expect(errorTsx, "restores each on unmount, only if still the deep ground").toMatch(/return \(\) => metas\.forEach\(\(meta, i\) => \{ if \(meta\.content === "#0b1012"\) meta\.content = was\[i\]; \}\);/);
    expect(errorTsx, "no route table in the client chunk").not.toMatch(/from\s+["'][^"']*route-(?:metadata|design)/);
  });

  it("restores the failed route's theme-color per meta only while it is still the deep ground (a soft navigation may have written the next route's)", () => {
    const errorTsx = readFileSync(join(root, "app/error.tsx"), "utf8");
    // run the real effect body (cut out of the source) against a fake document
    const body = /useEffect\(\(\) => \{\n(\s*const metas = [\s\S]*?)\n  \}, \[\]\);/.exec(errorTsx.replace(/\r\n/g, "\n"))?.[1];
    expect(body, "the theme-color effect is found").toBeTruthy();
    const metas = [{ content: "#f7f8f4" }, { content: "#0b1713" }, { content: "#aabbcc" }];
    const document = { querySelectorAll: () => metas };
    const cleanup = new Function("document", body!.replace("<HTMLMetaElement>", "") as string)(document) as () => void;
    expect(metas.map((m) => m.content), "shown on the deep ground").toEqual(["#0b1012", "#0b1012", "#0b1012"]);
    metas[0].content = "#123456"; // the next route wrote its own value after our write
    cleanup();
    expect(metas.map((m) => m.content), "a value somebody else wrote is left; the untouched ones are put back").toEqual(["#123456", "#0b1713", "#aabbcc"]);
  });
});

describe("the keyboard focus ring on the deep ground (DESIGN_MASTER_V3 21: 2px, 3:1, :focus-visible, never suppressed)", () => {
  /* The contract fixes the width and the 3:1 floor, not a colour; the colour is whatever the deep scopes already resolve to. */
  const read = (relative: string) => stripComments(readFileSync(join(root, relative), "utf8").replace(/\r\n/g, "\n"));
  const grounds = ["--v34-d-ground", "--v34-d-panel"];

  /** Walks app/ and components/ for stylesheets, skipping build output and tests. */
  function sheets(dir: string, found: string[] = []): string[] {
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === ".next" || entry.name === "e2e") continue;
      const path = `${dir}/${entry.name}`;
      if (entry.isDirectory()) sheets(path, found);
      else if (entry.name.endsWith(".css")) found.push(path);
    }
    return found;
  }

  it("draws the one global ring from --verified, and both deep scopes point --verified at a colour that clears 3:1 on the ground and the panel", () => {
    const ring = /(?:^|\n)\s*:focus-visible\s*\{\s*outline:\s*2px solid var\((--[\w-]+)\);/.exec(read("app/tavonel.css"));
    expect(ring, "the global :focus-visible rule of app/tavonel.css").not.toBeNull();
    const role = ring?.[1] ?? "";
    const chrome = read("components/public-site-chrome.module.css");
    const polish = read("app/product-polish.css");
    const scopes = {
      "the chrome deep block": /:global\(\.page:not\(\.lv2\)\)\[data-v34-chrome="deep"\]:has\(> \.header, > \[data-v34-header\]\)\s*\{([^}]*)\}/.exec(chrome),
      "the error scope": /\n\.page\.error-page\s*\{([^}]*)\}/.exec(polish),
    };
    for (const [name, match] of Object.entries(scopes)) {
      expect(match, name).not.toBeNull();
      const value = declarations(match?.[1] ?? "").get(role);
      expect(value, `${name} sets ${role}`).toBeDefined();
      for (const ground of grounds) {
        expect(contrast(hex1(value ?? ""), hex1(`var(${ground})`)), `${name}: ${role} ring on ${ground}`).toBeGreaterThanOrEqual(LARGE_OR_CONTROL);
      }
    }
  });

  it("keeps every focus rule scoped to a deep surface on a ring colour that clears 3:1 on both deep grounds, and never suppresses it", () => {
    const scoped: string[] = [];
    for (const file of sheets("app").concat(sheets("components"))) {
      for (const rule of read(file).matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
        const selector = rule[1].trim();
        if (!selector.includes('[data-v34-chrome="deep"]') || !/:focus(-visible)?\b/.test(selector)) continue;
        const decls = declarations(rule[2]);
        const outline = decls.get("outline") ?? decls.get("outline-color");
        const label = `${file}: ${selector.replace(/\s+/g, " ").slice(0, 80)}`;
        expect(outline, `${label}: a ring rule never suppresses the outline`).not.toMatch(/^(none|0)\b/);
        if (outline === undefined) continue;
        const colour = /var\((--v34-[\w-]+)\)/.exec(outline)?.[1];
        expect(colour, `${label}: the ring colour is a V34 token`).toBeDefined();
        for (const ground of grounds) {
          expect(contrast(hex1(`var(${colour})`), hex1(`var(${ground})`)), `${label}: ring on ${ground}`).toBeGreaterThanOrEqual(LARGE_OR_CONTROL);
        }
        scoped.push(label);
      }
    }
    // Not vacuous: pricing, the policy reading page, the signed demo and the docs reading section each carry one.
    expect(scoped.length, scoped.join("\n")).toBeGreaterThanOrEqual(4);
  });
});

describe("the site footer links keep a 44px touch target in both axes", () => {
  /* S55 mobile audit: /world, /docs, /api, /billing and Terms measured 24-39px wide at 390/412px. */
  const footerCss = stripComments(readFileSync(join(v34Dir, "shell/site-footer.module.css"), "utf8"));

  it("floors .link at 44px wide and 44px tall without centring the text off the column edge", () => {
    const rule = /\n\.link\s*\{([^}]*)\}/.exec(footerCss);
    expect(rule).not.toBeNull();
    expect(rule![1]).toMatch(/min-width:\s*44px/);
    expect(rule![1]).toMatch(/min-height:\s*44px/);
    expect(rule![1]).not.toMatch(/justify-content:\s*center/);
  });
});
