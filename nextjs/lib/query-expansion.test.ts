import { describe, expect, it } from "vitest";
import { expandQuery, facetExpansionEnabled, FACET_EXPANSION_ENV, morphologyVariants, namedEntities, queryShape } from "./query-expansion";

describe("facetExpansionEnabled (the flag)", () => {
  const A = `collection-${"a".repeat(32)}`;
  const B = `collection-${"b".repeat(32)}`;
  const env = (value: string | undefined) => ({ [FACET_EXPANSION_ENV]: value });

  it("is OFF when unset, empty or blank", () => {
    expect(facetExpansionEnabled({}, A)).toBe(false);
    expect(facetExpansionEnabled(env(undefined), A)).toBe(false);
    expect(facetExpansionEnabled(env(""), A)).toBe(false);
    expect(facetExpansionEnabled(env("   "), A)).toBe(false);
  });

  it("is OFF for every unrecognised value, including the ones that look like on", () => {
    for (const value of ["on", "true", "1", "yes", "ALL", "All", "off", "collections", "collections:", "COLLECTIONS:" + A, A, "all,", "*"]) {
      expect(facetExpansionEnabled(env(value), A), value).toBe(false);
    }
  });

  it("`all` is the global switch: every collection, nothing scoped", () => {
    expect(facetExpansionEnabled(env("all"), A)).toBe(true);
    expect(facetExpansionEnabled(env(" all "), B)).toBe(true);
  });

  it("`collections:` enables exactly the listed ids and no other, by exact match", () => {
    const scoped = env(`collections:${A}, ${B}`);
    expect(facetExpansionEnabled(scoped, A)).toBe(true);
    expect(facetExpansionEnabled(scoped, B)).toBe(true);
    expect(facetExpansionEnabled(env(`collections:${A}`), B)).toBe(false);
    expect(facetExpansionEnabled(env(`collections:${A}`), A.slice(0, -1))).toBe(false);
    expect(facetExpansionEnabled(env(`collections:${A},,`), "")).toBe(false);
  });
});

describe("namedEntities", () => {
  it("finds the named parties in a both question", () => {
    expect(namedEntities("Which city have both Jean and John visited?")).toEqual(["jean", "john"]);
  });

  it("keeps a sentence-initial possessive name and drops the scaffolding", () => {
    expect(namedEntities("Deborah's mother had which hobbies?")).toEqual(["deborah"]);
    expect(namedEntities("What was the revenue in 2023?")).toEqual([]);
    expect(namedEntities("Revenue in 2023 for the company?")).toEqual([]);
  });

  it("does not treat calendar words as names", () => {
    expect(namedEntities("Which country was Evan visiting in May 2023?")).toEqual(["evan"]);
  });
});

describe("queryShape", () => {
  it("classifies list, both and count questions", () => {
    expect(queryShape("What places give Deborah peace?").listLike).toBe(true);
    expect(queryShape("Which city have both Jean and John visited?").bothLike).toBe(true);
    expect(queryShape("How many roadtrips did Evan take in May 2023?")).toMatchObject({
      countLike: true, listLike: true,
    });
    expect(queryShape("What is Caroline's identity?")).toEqual({
      listLike: false, bothLike: false, countLike: false,
    });
  });
});

describe("morphologyVariants", () => {
  it("splits closed compounds and strips inflections without stemming", () => {
    expect(morphologyVariants("roadtrips")).toContain("road");
    expect(morphologyVariants("roadtrips")).toContain("trip");
    expect(morphologyVariants("emotions")).toContain("emotion");
    expect(morphologyVariants("hobbies")).toContain("hobby");
    expect(morphologyVariants("volunteering")).toContain("volunteer");
    expect(morphologyVariants("revenue")).toEqual([]);
  });
});

describe("expandQuery", () => {
  it("builds one facet per named party for a both question, without the other party", () => {
    const expansion = expandQuery("Which city have both Jean and John visited?");
    const entityFacets = expansion.facets.filter((facet) => facet.kind === "entity");
    expect(entityFacets).toHaveLength(2);
    expect(entityFacets[0]!.tokens).toContain("jean");
    expect(entityFacets[0]!.tokens).not.toContain("john");
    expect(entityFacets[1]!.tokens).toContain("john");
    expect(entityFacets[1]!.tokens).not.toContain("jean");
    expect(entityFacets[0]!.tokens).toContain("city");
  });

  it("adds the concrete words a speaker would use", () => {
    const married = expandQuery("Is Deborah married?");
    const allTokens = married.facets.flatMap((facet) => facet.tokens);
    expect(allTokens).toContain("husband");
    expect(allTokens).toContain("wife");

    const mother = expandQuery("What were Deborah's mother's hobbies?");
    expect(mother.facets.flatMap((facet) => facet.tokens)).toContain("mom");

    const roadtrips = expandQuery("How many roadtrips did Evan take in May 2023?");
    expect(roadtrips.facets.flatMap((facet) => facet.tokens)).toContain("road");
  });

  it("caps facets and drops question scaffolding from facet tokens", () => {
    const expansion = expandQuery(
      "What kind of volunteering have John and Maria both done together?",
    );
    expect(expansion.facets.length).toBeLessThanOrEqual(3);
    for (const facet of expansion.facets) {
      expect(facet.tokens).not.toContain("what");
      expect(facet.tokens).not.toContain("both");
    }
  });

  it("adds no facet when expansion would only restate the main query", () => {
    expect(expandQuery("revenue in 2023").facets).toEqual([]);
  });
});