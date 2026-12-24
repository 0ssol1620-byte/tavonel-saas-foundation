import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { slugify, tocEntries } from "@/components/docs/page-toc";
import { SECTION_LABEL } from "./cookbook-content";
import { DOCS_GROUPS, DOCS_SECTIONS } from "./docs-content";

/*
  The two indexes a documentation page carries, and the ways each of them fails quietly.

  The section index (`DocsToc`) is a persistent list of every section beside the article, and its
  failure mode is not a crash: it is a list that no longer marks where you are, or a mobile
  disclosure that ships as an open panel above every page, or -- the worst of the three -- a
  second copy of the list whose ids collide with the first and break every jump link on the
  page. None of those throw.

  The in-page index (`PageToc`) is jump links, and its failure mode is a fragment that points at
  the wrong block. That is why the id is derived from the label and deduplicated, and why both
  halves are tested here rather than looked at.

  Rendering is not asserted through a DOM: this suite runs in Node with no jsdom and no testing
  library, and the interesting properties are either pure (the ids) or structural (what the
  server component's source contains). Geometry and overflow are Playwright's job --
  `e2e/overflow-audit.spec.ts` walks /docs/quickstart at seven widths.
*/

/* Line endings are normalised so a multi-line expectation below does not depend on them. */
const read = (path: string) => readFileSync(resolve(import.meta.dirname, path), "utf8").replace(/\r\n/g, "\n");
const sectionPage = read("../app/docs/[section]/page.tsx");
const docsHub = read("../app/docs/page.tsx");
const docsToc = read("../components/docs/docs-toc.tsx");
const tocCss = read("../components/docs/docs-toc.module.css");

/*
  The offset that keeps an anchored heading out from under the fixed header is declared once, as
  `html { scroll-padding-top }` in `app/tavonel.css`, and a per-target `scroll-margin-top` adds
  to it rather than replacing it -- so a jump landed roughly a header's height above its target.
  Six sheets carried one; the marker class `.anchor` existed for nothing else and is gone with
  them. This is the guard that used to live on that class.
*/
describe("one scroll offset for a fragment jump", () => {
  const sheets = [
    "../app/product-polish.css",
    "../components/docs/api-reference.module.css",
    "../components/docs/page-toc.module.css",
  ];

  it("declares the offset globally", () => {
    expect(read("../app/tavonel.css")).toContain("scroll-padding-top: calc(var(--header) + 16px)");
  });

  /*
    The declaration, not the word. `resources.module.css` explains in prose why a
    `scroll-margin-top` here would be wrong, so the colon is what separates a declaration from the
    sentence about it -- and it is matched anywhere on the line rather than at the head of one,
    because the offset `continuous-knowledge.module.css` carried was written inline in a
    single-line rule. The previous spelling, `/^s*scroll-margin-top:/m`, was missing the backslash
    on `\s` and therefore matched only a declaration at column zero, which no CSS rule has.
  */
  it.each(sheets)("adds no second offset in %s", (sheet) => {
    expect(read(sheet)).not.toMatch(/scroll-margin-top:/);
  });

  it.each(["../app/docs/[section]/page.tsx", "../app/cookbooks/[slug]/page.tsx", "../app/api/page.tsx", "../app/developers/page.tsx", "../app/docs/page.tsx"])(
    "leaves no reference to the retired marker class in %s",
    (page) => {
      expect(read(page)).not.toContain("page-toc.module.css");
    },
  );
});

