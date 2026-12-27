import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { checkCitations, sentences, type ClaimStatus } from "./citation-match";
import { SAMPLE_ANSWER, SAMPLE_SOURCE } from "./citation-sample";
import { publicPageLocation } from "./marketing-analytics";

const status = (source: string, answer: string): ClaimStatus[] => checkCitations(source, answer).claims.map((claim) => claim.status);

describe("citation matcher", () => {
  it("finds a quotation across curly quotes, case, line breaks and a hyphenated break", () => {
    const source = "The report says “demand was STRONGER than\nwe plan-\nned” for the year.";
    expect(status(source, 'Management noted that "demand was stronger than we planned".')).toEqual(["exact"]);
  });

  it("calls a reworded quotation partial and an invented one missing", () => {
    const source = "Our installation backlog now extends into the second quarter of 2027.";
    expect(status(source, 'They said "our installation backlog extends into the second quarter of 2027".')).toEqual(["partial"]);
    expect(status(source, 'They said "we will be profitable by next year".')).toEqual(["missing"]);
  });

  it("does not find a figure inside a longer one", () => {
    expect(status("Margin rose 45 points.", "Margin rose 4 points.")).toEqual(["missing"]);
    expect(status("The rate was 4.5%.", "The rate was 4%.")).toEqual(["missing"]);
    expect(status("We hired 4,000 people.", "We hired 4 people.")).toEqual(["missing"]);
  });

  it("reads separators, percent words and spelled scales as the same figure", () => {
    const source = "Sales were $4,200 million, up 12 percent, across three regions.";
    expect(status(source, "Sales reached $4.2 billion, a 12% rise in 3 regions.")).toEqual(["partial"]);
    expect(checkCitations(source, "Sales reached $4.2 billion, a 12% rise in 3 regions.").claims[0]!.reasons).toContain("Every figure is in the source");
  });

  it("marks a rounding and a table scale partial, and a wrong scale word missing", () => {
    expect(status("Revenue was $31,240 thousand.", "Revenue was $31.2 million.")).toEqual(["partial"]);
    expect(status("In millions. Revenue 4,213 for the year.", "Revenue was $4,213 million.")).toEqual(["partial"]);
    expect(status("Revenue was $4.2 billion.", "Revenue was $4.2 million.")).toEqual(["missing"]);
  });

  it("treats a figure the source never gives as missing, however close the wording", () => {
    expect(status("Operating expenses were $22.1 million.", "Operating expenses were $19.8 million.")).toEqual(["missing"]);
  });

  it("does not read a range as a negative number or a citation mark as a figure", () => {
    expect(status("The band is 10-20 units.", "The band is 10-20 units [3].")).toEqual(["exact"]);
  });

  it("flags a period label the source never uses", () => {
    expect(status("Q3 revenue was $5 million.", "Q4 revenue was $5 million.")).toEqual(["partial"]);
  });

  it("separates shared wording from an unrelated sentence", () => {
    const source = "The warranty covers parts and labour for the first two years after installation.";
    expect(status(source, "Parts and labour are covered by the warranty after installation.")).toEqual(["partial"]);
    expect(status(source, "Customers may cancel their subscription whenever they like.")).toEqual(["missing"]);
  });

  it("skips headings and lead-ins, and returns offsets into the answer as typed", () => {
    const answer = "Summary\nHere are the key points:\n\n1. Margin was 61.4%.\n- Cash was $9 million.";
    const { claims } = checkCitations("Margin was 61.4%. Cash was $9 million.", answer);
    expect(claims.map((claim) => answer.slice(claim.start, claim.end))).toEqual(["Margin was 61.4%.", "Cash was $9 million."]);
  });

  it("does not split at a decimal or an abbreviation", () => {
    expect(sentences("Dr. Reyes reported 4.5% growth, e.g. in the U.S. market. Costs fell.").map((s) => s.text)).toEqual([
      "Dr. Reyes reported 4.5% growth, e.g. in the U.S. market.",
      "Costs fell.",
    ]);
  });

  it("returns nothing for an empty side", () => {
    expect(checkCitations("", "Revenue was $5.").claims).toEqual([]);
    expect(checkCitations("Revenue was $5.", "  ").claims).toEqual([]);
  });

  it("grades the one-click sample with all three results", () => {
    expect(status(SAMPLE_SOURCE, SAMPLE_ANSWER)).toEqual(["exact", "exact", "partial", "partial", "missing", "missing", "exact"]);
    expect(checkCitations(SAMPLE_SOURCE, SAMPLE_ANSWER).claims[2]!.evidence).toMatch(/^Subscription revenue/);
  });
});

/*
  The page prints "Your text never leaves your device". These hold the three things that sentence rests on.
*/
describe("citation checker privacy", () => {
  const read = (path: string) => readFileSync(join(__dirname, "..", path), "utf8");
  const tool = read("components/tools/citation-checker.tsx");

  it("is not a measured page, so no analytics or session replay tag runs on it", () => {
    expect(publicPageLocation("/tools/citation-checker")).toBeNull();
  });

  it("masks the whole tool from Clarity and keeps the boxes out of spelling services", () => {
    expect(tool).toContain('data-clarity-mask="true"');
    expect(tool.match(/<textarea\b/g)).toHaveLength(1);
    expect(tool).toContain("spellCheck={false}");
  });

  it("has no way to send what was typed", () => {
    for (const code of [tool, read("lib/citation-match.ts")]) {
      expect(code).not.toMatch(/fetch\(|XMLHttpRequest|sendBeacon|WebSocket|<form|localStorage|sessionStorage|trackFunnel|console\./);
    }
  });
});
