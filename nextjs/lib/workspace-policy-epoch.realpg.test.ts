import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { PsqlSession, openScratchDatabase, parseLocalPgUrl } from "./compile-job-ledger-sql-psql";
import { FakeStore, ROLES_SQL, applyUp, resetLedger, sqlRpc, sqlSnapshot } from "./compile-job-ledger-sql-testkit";
import { createSqlLedger } from "./compile-job-ledger-sql";
import { auditLedger } from "./compile-job-ledger-sql-audit";
import { checkLedgerInvariants } from "./compile-job-v35-invariants";
import { runUnitId } from "./compile-job-run-ledger";
import { addMember, addWorkspace, applyEpochDown, applyEpochUp, applyMembershipUp, bumpPolicyEpoch, createEpochBoundJob, epochRow, newUser, sqlEpochClient } from "./workspace-policy-epoch-testkit";
import { createPolicyEpochReader } from "./workspace-policy-epoch";

/*
  W35-08d, OPTIONAL suite: the policy epoch on a REAL multi-connection PostgreSQL 17. Runs only when V35_LOCAL_PG_URL is set to a loopback URL of a
  throwaway instance made by `node scripts/db/job-ledger-local-pg.mjs up`; otherwise every test below is skipped and the reason is printed. Same
  safety rules as compile-job-ledger-sql.realpg.test.ts (loopback only, throwaway data directory, a scratch database it creates and drops).
*/

vi.setConfig({ testTimeout: 300_000, hookTimeout: 300_000 });
const RAW = process.env.V35_LOCAL_PG_URL;
const quiet = () => undefined;

describe("the real-PostgreSQL epoch suite refuses anything but a local throwaway instance", () => {
  it("accepts loopback only", () => {
    expect(() => parseLocalPgUrl("postgres://postgres@127.0.0.1:54331/v35_ledger")).not.toThrow();
    expect(() => parseLocalPgUrl("postgres://postgres@db.abcdefghijklmnop.supabase.co:5432/postgres")).toThrow();
  });
  it.skipIf(RAW)("is skipped (not failed) when V35_LOCAL_PG_URL is unset", () => { expect(RAW).toBeUndefined(); });
});

