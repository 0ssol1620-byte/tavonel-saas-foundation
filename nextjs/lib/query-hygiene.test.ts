import { describe, expect, it } from "vitest";
import { expandedTokens } from "./lexical-tokens";
import {
  QUERY_HYGIENE_ALL,
  QUERY_HYGIENE_DEFAULT,
  hygieneQueryTokens,
  lexicalQueryTokens,
} from "./query-hygiene";

describe("hygieneQueryTokens", () => {
  it("drops auxiliaries and question frame words that expandedTokens keeps", () => {
    const question = "How many museums did I visit before the trip?";
    expect(expandedTokens(question)).toEqual(expect.arrayContaining(["many", "did", "before"]));
    const cleaned = hygieneQueryTokens(question, QUERY_HYGIENE_ALL);
    expect(cleaned).toEqual(expect.arrayContaining(["museums", "visit", "trip"]));
    for (const word of ["many", "did", "before", "how"]) expect(cleaned).not.toContain(word);
  });

  it("removes frame words before synonym expansion, so 'days' does not pull in period/term", () => {
    expect(expandedTokens("how many days")).toEqual(expect.arrayContaining(["period", "term"]));
    expect(hygieneQueryTokens("how many days", QUERY_HYGIENE_ALL)).toEqual([]);
    // Default keeps the calendar tier OFF: "days" is content ("30 days") until a corpus opts in.
    expect(hygieneQueryTokens("notice period in days", QUERY_HYGIENE_DEFAULT)).toEqual(
      expect.arrayContaining(["days", "period", "term"]),
    );
  });

  it("adds morphology variants and keeps the written form", () => {
    const cleaned = hygieneQueryTokens("museums visited", QUERY_HYGIENE_DEFAULT);
    expect(cleaned).toEqual(expect.arrayContaining(["museums", "museum", "visited", "visit"]));
  });

  it("can switch variants off", () => {
    const cleaned = hygieneQueryTokens("museums", { ...QUERY_HYGIENE_DEFAULT, variants: false });
    expect(cleaned).toEqual(["museums"]);
  });

  it("only returns tokens the lexical search accepts (letters and digits)", () => {
    for (const token of hygieneQueryTokens("What's the Net-30 clause for ACME's 2024 'renewal'?", QUERY_HYGIENE_ALL)) {
      expect(token).toMatch(/^[\p{L}\p{N}]+$/u);
    }
  });

  it("is deterministic and adds nothing from outside the question except synonyms and variants", () => {
    const a = hygieneQueryTokens("Which airlines did I fly with?", QUERY_HYGIENE_ALL);
    const b = hygieneQueryTokens("Which airlines did I fly with?", QUERY_HYGIENE_ALL);
    expect(a).toEqual(b);
    expect(a).toEqual(expect.arrayContaining(["airlines", "airline", "fly"]));
  });
});

describe("lexicalQueryTokens", () => {
  it("falls back to expandedTokens when nothing survives", () => {
    const question = "how many days";
    expect(hygieneQueryTokens(question, QUERY_HYGIENE_ALL)).toEqual([]);
    expect(lexicalQueryTokens(question, QUERY_HYGIENE_ALL)).toEqual(expandedTokens(question));
  });
});
