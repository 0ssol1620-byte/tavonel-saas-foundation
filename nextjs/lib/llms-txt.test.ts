import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { ANSWER_PATHS } from "@/lib/answer-paths";
import { TRIAL_COMPILE_SENTENCE } from "@/lib/compile-limits";
import { RESULT_BOARDS, gdpPacketSummary, type ResultBoard, type ResultRow } from "@/lib/e2e-results";
import { MCP_LIVE_EXTENSION_TOOL_COUNT, MCP_TOOLS } from "@/lib/mcp-tools";
import { TRIAL_ALLOWANCE } from "@/lib/site-navigation";

/*
  llms.txt and llms-full.txt are static files, so nothing renders them from the code they describe.
  These read them against it. The HTTP 200 half is e2e/llms-txt.spec.ts.
*/
const ROOT = join(__dirname, "..");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8").replaceAll("\r\n", "\n");
const llms = read("public/llms.txt");
const full = read("public/llms-full.txt");
const version = (JSON.parse(read("../server.json")) as { version: string }).version;

const line = (board: ResultBoard, row: ResultRow) =>
  `- ${board.title} | ${row.name}: ${row.value.toFixed(row.places ?? 1)}% (${row.passed}/${row.total}). ${row.detail}`;
const ourLines = RESULT_BOARDS.flatMap((board) => board.groups.flatMap((group) => group.rows.filter((row) => row.ours).map((row) => line(board, row))));

describe.each([["llms.txt", llms], ["llms-full.txt", full]])("%s", (_name, text) => {
  it("carries no stale trial or package string", () => {
    expect(text).not.toMatch(/\b3 files\b/);
    expect(text).not.toMatch(/(?<![\d.])0\.1\.[0-4](?![\d.])/);
  });

  it("states the trial and the published connectors as the code does", () => {
    expect(text).toContain(`${TRIAL_ALLOWANCE.days}-day evaluation of up to ${TRIAL_ALLOWANCE.files} files and ${TRIAL_ALLOWANCE.pages} standard pages`);
    expect(text).toContain(TRIAL_COMPILE_SENTENCE);
    expect(text).toContain(`tavonel-mcp@${version}`);
    expect(text).toContain("com.tavonel/tavonel");
    expect(text).toContain("/api/mcp-workflow");
    expect(text).toContain("Workflow connector");
    expect(text).toContain("/api/agent-mcp");
    for (const path of Object.values(ANSWER_PATHS)) expect(text).toContain(`](https://tavonel.com${path})`);
    expect(text).toContain("not a search-ranking hack");
  });

  it("prints no result line that /benchmarks does not, judge and conditions included", () => {
    const printed = text.split("\n").filter((entry) => /\(\d+\/\d+\)/.test(entry));
    expect(printed.length).toBeGreaterThan(0);
    for (const entry of printed) expect(ourLines).toContain(entry);
  });
});

describe.each([["llms.txt", llms], ["llms-full.txt", full]])("%s single source", (_name, text) => {
  it("headlines MultiHop-RAG with the judged score and marks the rule-graded one as secondary", () => {
    expect(text.indexOf("90.5% (181/200)")).toBeGreaterThan(-1);
    expect(text.indexOf("90.5% (181/200)")).toBeLessThan(text.indexOf("90.0% (180/200)"));
    for (const entry of text.split("\n").filter((value) => value.includes("90.0% (180/200)") && value.startsWith("- "))) {
      expect(entry).toMatch(/Secondary|Footnote|Hybrid/);
    }
  });

  it("counts the MCP tools as the code does", () => {
    expect(text).toContain(`${MCP_TOOLS.length + MCP_LIVE_EXTENSION_TOOL_COUNT}`);
    expect(text).toContain(`${MCP_TOOLS.length} `);
  });
});

describe("llms-full.txt", () => {
  it("carries every result of ours, each board's caveats and the GDP.pdf result", () => {
    for (const entry of ourLines) expect(full).toContain(entry);
    for (const board of RESULT_BOARDS) for (const note of board.notes) expect(full).toContain(note);
    expect(full).toContain(gdpPacketSummary());
  });

  it("is offered by llms.txt", () => {
    expect(llms).toContain("served at /llms-full.txt");
  });
});
