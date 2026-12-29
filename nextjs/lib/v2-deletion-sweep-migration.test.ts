import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

/*
  The v2 deletion sweeper on an in-process PostgreSQL. The v2 tables, the sweeper and the helpers that decide what a
  deletion covers are the real migration SQL; the older tables are stubs with only the columns those read.
  supabase/tests/v2_deletion_sweep.sql runs the same sweeper on the full chain.
*/

const root = resolve(import.meta.dirname, "../..");
const sql = (path: string) => readFileSync(resolve(root, "supabase", path), "utf8");
const migration = (name: string) => sql(`migrations/${name}.sql`);
const V2 = ["20261229010000_v2_world_catalog", "20261229041000_v2_entity_registry",
  "20261229050000_retrieval_index_build_state", "20261229070000_v2_cross_world_answers"];
const UP = migration("20261229080000_v2_deletion_sweep");
const DOWN = sql("drafts/rollback-20261229080000-v2-deletion-sweep.sql")
  .split(/\r?\n/).filter((line) => !line.startsWith("\\")).join("\n");
const TABLES = ["world_catalog", "world_sets", "world_set_members", "registry_entities", "registry_entity_keys",
  "world_entity_links", "document_tags", "retrieval_index_build_state", "cross_world_answers", "cross_world_answer_citations"];

/** One function or trigger statement exactly as a migration defines it. */
function statement(file: string, start: string, end = "$$;") {
  const text = migration(file);
  const from = text.indexOf(start);
  const to = text.indexOf(end, from);
  if (from < 0 || to < 0) throw new Error(`${start} not found in ${file}`);
  return text.slice(from, to + end.length);
}

const UPSTREAM = `
  create role anon; create role authenticated; create role service_role;
  alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
  create table public.foundation_workspaces (workspace_key text primary key);
  create table public.test_holds (workspace_key text primary key, state text not null);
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
    select coalesce((select h.state from public.test_holds h where h.workspace_key = p_workspace_key),
      case when exists (select 1 from public.foundation_workspaces w where w.workspace_key = p_workspace_key)
        then 'inactive' else 'unknown' end);
  $$;
`;

const A = "pilot-a";
const B = "pilot-b";
const DOC = "0d000000-0000-4000-8000-00000000000a";
const KEPT = "0d000000-0000-4000-8000-00000000000b";
const DELETION = "sha256:" + "d".repeat(64);
const collection = (c: string) => `collection-${c.repeat(32)}`;
const hex = (c: string) => c.repeat(64);
const uuid = (c: string) => `${c.repeat(8)}-${c.repeat(4)}-4${c.repeat(3)}-8${c.repeat(3)}-${c.repeat(12)}`;

/* The same rows in every workspace. Collection 1 is a World compiled from DOC and KEPT; collection 2 from KEPT only.
   Entity e1 is known only through DOC, e2 through both, e3 only through collection 2. */
