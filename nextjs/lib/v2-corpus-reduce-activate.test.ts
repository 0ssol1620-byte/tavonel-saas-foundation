import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { activateCorpusReducePlan } from "./v2-corpus-reduce-activate";
import { planCorpusReduce, projectCorpusWorlds, type CorpusDocument, type CorpusPlan } from "./v2-corpus-reduce";
import { runCorpusReduceTurn, type CorpusActivation, type CorpusRunnerPorts } from "./v2-corpus-reduce-runner";
import { loadCorpusReducePlan, saveCorpusReducePlan } from "./v2-corpus-reduce-store";

/*
  The activation wrapper against the real migration SQL on an in-process PostgreSQL, called as service_role. The older
  tables are stubs with only the columns the function and the sweeps read.
*/

const root = resolve(import.meta.dirname, "../..");
const sql = (path: string) => readFileSync(resolve(root, "supabase", path), "utf8");
const migration = (name: string) => sql(`migrations/${name}.sql`);
const MIGRATIONS = ["20261229010000_v2_world_catalog", "20261229041000_v2_entity_registry",
  "20261229050000_retrieval_index_build_state", "20261229070000_v2_cross_world_answers", "20261229080000_v2_deletion_sweep",
  "20261230020000_v2_corpus_reduce_plans"];
const UP = migration("20261230030000_v2_corpus_reduce_activate_rpc");
const DOWN = sql("drafts/rollback-20261230030000-v2-corpus-reduce-activate-rpc.sql")
  .split(/\r?\n/).filter((line) => !line.startsWith("\\")).join("\n");

function documentIdsFunction() {
  const text = migration("20260927102000_customer_source_deletion");
  const from = text.indexOf("create or replace function public.source_deletion_document_ids(");
  return text.slice(from, text.indexOf("$$;", from) + 3);
}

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

