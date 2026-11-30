import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { createSqlLedger } from "./compile-job-ledger-sql";
import {
  ACTOR, Crasher, LEDGER_TABLES, MIGRATION_DOWN, MIGRATION_UP, applyDown, applyUp, crashingLedger, doc, makeWorld, openDb, pgliteRpc, resetLedger, sqlWorldLedger,
} from "./compile-job-ledger-sql-testkit";
import { createJobAuthority } from "./compile-job-v35";

/*
  The migration itself, against real PostgreSQL semantics (PGlite): constraints, triggers, grants, RLS, additivity,
  re-application and rollback. The Supabase-specific parts (its real role setup, its policies, its migration runner)
  are NOT assessed: the roles are recreated by the test kit with the names the existing migrations grant to.
*/

// The suite default is 5 s; a WASM database under a loaded full run needs more. Every test here is still a few hundred ms alone.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

let db: PGlite;
let emptyFingerprint: string;

const fingerprint = async (target: PGlite) => (await target.query<{ f: string }>(`
  select md5(string_agg(x, '|' order by x)) as f from (
    select 'rel:' || c.relname || ':' || c.relkind::text as x from pg_class c where c.relnamespace = 'public'::regnamespace
    union all select 'fn:' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' from pg_proc p where p.pronamespace = 'public'::regnamespace
    union all select 'con:' || conname from pg_constraint where connamespace = 'public'::regnamespace
    union all select 'trg:' || tgname from pg_trigger t join pg_class c on c.oid = t.tgrelid where c.relnamespace = 'public'::regnamespace and not tgisinternal
    union all select 'idx:' || indexname from pg_indexes where schemaname = 'public'
  ) s`)).rows[0]!.f;

beforeAll(async () => {
  db = await openDb();
  emptyFingerprint = await fingerprint(db);
  await applyUp(db);
}, 60_000);
afterAll(async () => { await db.close(); });
beforeEach(async () => { await resetLedger(db); });

const rows = async (sql: string) => (await db.query(sql)).rows as Array<Record<string, unknown>>;
const refuses = (sql: string, match: string | { code: string }) =>
  expect(db.query(sql)).rejects.toMatchObject(typeof match === "string" ? { message: expect.stringContaining(match) } : match);

/** One real job through the controller on the SQL port, so every row below is shaped exactly as the product writes it. */
async function oneJob(options: Parameters<typeof makeWorld>[1] = {}) {
  const w = await makeWorld(await sqlWorldLedger(db), options);
  const c = createJobAuthority({ ledger: crashingLedger(createSqlLedger(pgliteRpc(db)), new Crasher()), store: w.store.port(new Crasher()), authority: w.authority.port(new Crasher()), now: () => w.clock.nowMs });
  const jobId = (await c.createJobFromApprovedPlan(w.request())).job_id!;
  return { w, c, jobId };
}

