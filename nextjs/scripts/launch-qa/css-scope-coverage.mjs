/*
  Which rules of a global stylesheet does each route actually use, and did any of them change?

  Serves a production build and opens every route at every width. For each style rule of CSS_PATH it
  reports whether at least one element on the page matches it, and it hashes every element's computed
  style so two builds can be compared for "nothing a page renders changed". The sheet is parsed as a
  constructable CSSStyleSheet that is never adopted: the audit cannot alter the page it measures, and
  it does not depend on the hashed chunk name `next build` gives the sheet.

  Routes come from /sitemap.xml unless --routes names them. `/workspace`, `/login`, `/film-2` and the
  other pages the sitemap leaves out only answer from this list; the profile each route gets there is
  the signed-out one.

  usage:
    node scripts/launch-qa/css-scope-coverage.mjs --css app/tavonel.css --out /tmp/before.json
    node scripts/launch-qa/css-scope-coverage.mjs --css app/tavonel.css --out /tmp/after.json
    node scripts/launch-qa/css-scope-coverage.mjs --compare /tmp/before.json /tmp/after.json
*/
import { readFile, writeFile } from "node:fs/promises";
import { chromium } from "@playwright/test";

const args = process.argv.slice(2);
const arg = (name, fallback = null) => {
  const at = args.indexOf(`--${name}`);
  return at === -1 ? fallback : args[at + 1];
};
const has = (name) => args.includes(`--${name}`);

const baseUrl = process.env.QA_BASE_URL ?? "http://127.0.0.1:3117";
const cssPath = arg("css", "app/tavonel.css");
const widths = arg("widths", "412,1440").split(",").map(Number);
const namedRoutes = arg("routes", null);

/* Properties that decide what a reader sees; layout, colour, type, decoration and motion. */
const STYLE_PROPS = [
  "display", "position", "float", "visibility", "opacity", "zIndex", "overflow", "overflowX",
  "color", "backgroundColor", "backgroundImage", "backgroundSize", "backgroundPosition",
  "borderTopWidth", "borderTopColor", "borderTopStyle", "borderRightWidth", "borderBottomWidth",
  "borderLeftWidth", "borderRadius", "boxShadow", "outlineStyle", "outlineWidth",
  "fontFamily", "fontSize", "fontWeight", "fontStyle", "lineHeight", "letterSpacing",
  "textAlign", "textTransform", "textDecorationLine", "whiteSpace", "wordBreak",
  "marginTop", "marginRight", "marginBottom", "marginLeft",
  "paddingTop", "paddingRight", "paddingBottom", "paddingLeft",
  "width", "height", "minWidth", "maxWidth", "minHeight", "maxHeight",
  "top", "right", "bottom", "left", "transform", "filter", "mixBlendMode", "objectFit",
  "flexDirection", "flexWrap", "alignItems", "justifyContent", "gap",
  "gridTemplateColumns", "gridTemplateRows", "order", "aspectRatio", "clipPath",
];

/* Runs in the page. */
function auditPage({ cssText, props }) {
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(cssText);
  const pseudoElement = /::[a-zA-Z-]+(?:\([^()]*\))?/g;
  /* A state that is not in the initial DOM cannot be measured; the selector is reported with it
     stripped instead, and the caller treats "stateful and unmatched" as "not evidence of disuse". */
  const statefulClass = /:(hover|focus|focus-visible|focus-within|active|visited|target|target-within|checked|indeterminate|disabled|enabled|placeholder-shown|open|popover-open|autofill|user-invalid|user-valid)\b/g;
  const strip = (selector) => selector
    .replace(pseudoElement, "")
    .replace(statefulClass, "")
    .replace(/\s+/g, " ")
    .replace(/^\s*[>+~]\s*/, "")
    .trim();

  const matched = [];
  const statefulUnmatched = [];
  let ruleCount = 0;
  const walk = (list, media) => {
    for (const rule of list) {
      if (rule.type === CSSRule.MEDIA_RULE) {
        let active = true;
        try {
          active = window.matchMedia(rule.conditionText ?? rule.media.mediaText).matches;
        } catch {
          active = true;
        }
        walk(rule.cssRules, rule.conditionText ?? rule.media.mediaText);
        continue;
      }
      if (rule.constructor.name === "CSSLayerBlockRule" || rule.type === CSSRule.SUPPORTS_RULE) {
        walk(rule.cssRules, media);
        continue;
      }
      if (rule.type !== CSSRule.STYLE_RULE) continue;
      ruleCount += 1;
      const parts = rule.selectorText.split(",").map((part) => part.trim()).filter(Boolean);
      const stripped = parts.map(strip).filter(Boolean);
      let matchedSomething = false;
      let unknown = false;
      for (const candidate of stripped) {
        try {
          if (document.querySelector(candidate)) {
            matchedSomething = true;
            break;
          }
        } catch {
          unknown = true;      // a selector this browser cannot parse is never evidence of disuse
          break;
        }
      }
      if (matchedSomething) matched.push({ selector: rule.selectorText, media: media ?? null });
      else if (!unknown && stripped.length !== parts.length) statefulUnmatched.push({ selector: rule.selectorText, media: media ?? null });
    }
  };
  walk(sheet.cssRules, null);

  const hash = (text) => {
    let h1 = 0x811c9dc5;
    let h2 = 0x1000193;
    for (let i = 0; i < text.length; i += 1) {
      const code = text.charCodeAt(i);
      h1 = ((h1 ^ code) * 0x01000193) >>> 0;
      h2 = (h2 + code * (i + 1)) >>> 0;
    }
    return h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
  };
  const rows = [];
  let index = 0;
  for (const element of document.querySelectorAll("body *")) {
    const style = window.getComputedStyle(element, null);
    const signature = props.map((prop) => style[prop]).join("|");
    rows.push(`${element.tagName.toLowerCase()}#${index}:${hash(signature)}`);
    index += 1;
  }
  return { matched, statefulUnmatched, ruleCount, elements: index, fingerprint: hash(rows.join("\n")), rows };
}

