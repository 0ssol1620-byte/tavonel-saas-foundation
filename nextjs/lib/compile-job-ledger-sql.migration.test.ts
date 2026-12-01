import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { createSqlLedger } from "./compile-job-ledger-sql";
import {
  ACTOR, Crasher, LEDGER_TABLES, MIGRATION_DOWN, MIGRATION_UP, applyDown, applyUp, crashingLedger, doc, makeWorld, openDb, pgliteRpc, resetLedger, sqlSnapshot, sqlWorldLedger,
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
    await setUnits({ u0: { maxUnits: 5, actualUnits: 6, outcome: "overrun", code: "COST_CAP_EXCEEDED" } }); // an overrun is recorded as an overrun
  });

  it("a closed unit is fixed, a unit never disappears, its max never changes, a new one starts open", async () => {
    await oneJob({ quote: 10, cap: 12 });
    await setUnits({ u0: open(5) });
    await refuses(`update public.foundation_job_intents set units = '{"u0":{"maxUnits":6,"actualUnits":null,"outcome":"open"}}'::jsonb`, "JOB_UNIT_MAX_FIXED");
    await refuses(`update public.foundation_job_intents set units = '{}'::jsonb`, "JOB_UNIT_REMOVED");
    await refuses(`update public.foundation_job_intents set units = '{"u0":{"maxUnits":5,"actualUnits":null,"outcome":"open"},"u1":{"maxUnits":1,"actualUnits":1,"outcome":"accepted"}}'::jsonb`, "JOB_UNIT_MUST_START_OPEN");
    await refuses(`update public.foundation_job_intents set units = '{"u0":{"maxUnits":5,"actualUnits":null,"outcome":"accepted"}}'::jsonb`, "JOB_UNIT_CLOSED_WITHOUT_COST");
    await setUnits({ u0: { maxUnits: 5, actualUnits: 4, outcome: "accepted", code: "OK" } });
    await refuses(`update public.foundation_job_intents set units = '{"u0":{"maxUnits":5,"actualUnits":3,"outcome":"accepted","code":"OK"}}'::jsonb`, "JOB_UNIT_CLOSED_FIXED");
  });
});

describe("row versions: what the apply function validates", () => {
  it("every update of an intent or an approval bumps row_version by exactly one, whatever the writer says", async () => {
    await oneJob();
    const before = (await rows("select row_version::int as v from public.foundation_job_intents"))[0]!.v as number;
    const approvalBefore = (await rows("select row_version::int as v from public.foundation_job_approvals"))[0]!.v as number;
    await db.query("update public.foundation_job_intents set row_version = 999, step = 'queued'");
    expect((await rows("select row_version::int as v from public.foundation_job_intents"))[0]!.v).toBe(before + 1);
    await db.query("update public.foundation_job_intents set row_version = 0");
    expect((await rows("select row_version::int as v from public.foundation_job_intents"))[0]!.v).toBe(before + 2);
    await db.query("update public.foundation_job_approvals set row_version = 500");
    expect((await rows("select row_version::int as v from public.foundation_job_approvals"))[0]!.v).toBe(approvalBefore + 1);
  });
});


