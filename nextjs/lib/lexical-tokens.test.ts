import { describe, expect, it } from "vitest";
import {
  BM25_STOP_WORDS,
  bm25Tokens,
  expandedTokens,
  normalizeBm25Tokens,
  stemEnglishToken,
  tokens,
} from "./lexical-tokens";

describe("tokens", () => {
  it("lowercases and splits on non-letter/number boundaries", () => {
    expect(tokens("Payment Terms: Net-30")).toEqual(["payment", "terms", "net", "30"]);
  });

  it("strips a trailing Korean particle when the remaining stem is at least 2 characters", () => {
    expect(tokens("삼성전자는")).toEqual(["삼성전자"]);
  });

  it("leaves a 2-character Korean token alone: too short to even attempt particle stripping", () => {
    expect(tokens("저는")).toEqual(["저는"]);
  });

  it("drops stop words in both English and Korean, but only words actually on the list", () => {
    expect(tokens("what is the revenue")).toEqual(["is", "revenue"]);
    expect(tokens("매출에 대한 정보")).toEqual(["매출", "정보"]);
  });
});

describe("expandedTokens", () => {
  it("expands a token to its full synonym group across languages", () => {
    const expanded = expandedTokens("매출");
    expect(expanded).toEqual(expect.arrayContaining(["revenue", "sales", "매출", "수익", "売上", "收入"]));
  });

  it("leaves a token with no synonym group unchanged", () => {
    expect(expandedTokens("acme")).toEqual(["acme"]);
  });
});

describe("financial year, PP&E and statement aliases", () => {
  it("emits the bare 4-digit year beside FY2019/FY2022 so existing year tokens match", () => {
    expect(tokens("FY2019")).toEqual(["fy2019", "2019"]);
    expect(tokens("as of FY2022")).toEqual(["as", "of", "fy2022", "2022"]);
    expect(expandedTokens("FY2019 revenue")).toEqual(expect.arrayContaining(["fy2019", "2019", "revenue", "sales"]));
    expect(expandedTokens("FY2022")).toEqual(["fy2022", "2022"]);
    // Only the 4-digit FY form is split; 2-digit fiscal labels are left as-is.
    expect(tokens("FY22")).toEqual(["fy22"]);
  });

  it("normalizes PP&E to the statement's own words (property / equipment)", () => {
    expect(tokens("average PP&E between FY2018 and FY2019")).toEqual(
      expect.arrayContaining(["property", "equipment"]),
    );
    expect(tokens("PP&E")).toEqual(["property", "equipment"]);
    expect(tokens("pp & e, net")).toEqual(expect.arrayContaining(["property", "equipment", "net"]));
    // Not an abbreviation when it is not a standalone PP&E token.
    expect(tokens("app&e")).not.toContain("property");
  });

  it("adds canonical statement tokens for income statement / balance sheet / fixed asset phrases", () => {
    expect(expandedTokens("statement of income and statement of financial position")).toEqual(
      expect.arrayContaining(["statements", "operations", "balance", "sheets"]),
    );
    expect(expandedTokens("income statements")).toEqual(expect.arrayContaining(["statements", "operations"]));
    expect(expandedTokens("balance sheet")).toEqual(expect.arrayContaining(["balance", "sheets"]));
    expect(expandedTokens("fixed asset turnover ratio")).toEqual(
      expect.arrayContaining(["fixed", "asset", "property", "equipment"]),
    );
  });

  it("gives q-c03 and q-d02 the tokens their gold evidence pages actually use", () => {
    const qc03 = "What is the FY2019 fixed asset turnover ratio for Activision Blizzard? Fixed asset turnover ratio is defined as: FY2019 revenue / (average PP&E between FY2018 and FY2019). Round your answer to two decimal places. Base your judgments on the information provided primarily in the statement of income and the statement of financial position.";
    const qc03Expanded = expandedTokens(qc03);
    for (const token of ["2019", "2018", "property", "equipment", "statements", "operations", "balance", "sheets", "sales"]) {
      expect(qc03Expanded).toContain(token);
    }
    const qd02 = "What drove gross margin change as of FY2022 for JnJ? If gross margin is not a useful metric for a company like this, then please state that and explain why.";
    expect(expandedTokens(qd02)).toContain("2022");
  });
});

