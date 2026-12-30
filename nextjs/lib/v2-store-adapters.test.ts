import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { beforeAll, describe, expect, it } from "vitest";
import * as registry from "./v2-entity-registry-store";
import * as catalog from "./v2-world-catalog-store";

/*
  The two v2 repositories: off means no I/O, every request stays inside its workspace, only a CIK/LEI/ISIN confirms,
  and every table, column and conflict target they name exists in the migrations.
*/

const WORKSPACE = "pilot-acme01";
const COLLECTION = `collection-${"a".repeat(32)}`;
const OTHER = `collection-${"b".repeat(32)}`;
const ENTITY = "11111111-1111-4111-8111-111111111111";
const SHA = "c".repeat(64);
const ON = { TAVONEL_ENTITY_REGISTRY: "true", TAVONEL_WORLD_ROUTER: "true" };
const PERIOD = { kind: "duration", basis: "fiscal", label: "FY2025", start: "2025-01-01", endExclusive: "2026-01-01" };

type Call = { method: string; table: string; query: URLSearchParams; prefer: string; body: Record<string, unknown> | null };
const calls: Call[] = [];
const seen: Call[] = [];

/** A PostgREST stand-in: GETs page over `tables`, writes echo the row unless `writes` says otherwise. */
function store(tables: Record<string, Record<string, unknown>[]> = {}, writes: (call: Call) => unknown = (call) => [call.body ?? {}]) {
  calls.length = 0;
  return {
    env: ON,
    request: async (path: string, init: RequestInit = {}) => {
      const url = new URL(path, "https://store.test");
      const call: Call = {
        method: init.method ?? "GET",
        table: url.pathname.replace("/rest/v1/", ""),
        query: url.searchParams,
        prefer: new Headers(init.headers).get("prefer") ?? "",
        body: init.body ? JSON.parse(String(init.body)) : null,
      };
      calls.push(call);
      seen.push(call);
      if (call.method !== "GET") {
        const answer = writes(call);
        return answer instanceof Response ? answer : Response.json(answer);
      }
      const offset = Number(url.searchParams.get("offset"));
      return Response.json((tables[call.table] ?? []).slice(offset, offset + Number(url.searchParams.get("limit"))));
    },
  };
}

const filer = (status = "confirmed") => ({
  registry_entities: [{ entity_id: ENTITY, canonical_name: "Apple Inc.", status }],
  registry_entity_keys: [
    { entity_id: ENTITY, scheme: "cik", normalized_key: "0000320193" },
    { entity_id: ENTITY, scheme: "ticker", normalized_key: "AAPL" },
  ],
});
const byCik = { identifiers: { cik: "320193" }, identifierSource: "source_metadata" as const };
const written = () => calls.filter((call) => call.method !== "GET");

describe("v2 store adapters: flags and isolation", () => {
  it("do nothing unless their own flag is exactly true", async () => {
    for (const env of [{}, { TAVONEL_ENTITY_REGISTRY: "1", TAVONEL_WORLD_ROUTER: "TRUE" }]) {
      const options = { ...store(), env };
      expect(await registry.listDocumentTags(WORKSPACE, COLLECTION, options)).toEqual({ ok: false, code: "V2_STORE_DISABLED" });
      expect(await registry.linkWorldEntity(WORKSPACE, { collectionId: COLLECTION, mention: byCik }, options))
        .toEqual({ ok: false, code: "V2_STORE_DISABLED" });
      expect(await catalog.listWorldCatalog(WORKSPACE, options)).toEqual({ ok: false, code: "V2_STORE_DISABLED" });
      expect(await catalog.createWorldSet(WORKSPACE, { name: "x" }, options)).toEqual({ ok: false, code: "V2_STORE_DISABLED" });
    }
    const crossed = { ...store(), env: { TAVONEL_WORLD_ROUTER: "true" } };
    expect((await registry.listDocumentTags(WORKSPACE, COLLECTION, crossed)).ok).toBe(false);
    expect(calls).toEqual([]);
  });

  it("refuse a workspace, id or filter they cannot put in a query", async () => {
    const options = store();
    const invalid = { ok: false, code: "V2_STORE_INPUT_INVALID" };
    expect(await catalog.listWorldCatalog("pilot-acme01&or=(1)", options)).toEqual(invalid);
    expect(await catalog.addWorldSetMember(WORKSPACE, "not-a-uuid", COLLECTION, options)).toEqual(invalid);
    expect(await registry.listWorldEntityLinks(WORKSPACE, "x),(y", options)).toEqual(invalid);
    expect(calls).toEqual([]);
  });

  it("report an unconfigured store, a conflict and a transport failure", async () => {
    expect(await catalog.listWorldSets(WORKSPACE, { env: ON })).toEqual({ ok: false, code: "V2_STORE_NOT_CONFIGURED" });
    const conflict = store({}, () => new Response('{"code":"23505"}', { status: 409 }));
    expect(await registry.addRegistryEntityKey(WORKSPACE, { entityId: ENTITY, scheme: "cik", value: "320193" }, conflict))
      .toEqual({ ok: false, code: "V2_STORE_CONFLICT" });
    const down = { env: ON, request: async () => { throw new Error("reset"); } };
    expect(await catalog.listWorldSets(WORKSPACE, down)).toEqual({ ok: false, code: "V2_STORE_FAILED" });
  });

  it("read every page, and refuse rather than answer from part of a registry", async () => {
    const many = (count: number) => Array.from({ length: count }, () => ({ collection_id: COLLECTION }));
    const paged = await catalog.listWorldSetMembers(WORKSPACE, ENTITY, store({ world_set_members: many(2500) }));
    expect(paged.ok && paged.value.length).toBe(2500);
    expect(calls.map((call) => call.query.get("offset"))).toEqual(["0", "1000", "2000", "2500"]);
    expect(await catalog.listWorldSetMembers(WORKSPACE, ENTITY, store({ world_set_members: many(10_001) })))
      .toEqual({ ok: false, code: "V2_STORE_TOO_LARGE" });
  });
});

