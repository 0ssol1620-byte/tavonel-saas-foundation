import { describe, expect, it } from "vitest";
import { entityRegistryEnabled } from "./v2-entity-registry-config";
import {
  normalizeEntityKey, resolveEntity,
  type EntityKeyScheme, type EntityMention, type RegistryEntity, type RegistryEntityKey,
} from "./v2-entity-resolution";

const APPLE_LEI = "HWUPKR0MPOU8FGXBT394";
const APPLE_ISIN = "US0378331005";
const NVIDIA_ISIN = "US67066G1040";

const entities: RegistryEntity[] = [
  { entityId: "apple-inc", canonicalName: "Apple Inc.", status: "confirmed" },
  { entityId: "apple-records", canonicalName: "Apple Records", status: "confirmed" },
  { entityId: "nvidia", canonicalName: "NVIDIA Corporation", status: "confirmed" },
  { entityId: "draft-co", canonicalName: "Draft Co", status: "proposed" },
  { entityId: "unsure-co", canonicalName: "Unsure Co", status: "ambiguous" },
];
const key = (entityId: string, scheme: EntityKeyScheme, value: string): RegistryEntityKey =>
  ({ entityId, scheme, normalizedKey: normalizeEntityKey(scheme, value)! });
const keys: RegistryEntityKey[] = [
  key("apple-inc", "cik", "320193"),
  key("apple-inc", "lei", APPLE_LEI),
  key("apple-inc", "isin", APPLE_ISIN),
  key("apple-inc", "ticker", "AAPL"),
  key("apple-inc", "alias", "Apple"),
  key("apple-records", "alias", "Apple"),
  key("nvidia", "cik", "1045810"),
  key("nvidia", "ticker", "NVDA"),
  key("draft-co", "cik", "999"),
  key("unsure-co", "cik", "888"),
];

const resolve = (mention: EntityMention) => resolveEntity(mention, entities, keys);
const fromSource = (identifiers: EntityMention["identifiers"], name?: string) =>
  resolve({ identifiers, name, identifierSource: "source_metadata" });

