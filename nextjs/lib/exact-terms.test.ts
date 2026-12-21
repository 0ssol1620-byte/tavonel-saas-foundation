import { describe, expect, it } from "vitest";
import { extractExactTerms, type ExactTermsPlan } from "./exact-terms";
import { exactList } from "./sota-wiring";

// Same SAFE_TOKEN rule as lexical-search.ts, and the tsquery syntax characters it exists to keep out.
const SAFE_TOKEN = /^[\p{L}\p{N}]+$/u;
const TSQUERY_SYNTAX = /[&|!():*<>'\\\s]/; // checked per token: a phrase is space-joined tokens

// Re-render a plan as a question (every item quoted) so extraction can be fed its own output.
const render = (plan: ExactTermsPlan) => [...plan.terms, ...plan.phrases].map((item) => `"${item}"`).join(" ");

describe("extractExactTerms", () => {
  it.each([
    // LoCoMo-shaped questions.
    ["When did Caroline go to the LGBTQ support group in New York?", { terms: [], phrases: ["new york"] }],
    ["How many children does Melanie have after 3 years?", { terms: ["3"], phrases: [] }],
    ["What did Dave Wilson buy on June 5, 2023?", { terms: ["5", "2023"], phrases: ["dave wilson"] }],
    ["Which of the 7 books did Mel read in 2022?", { terms: ["7", "2022"], phrases: [] }],
    // Sentence starter / month / weekday stripped from a Title-case run.
    ["What Caroline Smith said on Monday", { terms: [], phrases: ["caroline smith"] }],
    ["In March Caroline Smith moved", { terms: [], phrases: ["caroline smith"] }],
    ["Did Caroline go there?", { terms: [], phrases: [] }],
    ["March May", { terms: [], phrases: [] }],
    // Quoted strings: one token -> term, several -> phrase; straight, curly and guillemet pairs.
    ['Who wrote "Becoming"?', { terms: ["becoming"], phrases: [] }],
    ["Who sang “Let It Be” at the party?", { terms: [], phrases: ["let it be"] }],
    ["Who wrote «La Vie en Rose»?", { terms: [], phrases: ["la vie en rose"] }],
    // A quoted string hides its digits and capitalised words from the other passes.
    ['Where is "Room 12 Of Hall" Alice Cooper?', { terms: [], phrases: ["room 12 of hall", "alice cooper"] }],
    // Korean: quoted strings and numbers (units may follow), no case-based names.
    ["「서울 숲」에 3명이 2023년 5월에 갔나요?", { terms: ["3", "2023", "5"], phrases: ["서울 숲"] }],
    ['"카페"에서 7번 만났어?', { terms: ["카페", "7"], phrases: [] }],
    // Numbers that would index as other tokens are skipped, not mangled.
    ["It cost 3.5 dollars, or 1,000 won, the 3rd time at 10am in mp3 form", { terms: [], phrases: [] }],
    ["Was it on 2023-05-17?", { terms: [], phrases: [] }],
    ["Which COVID-19 patient had 12 visits?", { terms: ["12"], phrases: [] }],
    // Full-width digits fold through NFKC.
    ["何人が３０人?", { terms: ["30"], phrases: [] }],
    // Financial years: the 4-digit year is emitted, not the FY prefix.
    ["What is the FY2019 fixed asset turnover ratio for Activision Blizzard?", { terms: ["2019"], phrases: ["activision blizzard"] }],
    ["What drove gross margin change as of FY2022 for JnJ?", { terms: ["2022"], phrases: [] }],
    ["FY2019 revenue / (average PP&E between FY2018 and FY2019)", { terms: ["2019", "2018"], phrases: [] }],
    ["revenue in FY 2021 and FY2020.", { terms: ["2021", "2020"], phrases: [] }],
    // FY must start a token and the year must not continue into another token.
    ["XFY2019 FY2019a FY20199 FY2019.5", { terms: [], phrases: [] }],
    ["", { terms: [], phrases: [] }],
    ["what is her favourite colour?", { terms: [], phrases: [] }],
  ] satisfies Array<[string, ExactTermsPlan]>)("%s", (question, expected) => {
    expect(extractExactTerms(question)).toEqual(expected);
  });

  it("keeps question order and deduplicates", () => {
    expect(extractExactTerms("9 then 2 then 9 again; Anna Lee, Bo Chen, Anna Lee")).toEqual({
      terms: ["9", "2"],
      phrases: ["anna lee", "bo chen"],
    });
  });

  it("is bounded: at most 8 terms, 6 phrases, 8 tokens per phrase, 64 chars per token, 2000 chars of input", () => {
    const many = extractExactTerms(
      `${Array.from({ length: 30 }, (_, i) => i).join(" ")} ${Array.from({ length: 20 }, (_, i) => `Aa${"b".repeat(i + 1)} Cc${"d".repeat(i + 1)}`).join(" , ")}`,
    );
    expect(many.terms).toHaveLength(8);
    expect(many.phrases).toHaveLength(6);

    expect(extractExactTerms(`"${"word ".repeat(9)}"`)).toEqual({ terms: [], phrases: [] });
    expect(extractExactTerms(`"${"x".repeat(65)}"`)).toEqual({ terms: [], phrases: [] });
    expect(extractExactTerms(`${"filler ".repeat(300)} 4242 "late quote"`)).toEqual({ terms: [], phrases: [] });
    expect(extractExactTerms(`${"1".repeat(13)} and 12345678901`)).toEqual({ terms: ["12345678901"], phrases: [] });
  });

  it("never emits tsquery syntax, whatever the question contains", () => {
    const hostile = [
      `"a & b | !c" (d:*) <-> 'e' \\f`,
      `Robert'); DROP TABLE units;-- "x:*" 5:* 6&7`,
      `"Foo & Bar" Baz Qux:* "(1|2)" "\u0000​"`,
      `“!!!” «:*» 3 | 4 & 5 ! 6 <3> 7`,
      "٠١ ½ ① Zed’s Café",
    ];
    for (const question of hostile) {
      const plan = extractExactTerms(question);
      for (const item of [...plan.terms, ...plan.phrases]) {
        for (const token of item.split(" ")) {
          expect(token).not.toMatch(TSQUERY_SYNTAX);
          expect(token).toMatch(SAFE_TOKEN);
          expect(token.length).toBeLessThanOrEqual(64);
        }
      }
    }
    expect(extractExactTerms(`"a & b | !c"`)).toEqual({ terms: [], phrases: ["a b c"] });
  });

  it("is idempotent: the same input gives the same plan, and re-extracting a plan returns it", () => {
    const questions = [
      "When did Caroline Smith visit New York in 2022 for 3 days?",
      'Who sang "Let It Be" and "Yesterday" with Paul McCartney 7 times?',
      "「서울 숲」에 3명이 2023년에 갔나요?",
      "9 then 2 then 9 again; Anna Lee, Bo Chen, Anna Lee",
      "What is the FY2019 fixed asset turnover ratio for Activision Blizzard?",
      "What drove gross margin change as of FY2022 for JnJ?",
    ];
    for (const question of questions) {
      const plan = extractExactTerms(question);
      expect(extractExactTerms(question)).toEqual(plan);
      expect(extractExactTerms(render(plan))).toEqual(plan);
    }
  });
});

describe("extractExactTerms: figure/claim labels with a letter (40Q audit F6)", () => {
  it.each([
    ["What does FIG. 6a show?", { terms: ["6a"], phrases: [] }],
    ["What do FIGS. 8a, 8b, 8c and 8d show?", { terms: ["8a", "8b", "8c", "8d"], phrases: [] }],
    ["What is step 3b of the process?", { terms: ["3b"], phrases: [] }],
    ["Which model uses a 5G modem?", { terms: ["5g"], phrases: [] }],
  ])("emits a one-letter-suffixed label as one term: %s", (question, expected) => {
    expect(extractExactTerms(question)).toEqual(expected);
  });

  it("still skips ordinals and unit suffixes that index as different tokens", () => {
    expect(extractExactTerms("Who finished 3rd at 10am with an mp3?")).toEqual({ terms: [], phrases: [] });
  });

  it("emits single-letter element labels the lexical tokenizer drops (q-a09 shape)", () => {
    const plan = extractExactTerms("Claim 1 lists elements a through e. What are elements c and d?");
    expect(plan.terms).toEqual(expect.arrayContaining(["1", "b", "c", "d", "e"]));
    expect(plan.terms).not.toContain("a");
  });

  it("emits a lone parenthesised letter, and keeps plain numbers from label nouns", () => {
    expect(extractExactTerms("What does paragraph (c) require?")).toEqual({ terms: ["c"], phrases: [] });
    expect(extractExactTerms("What does equation (5) give for claim 5?").terms).toEqual(["5"]);
  });

  it("does not read a verb or article after a label noun as a label", () => {
    expect(extractExactTerms("Which company claims a patent on this?")).toEqual({ terms: [], phrases: [] });
    expect(extractExactTerms("What does claim 1 and a dependent claim say?").terms).toEqual(["1"]);
    expect(extractExactTerms("For example a b c")).toEqual({ terms: [], phrases: [] });
  });

  it("never emits the article or pronoun as a term, even inside a list", () => {
    const plan = extractExactTerms("What are items i, ii and a?");
    expect(plan.terms).not.toContain("a");
    expect(plan.terms).not.toContain("i");
  });

  it("makes the exact channel find the lettered label in a unit (6a, and c/d which tokens() drops)", () => {
    const units = [
      { id: "fig6", text: "FIG. 6 shows the whole assembly." },
      { id: "fig6a", text: "FIG. 6a is a detail of the clamp band." },
      { id: "elements", text: "(c) a clamp band; and (d) a latch." },
      { id: "other", text: "Nothing relevant here." },
    ];
    expect(exactList(extractExactTerms("What does FIG. 6a show?"), units).map((e) => e.id)).toEqual(["fig6a"]);
    expect(exactList(extractExactTerms("What are elements c and d?"), units).map((e) => e.id)).toEqual(["elements"]);
  });

  it("keeps every emitted token tsquery-safe and the plan idempotent", () => {
    for (const question of ["What do FIGS. 8a, 8b, 8c and 8d show?", "Claim 1 lists elements a through e. What are elements c and d?"]) {
      const plan = extractExactTerms(question);
      for (const token of plan.terms) {
        expect(token).toMatch(SAFE_TOKEN);
        expect(token).not.toMatch(TSQUERY_SYNTAX);
      }
      expect(extractExactTerms(question)).toEqual(plan);
      expect(extractExactTerms(render(plan))).toEqual(plan);
    }
  });
});
