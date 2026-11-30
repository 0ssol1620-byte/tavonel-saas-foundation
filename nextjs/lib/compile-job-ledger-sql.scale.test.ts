import { writeFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { bindApproval, issueApproval } from "./compile-job-approval";
import { type CreateJobRequest, createJobAuthority, storeApproval } from "./compile-job-v35";
import { type LedgerRpc, createSqlLedger } from "./compile-job-ledger-sql";
import { type PsqlSession, openScratchDatabase } from "./compile-job-ledger-sql-psql";
import { ACTOR, Crasher, FakeAuthority, FakeStore, ROLES_SQL, WS, applyUp, doc, openDb, seedJobId, seedJobs, sqlRpc, syntheticStore, type Sql } from "./compile-job-ledger-sql-testkit";
import { createHash } from "node:crypto";

/*
  OPTIONAL measurement (W35-08b, F2): status polls and creates at N existing jobs of ONE person, through the unchanged controller and the
  SQL port, on PGlite and on a throwaway local PostgreSQL. Off unless V35_SCALE is set:

    V35_SCALE=pglite  V35_SCALE_SIZES=10000,100000                 V35_SCALE_OUT=<file.jsonl>  npx vitest run lib/compile-job-ledger-sql.scale.test.ts
    V35_SCALE=realpg  V35_SCALE_SIZES=10000,100000,1000000  V35_LOCAL_PG_URL=<throwaway url>   ...

  The fake store answers instantly, so the numbers are the LEDGER's cost (SQL + the adapter), not the document store's. The rows are seeded
  with plain INSERT ... SELECT with the user triggers off (the constraints, checks and foreign keys stay on); a seeded job is `queued`,
  its approval `consumed`, with one reserve entry and one pin, like a real created job. Numbers are wall-clock per controller call on this
  machine, not a capacity promise.
*/

vi.setConfig({ testTimeout: 3_600_000, hookTimeout: 3_600_000 });

const MODE = process.env.V35_SCALE ?? "";
const SIZES = (process.env.V35_SCALE_SIZES ?? "10000").split(",").map((v) => Number(v.trim())).filter((n) => n > 0);
const OUT = process.env.V35_SCALE_OUT;
const STATUS_SAMPLES = Number(process.env.V35_SCALE_STATUS_SAMPLES ?? 200);
const CREATE_SAMPLES = Number(process.env.V35_SCALE_CREATE_SAMPLES ?? 60);

const pct = (xs: number[], p: number) => { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]!; };
const summarize = (xs: number[]) => ({ n: xs.length, p50_ms: +pct(xs, 50).toFixed(2), p95_ms: +pct(xs, 95).toFixed(2), max_ms: +Math.max(...xs).toFixed(2) });