describe("shape: what the schema refuses", () => {
  it("creates exactly the ledger objects, additively", async () => {
    const tables = (await rows("select relname from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r' order by relname")).map((r) => r.relname);
    expect(tables).toEqual([...LEDGER_TABLES].sort());
  });

  it("holds digests to the sha256 shape and tokens to hex", async () => {
    await oneJob();
    await refuses("update public.foundation_job_intents set candidate_digest = 'not-a-digest'", { code: "23514" });
    await refuses("update public.foundation_job_intents set candidate_digest = 'sha256:" + "A".repeat(64) + "'", { code: "23514" }); // upper case
    await refuses("update public.foundation_job_intents set candidate_digest = 'sha256:" + "a".repeat(63) + "'", { code: "23514" });
    await refuses("insert into public.foundation_job_client_keys (scoped_key, principal, request_digest) values ('plain', 'p', 'sha256:" + "a".repeat(64) + "')", { code: "23514" });
    await refuses("insert into public.foundation_job_client_keys (scoped_key, principal, request_digest) values ('sha256:" + "a".repeat(64) + "', 'p', 'sha256:xyz')", { code: "23514" });
    await refuses("insert into public.foundation_job_approvals (token_hash, approval_id, workspace_key, actor, binding, binding_digest) values ('" + "g".repeat(64) + "', 'apid_12345678', 'pilot-a', 'x', '{}', 'sha256:" + "a".repeat(64) + "')", { code: "23514" });
  });

  it("keeps the one-logical-job unique constraint and the once-only approval constraints in the catalog", async () => {
    const unique = (await rows(`select conname, pg_get_constraintdef(oid) as def from pg_constraint where conrelid = 'public.foundation_job_intents'::regclass and contype in ('p', 'u') order by conname`))
      .map((r) => `${r.conname}: ${r.def}`);
    expect(unique).toContain("foundation_job_intents_pkey: PRIMARY KEY (principal, operation, request_digest)");
    expect(unique).toContain("foundation_job_intents_approval_once_key: UNIQUE (approval_token_hash)");
    expect(unique).toContain("foundation_job_intents_job_once_key: UNIQUE (job_id)");
    expect(unique).toContain("foundation_job_intents_logical_key_key: UNIQUE (logical_key)");
    const approval = (await rows(`select conname from pg_constraint where conrelid = 'public.foundation_job_approvals'::regclass and contype = 'u'`)).map((r) => r.conname);
    expect(approval).toContain("foundation_job_approvals_consumed_once_key");
    const entries = (await rows(`select indexdef from pg_indexes where tablename = 'foundation_job_ledger_entries' and indexname = 'foundation_job_ledger_entries_once_idx'`));
    expect(entries[0]!.indexdef).toContain("UNIQUE INDEX");
    expect(entries[0]!.indexdef).toContain("WHERE (kind <> 'incur'::text)");
  });

  it("one logical job per (principal, operation, request digest): a second row for the same triple is a unique violation", async () => {
    const { w } = await oneJob();
    const approvals = await rows("select token_hash, binding from public.foundation_job_approvals");
    // a SECOND approval with the same plan, then the same logical job over it
    await db.query(`insert into public.foundation_job_approvals (token_hash, approval_id, workspace_key, actor, binding, binding_digest)
      values ('${"1".repeat(64)}', 'apid_second0001', 'pilot-alpha', '${ACTOR}', $1::jsonb, 'sha256:${"c".repeat(64)}')`, [JSON.stringify(approvals[0]!.binding)]);
    const intent = (await rows("select * from public.foundation_job_intents"))[0]!;
    await expect(db.query(`insert into public.foundation_job_intents (logical_key, principal, request_digest, approval_token_hash, binding, workspace_key, document_ids, accepted_units, cap_units, authorization_revision, connector_viewer_enabled)
      values ($1, $2, $3, '${"1".repeat(64)}', $4::jsonb, $5, $6::text[], $7, $8, 3, false)`,
      [intent.logical_key, intent.principal, intent.request_digest, JSON.stringify(intent.binding), intent.workspace_key, intent.document_ids, intent.accepted_units, intent.cap_units]))
      .rejects.toMatchObject({ code: "23505" });
    expect(w.quote).toBe(40);
  });

  it("an approval buys at most one job: a second intent over a spent approval is refused as a unique violation", async () => {
    const { w } = await oneJob();
    const intent = (await rows("select * from public.foundation_job_intents"))[0]!;
    const digest = `sha256:${"d".repeat(64)}`;
    const logical = (await db.query<{ k: string }>("select public.foundation_job_logical_key($1, 'create_job_from_approved_plan', $2) as k", [ACTOR, digest])).rows[0]!.k;
    await expect(db.query(`insert into public.foundation_job_intents (logical_key, principal, request_digest, approval_token_hash, binding, workspace_key, document_ids, accepted_units, cap_units, authorization_revision, connector_viewer_enabled)
      values ($1, $2, $3, $4, $5::jsonb, $6, $7::text[], $8, $9, 3, false)`,
      [logical, ACTOR, digest, intent.approval_token_hash, JSON.stringify(intent.binding), intent.workspace_key, intent.document_ids, intent.accepted_units, intent.cap_units]))
      .rejects.toMatchObject({ code: "23505" });
    expect(w.token).toBeTruthy();
  });

  it("an approval is consumed once, by the intent written from it", async () => {
    await oneJob();
    await refuses("update public.foundation_job_approvals set state = 'issued', consumed_by = null", "JOB_APPROVAL_ALREADY_CONSUMED");
    await refuses("update public.foundation_job_approvals set consumed_by = 'sha256:" + "f".repeat(64) + "'", "JOB_APPROVAL_ALREADY_CONSUMED"); // a consumed row is fixed, whoever the new consumer is
    await refuses("update public.foundation_job_approvals set binding = '{}'::jsonb", "JOB_APPROVAL_IMMUTABLE");
    await refuses("delete from public.foundation_job_approvals", "JOB_LEDGER_APPEND_ONLY");
    await refuses("delete from public.foundation_job_intents", "JOB_LEDGER_APPEND_ONLY");
  });
});