describe("v2 entity registry adapter: the deterministic gate", () => {
  it("confirms a link only from a supplied strong identifier with evidence", async () => {
    const link = async (mention: object, sourceEvidenceRef?: string) => {
      const result = await registry.linkWorldEntity(WORKSPACE, { collectionId: COLLECTION, mention, sourceEvidenceRef }, store(filer()));
      return result.ok ? result.value.written : result.code;
    };
    expect(await link(byCik, "doc:p1")).toBe("confirmed");
    expect(written()[0]!.prefer).toContain("resolution=merge-duplicates");
    expect(await link(byCik)).toBe("proposed");
    expect(await link({ ...byCik, identifierSource: "model" }, "doc:p1")).toBe("proposed");
    expect(await link({ identifiers: { ticker: "AAPL" }, identifierSource: "person" }, "doc:p1")).toBe("proposed");
    expect(written()[0]!.prefer).toContain("resolution=ignore-duplicates");
    expect(await link({ name: "Nobody Ltd" }, "doc:p1")).toBeNull();
    expect(written()).toEqual([]);
  });

  it("lets an embedding candidate be proposed and nothing else", async () => {
    await registry.proposeWorldEntityCandidate(WORKSPACE, { collectionId: COLLECTION, entityId: ENTITY }, store());
    expect(written()).toHaveLength(1);
    expect(written()[0]!.body).toMatchObject({ link_status: "proposed", source_evidence_ref: null });
    expect(written()[0]!.prefer).toContain("resolution=ignore-duplicates");
  });

  it("creates proposed entities and confirms only one that holds a CIK, LEI or ISIN", async () => {
    await registry.createRegistryEntity(WORKSPACE, { canonicalName: "Apple Inc.", entityType: "organization" }, store());
    expect(written()[0]!.body).toMatchObject({ workspace_key: WORKSPACE, status: "proposed" });
    expect(await registry.confirmRegistryEntity(WORKSPACE, ENTITY, store())).toEqual({ ok: false, code: "V2_STORE_INPUT_INVALID" });
    expect(written()).toEqual([]);
    const confirmed = await registry.confirmRegistryEntity(WORKSPACE, ENTITY, store(filer("proposed")));
    expect(confirmed.ok).toBe(true);
    expect(written()[0]!.body).toEqual({ status: "confirmed" });
  });

  it("stores an issuer only when it is confirmed, and never lets unknown replace confirmed", async () => {
    const base = { collectionId: COLLECTION, documentSha256: SHA, fiscalPeriod: PERIOD };
    await registry.saveDocumentTag(WORKSPACE, { ...base, issuer: byCik, source: "source_metadata" }, store(filer()));
    expect(written()).toHaveLength(1);
    expect(written()[0]!.body).toMatchObject({ issuer_entity_id: ENTITY, tag_status: "confirmed" });

    const guess = { ...base, issuer: { identifiers: { ticker: "AAPL" } }, source: "model" as const };
    // No unknown row to patch and the insert ignored: a confirmed row is there and stays.
    const kept = await registry.saveDocumentTag(WORKSPACE, guess, store(filer(), () => []));
    expect(kept).toEqual({ ok: true, value: { written: null } });
    expect(written().map((call) => call.method)).toEqual(["PATCH", "POST"]);
    expect(written()[0]!.query.get("tag_status")).toBe("eq.unknown");
    expect(written()[1]!.prefer).toContain("resolution=ignore-duplicates");
    expect(written()[1]!.body).toMatchObject({ issuer_entity_id: null, tag_status: "unknown" });

    expect(await registry.saveDocumentTag(WORKSPACE, { ...base, fiscalPeriod: { label: "FY2025" } }, store()))
      .toEqual({ ok: false, code: "V2_STORE_INPUT_INVALID" });
  });
});