describe("in-page table of contents", () => {
  it("derives a fragment from the text of the heading", () => {
    expect(slugify("Steps 1 to 4 — bash")).toBe("steps-1-to-4-bash");
    expect(slugify("claude_desktop_config.json / .mcp.json")).toBe("claude-desktop-config-json-mcp-json");
    expect(slugify("POST /compile-jobs")).toBe("post-compile-jobs");
  });

  it("never emits the same id twice, and never emits an empty one", () => {
    const entries = tocEntries(["Every request", "Every request", "———", "———"]);
    expect(entries.map((entry) => entry.id)).toEqual(["every-request", "every-request-2", "section", "section-2"]);
    expect(new Set(entries.map((entry) => entry.id)).size).toBe(entries.length);
    for (const entry of entries) expect(entry.id.length, JSON.stringify(entry)).toBeGreaterThan(0);
  });

  it("keeps the label the reader clicks and the fragment it lands on together", () => {
    const entries = tocEntries(["Resume after a disconnect"]);
    expect(entries).toEqual([{ id: "resume-after-a-disconnect", label: "Resume after a disconnect" }]);
  });

  /*
    The threshold, and the reason it is in the component rather than at each call site: a
    two-entry contents list costs a screenful and saves nobody a scroll, and a call site that
    forgot the check would ship one.
  */
  it("renders nothing until a page has three places to jump to", () => {
    const source = read("../components/docs/page-toc.tsx");
    expect(source).toContain("if (entries.length < 3) return null;");
  });

  it("is wired into the section page from the same data as the blocks", () => {
    expect(sectionPage).toContain("<PageToc entries={toc} />");
    expect(sectionPage).toContain("id={anchorIds.get(position)}");
    /*
      BA-201. The label used to come from a code block's caption or an endpoint's method and
      path, because those were the only labelled blocks the section data had -- so the jump list
      on the quickstart named three languages and no concept. The sections carry real
      subheadings now, and the rail lists those and nothing else; a code block or an endpoint is
      reached through the heading that introduces it.
    */
    expect(sectionPage).toContain('return block.kind === "heading" ? block.text : null;');
    expect(sectionPage, "a code caption is not a landmark").not.toContain("if (block.kind === \"code\") return block.label;");
  });

  /*
    Exported so the cookbook route can reuse it rather than growing a second jump list with its
    own slug rules. Named here because an export with no importer is the first thing a cleanup
    deletes.
  */
  it("exports the component and its id helper", () => {
    const source = read("../components/docs/page-toc.tsx");
    expect(source).toContain("export function PageToc(");
    expect(source).toContain("export function tocEntries(");
  });

  /*
    The cookbook route reuses it, which is the reason the export exists.

    That route shipped its own `<nav aria-label="Sections on this page">` with ids typed as
    `#cookbook-${section.key}` -- a second jump list with a second set of slug rules, and two
    strings that had to agree for a link to land. It now derives both halves from one
    `tocEntries` call, so the anchor and the link that names it cannot disagree, and the header
    clearance comes with it instead of being rediscovered. The last assertion is the one that
    stops the old list growing back beside the new one.
  */
  it("is reused by the cookbook route rather than copied", () => {
    const cookbook = read("../app/cookbooks/[slug]/page.tsx");
    expect(cookbook).toContain('import { PageToc, tocEntries } from "@/components/docs/page-toc";');
    expect(cookbook).toContain("<PageToc entries={toc} />");
    /*
      BA-178 moved the six run-dependent sections out of the body and into one closing block, so
      the jump list is the ready sections plus that block rather than all twelve labels. Still one
      `tocEntries` call and still one derivation: the ids are joined back by the same order the
      page renders, which is what this pins.
    */
    expect(cookbook).toContain("const toc = tocEntries([...ready.map((section) => SECTION_LABEL[section.key]), PENDING_HEADING]);");
    expect(cookbook).toContain("id={toc[ready.length]!.id}");
    // The id sits on the element the link points at.
    expect(cookbook).toContain('<h2 id={id}>');
    expect(cookbook).toContain("id={toc[order]!.id}");
    expect(cookbook).not.toContain("#cookbook-");
    expect(cookbook).not.toContain('aria-label="Sections on this page"');
    // Six ready sections and the closing block, so the component's three-entry threshold cannot
    // silence this page. The label set is still checked for collisions across all twelve, because
    // a run opening a locked section brings its label back into the same list.
    expect(Object.keys(SECTION_LABEL).length).toBeGreaterThanOrEqual(3);
    expect(tocEntries(Object.values(SECTION_LABEL)).map((entry) => entry.id))
      .toHaveLength(Object.keys(SECTION_LABEL).length);
  });
});

