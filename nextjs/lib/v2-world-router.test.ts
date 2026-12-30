import { describe, expect, it } from "vitest";
import {
  FIND_WORLDS_DEFAULT_LIMIT,
  FIND_WORLDS_MAX_LIMIT,
  findWorlds,
  normalizeScopeFilter,
  worldRouterEnabled,
  type WorldCatalogEntry,
} from "./v2-world-router";

const id = (c: string) => `collection-${c.repeat(32)}`;
const world = (c: string, over: Partial<WorldCatalogEntry> = {}): WorldCatalogEntry => ({
  workspaceKey: "pilot-alpha",
  collectionId: id(c),
  title: "Untitled",
  issuerSummary: "",
  periodSummary: "",
  docCount: 1,
  updatedAt: "2026-01-01T00:00:00Z",
  ...over,
});

const apple10q = world("a", { title: "Apple Inc. Form 10-Q", issuerSummary: "Apple Inc.", periodSummary: "Q1 2025" });
const apple10k = world("b", { title: "Apple Inc. Form 10-K", issuerSummary: "Apple Inc.", periodSummary: "FY2024" });
const msft10q = world("c", { title: "Microsoft Form 10-Q", issuerSummary: "Microsoft Corporation", periodSummary: "Q1 2025" });
const supplier = world("d", { title: "Apple supplier audit", issuerSummary: "Foxconn", periodSummary: "2025" });
const korean = world("e", { title: "삼성전자 분기보고서", issuerSummary: "삼성전자", periodSummary: "2025년 1분기" });
const catalog = [msft10q, apple10k, supplier, korean, apple10q];
const ids = (result: { collectionId: string }[]) => result.map((match) => match.collectionId);

describe("worldRouterEnabled", () => {
  it("is on only for exactly 'true'", () => {
    const on = (value?: string) => worldRouterEnabled({ TAVONEL_WORLD_ROUTER: value } as unknown as NodeJS.ProcessEnv);
    expect(on("true")).toBe(true);
    for (const value of [undefined, "", "TRUE", "1", "yes", " true", "false"]) expect(on(value)).toBe(false);
  });
});

describe("findWorlds", () => {
  it("ignores a trailing Korean particle on a request word", () => {
    for (const particle of ["의", "은", "는", "이", "가", "을", "를", "에", "에서", "로", "으로", "와", "과", "도", "만"]) {
      const name = `삼성전자${particle}`;
      expect(ids(findWorlds(catalog, { query: `${name} 매출` })), name).toEqual([korean.collectionId]);
      expect(ids(findWorlds(catalog, { entity: name })), name).toEqual([korean.collectionId]);
    }
    const nvidia = world("f", { title: "NVIDIA 10-K", issuerSummary: "NVIDIA" });
    expect(ids(findWorlds([nvidia], { entity: "NVIDIA의" }))).toEqual([nvidia.collectionId]);
  });

  it("does not let a two-letter stem match inside a longer name", () => {
    const air = world("f", { title: "제주항공 사업보고서", issuerSummary: "제주항공" });
    expect(findWorlds([air], { entity: "제주도" })).toEqual([]);
  });

  it("finds the Apple 10-Q from its name, with no world id", () => {
    for (const query of ["Apple Form 10-Q", "apple 10q", "Apple's 10 Q"]) {
      expect(findWorlds(catalog, { query })[0]!.collectionId, query).toBe(apple10q.collectionId);
    }
  });

  it("is deterministic whatever order the rows arrive in", () => {
    const request = { query: "Apple Form 10-Q" };
    expect(findWorlds([...catalog].reverse(), request)).toEqual(findWorlds(catalog, request));
  });

  it("ranks word coverage first, and leaves out worlds that match nothing", () => {
    const found = ids(findWorlds(catalog, { query: "Apple 10-Q", limit: 10 }));
    expect(found[0]).toBe(apple10q.collectionId);
    expect(found).not.toContain(korean.collectionId);
    expect(findWorlds(catalog, { query: "Tesla" })).toEqual([]);
  });

  it("applies entity and period as filters", () => {
    expect(ids(findWorlds(catalog, { query: "10-Q", entity: "Microsoft" }))).toEqual([msft10q.collectionId]);
    expect(ids(findWorlds(catalog, { entity: "Apple", period: "2024" }))).toEqual([apple10k.collectionId]);
    expect(ids(findWorlds(catalog, { entity: "Apple", period: "1Q 2025" }))).toEqual([apple10q.collectionId]);
    expect(ids(findWorlds(catalog, { entity: "Apple", period: "FY 2025 Q1" }))).toEqual([apple10q.collectionId]);
  });

  it("role=issuer drops worlds that only mention the entity", () => {
    expect(ids(findWorlds(catalog, { entity: "Apple", limit: 10 }))).toContain(supplier.collectionId);
    expect(ids(findWorlds(catalog, { entity: "Apple", role: "issuer", limit: 10 }))).not.toContain(supplier.collectionId);
    expect(findWorlds(catalog, { entity: "Apple", role: "owner" as "issuer" })).toEqual([]);
  });

  it("matches Korean names with particles and Korean periods", () => {
    expect(ids(findWorlds(catalog, { query: "삼성 분기보고서" }))).toEqual([korean.collectionId]);
    expect(ids(findWorlds(catalog, { entity: "삼성전자", period: "Q1 2025" }))).toEqual([korean.collectionId]);
  });

  it("returns nothing that depends on rows the caller did not pass", () => {
    const hidden = world("f", { workspaceKey: "pilot-beta", title: "Apple Inc. Form 10-Q", issuerSummary: "Apple Inc." });
    const without = findWorlds([apple10q, msft10q], { query: "Apple 10-Q" });
    const withHidden = findWorlds([apple10q, msft10q, hidden], { query: "Apple 10-Q" });
    expect(withHidden.filter((match) => match.collectionId !== hidden.collectionId)).toEqual(without);
    expect(JSON.stringify(without)).not.toContain(hidden.collectionId);
    expect(JSON.stringify(without)).not.toContain("pilot-");
    expect(findWorlds([], { query: "Apple" })).toEqual([]);
  });

  it("lists newest first without a request, and breaks ties by collection id", () => {
    const newer = world("9", { updatedAt: "2026-06-01T00:00:00Z" });
    expect(ids(findWorlds([world("2"), newer, world("1")]))).toEqual([id("9"), id("1"), id("2")]);
  });

  it("matches nothing when the request holds no searchable word", () => {
    for (const request of [{ query: "???" }, { query: "the form" }, { entity: "--" }, { period: "of" }]) {
      expect(findWorlds(catalog, request)).toEqual([]);
    }
  });

  it("bounds the limit", () => {
    const many = Array.from({ length: 30 }, (_, i) => world("a", { collectionId: `collection-${String(i).padStart(32, "0")}` }));
    for (const limit of [undefined, 0, -1, 1.5, Number.NaN]) expect(findWorlds(many, { limit })).toHaveLength(FIND_WORLDS_DEFAULT_LIMIT);
    expect(findWorlds(many, { limit: 2 })).toHaveLength(2);
    expect(findWorlds(many, { limit: 1000 })).toHaveLength(FIND_WORLDS_MAX_LIMIT);
  });
});

