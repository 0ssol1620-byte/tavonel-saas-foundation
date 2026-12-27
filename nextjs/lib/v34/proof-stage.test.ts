import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ProofStage } from "@/components/v34/proof-stage/proof-stage";
import { HomeBody } from "@/components/v34/routes/home/home";
import { DOT_TIERS, FINANCE, MEMORY, PATENT, REDLINE, SYSTEMS, TABS } from "@/components/v34/proof-stage/content";
import { FINANCE_CASE } from "@/lib/hardest-cases";

const root = join(import.meta.dirname, "..", "..");
const html = renderToStaticMarkup(createElement(ProofStage, { action: { href: "/start" } }));
const visible = html.replace(/<[^>]*>/g, " ");
/** One tab's panel, up to the next one. */
const panel = (id: (typeof TABS)[number]["id"]) => {
  const start = html.indexOf(`data-proof-panel="${id}"`);
  const next = html.indexOf("data-proof-panel=", start + 20);
  return html.slice(start, next === -1 ? html.indexOf('data-proof-cta=""') : next);
};

describe("proof stage", () => {
  it("has five tabs as native radios with the first one chosen, and ships every panel", () => {
    expect([...html.matchAll(/data-proof-tab="(\w+)"/g)].map((m) => m[1])).toEqual(["apple", "patent", "finance", "memory", "redline"]);
    expect(html.match(/name="proof-tab"/g)).toHaveLength(5);
    expect(html).toMatch(/id="proof-tab-apple"[^>]*checked/);
    for (const tab of TABS) expect(html).toContain(`data-proof-panel="${tab.id}"`);
  });

  it("serves the committed images it names, byte for byte", () => {
    for (const image of [PATENT.image, FINANCE.crop, FINANCE.page]) {
      const bytes = readFileSync(join(root, "public", image.file));
      expect(createHash("sha256").update(bytes).digest("hex"), image.file).toBe(image.sha256);
    }
  });

  it("keeps every mark inside its image", () => {
    for (const [image, marks] of [[PATENT.image, PATENT.marks], [FINANCE.crop, FINANCE.marks]] as const) {
      for (const [x0, y0, x1, y1] of marks) {
        expect(x0 >= 0 && y0 >= 0 && x1 <= image.width && y1 <= image.height && x0 < x1 && y0 < y1).toBe(true);
      }
    }
  });

  it("opens on the two Apple filings, as sources rather than a run", () => {
    expect(panel("apple")).toContain("$416,161M");
    expect(panel("apple")).toContain("$416.2B");
    expect(panel("apple")).toContain("One figure, stated in two filings.");
    expect(panel("apple").replace(/<[^>]*>/g, " ")).not.toMatch(/\b(?:live|answered|run)\b/i);
  });

  it("shows the four numerals and keeps the routing question marked open", () => {
    expect(PATENT.numerals).toEqual(["20", "22", "46", "48"]);
    expect(panel("patent")).toContain("Routing open");
    expect(panel("patent")).toContain("Worked benchmark example");
    expect(panel("patent")).toContain("outside Tavonel");
    expect(panel("patent")).toContain("still open");
  });

  it("prints a subtraction that holds", () => {
    expect(FINANCE_CASE.gross - FINANCE_CASE.depreciation).toBe(FINANCE_CASE.net);
    expect(panel("finance")).toContain("$24,873M − $16,135M = $8,738M");
  });

  it("draws one dot per question and lights exactly each system's misses", () => {
    expect(SYSTEMS.map((system) => [system.id, system.misses])).toEqual([["tavonel", 13], ["mem0", 26], ["supermemory", 30], ["zep", 49]]);
    expect(DOT_TIERS).toHaveLength(500);
    SYSTEMS.forEach((system, i) => expect(DOT_TIERS.filter((tier) => tier > 0 && tier <= i + 1)).toHaveLength(system.misses));
    expect(panel("memory")).toContain("LongMemEval-S 487/500 = 97.4%");
    // A vendor that reports fewer misses than ours is named, not dropped.
    expect(MEMORY.note).toContain("Augmem reports 10 misses");
  });

  it("labels the contract clause as synthetic and offers the redline, before and after", () => {
    expect(panel("redline")).toContain("SYNTHETIC DATA");
    expect(panel("redline")).toMatch(/<del[^>]*>\$500K<\/del>\s*<ins[^>]*>\$1\.2M<\/ins>/);
    expect(panel("redline")).toMatch(/<del[^>]*>14<\/del>\s*<ins[^>]*>30<\/ins>/);
    expect(REDLINE.command).toBe("npx -y tavonel-mcp@0.1.5");
  });

  it("keeps raw file, region and hash rows inside the Inspect source popovers", () => {
    const outside = html.replace(/<div id="proof-inspect-\w+" popover="auto"[\s\S]*?<\/dl>(<details[\s\S]*?<\/details>)?/g, "").replace(/<[^>]*>/g, " ");
    // Inside a popover, raw rows are folded under a closed "Technical details".
    const unfolded = [...html.matchAll(/<div id="proof-inspect-\w+" popover="auto"[\s\S]*?<\/dl>/g)].map((m) => m[0]).join(" ").replace(/<[^>]*>/g, " ");
    expect(unfolded).not.toMatch(/SHA-256|bbox1000|\b[0-9a-f]{64}\b|\.webp|openai\//);
    expect(html).not.toMatch(/<details[^>]*\sopen/);
    expect(outside).not.toMatch(/SHA-256|bbox1000|\b[0-9a-f]{64}\b|\.pdf\b/);
    // One "Inspect source" per tab, and the two Apple crops each open an enlarged view.
    expect(html.match(/popover="auto"/g)).toHaveLength(7);
    expect(visible.match(/Inspect source/g)).toHaveLength(5);
  });

  it("adds no heading of its own, and the page skips no level after the h1", () => {
    expect(html).not.toMatch(/<h[1-6]\b/);
    const home = renderToStaticMarkup(createElement(HomeBody));
    const levels = [...home.matchAll(/<h([1-6])\b/g)].map((m) => Number(m[1]));
    levels.reduce((previous, level) => {
      expect(level - previous).toBeLessThanOrEqual(1);
      return level;
    }, 0);
  });

  it("closes with the soft call to action", () => {
    expect(html).toContain('data-analytics="proof-soft-cta"');
    expect(html).toContain('href="/start"');
  });
});