/*
  BA-202. The eyebrow above every title on these five pages was `<b>LABEL</b><span />TEXT`, with
  the empty span styled as a 34px rule. A rule is not a character: the accessible name and every
  text extraction read the two clauses as one word -- "DEVELOPERSONE WORLD",
  "DOCUMENTATIONAPI 2026-09-02.1", "DOCUMENTATIONAll sections".

  The fix was the audit's second option: mark the rule decorative, and put a real separator in
  the text.

  BQ-099 removes the cause instead of managing it. An eyebrow that restated the page name above
  the H1 is deleted, and one that was carrying a section's name is the `<h2>` it was acting as,
  so most of these pages have no eyebrow left at all -- the "renders no eyebrow" precondition
  this used to assert is now the intended state, not a sign the pattern moved.

  What still has to hold is the accessible name: whatever eyebrow survives may not fuse two
  clauses together with a rule that reads as nothing. So the assertion is the same and the
  precondition is inverted -- the surfaces are read for any eyebrow they still carry, and a page
  with none passes.
*/
describe("an eyebrow that survives reads as its own clauses", () => {
  const SURFACES = [
    "../app/developers/page.tsx",
    "../app/docs/page.tsx",
    "../app/docs/[section]/page.tsx",
    "../app/cookbooks/[slug]/page.tsx",
    "../app/cookbooks/page.tsx",
  ];

  /*
    BQ-056. /ko used to be the fifth surface here, and is now the case below it.

    Its five eyebrows were the numbered section kickers -- "01 / TAVONEL WORKS" through "05 /
    READY FOR AI" -- a third ordinal system on a page that already numbers a six-step grid inside
    one of those sections, above headings they restated. A kicker that says what the heading
    below it says is deleted rather than restyled, so there is no two-clause label left on that
    page to separate. The tripwire moves with it: that page must render none, not some.
  */
  it("/ko renders no page of its own: the route answers 308 and app/ko is gone", () => {
    expect(existsSync(new URL("../app/ko", import.meta.url))).toBe(false);
  });

  it.each(SURFACES)("%s separates the label from the text it sits beside", (surface) => {
    const source = read(surface);
    const eyebrows = [...source.matchAll(/<p className="(?:slate|one-path-eyebrow)">([\s\S]*?)<\/p>/g)].map((match) => match[1]!);
    for (const eyebrow of eyebrows) {
      expect(eyebrow, "the rule is decorative and says so: " + eyebrow).not.toContain("<span />");
      // A separator is owed only where there are two clauses: a label, the rule, and text after
      // it. A one-clause eyebrow -- a bare label, or a rule that leads -- has nothing to separate.
      const after = eyebrow.split('<span aria-hidden="true" />')[1] ?? "";
      if (!eyebrow.includes("<b>") || after.trim() === "") continue;
      expect(eyebrow, "two clauses fused into one accessible name: " + eyebrow).toMatch(/\/>·/);
    }
  });

  /*
    The other half of BQ-099, which is what stops the deleted eyebrows growing back: no page in
    this set may put an eyebrow immediately above its own H1 again. That is the shape the audit
    counted nineteen of, and every one of them restated the page's own name.
  */
  it.each(SURFACES)("%s does not restate its own name above the H1", (surface) => {
    /*
      /cookbooks/<slug> is the one page in the set that keeps a label above its title, and the
      label is the workflow family the record declares -- a fact the title does not carry, pinned
      by `lib/cookbook-content.test.ts`. So the shape allowed here is that expression and nothing
      else: a literal string above an H1 on this page fails like it does on the other five.
    */
    const source = read(surface).replace('<p className="slate">{WORKFLOW_LABEL[record.workflowId]}</p>', "");
    expect(source).not.toMatch(/<p className="(?:slate|one-path-eyebrow)">[\s\S]*?<\/p>\s*<h1/);
  });
});

describe("Docs hub reading layout", () => {
  it("keeps two layout children and puts the jump list inside the index column", () => {
    const start = docsHub.indexOf('<div className="body docs-hub-body">');
    const end = docsHub.indexOf("\n      </div></div></section>", start);
    expect(start, "the Docs hub body has its named layout wrapper").toBeGreaterThanOrEqual(0);
    expect(end, "the Docs hub body closes").toBeGreaterThan(start);
    const body = docsHub.slice(start, end);
    const directChildren = body.split("\n")
      .filter((line) => /^        <[A-Za-z]/.test(line))
      .map((line) => line.trim().match(/^<([A-Za-z][\w.]*)/)?.[1]);
    expect(directChildren, "the body keeps its two-column layout contract").toEqual(["div", "div"]);
    expect(body).toContain('<div className="stack docs-hub-intro">');
    expect(body).toContain('<div className="stack docs-hub-index">\n          <PageToc entries={groups} />');
    expect([...body.matchAll(/<PageToc entries=\{groups\} \/>/g)]).toHaveLength(1);
  });
});