describe("unit records (R6): one close, a stored reply, and a charge that matches the unit it names", () => {
  const open = (max: number) => ({ maxUnits: max, actualUnits: null, outcome: "open" });
  const setUnits = (units: unknown) => db.query("update public.foundation_job_intents set units = $1::jsonb", [JSON.stringify(units)]);
  const incur = (key: string, units: number, ref: string) =>
    db.query("insert into public.foundation_job_ledger_entries (logical_key, kind, units, ref) values ($1, 'incur', $2, $3)", [key, units, ref]);
  const keyOf = async () => (await rows("select logical_key from public.foundation_job_intents"))[0]!.logical_key as string;

  it("closing a unit needs a stored reply (code) in the reply shape; an open unit carries none; the outcome is one of the known set", async () => {
    await oneJob({ quote: 10, cap: 12 });
    await setUnits({ u0: open(5) });
    await refuses(`update public.foundation_job_intents set units = '{"u0":{"maxUnits":5,"actualUnits":4,"outcome":"accepted"}}'::jsonb`, "JOB_UNIT_CLOSED_WITHOUT_CODE");
    await refuses(`update public.foundation_job_intents set units = '{"u0":{"maxUnits":5,"actualUnits":4,"outcome":"accepted","code":"ok"}}'::jsonb`, "JOB_UNIT_CODE_SHAPE");
    await refuses(`update public.foundation_job_intents set units = '{"u0":{"maxUnits":5,"actualUnits":4,"outcome":"accepted","code":""}}'::jsonb`, "JOB_UNIT_CODE_SHAPE");
    await refuses(`update public.foundation_job_intents set units = '{"u0":{"maxUnits":5,"actualUnits":4,"outcome":"bogus","code":"OK"}}'::jsonb`, "JOB_UNIT_OUTCOME_UNKNOWN");
    await refuses(`update public.foundation_job_intents set units = '{"u0":{"maxUnits":5,"actualUnits":null,"outcome":"open","code":"OK"}}'::jsonb`, "JOB_UNIT_OPEN_WITH_CODE");
    await setUnits({ u0: { maxUnits: 5, actualUnits: 4, outcome: "accepted", code: "OK" } });
  });

  it("a closed unit is closed once: neither its outcome nor its reply nor its cost can change", async () => {
    await oneJob({ quote: 10, cap: 12 });
    await setUnits({ u0: open(5) });
    await setUnits({ u0: { maxUnits: 5, actualUnits: 4, outcome: "accepted", code: "OK" } });
    await refuses(`update public.foundation_job_intents set units = '{"u0":{"maxUnits":5,"actualUnits":4,"outcome":"discarded_cancelled","code":"JOB_CANCELLED"}}'::jsonb`, "JOB_UNIT_CLOSED_FIXED");
    await refuses(`update public.foundation_job_intents set units = '{"u0":{"maxUnits":5,"actualUnits":4,"outcome":"accepted","code":"OTHER_CODE"}}'::jsonb`, "JOB_UNIT_CLOSED_FIXED");
    await refuses(`update public.foundation_job_intents set units = '{"u0":{"maxUnits":5,"actualUnits":3,"outcome":"accepted","code":"OK"}}'::jsonb`, "JOB_UNIT_CLOSED_FIXED");
  });

  it("an incur entry must name a unit that is already closed, with exactly its actual units, once", async () => {
    await oneJob({ quote: 10, cap: 12 });
    const key = await keyOf();
    await setUnits({ u0: open(5) });
    await expect(incur(key, 4, "unit:u0")).rejects.toMatchObject({ message: expect.stringContaining("JOB_LEDGER_INCUR_UNIT_OPEN") }); // still open
    await expect(incur(key, 4, "unit:nope")).rejects.toMatchObject({ message: expect.stringContaining("JOB_LEDGER_INCUR_UNIT_OPEN") }); // no such unit
    await expect(incur(key, 4, "elsewhere")).rejects.toMatchObject({ message: expect.stringContaining("JOB_LEDGER_INCUR_REF") });
    await setUnits({ u0: { maxUnits: 5, actualUnits: 4, outcome: "accepted", code: "OK" } });
    await expect(incur(key, 3, "unit:u0")).rejects.toMatchObject({ message: expect.stringContaining("JOB_LEDGER_INCUR_MISMATCH") });
    await expect(incur(key, 5, "unit:u0")).rejects.toMatchObject({ message: expect.stringContaining("JOB_LEDGER_INCUR_MISMATCH") });
    await incur(key, 4, "unit:u0");
    await expect(incur(key, 4, "unit:u0")).rejects.toMatchObject({ code: "23505" }); // charged twice: refused by the unique key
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
    for (const a of alters) expect(a, a).toMatch(/^public\.foundation_job_[a-z_]+ (enable row|add constraint|validate constraint)/); // validate: checks the guarded addition above, alters nothing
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

  it("only service_role can execute the two ledger functions, the two tombstone functions and the open-intent list; the guards are not callable by clients", async () => {
    const exec = await rows(`select p.proname as fn, r.rolname as role, has_function_privilege(r.oid, p.oid, 'execute') as can
      from pg_proc p cross join pg_roles r where p.pronamespace = 'public'::regnamespace and r.rolname in ('anon', 'authenticated', 'service_role') and p.proname like '%foundation_job%'
        and p.proname not like 'foundation_job_logical_key' order by 1, 2`);
    for (const row of exec) {
      const callable = ["load_foundation_job_ledger_rows", "apply_foundation_job_ledger", "record_foundation_job_tombstone", "foundation_job_tombstoned", "list_foundation_job_open_intent_keys"].includes(String(row.fn));
      expect(row.can, `${row.fn} for ${row.role}`).toBe(callable && row.role === "service_role");
    }
    expect(exec.length).toBeGreaterThan(20);
  });

  it("the functions that touch data are security definer with a pinned search_path", async () => {
    const defs = await rows(`select proname, prosecdef, proconfig::text as cfg from pg_proc where pronamespace = 'public'::regnamespace and proname in
      ('load_foundation_job_ledger_rows', 'apply_foundation_job_ledger', 'record_foundation_job_tombstone', 'foundation_job_tombstoned', 'list_foundation_job_open_intent_keys')`);
    expect(defs).toHaveLength(5);
    for (const d of defs) { expect(d.prosecdef).toBe(true); expect(String(d.cfg)).toContain("search_path"); }
  });
});

describe("the apply function locks every row it was told was read, before any write", () => {
  // PGlite serves a single connection, so the lock's effect between two sessions cannot be observed here (the optional real-PostgreSQL
  // suite does that). This pins the text that produces it: the read rows are taken FOR UPDATE with their row_version, in one order,
  // before the first write, in the same function that does the writes.
  it("selects approvals then intents FOR UPDATE with a row_version predicate, then writes", () => {
    const sql = readFileSync(MIGRATION_UP, "utf8");
    const body = sql.slice(sql.indexOf("create or replace function public.apply_foundation_job_ledger"), sql.indexOf("-- ---- tombstones: record once"));
    const lockApprovals = body.search(/from public\.foundation_job_approvals a\s+where a\.token_hash = e ->> 'key' and a\.row_version = \(e ->> 'version'\)::bigint for update/);
    const lockIntents = body.search(/from public\.foundation_job_intents i\s+where i\.logical_key = e ->> 'key' and i\.row_version = \(e ->> 'version'\)::bigint for update/);
    const firstWrite = body.search(/\binsert into\b/);
    expect(lockApprovals).toBeGreaterThan(-1);
    expect(lockIntents).toBeGreaterThan(lockApprovals);
    expect(firstWrite).toBeGreaterThan(lockIntents);
    expect(body.match(/order by t\.value ->> 'key'/g)).toHaveLength(2); // one fixed order, so two calls never deadlock
    expect(body.match(/raise exception 'LEDGER_STALE' using errcode = '40001'/g)).toHaveLength(2);
    expect(body).toContain("update public.foundation_job_approvals set state = 'consumed'");
    expect(body).toMatch(/where token_hash = e ->> 'tokenHash' and state = 'issued'/);
    expect(body).not.toMatch(/foundation_job_ledger_gate/);
  });

  it("there is no whole-ledger read: the load function only probes the keys it is given", () => {
    const sql = readFileSync(MIGRATION_UP, "utf8");
    const body = sql.slice(sql.indexOf("create or replace function public.load_foundation_job_ledger_rows"), sql.indexOf("-- ---- write: one call"));
    expect(sql).not.toMatch(/function public\.load_foundation_job_ledger\(/);
    // every table read in the load function sits under a predicate on the request
    for (const table of ["foundation_job_approvals a", "foundation_job_ledger_entries e", "foundation_job_client_keys k"]) {
      for (const read of body.split(`from public.${table}`).slice(1)) expect(read.slice(0, 400), table).toMatch(/\b(where|on)\b/);
    }
    // the planner can use a unique index for `= any(<uncorrelated array>)`; `in (select <set-returning function>)` made it hash-join and scan the table
    expect(body).not.toMatch(/\bin\s*\(\s*select\s+jsonb_array_elements_text/);
    // the key lists come from the request and nowhere else: five kinds, each read once; every probe is `= any(<those lists>)` (intents twice: by key, and by job minus those by key)
    expect(body.match(/jsonb_array_elements_text\(coalesce\(p_request -> '(approvals|intents|jobs|clientKeys|pinPrincipals)'/g)).toHaveLength(5);
    expect(body.match(/= any\((a_keys|i_keys|j_ids|k_keys|p_prin|l_keys)\)/g)).toHaveLength(7);
    // and a table is only queried when its list is not empty
    expect(body.match(/if cardinality\(\w+\)( \+ cardinality\(\w+\))? > 0 then/g)).toHaveLength(5);
  });
});

const HEX = (c: string, n = 64) => c.repeat(n);
const BAD_DIGESTS = [
  `sha256:${HEX("a", 63)}`, `sha256:${HEX("a", 65)}`, `sha256:${HEX("A")}`, HEX("a"), `sha256:${HEX("a", 63)}g`, `sha256:${HEX("a")}\n`, `xsha256:${HEX("a")}`, "sha256:", "", `sha256:${HEX("a", 63)}.`,
];

describe("every digest column holds the sha256 shape (not only the ones a test happened to name)", () => {
  const DIGEST_COLUMNS = [
    ["foundation_job_approvals", "binding_digest"], ["foundation_job_approvals", "consumed_by"], ["foundation_job_approvals", "token_hash"],
    ["foundation_job_intents", "logical_key"], ["foundation_job_intents", "request_digest"], ["foundation_job_intents", "candidate_digest"],
    ["foundation_job_client_keys", "scoped_key"], ["foundation_job_client_keys", "request_digest"], ["foundation_job_tombstones", "ref_hash"],
  ] as const;

  it("the catalog carries a hex-64 check on each of them", async () => {
    for (const [tableName, column] of DIGEST_COLUMNS) {
      const checks = (await rows(`select pg_get_constraintdef(c.oid) as def from pg_constraint c join pg_attribute a on a.attrelid = c.conrelid and a.attnum = any (c.conkey)
        where c.contype = 'c' and c.conrelid = 'public.${tableName}'::regclass and a.attname = '${column}'`)).map((r) => String(r.def));
      expect(checks.some((def) => /\{64\}/.test(def) && /a-f0-9/.test(def)), `${tableName}.${column}: ${checks.join(" | ")}`).toBe(true);
    }
  });

  it("request_digest and binding_digest refuse every near-miss at the database", async () => {
    const { w } = await oneJob();
    const approval = (await rows("select * from public.foundation_job_approvals"))[0]!;
    for (const bad of BAD_DIGESTS) {
      await expect(db.query(`insert into public.foundation_job_approvals (token_hash, approval_id, workspace_key, actor, binding, binding_digest)
        values ('${HEX("5")}', 'apid_badbinding', 'pilot-alpha', '${ACTOR}', $1::jsonb, $2)`, [JSON.stringify(approval.binding), bad]), `binding_digest ${JSON.stringify(bad)}`).rejects.toMatchObject({ code: "23514" });
    }
    await db.query(`insert into public.foundation_job_approvals (token_hash, approval_id, workspace_key, actor, binding, binding_digest)
      values ('${HEX("6")}', 'apid_goodbinding', 'pilot-alpha', '${ACTOR}', $1::jsonb, $2)`, [JSON.stringify(approval.binding), `sha256:${HEX("c")}`]);
    const intent = (await rows("select * from public.foundation_job_intents"))[0]!;
    for (const bad of BAD_DIGESTS) {
      const logical = (await db.query<{ k: string }>("select public.foundation_job_logical_key($1, 'create_job_from_approved_plan', $2) as k", [ACTOR, bad])).rows[0]!.k;
      await expect(db.query(`insert into public.foundation_job_intents (logical_key, principal, request_digest, approval_token_hash, binding, workspace_key, document_ids, accepted_units, cap_units, authorization_revision, connector_viewer_enabled)
        values ($1, $2, $3, '${HEX("6")}', $4::jsonb, $5, $6::text[], $7, $8, 3, false)`,
      [logical, ACTOR, bad, JSON.stringify(intent.binding), intent.workspace_key, intent.document_ids, intent.accepted_units, intent.cap_units]), `request_digest ${JSON.stringify(bad)}`).rejects.toMatchObject({ code: "23514" });
    }
    expect(w.token).toBeTruthy();
  });

  it("every other digest column refuses the near-misses too", async () => {
    await oneJob();
    const key = (await rows("select scoped_key from public.foundation_job_client_keys"))[0]!.scoped_key as string;
    for (const bad of BAD_DIGESTS) {
      await expect(db.query("update public.foundation_job_intents set candidate_digest = $1", [bad]), `candidate ${JSON.stringify(bad)}`).rejects.toMatchObject({ code: "23514" });
      await expect(db.query("insert into public.foundation_job_client_keys (scoped_key, principal, request_digest) values ($1, 'p', $2)", [bad, `sha256:${HEX("b")}`])).rejects.toMatchObject({ code: "23514" });
      await expect(db.query("insert into public.foundation_job_client_keys (scoped_key, principal, request_digest) values ($1, 'p', $2)", [`sha256:${HEX("d")}`, bad])).rejects.toMatchObject({ code: "23514" });
      await expect(db.query("select public.record_foundation_job_tombstone('token_jti', $1, null, 'TOKEN_REVOKED')", [bad])).rejects.toMatchObject({ code: "23514" });
    }
    expect(key).toMatch(/^sha256:/);
  });
});

describe("what an intent points at never changes", () => {
  it("the approval link of an intent cannot be re-pointed, and neither can an approval's consumer", async () => {
    await oneJob();
    const approval = (await rows("select * from public.foundation_job_approvals"))[0]!;
    await db.query(`insert into public.foundation_job_approvals (token_hash, approval_id, workspace_key, actor, binding, binding_digest)
      values ('${HEX("7")}', 'apid_second7777', 'pilot-alpha', '${ACTOR}', $1::jsonb, 'sha256:${HEX("c")}')`, [JSON.stringify(approval.binding)]);
    await refuses(`update public.foundation_job_intents set approval_token_hash = '${HEX("7")}'`, "JOB_INTENT_IMMUTABLE");
    await refuses(`update public.foundation_job_intents set approval_token_hash = '${HEX("8")}'`, "JOB_INTENT_IMMUTABLE"); // not even to something that does not exist
    await refuses(`update public.foundation_job_approvals set consumed_by = null`, "JOB_APPROVAL_ALREADY_CONSUMED");
    await refuses(`update public.foundation_job_approvals set token_hash = '${HEX("9")}' where token_hash = '${HEX("7")}'`, "JOB_APPROVAL_IMMUTABLE");
    expect((await rows("select approval_token_hash from public.foundation_job_intents"))[0]!.approval_token_hash).toBe(approval.token_hash);
  });
});

describe("each tenant defence works ALONE (the others are switched off in a scratch database)", () => {
  const BOB = "22222222-2222-4222-8222-222222222222";
  async function scratch() {
    const other = await openDb();
    await applyUp(other);
    const w = await makeWorld(await sqlWorldLedger(other));
    await createJobAuthority({ ledger: createSqlLedger(pgliteRpc(other)), store: w.store.port(new Crasher()), authority: w.authority.port(new Crasher()), now: () => w.clock.nowMs }).createJobFromApprovedPlan(w.request());
    // a second approval of Alice's, still issued, that the forged rows try to use
    const a = (await other.query<Record<string, unknown>>("select * from public.foundation_job_approvals")).rows[0]!;
    await other.query(`insert into public.foundation_job_approvals (token_hash, approval_id, workspace_key, actor, binding, binding_digest)
      values ('${HEX("4")}', 'apid_forgery4444', 'pilot-alpha', '${ACTOR}', $1::jsonb, 'sha256:${HEX("c")}')`, [JSON.stringify(a.binding)]);
    const i = (await other.query<Record<string, unknown>>("select * from public.foundation_job_intents")).rows[0]!;
    const digest = `sha256:${HEX("e")}`;
    const key = (principal: string) => other.query<{ k: string }>("select public.foundation_job_logical_key($1, 'create_job_from_approved_plan', $2) as k", [principal, digest]).then((r) => r.rows[0]!.k);
    const forge = async (principal: string, workspace = "pilot-alpha") => other.query(`insert into public.foundation_job_intents (logical_key, principal, request_digest, approval_token_hash, binding, workspace_key, document_ids, accepted_units, cap_units, authorization_revision, connector_viewer_enabled)
      values ($1, $2, $3, '${HEX("4")}', $4::jsonb, $5, $6::text[], $7, $8, 3, false)`, [await key(principal), principal, digest, JSON.stringify(i.binding), workspace, i.document_ids, i.accepted_units, i.cap_units]);
    return { other, forge, key };
  }

  it("the intent-insert guard alone refuses another principal's or workspace's use of an approval", async () => {
    const { other, forge } = await scratch();
    try {
      await other.exec("alter table public.foundation_job_intents drop constraint foundation_job_intents_binding_matches");
      await expect(forge(BOB)).rejects.toMatchObject({ message: expect.stringContaining("JOB_INTENT_APPROVAL_MISMATCH") });
      await expect(forge(ACTOR, "pilot-beta")).rejects.toMatchObject({ message: expect.stringContaining("JOB_INTENT_APPROVAL_MISMATCH") });
    } finally { await other.close(); }
  });

  it("the intent binding check alone refuses it too", async () => {
    const { other, forge } = await scratch();
    try {
      await other.exec("alter table public.foundation_job_intents disable trigger foundation_job_intents_guard");
      await expect(forge(BOB)).rejects.toMatchObject({ code: "23514", message: expect.stringContaining("foundation_job_intents_binding_matches") });
      await expect(forge(ACTOR, "pilot-beta")).rejects.toMatchObject({ code: "23514", message: expect.stringContaining("foundation_job_intents_binding_matches") });
    } finally { await other.close(); }
  });

  it("the approval consume guard alone refuses to spend an approval for another person's or workspace's job", async () => {
    const { other, forge, key } = await scratch();
    try {
      await other.exec("alter table public.foundation_job_intents disable trigger foundation_job_intents_guard; alter table public.foundation_job_intents drop constraint foundation_job_intents_binding_matches");
      await forge(BOB);
      await expect(other.query("update public.foundation_job_approvals set state = 'consumed', consumed_by = $1 where token_hash = $2", [await key(BOB), HEX("4")]))
        .rejects.toMatchObject({ message: expect.stringContaining("JOB_APPROVAL_CONSUMER_MISMATCH") });
    } finally { await other.close(); }
  });

  it("the approval binding check alone refuses an approval whose actor or workspace disagrees with its own binding", async () => {
    const { other } = await scratch();
    try {
      const a = (await other.query<Record<string, unknown>>("select * from public.foundation_job_approvals limit 1")).rows[0]!;
      for (const [workspace, actor] of [["pilot-beta", ACTOR], ["pilot-alpha", BOB]] as const) {
        await expect(other.query(`insert into public.foundation_job_approvals (token_hash, approval_id, workspace_key, actor, binding, binding_digest)
          values ('${HEX("3")}', 'apid_mismatch333', $1, $2, $3::jsonb, 'sha256:${HEX("c")}')`, [workspace, actor, JSON.stringify(a.binding)])).rejects.toMatchObject({ code: "23514" });
      }
    } finally { await other.close(); }
  });
});

describe("client key pins: tied is maintained by the database", () => {
  it("a pin made before its job is tied when the job appears; a pin made after is born tied; an untied pin is the only kind that can go", async () => {
    const w = await makeWorld(await sqlWorldLedger(db));
    const key = (suffix: string) => `sha256:${HEX(suffix)}`;
    const before = key("1");
    await db.query("insert into public.foundation_job_client_keys (scoped_key, principal, request_digest) values ($1, $2, $3)", [before, ACTOR, key("2")]);
    expect((await rows(`select tied from public.foundation_job_client_keys where scoped_key = '${before}'`))[0]!.tied).toBe(false);
    const c = createJobAuthority({ ledger: crashingLedger(createSqlLedger(pgliteRpc(db)), new Crasher()), store: w.store.port(new Crasher()), authority: w.authority.port(new Crasher()), now: () => w.clock.nowMs });
    await c.createJobFromApprovedPlan(w.request());
    const requestDigest = (await rows("select request_digest from public.foundation_job_intents"))[0]!.request_digest as string;
    expect((await rows("select tied from public.foundation_job_client_keys where scoped_key <> $1".replace("$1", `'${before}'`)))[0]!.tied).toBe(true); // the creation's own pin
    await db.query("insert into public.foundation_job_client_keys (scoped_key, principal, request_digest) values ($1, $2, $3)", [key("3"), ACTOR, requestDigest]);
    expect((await rows(`select tied from public.foundation_job_client_keys where scoped_key = '${key("3")}'`))[0]!.tied).toBe(true);
    await db.query("update public.foundation_job_client_keys set tied = true where scoped_key = $1", [before]);
    await refuses(`update public.foundation_job_client_keys set tied = false where scoped_key = '${before}'`, "JOB_CLIENT_KEY_PIN_FIXED");
    await refuses(`delete from public.foundation_job_client_keys where scoped_key = '${key("3")}'`, "JOB_CLIENT_KEY_TIED_TO_JOB");
    await db.query("insert into public.foundation_job_client_keys (scoped_key, principal, request_digest) values ($1, $2, $3)", [key("4"), ACTOR, key("5")]);
    await db.query(`delete from public.foundation_job_client_keys where scoped_key = '${key("4")}'`);
  });
});

describe("hosted-Supabase style defaults do not leak into the ledger", () => {
  it("with default privileges that grant everything to service_role (as hosted Supabase does), the tables stay closed and only the five functions open", async () => {
    const hosted = await openDb();
    try {
      await hosted.exec(`alter default privileges in schema public grant all on tables to service_role, anon, authenticated;
        alter default privileges in schema public grant all on functions to service_role, anon, authenticated;`);
      await applyUp(hosted);
      const grants = (await hosted.query(`select grantee, table_name, privilege_type from information_schema.role_table_grants
        where table_name like 'foundation_job_%' and grantee in ('anon', 'authenticated', 'service_role', 'PUBLIC')`)).rows;
      expect(grants).toEqual([]);
      const open = (await hosted.query<{ proname: string; role: string }>(`select p.proname, r.rolname as role from pg_proc p cross join pg_roles r
        where p.pronamespace = 'public'::regnamespace and p.proname like '%foundation_job%' and r.rolname in ('anon', 'authenticated', 'service_role')
          and has_function_privilege(r.oid, p.oid, 'execute') order by 1, 2`)).rows;
      expect(open.map((r) => `${r.proname}:${r.role}`)).toEqual([
        "apply_foundation_job_ledger:service_role", "foundation_job_tombstoned:service_role", "list_foundation_job_open_intent_keys:service_role", "load_foundation_job_ledger_rows:service_role", "record_foundation_job_tombstone:service_role",
      ]);
    } finally { await hosted.close(); }
  });

  it("every function pins an empty search_path", async () => {
    const fns = await rows(`select proname, proconfig::text as cfg from pg_proc where pronamespace = 'public'::regnamespace and proname like '%foundation_job%'`);
    expect(fns.length).toBe(14);
    for (const f of fns) expect(String(f.cfg).split(String.fromCharCode(92)).join(""), String(f.proname)).toContain('search_path=""');
  });
});

describe("migration: up, down, up; re-application", () => {
  it("applying the migration twice changes nothing and loses no row", async () => {
    const { c, jobId } = await oneJob({ quote: 30, cap: 35 });
    await c.beginUnit({ jobId, unitId: "u0", maxUnits: 5 });
    const before = await fingerprint(db);
    const data = JSON.stringify(await sqlSnapshot(db));
    await applyUp(db);
    await applyUp(db);
    expect(await fingerprint(db)).toBe(before);
    expect(JSON.stringify(await sqlSnapshot(db))).toBe(data);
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

describe("R2-N1: the database refuses a new unit once the job stopped", () => {
  const open = (max: number) => ({ maxUnits: max, actualUnits: null, outcome: "open" });
  const setUnits = (units: unknown) => db.query("update public.foundation_job_intents set units = $1::jsonb", [JSON.stringify(units)]);
  const STOPS: Array<[string, string]> = [
    ["cancel requested", "cancel_requested = true"],
    ["held", "held_code = 'COST_CAP_EXCEEDED'"],
    ["failed", "fail_code = 'COMPILE_JOB_DUPLICATE_SCOPE'"],
    ["settled", `settlement = '{"acceptedUnits":40,"incurredUnits":0,"releasedUnits":40,"overageUnits":0}'::jsonb`],
    ["candidate recorded", `candidate_digest = 'sha256:${"c".repeat(64)}'`],
  ];

  it.each(STOPS)("%s: a unit that was not there before cannot be added; the open unit that was there can still close", async (label, set) => {
    await oneJob({ quote: 40, cap: 60 });
    const candidate = label === "candidate recorded"; // a candidate is only recorded once no unit is open
    await setUnits({ u0: open(10) });
    if (candidate) await setUnits({ u0: { maxUnits: 10, actualUnits: 10, outcome: "accepted", code: "OK" } });
    await db.query(`update public.foundation_job_intents set ${set}`);
    const u0 = candidate ? '{"maxUnits":10,"actualUnits":10,"outcome":"accepted","code":"OK"}' : '{"maxUnits":10,"actualUnits":null,"outcome":"open"}';
    await refuses(`update public.foundation_job_intents set units = '{"u0":${u0},"u1":{"maxUnits":10,"actualUnits":null,"outcome":"open"}}'::jsonb`, "JOB_UNIT_AFTER_STOP");
    if (!candidate) await setUnits({ u0: { maxUnits: 10, actualUnits: 10, outcome: "discarded_held", code: "JOB_NOT_RUNNING" } }); // work already in flight may still finish
    expect(Object.keys((await rows("select units from public.foundation_job_intents"))[0]!.units as object)).toEqual(["u0"]);
  });

  it("a job that has not stopped still takes new units (the rule is not a blanket refusal)", async () => {
    await oneJob({ quote: 40, cap: 60 });
    await setUnits({ u0: open(10) });
    await setUnits({ u0: open(10), u1: open(10) });
    expect(Object.keys((await rows("select units from public.foundation_job_intents"))[0]!.units as object)).toEqual(["u0", "u1"]);
  });
});

describe("R2-N2: a poisoned pin is healed by the eviction instead of raising", () => {
  const D = (n: string) => `sha256:${n.repeat(64)}`;
  it("an untied pin whose job exists is tied (and kept) when the eviction touches it; a tied pin is still refused when deleted by hand", async () => {
    await oneJob();
    const digest = (await rows("select request_digest from public.foundation_job_intents"))[0]!.request_digest as string;
    await db.exec("alter table public.foundation_job_client_keys disable trigger user");
    await db.query("insert into public.foundation_job_client_keys (scoped_key, principal, request_digest, tied) values ($1, $2, $3, false)", [D("5"), ACTOR, digest]);
    await db.exec("alter table public.foundation_job_client_keys enable trigger user");
    await db.query(`delete from public.foundation_job_client_keys where scoped_key = '${D("5")}' and not tied`); // what the apply function does: no error
    expect(await rows(`select tied from public.foundation_job_client_keys where scoped_key = '${D("5")}'`)).toEqual([{ tied: true }]); // healed, not deleted
    await refuses(`delete from public.foundation_job_client_keys where scoped_key = '${D("5")}'`, "JOB_CLIENT_KEY_TIED_TO_JOB");
  });

  it("the load function does not offer a pin whose job exists for eviction", async () => {
    await oneJob();
    const digest = (await rows("select request_digest from public.foundation_job_intents"))[0]!.request_digest as string;
    await db.exec("alter table public.foundation_job_client_keys disable trigger user");
    await db.query("insert into public.foundation_job_client_keys (scoped_key, principal, request_digest, tied) values ($1, $2, $3, false)", [D("5"), ACTOR, digest]);
    await db.exec("alter table public.foundation_job_client_keys enable trigger user");
    const out = (await db.query<{ r: { untiedPins: unknown[] } }>("select public.load_foundation_job_ledger_rows($1::jsonb) as r", [JSON.stringify({ pinPrincipals: [ACTOR] })])).rows[0]!.r;
    expect(out.untiedPins).toEqual([]);
  });
});

describe("W35-08 N1 semantics at the database: no exposure, no hold, no candidate after the job stopped or settled", () => {
  const open = (max: number) => ({ maxUnits: max, actualUnits: null, outcome: "open" });
  const setUnits = (units: unknown) => db.query("update public.foundation_job_intents set units = $1::jsonb", [JSON.stringify(units)]);
  const SETTLED = `settlement = '{"acceptedUnits":40,"incurredUnits":0,"releasedUnits":40,"overageUnits":0}'::jsonb`;
  const STOPS: Array<[string, string]> = [
    ["cancel requested", "cancel_requested = true"], ["held", "held_code = 'COST_CAP_EXCEEDED'"], ["failed", "fail_code = 'COMPILE_JOB_DUPLICATE_SCOPE'"],
    ["candidate recorded", `candidate_digest = 'sha256:${"c".repeat(64)}'`], ["settled", SETTLED],
  ];
  /** An intent that has not reserved yet (step begun), made the way the creation writes it. */
  const MK = `create or replace function pg_temp.mk() returns text language plpgsql as $f$
    declare lk text; rd text := 'sha256:' || repeat('d', 64); b jsonb; tok text := repeat('e', 64); begin
      b := jsonb_build_object('schema', 'tavonel.v35.job_approval.v1', 'workspaceKey', 'pilot-alpha', 'actor', 'actor-9', 'quotedUnits', 40, 'costCapUnits', 60);
      insert into public.foundation_job_approvals (token_hash, approval_id, workspace_key, actor, binding, binding_digest) values (tok, 'apid_0000000009', 'pilot-alpha', 'actor-9', b, 'sha256:' || repeat('f', 64));
      lk := public.foundation_job_logical_key('actor-9', 'create_job_from_approved_plan', rd);
      insert into public.foundation_job_intents (logical_key, principal, request_digest, approval_token_hash, binding, workspace_key, document_ids, accepted_units, cap_units, authorization_revision, connector_viewer_enabled)
        values (lk, 'actor-9', rd, tok, b, 'pilot-alpha', array['00000000-0000-4000-8000-000000000001'], 40, 60, 3, false);
      update public.foundation_job_approvals set state = 'consumed', consumed_by = lk where token_hash = tok;
      return lk; end $f$;`;

  it.each(STOPS)("reserve after the job stopped (%s) is refused; a running job reserves", async (_label, set) => {
    await db.exec(MK);
    const lk = (await rows("select pg_temp.mk() as k"))[0]!.k as string;
    await db.query(`update public.foundation_job_intents set ${set}`);
    await refuses(`insert into public.foundation_job_ledger_entries (logical_key, kind, units, ref) values ('${lk}', 'reserve', 40, 'accept:x')`, "JOB_LEDGER_RESERVE_AFTER_STOP");
  });

  it("a running job takes its reserve", async () => {
    await db.exec(MK);
    const lk = (await rows("select pg_temp.mk() as k"))[0]!.k as string;
    await db.query(`insert into public.foundation_job_ledger_entries (logical_key, kind, units, ref) values ('${lk}', 'reserve', 40, 'accept:x')`);
  });

  it("an incur after the settlement is refused (its unit closed, but the job had already been settled)", async () => {
    await oneJob({ quote: 40, cap: 60 });
    const key = (await rows("select logical_key from public.foundation_job_intents"))[0]!.logical_key as string;
    await setUnits({ u0: open(10), u1: open(10) });
    await setUnits({ u0: { maxUnits: 10, actualUnits: 10, outcome: "accepted", code: "OK" }, u1: open(10) });
    await db.query(`update public.foundation_job_intents set ${SETTLED}`);
    await refuses(`insert into public.foundation_job_ledger_entries (logical_key, kind, units, ref) values ('${key}', 'incur', 10, 'unit:u0')`, "JOB_LEDGER_INCUR_AFTER_SETTLEMENT");
  });

  it.each(STOPS.filter(([l]) => ["cancel requested", "held", "failed"].includes(l)))("a candidate cannot be recorded on a job that is %s", async (_label, set) => {
    await oneJob({ quote: 40, cap: 60 });
    await db.query(`update public.foundation_job_intents set ${set}`);
    await refuses(`update public.foundation_job_intents set candidate_digest = 'sha256:${"c".repeat(64)}'`, "JOB_CANDIDATE_AFTER_STOP");
  });

  it("a candidate cannot be recorded while a unit is open; once the units are closed it can", async () => {
    await oneJob({ quote: 40, cap: 60 });
    await setUnits({ u0: open(10) });
    await refuses(`update public.foundation_job_intents set candidate_digest = 'sha256:${"c".repeat(64)}'`, "JOB_CANDIDATE_UNITS_OPEN");
    await setUnits({ u0: { maxUnits: 10, actualUnits: 10, outcome: "accepted", code: "OK" } });
    await db.query(`update public.foundation_job_intents set candidate_digest = 'sha256:${"c".repeat(64)}'`);
  });

  it.each(STOPS.filter(([l]) => ["cancel requested", "failed", "candidate recorded", "settled"].includes(l)))("a hold cannot be put on a job that is %s (a late revoke is not a hold on a delivered or stopped job)", async (_label, set) => {
    await oneJob({ quote: 40, cap: 60 });
    await db.query(`update public.foundation_job_intents set ${set}`);
    await refuses(`update public.foundation_job_intents set held_code = 'COMPILE_SOURCE_AUTHORITY_REVOKED'`, "JOB_HOLD_AFTER_STOP");
  });

  it("the settlement carries the ledger length at the time it was written (atSeq), set by the database, not by the caller", async () => {
    await oneJob({ quote: 40, cap: 60 });
    const maxSeq = Number((await rows("select max(seq) as m from public.foundation_job_ledger_entries"))[0]!.m);
    await db.query(`update public.foundation_job_intents set settlement = '{"acceptedUnits":40,"incurredUnits":0,"releasedUnits":40,"overageUnits":0,"atSeq":77}'::jsonb`);
    expect((await rows("select settlement from public.foundation_job_intents"))[0]!.settlement).toMatchObject({ atSeq: maxSeq });
    await refuses(`update public.foundation_job_intents set settlement = '{"acceptedUnits":40,"incurredUnits":0,"releasedUnits":40,"overageUnits":0,"atSeq":99}'::jsonb`, "JOB_INTENT_SETTLEMENT_FIXED");
  });
});

describe("W35-08 a50898c9: the money tables physically refuse a binding that is not a compile approval's", () => {
  const JOB_SCHEMA = "tavonel.v35.job_approval.v1";
  const OP_SCHEMA = "tavonel.v35.operation_approval.v1";
  const binding = (schema: string | null | number, extra = "") => {
    const parts = [`"workspaceKey":"pilot-alpha"`, `"actor":"actor-9"`, `"quotedUnits":40`, `"costCapUnits":60`];
    if (schema !== null) parts.unshift(`"schema":${JSON.stringify(schema)}`);
    return `'{${parts.join(",")}${extra}}'::jsonb`;
  };
  const insertApproval = (n: number, b: string) => `insert into public.foundation_job_approvals (token_hash, approval_id, workspace_key, actor, binding, binding_digest)
    values (repeat('a', 63) || '${n}', 'apid_00000000${n}0', 'pilot-alpha', 'actor-9', ${b}, 'sha256:' || repeat('f', 64))`;

  it("a compile binding is accepted; a transfer (operation) binding, a binding without a schema, a null schema and a non-string schema are refused by the CHECK", async () => {
    await db.exec(insertApproval(1, binding(JOB_SCHEMA)));
    await refuses(insertApproval(2, binding(OP_SCHEMA)), "foundation_job_approvals_schema_chk");
    await refuses(insertApproval(3, binding(null)), "foundation_job_approvals_schema_chk"); // the NULL hole: "null = 'x'" is not false, so a bare CHECK would let it through
    await refuses(insertApproval(4, binding(null, ',"schema":null')), "foundation_job_approvals_schema_chk");
    await refuses(insertApproval(5, binding(7)), "foundation_job_approvals_schema_chk");
    await refuses(insertApproval(6, binding(JOB_SCHEMA.toUpperCase())), "foundation_job_approvals_schema_chk");
    expect(await rows("select token_hash from public.foundation_job_approvals")).toHaveLength(1);
  });

  it("the intent's own binding is checked too (guard triggers off, so only the CHECK speaks)", async () => {
    await db.exec(insertApproval(1, binding(JOB_SCHEMA)));
    await db.exec("alter table public.foundation_job_intents disable trigger user");
    const intent = (b: string, n: number) => `insert into public.foundation_job_intents (logical_key, principal, request_digest, approval_token_hash, binding, workspace_key, document_ids, accepted_units, cap_units, authorization_revision, connector_viewer_enabled)
      values (public.foundation_job_logical_key('actor-9', 'create_job_from_approved_plan', 'sha256:' || repeat('${n}', 64)), 'actor-9', 'sha256:' || repeat('${n}', 64), repeat('a', 63) || '1', ${b}, 'pilot-alpha', array['d1'], 40, 60, 3, false)`;
    try {
      await refuses(intent(binding(OP_SCHEMA), 1), "foundation_job_intents_binding_schema_chk");
      await refuses(intent(binding(null), 2), "foundation_job_intents_binding_schema_chk");
      await db.exec(intent(binding(JOB_SCHEMA), 3));
    } finally { await db.exec("alter table public.foundation_job_intents enable trigger user"); }
  });

  it("an existing approval cannot be relabelled to another schema (the binding is immutable, and the CHECK holds on update too)", async () => {
    await db.exec(insertApproval(1, binding(JOB_SCHEMA)));
    await refuses(`update public.foundation_job_approvals set binding = jsonb_set(binding, '{schema}', '"${OP_SCHEMA}"')`, "JOB_APPROVAL_IMMUTABLE");
    expect((await rows("select binding ->> 'schema' as s from public.foundation_job_approvals"))[0]!.s).toBe(JOB_SCHEMA);
  });

  it("re-application: idempotent when the rows are clean; REFUSED, with nothing changed, when a row already violates (the safe handling of existing data)", async () => {
    const other = await openDb();
    try {
      await applyUp(other);
      await applyUp(other); // twice: still one constraint of each name
      expect((await other.query("select conname from pg_constraint where conname in ('foundation_job_approvals_schema_chk', 'foundation_job_intents_binding_schema_chk')")).rows).toHaveLength(2);
      // a database that had the earlier migration (no CHECK) and a stray row of another schema
      await other.exec("alter table public.foundation_job_approvals drop constraint foundation_job_approvals_schema_chk; alter table public.foundation_job_intents drop constraint foundation_job_intents_binding_schema_chk");
      await other.exec(insertApproval(7, binding(OP_SCHEMA)));
      await expect(applyUp(other)).rejects.toMatchObject({ message: expect.stringContaining("job_ledger_binding_schema_violations_exist") });
      expect((await other.query("select conname from pg_constraint where conname in ('foundation_job_approvals_schema_chk', 'foundation_job_intents_binding_schema_chk')")).rows).toHaveLength(0);
      expect((await other.query("select 1 from public.foundation_job_approvals")).rows).toHaveLength(1); // the row is still there, untouched
      await resetLedger(other); // the operator's decision (the ledger is append-only: only a truncate removes rows)
      await applyUp(other);
      expect((await other.query("select conname from pg_constraint where conname in ('foundation_job_approvals_schema_chk', 'foundation_job_intents_binding_schema_chk')")).rows).toHaveLength(2);
    } finally { await other.close(); }
  });

  it("the controller never writes anything but its own schema: a real job's approval and intent both carry the compile schema", async () => {
    await oneJob();
    expect((await rows("select distinct binding ->> 'schema' as s from public.foundation_job_approvals")).map((r) => r.s)).toEqual([JOB_SCHEMA]);
    expect((await rows("select distinct binding ->> 'schema' as s from public.foundation_job_intents")).map((r) => r.s)).toEqual([JOB_SCHEMA]);
  });
});

describe("the open-intent list (W35-08c A2) at the database", () => {
  it("is served by partial indexes over the UNSETTLED rows only, in the C collation, and is a read-only (stable) security-definer function", async () => {
    const idx = await rows("select indexname, indexdef from pg_indexes where tablename = 'foundation_job_intents' and (indexname like '%_open_%' escape '' or indexname like '%actionable%') order by 1");
    expect(idx.map((r) => r.indexname)).toEqual(["foundation_job_intents_actionable_idx", "foundation_job_intents_open_idx", "foundation_job_intents_open_ws_idx"]);
    for (const r of idx) { expect(String(r.indexdef), String(r.indexname)).toContain("settlement IS NULL"); expect(String(r.indexdef)).toContain('COLLATE "C"'); }
    const fn = (await rows("select provolatile, prosecdef from pg_proc where proname = 'list_foundation_job_open_intent_keys'"))[0]!;
    expect(fn).toEqual({ provolatile: "s", prosecdef: true });
  });

  it("answers a page of keys (never raises on malformed input) and changes nothing", async () => {
    await oneJob();
    const before = JSON.stringify(await rows("select * from public.foundation_job_intents"));
    const ask = async (request: unknown) => (await db.query<{ r: { keys: string[]; next: string | null } }>("select public.list_foundation_job_open_intent_keys($1::jsonb) as r", [JSON.stringify(request)])).rows[0]!.r;
    expect((await ask({})).keys).toHaveLength(1);
    expect((await ask(null)).keys).toHaveLength(1);
    expect((await ask("x")).keys).toHaveLength(1);
    expect((await ask({ limit: "5", after: 7, workspaceKey: 3, actionableFirst: "yes" })).keys).toHaveLength(1);
    expect((await ask({ limit: 0 })).keys).toHaveLength(1);
    expect((await ask({ limit: 1e12 })).keys).toHaveLength(1);
    expect((await ask({ workspaceKey: "no-such-workspace" })).keys).toEqual([]);
    expect(JSON.stringify(await rows("select * from public.foundation_job_intents"))).toBe(before);
  });

  it("a settled intent is never listed", async () => {
    const { w, jobId } = await oneJob();
    const ask = async (request: unknown) => (await db.query<{ r: { keys: string[] } }>("select public.list_foundation_job_open_intent_keys($1::jsonb) as r", [JSON.stringify(request)])).rows[0]!.r.keys;
    expect(await ask({})).toHaveLength(1);
    w.store.forceCancel(jobId);
    const c = createJobAuthority({ ledger: createSqlLedger(pgliteRpc(db)), store: w.store.port(new Crasher()), authority: w.authority.port(new Crasher()), now: () => w.clock.nowMs });
    await c.readJobStatus({ principal: ACTOR, jobId });
    expect((await rows("select settlement from public.foundation_job_intents"))[0]!.settlement).not.toBeNull();
    expect(await ask({})).toEqual([]);
    expect(await ask({ actionableFirst: true })).toEqual([]);
  });
});

