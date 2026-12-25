import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { beforeAll, describe, expect, it } from "vitest";

/* The drafts table: additive, re-applicable, append-only for the service role, closed to client roles, reversible. */

const UP = readFileSync(resolve(import.meta.dirname, "../../supabase/migrations/20261225010000_v37_workflow_ontology_drafts.sql"), "utf8");
const DOWN = readFileSync(resolve(import.meta.dirname, "../../supabase/drafts/rollback-20261225010000-v37-workflow-ontology-drafts.sql"), "utf8")
  .split(/\r?\n/).filter((line) => !line.startsWith("\\")).join("\n");
const TABLE = "public.v37_workflow_ontology_drafts";
const digest = `sha256:${"a".repeat(64)}`;
const insert = `insert into ${TABLE} (draft_id, workspace_key, user_id, idempotency_key, request_digest, base_schema_digest, schema_digest, summary, changes, result_schema, created_at)
  values (gen_random_uuid(), 'pilot-alpha', '59d42924-a3cc-4a09-b92d-9c86b58901a1', 'idem-0001', '${digest}', '${digest}', '${digest}', 'why', '[]', '{}', now())`;

describe("v37 workflow ontology drafts migration", () => {
  let db: PGlite;
  beforeAll(async () => {
    db = new PGlite();
    await db.exec("create role anon; create role authenticated; create role service_role;");
    // As on Supabase: default privileges would otherwise hand the service role everything.
    await db.exec("alter default privileges in schema public grant all on tables to service_role;");
    await db.exec(UP);
    await db.exec(UP);
  }, 60_000);

  it("gives the service role select and insert only, and clients nothing", async () => {
    const may = async (role: string, privilege: string) =>
      (await db.query<{ ok: boolean }>("select has_table_privilege($1, $2, $3) as ok", [role, TABLE, privilege])).rows[0]!.ok;
    for (const privilege of ["SELECT", "INSERT"]) expect(await may("service_role", privilege)).toBe(true);
    for (const privilege of ["UPDATE", "DELETE", "TRUNCATE"]) expect(await may("service_role", privilege)).toBe(false);
    for (const role of ["anon", "authenticated"]) for (const privilege of ["SELECT", "INSERT", "UPDATE", "DELETE"]) expect(await may(role, privilege)).toBe(false);
  });
  it("has no column that could mark a draft approved or live", async () => {
    const columns = (await db.query<{ column_name: string }>("select column_name from information_schema.columns where table_name = 'v37_workflow_ontology_drafts'")).rows.map((r) => r.column_name);
    expect(columns).toContain("draft_id");
    expect(columns.filter((name) => /state|status|approv|active|live/.test(name))).toEqual([]);
  });
  it("keeps one draft per person and idempotency key, then rolls back", async () => {
    await db.exec(insert);
    await expect(db.exec(insert)).rejects.toMatchObject({ code: "23505" });
    await db.exec(DOWN);
    expect((await db.query<{ t: string | null }>(`select to_regclass('${TABLE}')::text as t`)).rows[0]!.t).toBeNull();
  });
});