describe("v2 world catalog adapter", () => {
  const row = (collection_id: string, title: string) => ({
    workspace_key: WORKSPACE, collection_id, title, issuer_summary: "", period_summary: "", doc_count: 1,
    updated_at: "2026-12-29T00:00:00Z",
  });

  it("upserts under the workspace and searches only what the caller may see", async () => {
    const entry = { collectionId: COLLECTION, title: "Apple 10-K", issuerSummary: "Apple", periodSummary: "FY2025", docCount: 1, updatedAt: "2026-12-29T00:00:00Z" };
    await catalog.upsertWorldCatalogEntry(WORKSPACE, entry, store());
    expect(written()[0]!.body).toMatchObject({ workspace_key: WORKSPACE, collection_id: COLLECTION });
    const tables = { world_catalog: [row(COLLECTION, "Apple 10-K"), row(OTHER, "Apple 10-Q")] };
    const ids = async (visible: "all" | string[]) => {
      const found = await catalog.searchWorldCatalog(WORKSPACE, visible, { query: "apple" }, store(tables));
      return found.ok ? found.value.map((match) => match.collectionId) : found.code;
    };
    expect(await ids("all")).toEqual([COLLECTION, OTHER]);
    expect(await ids([OTHER])).toEqual([OTHER]);
    expect(await ids([])).toEqual([]);
  });

  it("creates sets and adds, lists and removes members inside the workspace", async () => {
    await catalog.createWorldSet(WORKSPACE, { name: "Filings" }, store());
    await catalog.listWorldSets(WORKSPACE, store());
    expect(await catalog.addWorldSetMember(WORKSPACE, ENTITY, COLLECTION, store())).toEqual({ ok: true, value: { added: true } });
    expect(await catalog.removeWorldSetMember(WORKSPACE, ENTITY, COLLECTION, store({}, () => [])))
      .toEqual({ ok: true, value: { removed: false } });
  });
});

describe("v2 store adapters: contract with the migrations", () => {
  let db: PGlite;
  beforeAll(async () => {
    db = new PGlite();
    await db.exec("create role anon; create role authenticated; create role service_role;");
    for (const file of ["20261229010000_v2_world_catalog", "20261229041000_v2_entity_registry"]) {
      await db.exec(readFileSync(resolve(import.meta.dirname, `../../supabase/migrations/${file}.sql`), "utf8"));
    }
  }, 60_000);

  // Runs after the suites above, over every request they made.
  it("names only real columns, scopes every request and upserts on real unique keys", async () => {
    const columns = (await db.query<{ table_name: string; column_name: string }>(
      "select table_name, column_name from information_schema.columns where table_schema = 'public'")).rows;
    const unique = (await db.query<{ tablename: string; indexdef: string }>(
      "select tablename, indexdef from pg_indexes where schemaname = 'public' and indexdef like 'CREATE UNIQUE%'")).rows;
    const tables = new Set(seen.map((call) => call.table));
    expect([...tables].sort()).toEqual([
      "document_tags", "registry_entities", "registry_entity_keys", "world_catalog", "world_entity_links",
      "world_set_members", "world_sets",
    ]);
    for (const call of seen) {
      const known = new Set(columns.filter((c) => c.table_name === call.table).map((c) => c.column_name));
      const filters = [...call.query.keys()].filter((key) => !["select", "order", "limit", "offset", "on_conflict"].includes(key));
      const named = [
        ...filters,
        ...(call.query.get("select")?.split(",") ?? []),
        ...(call.query.get("order")?.split(",").map((part) => part.split(".")[0]!) ?? []),
        ...Object.keys(call.body ?? {}),
      ];
      expect(named.filter((name) => !known.has(name)), call.table).toEqual([]);
      if (call.method === "POST") expect(call.body).toHaveProperty("workspace_key", WORKSPACE);
      else expect(call.query.get("workspace_key")).toBe(`eq.${WORKSPACE}`);
      const conflict = call.query.get("on_conflict");
      if (conflict) {
        expect(unique.some((index) => index.tablename === call.table
          && index.indexdef.endsWith(`(${conflict.split(",").join(", ")})`)), `${call.table} ${conflict}`).toBe(true);
      }
    }
  });
});