async function seed(db: PGlite, ws: string) {
  const run = async (text: string) => { await db.exec(text); };
  const source = (doc: string) => (ws === A ? doc : doc.replace(/^0d/, "0e"));
  await run(`insert into public.foundation_workspaces values ('${ws}');
    insert into public.foundation_intake_admissions values
      ('${ws}', '${DOC}', 'sha256:${hex("a")}'), ('${ws}', '${KEPT}', 'sha256:${hex("b")}');
    insert into public.sources values ('${source(DOC)}', '${ws}');
    insert into public.foundation_compile_jobs values
      ('${ws}', array['${DOC}', '${KEPT}'], '${collection("1")}', 'sha256:${hex("1")}'),
      ('${ws}', array['${KEPT}'], '${collection("2")}', 'sha256:${hex("2")}');
    insert into public.world_catalog (workspace_key, collection_id, title) values
      ('${ws}', '${collection("1")}', 'shared'), ('${ws}', '${collection("2")}', 'kept');
    insert into public.world_sets (workspace_key, world_set_id, name) values ('${ws}', '${uuid("5")}', 'mine');
    insert into public.world_set_members (workspace_key, world_set_id, collection_id) values
      ('${ws}', '${uuid("5")}', '${collection("1")}'), ('${ws}', '${uuid("5")}', '${collection("2")}');`);
  for (const [n, name] of [["1", "only-deleted"], ["2", "both"], ["3", "only-kept"]] as const) {
    await run(`insert into public.registry_entities (workspace_key, entity_id, canonical_name, entity_type)
        values ('${ws}', '${uuid(n)}', '${name}', 'organization');
      insert into public.registry_entity_keys values ('${ws}', '${uuid(n)}', 'alias', '${name}', '${name}');`);
  }
  await run(`insert into public.world_entity_links values
      ('${ws}', '${collection("1")}', '${uuid("1")}', 'proposed', null),
      ('${ws}', '${collection("1")}', '${uuid("2")}', 'proposed', null),
      ('${ws}', '${collection("2")}', '${uuid("2")}', 'proposed', null),
      ('${ws}', '${collection("2")}', '${uuid("3")}', 'proposed', null);
    insert into public.document_tags (workspace_key, collection_id, document_sha256, issuer_entity_id) values
      ('${ws}', '${collection("1")}', '${hex("a")}', '${uuid("1")}'),
      ('${ws}', '${collection("1")}', '${hex("b")}', '${uuid("2")}'),
      ('${ws}', '${collection("2")}', '${hex("b")}', '${uuid("3")}');`);
  for (const [r, c] of [["1", "1"], ["2", "2"]] as const) {
    const id = `retrieval-run-${r.repeat(32)}`;
    await run(`insert into public.foundation_retrieval_compile_runs values ('${ws}', '${id}');
      insert into public.retrieval_index_build_state (workspace_key, run_id, collection_id, cursor, total_units, batch_size)
        values ('${ws}', '${id}', '${collection(c)}', '{"planDigest":"sha256:${hex("c")}","nextOffset":0}', 1, 1);`);
  }
  // 6 searched the affected World and cited nothing; 7 cited the deleted bytes; 8 touches only collection 2.
  for (const [n, worlds] of [["6", [collection("1")]], ["7", [collection("2")]], ["8", [collection("2")]]] as const) {
    await run(`insert into public.cross_world_answers (workspace_key, answer_id, query_text, world_ids_json, verdict, fan_out_count)
      values ('${ws}', '${uuid(n)}', 'q', '${JSON.stringify(worlds)}', 'answered', 1);`);
  }
  // The deleted bytes are cited from a World no compile job records.
  for (const [n, sha, c] of [["7", hex("a"), "4"], ["8", hex("b"), "2"]] as const) {
    await run(`insert into public.cross_world_answer_citations values
      ('${ws}', '${uuid(n)}', '${collection(c)}', '${sha}', 'r1', 1, 'support', '${hex("f")}', 'rev', 'build');`);
  }
}