describe("comma-grouped figures", () => {
  it("emits the whole figure beside its digit groups of two or more characters", () => {
    expect(tokens("1,577")).toEqual(["577", "1577"]);
    expect(tokens("1,420,599")).toEqual(["420", "599", "1420599"]);
    expect(tokens("12,345")).toEqual(["12", "345", "12345"]);
    expect(tokens("Net sales were $4,894 million")).toEqual(["net", "sales", "were", "894", "4894", "million"]);
  });

  it("matches the figure a question writes without commas, and the other way round", () => {
    const row = tokens("Net cash provided by operating activities 1,577 1,432");
    expect(row).toContain("1577");
    expect(tokens("operating cash 1577")).toContain("1577");
    expect(tokens("operating cash 1,577").filter((token) => row.includes(token))).toEqual(
      expect.arrayContaining(["operating", "cash", "577", "1577"]),
    );
  });

  it("keeps different figures apart: 1,577 and 2,577 no longer reduce to the same single token", () => {
    expect(tokens("1,577")).toContain("1577");
    expect(tokens("2,577")).toContain("2577");
    expect(tokens("1,577")).not.toContain("2577");
    expect(tokens("1,577").filter((token) => token !== "577")).not.toEqual(tokens("2,577").filter((token) => token !== "577"));
  });

  it("keeps the old digit-group tokens, so search_tokens compiled before this change still match", () => {
    for (const figure of ["1,577", "1,420,599", "12,345", "999,999"]) {
      const groups = figure.split(",").filter((group) => group.length >= 2);
      expect(tokens(figure)).toEqual(expect.arrayContaining(groups));
    }
  });

  it("handles a figure inside a sentence, a unit suffix, parentheses and a decimal tail", () => {
    // "and" is a stop word; the single-digit decimal tail "5" is dropped as any one-character token is
    expect(tokens("(1,577) and 1,432.5")).toEqual(["577", "1577", "432", "1432"]);
    expect(tokens("매출 1,000원")).toEqual(["매출", "000", "1000"]);
    expect(tokens("매출 5,000명 증가")).toContain("5000");
  });

  it("does not join digits that are not a comma-grouped figure", () => {
    // first group longer than three digits, group of the wrong size, a list of years, digits glued to a letter
    for (const text of ["2019,2020,2021", "1,23", "1,2345", "12345,678", "A1,234", "x1,577", "1, 577"]) {
      const joined = tokens(text).filter((token) => /^\d+$/.test(token) && token.length > 3 && !text.includes(token));
      expect(joined, text).toEqual([]);
    }
    expect(tokens("2019,2020,2021")).toEqual(["2019", "2020", "2021"]);
    expect(tokens("1, 577")).toEqual(["577"]);
    expect(tokens("1,23")).toEqual(["23"]);
  });

  it("flows through expandedTokens (the search_tokens and query tokenizer) and bm25Tokens", () => {
    expect(expandedTokens("cash 1,577")).toEqual(expect.arrayContaining(["cash", "577", "1577"]));
    expect(bm25Tokens("operating cash flow 1,577")).toContain("1577");
  });

  it("leaves text without a comma-grouped figure byte-for-byte as before", () => {
    expect(tokens("Payment Terms: Net-30")).toEqual(["payment", "terms", "net", "30"]);
    expect(tokens("FY2019 revenue 100 200")).toEqual(["fy2019", "2019", "revenue", "100", "200"]);
    expect(tokens("a b 1 x")).toEqual([]);
  });
});