describe("resolveEntity", () => {
  it("leaves a bare 'Apple' ambiguous between Apple Inc. and Apple Records", () => {
    expect(resolve({ name: "Apple" })).toEqual({ outcome: "ambiguous", entityId: null, candidates: ["apple-inc", "apple-records"] });
  });

  it("only proposes a full-name match, and never confirms it", () => {
    for (const [name, entityId] of [["Apple Inc.", "apple-inc"], ["  APPLE,  INC ", "apple-inc"], ["Apple Records", "apple-records"]]) {
      expect(resolve({ name }), name).toMatchObject({ outcome: "proposed", entityId, matchedBy: "alias" });
    }
  });

  it("does not match fuzzily, by prefix or by dropping a legal suffix", () => {
    for (const name of ["Appel", "Apple Computer", "Apple Inc. Holdings", "NVIDIA", ""]) {
      expect(resolve({ name }), name).toEqual({ outcome: "unknown", entityId: null, candidates: [] });
    }
  });

  it("confirms a strong identifier from a person or the source's metadata", () => {
    for (const identifiers of [{ cik: "0000320193" }, { lei: APPLE_LEI }, { isin: APPLE_ISIN }]) {
      expect(fromSource(identifiers)).toMatchObject({ outcome: "confirmed", entityId: "apple-inc" });
      expect(resolve({ identifiers, identifierSource: "person" })).toMatchObject({ outcome: "confirmed" });
    }
  });

  it("keeps a strong identifier proposed when a model read it or nobody says who did", () => {
    expect(resolve({ identifiers: { cik: "320193" }, identifierSource: "model" })).toMatchObject({ outcome: "proposed", entityId: "apple-inc" });
    expect(resolve({ identifiers: { cik: "320193" } })).toMatchObject({ outcome: "proposed", entityId: "apple-inc" });
  });

  it("lets a strong identifier settle a shared alias", () => {
    expect(fromSource({ cik: "320193" }, "Apple")).toMatchObject({ outcome: "confirmed", entityId: "apple-inc", matchedBy: "cik" });
  });

  it("does not confirm an entity the registry has not confirmed", () => {
    expect(fromSource({ cik: "999" })).toMatchObject({ outcome: "proposed", entityId: "draft-co" });
    expect(fromSource({ cik: "888" })).toEqual({ outcome: "ambiguous", entityId: null, candidates: ["unsure-co"] });
  });

  it("only proposes a ticker", () => {
    expect(fromSource({ ticker: "aapl" })).toMatchObject({ outcome: "proposed", entityId: "apple-inc", matchedBy: "ticker" });
  });

  it("picks no entity when the evidence points at two", () => {
    for (const mention of [
      { identifiers: { cik: "320193", ticker: "NVDA" } },
      { identifiers: { cik: "1045810", lei: APPLE_LEI } },
      { identifiers: { cik: "320193" }, name: "Apple Records" },
      { identifiers: { ticker: "NVDA" }, name: "Apple Inc." },
    ]) {
      expect(fromSource(mention.identifiers, mention.name), JSON.stringify(mention)).toMatchObject({ outcome: "ambiguous", entityId: null });
    }
  });

  it("does not offer a namesake that holds a different identifier", () => {
    // The CIK is not in the registry, and Apple Inc. holds another one: the name alone cannot put it back.
    expect(fromSource({ cik: "42" }, "Apple Inc.")).toEqual({ outcome: "unknown", entityId: null, candidates: [] });
    // Apple Records holds no CIK, so it stays a possibility, and only as a proposal.
    expect(fromSource({ cik: "42" }, "Apple")).toMatchObject({ outcome: "proposed", entityId: "apple-records" });
    // A matched entity whose other identifier disagrees is not accepted either.
    expect(fromSource({ cik: "320193", isin: NVIDIA_ISIN })).toMatchObject({ outcome: "ambiguous", entityId: null });
  });

  it("sees only the entities it was given", () => {
    const visible = entities.filter((entity) => entity.entityId !== "apple-records");
    expect(resolveEntity({ name: "Apple Records" }, visible, keys)).toEqual({ outcome: "unknown", entityId: null, candidates: [] });
    expect(resolveEntity({ name: "Apple" }, visible, keys)).toMatchObject({ outcome: "proposed", candidates: ["apple-inc"] });
  });

  it("does not depend on the order of the rows", () => {
    expect(resolveEntity({ name: "Apple" }, [...entities].reverse(), [...keys].reverse())).toEqual(resolve({ name: "Apple" }));
  });
});

describe("normalizeEntityKey", () => {
  it("normalises identifiers to the stored form", () => {
    expect(normalizeEntityKey("cik", "CIK 320193")).toBe("0000320193");
    expect(normalizeEntityKey("lei", APPLE_LEI.toLowerCase())).toBe(APPLE_LEI);
    expect(normalizeEntityKey("isin", "us 037833100 5")).toBe(APPLE_ISIN);
    expect(normalizeEntityKey("ticker", " brk.b ")).toBe("BRK.B");
    expect(normalizeEntityKey("alias", "Ａｐｐｌｅ\n Inc.")).toBe("apple inc");
  });

  it("refuses values that are not the identifier, including one misread character", () => {
    for (const [scheme, value] of [["cik", "0"], ["cik", "12345678901"], ["cik", "32O193"], ["lei", "HWUPKR0MPOU8FGXBT395"],
      ["isin", "US0378331006"], ["ticker", "NOT A TICKER"], ["alias", " . "]] as const) {
      expect(normalizeEntityKey(scheme, value), `${scheme} ${value}`).toBeNull();
    }
  });
});

describe("entityRegistryEnabled", () => {
  it("is on only for the exact string true", () => {
    expect(entityRegistryEnabled({ TAVONEL_ENTITY_REGISTRY: "true" } as unknown as NodeJS.ProcessEnv)).toBe(true);
    for (const value of [undefined, "", "1", "TRUE", "true ", "false"]) {
      expect(entityRegistryEnabled({ TAVONEL_ENTITY_REGISTRY: value } as unknown as NodeJS.ProcessEnv), String(value)).toBe(false);
    }
  });
});