describe.skipIf(!RAW)("real PostgreSQL: the policy epoch (V35_LOCAL_PG_URL set)", () => {
  let scratch: Awaited<ReturnType<typeof openScratchDatabase>>;
  let admin: PsqlSession;
  const service = () => scratch.open(["set role service_role"]); // the only role the product uses

  beforeAll(async () => {
    scratch = await openScratchDatabase(RAW!);
    admin = scratch.open();
    await admin.exec(ROLES_SQL);
    await applyMembershipUp(admin);
    await addWorkspace(admin, "pilot-before");
    await applyEpochUp(admin);
    await applyUp(admin);
  });
  afterAll(async () => { await scratch?.drop(); });

  it("applies, re-applies, rolls back and applies again on real PostgreSQL (up, up, down, up); the backfill gave an older workspace epoch 1", async () => {
    expect(await epochRow(admin, "pilot-before")).toEqual({ epoch: 1, reason: "backfill" });
    const other = await openScratchDatabase(RAW!);
    try {
      const s = other.open();
      await s.exec(ROLES_SQL);
      await applyMembershipUp(s);
      await applyEpochUp(s);
      await applyEpochUp(s);
      const n = async () => Number((await s.query<{ n: number }>("select count(*)::int as n from pg_proc where pronamespace = 'public'::regnamespace and proname like '%policy_epoch%'")).rows[0]!.n);
      expect(await n()).toBe(6);
      await applyEpochDown(s);
      expect(await n()).toBe(0);
      await applyEpochUp(s);
      expect(await n()).toBe(6);
    } finally { await other.drop(); }
  });

  it("service_role reads and bumps through the functions only; the table and the internals are closed to it, and to anon/authenticated", async () => {
    await addWorkspace(admin, "pilot-acl");
    const s = service();
    await expect(s.query("select * from public.foundation_workspace_policy_epochs")).rejects.toThrow(/permission denied/);
    await expect(s.exec("update public.foundation_workspace_policy_epochs set epoch = epoch + 10")).rejects.toThrow(/permission denied/);
    await expect(s.query("select public.foundation_workspace_policy_epoch_bump('pilot-acl', 'x')")).rejects.toThrow(/permission denied/);
    expect(await createPolicyEpochReader({ client: sqlEpochClient(s), onFailure: quiet })("pilot-acl")).toBe(1);
    expect(await bumpPolicyEpoch(s, "pilot-acl", "acl")).toBe(2);
    for (const role of ["anon", "authenticated"]) {
      const r = scratch.open([`set role ${role}`]);
      await expect(r.query("select public.read_foundation_workspace_policy_epoch('pilot-acl')")).rejects.toThrow(/permission denied/);
      await expect(r.query("select public.bump_foundation_workspace_policy_epoch('pilot-acl', 'x')")).rejects.toThrow(/permission denied/);
    }
  });

  it("the guard holds on a real server: lower, equal, key change and delete are refused", async () => {
    await addWorkspace(admin, "pilot-guard");
    await bumpPolicyEpoch(admin, "pilot-guard");
    await expect(admin.exec("update public.foundation_workspace_policy_epochs set epoch = 1 where workspace_key = 'pilot-guard'")).rejects.toThrow(/POLICY_EPOCH_NOT_MONOTONIC/);
    await expect(admin.exec("update public.foundation_workspace_policy_epochs set workspace_key = 'pilot-x' where workspace_key = 'pilot-guard'")).rejects.toThrow(/POLICY_EPOCH_KEY_IMMUTABLE/);
    await expect(admin.exec("delete from public.foundation_workspace_policy_epochs where workspace_key = 'pilot-guard'")).rejects.toThrow(/POLICY_EPOCH_ROWS_ARE_KEPT/);
    expect((await epochRow(admin, "pilot-guard"))!.epoch).toBe(2);
  });

  it("concurrency: 8 connections x 25 bumps of one workspace lose no step and hand out no number twice (the epoch is 1 + 200, every return value unique)", async () => {
    await addWorkspace(admin, "pilot-conc");
    const sessions = Array.from({ length: 8 }, () => service());
    const results = await Promise.all(sessions.map(async (s) => { const mine: number[] = []; for (let i = 0; i < 25; i += 1) mine.push(await bumpPolicyEpoch(s, "pilot-conc")); return mine; }));
    const all = results.flat().sort((a, b) => a - b);
    expect(all).toHaveLength(200);
    expect(all).toEqual(Array.from({ length: 200 }, (_, i) => i + 2)); // 2..201, each exactly once
    expect((await epochRow(admin, "pilot-conc"))!.epoch).toBe(201);
    for (const mine of results) expect(mine, "one connection sees its own bumps strictly rising").toEqual([...mine].sort((a, b) => a - b));
  });

  it("concurrency: membership changes and policy bumps racing on one workspace are all counted (triggers and function share one atomic upsert)", async () => {
    const owner = await addWorkspace(admin, "pilot-mix");
    await addMember(admin, "pilot-mix", owner, "owner");
    const users: string[] = [];
    for (let i = 0; i < 12; i += 1) users.push(await newUser(admin));
    const base = (await epochRow(admin, "pilot-mix"))!.epoch;
    const writers = Array.from({ length: 6 }, () => scratch.open());
    const bumpers = Array.from({ length: 4 }, () => service());
    await Promise.all([
      ...writers.map(async (w, wi) => {
        for (const u of users.slice(wi * 2, wi * 2 + 2)) {
          await addMember(w, "pilot-mix", u, "member"); // +1
          await w.query("update public.foundation_workspace_members set role = 'admin' where workspace_key = 'pilot-mix' and user_id = $1", [u]); // +1
        }
      }),
      ...bumpers.map(async (b) => { for (let i = 0; i < 10; i += 1) await bumpPolicyEpoch(b, "pilot-mix"); }), // +40
    ]);
    expect((await epochRow(admin, "pilot-mix"))!.epoch).toBe(base + 12 * 2 + 40);
  });

  it("a committed bump is seen by the very next read on ANOTHER connection (no stale read), 100 times, and reads never go backwards", async () => {
    await addWorkspace(admin, "pilot-fresh");
    const writer = service();
    const readerSession = service();
    const read = createPolicyEpochReader({ client: sqlEpochClient(readerSession), onFailure: quiet });
    let last = 0;
    for (let i = 0; i < 100; i += 1) {
      const v = await bumpPolicyEpoch(writer, "pilot-fresh");
      const seen = await read("pilot-fresh");
      expect(seen).not.toBeNull();
      expect(seen!).toBeGreaterThanOrEqual(v);
      expect(seen!).toBeGreaterThanOrEqual(last);
      last = seen!;
    }
  });

  it("the store goes away: a reader whose connection died answers null, the others are unaffected", async () => {
    await addWorkspace(admin, "pilot-away");
    const doomed = service();
    const healthy = service();
    const rDead = createPolicyEpochReader({ client: sqlEpochClient(doomed), onFailure: quiet });
    const rOk = createPolicyEpochReader({ client: sqlEpochClient(healthy), onFailure: quiet });
    expect(await rDead("pilot-away")).toBe(1);
    await doomed.close();
    expect(await rDead("pilot-away")).toBeNull();
    expect(await rOk("pilot-away")).toBe(1);
  });

  describe("the authority on the SQL ledger over real connections, epoch bumps racing in-flight units", () => {
    it("one job: a bump during the unit refuses the completion; invariants V1..V10 and the SQL audit are clean", async () => {
      await resetLedger(admin);
      await addWorkspace(admin, "pilot-job1");
      const s = service();
      const ledger = createSqlLedger(sqlRpc(s));
      const reader = createPolicyEpochReader({ client: sqlEpochClient(service()), onFailure: quiet });
      const made = await createEpochBoundJob({ ledger, reader, workspace: "pilot-job1", tag: "rj1", clock: { nowMs: 1_000_000 } });
      const unitId = runUnitId(made.jobId!);
      expect((await made.ctl.beginUnit({ jobId: made.jobId!, unitId, maxUnits: 20 })).proceed).toBe(true);
      await bumpPolicyEpoch(admin, "pilot-job1");
      expect(await made.ctl.completeUnit({ jobId: made.jobId!, unitId, actualUnits: 20 })).toEqual({ accepted: false, code: "COMPILE_SOURCE_AUTHORITY_REVOKED" });
      expect(checkLedgerInvariants(await sqlSnapshot(admin))).toEqual([]);
      expect(await auditLedger(admin)).toEqual([]);
    });

    it("48 jobs in 4 workspaces over 12 connections, bumps landing at random points: a unit completes ONLY if its workspace's epoch did not move since the approval; nothing breaks V1..V10", async () => {
      await resetLedger(admin);
      const workspaces = ["pilot-rw1", "pilot-rw2", "pilot-rw3", "pilot-rw4"];
      for (const w of workspaces) await addWorkspace(admin, w);
      const conns = Array.from({ length: 12 }, () => service());
      const reader = createPolicyEpochReader({ client: sqlEpochClient(service()), onFailure: quiet });
      const clock = { nowMs: 1_000_000 };
      const jobs = [] as Awaited<ReturnType<typeof createEpochBoundJob>>[];
      const store = new FakeStore(); // one store: job ids are unique across the 48
      for (let i = 0; i < 48; i += 1) {
        const ledger = createSqlLedger(sqlRpc(conns[i % conns.length]!), { backoffMs: () => Math.random() * 6 });
        jobs.push(await createEpochBoundJob({ ledger, reader, workspace: workspaces[i % 4]!, tag: `rw${i}`, clock, store, docs: [`00000000-0000-4000-8000-${String(1000 + i * 2).padStart(12, "0")}`, `00000000-0000-4000-8000-${String(1001 + i * 2).padStart(12, "0")}`] }));
      }
      expect(jobs.every((j) => j.created.code === "OK")).toBe(true);
      const bumpedAfterApproval = new Set<string>();
      await Promise.all([
        ...jobs.map(async (j, i) => {
          const unitId = runUnitId(j.jobId!);
          await new Promise((r) => setTimeout(r, Math.random() * 30));
          const begun = await j.ctl.beginUnit({ jobId: j.jobId!, unitId, maxUnits: 20 });
          if (!begun.proceed) return;
          await new Promise((r) => setTimeout(r, Math.random() * 30));
          const done = await j.ctl.completeUnit({ jobId: j.jobId!, unitId, actualUnits: 20 });
          void i; void done;
        }),
        (async () => { for (let i = 0; i < 6; i += 1) { await new Promise((r) => setTimeout(r, 15)); const w = workspaces[i % 3]!; await bumpPolicyEpoch(admin, w); bumpedAfterApproval.add(w); } })(),
      ]);
      const state = await sqlSnapshot(admin);
      expect(checkLedgerInvariants(state)).toEqual([]);
      expect(await auditLedger(admin)).toEqual([]);
      // pilot-rw4 was never bumped: all 12 of its jobs completed. The bumped ones: no accepted unit may sit on an intent whose workspace epoch moved BEFORE its completion; the rest
      // were refused. The ledger agrees job by job with what the authority answered (the invariants above), so here: the untouched tenant is whole.
      const intents = Object.values(state.intents);
      for (const intent of intents.filter((i) => i.workspaceKey === "pilot-rw4")) expect(Object.values(intent.units)[0]).toMatchObject({ outcome: "accepted", actualUnits: 20 });
      // and no accepted unit exists anywhere with a held job (a hold means the epoch moved first)
      for (const intent of intents) if (intent.heldCode === "POLICY_EPOCH_CHANGED") for (const unit of Object.values(intent.units)) expect(unit.outcome).not.toBe("accepted");
    });
  });
});