describe("stemEnglishToken", () => {
  it("normalizes regular English inflections (-ing, -ed, -ied, -ies, -es, -s)", () => {
    for (const token of ["braking", "braked", "brakes"]) expect(stemEnglishToken(token)).toBe("brake");
    expect(stemEnglishToken("researching")).toBe("research");
    expect(stemEnglishToken("researched")).toBe("research");
    expect(stemEnglishToken("researches")).toBe("research");
    expect(stemEnglishToken("starting")).toBe("start");
    expect(stemEnglishToken("started")).toBe("start");
    expect(stemEnglishToken("joined")).toBe("join");
    expect(stemEnglishToken("joining")).toBe("join");
    expect(stemEnglishToken("adopted")).toBe("adopt");
    expect(stemEnglishToken("adopting")).toBe("adopt");
    expect(stemEnglishToken("working")).toBe("work");
    expect(stemEnglishToken("worked")).toBe("work");
    expect(stemEnglishToken("volunteering")).toBe("volunteer");
    expect(stemEnglishToken("agencies")).toBe("agency");
    expect(stemEnglishToken("hobbies")).toBe("hobby");
    expect(stemEnglishToken("stories")).toBe("story");
    expect(stemEnglishToken("studied")).toBe("study");
    expect(stemEnglishToken("married")).toBe("marry");
    expect(stemEnglishToken("carried")).toBe("carry");
    expect(stemEnglishToken("focuses")).toBe("focus");
    expect(stemEnglishToken("taxes")).toBe("tax");
    expect(stemEnglishToken("watches")).toBe("watch");
    expect(stemEnglishToken("processes")).toBe("process");
  });

  it("handles doubled consonants and silent-e verbs without truncation artifacts", () => {
    expect(stemEnglishToken("planning")).toBe("plan");
    expect(stemEnglishToken("planned")).toBe("plan");
    expect(stemEnglishToken("plans")).toBe("plan");
    expect(stemEnglishToken("running")).toBe("run");
    expect(stemEnglishToken("ran")).toBe("run");
    expect(stemEnglishToken("moving")).toBe("move");
    expect(stemEnglishToken("moved")).toBe("move");
    expect(stemEnglishToken("moves")).toBe("move");
    expect(stemEnglishToken("dancing")).toBe("dance");
    expect(stemEnglishToken("danced")).toBe("dance");
    expect(stemEnglishToken("dances")).toBe("dance");
    expect(stemEnglishToken("donated")).toBe("donate");
    expect(stemEnglishToken("donating")).toBe("donate");
    expect(stemEnglishToken("donates")).toBe("donate");
    expect(stemEnglishToken("celebrating")).toBe("celebrate");
    expect(stemEnglishToken("celebrated")).toBe("celebrate");
    expect(stemEnglishToken("organizing")).toBe("organize");
    expect(stemEnglishToken("organized")).toBe("organize");
    expect(stemEnglishToken("practicing")).toBe("practice");
    expect(stemEnglishToken("seated")).toBe("seat");
    expect(stemEnglishToken("treated")).toBe("treat");
  });

  it("normalizes irregular verbs and irregular plurals", () => {
    expect(stemEnglishToken("went")).toBe("go");
    expect(stemEnglishToken("gone")).toBe("go");
    expect(stemEnglishToken("going")).toBe("go");
    expect(stemEnglishToken("drove")).toBe("drive");
    expect(stemEnglishToken("driven")).toBe("drive");
    expect(stemEnglishToken("driving")).toBe("drive");
    expect(stemEnglishToken("chose")).toBe("choose");
    expect(stemEnglishToken("chosen")).toBe("choose");
    expect(stemEnglishToken("children")).toBe("child");
    expect(stemEnglishToken("analyses")).toBe("analysis");
  });

  it("enforces anti-over-stemming and no-collision invariants", () => {
    expect(stemEnglishToken("car")).not.toBe(stemEnglishToken("care"));
    expect(stemEnglishToken("cut")).not.toBe(stemEnglishToken("cute"));
    expect(stemEnglishToken("come")).toBe("come");
    expect(stemEnglishToken("timing")).toBe("time");
    expect(stemEnglishToken("mining")).toBe("mine");
    expect(stemEnglishToken("using")).toBe("use");

    for (const word of [
      "business", "series", "species", "process", "status", "focus", "basis",
      "news", "caroline", "paris", "james", "morning", "wedding", "building",
      "sibling", "need", "speed",
    ]) {
      expect(stemEnglishToken(word)).toBe(word);
    }
  });

  it("passes Korean, CJK, numeric, and mixed alphanumeric tokens through untouched", () => {
    for (const token of ["삼성전자", "연구", "研究", "売上", "2023", "30", "d2", "10k", "q4"]) {
      expect(stemEnglishToken(token)).toBe(token);
    }
  });
});

