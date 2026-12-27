import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PatentSheet, ProofStage } from "@/components/v34/proof-stage/proof-stage";
import { HomeBody } from "@/components/v34/routes/home/home";
import { PATENT } from "@/components/v34/proof-stage/content";

const root = join(import.meta.dirname, "..", "..");
const html = renderToStaticMarkup(createElement(ProofStage));
const sheet = renderToStaticMarkup(createElement(PatentSheet));
const visible = html.replace(/<[^>]*>/g, " ");

describe("proof stage", () => {
  it("shows one example with no tabs, on the two Apple filings, as sources rather than a run", () => {
    expect(html).not.toMatch(/data-proof-tab|type="radio"/);
    expect(html).toContain("$416,161M");
    expect(html).toContain("$416.2B");
    expect(html).toContain("One figure, stated in two filings.");
    expect(visible).not.toMatch(/\b(?:live|answered|run)\b/i);
  });

  it("serves the committed drawing it names, byte for byte", () => {
    const bytes = readFileSync(join(root, "public", PATENT.image.file));
    expect(createHash("sha256").update(bytes).digest("hex"), PATENT.image.file).toBe(PATENT.image.sha256);
  });

  it("magnifies the four numerals of the drawing and keeps every mark inside it", () => {
    expect(PATENT.numerals).toEqual(["20", "22", "46", "48"]);
    expect(PATENT.callouts.map((callout) => callout.numeral)).toEqual([...PATENT.numerals]);
    expect(sheet).toContain(PATENT.image.file);
    for (const [x0, y0, x1, y1] of PATENT.marks) {
      expect(x0 >= 0 && y0 >= 0 && x1 <= PATENT.image.width && y1 <= PATENT.image.height && x0 < x1 && y0 < y1).toBe(true);
    }
  });

  it("keeps raw file, region and hash rows inside the Inspect source popovers", () => {
    const outside = html.replace(/<div id="proof-inspect-\w+" popover="auto"[\s\S]*?<\/dl>(<details[\s\S]*?<\/details>)?/g, "").replace(/<[^>]*>/g, " ");
    // Inside a popover, raw rows are folded under a closed "Technical details".
    const unfolded = [...html.matchAll(/<div id="proof-inspect-\w+" popover="auto"[\s\S]*?<\/dl>/g)].map((m) => m[0]).join(" ").replace(/<[^>]*>/g, " ");
    expect(unfolded).not.toMatch(/SHA-256|bbox1000|\b[0-9a-f]{64}\b|\.webp|openai\//);
    expect(html).not.toMatch(/<details[^>]*\sopen/);
    expect(outside).not.toMatch(/SHA-256|bbox1000|\b[0-9a-f]{64}\b|\.pdf\b/);
    // One "Inspect source", and the two Apple crops each open an enlarged view.
    expect(html.match(/popover="auto"/g)).toHaveLength(3);
    expect(visible.match(/Inspect source/g)).toHaveLength(1);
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

});
