import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

/*
  /docs/mcp's "Step" column rendered 39px wide at 1440 and broke words mid-letter ("Ste/p",
  "Regis/tra/tio/n"); /docs/files-and-formats' "Value" column rendered 48px wide and wrapped
  "25 MB" onto two lines. Both are short columns beside a long prose column in a table that is
  `overflow-wrap: anywhere`, so the auto layout gave them whatever the prose column left over.

  A table names such columns with `nowrapCols`; the stylesheet keeps those cells on one line from
  the stacking breakpoint (620px) up, and only from there up.

  The OAuth flow table is behind TAVONEL_REMOTE_MCP_ENABLED, so the sections are imported fresh
  with the flag on, the way the deployment that renders /docs/mcp has it.
*/

type Sections = typeof import("./docs-content").DOCS_SECTIONS;

const loadSections = async (): Promise<Sections> => {
  vi.stubEnv("TAVONEL_REMOTE_MCP_ENABLED", "true");
  vi.resetModules();
  return (await import("./docs-content")).DOCS_SECTIONS;
};

const tableOf = (sections: Sections, slug: string, head: string[]) => {
  const section = sections.find((s) => s.slug === slug);
  const table = section?.blocks.find(
    (block) => block.kind === "table" && block.head.join("|") === head.join("|"),
  );
  if (!table || table.kind !== "table") throw new Error(`no table ${head.join("|")} in ${slug}`);
  return table;
};

// The first fresh import of docs-content is slow on a cold transform cache; 5s default is too tight.
vi.setConfig({ testTimeout: 30_000 });

describe("docs table nowrap columns", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("marks the OAuth flow table's Step column", async () => {
    const sections = await loadSections();
    expect(tableOf(sections, "mcp", ["Step", "Endpoint", "What happens"]).nowrapCols).toEqual([0]);
  });

  it("marks the ceilings table's Value column", async () => {
    const sections = await loadSections();
    expect(tableOf(sections, "files-and-formats", ["Limit", "Value", "Why it is that number"]).nowrapCols).toEqual([1]);
  });

  it("marks the error-code table's Retryable column, which split into three lines at 48px", async () => {
    const sections = await loadSections();
    const table = tableOf(sections, "mcp", ["Code", "What it means", "Retryable", "What to do"]);
    expect(table.nowrapCols).toEqual([2]);
    expect(table.head[2]).toBe("Retryable");
  });

  it("marks the Status column of every endpoint's response table, header and cells alike", () => {
    // The Status/Response table under an endpoint is not a content `table` block: page.tsx renders it
    // from the OpenAPI responses, so the marker is set there rather than through `nowrapCols`.
    const page = readFileSync(resolve(process.cwd(), "app/docs/[section]/page.tsx"), "utf8");
    expect(page).toContain('<th data-nowrap="">Status</th><th>Response</th>');
    expect(page).toContain('<td data-label="Status" data-nowrap="">');
    // The prose column stays free to wrap.
    expect(page).not.toMatch(/<th data-nowrap="">Response/);
  });

  it("only names columns that exist", async () => {
    const sections = await loadSections();
    let marked = 0;
    for (const section of sections) {
      for (const block of section.blocks) {
        if (block.kind !== "table" || !block.nowrapCols) continue;
        marked += 1;
        for (const index of block.nowrapCols) {
          expect(index).toBeGreaterThanOrEqual(0);
          expect(index).toBeLessThan(block.head.length);
        }
      }
    }
    expect(marked).toBe(3);
  });

  it("applies white-space: nowrap only at 621px and up, so the stacked mobile cards still wrap", () => {
    const css = readFileSync(resolve(process.cwd(), "app/tavonel-public.css"), "utf8");
    const rule = css.match(/@media \(min-width: 621px\) \{\s*\.docs-table :is\(th, td\)\[data-nowrap\] \{ white-space: nowrap; \}\s*\}/);
    expect(rule).not.toBeNull();
    // No unconditional rule on the attribute: it would apply inside the 390px card stack too.
    expect(css.replace(rule![0], "")).not.toMatch(/\[data-nowrap\]/);
  });
});
