/*
  Static check: a marketing route draws no visual directly. components/v34/routes/** may not use
  <svg>, <img>, <video>, <canvas> or `next/image` outside a <ProofSurface> ... </ProofSurface> block;
  a visual is drawn through components/v34/ui/proof-surface.tsx, which carries its provenance.

  The current tree still violates this: the routes migrate in PR-5..PR-9. So the check is a RATCHET,
  not a ban:

    BASELINE (below) records, per file, how many of each direct visual the tree had when PR-4 landed.
    A file may have fewer than its baseline (that is the migration), never more, and a file not in the
    baseline has none to spare. Exit 0 on a tree at or under the baseline; exit 1 (and name the file,
    the element and both counts) when one is over.

  Migrating a route: wrap its art in <ProofSurface>, run `node scripts/check-proof-surface.mjs --print`
  and paste the printed object over BASELINE. The diff of that object is the review of the migration.
  Raising a number is the thing this check exists to stop; do it only with a recorded decision.

  Comments are ignored. Usage: node scripts/check-proof-surface.mjs [--print]
*/
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const ROUTES = join(ROOT, "components/v34/routes");

const KINDS = {
  svg: /<svg\b/g,
  img: /<img\b/g,
  video: /<video\b/g,
  canvas: /<canvas\b/g,
  "next/image": /from\s+["']next\/image["']/g,
};

export const BASELINE = {
  "components/v34/routes/autopilot/autopilot.tsx": {svg:1},
  "components/v34/routes/capabilities/capabilities.tsx": {svg:1},
  "components/v34/routes/catalog/catalog.tsx": {svg:1},
  "components/v34/routes/changes/changes-art.tsx": {svg:1},
  "components/v34/routes/community/community.tsx": {svg:1},
  "components/v34/routes/company/company-art.tsx": {svg:1},
  "components/v34/routes/compiler/compiler-art.tsx": {svg:1},
  "components/v34/routes/connect/connect.tsx": {svg:1},
  "components/v34/routes/contact/contact-art.tsx": {svg:1},
  "components/v34/routes/creators/creators.tsx": {svg:1},
  "components/v34/routes/developers/developers.tsx": {svg:1},
  "components/v34/routes/engineering/engineering-art.tsx": {svg:1},
  "components/v34/routes/enterprise/enterprise-art.tsx": {svg:1},
  "components/v34/routes/evidence/evidence-art.tsx": {svg:1},
  "components/v34/routes/evidence/evidence-regions.tsx": {"next/image":1},
  "components/v34/routes/federation/federation.tsx": {svg:1},
  "components/v34/routes/film/film-art.tsx": {svg:1},
  "components/v34/routes/governance/governance.tsx": {svg:1},
  "components/v34/routes/home/film-player.tsx": {video:1},
  "components/v34/routes/journal/covers.tsx": {svg:4},
  "components/v34/routes/journal-compiler/proof-line.tsx": {svg:1},
  "components/v34/routes/journal-markets/figures.tsx": {svg:2},
  "components/v34/routes/journal-property/figures.tsx": {svg:2},
  "components/v34/routes/journal-research/figures.tsx": {svg:1},
  "components/v34/routes/journal-revision/figures.tsx": {svg:1},
  "components/v34/routes/marketplace/marketplace.tsx": {svg:1},
  "components/v34/routes/markets/markets-art.tsx": {svg:1},
  "components/v34/routes/methods/methods-art.tsx": {svg:1},
  "components/v34/routes/outcomes/outcomes.tsx": {svg:1},
  "components/v34/routes/personal/personal-art.tsx": {svg:1},
  "components/v34/routes/platform/platform-art.tsx": {svg:1},
  "components/v34/routes/realestate/realestate.tsx": {svg:2},
  "components/v34/routes/research/research-art.tsx": {svg:2},
  "components/v34/routes/security/security-art.tsx": {svg:1},
  "components/v34/routes/skills/skills.tsx": {svg:1},
  "components/v34/routes/solutions/solutions-art.tsx": {svg:1},
  "components/v34/routes/steward/steward.tsx": {svg:1},
  "components/v34/routes/studio/studio.tsx": {svg:1},
  "components/v34/routes/teams/teams-art.tsx": {svg:1},
  "components/v34/routes/trading/trading.tsx": {svg:1},
};

const stripComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/.*$/gm, "$1");

/** Drops every <ProofSurface> ... </ProofSurface> block (nesting counted): what is inside is drawn through the contract. */
export function withoutProofSurfaces(text) {
  const tag = /<ProofSurface\b|<\/ProofSurface>/g;
  let out = "";
  let last = 0;
  let depth = 0;
  for (const m of text.matchAll(tag)) {
    if (m[0] === "</ProofSurface>") {
      if (depth > 0 && --depth === 0) last = m.index + m[0].length;
    } else if (depth++ === 0) {
      out += text.slice(last, m.index);
    }
  }
  return depth === 0 ? out + text.slice(last) : out;
}

const filesUnder = (dir) =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? filesUnder(path) : /\.tsx?$/.test(name) ? [path] : [];
  });

/** { "components/v34/routes/x/y.tsx": { svg: 2, ... } } for every file with at least one direct visual. */
export function scan(routesDir = ROUTES, root = ROOT) {
  const found = {};
  for (const path of filesUnder(routesDir)) {
    const text = withoutProofSurfaces(stripComments(readFileSync(path, "utf8")));
    const counts = {};
    for (const [kind, pattern] of Object.entries(KINDS)) {
      const n = [...text.matchAll(pattern)].length;
      if (n > 0) counts[kind] = n;
    }
    if (Object.keys(counts).length > 0) found[relative(root, path).replaceAll("\\", "/")] = counts;
  }
  return found;
}

/** Every place the tree has more direct visuals than the baseline allows. */
export function overBaseline(found, baseline = BASELINE) {
  return Object.entries(found).flatMap(([file, counts]) =>
    Object.entries(counts)
      .filter(([kind, n]) => n > (baseline[file]?.[kind] ?? 0))
      .map(([kind, n]) => `${file}: ${n} direct ${kind} (baseline ${baseline[file]?.[kind] ?? 0})`));
}

export const totalVisuals = (found) => Object.values(found).reduce((sum, counts) => sum + Object.values(counts).reduce((a, b) => a + b, 0), 0);

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const found = scan();
  if (process.argv.includes("--print")) {
    console.log(JSON.stringify(found, null, 2));
  } else {
    const over = overBaseline(found);
    if (over.length > 0) {
      console.error(`check-proof-surface: ${over.length} direct visual(s) added outside <ProofSurface>:\n  ${over.join("\n  ")}\nDraw it through components/v34/ui/proof-surface.tsx.`);
      process.exit(1);
    }
    console.log(`check-proof-surface: ok (${totalVisuals(found)} direct visuals in ${Object.keys(found).length} files, baseline ${totalVisuals(BASELINE)}).`);
  }
}