describe("the append-only charge ledger", () => {
  it("is append-only and charges the accepted units once", async () => {
    const { c, jobId } = await oneJob({ quote: 30, cap: 35 });
    await c.beginUnit({ jobId, unitId: "u0", maxUnits: 5 });
    await c.completeUnit({ jobId, unitId: "u0", actualUnits: 4 });
    await refuses("update public.foundation_job_ledger_entries set units = 1", "JOB_LEDGER_APPEND_ONLY");
    await refuses("delete from public.foundation_job_ledger_entries", "JOB_LEDGER_APPEND_ONLY");
    const intent = (await rows("select logical_key from public.foundation_job_intents"))[0]!.logical_key;
    // a second reserve for the same job, under any reference, is refused by the partial unique index
    await expect(db.query("insert into public.foundation_job_ledger_entries (logical_key, kind, units, ref) values ($1, 'reserve', 30, 'accept:again')", [intent])).rejects.toMatchObject({ code: "23505" });
    // the same unit charged twice (same ref) is refused too
    await expect(db.query("insert into public.foundation_job_ledger_entries (logical_key, kind, units, ref) values ($1, 'incur', 4, 'unit:u0')", [intent])).rejects.toMatchObject({ code: "23505" });
  });

  it("a reserve is exactly the approved quote and inside the cap; nothing is charged without a reserve", async () => {
    await oneJob({ quote: 30, cap: 35 });
    await db.exec("truncate public.foundation_job_ledger_entries restart identity"); // test-only: remove the reserve the controller wrote
    const intent = (await rows("select logical_key from public.foundation_job_intents"))[0]!.logical_key;
    await expect(db.query("insert into public.foundation_job_ledger_entries (logical_key, kind, units, ref) values ($1, 'reserve', 31, 'accept:x')", [intent])).rejects.toMatchObject({ message: expect.stringContaining("JOB_LEDGER_RESERVE_MISMATCH") });
    await expect(db.query("insert into public.foundation_job_ledger_entries (logical_key, kind, units, ref) values ($1, 'reserve', 29, 'accept:x')", [intent])).rejects.toMatchObject({ message: expect.stringContaining("JOB_LEDGER_RESERVE_MISMATCH") });
    await expect(db.query("insert into public.foundation_job_ledger_entries (logical_key, kind, units, ref) values ($1, 'incur', 3, 'unit:u0')", [intent])).rejects.toMatchObject({ message: expect.stringContaining("JOB_LEDGER_NO_RESERVATION") });
    await expect(db.query("insert into public.foundation_job_ledger_entries (logical_key, kind, units, ref) values ($1, 'reservation_release', 3, 'settle:x')", [intent])).rejects.toMatchObject({ message: expect.stringContaining("JOB_LEDGER_NO_RESERVATION") });
    await expect(db.query("insert into public.foundation_job_ledger_entries (logical_key, kind, units, ref) values ($1, 'reserve', 30, 'accept:x')", [intent])).resolves.toBeDefined();
  });

  it("gaps are tolerated, repeats are not: seq is an identity", async () => {
    await oneJob();
    await refuses("insert into public.foundation_job_ledger_entries (seq, logical_key, kind, units, ref) values (1, 'x', 'incur', 1, 'r')", "cannot insert a non-DEFAULT value into column");
    const identity = (await rows("select is_identity, identity_generation from information_schema.columns where table_name = 'foundation_job_ledger_entries' and column_name = 'seq'"))[0]!;
    expect(identity).toEqual({ is_identity: "YES", identity_generation: "ALWAYS" });
  });
});

