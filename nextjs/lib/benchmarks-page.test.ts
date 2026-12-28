import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { sortRows } from "../app/benchmarks/leaderboard-model";
import { RESULT_BOARDS } from "./e2e-results";

/*
  The site chrome reads the router. There is no router in a node test, and `usePathname()`
  returns null rather than throwing, which the navigation then tries to call `.replace` on. The
  stub is the route this page is at, so the chrome renders the same nav state it renders in the
  app; nothing under test reads it.
*/
vi.mock("next/navigation", () => ({
  usePathname: () => "/benchmarks",
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: () => {}, replace: () => {}, prefetch: () => {}, back: () => {} }),
}));

const { default: BenchmarksPage } = await import("../app/benchmarks/page");
const { default: ResearchNotesPage } = await import("../app/research/notes/page");

const html = renderToStaticMarkup(createElement(BenchmarksPage));
const text = html.replace(/<[^>]*>/g, " ").replace(/&[a-z]+;|&#x?[0-9a-f]+;/gi, " ");

const read = (relative: string) => readFileSync(path.join(import.meta.dirname, "..", relative), "utf8");

describe("the rendered /benchmarks page", () => {
  it("never says accuracy", () => {
    expect(html.toLowerCase()).not.toContain("accuracy");
  });

  /*
    2026-11-10 public-copy cleanup (founder direction): intended re-pin. The document-reader board
    was an internal model-selection experiment. Its row labels, notes, hosted-row price mechanics
    and the not-supported box left the page, so the board assertions became absence assertions.
  */
  it("publishes no internal model-selection material or process vocabulary", () => {
    for (const internal of [
      "opus5_subscription", "ARENA_CONTRACT", "api_equivalent", "masterplan", "Model Arena",
      "FOUNDER_EXCLUDED", "founder", "subscription surface", "scalar", "Not supported",
      "Blind quality", "campaign", " lane", "router", "low-quality",
    ]) {
      expect(text, internal).not.toContain(internal);
    }
  });

  it("still publishes the evaluation design and the qualification protocol", () => {
    expect(text).toContain("GDP.pdf evaluation design");
    expect(text.indexOf("Results from our runs")).toBeLessThan(text.indexOf("Archive and transparency"));
    expect(text.indexOf("Archive and transparency")).toBeLessThan(text.indexOf("GDP.pdf evaluation design"));
    expect(text).toContain("The qualification contract");
    expect(html).toContain('href="/research/notes"');
  });

  it("never prints a price per page", () => {
    expect(text.toLowerCase()).not.toMatch(/per 1,?000 pages\s*\$/);
    expect(text.toLowerCase().match(/\$[\d.]+\s*\/\s*page/g) ?? []).toEqual([]);
  });

  /* 2026-11-10 (founder direction): intended re-pin. The GDP.pdf run page stays reachable at its URL, noindex, and unlinked. */
  it("neither links nor imports the GDP.pdf run page", () => {
    // The external Surge benchmark URL ends in the same path, so pin the internal route by href.
    expect(html).not.toContain('href="/benchmarks/gdp-pdf"');
    expect(read("app/benchmarks/page.tsx")).not.toMatch(/from\s+["'].*benchmarks\/gdp-pdf/);
  });

  /* 2026-12-24: the RealDoc-Bench board prints Extend's published Reducto rows, under Extend's name and source. */
  it("restates no other parser's row outside that sourced board", () => {
    expect(text).toContain("Published by Extend");
    for (const name of ["LlamaParse", "LlamaIndex", "Mistral OCR", "Unstructured"]) {
      expect(text).not.toContain(name);
    }
  });

  it("prints no local filesystem path", () => {
    expect(html).not.toContain("C:/");
    expect(html).not.toContain("Users/");
  });
});

/*
  2026-11-10: the document-reader board, its chart component and its stylesheet were deleted with
  the rest of the internal model-selection material, so their 360px and scroll-frame invariants
  went with them. The reduced-motion check on the evidence highlight stays.
*/
describe("reduced motion", () => {
  it("animates nothing in the evidence highlight, so there is nothing for reduced motion to turn off", () => {
    const file = read("components/evidence/region-highlight.module.css");
    expect(file).not.toMatch(/\btransition\s*:/);
    expect(file).not.toMatch(/\banimation\s*:/);
    expect(file).not.toMatch(/@keyframes/);
  });
});

describe("retired pre-C1 benchmarks", () => {
  const notes = renderToStaticMarkup(createElement(ResearchNotesPage));

  it.each([["benchmarks", html], ["research notes", notes]])("omits retired claims from %s", (_, page) => {
    expect(page).not.toMatch(/\bR-0[123]\b|olmOCR|\b80\.6\b|\b53\.7\b|\b26\.9 points\b|\b40\.4%|\b404 (?:of 1,000|were refused)\b|\/research\/receipts\//i);
  });

  it("keeps the verification paths on the research notes route", () => {
    expect(notes).toContain("What a benchmark result must carry");
    expect(notes).toContain('href="/benchmarks"');
    expect(notes).toContain('href="/reproducibility"');
  });

  it.each([
    "R-01-recovery-counterfactual-olmocr-2026-08-08.json",
    "R-02-knowledge-compilation-properties-2026-08-08.json",
    "R-03-olmocr-bench-evaluation-2026-08-04.json",
  ])("does not ship %s as a public download", (file) => {
    expect(existsSync(path.join(import.meta.dirname, "../public/research/receipts", file))).toBe(false);
  });
});

describe("the top of /benchmarks", () => {
  it("links the four sections in page order", () => {
    const at = ["overview", "honesty-notes", "results", "methodology"].map((id) => {
      expect(html).toContain(`href="#${id}"`);
      return html.indexOf(`id="${id}"`);
    });
    expect(at.every((index, i) => index > (at[i - 1] ?? -1))).toBe(true);
  });

  it("prints four figures read from the result rows, each saying how it was scored", () => {
    const cards = html.slice(html.indexOf("data-kpis"), html.indexOf("</ul>", html.indexOf("data-kpis")));
    for (const value of ["97.4%", "487/500", "96.0%", "144/150", "133/150", "90.5%", "181/200", "rule-graded: 90.0% (180/200)", ">13<"]) expect(cards).toContain(value);
    for (const label of ["Independent judge", "Self-judged"]) expect(cards).toContain(label);
  });

  it("labels rows we did not run and ranks nothing", () => {
    const rows = sortRows(RESULT_BOARDS[0]!.groups.flatMap((group) => group.rows).filter((row) => !row.secondary), { key: "score", descending: true });
    expect(rows[0]!.value).toBeGreaterThanOrEqual(rows.at(-1)!.value);
    const board = html.slice(html.indexOf("data-leaderboard"), html.indexOf("</table>", html.indexOf("data-leaderboard")));
    expect(board).toContain("Not run on our side");
    expect(text).not.toMatch(/Leaderboard|Highest score/);
  });

  it("links the misses file once and publishes a Dataset without a licence or date", () => {
    expect(html.match(/href="\/benchmark-data\/longmemeval-s-500q-misses\.json"/g)).toHaveLength(1);
    const blocks = [...html.matchAll(/<script type="application\/ld\+json">(.*?)<\/script>/g)].map((match) => JSON.parse(match[1]!));
    const dataset = blocks.find((block) => block["@type"] === "Dataset");
    expect(dataset.variableMeasured.map((entry: { value: number }) => entry.value)).toContain(90.5);
    expect(dataset.variableMeasured.map((entry: { value: number }) => entry.value)).not.toContain(90);
    expect(existsSync(path.join(import.meta.dirname, "../public", new URL(dataset.distribution.contentUrl).pathname))).toBe(true);
    for (const invented of ["license", "datePublished", "dateModified"]) expect(dataset).not.toHaveProperty(invented);
  });

  it("says who scored every row of ours", () => {
    for (const row of RESULT_BOARDS.flatMap((board) => board.groups.flatMap((group) => group.rows))) {
      expect(row.judging !== undefined, row.name).toBe(row.ours === true);
    }
  });
});
