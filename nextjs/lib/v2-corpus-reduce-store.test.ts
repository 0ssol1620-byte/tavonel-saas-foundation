import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { applyCorpusDelta, planCorpusReduce, type CorpusDocument } from "./v2-corpus-reduce";
import { loadCorpusReducePlan, saveCorpusReducePlan } from "./v2-corpus-reduce-store";

/*
  The stored-plan repository against the real migration SQL on an in-process PostgreSQL: a small PostgREST stand-in
  turns the adapter's requests into statements run as service_role, so compare-and-set, the grants and both deletion
  paths are the database's own behaviour. The older tables are stubs with only the columns the sweeps read.
*/

const root = resolve(import.meta.dirname, "../..");
const sql = (path: string) => readFileSync(resolve(root, "supabase", path), "utf8");
const migration = (name: string) => sql(`migrations/${name}.sql`);
const V2 = ["20261229010000_v2_world_catalog", "20261229041000_v2_entity_registry",
  "20261229050000_retrieval_index_build_state", "20261229070000_v2_cross_world_answers", "20261229080000_v2_deletion_sweep"];
const UP = migration("20261230020000_v2_corpus_reduce_plans");
const DOWN = sql("drafts/rollback-20261230020000-v2-corpus-reduce-plans.sql")
  .split(/\r?\n/).filter((line) => !line.startsWith("\\")).join("\n");

/** One function statement exactly as a migration defines it. */
const statement = (name: string, fn: string) => {
  const text = migration(name);
  const from = text.indexOf(`create or replace function public.${fn}(`);
  return text.slice(from, text.indexOf("$$;", from) + 3);
};

const UPSTREAM = `
  create role anon; create role authenticated; create role service_role bypassrls; -- as on Supabase
  alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
  create table public.foundation_workspaces (workspace_key text primary key);
  create table public.foundation_intake_admissions (workspace_key text, document_id uuid, source_sha256 text);
  create table public.source_fingerprints (workspace_key text, document_id uuid, sanitized_sha256 text, content_sha256 text);
  create table public.connector_document_bindings (workspace_key text, source_id text, document_id uuid, content_sha256 text);
  create table public.sources (source_id text primary key, workspace_id text);
  create table public.source_versions (source_version_id text primary key, source_id text, content_sha256 text);
  create table public.source_representations (source_version_id text, content_sha256 text);
  create table public.source_deletion_tombstones (deletion_id text primary key, workspace_key text, source_id text, document_id uuid);
  create table public.source_deletion_receipts (deletion_id text, workspace_key text, action text);
  create table public.foundation_compile_jobs (workspace_key text, document_ids text[], collection_id text, candidate_manifest_digest text);
  create table public.foundation_world_versions (workspace_key text, collection_id text, manifest_digest text, candidate_object_key text);
  create table public.foundation_collection_artifact_provenance (workspace_key text, document_ids uuid[], collection_id text, manifest_digest text, object_key text);
  create table public.foundation_retrieval_compile_runs (workspace_key text, run_id text, primary key (workspace_key, run_id));
  create function public.source_legal_hold_state(p_workspace_key text) returns text language sql stable set search_path = '' as $$
    select 'inactive'::text;
  $$;
`;

