import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { beforeAll, describe, expect, it } from "vitest";
import { crossWorldAskEnabled } from "./v2-cross-world-config";
import { MAX_CROSS_WORLD_FANOUT } from "./v2-cross-world-verdict";

/* The answer and citation tables: additive, re-applicable, closed to client roles, workspace-bound, reversible. */

const UP = readFileSync(resolve(import.meta.dirname, "../../supabase/migrations/20261229070000_v2_cross_world_answers.sql"), "utf8");
const DOWN = readFileSync(resolve(import.meta.dirname, "../../supabase/drafts/rollback-20261229070000-v2-cross-world-answers.sql"), "utf8")
  .split(/\r?\n/).filter((line) => !line.startsWith("\\")).join("\n");
const TABLES = ["cross_world_answers", "cross_world_answer_citations"];
const ANSWER = "11111111-1111-4111-8111-111111111111";
const COLLECTION = `collection-${"a".repeat(32)}`;

describe("v2 cross-World ask flag", () => {
  it("is on only for the exact string true", () => {
    for (const value of [undefined, "", "false", "1", "TRUE", "true "]) {
      expect(crossWorldAskEnabled({ TAVONEL_CROSS_WORLD_ASK: value } as unknown as NodeJS.ProcessEnv)).toBe(false);
    }
    expect(crossWorldAskEnabled({ TAVONEL_CROSS_WORLD_ASK: "true" } as unknown as NodeJS.ProcessEnv)).toBe(true);
  });
});

describe("v2 cross-World answers migration", () => {
  let db: PGlite;
  const answer = (worlds: unknown, count: number, { id = ANSWER, verdict = "answered", workspace = "pilot-a" } = {}) =>
    db.query(
      "insert into public.cross_world_answers (workspace_key, answer_id, query_text, world_ids_json, verdict, fan_out_count) values ($1, $2, 'q', $3, $4, $5)",
      [workspace, id, JSON.stringify(worlds), verdict, count],
    );
  const citation = (workspace: string, sha = "a".repeat(64), role = "support") =>
    db.query(
      "insert into public.cross_world_answer_citations (workspace_key, answer_id, collection_id, document_sha256, region_id, page_number, claim_role, region_text_sha256, world_revision_id, index_build_id) values ($1, $2, $3, $4, 'r1', 1, $5, $6, 'rev-1', 'build-1')",
      [workspace, ANSWER, COLLECTION, sha, role, "b".repeat(64)],
    );

  beforeAll(async () => {
    db = new PGlite();
    await db.exec("create role anon; create role authenticated; create role service_role;");
    // As on Supabase: default privileges would otherwise hand every role everything.
    await db.exec("alter default privileges in schema public grant all on tables to anon, authenticated, service_role;");
    await db.exec(UP);
    await db.exec(UP);
    await answer([COLLECTION], 1);
  }, 60_000);

  it("turns row level security on with no policy, grants clients nothing and never lets the server update", async () => {
    for (const table of TABLES) {
      const { rows } = await db.query<{ rls: boolean; policies: number }>(
        "select relrowsecurity as rls, (select count(*)::int from pg_policy where polrelid = c.oid) as policies from pg_class c where oid = $1::regclass",
        [`public.${table}`]);
      expect(rows[0], table).toEqual({ rls: true, policies: 0 });
      for (const role of ["service_role", "anon", "authenticated"]) {
        for (const privilege of ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE"]) {
          const may = await db.query<{ ok: boolean }>("select has_table_privilege($1, $2, $3) as ok", [role, `public.${table}`, privilege]);
          expect(may.rows[0]!.ok, `${role} ${privilege} ${table}`).toBe(role === "service_role" && privilege !== "UPDATE" && privilege !== "TRUNCATE");
        }
      }
    }
  });

  it("holds the fan-out ceiling the verdict module holds", async () => {
    const worlds = Array.from({ length: MAX_CROSS_WORLD_FANOUT + 1 }, (_, i) => `w${i}`);
    await expect(answer(worlds, worlds.length, { id: "22222222-2222-4222-8222-222222222222" })).rejects.toMatchObject({ code: "23514" });
    await answer(worlds.slice(1), MAX_CROSS_WORLD_FANOUT, { id: "33333333-3333-4333-8333-333333333333" });
  });

  it("refuses a count that disagrees with the list, a non-list and an unknown verdict", async () => {
    const id = "44444444-4444-4444-8444-444444444444";
    await expect(answer([], 1, { id })).rejects.toMatchObject({ code: "23514" });
    await expect(answer({ a: 1 }, 0, { id })).rejects.toMatchObject({ code: "23514" });
    await expect(answer([], 0, { id, verdict: "contradiction" })).rejects.toMatchObject({ code: "23514" });
  });

  it("keeps a citation inside its workspace and its shape, deletes it with its answer, then rolls back", async () => {
    await expect(citation("pilot-b")).rejects.toMatchObject({ code: "23503" });
    await expect(citation("pilot-a", `sha256:${"a".repeat(64)}`)).rejects.toMatchObject({ code: "23514" });
    await expect(citation("pilot-a", "a".repeat(64), "proof")).rejects.toMatchObject({ code: "23514" });
    await citation("pilot-a");
    await db.query("delete from public.cross_world_answers where answer_id = $1", [ANSWER]);
    expect((await db.query<{ n: number }>("select count(*)::int as n from public.cross_world_answer_citations")).rows[0]!.n).toBe(0);
    await db.exec(DOWN);
    for (const table of TABLES) {
      expect((await db.query<{ t: string | null }>(`select to_regclass('public.${table}')::text as t`)).rows[0]!.t).toBeNull();
    }
  });
});
