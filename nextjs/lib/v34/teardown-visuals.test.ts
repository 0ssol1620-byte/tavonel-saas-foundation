import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Body as MissesBody, GLANCE } from "@/components/v34/routes/journal-lme-misses/lme-misses-article";
import { ArticleLayout, type ArticleBlock } from "@/components/v34/ui/article-layout";
import { headingIds } from "@/components/v34/ui/article-toc";
import { EvidenceZoom } from "@/components/v34/ui/evidence-zoom";
import misses from "@/public/benchmark-data/longmemeval-s-500q-misses.json";
import { parseRules } from "./css-containment.test";

/*
  The teardown parts: names and keyboard paths from a server render, and the sheet rules that keep
  them inside a 390px phone. Node has no layout engine, so the width checks are on the CSS: they
  catch a fixed width or an unshrinkable track, not every possible overflow.
*/

const zoom = renderToStaticMarkup(createElement(EvidenceZoom, {
  id: "p39", src: "/p39.webp", width: 800, height: 600, alt: "A schematic.", label: "p.39 Fig. 26",
  marks: [
    { tone: "answer", left: 10, top: 10, width: 20, height: 5, note: "R30 reads 51K." },
    { tone: "trap", left: 10, top: 2, width: 20, height: 5, note: "R29 reads 100K." },
  ],
}));

const layout = (blocks: readonly ArticleBlock[]) =>
  renderToStaticMarkup(createElement(ArticleLayout, { title: "T", published: "2026-12-27", breadcrumb: [], blocks, sources: [] }));
const h2 = (text: string): ArticleBlock => ({ kind: "h2", text });

describe("EvidenceZoom", () => {
  it("opens and closes with plain fragment links that have accessible names", () => {
    expect(zoom).toMatch(/<a id="p39-plate"[^>]*href="#p39"[^>]*aria-label="Enlarge the crop: p\.39 Fig\. 26"/);
    expect(zoom).toMatch(/<div id="p39"[^>]*role="group"[^>]*aria-label="Enlarged crop: p\.39 Fig\. 26"[^>]*tabindex="-1"/);
    expect(zoom).toMatch(/href="#p39-plate"[^>]*aria-label="Close the enlarged crop: p\.39 Fig\. 26"/);
    expect(zoom).not.toContain("<button");
  });

  it("numbers the pins and the notes alike, and hides the drawn pins from a screen reader", () => {
    expect(zoom.match(/<span aria-hidden="true" class="[^"]*" style=/g)).toHaveLength(4);
    expect(zoom).toMatch(/>1<\/span><span>R30 reads 51K\./);
    expect(zoom).toMatch(/>2<\/span><span>R29 reads 100K\./);
  });
});

describe("On this page", () => {
  it("gives every heading a unique id", () => {
    expect(headingIds(["The misses", "The misses", "!!"]).map((item) => item.id)).toEqual(["s-the-misses", "s-the-misses-2", "s-section"]);
  });

  it("lists three or more headings as numbered links that resolve", () => {
    const html = layout([h2("One"), h2("Two"), h2("Three")]);
    expect(html).toContain('aria-label="On this page"');
    const targets = [...html.matchAll(/href="#(s-[^"]+)"/g)].map((match) => match[1]);
    expect(targets).toEqual(["s-one", "s-two", "s-three"]);
    for (const id of targets) expect(html).toContain(`<h2 id="${id}"`);
    expect(html).toMatch(/aria-hidden="true">01<\/span>/);
  });

  it("stays away from a short article", () => {
    expect(layout([h2("One"), h2("Two")])).not.toContain("On this page");
  });
});

describe("the misses teardown", () => {
  const html = renderToStaticMarkup(createElement(MissesBody, { published: "2026-12-27", modified: "2026-12-27" }));

  it("prints four cards whose figures come from the published file", () => {
    expect(GLANCE).toHaveLength(4);
    expect(GLANCE[0]!.value).toBe(`${misses.correct}/${misses.questions}`);
    expect(GLANCE[1]!.value).toBe(String(misses.misses.length));
    expect(html).toContain('aria-label="At a glance"');
  });

  it("says each row's standing in words", () => {
    expect(html).toContain('aria-label="What this page shows and what it does not"');
    for (const word of ["Shown", "Not traced", "Not published", "Seen before", "Not tested"]) expect(html).toContain(`>${word}</span>`);
  });
});

describe("nothing is wider than a 390px phone", () => {
  const sheets = ["at-a-glance", "limit-matrix", "evidence-zoom", "article-toc", "article-layout"];
  const read = (name: string) => readFileSync(join(import.meta.dirname, `../../components/v34/ui/${name}.module.css`), "utf8");

  it.each(sheets)("%s sets no width floor above the phone and no unwrappable line", (name) => {
    /* Rules behind a min-width query never reach a phone. */
    const phone = read(name).replace(/@media \(min-width: \d+px\) \{[\s\S]*?\n\}/g, "");
    for (const { selector, body } of parseRules(phone)) {
      for (const [, px] of body.matchAll(/(?:^|[;{\s])(?:min-width|width)\s*:\s*(\d+)px/g)) expect(Number(px), selector).toBeLessThanOrEqual(44);
      expect(body, selector).not.toMatch(/white-space\s*:\s*nowrap|100vw/);
    }
  });

  it("lays the cards and the matrix in one shrinkable column on a phone", () => {
    for (const [name, selector] of [["at-a-glance", ".grid"], ["limit-matrix", ".row"]]) {
      const base = parseRules(read(name!).replace(/@media \(min-width: \d+px\) \{[\s\S]*?\n\}/g, "")).find((rule) => rule.selector === selector);
      expect(base?.body, name).toContain("grid-template-columns: minmax(0, 1fr);");
    }
  });
});