const WS = "pilot-a";
const SIGNATURE = "public.activate_v2_corpus_reduce_plan(text,text,integer,text,jsonb)";
const ON = { NODE_ENV: "test", TAVONEL_CORPUS_REDUCE: "true" } as const;
const NOW = "2026-12-30T00:00:00.000Z";
const docId = (n: number) => `0d000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const doc = (n: number): CorpusDocument => ({
  documentId: docId(n), documentSha256: n.toString(16).padStart(64, "0"), regionCount: 10, inputBytes: 100, issuer: "Acme",
});
const planFor = (corpusId: string, documents: number) =>
  planCorpusReduce({ workspaceKey: WS, corpusId, documents: Array.from({ length: documents }, (_, i) => doc(i + 1)) }, { env: ON });
const collectionFor = (buildKey: string) => `collection-${createHash("sha256").update(buildKey).digest("hex").slice(0, 32)}`;

/** `plan` with every shard compiled, and the activation the runner would ask for. */
function compiled(plan: CorpusPlan, planVersion: number, active?: NonNullable<CorpusPlan["run"]>["active"]) {
  const shards = Object.fromEntries(plan.shards.map((shard) =>
    [shard.buildKey, { status: "compiled" as const, attempts: 1, collectionId: collectionFor(shard.buildKey) }]));
  const next: CorpusPlan = { ...plan, run: { shards, ...(active ? { active } : {}) } };
  const projection = projectCorpusWorlds(
    next, new Map(plan.shards.map((shard) => [shard.buildKey, collectionFor(shard.buildKey)])), NOW, { env: ON });
  const activation: CorpusActivation = {
    revision: plan.root.digest, planVersion, projection, retiredWorldSetIds: [], retiredCollectionIds: [],
  };
  return { plan: next, activation };
}

describe("v2 corpus_reduce activation", () => {
  let db: PGlite;

  /* A filtered GET, an insert ignoring duplicates and a filtered PATCH (the plan store), and the one RPC. */
  async function request(path: string, init: RequestInit = {}): Promise<Response> {
    const url = new URL(path, "https://store.test");
    const table = url.pathname.replace("/rest/v1/", "");
    const filters = [...url.searchParams].filter(([, value]) => value.startsWith("eq."));
    const where = (from: number) => filters.map(([column], i) => `${column}::text = $${from + i}`).join(" and ");
    const values = filters.map(([, value]) => value.slice(3));
    const body = init.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
    const columns = Object.keys(body);
    const cells = columns.map((column) => (column === "plan" ? JSON.stringify(body[column]) : body[column]));
    await db.exec("set role service_role");
    try {
      if (table === "rpc/activate_v2_corpus_reduce_plan") {
        const result = await db.query<{ r: unknown }>(
          "select public.activate_v2_corpus_reduce_plan($1, $2, $3, $4, $5) as r",
          [body.p_workspace_key, body.p_corpus_id, body.p_plan_version, body.p_revision, JSON.stringify(body.p_projection)]);
        return Response.json(result.rows[0]!.r);
      }
      if (init.method === "POST") {
        const result = await db.query(
          `insert into public.${table} (${columns}) values (${columns.map((_, i) => `$${i + 1}`)}) on conflict do nothing returning *`, cells);
        return Response.json(result.rows);
      }
      if (init.method === "PATCH") {
        const result = await db.query(
          `update public.${table} set ${columns.map((column, i) => `${column} = $${i + 1}`)} where ${where(columns.length + 1)} returning version`,
          [...cells, ...values]);
        return Response.json(result.rows);
      }
      const offset = Number(url.searchParams.get("offset"));
      const result = await db.query(`select ${url.searchParams.get("select")} from public.${table} where ${where(1)} offset ${offset}`, values);
      return Response.json(result.rows);
    } catch (error) {
      return Response.json({ message: String(error) }, { status: 400 });
    } finally {
      await db.exec("reset role");
    }
  }
  const options = { env: ON, request };

  const column = async (query: string) => (await db.query<{ v: string }>(query)).rows.map((row) => row.v);
  const catalog = () => column("select collection_id as v from public.world_catalog order by 1");
  const sets = () => column("select world_set_id::text as v from public.world_sets order by 1");
  const members = () => column("select collection_id as v from public.world_set_members order by 1");
  const load = async (corpusId: string) => {
    const loaded = await loadCorpusReducePlan(WS, corpusId, options);
    if (!loaded.ok || !loaded.value?.plan) throw new Error("no plan");
    return loaded.value;
  };
  const save = async (plan: CorpusPlan, expectedVersion: number) => {
    const saved = await saveCorpusReducePlan(WS, { plan, status: "building", expectedVersion }, options);
    if (!saved.ok) throw new Error(saved.code);
    return saved.value.version;
  };
  const sorted = (values: string[]) => [...values].sort();

  beforeAll(async () => {
    db = new PGlite();
    await db.exec(UPSTREAM);
    await db.exec(documentIdsFunction());
    for (const name of MIGRATIONS) await db.exec(migration(name));
    await db.exec(UP);
    await db.exec(UP);
  }, 60_000);
  afterAll(async () => { await db?.close(); });
  beforeEach(async () => {
    await db.exec(`truncate public.world_catalog, public.world_sets, public.world_set_members,
      public.v2_corpus_reduce_plans, public.source_deletion_tombstones cascade`);
  });

  it("is executable by service_role alone, with an empty search_path", async () => {
    for (const [role, expected] of [["service_role", true], ["anon", false], ["authenticated", false]] as const) {
      const row = (await db.query<{ ok: boolean }>("select has_function_privilege($1, $2, 'execute') as ok", [role, SIGNATURE])).rows[0]!;
      expect(row.ok, role).toBe(expected);
    }
    const meta = (await db.query<{ prosecdef: boolean; proconfig: string[] }>(
      "select prosecdef, proconfig from pg_proc where oid = $1::regprocedure", [SIGNATURE])).rows[0]!;
    expect(meta).toEqual({ prosecdef: true, proconfig: ['search_path=""'] });
    expect(sql("tests/service_role_grant_matrix.sql")).toContain(SIGNATURE);
  });

  it("publishes the revision and records run.active in one write", async () => {
    const { plan, activation } = compiled(planFor("filings", 30), 1);
    await save(plan, 0);
    expect(await activateCorpusReducePlan(WS, "filings", activation, options)).toEqual({ ok: true, version: 2 });

    const { catalog: entries, worldSets } = activation.projection;
    expect(await catalog()).toEqual(sorted(entries.map((entry) => entry.collectionId)));
    expect(await sets()).toEqual(sorted(worldSets.map((set) => set.worldSetId)));
    expect(await members()).toEqual(sorted(worldSets.flatMap((set) => set.collectionIds)));
    const stored = await load("filings");
    expect([stored.version, stored.status]).toEqual([2, "ready"]);
    expect(stored.plan!.run!.active).toEqual({
      revision: activation.revision,
      worldSetIds: worldSets.map((set) => set.worldSetId),
      collectionIds: entries.map((entry) => entry.collectionId),
    });
  });

  it("removes what the previous revision published, and leaves another corpus and the user's own sets", async () => {
    const first = compiled(planFor("filings", 30), 1);
    await save(first.plan, 0);
    await activateCorpusReducePlan(WS, "filings", first.activation, options);
    const active = (await load("filings")).plan!.run!.active!;

    // One World of the old revision is also published by a second corpus.
    const shared = active.collectionIds[0]!;
    const other = planFor("other", 1);
    await save({ ...other, run: { shards: {}, active: { revision: "r", worldSetIds: [], collectionIds: [shared] } } }, 0);
    const mine = "55555555-5555-4555-8555-555555555555";
    await db.exec(`insert into public.world_sets (workspace_key, world_set_id, name) values ('${WS}', '${mine}', 'mine')`);

    const changed = planCorpusReduce({ workspaceKey: WS, corpusId: "filings", documents: [doc(100)] }, { env: ON });
    const second = compiled(changed, 3, active);
    expect(await save(second.plan, 2)).toBe(3);
    expect(await activateCorpusReducePlan(WS, "filings", second.activation, options)).toEqual({ ok: true, version: 4 });

    const next = second.activation.projection;
    expect(await catalog()).toEqual(sorted([shared, ...next.catalog.map((entry) => entry.collectionId)]));
    expect(await sets()).toEqual(sorted([mine, ...next.worldSets.map((set) => set.worldSetId)]));
    expect(await members()).toEqual(sorted(next.worldSets.flatMap((set) => set.collectionIds)));
  });

  it("writes nothing when the plan moved, is another revision, is not compiled, or was invalidated", async () => {
    const { plan, activation } = compiled(planFor("filings", 3), 1);
    await save(plan, 0);
    const refused = (input: CorpusActivation) => activateCorpusReducePlan(WS, "filings", input, options);

    expect(await refused({ ...activation, planVersion: 2 })).toEqual({ ok: false, code: "V2_STORE_CONFLICT" });
    expect(await refused({ ...activation, revision: "0".repeat(32) })).toEqual({ ok: false, code: "V2_STORE_CONFLICT" });
    expect(await save(planFor("filings", 3), 1)).toBe(2); // a delta: nothing compiled
    expect(await refused(activation)).toEqual({ ok: false, code: "V2_STORE_CONFLICT" });
    expect(await refused({ ...activation, planVersion: 2 })).toEqual({ ok: false, code: "V2_CORPUS_NOT_READY" });

    await db.exec("update public.v2_corpus_reduce_plans set plan = null, digest = null, shard_count = 0, status = 'invalidated', version = 3");
    expect(await refused({ ...activation, planVersion: 3 })).toEqual({ ok: false, code: "V2_STORE_CONFLICT" });
    expect([await catalog(), await sets()]).toEqual([[], []]);
  });

  it("refuses a plan naming a tombstoned document", async () => {
    const { plan, activation } = compiled(planFor("filings", 3), 1);
    await save(plan, 0);
    await db.query("insert into public.source_deletion_tombstones values ('d1', $1, $2, $3)", [WS, docId(2), docId(2)]);
    expect(await activateCorpusReducePlan(WS, "filings", activation, options))
      .toEqual({ ok: false, code: "V2_CORPUS_DOCUMENT_DELETED" });
    expect([await catalog(), (await load("filings")).version]).toEqual([[], 1]);
  });

  it("rolls every write back when one of them fails, and refuses a projection of other Worlds", async () => {
    const { plan, activation } = compiled(planFor("filings", 3), 1);
    await save(plan, 0);
    const { projection } = activation;
    // The catalog insert succeeds, then the set name breaks its check constraint.
    const unnamed = { ...projection, worldSets: projection.worldSets.map((set) => ({ ...set, name: "" })) };
    const foreign = { ...projection, catalog: projection.catalog.map((entry) => ({ ...entry, collectionId: `collection-${"f".repeat(32)}` })) };
    for (const broken of [unnamed, foreign]) {
      expect(await activateCorpusReducePlan(WS, "filings", { ...activation, projection: broken }, options))
        .toEqual({ ok: false, code: "V2_STORE_FAILED" });
    }
    expect([await catalog(), await sets(), (await load("filings")).version]).toEqual([[], [], 1]);
  });

  it("does no I/O when the flag is off or the revision is not whole", async () => {
    const { activation } = compiled(planFor("filings", 1), 1);
    const untouchable = async (): Promise<Response> => { throw new Error("request made"); };
    for (const env of [{}, { TAVONEL_CORPUS_REDUCE: "1" }]) {
      expect(await activateCorpusReducePlan(WS, "filings", activation, { env, request: untouchable }))
        .toEqual({ ok: false, code: "V2_STORE_DISABLED" });
    }
    const partial = { ...activation, projection: { ...activation.projection, unboundShardKeys: ["shard"] } };
    expect(await activateCorpusReducePlan(WS, "filings", partial, { env: ON, request: untouchable }))
      .toEqual({ ok: false, code: "V2_STORE_INPUT_INVALID" });
  });

  /* The runner still saves run.active itself after activate(). That save now loses to the RPC's version bump. */
  it("works as the runner's activate port: the turn that activates reports conflict, the next one active", async () => {
    const { plan } = compiled(planFor("filings", 3), 1);
    await save(plan, 0);
    const unused = async (): Promise<never> => { throw new Error("no compile work is left"); };
    const ports: CorpusRunnerPorts = {
      load: () => loadCorpusReducePlan(WS, "filings", options),
      save: (input) => saveCorpusReducePlan(WS, input, options),
      countRunnable: async () => 0,
      enqueue: unused,
      readJob: unused,
      activate: (input) => activateCorpusReducePlan(WS, "filings", input, options),
      now: () => Date.parse(NOW),
    };
    const env = ON as unknown as NodeJS.ProcessEnv;
    expect(await runCorpusReduceTurn(ports, { env })).toEqual({ outcome: "conflict" });
    expect(await runCorpusReduceTurn(ports, { env })).toEqual({ outcome: "active", revision: plan.root.digest });
    expect(await catalog()).toHaveLength(plan.shards.length);
  });

  it("is removed by its rollback", async () => {
    await db.exec(DOWN);
    expect(await column(`select coalesce(to_regprocedure('${SIGNATURE}')::text, '') as v`)).toEqual([""]);
    await db.exec(UP);
  });
});