describe("tombstones inside an intent: first write is permanent", () => {
  it("a hold, a failure, a cancel, a job id, a candidate and a settlement can never be changed or cleared", async () => {
    const { c, jobId } = await oneJob({ quote: 30, cap: 35 });
    await c.beginUnit({ jobId, unitId: "u0", maxUnits: 5 });
    await c.completeUnit({ jobId, unitId: "u0", actualUnits: 4 });
    await c.completeJob({ jobId, candidateDigest: `sha256:${"e".repeat(64)}`, reviewRequired: false });
    await c.cancelJob({ principal: ACTOR, jobId }).catch(() => undefined);
    await refuses("update public.foundation_job_intents set job_id = 'cjob-" + "9".repeat(32) + "'", "JOB_INTENT_JOB_ID_FIXED");
    await refuses("update public.foundation_job_intents set job_id = null", "JOB_INTENT_JOB_ID_FIXED");
    await refuses("update public.foundation_job_intents set candidate_digest = 'sha256:" + "1".repeat(64) + "'", "JOB_INTENT_CANDIDATE_FIXED");
    await refuses("update public.foundation_job_intents set candidate_digest = null", "JOB_INTENT_CANDIDATE_FIXED");
    await refuses("update public.foundation_job_intents set settlement = null", "JOB_INTENT_SETTLEMENT_FIXED");
    await refuses("update public.foundation_job_intents set settlement = '{\"acceptedUnits\": 1}'::jsonb", "JOB_INTENT_SETTLEMENT_FIXED");
    await db.query("update public.foundation_job_intents set fail_code = 'JOB_FAILED_FIRST'");
    await refuses("update public.foundation_job_intents set fail_code = 'JOB_FAILED_SECOND'", "JOB_INTENT_FAILURE_FIXED");
    await refuses("update public.foundation_job_intents set fail_code = null", "JOB_INTENT_FAILURE_FIXED");
    await db.query("update public.foundation_job_intents set cancel_requested = true");
    await refuses("update public.foundation_job_intents set cancel_requested = false", "JOB_INTENT_CANCEL_FIXED");
  });

  it("what was approved never changes on an update", async () => {
    await oneJob();
    for (const set of ["principal = 'someone'", "workspace_key = 'pilot-other'", "accepted_units = 1", "cap_units = cap_units + 1", "authorization_revision = 99",
      "document_ids = array['x']", "approval_token_hash = '" + "0".repeat(64) + "'", "request_digest = 'sha256:" + "0".repeat(64) + "'", "connector_viewer_enabled = true"]) {
      await expect(db.query(`update public.foundation_job_intents set ${set}`), set).rejects.toBeDefined();
    }
  });

  it("the step only moves forward: a stale writer that carries an earlier step does not move it back", async () => {
    await oneJob();
    expect((await rows("select step from public.foundation_job_intents"))[0]!.step).toBe("queued");
    await db.query("update public.foundation_job_intents set step = 'enqueued'");
    expect((await rows("select step from public.foundation_job_intents"))[0]!.step).toBe("queued");
  });
});

describe("units: cap checks the database repeats", () => {
  const open = (max: number) => ({ maxUnits: max, actualUnits: null, outcome: "open" });
  const setUnits = (units: unknown) => db.query("update public.foundation_job_intents set units = $1::jsonb", [JSON.stringify(units)]);

  it("a unit that would pass accepted/cap by one is refused; one at the limit is allowed", async () => {
    await oneJob({ quote: 10, cap: 12 });
    await setUnits({ u0: open(5) });
    await refuses(`update public.foundation_job_intents set units = '{"u0":{"maxUnits":5,"actualUnits":null,"outcome":"open"},"u1":{"maxUnits":6,"actualUnits":null,"outcome":"open"}}'::jsonb`, "JOB_UNIT_OVER_CAP"); // 5 + 6 = 11 > min(10, 12)
    await setUnits({ u0: open(5), u1: open(5) }); // 10: exactly the limit
    await refuses(`update public.foundation_job_intents set units = '{"u0":{"maxUnits":5,"actualUnits":null,"outcome":"open"},"u1":{"maxUnits":5,"actualUnits":null,"outcome":"open"},"u2":{"maxUnits":1,"actualUnits":null,"outcome":"open"}}'::jsonb`, "JOB_UNIT_OVER_CAP"); // by one
  });

  it("accepted work never exceeds what its unit asked for", async () => {
    await oneJob({ quote: 10, cap: 12 });
    await setUnits({ u0: open(5) });
    await refuses(`update public.foundation_job_intents set units = '{"u0":{"maxUnits":5,"actualUnits":6,"outcome":"accepted"}}'::jsonb`, "JOB_UNIT_ACCEPTED_OVER_MAX");
    await setUnits({ u0: { maxUnits: 5, actualUnits: 6, outcome: "overrun" } }); // an overrun is recorded as an overrun
  });

  it("a closed unit is fixed, a unit never disappears, its max never changes, a new one starts open", async () => {
    await oneJob({ quote: 10, cap: 12 });
    await setUnits({ u0: open(5) });
    await refuses(`update public.foundation_job_intents set units = '{"u0":{"maxUnits":6,"actualUnits":null,"outcome":"open"}}'::jsonb`, "JOB_UNIT_MAX_FIXED");
    await refuses(`update public.foundation_job_intents set units = '{}'::jsonb`, "JOB_UNIT_REMOVED");
    await refuses(`update public.foundation_job_intents set units = '{"u0":{"maxUnits":5,"actualUnits":null,"outcome":"open"},"u1":{"maxUnits":1,"actualUnits":1,"outcome":"accepted"}}'::jsonb`, "JOB_UNIT_MUST_START_OPEN");
    await refuses(`update public.foundation_job_intents set units = '{"u0":{"maxUnits":5,"actualUnits":null,"outcome":"accepted"}}'::jsonb`, "JOB_UNIT_CLOSED_WITHOUT_COST");
    await setUnits({ u0: { maxUnits: 5, actualUnits: 4, outcome: "accepted" } });
    await refuses(`update public.foundation_job_intents set units = '{"u0":{"maxUnits":5,"actualUnits":3,"outcome":"accepted"}}'::jsonb`, "JOB_UNIT_CLOSED_FIXED");
  });
});

