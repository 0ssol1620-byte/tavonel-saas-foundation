import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { beforeAll, describe, expect, it } from "vitest";

/* The World catalog tables: additive, re-applicable, closed to client roles, workspace-bound, reversible. */

const sql = (path: string) => readFileSync(resolve(import.meta.dirname, "../../supabase", path), "utf8");
const UP = sql("migrations/20261229010000_v2_world_catalog.sql");
const DOWN = sql("drafts/rollback-20261229010000-v2-world-catalog.sql")
  .split(/\r?\n/).filter((line) => !line.startsWith("\\")).join("\n");
const TABLES = ["world_catalog", "world_sets", "world_set_members"];
const SET = "11111111-1111-4111-8111-111111111111";
const collection = `collection-${"a".repeat(32)}`;
const member = (workspace: string) =>
  `insert into public.world_set_members (workspace_key, world_set_id, collection_id) values ('${workspace}', '${SET}', '${collection}')`;

describe("v2 world catalog migration", () => {
  let db: PGlite;
  beforeAll(async () => {
    db = new PGlite();
    await db.exec("create role anon; create role authenticated; create role service_role;");
    await db.exec("alter default privileges in schema public grant all on tables to anon, authenticated, service_role;");
    await db.exec(UP);
    await db.exec(UP);
  }, 60_000);

  it("turns row level security on with no policy", async () => {
    const rows = (await db.query<{ relname: string; relrowsecurity: boolean }>(
      "select relname, relrowsecurity from pg_class where relname = any($1) and relkind = 'r' order by relname", [TABLES])).rows;
    expect(rows.map((row) => row.relrowsecurity)).toEqual([true, true, true]);
    expect((await db.query("select 1 from pg_policies where tablename = any($1)", [TABLES])).rows).toEqual([]);
  });
  it("gives clients nothing and the service role no truncate", async () => {
    const may = async (role: string, table: string, privilege: string) =>
      (await db.query<{ ok: boolean }>("select has_table_privilege($1, $2, $3) as ok", [role, `public.${table}`, privilege])).rows[0]!.ok;
    for (const table of TABLES) {
      for (const privilege of ["SELECT", "INSERT", "UPDATE", "DELETE"]) {
        expect(await may("service_role", table, privilege)).toBe(true);
        for (const role of ["anon", "authenticated"]) expect(await may(role, table, privilege)).toBe(false);
      }
      expect(await may("service_role", table, "TRUNCATE")).toBe(false);
    }
  });
  it("keeps members inside the set's workspace, then rolls back", async () => {
    await db.exec(`insert into public.world_sets (workspace_key, world_set_id, name) values ('pilot-alpha', '${SET}', 'Filings')`);
    await db.exec(member("pilot-alpha"));
    await expect(db.exec(member("pilot-beta"))).rejects.toMatchObject({ code: "23503" });
    await db.exec("delete from public.world_sets");
    expect((await db.query("select 1 from public.world_set_members")).rows).toEqual([]);
    await db.exec(DOWN);
    for (const table of TABLES) {
      expect((await db.query<{ t: string | null }>(`select to_regclass('public.${table}')::text as t`)).rows[0]!.t).toBeNull();
    }
  });
});
