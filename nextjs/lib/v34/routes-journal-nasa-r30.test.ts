import { createElement } from "react";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import sitemap from "@/app/sitemap";
import { BADGE, Body, NOT_SHOWN, STATUS_LINES } from "@/components/v34/routes/journal-resistor/resistor-article";
import { DOCUMENT, PARTS_CROP, PDF_URL, SCHEMATIC_CROP } from "@/components/v34/routes/journal-resistor/nasa-r30-sources";
import specimens from "@/lib/specimen-sources.json";
import { h1Text } from "./route-test-support";
import { v34Route } from "./routes";

const root = join(import.meta.dirname, "../..");
const html = renderToStaticMarkup(createElement(Body, { published: "2026-12-27", modified: "2026-12-27" }));
const text = html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

describe("NASA SP-5079 R30 teardown", () => {
  it("is live, in the sitemap, with the registry heading as the h1", () => {
    const route = v34Route("journal-resistor");
    expect(route.release).toBe("live");
    expect(route.path).toBe("/journal/nasa-sp5079-resistor-r30");
    expect(sitemap().map((entry) => entry.url)).toContain(route.canonical);
    expect(h1Text(html)).toBe(route.heading);
  });

  it("quotes the document identity the specimen receipts record", () => {
    for (const id of ["nasa-sp-5079-p039", "nasa-sp-5079-p074"]) {
      const receipt = specimens.find((entry) => entry.specimenId === id);
      expect(receipt?.originalSha256, id).toBe(`sha256:${DOCUMENT.sha256}`);
      expect(receipt?.pageCount, id).toBe(DOCUMENT.pages);
      expect(receipt?.sourceUrl, id).toBe(PDF_URL);
    }
    expect(text).toContain(DOCUMENT.sha256);
  });

  it("shows both crops with their marks, and the neighbour value", () => {
    for (const crop of [SCHEMATIC_CROP, PARTS_CROP]) {
      expect(existsSync(join(root, "public", crop.file)), crop.file).toBe(true);
      expect(html).toContain(`src="${crop.file}"`);
      expect(crop.marks.map((mark) => mark.tone).sort()).toEqual(["answer", "trap"]);
    }
    expect(text).toContain("R29 = 100K");
    expect(text).toContain("R30 = 51K");
    expect(text).toContain("51K, 1/4w 5%");
  });

  it("says what it is not", () => {
    expect(text).toContain(BADGE);
    expect(text).toContain("What we have not shown");
    expect(STATUS_LINES.map(([term]) => term)).toEqual(["Run", "Not run", "Document", "Status"]);
    expect(NOT_SHOWN.length).toBeGreaterThan(0);
  });

  it("links to Explore and the case files", () => {
    expect(html).toContain('href="/explore"');
    expect(html).toContain('href="/benchmarks/cases"');
  });
});