describe("v2 deletion sweep migration", () => {
  let db: PGlite;
  const count = async (table: string, ws: string) =>
    (await db.query<{ n: number }>(`select count(*)::int as n from public.${table} where workspace_key = $1`, [ws])).rows[0]!.n;
  const snapshot = async (ws: string) => {
    const out: Record<string, string[]> = {};
    for (const table of TABLES) {
      out[table] = (await db.query<{ r: string }>(`select to_jsonb(t)::text as r from public.${table} t where workspace_key = $1 order by 1`, [ws])).rows.map((row) => row.r);
    }
    return out;
  };
  const column = async (query: string) => (await db.query<{ v: string }>(query)).rows.map((row) => row.v);
  const tombstone = (ws = A, deletion = DELETION, doc = DOC) =>
    db.query("insert into public.source_deletion_tombstones values ($1, $2, $3, $4)", [deletion, ws, doc, doc]);
  const receipt = (action = "derived_purged", ws = A, deletion = DELETION) =>
    db.query("insert into public.source_deletion_receipts values ($1, $2, $3)", [deletion, ws, action]);

  beforeAll(async () => {
    db = new PGlite();
    await db.exec(UPSTREAM);
    await db.exec(statement("20260927102000_customer_source_deletion", "create or replace function public.source_deletion_document_ids("));
    await db.exec(statement("20260930013000_compile_artifact_provenance", "create or replace function public.source_deletion_affected_worlds("));
    await db.exec(statement("20261104090500_source_fingerprints_exact_dedup", "create function public.erase_source_fingerprints_on_derived_purge()"));
    await db.exec(statement("20261104090500_source_fingerprints_exact_dedup", "create trigger source_deletion_receipts_erase_source_fingerprints", ";"));
    for (const name of V2) await db.exec(migration(name));
    await db.exec(UP);
    await db.exec(UP);
  }, 60_000);
  afterAll(async () => { await db?.close(); });
  beforeEach(async () => {
    await db.exec(`truncate ${[...TABLES, "foundation_workspaces", "test_holds", "foundation_intake_admissions", "source_fingerprints",
      "connector_document_bindings", "sources", "source_versions", "source_representations", "source_deletion_tombstones",
      "source_deletion_receipts", "foundation_compile_jobs", "foundation_collection_artifact_provenance", "foundation_retrieval_compile_runs"].map((t) => `public.${t}`).join(", ")} cascade`);
  });

  it("source deletion erases what came from the document and leaves the other workspace byte for byte", async () => {
    await seed(db, A);
    await seed(db, B);
    const before = await snapshot(B);
    await tombstone();
    await receipt();

    expect(await column(`select collection_id as v from public.world_catalog where workspace_key = '${A}'`)).toEqual([collection("2")]);
    expect(await column(`select document_sha256 as v from public.document_tags where workspace_key = '${A}' order by 1`)).toEqual([hex("b"), hex("b")]);
    expect(await column(`select distinct collection_id as v from public.world_entity_links where workspace_key = '${A}'`)).toEqual([collection("2")]);
    expect(await column(`select canonical_name as v from public.registry_entities where workspace_key = '${A}' order by 1`)).toEqual(["both", "only-kept"]);
    expect(await count("registry_entity_keys", A)).toBe(2);
    expect(await column(`select answer_id::text as v from public.cross_world_answers where workspace_key = '${A}'`)).toEqual([uuid("8")]);
    expect(await count("cross_world_answer_citations", A)).toBe(1);
    expect(await column(`select collection_id as v from public.retrieval_index_build_state where workspace_key = '${A}'`)).toEqual([collection("2")]);
    // The user's own sets are not document content.
    expect([await count("world_sets", A), await count("world_set_members", A)]).toEqual([1, 2]);
    expect(await snapshot(B)).toEqual(before);
  });

  it("is idempotent, and only the derived_purged receipt starts it", async () => {
    await seed(db, A);
    const seeded = await snapshot(A);
    await tombstone();
    await receipt("tombstoned");
    await receipt("object_purged");
    expect(await snapshot(A)).toEqual(seeded);
    await receipt();
    const swept = await snapshot(A);
    const again = await db.query<{ r: Record<string, number> }>("select public.sweep_v2_source_deletion($1) as r", [DELETION]);
    expect(Object.values(again.rows[0]!.r).every((n) => n === 0)).toBe(true);
    expect(await snapshot(A)).toEqual(swept);
  });

  it("keeps a tag whose bytes another live document still holds", async () => {
    await seed(db, A);
    // The same bytes uploaded twice.
    await db.query("update public.foundation_intake_admissions set source_sha256 = $1 where document_id = $2", [`sha256:${hex("a")}`, KEPT]);
    await tombstone();
    await receipt();
    expect(await column(`select document_sha256 as v from public.document_tags where workspace_key = '${A}' and document_sha256 = '${hex("a")}'`)).toEqual([hex("a")]);
  });

  it("finds a digest that only the fingerprint holds, before the fingerprint is erased", async () => {
    await seed(db, A);
    await db.exec(`insert into public.source_fingerprints values ('${A}', '${DOC}', 'sha256:${hex("9")}', null);
      insert into public.document_tags (workspace_key, collection_id, document_sha256) values ('${A}', '${collection("3")}', '${hex("9")}');`);
    await tombstone();
    await receipt();
    expect(await count("source_fingerprints", A)).toBe(0);
    expect(await column(`select document_sha256 as v from public.document_tags where workspace_key = '${A}' and collection_id = '${collection("3")}'`)).toEqual([]);
  });

  it("succeeds with every v2 table empty", async () => {
    await db.exec(`insert into public.foundation_workspaces values ('${A}')`);
    await tombstone();
    await receipt();
    const result = await db.query<{ r: Record<string, number> }>("select public.delete_v2_data_for_workspace($1) as r", [A]);
    expect(Object.keys(result.rows[0]!.r).sort()).toEqual([...TABLES].sort());
    expect(Object.values(result.rows[0]!.r).every((n) => n === 0)).toBe(true);
  });

  it("refuses a deletion it cannot find", async () => {
    await expect(db.query("select public.sweep_v2_source_deletion($1)", [DELETION])).rejects.toThrow(/V2_DELETION_SWEEP_TOMBSTONE_MISSING/);
  });

  it("workspace deletion empties all ten tables for that workspace only", async () => {
    await seed(db, A);
    await seed(db, B);
    const before = await snapshot(B);
    await db.query("delete from public.foundation_workspaces where workspace_key = $1", [A]);
    for (const table of TABLES) expect(await count(table, A), table).toBe(0);
    expect(await snapshot(B)).toEqual(before);
    for (const table of TABLES) expect(before[table]!.length, table).toBeGreaterThan(0);
  });

  it("refuses workspace deletion under a legal hold or an unreadable one, and removes nothing", async () => {
    await seed(db, A);
    const seeded = await snapshot(A);
    for (const [state, code] of [["active", "SOURCE_LEGAL_HOLD_ACTIVE"], ["unknown", "SOURCE_LEGAL_HOLD_STATE_UNKNOWN"]]) {
      await db.query("insert into public.test_holds values ($1, $2) on conflict (workspace_key) do update set state = $2", [A, state]);
      await expect(db.query("select public.delete_v2_data_for_workspace($1)", [A])).rejects.toThrow(code!);
      await expect(db.query("delete from public.foundation_workspaces where workspace_key = $1", [A])).rejects.toThrow(code!);
    }
    expect(await snapshot(A)).toEqual(seeded);
    for (const key of [null, ""]) {
      await expect(db.query("select public.delete_v2_data_for_workspace($1)", [key])).rejects.toThrow(/V2_WORKSPACE_SWEEP_INPUT_INVALID/);
    }
  });

  it("lets the server call the workspace sweep and nothing else, then rolls back without touching rows", async () => {
    const may = async (role: string, fn: string) =>
      (await db.query<{ ok: boolean }>("select has_function_privilege($1, $2, 'execute') as ok", [role, fn])).rows[0]!.ok;
    for (const role of ["anon", "authenticated", "service_role"]) {
      expect(await may(role, "public.delete_v2_data_for_workspace(text)")).toBe(role === "service_role");
      for (const fn of ["public.sweep_v2_source_deletion(text)", "public.v2_workspace_document_digests(text)"]) {
        expect(await may(role, fn), `${role} ${fn}`).toBe(false);
      }
    }
    await seed(db, A);
    const seeded = await snapshot(A);
    await db.exec(DOWN);
    await tombstone();
    await receipt();
    expect(await snapshot(A)).toEqual(seeded);
    await db.exec(UP);
  });
});