async function measure(label: string, n: number, admin: Sql, caller: Sql) {
  const fake = new FakeStore();
  const crasher = new Crasher();
  const base = fake.port(crasher);
  const store = syntheticStore(fake, base);
  const authority = new FakeAuthority();
  const counts = { loads: 0, applies: 0, rowsLoaded: 0 };
  const inner = sqlRpc(caller);
  const rpc: LedgerRpc = {
    async load(r) { counts.loads += 1; const rows = await inner.load(r); counts.rowsLoaded += rows.approvals.length + rows.intents.length + rows.entries.length + rows.clientKeys.length + rows.untiedPins.length; return rows; },
    async apply(reads, diff) { counts.applies += 1; return inner.apply(reads, diff); },
  };
  const sqlLedger = createSqlLedger(rpc, { backoffMs: () => 0 });
  // V35_SCALE_TRACE=1: print, for the first create, the loads and applies each ledger transaction cost (the round trips a create is made of)
  const trace: string[] = [];
  const ledger: typeof sqlLedger = process.env.V35_SCALE_TRACE ? { transact: async (fn) => { const l = counts.loads, w = counts.applies; const out = await sqlLedger.transact(fn); trace.push(`${counts.loads - l}L ${counts.applies - w}A ${fn.toString().replace(/s+/g, " ").slice(0, 70)}`); return out; } } : sqlLedger;
  const controller = createJobAuthority({ ledger, store: store as never, authority: authority.port(crasher), now: () => 1_000_000 });

  // status polls of existing jobs, spread over the whole range
  const statusMs: number[] = [];
  let loadsBefore = counts.loads, rowsBefore = counts.rowsLoaded;
  for (let k = 0; k < STATUS_SAMPLES; k += 1) {
    const i = 1 + Math.floor(((k * 7919) % STATUS_SAMPLES) / STATUS_SAMPLES * n);
    const started = performance.now();
    const status = await controller.readJobStatus({ principal: ACTOR, jobId: seedJobId(i) });
    statusMs.push(performance.now() - started);
    expect(status.code, `status of job ${i}`).toBe("OK");
  }
  const statusCost = { loads_per_call: (counts.loads - loadsBefore) / STATUS_SAMPLES, rows_per_call: (counts.rowsLoaded - rowsBefore) / STATUS_SAMPLES };

  // creates of new jobs for the same person; each needs an approval, stored first (not timed)
  const createMs: number[] = [];
  loadsBefore = counts.loads; rowsBefore = counts.rowsLoaded;
  const appliesBefore = counts.applies;
  const seedLedger = createSqlLedger(sqlRpc(caller));
  let measuredLoads = 0, measuredRows = 0;
  for (let k = 0; k < CREATE_SAMPLES; k += 1) {
    const docs = [doc(100_000 + k)];
    const bound = bindApproval({ plan: { planDigest: `sha256:${"a".repeat(64)}`, quotedUnits: 40, destination: "world:cand-1", workspaceKey: WS, documentIds: docs, state: "AWAITING_APPROVAL" },
      session: { actorUserId: ACTOR, policyEpoch: 7, nowMs: 1_000_000 }, decision: { granted: true, costCapUnits: 60, ttlMs: 600_000 } });
    if (!bound.ok) throw new Error(bound.code);
    const issued = issueApproval(bound.binding, (size) => createHash("sha256").update(`scale:${label}:${n}:${k}`).digest().subarray(0, size));
    await storeApproval(seedLedger, issued.record);
    const before = { l: counts.loads, r: counts.rowsLoaded };
    const request: CreateJobRequest = { principal: ACTOR, clientKey: `scale-key-${String(k).padStart(10, "0")}`, approvalToken: issued.token, presented: bound.binding, documentIds: docs,
      acceptedUnits: 40, authorizationRevision: 3, connectorViewerEnabled: false };
    const started = performance.now();
    const envelope = await controller.createJobFromApprovedPlan(request);
    createMs.push(performance.now() - started);
    expect(envelope.code, `create ${k}`).toBe("OK");
    measuredLoads += counts.loads - before.l; measuredRows += counts.rowsLoaded - before.r;
  }
  void appliesBefore; void loadsBefore; void rowsBefore;
  const sizes = (await admin.query<{ intents: number; table_mb: number; total_mb: number }>(
    "select (select count(*) from public.foundation_job_intents)::int as intents, (pg_relation_size('public.foundation_job_intents') / 1048576.0)::numeric(10,1)::float8 as table_mb, (pg_total_relation_size('public.foundation_job_intents') / 1048576.0)::numeric(10,1)::float8 as total_mb")).rows[0]!;
  if (process.env.V35_SCALE_TRACE) console.log(JSON.stringify({ event: "w35-08b-scale-trace", transactions: trace.slice(-30) }));
  const result = { event: "w35-08b-scale", engine: label, jobs: n, status: { ...summarize(statusMs), ...statusCost }, create: { ...summarize(createMs), loads_per_call: measuredLoads / CREATE_SAMPLES, rows_per_call: measuredRows / CREATE_SAMPLES },
    intents_table: sizes };
  console.log(JSON.stringify(result));
  if (OUT) writeFileSync(OUT, `${JSON.stringify(result)}\n`, { flag: "a" });
  return result;
}

describe.skipIf(MODE !== "pglite")("scale on PGlite (V35_SCALE=pglite)", () => {
  for (const n of SIZES) {
    it(`${n} jobs of one person`, async () => {
      const db = await openDb();
      try {
        await applyUp(db);
        const started = performance.now();
        await seedJobs(db, n);
        console.log(JSON.stringify({ event: "w35-08b-scale-seeded", engine: "pglite", jobs: n, seconds: +((performance.now() - started) / 1000).toFixed(1) }));
        await measure("pglite", n, db, db);
      } finally { await db.close(); }
    });
  }
});

describe.skipIf(MODE !== "realpg" || !process.env.V35_LOCAL_PG_URL)("scale on a throwaway local PostgreSQL (V35_SCALE=realpg, V35_LOCAL_PG_URL)", () => {
  for (const n of SIZES) {
    it(`${n} jobs of one person`, async () => {
      const scratch = await openScratchDatabase(process.env.V35_LOCAL_PG_URL!);
      try {
        const admin = scratch.open();
        await admin.exec(ROLES_SQL);
        await applyUp(admin);
        const started = performance.now();
        await seedJobs(admin, n);
        console.log(JSON.stringify({ event: "w35-08b-scale-seeded", engine: "postgres-17", jobs: n, seconds: +((performance.now() - started) / 1000).toFixed(1) }));
        const caller: PsqlSession = scratch.open(["set role service_role"]);
        await measure("postgres-17", n, admin, caller);
      } finally { await scratch.drop(); }
    });
  }
});

describe("the scale harness itself (always on, tiny)", () => {
  it("seeds jobs the controller can read, with every guard and constraint intact", async () => {
    const db = await openDb();
    try {
      await applyUp(db);
      await seedJobs(db, 30);
      const row = (await db.query<{ i: number; a: number; e: number; k: number; tied: number; consumed: number }>(
        `select (select count(*) from public.foundation_job_intents)::int as i, (select count(*) from public.foundation_job_approvals)::int as a,
                (select count(*) from public.foundation_job_ledger_entries)::int as e, (select count(*) from public.foundation_job_client_keys)::int as k,
                (select count(*) from public.foundation_job_client_keys where tied)::int as tied, (select count(*) from public.foundation_job_approvals where state = 'consumed')::int as consumed`)).rows[0]!;
      expect(row).toEqual({ i: 30, a: 30, e: 30, k: 30, tied: 30, consumed: 30 });
    } finally { await db.close(); }
  });
});
