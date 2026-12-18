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

describe("stemEnglishToken", () => {
  it("normalizes regular English inflections (-ing, -ed, -ied, -ies, -es, -s)", () => {
    for (const token of ["braking", "braked", "brakes"]) expect(stemEnglishToken(token)).toBe("brake");
    expect(stemEnglishToken("researching")).toBe("research");
    expect(stemEnglishToken("researched")).toBe("research");
    expect(stemEnglishToken("researches")).toBe("research");
    expect(stemEnglishToken("starting")).toBe("start");
    expect(stemEnglishToken("started")).toBe("start");
    expect(stemEnglishToken("starts")).toBe("start");
    expect(stemEnglishToken("joined")).toBe("join");
    expect(stemEnglishToken("joining")).toBe("join");
    expect(stemEnglishToken("joins")).toBe("join");
    expect(stemEnglishToken("adopted")).toBe("adopt");
    expect(stemEnglishToken("adopting")).toBe("adopt");
    expect(stemEnglishToken("adopts")).toBe("adopt");
    expect(stemEnglishToken("working")).toBe("work");
    expect(stemEnglishToken("worked")).toBe("work");
    expect(stemEnglishToken("works")).toBe("work");
    expect(stemEnglishToken("volunteering")).toBe("volunteer");
    expect(stemEnglishToken("agencies")).toBe("agency");
    expect(stemEnglishToken("hobbies")).toBe("hobby");
    expect(stemEnglishToken("stories")).toBe("story");
    expect(stemEnglishToken("studied")).toBe("study");
    expect(stemEnglishToken("married")).toBe("marry");
    expect(stemEnglishToken("carried")).toBe("carry");
    expect(stemEnglishToken("corrections")).toBe("correction");
    expect(stemEnglishToken("judgments")).toBe("judgment");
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
    expect(normalizeBm25Tokens(["what", "is", "the", "of", "in", "judgments"])).toEqual(["judgment"]);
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
});
