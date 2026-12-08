import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(resolve(process.cwd(), path), "utf8");

/*
  2026-12-08, the `/` LCP lane that followed PR #299.

  `app/tavonel.css` reached every route whole: 1,295 style rules, 132,554 bytes as the chunk
  `next build` emitted, and on `/` at 412x823 exactly 37 of those rules matched an element. Every
  public route was served from a production build at 412 and 1440 and read for the rules that match
  (`scripts/launch-qa/css-scope-coverage.mjs`, receipts beside the PR), and the routes a rule belongs
  to are what the split below follows: a rule any page that does not import a sheet can still match
  stays in `tavonel.css`.

  What this file guards is the half a measurement cannot: the sheets must not creep back into the
  global cascade, `/` must not start importing a surface it does not draw, and the route that lost
  an import renders with none of its own rules. A class that is written by code no scan can see (a
  name built from a template, a state the audit never opened) stays in `tavonel.css` on purpose.
*/

/* app/<entry> imports exactly these sheets, in this order, and nothing else of the split. */
const ENTRIES: Array<[string, string[]]> = [
  ["api/page.tsx", ["tavonel-public.css", "tavonel-docs.css"]],
  ["auth/callback/page.tsx", ["tavonel-workspace.css"]],
  ["benchmarks/page.tsx", ["tavonel-public.css", "tavonel-stories.css"]],
  ["benchmarks/gdp-pdf/page.tsx", ["tavonel-public.css"]],
  ["changelog/page.tsx", ["tavonel-public.css", "tavonel-trust.css"]],
  ["contact/page.tsx", ["tavonel-stories.css"]],
  ["cookbooks/page.tsx", ["tavonel-public.css", "tavonel-docs.css"]],
  ["cookbooks/[slug]/page.tsx", ["tavonel-public.css"]],
  ["demo/page.tsx", ["tavonel-public.css"]],
  ["dev/compile-stage/page.tsx", ["tavonel-workspace.css"]],
  ["docs/page.tsx", ["tavonel-public.css", "tavonel-docs.css"]],
  ["docs/[section]/page.tsx", ["tavonel-public.css", "tavonel-docs.css"]],
  ["enterprise/page.tsx", ["tavonel-product.css"]],
  ["evaluation/page.tsx", ["tavonel-public.css", "tavonel-stories.css"]],
  ["evidence/page.tsx", ["tavonel-public.css"]],
  ["guide/page.tsx", ["tavonel-public.css", "tavonel-docs.css"]],
  ["how-it-works/page.tsx", ["tavonel-public.css"]],
  ["integrations/page.tsx", ["tavonel-public.css", "tavonel-connect.css"]],
  ["knowledge-compiler/page.tsx", ["tavonel-public.css"]],
  ["login/page.tsx", ["tavonel-workspace.css"]],
  ["pricing/page.tsx", ["tavonel-public.css", "tavonel-pricing.css"]],
  ["privacy/page.tsx", ["tavonel-public.css"]],
  ["product/page.tsx", ["tavonel-public.css"]],
  ["product/compiled-world/page.tsx", ["tavonel-public.css", "tavonel-product.css"]],
  ["product/continuous-knowledge/page.tsx", ["tavonel-public.css", "tavonel-product.css"]],
  ["product/document-understanding/page.tsx", ["tavonel-public.css"]],
  ["refunds/page.tsx", ["tavonel-public.css", "tavonel-trust.css"]],
  ["reproducibility/page.tsx", ["tavonel-public.css"]],
  ["research/notes/page.tsx", ["tavonel-public.css", "tavonel-stories.css"]],
  ["research/program/page.tsx", ["tavonel-public.css"]],
  ["resources/page.tsx", ["tavonel-public.css"]],
  ["solutions/page.tsx", ["tavonel-public.css"]],
  ["solutions/[slug]/page.tsx", ["tavonel-public.css", "tavonel-solutions.css"]],
  ["sources/page.tsx", ["tavonel-public.css", "tavonel-connect.css"]],
  ["status/page.tsx", ["tavonel-public.css", "tavonel-trust.css"]],
  ["subprocessors/page.tsx", ["tavonel-public.css", "tavonel-trust.css"]],
  ["terms/page.tsx", ["tavonel-public.css"]],
  ["trust/page.tsx", ["tavonel-public.css", "tavonel-trust.css"]],
  ["workspace/page.tsx", ["tavonel-workspace.css"]],
  ["workspace/[surface]/page.tsx", ["tavonel-workspace.css"]],
  ["workspace/[surface]/[detail]/page.tsx", ["tavonel-workspace.css"]],
];

describe("tavonel.css route scope", () => {
  it("keeps the base sheet in the root and every surface sheet out of it", () => {
    const globals = read("app/globals.css");
    expect(globals).toContain('@import "./tavonel.css"');
    for (const sheet of ["public", "workspace", "docs", "connect", "pricing", "trust", "solutions", "product", "stories"]) {
      expect(globals).not.toContain(`@import "./tavonel-${sheet}.css"`);
    }
  });

  it("leaves the front door on the base sheet alone", () => {
    const home = read("app/page.tsx");
    expect(home).not.toMatch(/tavonel-(public|workspace|docs|connect|pricing|trust|solutions|product|stories)\.css/);
  });

  it("keeps a surface's rules out of the sheet every route pays for", () => {
    /* One selector per sheet that only that surface renders; if it is in tavonel.css, the split
       has been undone for that surface whatever the imports say. */
    const scoped: Array<[string, string]> = [
      ["tavonel-public.css", ".btn-secondary"],
      ["tavonel-docs.css", ".docs-index"],
      ["tavonel-workspace.css", ".workspace-preflight-blocked"],
      ["tavonel-connect.css", ".integration-facts"],
      ["tavonel-pricing.css", ".pricing-faq"],
      ["tavonel-trust.css", ".processor-list"],
      ["tavonel-solutions.css", ".solution-page"],
      ["tavonel-product.css", ".sample-frame"],
      ["tavonel-stories.css", ".contact-form"],
    ];
    const base = read("app/tavonel.css");
    for (const [sheet, selector] of scoped) {
      expect(read(`app/${sheet}`), `${selector} is not in ${sheet}`).toContain(selector);
      /* The prose in the base sheet names selectors it explains; a rule is the selector and its brace. */
      expect(base, `${selector} is in the base sheet again`).not.toContain(`${selector} {`);
    }
  });

  it.each(ENTRIES)("app/%s imports the sheets that style its classes, first", (entry, sheets) => {
    const imports = [...read(`app/${entry}`).matchAll(/^import\s+(?:[^"';]+\s+from\s+)?["']([^"']+)["'];?$/gm)]
      .map((match) => match[1]);
    expect(imports.slice(0, sheets.length)).toEqual(sheets.map((sheet) => `@/app/${sheet}`));
  });
});