const A = "pilot-a";
const B = "pilot-b";
const ON = { NODE_ENV: "test", TAVONEL_CORPUS_REDUCE: "true" } as const;
const docId = (n: number) => `0d000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const doc = (n: number): CorpusDocument => ({
  documentId: docId(n), documentSha256: n.toString(16).padStart(64, "0"), regionCount: 10, inputBytes: 100, issuer: "Acme",
});
const planFor = (workspaceKey: string, ...documents: number[]) =>
  planCorpusReduce({ workspaceKey, corpusId: "filings", documents: documents.map(doc) }, { env: ON });

describe("v2 corpus_reduce plan store", () => {
  let db: PGlite;
  const requests: string[] = [];

  /* Only the shapes this adapter sends: a filtered GET, an insert ignoring duplicates, a filtered PATCH. */
  async function request(path: string, init: RequestInit = {}): Promise<Response> {
    requests.push(`${init.method ?? "GET"} ${path}`);
    const url = new URL(path, "https://store.test");
    const table = url.pathname.replace("/rest/v1/", "");
    const filters = [...url.searchParams].filter(([, value]) => value.startsWith("eq."));
    const where = (from: number) => filters.map(([column], i) => `${column}::text = $${from + i}`).join(" and ");
    const values = filters.map(([, value]) => value.slice(3));
    const body = init.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
    const columns = Object.keys(body);
    const cells = columns.map((column) => (column === "plan" ? JSON.stringify(body[column]) : body[column]));
    const select = url.searchParams.get("select") ?? "*";
    await db.exec("set role service_role");
    try {
      if (init.method === "POST") {
        const result = await db.query(
          `insert into public.${table} (${columns.join(", ")}) values (${columns.map((_, i) => `$${i + 1}`).join(", ")})
           on conflict (${url.searchParams.get("on_conflict")}) do nothing returning *`, cells);
        return Response.json(result.rows);
      }
      if (init.method === "PATCH") {
        const result = await db.query(
          `update public.${table} set ${columns.map((column, i) => `${column} = $${i + 1}`).join(", ")}
           where ${where(columns.length + 1)} returning ${select}`, [...cells, ...values]);
        return Response.json(result.rows);
      }
      const result = await db.query(
        `select ${select} from public.${table} where ${where(1)} limit $${values.length + 1} offset $${values.length + 2}`,
        [...values, Number(url.searchParams.get("limit")), Number(url.searchParams.get("offset"))]);
      return Response.json(result.rows);
    } finally {
      await db.exec("reset role");
    }
  }
  const options = { env: ON, request };
  const save = (workspaceKey: string, expectedVersion: number, ...documents: number[]) =>
    saveCorpusReducePlan(workspaceKey, { plan: planFor(workspaceKey, ...documents), status: "planned", expectedVersion }, options);
  const load = async (workspaceKey = A) => {
    const result = await loadCorpusReducePlan(workspaceKey, "filings", options);
    if (!result.ok) throw new Error(result.code);
    return result.value;
  };
  const rows = async (ws: string) =>
    (await db.query<{ n: number }>("select count(*)::int as n from public.v2_corpus_reduce_plans where workspace_key = $1", [ws])).rows[0]!.n;
  const deleteSource = async (document: number, action = "derived_purged") => {
    const id = `sha256:${String(document).padStart(64, "d")}`;
    await db.query("insert into public.source_deletion_tombstones values ($1, $2, $3, $4) on conflict do nothing", [id, A, docId(document), docId(document)]);
    await db.query("insert into public.source_deletion_receipts values ($1, $2, $3)", [id, A, action]);
  };

  beforeAll(async () => {
    db = new PGlite();
    await db.exec(UPSTREAM);
    await db.exec(statement("20260927102000_customer_source_deletion", "source_deletion_document_ids"));
    await db.exec(statement("20260930013000_compile_artifact_provenance", "source_deletion_affected_worlds"));
    for (const name of V2) await db.exec(migration(name));
    await db.exec(UP);
    await db.exec(UP);
  }, 60_000);
  afterAll(async () => { await db?.close(); });
  beforeEach(async () => {
    requests.length = 0;
    await db.exec(`truncate public.v2_corpus_reduce_plans, public.foundation_workspaces,
      public.source_deletion_tombstones, public.source_deletion_receipts`);
  });

  it("stores review_blocked only once migration 20261231010000 is applied, and its rollback folds it into building", async () => {
    const write = (status: "building" | "review_blocked", expectedVersion: number) =>
      saveCorpusReducePlan(A, { plan: planFor(A, 1), status, expectedVersion }, options);
    expect(await write("building", 0)).toEqual({ ok: true, value: { version: 1 } });
    // The fixture answers a check violation by throwing, which the adapter reports like any refused write.
    expect(await write("review_blocked", 1)).toEqual({ ok: false, code: "V2_STORE_FAILED" });
    await db.exec(migration("20261231010000_v2_corpus_reduce_review_blocked"));
    expect(await write("review_blocked", 1)).toEqual({ ok: true, value: { version: 2 } });
    expect(await load()).toMatchObject({ status: "review_blocked" });
    await db.exec(sql("drafts/rollback-20261231010000-v2-corpus-reduce-review-blocked.sql"));
    expect(await load()).toMatchObject({ status: "building" });
  });

  it("does nothing unless TAVONEL_CORPUS_REDUCE is exactly true, and refuses unusable input", async () => {
    for (const env of [{}, { TAVONEL_CORPUS_REDUCE: "1" }, { TAVONEL_WORLD_ROUTER: "true" }]) {
      const off = { env, request };
      expect(await loadCorpusReducePlan(A, "filings", off)).toEqual({ ok: false, code: "V2_STORE_DISABLED" });
      expect(await saveCorpusReducePlan(A, { plan: planFor(A, 1), status: "planned", expectedVersion: 0 }, off))
        .toEqual({ ok: false, code: "V2_STORE_DISABLED" });
    }
    const invalid = { ok: false, code: "V2_STORE_INPUT_INVALID" };
    expect(await loadCorpusReducePlan("pilot-a&or=(1)", "filings", options)).toEqual(invalid);
    expect(await loadCorpusReducePlan(A, "", options)).toEqual(invalid);
    // Another workspace's plan is never written under this one.
    expect(await saveCorpusReducePlan(A, { plan: planFor(B, 1), status: "planned", expectedVersion: 0 }, options)).toEqual(invalid);
    for (const expectedVersion of [-1, 0.5]) expect(await save(A, expectedVersion, 1)).toEqual(invalid);
    expect(requests).toEqual([]);
  });

  it("round-trips a plan per workspace", async () => {
    expect(await load()).toBeNull();
    expect(await save(A, 0, 1, 2)).toEqual({ ok: true, value: { version: 1 } });
    const stored = await load();
    expect(stored).toMatchObject({ corpusId: "filings", version: 1, status: "planned" });
    expect(stored!.plan).toEqual(planFor(A, 1, 2));
    expect(await load(B)).toBeNull();
  });

  it("lets one of two writers from the same version win", async () => {
    await save(A, 0, 1);
    const conflict = { ok: false, code: "V2_STORE_CONFLICT" };
    expect(await save(A, 0, 9)).toEqual(conflict);
    const base = (await load())!.plan!;
    const next = (n: number) => saveCorpusReducePlan(A,
      { plan: applyCorpusDelta(base, { upsert: [doc(n)] }, { env: ON }).plan, status: "building", expectedVersion: 1 }, options);
    expect(await next(2)).toEqual({ ok: true, value: { version: 2 } });
    expect(await next(3)).toEqual(conflict);
    // A version ahead of the stored one, or a corpus that has no row, is the same refusal.
    expect(await save(A, 7, 3)).toEqual(conflict);
    expect(await save(B, 1, 3)).toEqual(conflict);
    expect((await load())!.plan!.shards[0]!.documents.map((d) => d.documentId)).toEqual([docId(1), docId(2)]);
    expect(await rows(B)).toBe(0);
  });

  it("refuses a row whose payload disagrees with it", async () => {
    await save(A, 0, 1);
    await db.exec("update public.v2_corpus_reduce_plans set shard_count = 5");
    expect(await loadCorpusReducePlan(A, "filings", options)).toEqual({ ok: false, code: "V2_STORE_FAILED" });
  });

  it("empties a plan that names a deleted document, and leaves it unwritable from the old version", async () => {
    await save(A, 0, 1, 2);
    await save(B, 0, 1, 2);
    await deleteSource(1, "tombstoned");
    expect(await load()).toMatchObject({ version: 1, status: "planned" });
    await deleteSource(1);
    expect(await load()).toMatchObject({ version: 2, status: "invalidated", plan: null });
    expect(await load(B)).toMatchObject({ version: 1, status: "planned" });
    expect(await save(A, 1, 1, 2)).toEqual({ ok: false, code: "V2_STORE_CONFLICT" });
    expect(await save(A, 2, 2)).toEqual({ ok: true, value: { version: 3 } });
  });

  it("keeps a plan that does not name the deleted document", async () => {
    await save(A, 0, 1);
    await deleteSource(9);
    expect(await load()).toMatchObject({ version: 1, status: "planned" });
  });

  it("goes with its workspace, by the sweep call or by deleting the workspace row", async () => {
    await save(A, 0, 1);
    await save(B, 0, 1);
    await db.exec("set role service_role");
    const swept = await db.query<{ r: Record<string, number> }>("select public.delete_v2_data_for_workspace($1) as r", [A]);
    await db.exec("reset role");
    expect(swept.rows[0]!.r).toMatchObject({ v2_corpus_reduce_plans: 1, world_catalog: 0 });
    expect([await rows(A), await rows(B)]).toEqual([0, 1]);
    await db.exec(`insert into public.foundation_workspaces values ('${B}'); delete from public.foundation_workspaces`);
    expect(await rows(B)).toBe(0);
  });

  it("is closed to clients, has no policy, and the server cannot delete a plan", async () => {
    const may = async (role: string, privilege: string) =>
      (await db.query<{ ok: boolean }>("select has_table_privilege($1, 'public.v2_corpus_reduce_plans', $2) as ok", [role, privilege])).rows[0]!.ok;
    for (const role of ["anon", "authenticated"]) expect(await may(role, "select, insert, update, delete")).toBe(false);
    for (const privilege of ["select", "insert", "update"]) expect(await may("service_role", privilege)).toBe(true);
    expect(await may("service_role", "delete")).toBe(false);
    const rls = await db.query<{ on: boolean; policies: number }>(`select relrowsecurity as on,
      (select count(*)::int from pg_policy where polrelid = c.oid) as policies
      from pg_class c where oid = 'public.v2_corpus_reduce_plans'::regclass`);
    expect(rls.rows[0]).toEqual({ on: true, policies: 0 });
  });

  it("rolls back to the earlier workspace sweep", async () => {
    await db.exec(DOWN);
    const swept = await db.query<{ r: Record<string, number> }>("select public.delete_v2_data_for_workspace($1) as r", [A]);
    expect(Object.keys(swept.rows[0]!.r)).toHaveLength(10);
    await db.exec(UP);
  });
});