describe("v2 World catalog adapter: lifecycle writes", () => {
  const SET = ENTITY;
  const THIRD = `collection-${"d".repeat(32)}`;

  it("creates a set under the id the caller names, and leaves the default to the database", async () => {
    await catalog.createWorldSet(WORKSPACE, { name: "group 1", worldSetId: SET }, store());
    expect(written()[0]!.body).toEqual({ workspace_key: WORKSPACE, world_set_id: SET, name: "group 1", description: "" });
    await catalog.createWorldSet(WORKSPACE, { name: "mine" }, store());
    expect(written()[0]!.body).not.toHaveProperty("world_set_id");
    expect(await catalog.createWorldSet(WORKSPACE, { name: "x", worldSetId: "" }, store()))
      .toEqual({ ok: false, code: "V2_STORE_INPUT_INVALID" });
    expect(calls).toEqual([]);
    const taken = store({}, () => new Response('{"code":"23505"}', { status: 409 }));
    expect(await catalog.createWorldSet(WORKSPACE, { name: "x", worldSetId: SET }, taken))
      .toEqual({ ok: false, code: "V2_STORE_CONFLICT" });
  });

  it("deletes one catalog row or one set inside the workspace, and says whether it was there", async () => {
    expect(await catalog.deleteWorldCatalogEntry(WORKSPACE, COLLECTION, store())).toEqual({ ok: true, value: { removed: true } });
    expect([written()[0]!.method, written()[0]!.table]).toEqual(["DELETE", "world_catalog"]);
    expect(Object.fromEntries(written()[0]!.query)).toEqual({ workspace_key: `eq.${WORKSPACE}`, collection_id: `eq.${COLLECTION}` });
    expect(await catalog.deleteWorldSet(WORKSPACE, SET, store({}, () => []))).toEqual({ ok: true, value: { removed: false } });
    expect([written()[0]!.method, written()[0]!.table]).toEqual(["DELETE", "world_sets"]);
    expect(Object.fromEntries(written()[0]!.query)).toEqual({ workspace_key: `eq.${WORKSPACE}`, world_set_id: `eq.${SET}` });
    const invalid = { ok: false, code: "V2_STORE_INPUT_INVALID" };
    expect(await catalog.deleteWorldCatalogEntry(WORKSPACE, "x),(y", store())).toEqual(invalid);
    expect(await catalog.deleteWorldSet(WORKSPACE, "not-a-uuid", store())).toEqual(invalid);
    expect(calls).toEqual([]);
    expect(await catalog.deleteWorldSet(WORKSPACE, SET, { ...store(), env: {} })).toEqual({ ok: false, code: "V2_STORE_DISABLED" });
  });

  it("syncs members by adding the missing before removing the extra, and writes nothing when they match", async () => {
    const members = () => ({ world_set_members: [{ collection_id: COLLECTION }, { collection_id: OTHER }] });
    expect(await catalog.syncWorldSetMembers(WORKSPACE, SET, [OTHER, THIRD, THIRD], store(members())))
      .toEqual({ ok: true, value: { added: [THIRD], removed: [COLLECTION] } });
    expect(written().map((call) => call.method)).toEqual(["POST", "DELETE"]);
    expect(written()[0]!.body).toEqual({ workspace_key: WORKSPACE, world_set_id: SET, collection_id: THIRD });
    expect(written()[1]!.query.get("collection_id")).toBe(`eq.${COLLECTION}`);
    expect(await catalog.syncWorldSetMembers(WORKSPACE, SET, [COLLECTION, OTHER], store(members())))
      .toEqual({ ok: true, value: { added: [], removed: [] } });
    expect(written()).toEqual([]);
  });

  it("stops a sync at the first refusal, before anything is removed", async () => {
    const members = { world_set_members: [{ collection_id: COLLECTION }] };
    const gone = store(members, () => new Response('{"code":"23503"}', { status: 409 }));
    expect(await catalog.syncWorldSetMembers(WORKSPACE, SET, [OTHER], gone)).toEqual({ ok: false, code: "V2_STORE_CONFLICT" });
    expect(written().map((call) => call.method)).toEqual(["POST"]);
    expect(await catalog.syncWorldSetMembers(WORKSPACE, SET, [OTHER, "nope"], store(members)))
      .toEqual({ ok: false, code: "V2_STORE_INPUT_INVALID" });
    expect(calls).toEqual([]);
  });
});