describe("normalizeBm25Tokens & bm25Tokens", () => {
  it("strips high-frequency English stopwords while stemming content terms", () => {
    expect(BM25_STOP_WORDS.has("did")).toBe(true);
    expect(BM25_STOP_WORDS.has("is")).toBe(true);
    expect(BM25_STOP_WORDS.has("of")).toBe(true);
    expect(normalizeBm25Tokens(["did", "caroline", "research"])).toEqual(["caroline", "research"]);
    expect(normalizeBm25Tokens(["what", "is", "the", "of", "in", "judgments"])).toEqual(["judgments"]);
  });

  it("keeps singular and plural noun forms distinct (no generic -s stripping)", () => {
    for (const word of ["wheels", "projects", "corrections", "judgments", "starts", "joins", "adopts", "works"]) {
      expect(stemEnglishToken(word)).toBe(word);
    }
    expect(stemEnglishToken("wheels")).not.toBe(stemEnglishToken("wheel"));
    expect(stemEnglishToken("projects")).not.toBe(stemEnglishToken("project"));
    // Verb inflections still normalize: q-a10 brake forms and c00 research/researching.
    expect(stemEnglishToken("braking")).toBe("brake");
    expect(stemEnglishToken("researching")).toBe("research");
  });

  it("matches locomo_c00_q003 query 'research' against gold text 'Researching'", () => {
    const queryNorm = normalizeBm25Tokens(expandedTokens("What did Caroline research?"));
    const goldNorm = bm25Tokens(
      "D2:8 Caroline: Researching adoption agencies — it's been a dream to have a family.",
    );
    expect(queryNorm).not.toContain("did");
    expect(queryNorm).toContain("caroline");
    expect(queryNorm).toContain("research");
    expect(goldNorm).toContain("caroline");
    expect(goldNorm).toContain("research");
    expect(goldNorm).toContain("agency");
  });

  it("keeps q-a10 'wheels' strong instead of folding it into 'wheel'", () => {
    const queryNorm = normalizeBm25Tokens(expandedTokens(
      "In FIG. 1, what numerals label the brake pedal and master cylinder at the top right, and the two wheels marked R and F at the bottom?",
    ));
    const wheelNumeralUnit = bm25Tokens(
      "When the first and second wheels 14 and 15 are in the normal braking operation without any slipping, the system is as shown in FIG.",
    );
    const singularWheelUnit = bm25Tokens(
      "With both wheel brakes 12 and 13 being in the anti-lock mode, the spool 22 of the release valve 20.",
    );
    expect(queryNorm).toContain("wheels");
    expect(queryNorm).not.toContain("wheel");
    expect(wheelNumeralUnit).toContain("wheels");
    expect(wheelNumeralUnit).toContain("brake");
    expect(singularWheelUnit).not.toContain("wheels");
  });

  it("does not promote c07_q000 'projects' distractors through plural folding", () => {
    const queryNorm = normalizeBm25Tokens(expandedTokens(
      "What kind of project was Jolene working on in the beginning of January 2023?",
    ));
    const futureDistractor = bm25Tokens(
      "D22:8 Jolene: In the future, I'm aiming to work on projects that make a real difference to communities. It's about connecting my passion for engineering with my commitment to making a positive impact.",
    );
    expect(queryNorm).toContain("project");
    expect(queryNorm).toContain("work");
    expect(futureDistractor).not.toContain("project");
    expect(futureDistractor).toContain("projects");
  });
});


describe("PPNE / PPE / capex abbreviations (40Q audit F2, q-c01 q-c02 q-c04)", () => {
  it("adds the statement's own words beside PPNE, PPE and capex, and keeps the original token", () => {
    expect(tokens("net PPNE for 3M")).toEqual(
      expect.arrayContaining(["net", "ppne", "property", "plant", "equipment", "3m"]),
    );
    expect(tokens("average PPE")).toEqual(expect.arrayContaining(["ppe", "property", "plant", "equipment"]));
    expect(tokens("FY2019 capex")).toEqual(expect.arrayContaining(["capex", "capital", "expenditures"]));
  });

  it("matches whole tokens only and leaves PP&E and neighbours alone", () => {
    expect(tokens("PP&E")).toEqual(["property", "equipment"]);
    expect(tokens("ppnet shipped steppe capexx")).toEqual(["ppnet", "shipped", "steppe", "capexx"]);
    expect(tokens("PPE-grade equipment")).toEqual(expect.arrayContaining(["ppe", "grade", "equipment"]));
  });
});