async function routes() {
  if (namedRoutes) return namedRoutes.split(",").filter(Boolean);
  const response = await fetch(`${baseUrl}/sitemap.xml`);
  if (!response.ok) throw new Error(`sitemap returned HTTP ${response.status}`);
  const xml = await response.text();
  return [...new Set([...xml.matchAll(/<loc>([^<]+)<\/loc>/g)]
    .map((match) => new URL(match[1]).pathname.replace(/\/$/, "") || "/")
    .filter((path) => !/\.(xml|txt|json)$/.test(path)))].sort();
}

if (has("compare")) {
  const [beforePath, afterPath] = [args[args.indexOf("--compare") + 1], args[args.indexOf("--compare") + 2]];
  const before = JSON.parse(await readFile(beforePath, "utf8"));
  const after = JSON.parse(await readFile(afterPath, "utf8"));
  const key = (page) => `${page.width} ${page.route}`;
  const index = new Map(after.routes.map((page) => [key(page), page]));
  let changed = 0;
  const lost = [];
  for (const page of before.routes) {
    const other = index.get(key(page));
    if (!other) continue;
    if (page.fingerprint !== other.fingerprint) {
      changed += 1;
      const was = new Map((page.rows ?? []).map((row) => [row.split(":")[0], row]));
      const now = new Map((other.rows ?? []).map((row) => [row.split(":")[0], row]));
      const diffs = [];
      for (const [id, row] of was) if (now.get(id) !== row) diffs.push(`${id} ${row.split(":").slice(1).join(":")} -> ${(now.get(id) ?? "gone").split(":").slice(1).join(":")}`);
      for (const id of now.keys()) if (!was.has(id)) diffs.push(`${id} new`);
      process.stdout.write(`CHANGED ${key(page)} elements ${page.elements}->${other.elements} diffs ${diffs.length}\n`);
      for (const line of diffs.slice(0, 5)) process.stdout.write(`    ${line}\n`);
    }
    const ruleKey = (rule) => `${rule.selector} @${rule.media ?? ""}`;
    const wasMatched = new Set((page.matched ?? []).map(ruleKey));
    const nowMatched = new Set((other.matched ?? []).map(ruleKey));
    for (const selector of wasMatched) if (!nowMatched.has(selector)) lost.push({ page: key(page), selector });
  }
  process.stdout.write(`\nfingerprint: ${before.routes.length} page loads compared, ${changed} changed\n`);
  process.stdout.write(`selectors that stopped matching: ${lost.length}\n`);
  lost.slice(0, 40).forEach((item) => process.stdout.write(`  ${item.page} :: ${item.selector}\n`));
  process.exit(0);
}

const outPath = arg("out", "css-scope-coverage.json");
const list = await routes();
process.stdout.write(`auditing ${list.length} routes x ${widths.length} widths against ${cssPath}\n`);
const browser = await chromium.launch();
const report = { baseUrl, cssPath, widths, routes: [] };
for (const width of widths) {
  const context = await browser.newContext({
    viewport: { width, height: width <= 480 ? 823 : 900 },
    reducedMotion: "reduce",
    deviceScaleFactor: 1,
  });
  const page = await context.newPage();
  for (const route of list) {
    let status = 0;
    try {
      const response = await page.goto(`${baseUrl}${route}`, { waitUntil: "load", timeout: 60_000 });
      status = response?.status() ?? 0;
      await page.waitForTimeout(350);
      const result = await page.evaluate(auditPage, { cssText: await readFile(cssPath, "utf8"), props: STYLE_PROPS });
      report.routes.push({ route, width, status, ...result });
      process.stdout.write(`  ${width} ${String(status).padEnd(3)} ${route.padEnd(40)} matched ${String(result.matched.length).padStart(4)} elems ${String(result.elements).padStart(5)} ${result.fingerprint}\n`);
    } catch (error) {
      report.routes.push({ route, width, status, error: String(error.message).split("\n")[0] });
      process.stdout.write(`  ${width} ${route} FAILED ${String(error.message).split("\n")[0]}\n`);
    }
  }
  await context.close();
}
await browser.close();
await writeFile(outPath, JSON.stringify(report));
process.stdout.write(`wrote ${outPath}: ${report.routes.length} page loads\n`);