describe("the gate", () => {
  it("is one row that only counts up by one, and is never deleted", async () => {
    const v = Number((await rows("select version::int as v from public.foundation_job_ledger_gate"))[0]!.v);
    await refuses(`update public.foundation_job_ledger_gate set version = ${v + 5}`, "JOB_LEDGER_GATE_ONLY_COUNTS_UP");
    await refuses(`update public.foundation_job_ledger_gate set version = ${v}`, "JOB_LEDGER_GATE_ONLY_COUNTS_UP");
    await refuses("delete from public.foundation_job_ledger_gate", "JOB_LEDGER_GATE_PERMANENT");
    await refuses("insert into public.foundation_job_ledger_gate (id) values (2)", { code: "23514" });
    await db.query(`update public.foundation_job_ledger_gate set version = ${v + 1}`);
  });
});

describe("client key pins", () => {
  it("a pin tied to a job is never evicted; one that never became a job may be", async () => {
    const { w } = await oneJob();
    const pins = await rows("select scoped_key, principal, request_digest from public.foundation_job_client_keys");
    expect(pins).toHaveLength(1);
    await refuses("delete from public.foundation_job_client_keys", "JOB_CLIENT_KEY_TIED_TO_JOB");
    await refuses("update public.foundation_job_client_keys set request_digest = 'sha256:" + "0".repeat(64) + "'", "JOB_CLIENT_KEY_PIN_FIXED");
    await db.query("insert into public.foundation_job_client_keys (scoped_key, principal, request_digest) values ('sha256:" + "9".repeat(64) + "', $1, 'sha256:" + "8".repeat(64) + "')", [ACTOR]);
    await db.query("delete from public.foundation_job_client_keys where scoped_key = 'sha256:" + "9".repeat(64) + "'");
    expect(w.documentIds).toHaveLength(2);
  });
});