/*
  EN-0. The six task guides were reachable from no documentation page. The hub lists them beside the
  two featured starting points, as one link to the index -- never to a draft record directly.
*/
describe("the docs hub reaches the cookbooks", () => {
  it("links the cookbooks index from the featured starting points, and no record", () => {
    const intro = docsHub.slice(docsHub.indexOf('<div className="stack docs-hub-intro">'), docsHub.indexOf('<div className="stack docs-hub-index">'));
    expect(intro).toContain('href={"/cookbooks" as Route}');
    expect(docsHub).not.toContain("/cookbooks/");
  });
});

describe("documentation section index", () => {
  it("lists every group and every section, from the documentation data", () => {
    expect(docsToc).toContain("DOCS_GROUPS.map");
    expect(docsToc).toContain("DOCS_SECTIONS.filter((section) => section.group === group)");
    // Not a second hand-written list: there are twenty-two sections and five groups, and the
    // component names none of them.
    for (const section of DOCS_SECTIONS) expect(docsToc, section.slug).not.toContain(`"${section.slug}"`);
    for (const group of DOCS_GROUPS) expect(docsToc, group).not.toContain(`"${group}"`);
  });

  it("marks the section being read, with the attribute assistive technology reads", () => {
    expect(docsToc).toContain('aria-current={section.slug === current ? "page" : undefined}');
    // BQ-030: the anchor carries a class now, so app/ux-polish.css stops reading a list of
    // twenty-two sections as twenty-two prose links. What the rule below styles is the same
    // anchor in the same state; only the selector it is reached by changed.
    expect(tocCss).toContain('.list .link[aria-current="page"]');
  });

  // Phase 4-B density: the rail link and the table row are 44px targets at every width, figures align by digit, the lede holds the 68ch measure.
  it("keeps the docs density rules: 44px rail links, tabular-nums 12px-block table cells, 68ch lede", () => {
    const rule = (selector: string) => {
      const at = tocCss.indexOf(`${selector} {`);
      expect(at, selector).toBeGreaterThanOrEqual(0);
      return tocCss.slice(at, tocCss.indexOf("}", at));
    };
    expect(rule(".list .link")).toMatch(/min-height:\s*44px[^}]*display:\s*flex/);
    expect(tocCss).not.toMatch(/\.list \.link \{[^}]*padding:\s*6px/);
    expect(rule(".layout :global(.docs-table :is(th, td))")).toContain("font-variant-numeric: tabular-nums");
    expect(tocCss).toMatch(/@media \(min-width: 621px\) \{\s*\.layout :global\(\.docs-table :is\(th, td\)\) \{ padding: 12px 10px; \}/);
    expect(rule(".layout .readingLayout > :global(.lede)")).toContain("max-width: 68ch");
  });

  it("needs no client JavaScript: a details element and real links", () => {
    expect(docsToc).not.toContain("use client");
    expect(docsToc).not.toContain("useState");
    expect(docsToc).toContain("<details");
    expect(docsToc).toContain("<summary>Docs index</summary>");
    // Closed by default is the whole point of the mobile rendering: an open panel would push
    // every article on the site down by twenty-two rows.
    expect(docsToc).not.toMatch(/<details[^>]*\sopen/);
  });

  it("exposes one Documentation landmark at a time and no ids to collide", () => {
    expect([...docsToc.matchAll(/aria-label="Documentation"/g)]).toHaveLength(2);
    expect(tocCss).toContain(".column { display: none; }");
    expect(tocCss).toContain(".disclosure { display: none; }");
    // Two renderings of one list: an id in either of them would be duplicated in the document.
    expect(docsToc).not.toContain("id=");
  });

  it("is a sibling of the two-column body, not a third child of it", () => {
    // e2e/public-layout-balance.spec.ts asserts `main .body` never has more than two visible
    // direct children; putting the index inside it would fail that on every docs section.
    expect(sectionPage).toContain([
      '<div className={layout.layout}>',
      '        <DocsToc current={section} />',
      '        <div className="body">',
    ].join("\n"));
  });

  it("keeps the pager and the way back to the index", () => {
    expect(sectionPage).toContain('className="docs-pager"');
    /*
      BQ-137: the way back is the breadcrumb now, not a link inside the eyebrow. It is the same
      destination from the same declaration the page already emits for a crawler -- `trail`, read
      by both `BreadcrumbJsonLd` and `DocBreadcrumb` -- so the reader's path up and the machine
      graph cannot disagree.
    */
    expect(sectionPage).toContain("<DocBreadcrumb trail={trail} />");
    expect(sectionPage).toContain('{ name: "Documentation", path: "/docs" }');
  });

  it("swaps column for disclosure at the width the site header does", () => {
    expect(tocCss).toContain("@media (min-width: 1080px)");
    expect(read("../app/tavonel.css")).toContain("@media (max-width: 1079px)");
  });
});

