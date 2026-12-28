import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import Page from "@/app/guide/what-is-an-ai-ontology/page";
import AnswerPage from "@/components/v34/answer/answer-page";
import OntologyDiagram from "@/components/v34/answer/ontology-diagram";
import { AI_ONTOLOGY, CLAUDE_CITATIONS } from "./answer-pages";
import { ONTOLOGY_ARTICLE } from "./guide-article";

const html = renderToStaticMarkup(createElement(AnswerPage, { content: AI_ONTOLOGY, figure: createElement(OntologyDiagram), article: ONTOLOGY_ARTICLE }));
const jsonLd = [...html.matchAll(/<script type="application\/ld\+json">(.*?)<\/script>/g)].map((m) => JSON.parse(m[1]!));

describe("ontology guide article", () => {
  it("is what the route renders", () => {
    const element = (Page() as { props: { children: { props: { article: unknown } } } }).props.children;
    expect(element.props.article).toBe(ONTOLOGY_ARTICLE);
  });

  it("gives every content h2 a semantic id that the contents list links to, in page order", () => {
    // The closing call to action is a shared strip with its own fixed id, not a chapter.
    const ids = [...html.matchAll(/<h2\b[^>]*?\bid="([^"]+)"/g)].map((m) => m[1]!).filter((id) => id !== "v34-final-title");
    expect(html.match(/<h2\b/g)).toHaveLength(ids.length + 1);
    for (const id of ids) expect(id).toMatch(/^[a-z]+(-[a-z]+)*$/);
    expect(new Set(ids).size).toBe(ids.length);
    const toc = html.match(/<nav[^>]*aria-label="On this page".*?<\/nav>/s)![0];
    expect([...toc.matchAll(/href="#([^"]+)"/g)].map((m) => m[1])).toEqual(ids);
  });

  it("states author and dates in the open and in TechArticle, beside FAQPage", () => {
    expect(html).toContain('<time dateTime="2026-12-27">December 27, 2026</time>');
    expect(html).toContain('<time dateTime="2026-12-28">December 28, 2026</time>');
    expect(html).toContain(">TAVONEL<");
    const types = jsonLd.map((node) => node["@type"]);
    expect(types).toEqual(expect.arrayContaining(["BreadcrumbList", "FAQPage", "TechArticle"]));
    expect(jsonLd.find((node) => node["@type"] === "TechArticle")).toMatchObject({
      datePublished: ONTOLOGY_ARTICLE.published,
      dateModified: ONTOLOGY_ARTICLE.modified,
      mainEntityOfPage: "https://tavonel.com/guide/what-is-an-ai-ontology",
    });
  });

  it("links every external source it cites", () => {
    expect(AI_ONTOLOGY.sources!.length).toBeGreaterThan(0);
    for (const source of AI_ONTOLOGY.sources!) expect(html).toContain(`href="${source.href}"`);
  });

  it("leaves other answer pages without the article dressing", () => {
    const other = renderToStaticMarkup(createElement(AnswerPage, { content: CLAUDE_CITATIONS }));
    expect(other).not.toContain("On this page");
    expect(other).not.toContain("TechArticle");
  });
});
