import { describe, expect, it } from "vitest";
import { GET } from "@/app/docs/search-index.json/route";
import { DOCS_SECTIONS, docsSearchIndex } from "./docs-content";

/*
  The index moved out of every documentation page's HTML into this one static file
  (182,757 bytes of JSON was 45% of /docs/mcp). What has to stay true is that the
  file carries exactly what the search box matches against -- the same builder, no
  second copy to drift -- and every section, so a page cannot be published and
  unsearchable.
*/
describe("docs search index route", () => {
  it("serves the same index the search box matches against", async () => {
    const response = GET();
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(await response.json()).toEqual(docsSearchIndex());
  });

  it("carries every section with its chunks", async () => {
    const body = (await GET().json()) as Array<{ slug: string; chunks: unknown[] }>;
    expect(body.map((entry) => entry.slug)).toEqual(DOCS_SECTIONS.map((section) => section.slug));
    for (const entry of body) expect(entry.chunks.length).toBeGreaterThan(0);
  });
});