/*
  WO-UI-G (founder 2026-11-30: "some layout overlaps, it is the old template"). /api drew its 52px H1 over the
  operations because it borrowed the editorial `.body` grid, whose first column app/tavonel.css pins sticky from
  1321px, and then laid the reference across both columns. These are the structural halves of the fix; the
  geometry is e2e/docs-reading-layout.spec.ts (the reading measurement at 0, 40 and 80% of both pages).
*/
describe("the reference pages sit on the V34 reference layout", () => {
  const apiPage = read("../app/api/page.tsx");
  const apiCss = read("../components/docs/api-reference.module.css");

  it("/api no longer uses the editorial grid whose title column sticks", () => {
    expect(apiPage).not.toContain('className="body"');
    expect(apiPage).not.toContain("styles.full");
    expect(apiPage).toContain("styles.layout");
    // Both reference pages carry the one reading surface palette (app/product-polish.css).
    expect(apiPage).toContain("scene doc docs-reading-surface");
  });

  it("/api keeps its jump list as a disclosure rail, and the H1 stays first in the document", () => {
    expect(apiPage).toContain('<details className={styles.rail} data-sticky-allowed="">');
    expect(apiPage).toContain("<PageToc entries={groups} />");
    expect(apiPage.indexOf("<h1")).toBeLessThan(apiPage.indexOf("<PageToc"));
    expect([...apiPage.matchAll(/<h1\b/g)]).toHaveLength(1);
  });

  it("nothing but the contents rail sticks, and it sticks one gap under the V34 header", () => {
    for (const [name, css] of [["api-reference.module.css", apiCss], ["docs-toc.module.css", tocCss]] as const) {
      // The selector of each block that declares it: the text between the nearest brace before the block and the block.
      const stuck = [...css.matchAll(/position:\s*sticky/g)].map((match) => {
        const open = css.lastIndexOf("{", match.index);
        return css.slice(Math.max(css.lastIndexOf("}", open), css.lastIndexOf("{", open - 1)) + 1, open).trim().replace(/\s+/g, " ");
      });
      expect(stuck.length, `${name} declares a sticky rail`).toBeGreaterThan(0);
      for (const selector of stuck) expect(selector, `${name} sticks ${selector}`).toMatch(/\.(rail|localIndex)\b/);
    }
    // The offset is the header's own token, not a number: a fixed 96px was under a bar that is 66px and in flow.
    expect(apiCss).toContain("top: calc(var(--v34-header-h) + 24px)");
    expect(tocCss).toContain("top: calc(var(--v34-header-h) + 24px)");
  });

  it("an opened example scrolls inside its own box instead of widening a phone page", () => {
    // 390px: an implicit grid track took the <pre>'s min-content and stretched the document with it.
    expect(apiCss).toMatch(/\.examples\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/);
  });

  it("the page's own index is closed by default and shown as a side rail only where the engine can show a closed body", () => {
    expect(sectionPage).toContain('<details className={layout.localIndex} data-sticky-allowed="">');
    expect(sectionPage).not.toMatch(/<details[^>]*\sopen/);
    expect(apiPage).not.toMatch(/<details className=\{styles\.rail\}[^>]*\sopen/);
    for (const css of [apiCss, tocCss]) {
      expect(css).toContain("@supports selector(::details-content)");
      expect(css).toContain("content-visibility: visible");
    }
  });
});
