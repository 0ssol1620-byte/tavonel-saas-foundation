import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { beforeAll, describe, expect, it } from "vitest";

/* The registry and tag tables: additive, re-applicable, closed to client roles, workspace-bound, reversible. */

const UP = readFileSync(resolve(import.meta.dirname, "../../supabase/migrations/20261229041000_v2_entity_registry.sql"), "utf8");
const DOWN = readFileSync(resolve(import.meta.dirname, "../../supabase/drafts/rollback-20261229041000-v2-entity-registry.sql"), "utf8")
  .split(/\r?\n/).filter((line) => !line.startsWith("\\")).join("\n");
const TABLES = ["registry_entities", "registry_entity_keys", "world_entity_links", "document_tags"];

const APPLE = "11111111-1111-4111-8111-111111111111";
const RECORDS = "22222222-2222-4222-8222-222222222222";
const COLLECTION = `collection-${"a".repeat(32)}`;
const PERIOD = { kind: "duration", basis: "fiscal", label: "FY2025", start: "2024-09-29", endExclusive: "2025-09-28" };

describe("v2 entity registry migration", () => {
  let db: PGlite;
  const entity = (workspace: string, id: string, name: string) =>
    db.query("insert into public.registry_entities (workspace_key, entity_id, canonical_name, entity_type) values ($1, $2, $3, 'organization')", [workspace, id, name]);
  const addKey = (workspace: string, id: string, scheme: string, value: string) =>
    db.query("insert into public.registry_entity_keys values ($1, $2, $3, $4, $4)", [workspace, id, scheme, value]);
  const link = (workspace: string, id: string, status: string, evidence: string | null) =>
    db.query("insert into public.world_entity_links values ($1, $2, $3, $4, $5)", [workspace, COLLECTION, id, status, evidence]);
  const tag = (sha: string, { workspace = "pilot-a", issuer = null as string | null, period = null as object | null, status = "unknown" } = {}) =>
    db.query(
      "insert into public.document_tags (workspace_key, collection_id, document_sha256, issuer_entity_id, fiscal_period, tag_status) values ($1, $2, $3, $4, $5, $6)",
      [workspace, COLLECTION, sha.repeat(64), issuer, period && JSON.stringify(period), status],
    );

  beforeAll(async () => {
    db = new PGlite();
    await db.exec("create role anon; create role authenticated; create role service_role;");
    // As on Supabase: default privileges would otherwise hand every role everything.
    await db.exec("alter default privileges in schema public grant all on tables to anon, authenticated, service_role;");
    await db.exec(UP);
    await db.exec(UP);
    await entity("pilot-a", APPLE, "Apple Inc.");
    await entity("pilot-a", RECORDS, "Apple Records");
  }, 60_000);

  it("turns row level security on with no policy, and grants clients nothing", async () => {
    for (const table of TABLES) {
      const { rows } = await db.query<{ rls: boolean; policies: number }>(
        "select relrowsecurity as rls, (select count(*)::int from pg_policy where polrelid = c.oid) as policies from pg_class c where oid = $1::regclass",
        [`public.${table}`]);
      expect(rows[0], table).toEqual({ rls: true, policies: 0 });
      for (const [role, allowed] of [["service_role", true], ["anon", false], ["authenticated", false]] as const) {
        for (const privilege of ["SELECT", "INSERT", "UPDATE", "DELETE"]) {
          const may = await db.query<{ ok: boolean }>("select has_table_privilege($1, $2, $3) as ok", [role, `public.${table}`, privilege]);
          expect(may.rows[0]!.ok, `${role} ${privilege} ${table}`).toBe(allowed);
        }
      }
    }
  });

  it("never lets a row in one workspace point at another workspace's entity", async () => {
    await expect(addKey("pilot-b", APPLE, "alias", "apple")).rejects.toMatchObject({ code: "23503" });
    await expect(link("pilot-b", APPLE, "proposed", null)).rejects.toMatchObject({ code: "23503" });
    await expect(tag("b", { workspace: "pilot-b", issuer: APPLE })).rejects.toMatchObject({ code: "23503" });
  });

  it("shares an alias between entities but not a CIK, and keeps workspaces apart", async () => {
    await addKey("pilot-a", APPLE, "alias", "apple");
    await addKey("pilot-a", RECORDS, "alias", "apple");
    await addKey("pilot-a", APPLE, "cik", "0000320193");
    await expect(addKey("pilot-a", RECORDS, "cik", "0000320193")).rejects.toMatchObject({ code: "23505" });
    await expect(addKey("pilot-a", APPLE, "cik", "320193")).rejects.toMatchObject({ code: "23514" });
    await entity("pilot-b", APPLE, "Apple Inc.");
    await addKey("pilot-b", APPLE, "cik", "0000320193");
  });

  it("refuses a confirmed link without evidence", async () => {
    await expect(link("pilot-a", APPLE, "confirmed", null)).rejects.toMatchObject({ code: "23514" });
    await link("pilot-a", APPLE, "confirmed", "region:p1-r2");
  });

  it("keeps a period only when it has both dates in order", async () => {
    const { endExclusive: _end, ...openEnded } = PERIOD;
    for (const period of [openEnded, { ...PERIOD, endExclusive: PERIOD.start }, { ...PERIOD, kind: "quarter" }, { ...PERIOD, label: 2025 }, [PERIOD]]) {
      await expect(tag("c", { period }), JSON.stringify(period)).rejects.toMatchObject({ code: "23514" });
    }
    await tag("c", { period: PERIOD, issuer: APPLE, status: "confirmed" });
  });

  it("has only confirmed and unknown tags, and an empty tag cannot be confirmed", async () => {
    await tag("d");
    await expect(tag("e", { status: "confirmed" })).rejects.toMatchObject({ code: "23514" });
    await expect(tag("e", { status: "proposed" })).rejects.toMatchObject({ code: "23514" });
  });

  it("does not delete an entity that documents are still tagged with, then rolls back", async () => {
    await expect(db.query("delete from public.registry_entities where workspace_key = 'pilot-a' and entity_id = $1", [APPLE])).rejects.toMatchObject({ code: "23503" });
    await db.exec(DOWN);
    for (const table of TABLES) {
      expect((await db.query<{ t: string | null }>(`select to_regclass('public.${table}')::text as t`)).rows[0]!.t, table).toBeNull();
    }
  });
});