describe("normalizeScopeFilter", () => {
  const none = { documentIds: null, issuerEntityId: null, fiscalPeriod: null };

  it("defaults every field to an explicit null", () => {
    for (const input of [undefined, null, {}, { documentIds: null, issuerEntityId: null, fiscalPeriod: null }]) {
      expect(normalizeScopeFilter(input)).toStrictEqual(none);
    }
  });

  it("trims, dedupes and sorts", () => {
    expect(normalizeScopeFilter({ documentIds: [" b", "a", "b "], issuerEntityId: " e1 ", fiscalPeriod: " Q1 2025 " })).toEqual({
      documentIds: ["a", "b"],
      issuerEntityId: "e1",
      fiscalPeriod: "Q1 2025",
    });
  });

  it("keeps an empty document list empty rather than unrestricted", () => {
    expect(normalizeScopeFilter({ documentIds: [] }).documentIds).toEqual([]);
  });

  it("rejects a value that would otherwise drop a restriction", () => {
    for (const input of [{ documentIds: "a" }, { documentIds: ["a", ""] }, { documentIds: [1] }, { issuerEntityId: "  " }, { fiscalPeriod: 2025 }]) {
      expect(() => normalizeScopeFilter(input as never), JSON.stringify(input)).toThrow("invalid_scope_filter");
    }
  });
});

describe("topic words", () => {
  const row = (collectionId: string, title: string, topicSummary?: string) => ({
    workspaceKey: "pilot-alpha", collectionId, title, issuerSummary: title, periodSummary: "", docCount: 1,
    updatedAt: "2026-01-01T00:00:00Z", topicSummary,
  });
  const catalog = [row("fhfa", "FHFA", "monthly new home sales rose"), row("fed", "FEDERAL RESERVE press release", "new rate")];
  const ids = (query: string) => findWorlds(catalog, { query }).map((match) => match.collectionId);

  it("finds a World by words its name does not say, only when it holds all of them", () => {
    expect(ids("new home sales")).toEqual(["fhfa"]);
    expect(ids("what are the new home sales?")).toEqual(["fhfa"]);
    expect(ids("new car sales")).toEqual([]);
  });

  it("does not let topic words stand in for an entity or appear in the result", () => {
    expect(findWorlds(catalog, { entity: "sales" })).toEqual([]);
    expect(findWorlds(catalog, { query: "home sales" })[0]).not.toHaveProperty("topicSummary");
  });
});