describe("no path moves an active pointer", () => {
  it("the ledger references no table outside itself and has no pointer-like column", async () => {
    const outside = await rows(`select c.conrelid::regclass::text as t, c.confrelid::regclass::text as ref from pg_constraint c
      where c.contype = 'f' and c.conrelid::regclass::text like 'foundation_job_%' and c.confrelid::regclass::text not like 'foundation_job_%'`);
    expect(outside).toEqual([]);
    const columns = (await rows("select table_name, column_name from information_schema.columns where table_schema = 'public' and table_name like 'foundation_job_%'")).map((r) => `${r.table_name}.${r.column_name}`);
    expect(columns.filter((c) => /active|pointer|world|collection|current/i.test(c))).toEqual([]);
  });

  it("every statement that writes in the migration writes a foundation_job_ table", () => {
    const sql = readFileSync(MIGRATION_UP, "utf8").split(/\r?\n/).filter((l) => !l.trim().startsWith("--")).join("\n");
    const targets = [...sql.matchAll(/\b(?:insert\s+into|update|delete\s+from|truncate(?:\s+table)?)\s+(?:only\s+)?(public\.)?([a-z_]+)/gi)].map((m) => m[2]!);
    const real = targets.filter((t) => !["set", "table", "or", "on"].includes(t.toLowerCase())); // "or"/"on": trigger event lists
    expect(real.length).toBeGreaterThan(8);
    expect(real.filter((t) => !t.startsWith("foundation_job_"))).toEqual([]);
    expect(sql).not.toMatch(/foundation_compile_jobs|active_world|world_pointer|collection_active/i);
  });

  it("alters and drops nothing that exists: only create, create or replace and guarded additions", () => {
    const sql = readFileSync(MIGRATION_UP, "utf8").split(/\r?\n/).filter((l) => !l.trim().startsWith("--")).join("\n");
    expect(sql).not.toMatch(/\bdrop\s+(table|column|function|index|constraint|type|schema|policy)\b/i);
    const alters = [...sql.matchAll(/alter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?(public\.[a-z_]+)\s+(\w+(?:\s+\w+)?)/gi)].map((m) => `${m[1]} ${m[2]!.toLowerCase()}`);
    for (const a of alters) expect(a, a).toMatch(/^public\.foundation_job_[a-z_]+ (enable row|add constraint)/);
  });
});

describe("access: RLS on, no policy, no client privilege", () => {
  it("every table has row level security, no policy and no grant to anon or authenticated or public", async () => {
    const t = await rows(`select relname, relrowsecurity from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r' order by relname`);
    expect(t.every((r) => r.relrowsecurity === true)).toBe(true);
    expect(await rows("select * from pg_policies where tablename like 'foundation_job_%'")).toEqual([]);
    const grants = await rows(`select grantee, table_name, privilege_type from information_schema.role_table_grants where table_name like 'foundation_job_%' and grantee in ('anon', 'authenticated', 'public', 'PUBLIC', 'service_role')`);
    expect(grants).toEqual([]);
  });

  it("only service_role can execute the two ledger functions and the two tombstone functions; the guards are not callable by clients", async () => {
    const exec = await rows(`select p.proname as fn, r.rolname as role, has_function_privilege(r.oid, p.oid, 'execute') as can
      from pg_proc p cross join pg_roles r where p.pronamespace = 'public'::regnamespace and r.rolname in ('anon', 'authenticated', 'service_role') and p.proname like '%foundation_job%'
        and p.proname not like 'foundation_job_logical_key' order by 1, 2`);
    for (const row of exec) {
      const callable = ["load_foundation_job_ledger", "apply_foundation_job_ledger", "record_foundation_job_tombstone", "foundation_job_tombstoned"].includes(String(row.fn));
      expect(row.can, `${row.fn} for ${row.role}`).toBe(callable && row.role === "service_role");
    }
    expect(exec.length).toBeGreaterThan(20);
  });

  it("the functions that touch data are security definer with a pinned search_path", async () => {
    const defs = await rows(`select proname, prosecdef, proconfig::text as cfg from pg_proc where pronamespace = 'public'::regnamespace and proname in
      ('load_foundation_job_ledger', 'apply_foundation_job_ledger', 'record_foundation_job_tombstone', 'foundation_job_tombstoned')`);
    expect(defs).toHaveLength(4);
    for (const d of defs) { expect(d.prosecdef).toBe(true); expect(String(d.cfg)).toContain("search_path"); }
  });
});

describe("the apply function takes the gate lock before it compares the version", () => {
  // PGlite serves a single connection, so the lock's effect between two sessions cannot be observed here. This pins the text
  // that produces it: the gate row is read FOR UPDATE, before the CAS, in the same function that does the writes.
  it("selects the gate row FOR UPDATE, then compares the version, before any write", () => {
    const sql = readFileSync(MIGRATION_UP, "utf8");
    const body = sql.slice(sql.indexOf("create or replace function public.apply_foundation_job_ledger"), sql.indexOf("-- ---- tombstones: record once"));
    const lock = body.search(/from public\.foundation_job_ledger_gate g where g\.id = 1 for update/);
    const compare = body.search(/v_version is distinct from p_expected_version/);
    const firstWrite = body.search(/\binsert into\b/);
    expect(lock).toBeGreaterThan(-1);
    expect(compare).toBeGreaterThan(lock);
    expect(firstWrite).toBeGreaterThan(compare);
    expect(body).toContain("raise exception 'LEDGER_STALE' using errcode = '40001'");
    expect(body).toContain("update public.foundation_job_approvals set state = 'consumed'");
    expect(body).toMatch(/where token_hash = e ->> 'tokenHash' and state = 'issued'/);
  });
});

