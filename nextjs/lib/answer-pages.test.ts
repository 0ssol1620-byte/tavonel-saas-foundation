import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { primaryCallToAction } from "./commercial-state";
import sitemap from "@/app/sitemap";
import AnswerPage from "@/components/v34/answer/answer-page";
import { CompareBody } from "@/components/v34/routes/compare/compare";
import { ANSWER_PAGES, PARSER_COMPARISON } from "./answer-pages";
import { ANSWER_PATHS } from "./answer-paths";
import { BENCHMARKS, BENCHMARK_SOURCES, ourScore } from "./compare-benchmarks";
import { AGENT_MCP_TOOLS } from "./agent-mcp-tools";
import { WORKFLOW_V36_AGENT_TOOLS } from "./agent-mcp-tools-workflow-v36";
import { WORKFLOW_ONTOLOGY_TOOLS } from "./workflow-mcp";

const root = join(import.meta.dirname, "..");
const render = (index: number) => renderToStaticMarkup(createElement(AnswerPage, { content: ANSWER_PAGES[index]! }));
const words = (text: string) => text.trim().split(/\s+/).length;

/** Every percentage a benchmark record can produce. */
const RECORDED = new Set(
  BENCHMARKS.flatMap((b) => [...b.ours.map(ourScore), ...b.published.map((row) => row.score)]).map((score) => `${score.toFixed(1)}%`),
);
/** Percentages inside a record's own prose (the Mem0 footnote, a row's condition). */
const RECORD_PROSE = JSON.stringify(BENCHMARKS);

describe("answer pages", () => {
  it("are the ones asked for", () => {
    expect(ANSWER_PAGES.map((page) => page.path)).toEqual(Object.values(ANSWER_PATHS));
  });

  it.each(ANSWER_PAGES.map((page, index) => [page.path, index] as const))("%s answers first, in the open, with both ways in", (path, index) => {
    const content = ANSWER_PAGES[index]!;
    const html = render(index);
    expect(words(content.answer)).toBeLessThanOrEqual(80);
    expect(html.match(/<h1\b/g)).toHaveLength(1);
    // The answer comes before the first table.
    expect(html.indexOf("<table")).toBeGreaterThan(html.indexOf(content.answer.slice(0, 40)));
    expect(html).toContain('href="/explore"');
    expect(html).toContain(`href="${primaryCallToAction().href}"`);
    const faq = [...html.matchAll(/<script type="application\/ld\+json">(.*?)<\/script>/g)].map((m) => JSON.parse(m[1]!)).find((node) => node["@type"] === "FAQPage");
    expect(faq?.mainEntity.map((q: { name: string; acceptedAnswer: { text: string } }) => [q.name, q.acceptedAnswer.text])).toEqual(
      content.faqSchema ? content.qa.map((item) => [item.question, item.answer]) : undefined,
    );
    // The answers are on the page, not folded away or left to structured data.
    expect(html).not.toMatch(/<details|undefined|NaN|\[object/);
    for (const item of content.qa) expect(html).toContain(item.question.replace(/'/g, "&#x27;"));
    expect(html.match(/<h3\b/g)!.length).toBeGreaterThanOrEqual(content.qa.length);
    expect(readFileSync(join(root, "app", path, "page.tsx"), "utf8")).toContain(`canonical: "${path}"`);
  });

  it("states no percentage the benchmark records do not hold", () => {
    for (let index = 0; index < ANSWER_PAGES.length; index += 1) {
      for (const [figure] of render(index).replace(/<[^>]*>/g, " ").matchAll(/\d+(?:\.\d+)?%/g)) {
        expect(RECORDED.has(figure) || RECORD_PROSE.includes(figure), `${ANSWER_PAGES[index]!.path}: ${figure}`).toBe(true);
      }
    }
  });

  it("types no score in the content module", () => {
    const source = readFileSync(join(root, "lib/answer-pages.ts"), "utf8");
    expect(source).not.toMatch(/\d+(?:\.\d+)?%/);
    // "2.0" is part of a product's name in the records, not a score.
    expect(source.replaceAll("Extend Parse 2.0", "")).not.toMatch(/\b\d{1,3}\.\d+\b/);
  });

  it("links out only to the sources the records or the page name", () => {
    for (let index = 0; index < ANSWER_PAGES.length; index += 1) {
      for (const [, href] of render(index).matchAll(/href="(https?:[^"]+)"/g)) expect([...BENCHMARK_SOURCES, ...(ANSWER_PAGES[index]!.sources ?? []).map((source) => source.href)]).toContain(href);
    }
  });

  it("shows both LlamaParse modes from the paper, and each mode's list price", () => {
    const score = (name: string) => PARSER_COMPARISON.table.rows.find(([system]) => system === name)?.[1];
    expect([score("LlamaParse"), score("LlamaParse (Agentic)"), score("Reducto"), score("Reducto (Agentic)")]).toEqual(["89.2%", "92.2%", "88.7%", "91.4%"]);
    const prices = Object.fromEntries(PARSER_COMPARISON.moreTables![0]!.rows.map((row) => [row[0], row[1]]));
    expect(prices).toMatchObject({ LlamaParse: "$3.75", "LlamaParse (Agentic)": "$12.50", Reducto: "$30.00", "Reducto (Agentic)": "$60.00" });
    expect(render(3)).not.toContain("No figure");
  });

  it("names only ontology tools a server in this repository registers", () => {
    const registered = new Set([...WORKFLOW_ONTOLOGY_TOOLS, ...AGENT_MCP_TOOLS, ...WORKFLOW_V36_AGENT_TOOLS].map((tool) => tool.name));
    const page = render(ANSWER_PAGES.findIndex((entry) => entry.path === ANSWER_PATHS.aiOntology));
    const named = [...page.matchAll(/\b(?:get|validate|propose|ask|list)_[a-z_]+\b/g)].map((m) => m[0]);
    expect(named.length).toBeGreaterThan(0);
    for (const name of named) expect(registered, name).toContain(name);
  });

  it("says of Supermemory only what was read, and keeps the honesty block", () => {
    const content = ANSWER_PAGES.find((page) => page.path === ANSWER_PATHS.tavonelVsSupermemory)!;
    const tables = [content.table, ...content.moreTables!];
    expect(tables.map((table) => table.title)).toEqual(expect.arrayContaining(["Side by side", "Where Supermemory wins", "Where Tavonel wins", "What we have not shown"]));
    const price = content.moreTables![0]!.rows.find(([question]) => question === "Price")!;
    expect(price[1]).toContain("Verify on vendor site");
    expect(content.table.rows.map((row) => row[0])).toEqual(["Supermemory", "Tavonel C-1, gpt-4o judge"]);
  });

  it("is in the sitemap and linked from /compare or /guide", () => {
    const urls = sitemap().map((entry) => new URL(entry.url).pathname);
    const linked = renderToStaticMarkup(createElement(CompareBody)) + readFileSync(join(root, "components/guide/guide-page.tsx"), "utf8");
    for (const path of Object.values(ANSWER_PATHS)) {
      expect(urls).toContain(path);
      expect(linked, path).toContain(`href="${path}"`);
    }
  });
});