describe("migration: up, down, up; re-application", () => {
  it("applying the migration twice changes nothing and loses no row", async () => {
    const { c, jobId } = await oneJob({ quote: 30, cap: 35 });
    await c.beginUnit({ jobId, unitId: "u0", maxUnits: 5 });
    const before = await fingerprint(db);
    const data = JSON.stringify(await pgliteRpc(db).load());
    await applyUp(db);
    await applyUp(db);
    expect(await fingerprint(db)).toBe(before);
    expect(JSON.stringify(await pgliteRpc(db).load())).toBe(data);
    expect((await rows("select count(*)::int as n from public.foundation_job_ledger_gate"))[0]!.n).toBe(1);
  });

  it("down refuses while any ledger row exists and changes nothing", async () => {
    await oneJob();
    const before = await fingerprint(db);
    await expect(applyDown(db)).rejects.toMatchObject({ message: expect.stringContaining("rollback_refused_job_ledger_rows_exist") });
    expect(await fingerprint(db)).toBe(before);
    const t = await rows("select count(*)::int as n from public.foundation_job_intents");
    expect(t[0]!.n).toBe(1);
  });

  it("up, down, up on a separate database: down returns the catalog to what it was before, up restores it and works", async () => {
    const other = await openDb();
    try {
      expect(await fingerprint(other)).toBe(emptyFingerprint);
      await applyUp(other);
      const upFingerprint = await fingerprint(other);
      expect(upFingerprint).not.toBe(emptyFingerprint);
      await applyDown(other);
      expect(await fingerprint(other)).toBe(emptyFingerprint);
      expect((await other.query("select to_regclass('public.foundation_job_intents') as t")).rows[0]).toEqual({ t: null });
      await applyUp(other);
      expect(await fingerprint(other)).toBe(upFingerprint);
      // and the second `up` is a working ledger
      const w = await makeWorld(await sqlWorldLedger(other));
      expect((await createJobAuthority({ ledger: createSqlLedger(pgliteRpc(other)), store: w.store.port(new Crasher()), authority: w.authority.port(new Crasher()), now: () => w.clock.nowMs }).createJobFromApprovedPlan(w.request())).code).toBe("OK");
      // down after the operator exported and truncated the rows
      await other.exec(`truncate public.foundation_job_ledger_entries, public.foundation_job_client_keys, public.foundation_job_tombstones, public.foundation_job_approvals, public.foundation_job_intents`);
      await applyDown(other);
      expect(await fingerprint(other)).toBe(emptyFingerprint);
    } finally { await other.close(); }
  });

  it("the rollback file drops exactly the objects the migration creates, and nothing else", () => {
    const code = (file: string) => readFileSync(file, "utf8").split(/\r?\n/).filter((l) => !l.trim().startsWith("--")).join("\n");
    const up = code(MIGRATION_UP);
    const down = code(MIGRATION_DOWN);
    const created = [
      ...[...up.matchAll(/create table if not exists public\.([a-z_]+)/g)].map((m) => `table ${m[1]}`),
      ...[...up.matchAll(/create or replace function public\.([a-z_]+)/g)].map((m) => `function ${m[1]}`),
    ].sort();
    const dropped = [...down.matchAll(/drop\s+(table|function)\s+public\.([a-z_]+)/g)].map((m) => `${m[1]} ${m[2]}`).sort();
    expect(created.length).toBe(19);
    expect(dropped).toEqual(created);
    expect(down).not.toMatch(/drops+w+s+if exists/i); // a missing object stops the rollback
  });

  it("the existing job tables are untouched by the whole cycle (they are not even referenced in code)", () => {
    for (const file of [MIGRATION_UP, MIGRATION_DOWN]) {
      const code = readFileSync(file, "utf8").split(/\r?\n/).filter((l) => !l.trim().startsWith("--")).join("\n");
      expect(code).not.toContain("foundation_compile_job");
    }
    expect(doc(1)).toBeTruthy();
  });
});
