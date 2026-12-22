import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { SWEEP_GRACE_MS, type JobStorePort, createJobAuthority } from "./compile-job-v35";
import { type LedgerDiff, type LedgerRpc, type ReadSet, createSqlLedger } from "./compile-job-ledger-sql";
import { PgError, PsqlSession, openScratchDatabase, parseLocalPgUrl } from "./compile-job-ledger-sql-psql";
import {
  ACTOR, Crasher, SimulatedCrash, sqlOperationRpc, ROLES_SQL, applyDown, applyOpsUp, applyUp, doc, makeWorld, prng, resetLedger, sqlRpc, sqlSnapshot, sqlWorldLedger,
} from "./compile-job-ledger-sql-testkit";
import { sha256 } from "./native-world-reduction-contract";
import { OPERATION_APPROVAL_SCHEMA, issueApproval } from "./compile-job-approval";
import { type ConsumeRequest, type OperationApprovalBinding, type OperationApprovalRecord, createSqlTransferApprovals } from "./compile-job-operation-approvals";
import { auditLedger } from "./compile-job-ledger-sql-audit";
import { sweepOpenIntents } from "./compile-job-ledger-keys";

/*
  OPTIONAL suite: the same ledger on a REAL multi-connection PostgreSQL (W35-08b, F1). It runs only when V35_LOCAL_PG_URL is set to a
  loopback URL of a throwaway instance made by `node scripts/db/job-ledger-local-pg.mjs up`; otherwise every test below is skipped with
  the reason printed. It never connects anywhere else: a non-loopback host is refused before any connection, and an instance that is not
  a throwaway one (its data directory is not under C:/ClaudeTemp/v35-job-ledger-pg-*) is refused after the first query. All work happens
  in a scratch database it creates and drops.
*/

vi.setConfig({ testTimeout: 300_000, hookTimeout: 300_000 });

const RAW = process.env.V35_LOCAL_PG_URL;
const ROUNDS = Number(process.env.V35_LOCAL_PG_ROUNDS ?? 30);

describe("the real-PostgreSQL suite refuses anything but a local throwaway instance", () => {
  it("accepts loopback URLs only; a hosted, remote or redirected URL is refused before any connection", () => {
    expect(parseLocalPgUrl("postgres://postgres@127.0.0.1:54331/v35_ledger").host).toBe("127.0.0.1");
    expect(parseLocalPgUrl("postgres://postgres@localhost:54331/v35_ledger").port).toBe(54331);
    for (const bad of [
      "postgres://postgres:pw@db.abcdefghijklmnop.supabase.co:5432/postgres",
      "postgres://postgres@aws-0-eu-west-1.pooler.supabase.com:6543/postgres",
      "postgres://postgres@10.0.0.5:5432/postgres",
      "postgres://postgres@127.0.0.1.evil.example:5432/postgres",
      "postgres://postgres@127.0.0.1:5432/postgres?host=db.example.com",
      "postgres://postgres@127.0.0.1:5432/postgres?hostaddr=8.8.8.8",
      "https://127.0.0.1/x",
      "not a url",
    ]) expect(() => parseLocalPgUrl(bad), bad).toThrow();
  });

  it.skipIf(RAW)("is skipped (not failed) when V35_LOCAL_PG_URL is unset: the race tests below need a local throwaway PostgreSQL", () => {
    expect(RAW).toBeUndefined(); // the explicit reason: set V35_LOCAL_PG_URL (see scripts/db/job-ledger-local-pg.mjs) to run the real-PG races
  });
});

describe.skipIf(!RAW)("real PostgreSQL: concurrency (V35_LOCAL_PG_URL set)", () => {
  let scratch: Awaited<ReturnType<typeof openScratchDatabase>>;
  let admin: PsqlSession;
  const open = () => scratch.open(["set role service_role"]); // the only role the product would use: EXECUTE on the four functions

  beforeAll(async () => {
    scratch = await openScratchDatabase(RAW!);
    admin = scratch.open();
    await admin.exec(ROLES_SQL);
    await applyUp(admin);
    await applyOpsUp(admin);
  });
  afterAll(async () => { await scratch?.drop(); });

  const count = async (table: string) => Number((await admin.query<{ n: number }>(`select count(*)::int as n from public.${table}`)).rows[0]!.n);
  /** A fresh world on an EMPTY ledger (the ledger is reset), or, with keep, one more approval beside what is already there. */
  const world = async (opts: Parameters<typeof makeWorld>[1] = {}, keep = false) =>
    makeWorld(keep ? { ledger: createSqlLedger(sqlRpc(admin)), snapshot: () => sqlSnapshot(admin) } : await sqlWorldLedger(admin), opts);
  const controllerOn = (w: Awaited<ReturnType<typeof makeWorld>>, session: PsqlSession, ledger = createSqlLedger(sqlRpc(session), { backoffMs: () => Math.random() * 6 })) =>
    createJobAuthority({ ledger, store: w.store.port(new Crasher()), authority: w.authority.port(new Crasher()), now: () => w.clock.nowMs });
  const unexpected: unknown[] = [];
  /**
   * N1: since W35-08 @ 7c734b66 the controller re-checks the stop state inside its beginUnit transaction and answers proceed:false itself, so a begin that races a
   * cancel / hold must never reach the database's defence (JOB_UNIT_AFTER_STOP): every such refusal is COUNTED and the tests below require the count to be zero.
   */
  const stopRefusals: unknown[] = [];
  const isStopRefusal = (e: unknown) => /JOB_UNIT_AFTER_STOP/.test(String((e as Error)?.message ?? e));
  const sort = (rejected: unknown[]) => { for (const e of rejected) (isStopRefusal(e) ? stopRefusals : unexpected).push(e); };
  const noStopRefusalsIfControllerFixed = () => { expect(stopRefusals).toEqual([]); };

  it("the migration applies, re-applies and rolls back on real PostgreSQL (up, up, down, up)", async () => {
    const other = await openScratchDatabase(RAW!);
    try {
      const s = other.open();
      await s.exec(ROLES_SQL);
      await applyUp(s);
      await applyUp(s);
      expect(Number((await s.query<{ n: number }>("select count(*)::int as n from pg_tables where tablename like 'foundation_job_%'")).rows[0]!.n)).toBe(5);
      await applyDown(s);
      expect(Number((await s.query<{ n: number }>("select count(*)::int as n from pg_tables where tablename like 'foundation_job_%'")).rows[0]!.n)).toBe(0);
      expect(Number((await s.query<{ n: number }>("select count(*)::int as n from pg_proc where pronamespace = 'public'::regnamespace and proname like '%foundation_job%'")).rows[0]!.n)).toBe(0);
      await applyUp(s);
      expect(Number((await s.query<{ n: number }>("select count(*)::int as n from pg_tables where tablename like 'foundation_job_%'")).rows[0]!.n)).toBe(5);
    } finally { await other.drop(); }
  });

  it("A. identical duplicate deliveries on 8 connections: one logical job, one reserve, one consumed approval, one stored job", async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      const w = await world({ tag: `A${round}`, docs: [doc(2000 + round)] });
      const sessions = Array.from({ length: 8 }, open);
      const results = await Promise.allSettled(sessions.map((session, i) => controllerOn(w, session).createJobFromApprovedPlan(w.request({ clientKey: round % 2 ? "client-key-0000000001" : `client-key-00000000${10 + i}` }))));
      for (const r of results) if (r.status === "rejected") unexpected.push(r.reason);
      const ok = results.filter((r): r is PromiseFulfilledResult<Awaited<ReturnType<ReturnType<typeof controllerOn>["createJobFromApprovedPlan"]>>> => r.status === "fulfilled").map((r) => r.value);
      expect(ok.map((r) => r.code), `round ${round}`).toEqual(Array(8).fill("OK"));
      expect(new Set(ok.map((r) => r.job_id)).size, `round ${round}`).toBe(1);
      expect(await count("foundation_job_intents")).toBe(1);
      expect(await count("foundation_job_ledger_entries")).toBe(1);
      expect((await admin.query<{ s: string }>("select state as s from public.foundation_job_approvals")).rows.map((r) => r.s)).toEqual(["consumed"]);
      expect(w.store.jobs.size).toBe(1);
      await Promise.all(sessions.map((s) => s.close()));
    }
    expect(unexpected).toEqual([]);
  });

  it("B. different requests racing over ONE approval, 2..8 connections: exactly one wins, the rest are told the approval is spent", async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      const n = 2 + (round % 7);
      const w = await world({ tag: `B${round}`, docs: [doc(3000 + round)] });
      const sessions = Array.from({ length: n }, open);
      const results = await Promise.allSettled(sessions.map((session, i) => controllerOn(w, session).createJobFromApprovedPlan(w.request({ clientKey: `client-key-00000000${20 + i}`, authorizationRevision: 3 + i }))));
      for (const r of results) if (r.status === "rejected") unexpected.push(r.reason);
      const codes = results.filter((r) => r.status === "fulfilled").map((r) => (r as PromiseFulfilledResult<{ code: string }>).value.code);
      expect(codes.filter((c) => c === "OK"), `round ${round}: ${codes.join(",")}`).toHaveLength(1);
      expect(codes.filter((c) => c !== "OK").every((c) => c === "APPROVAL_ALREADY_CONSUMED"), codes.join(",")).toBe(true);
      expect(await count("foundation_job_intents")).toBe(1);
      expect(await count("foundation_job_ledger_entries")).toBe(1);
      await Promise.all(sessions.map((s) => s.close()));
    }
    expect(unexpected).toEqual([]);
  });

  // R6 is fixed in the controller (W35-08 @ 7612dbd2): a double close of one unit is no longer tolerated anywhere below.

  it("C. cancel / revoke / begin / complete x2 / completeJob racing on one job over five connections keep every charge invariant (two deliveries of one completion included: zero errors)", async () => {
    const outcomes: Record<string, number> = {};
    for (let round = 0; round < ROUNDS; round += 1) {
      const w = await world({ tag: `C${round}`, docs: [doc(4000 + round)], quote: 40, cap: 60 });
      const created = await controllerOn(w, admin).createJobFromApprovedPlan(w.request());
      expect(created.code).toBe("OK");
      const jobId = created.job_id!;
      const sessions = Array.from({ length: 5 }, open);
      const [a, b, c, d, e] = sessions.map((s) => controllerOn(w, s));
      await controllerOn(w, admin).beginUnit({ jobId, unitId: "u0", maxUnits: 10 });
      if (round % 2) w.authority.deny.add("after_core"); // the revoke lands before the completions check it
      const jitter = () => new Promise((r) => setTimeout(r, Math.floor(Math.random() * 25)));
      const work = [
        () => (round % 3 === 0 ? a!.cancelJob({ principal: ACTOR, jobId }) : jitter().then(() => a!.cancelJob({ principal: ACTOR, jobId }))),
        () => jitter().then(() => b!.completeUnit({ jobId, unitId: "u0", actualUnits: 10 })),
        () => jitter().then(() => c!.completeUnit({ jobId, unitId: "u0", actualUnits: 10 })),
        () => jitter().then(() => d!.beginUnit({ jobId, unitId: "u1", maxUnits: 10 })),
        () => jitter().then(() => jitter()).then(() => e!.completeJob({ jobId, candidateDigest: sha256(`candidate-${round}`), reviewRequired: false })),
      ];
      const settled = await Promise.allSettled(work.map((fn) => fn()));
      sort(settled.filter((r): r is PromiseRejectedResult => r.status === "rejected").map((r) => r.reason));
      await controllerOn(w, admin).readJobStatus({ principal: ACTOR, jobId }).catch((e) => { unexpected.push(e); }); // settles whatever is settleable
      expect(await auditLedger(admin), `round ${round}: money audit`).toEqual([]);
      const state = await sqlSnapshot(admin);
      const entries = state.entries;
      const kinds = (k: string) => entries.filter((x) => x.kind === k);
      expect(kinds("reserve"), `round ${round}`).toHaveLength(1);
      expect(kinds("reservation_release").length).toBeLessThanOrEqual(1);
      const incurred = kinds("incur").reduce((sum, x) => sum + x.units, 0);
      expect(incurred).toBeLessThanOrEqual(40);
      if (kinds("reservation_release").length === 1) expect(kinds("reservation_release")[0]!.units + incurred).toBe(40);
      const intent = Object.values(state.intents)[0]!;
      outcomes[intent.heldCode ?? (intent.cancelRequested ? "CANCELLED" : intent.candidateDigest ? "CANDIDATE" : "OPEN")] = (outcomes[intent.heldCode ?? (intent.cancelRequested ? "CANCELLED" : intent.candidateDigest ? "CANDIDATE" : "OPEN")] ?? 0) + 1;
      await Promise.all(sessions.map((s) => s.close()));
    }
    expect(unexpected).toEqual([]);
    noStopRefusalsIfControllerFixed();
    console.log(JSON.stringify({ event: "w35-08b-realpg-race-C", rounds: ROUNDS, outcomes, doubleCloseRefusals: 0, databaseRefusedLateBegins: stopRefusals.length }));
  });

  it("H. eight connections deliver ONE completion while a cancel and a revoke race it: one winner, identical replies, one charge, no error", async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      const w = await world({ tag: `H${round}`, docs: [doc(4800 + round)], quote: 40, cap: 60 });
      const jobId = (await controllerOn(w, admin).createJobFromApprovedPlan(w.request())).job_id!;
      await controllerOn(w, admin).beginUnit({ jobId, unitId: "u0", maxUnits: 10 });
      w.authority.onCall = (phase) => { if (phase === "after_core" && Math.random() < 0.4) w.authority.deny.add("after_core"); else w.authority.deny.delete("after_core"); };
      const sessions = Array.from({ length: 9 }, open);
      const jitter = () => new Promise((r) => setTimeout(r, Math.floor(Math.random() * 20)));
      const deliveries = sessions.slice(0, 8).map((s) => jitter().then(() => controllerOn(w, s).completeUnit({ jobId, unitId: "u0", actualUnits: 10 })));
      const cancel = round % 2 ? jitter().then(() => controllerOn(w, sessions[8]!).cancelJob({ principal: ACTOR, jobId })) : Promise.resolve(null);
      const settled = await Promise.allSettled([...deliveries, cancel]);
      expect(settled.filter((r) => r.status === "rejected").map((r) => (r as PromiseRejectedResult).reason), `round ${round}`).toEqual([]);
      const replies = settled.slice(0, 8).map((r) => JSON.stringify((r as PromiseFulfilledResult<unknown>).value));
      expect(new Set(replies).size, `round ${round}: ${replies.join(" ")}`).toBe(1);
      const state = await sqlSnapshot(admin);
      expect(state.entries.filter((x) => x.kind === "incur"), `round ${round}`).toHaveLength(1);
      const unit = Object.values(state.intents)[0]!.units.u0!;
      expect(JSON.parse(replies[0]!)).toEqual({ accepted: unit.outcome === "accepted", code: unit.code });
      await controllerOn(w, admin).readJobStatus({ principal: ACTOR, jobId }); // settle what is settleable, then audit the money
      expect(await auditLedger(admin), `round ${round}: money audit`).toEqual([]);
      await Promise.all(sessions.map((s) => s.close()));
      w.authority.onCall = null;
    }
  });

  it("C2. the same race with one unit per actor and no duplicate delivery: every round is error-free", async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      const w = await world({ tag: `C2${round}`, docs: [doc(4500 + round)], quote: 40, cap: 60 });
      const created = await controllerOn(w, admin).createJobFromApprovedPlan(w.request());
      const jobId = created.job_id!;
      for (const unitId of ["u0", "u1"]) await controllerOn(w, admin).beginUnit({ jobId, unitId, maxUnits: 10 });
      if (round % 2) w.authority.deny.add("after_core");
      const sessions = Array.from({ length: 5 }, open);
      const [a, b, c, d, e] = sessions.map((s) => controllerOn(w, s));
      const jitter = () => new Promise((r) => setTimeout(r, Math.floor(Math.random() * 25)));
      const settled = await Promise.allSettled([
        jitter().then(() => a!.cancelJob({ principal: ACTOR, jobId })),
        jitter().then(() => b!.completeUnit({ jobId, unitId: "u0", actualUnits: 10 })),
        jitter().then(() => c!.completeUnit({ jobId, unitId: "u1", actualUnits: 10 })),
        jitter().then(() => d!.beginUnit({ jobId, unitId: "u2", maxUnits: 10 })),
        jitter().then(() => e!.readJobStatus({ principal: ACTOR, jobId })),
      ]);
      const rejected = settled.filter((r): r is PromiseRejectedResult => r.status === "rejected").map((r) => r.reason);
      expect(rejected.filter((e) => !isStopRefusal(e)), `round ${round}`).toEqual([]);
      stopRefusals.push(...rejected.filter(isStopRefusal));
      const entries = (await sqlSnapshot(admin)).entries;
      expect(entries.filter((x) => x.kind === "reserve")).toHaveLength(1);
      expect(entries.filter((x) => x.kind === "incur").length).toBeLessThanOrEqual(2);
      await controllerOn(w, admin).readJobStatus({ principal: ACTOR, jobId });
      expect(await auditLedger(admin), `round ${round}: money audit`).toEqual([]);
      await Promise.all(sessions.map((s) => s.close()));
    }
    noStopRefusalsIfControllerFixed();
  });

  it("D. 40 concurrent tombstone writes of one reference: exactly one writer is told it wrote", async () => {
    const sessions = Array.from({ length: 40 }, open);
    const ref = sha256("realpg-tombstone");
    const wrote = await Promise.all(sessions.map((s) => sqlRpc(s).record("token_jti", ref, null, "TOKEN_REVOKED")));
    expect(wrote.filter(Boolean)).toHaveLength(1);
    expect(await sqlRpc(sessions[0]!).exists("token_jti", ref)).toBe(true);
    await Promise.all(sessions.map((s) => s.close()));
  });

  async function waitForLockWaiter(timeoutMs = 10_000) {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      const n = Number((await admin.query<{ n: number }>("select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'")).rows[0]!.n);
      if (n > 0) return n;
      await new Promise((r) => setTimeout(r, 50));
    }
    return 0;
  }

  /** The row-lock race: a captured, valid write for one intent, and the versions it read. */
  async function oneJobWithReads() {
    const w = await world({ tag: `E${Math.random()}`, docs: [doc(5000 + Math.floor(Math.random() * 900))] });
    const created = await controllerOn(w, admin).createJobFromApprovedPlan(w.request());
    const logicalKey = (await admin.query<{ k: string }>("select logical_key as k from public.foundation_job_intents order by created_seq desc limit 1")).rows[0]!.k;
    const intent = (await sqlSnapshot(admin)).intents[logicalKey]!;
    const version = Number((await admin.query<{ v: number }>("select row_version::int as v from public.foundation_job_intents where logical_key = $1", [logicalKey])).rows[0]!.v);
    const reads: ReadSet = { approvals: [], intents: [{ key: logicalKey, version }] };
    return { w, created, logicalKey, intent, reads };
  }
  const intentDiff = (intent: object, over: object): LedgerDiff => ({ approvalsInsert: [], approvalsConsume: [], intentsInsert: [], intentsUpdate: [{ ...intent, ...over } as never], clientKeysInsert: [], clientKeysDelete: [], entriesInsert: [] });

  it("E. two connections apply from the SAME read row: the second BLOCKS on FOR UPDATE until the first commits, then gets 40001 LEDGER_STALE", async () => {
    await resetLedger(admin);
    const { intent, reads } = await oneJobWithReads();
    const first = open();
    const second = open();
    await first.exec("begin");
    let outcome: unknown = "pending";
    let blocked: Promise<void> = Promise.resolve();
    try {
      await sqlRpc(first).apply(reads, intentDiff(intent, { cancelRequested: true }));
      blocked = sqlRpc(second).apply(reads, intentDiff(intent, { heldCode: "COST_CAP_EXCEEDED" })).then(() => { outcome = "ok"; }, (e: PgError) => { outcome = e; });
      expect(await waitForLockWaiter()).toBeGreaterThan(0);
      expect(outcome).toBe("pending"); // really waiting, not failed early
    } finally { await first.exec("commit").catch(() => first.exec("rollback")); }
    await blocked;
    expect(outcome).toMatchObject({ code: "40001", message: expect.stringContaining("LEDGER_STALE") });
    const row = (await sqlSnapshot(admin)).intents[intent.logicalKey]!;
    expect(row.cancelRequested).toBe(true);
    expect(row.heldCode).toBeNull(); // the loser wrote nothing
  });

  it("G. a lock on one job's row does NOT block another job of the same person: no global lock", async () => {
    await resetLedger(admin);
    const { intent, reads } = await oneJobWithReads();
    const holder = open();
    await holder.exec("begin");
    await sqlRpc(holder).apply(reads, intentDiff(intent, { cancelRequested: true })); // holds intent #1's row lock, open
    try {
      const w2 = await world({ tag: "G2", docs: [doc(6001)] }, true);
      (w2.store as unknown as { nextId: number }).nextId = 5000; // a second deployment's store must not mint the first one's job ids
      const other = open();
      const started = Date.now();
      const created = await controllerOn(w2, other).createJobFromApprovedPlan(w2.request({ clientKey: "client-key-0000000099" }));
      expect(created.code).toBe("OK");
      expect(Date.now() - started).toBeLessThan(20_000); // completed while the first row was locked
      expect(await waitForLockWaiter(300)).toBe(0); // and nobody was waiting on a lock
    } finally { await holder.exec("rollback"); }
  });

  it("N03 on real PostgreSQL: creation is ONE apply call, and a death inside it leaves neither the intent nor the consume", async () => {
    await resetLedger(admin);
    const w = await world({ tag: "N03", docs: [doc(7001)] });
    const sent: Array<{ reads: ReadSet; diff: LedgerDiff }> = [];
    const session = open();
    const inner = sqlRpc(session);
    const spy: LedgerRpc = { load: (r) => inner.load(r), async apply(reads, diff) { sent.push({ reads, diff }); if (diff.approvalsConsume.length > 0) throw Object.assign(new Error("process died"), { code: "XX999" }); return inner.apply(reads, diff); } };
    await expect(controllerOn(w, session, createSqlLedger(spy)).createJobFromApprovedPlan(w.request())).rejects.toThrow("process died");
    const begin = sent.find((c) => c.diff.approvalsConsume.length > 0)!;
    expect(begin.diff.intentsInsert).toHaveLength(1); // intent and consume travel together
    expect(begin.diff.approvalsConsume[0]!.consumedBy).toBe(begin.diff.intentsInsert[0]!.logicalKey);
    await session.exec("begin");
    await sqlRpc(session).apply(begin.reads, begin.diff);
    expect(await count("foundation_job_intents")).toBe(0); // not committed: nobody else sees it
    await session.exec("rollback"); // the process dies before COMMIT
    expect(await count("foundation_job_intents")).toBe(0);
    expect((await admin.query<{ s: string }>("select state as s from public.foundation_job_approvals")).rows.map((r) => r.s)).toEqual(["issued"]);
  });

  it("F. different approvals of one person over the same documents racing: one stored job, one reserve", async () => {
    for (let round = 0; round < Math.min(ROUNDS, 12); round += 1) {
      await resetLedger(admin);
      const n = 2 + (round % 5);
      const worlds: Awaited<ReturnType<typeof world>>[] = [];
      for (let i = 0; i < n; i += 1) worlds.push(await world({ tag: `F${round}-${i}`, docs: [doc(8000 + round)] }, i > 0));
      const sessions = Array.from({ length: n }, open);
      // one shared store/authority across the controllers: they are the same deployment
      const shared = worlds[0]!;
      const results = await Promise.allSettled(worlds.map((w, i) => controllerOn(shared, sessions[i]!).createJobFromApprovedPlan(w.request({ clientKey: `client-key-00000000${30 + i}` }))));
      for (const r of results) if (r.status === "rejected") unexpected.push(r.reason);
      expect(shared.store.jobs.size, `round ${round}`).toBe(1);
      expect(await count("foundation_job_ledger_entries")).toBe(1);
      await Promise.all(sessions.map((s) => s.close()));
    }
    expect(unexpected).toEqual([]);
  });
  // ---- R2 re-review: N1 (money), N2 (pin tie race), and the locks the survivors of the re-review's mutants exercise ----------------------------
  const R2_ROUNDS = Math.max(4, Math.floor(ROUNDS / 3));
  const jitter = (max = 20) => new Promise((r) => setTimeout(r, Math.floor(Math.random() * max)));
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  /** Collects what a round threw; the database refusing a late begin on a stopped job is the one error that is allowed (and counted). */
  const guarded = (errors: string[]) => async <T>(fn: () => Promise<T>): Promise<T | { error: string }> => {
    try { return await fn(); } catch (e) { const msg = String((e as { message?: string })?.message ?? e).slice(0, 160); if (!/JOB_UNIT_AFTER_STOP/.test(msg)) errors.push(msg); return { error: msg }; }
  };

  it("N1. a begin parked before a cancel lands AFTER the settlement and must not become a charge (deterministic, real PostgreSQL)", async () => {
    const w = await world({ quote: 40, cap: 60, docs: [doc(7001)], tag: "N1late" });
    const [s0, s1] = [open(), open()];
    const c0 = controllerOn(w, s0);
    const jobId = (await c0.createJobFromApprovedPlan(w.request())).job_id!;
    expect((await c0.beginUnit({ jobId, unitId: "u0", maxUnits: 10 })).proceed).toBe(true);
    expect((await c0.completeUnit({ jobId, unitId: "u0", actualUnits: 10 })).accepted).toBe(true);
    let entered!: () => void;
    const inside = new Promise<void>((r) => { entered = r; });
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    w.authority.beforeAnswer = async (phase) => { if (phase === "before_core") { w.authority.beforeAnswer = null; entered(); await gate; } return undefined; };
    const late = controllerOn(w, s1).beginUnit({ jobId, unitId: "u1", maxUnits: 10 }).catch((e: Error) => ({ proceed: false, code: `THROWN ${e.message.slice(0, 60)}` }));
    await inside;
    await c0.cancelJob({ principal: ACTOR, jobId });
    expect((await c0.readJobStatus({ principal: ACTOR, jobId })).charge.settlement).toBe("settled");
    release();
    expect((await late).proceed).toBe(false);
    expect(await auditLedger(admin)).toEqual([]);
    const only = (await sqlSnapshot(admin)).intents;
    expect(Object.keys(Object.values(only)[0]!.units)).toEqual(["u0"]);
    await Promise.all([s0.close(), s1.close()]);
  });

  const CHAOS_ROUNDS = Number(process.env.V35_CHAOS_ROUNDS ?? R2_ROUNDS);
  const CHAOS_SEEDS = (process.env.V35_CHAOS_SEEDS ?? "11").split(",").map(Number);
  it.each(CHAOS_SEEDS)("N1. chaos (seed %i): completion x cancel x revoke x epoch change x hold x begin+complete x status x completeJob over 24 connections; the money audit and checkLedgerInvariants are clean after every round", async (seed) => {
    const rand = prng(seed);
    const pool = Array.from({ length: 24 }, open);
    const errors: string[] = [];
    const g = guarded(errors);
    let refused = 0;
    for (let round = 0; round < CHAOS_ROUNDS; round += 1) {
      const w = await world({ quote: 40, cap: 60, docs: [doc(7100 + round)], tag: `N1chaos${seed}-${round}` });
      const jobId = (await controllerOn(w, admin).createJobFromApprovedPlan(w.request())).job_id!;
      for (const id of ["u0", "u1", "u2"]) await controllerOn(w, admin).beginUnit({ jobId, unitId: id, maxUnits: 10 });
      w.authority.onCall = (phase) => { if (phase === "after_core" && rand() < 0.3) w.authority.deny.add("after_core"); else w.authority.deny.delete("after_core"); };
      const P = { principal: ACTOR, jobId };
      let s = 0;
      const nx = () => controllerOn(w, pool[s++ % pool.length]!);
      const actors: Array<() => Promise<unknown>> = [
        ...Array.from({ length: 5 }, () => { const c = nx(); return () => c.completeUnit({ jobId, unitId: "u0", actualUnits: 10 }); }),
        ...Array.from({ length: 4 }, () => { const c = nx(); return () => c.completeUnit({ jobId, unitId: "u1", actualUnits: 8 }); }),
        ...Array.from({ length: 2 }, () => { const c = nx(); return () => c.completeUnit({ jobId, unitId: "u2", actualUnits: 12 }); }),
        ...Array.from({ length: 3 }, () => { const c = nx(); return () => c.cancelJob(P); }),
        ...Array.from({ length: 3 }, () => { const c = nx(); return () => c.readJobStatus(P); }),
        ...Array.from({ length: 3 }, () => { const c = nx(); return async () => { const r = await c.beginUnit({ jobId, unitId: "u3", maxUnits: 10 }); if (r.proceed) await c.completeUnit({ jobId, unitId: "u3", actualUnits: 10 }); return r; }; }),
        ...Array.from({ length: 2 }, () => { const c = nx(); return () => c.completeJob({ jobId, candidateDigest: `sha256:${"c".repeat(64)}`, reviewRequired: false }); }),
        () => { w.authority.epoch = 8; return Promise.resolve("epoch"); },
      ];
      if (round % 2) actors.pop();
      const delays = actors.map(() => Math.floor(rand() * 25));
      const done = await Promise.all(actors.map((fn, i) => new Promise((r) => setTimeout(r, delays[i]!)).then(() => g(fn))));
      refused += done.filter((d) => (d as { error?: string }).error?.includes("JOB_UNIT_AFTER_STOP")).length;
      await g(() => controllerOn(w, admin).readJobStatus(P)); // settle what is settleable
      expect(await auditLedger(admin), `seed ${seed} round ${round}`).toEqual([]);
    }
    expect(errors).toEqual([]);
    expect(refused).toBe(0); // the controller refuses first; the database's own refusal is never what a caller sees
    console.log(JSON.stringify({ event: "w35-08b-realpg-N1-chaos", seed, rounds: CHAOS_ROUNDS, connections: 24, databaseRefusedLateBegins: refused }));
    await Promise.all(pool.map((p) => p.close()));
  });

  const TIE_SQL = `create schema if not exists r2h;
    create or replace function r2h.h(n int) returns text language sql as $f$ select encode(sha256(convert_to('r2h-' || n, 'UTF8')), 'hex') $f$;
    create or replace function r2h.mk(n int) returns text language plpgsql as $f$
    declare lk text; rd text := 'sha256:' || r2h.h(n + 1000); b jsonb; begin
      b := jsonb_build_object('schema', 'tavonel.v35.job_approval.v1', 'workspaceKey', 'pilot-alpha', 'actor', 'actor-' || n, 'quotedUnits', 40, 'costCapUnits', 60);
      insert into public.foundation_job_approvals (token_hash, approval_id, workspace_key, actor, binding, binding_digest)
        values (r2h.h(n), 'apid_' || lpad(n::text, 10, '0'), 'pilot-alpha', 'actor-' || n, b, 'sha256:' || r2h.h(n + 2000));
      lk := public.foundation_job_logical_key('actor-' || n, 'create_job_from_approved_plan', rd);
      insert into public.foundation_job_intents (logical_key, principal, request_digest, approval_token_hash, binding, workspace_key, document_ids, accepted_units, cap_units, authorization_revision, connector_viewer_enabled)
        values (lk, 'actor-' || n, rd, r2h.h(n), b, 'pilot-alpha', array['00000000-0000-4000-8000-000000000001'], 40, 60, 3, false);
      update public.foundation_job_approvals set state = 'consumed', consumed_by = lk where token_hash = r2h.h(n);
      return lk; end $f$;`;
  const pinSql = (n: number, k: number) => `insert into public.foundation_job_client_keys (scoped_key, principal, request_digest) values ('sha256:' || r2h.h(${k}), 'actor-${n}', 'sha256:' || r2h.h(${n + 1000}))`;
  const pinState = async (k: number) => (await admin.query<{ tied: boolean }>(`select tied from public.foundation_job_client_keys where scoped_key = 'sha256:' || r2h.h(${k})`)).rows[0]!.tied;

  it("N2. a pin inserted while the job's intent is still uncommitted is TIED once the job commits (pin second)", async () => {
    await resetLedger(admin);
    await admin.exec(TIE_SQL);
    const [s1, s2] = [scratch.open(), scratch.open()];
    await s1.exec("begin");
    await s1.exec("select r2h.mk(701)"); // the creator's transaction: intent inserted, not committed
    const pin = s2.exec(pinSql(701, 7001)); // a duplicate delivery with a new client key pins the same request digest
    await sleep(300);
    await s1.exec("commit");
    await pin;
    expect(await pinState(7001)).toBe(true);
    expect((await auditLedger(admin)).filter((v) => v.v.startsWith("V11"))).toEqual([]);
    await Promise.all([s1.close(), s2.close()]);
  });

  it("N2. the same race the other way round: the pin is open, the job is created meanwhile (pin first)", async () => {
    await resetLedger(admin);
    await admin.exec(TIE_SQL);
    const [s1, s2] = [scratch.open(), scratch.open()];
    await s1.exec("begin");
    await s1.exec(pinSql(702, 7002)); // the pin is written, not committed
    const job = s2.exec("select r2h.mk(702)"); // the creator inserts its intent now
    await sleep(300);
    await s1.exec("commit");
    await job;
    expect(await pinState(7002)).toBe(true);
    expect((await auditLedger(admin)).filter((v) => v.v.startsWith("V11"))).toEqual([]);
    await Promise.all([s1.close(), s2.close()]);
  });

  it("N2. an eviction that races the job's creation never raises to the caller and never leaves the pin untied (delete vs insert)", async () => {
    for (let i = 0; i < 6; i += 1) {
      await resetLedger(admin);
      await admin.exec(TIE_SQL);
      const n = 710 + i;
      await admin.exec(pinSql(n, 7100 + i)); // an old, never-tied pin
      const [creator, evictor] = [scratch.open(), scratch.open()];
      await creator.exec("begin");
      await creator.exec(`select r2h.mk(${n})`);
      const evicted = evictor.exec(`delete from public.foundation_job_client_keys where scoped_key = 'sha256:' || r2h.h(${7100 + i}) and not tied`).then(() => "ok", (e: Error) => e.message);
      await sleep(200);
      await creator.exec("commit");
      expect(await evicted, `round ${i}`).toBe("ok");
      expect((await auditLedger(admin)).filter((v) => v.v.startsWith("V11")), `round ${i}`).toEqual([]);
      await Promise.all([creator.close(), evictor.close()]);
    }
  });

  it.each([16, 40])("N2. duplicate deliveries with NEW client keys over %i connections: no error, no untied pin over a job, the audit is clean", async (conns) => {
    const pool = Array.from({ length: conns }, open);
    const errors: string[] = [];
    const g = guarded(errors);
    for (let round = 0; round < R2_ROUNDS; round += 1) {
      const w = await world({ quote: 40, cap: 60, docs: [doc(7200 + round)], tag: `N2t${conns}-${round}` });
      const rs = await Promise.all(pool.map((p, i) => jitter(10).then(() => g(() => controllerOn(w, p).createJobFromApprovedPlan(w.request({ clientKey: `client-key-${String(100 + i).padStart(10, "0")}` }))))));
      const codes = rs.map((r) => (r as { code?: string }).code ?? "ERR");
      expect(codes.every((c) => c === "OK"), `round ${round}: ${codes.join(",")}`).toBe(true);
      expect(new Set(rs.map((r) => (r as { job_id?: string }).job_id)).size).toBe(1);
      expect(await auditLedger(admin), `round ${round}`).toEqual([]);
    }
    expect(errors).toEqual([]);
    await Promise.all(pool.map((p) => p.close()));
  });

  it("N2. a poisoned pin (untied although its job exists) cannot make the principal's creates throw: 300 refused requests, then an honest create", async () => {
    const w = await world({ quote: 40, cap: 60, docs: [doc(7300)], tag: "N2poison" });
    const c = controllerOn(w, admin);
    expect((await c.createJobFromApprovedPlan(w.request())).code).toBe("OK");
    const digest = (await admin.query<{ d: string }>("select request_digest as d from public.foundation_job_intents")).rows[0]!.d;
    await admin.exec("alter table public.foundation_job_client_keys disable trigger user");
    await admin.exec(`insert into public.foundation_job_client_keys (scoped_key, principal, request_digest, tied) values ('sha256:${"5".repeat(64)}', '${ACTOR}', '${digest}', false)`);
    await admin.exec("alter table public.foundation_job_client_keys enable trigger user");
    const thrown: string[] = [];
    for (let i = 0; i < 300; i += 1) {
      try { await c.createJobFromApprovedPlan(w.request({ clientKey: `poison-key-${String(i).padStart(6, "0")}-xxxx`, authorizationRevision: 100 + i })); }
      catch (e) { thrown.push(String((e as Error).message).slice(0, 80)); }
    }
    expect(thrown).toEqual([]);
    const fresh = await world({ quote: 40, cap: 60, docs: [doc(7301)], tag: "N2fresh" }, true);
    (fresh.store as unknown as { nextId: number }).nextId = 5000; // a second deployment's store must not mint the first one's job ids
    expect((await controllerOn(fresh, admin).createJobFromApprovedPlan(fresh.request({ clientKey: "fresh-key-000000000001" }))).code).toBe("OK");
  });

  it("LOCK. a row lock held on an APPROVAL blocks an apply that read it (the approvals lock is a real FOR UPDATE)", async () => {
    await resetLedger(admin);
    const w = await world({ tag: "LKA", docs: [doc(7400)] });
    const token = w.issued.record.tokenHash;
    const version = Number((await admin.query<{ v: number }>("select row_version::int as v from public.foundation_job_approvals where token_hash = $1", [token])).rows[0]!.v);
    const holder = scratch.open();
    const writer = open();
    await holder.exec("begin");
    await holder.exec(`select 1 from public.foundation_job_approvals where token_hash = '${token}' for update`);
    let outcome: unknown = "pending";
    const applying = sqlRpc(writer).apply({ approvals: [{ key: token, version }], intents: [] }, { approvalsInsert: [], approvalsConsume: [], intentsInsert: [], intentsUpdate: [], clientKeysInsert: [], clientKeysDelete: [], entriesInsert: [] })
      .then(() => { outcome = "ok"; }, (e: PgError) => { outcome = e; });
    try {
      expect(await waitForLockWaiter()).toBeGreaterThan(0);
      expect(outcome).toBe("pending");
    } finally { await holder.exec("commit"); }
    await applying;
    expect(outcome).toBe("ok");
    await Promise.all([holder.close(), writer.close()]);
  });

  it("LOCK. rows are locked in ONE global order (ascending key): a session that locks them in the same order never deadlocks with the apply", async () => {
    await resetLedger(admin);
    const wa = await world({ tag: "LKO1", docs: [doc(7500)] });
    const wb = await world({ tag: "LKO2", docs: [doc(7501)] }, true);
    (wb.store as unknown as { nextId: number }).nextId = 9000;
    await controllerOn(wa, admin).createJobFromApprovedPlan(wa.request({ clientKey: "client-key-0000000001" }));
    await controllerOn(wb, admin).createJobFromApprovedPlan(wb.request({ clientKey: "client-key-0000000002" }));
    const keys = (await admin.query<{ k: string; v: number }>("select logical_key as k, row_version::int as v from public.foundation_job_intents order by logical_key")).rows;
    expect(keys).toHaveLength(2);
    const [low, high] = keys;
    const holder = scratch.open();
    const writer = open();
    await holder.exec("begin");
    await holder.exec(`select 1 from public.foundation_job_intents where logical_key = '${low!.k}' for update`); // the lowest key is held
    let outcome: unknown = "pending";
    const applying = sqlRpc(writer).apply({ approvals: [], intents: [{ key: low!.k, version: low!.v }, { key: high!.k, version: high!.v }] }, { approvalsInsert: [], approvalsConsume: [], intentsInsert: [], intentsUpdate: [], clientKeysInsert: [], clientKeysDelete: [], entriesInsert: [] })
      .then(() => { outcome = "ok"; }, (e: PgError) => { outcome = e; });
    let second = "ok";
    try {
      expect(await waitForLockWaiter()).toBeGreaterThan(0); // the apply waits for the lowest key and holds NOTHING yet
      // an ascending locker takes the higher key now; if the apply had taken the high key first this is a deadlock (40P01)
      await holder.exec(`select 1 from public.foundation_job_intents where logical_key = '${high!.k}' for update`).catch((e: PgError) => { second = String(e.code ?? e.message); });
    } finally { await holder.exec("commit").catch(() => holder.exec("rollback")); }
    await applying;
    expect(second).toBe("ok");
    expect(outcome).toBe("ok");
    await Promise.all([holder.close(), writer.close()]);
  });

  // ---- R3 re-review: the two real gaps (mutants A5, A16), found by the reviewer, killed here ----
  it("R3-A5. an eviction whose snapshot said 'untied' while a creating transaction ties the pin: the apply waits, then SKIPS the pin (never raises, never deletes a tied pin)", async () => {
    await resetLedger(admin);
    await admin.exec(TIE_SQL);
    await admin.exec(`insert into public.foundation_job_client_keys (scoped_key, principal, request_digest) values ('sha256:' || r2h.h(9001), 'actor-1001', 'sha256:' || r2h.h(2001))`); // untied: no job yet
    const creator = scratch.open();
    const evictor = open();
    const scoped = `sha256:${createHash("sha256").update("r2h-9001").digest("hex")}`; // computed here: service_role may not call the r2h helpers
    await creator.exec("begin");
    await creator.exec("select r2h.mk(1001)"); // intent inserted, the pin tied, nothing committed
    const eviction = evictor.query(`select public.apply_foundation_job_ledger('{}'::jsonb, jsonb_build_object('clientKeysDelete', jsonb_build_array('${scoped}')))`)
      .then(() => "no error", (e: Error) => e.message.slice(0, 80));
    expect(await waitForLockWaiter()).toBeGreaterThan(0); // the apply is blocked on the pin's row, which the creator updated
    await creator.exec("commit");
    expect(await eviction).toBe("no error");
    expect(await pinState(9001)).toBe(true); // still there, still tied
    await Promise.all([creator.close(), evictor.close()]);
  });

  it("R3-A16. settlement.atSeq is the highest ledger sequence (max(seq)), not the row count: rolled-back transactions leave gaps and no entry of the job may carry a later sequence", async () => {
    await resetLedger(admin);
    await admin.exec(`do $$ declare b jsonb := '{"schema":"tavonel.v35.job_approval.v1","workspaceKey":"pilot-alpha","actor":"a1","quotedUnits":40,"costCapUnits":60}'; lk text; rd text := 'sha256:' || repeat('c', 64); begin
        insert into public.foundation_job_approvals (token_hash, approval_id, workspace_key, actor, binding, binding_digest) values (repeat('d', 64), 'apid_0000000001', 'pilot-alpha', 'a1', b, 'sha256:' || repeat('e', 64));
        lk := public.foundation_job_logical_key('a1', 'create_job_from_approved_plan', rd);
        insert into public.foundation_job_intents (logical_key, principal, request_digest, approval_token_hash, binding, workspace_key, document_ids, accepted_units, cap_units, authorization_revision, connector_viewer_enabled) values (lk, 'a1', rd, repeat('d', 64), b, 'pilot-alpha', array['d1'], 40, 60, 1, false);
        update public.foundation_job_approvals set state = 'consumed', consumed_by = lk where token_hash = repeat('d', 64);
        insert into public.foundation_job_ledger_entries (logical_key, kind, units, ref) values (lk, 'reserve', 40, 'accept:1');
        update public.foundation_job_intents set step = 'queued', job_id = 'cjob-' || repeat('a', 32), units = '{"u0":{"maxUnits":10,"actualUnits":null,"outcome":"open"}}' where logical_key = lk;
        for i in 1..10 loop perform nextval('public.foundation_job_ledger_entries_seq_seq'); end loop; -- what rolled-back transactions leave behind
        update public.foundation_job_intents set units = '{"u0":{"maxUnits":10,"actualUnits":10,"outcome":"accepted","code":"OK"}}', held_code = 'STOP' where logical_key = lk;
        insert into public.foundation_job_ledger_entries (logical_key, kind, units, ref) values (lk, 'incur', 10, 'unit:u0');
        update public.foundation_job_intents set settlement = '{"acceptedUnits":40,"incurredUnits":10,"releasedUnits":30,"overageUnits":0}' where logical_key = lk;
        insert into public.foundation_job_ledger_entries (logical_key, kind, units, ref) values (lk, 'reservation_release', 30, 'settle:1');
      end $$;`);
    const r = (await admin.query<{ at: number; mx: number }>("select (i.settlement->>'atSeq')::bigint at, (select max(seq)::bigint from public.foundation_job_ledger_entries where logical_key = i.logical_key and kind in ('reserve', 'incur')) mx from public.foundation_job_intents i")).rows[0]!;
    expect(Number(r.mx)).toBeGreaterThan(10);
    expect(Number(r.at)).toBeGreaterThanOrEqual(Number(r.mx));
  });

  // ---- W35-08 a50898c9: approvals of non-money operations, consumed once across connections ----
  const OPN = 5_000_000;
  const opRecord = (seed: number): OperationApprovalRecord => issueApproval({
    schema: OPERATION_APPROVAL_SCHEMA, kind: "world_transfer", workspaceKey: "pilot-alpha", transferId: `t-${seed}`, policyEpoch: 7, actor: "op-actor", expiresAtMs: OPN + 600_000,
  } as never, (size) => Buffer.from((seed * 7919 + size).toString(16).padStart(size * 2, "0"), "hex")).record as unknown as OperationApprovalRecord;
  const opReq = (r: OperationApprovalRecord, consumerKey: string): ConsumeRequest => ({
    tokenHash: r.tokenHash, consumerKey, presented: r.binding as OperationApprovalBinding, nowMs: OPN, currentPolicyEpoch: 7, principal: "op-actor",
  });
  const opSessions = async (n: number) => Array.from({ length: n }, () => open());
  const opPorts = (sessions: PsqlSession[]) => sessions.map((x) => createSqlTransferApprovals(sqlOperationRpc(x)));

  it.each([2, 4, 8, 16])("OP1. %i connections present ONE transfer approval for different transfers: exactly one consumes it, the others are told it is already consumed", async (n) => {
    for (let round = 0; round < Math.max(3, Math.floor(ROUNDS / 6)); round += 1) {
      await admin.exec("truncate public.foundation_operation_approvals");
      const record = opRecord(100 + round);
      await createSqlTransferApprovals(sqlOperationRpc(admin)).issue(record);
      const sessions = await opSessions(n);
      const answers = await Promise.all(opPorts(sessions).map(async (port, i) => { await jitter(8); return port.consume(opReq(record, `transfer-${round}-${i}`)); }));
      expect(answers.filter((a) => a.ok && !a.replay), `round ${round}`).toHaveLength(1);
      expect(answers.filter((a) => !a.ok).every((a) => !a.ok && a.code === "APPROVAL_ALREADY_CONSUMED"), JSON.stringify(answers)).toBe(true);
      const stored = await createSqlTransferApprovals(sqlOperationRpc(admin)).get(record.tokenHash);
      const winner = answers.findIndex((a) => a.ok);
      expect(stored).toMatchObject({ state: "consumed", consumedBy: `transfer-${round}-${winner}` });
      await Promise.all(sessions.map((x) => x.close()));
    }
  });

  it.each([2, 8, 16])("OP2. %i connections deliver the SAME transfer's consume (a duplicate delivery): all succeed, exactly one is the first, the rest are replays", async (n) => {
    for (let round = 0; round < 4; round += 1) {
      await admin.exec("truncate public.foundation_operation_approvals");
      const record = opRecord(200 + round);
      await createSqlTransferApprovals(sqlOperationRpc(admin)).issue(record);
      const sessions = await opSessions(n);
      const answers = await Promise.all(opPorts(sessions).map(async (port) => { await jitter(8); return port.consume(opReq(record, `transfer-same-${round}`)); }));
      expect(answers.every((a) => a.ok)).toBe(true);
      expect(answers.filter((a) => a.ok && !a.replay)).toHaveLength(1);
      await Promise.all(sessions.map((x) => x.close()));
    }
  });

  it.each([2, 6, 12])("OP3. %i connections race DIFFERENT approvals for ONE transfer: exactly one approval is consumed (unique consumed_by), the others stay issued", async (n) => {
    for (let round = 0; round < 4; round += 1) {
      await admin.exec("truncate public.foundation_operation_approvals");
      const records = Array.from({ length: n }, (_, i) => opRecord(300 + round * 50 + i));
      for (const r of records) await createSqlTransferApprovals(sqlOperationRpc(admin)).issue(r);
      const sessions = await opSessions(n);
      const answers = await Promise.all(opPorts(sessions).map(async (port, i) => { await jitter(8); return port.consume(opReq(records[i]!, "one-transfer")); }));
      expect(answers.filter((a) => a.ok && !a.replay), JSON.stringify(answers)).toHaveLength(1);
      expect(answers.filter((a) => !a.ok).every((a) => !a.ok && a.code === "CONSUMER_HAS_APPROVAL")).toBe(true);
      expect((await admin.query<{ n: number }>("select count(*)::int as n from public.foundation_operation_approvals where state = 'consumed'")).rows[0]!.n).toBe(1);
      await Promise.all(sessions.map((x) => x.close()));
    }
  });

  it("OP4. a compile approval and a transfer approval consumed at the same time on different connections do not touch each other, and the money audit is clean", async () => {
    await resetLedger(admin);
    await admin.exec("truncate public.foundation_operation_approvals");
    const w = await world({ tag: "OP4", docs: [doc(8800)] });
    const records = Array.from({ length: 6 }, (_, i) => opRecord(400 + i));
    for (const r of records) await createSqlTransferApprovals(sqlOperationRpc(admin)).issue(r);
    const sessions = await opSessions(7);
    const ports = opPorts(sessions);
    const [compile, ...transfers] = await Promise.all([
      controllerOn(w, sessions[6]!).createJobFromApprovedPlan(w.request()),
      ...records.map(async (r, i) => { await jitter(8); return ports[i]!.consume(opReq(r, `op4-${i}`)); }),
    ]);
    expect((compile as { job_id: string | null }).job_id).toBeTruthy();
    expect(transfers.every((t) => (t as { ok: boolean }).ok)).toBe(true);
    expect(await auditLedger(admin)).toEqual([]);
    expect((await admin.query<{ s: string }>("select distinct binding ->> 'schema' as s from public.foundation_job_approvals")).rows.map((r) => r.s)).toEqual(["tavonel.v35.job_approval.v1"]);
    expect(await count("foundation_operation_approvals")).toBe(6);
    await Promise.all(sessions.map((x) => x.close()));
  });


  // ---- W35-08c: the settlement sweeper on the durable ledger (keys capability), alone and together with workers, cancels, holds and revokes ----
  const keyedController = (w: Awaited<ReturnType<typeof makeWorld>>, session: PsqlSession, store?: JobStorePort, nowMs?: number) => {
    const ledger = createSqlLedger(sqlRpc(session), { boundedIntentEnumeration: true, backoffMs: () => Math.random() * 6 });
    return { ledger, authority: createJobAuthority({ ledger, store: store ?? w.store.port(new Crasher()), authority: w.authority.port(new Crasher()), now: () => nowMs ?? w.clock.nowMs }) };
  };
  const dyingStore = (w: Awaited<ReturnType<typeof makeWorld>>): JobStorePort => ({ ...w.store.port(new Crasher()), enqueue: async () => { throw new SimulatedCrash("before enqueue"); } });
  /** One more approval on the same ledger; `orphan` makes its creation die between the reservation and the job. */
  const addJob = async (n: number, options: { orphan?: boolean; nowMs?: number } = {}) => {
    const w = await world({ quote: 40, cap: 60, docs: [doc(9500 + n)], tag: `SW${n}`, nowMs: options.nowMs }, true);
    (w.store as unknown as { nextId: number }).nextId = 10_000 * (n + 1);
    const clientKey = `client-key-sw-${String(n).padStart(8, "0")}`;
    const { authority } = keyedController(w, admin, options.orphan ? dyingStore(w) : undefined);
    if (options.orphan) await expect(authority.createJobFromApprovedPlan(w.request({ clientKey }))).rejects.toThrow("before enqueue");
    else await authority.createJobFromApprovedPlan(w.request({ clientKey }));
    return w;
  };
  const releasesOf = async () => (await admin.query<{ logical_key: string; n: number }>("select logical_key, count(*)::int as n from public.foundation_job_ledger_entries where kind = 'reservation_release' group by 1")).rows;

  it.each([2, 8, 16, 32])("SW1. %i concurrent sweepers (paginated keys) over 12 orphaned reservations release each exactly once", async (sweepers) => {
    for (let round = 0; round < 3; round += 1) {
      await resetLedger(admin);
      const orphans: Array<Awaited<ReturnType<typeof addJob>>> = [];
      for (let i = 0; i < 12; i += 1) orphans.push(await addJob(i, { orphan: true }));
      const running = await addJob(50, { nowMs: orphans[0]!.clock.nowMs + 20 * SWEEP_GRACE_MS });
      const at = orphans[0]!.binding.expiresAtMs + SWEEP_GRACE_MS + 1;
      const sessions = Array.from({ length: sweepers }, open);
      const results = await Promise.all(sessions.map(async (session) => {
        await jitter(10);
        const { ledger, authority } = keyedController(orphans[0]!, session, undefined, at);
        return sweepOpenIntents(authority, ledger, { nowMs: at, pageSize: 4, maxPages: 20 });
      }));
      expect(results.every((r) => r.ok), JSON.stringify(results.map((r) => r.code))).toBe(true);
      expect(results.reduce((n, r) => n + r.actions.filter((a) => a.action === "released_orphan_reservation").length, 0), `round ${round}`).toBe(12);
      const releases = await releasesOf();
      expect(releases).toHaveLength(12);
      expect(releases.every((r) => r.n === 1)).toBe(true);
      expect(Number((await admin.query<{ n: number }>("select count(*)::int as n from public.foundation_job_intents where settlement is null")).rows[0]!.n)).toBe(1); // only the running job is open
      expect(running.clock.nowMs).toBeGreaterThan(at);
      expect(await auditLedger(admin), `round ${round}`).toEqual([]);
      await Promise.all(sessions.map((x) => x.close()));
    }
  });

  it("SW1b. two sweepers racing over the same keys never give up: contention is retried inside the port, so no sweeper skips an orphan another one was touching", async () => {
    let skipped = 0;
    for (let round = 0; round < 6; round += 1) {
      await resetLedger(admin);
      const orphans: Array<Awaited<ReturnType<typeof addJob>>> = [];
      for (let i = 0; i < 6; i += 1) orphans.push(await addJob(i, { orphan: true }));
      const at = orphans[0]!.binding.expiresAtMs + SWEEP_GRACE_MS + 1;
      const sessions = [open(), open()];
      const results = await Promise.all(sessions.map((session) => { const { ledger, authority } = keyedController(orphans[0]!, session, undefined, at); return sweepOpenIntents(authority, ledger, { nowMs: at, pageSize: 6 }); }));
      skipped += results.reduce((n, r) => n + r.skipped, 0);
      expect(results.reduce((n, r) => n + r.actions.length, 0)).toBe(6);
      expect(await auditLedger(admin)).toEqual([]);
      await Promise.all(sessions.map((x) => x.close()));
    }
    expect(skipped).toBe(0);
  });

  it.each([4, 16])("SW2. %i concurrent runs of the UNCHANGED sweeper (sweepOrphans({ nowMs }), no keys) release each orphan exactly once", async (sweepers) => {
    await resetLedger(admin);
    const orphans: Array<Awaited<ReturnType<typeof addJob>>> = [];
    for (let i = 0; i < 10; i += 1) orphans.push(await addJob(i, { orphan: true }));
    const at = orphans[0]!.binding.expiresAtMs + SWEEP_GRACE_MS + 1;
    const sessions = Array.from({ length: sweepers }, open);
    const results = await Promise.all(sessions.map(async (session) => { await jitter(10); return keyedController(orphans[0]!, session, undefined, at).authority.sweepOrphans({ nowMs: at }); }));
    expect(results.every((r) => r.ok)).toBe(true);
    expect(results.reduce((n, r) => n + r.actions.length, 0)).toBe(10);
    expect((await releasesOf()).every((r) => r.n === 1)).toBe(true);
    expect(await releasesOf()).toHaveLength(10);
    expect(await auditLedger(admin)).toEqual([]);
    await Promise.all(sessions.map((x) => x.close()));
  });

  const COMBINED_ROUNDS = Number(process.env.V35_COMBINED_ROUNDS ?? 4);
  const COMBINED_SEEDS = (process.env.V35_COMBINED_SEEDS ?? "5").split(",").map(Number);
  it.each(COMBINED_SEEDS)("COMBINED (seed %i). 08c worker runs + sweepers + cancel / hold / revoke / epoch change racing over 36 connections: every orphan released once, the money audit and checkLedgerInvariants clean after every round", async (seed) => {
    const rand = prng(seed);
    const pool = Array.from({ length: 36 }, open);
    const errors: string[] = [];
    const g = guarded(errors);
    const stats = { rounds: 0, jobs: 0, orphans: 0, swept: 0, accepted: 0 };
    for (let round = 0; round < COMBINED_ROUNDS; round += 1) {
      await resetLedger(admin);
      const orphans: Array<Awaited<ReturnType<typeof addJob>>> = [];
      for (let i = 0; i < 3; i += 1) orphans.push(await addJob(i, { orphan: true }));
      const at = orphans[0]!.binding.expiresAtMs + SWEEP_GRACE_MS + 1;
      const jobs: Array<{ w: Awaited<ReturnType<typeof makeWorld>>; jobId: string }> = [];
      for (let i = 0; i < 5; i += 1) {
        const w = await addJob(20 + i, { nowMs: at + 20 * SWEEP_GRACE_MS });
        const jobId = [...w.store.jobs.keys()][0]!;
        jobs.push({ w, jobId });
      }
      let s = 0;
      const on = (w: (typeof jobs)[number]["w"]) => keyedController(w, pool[s++ % pool.length]!).authority;
      const actors: Array<() => Promise<unknown>> = [];
      for (const { w, jobId } of jobs) {
        const P = { principal: ACTOR, jobId };
        // the 08c worker's conversation, delivered twice (a redelivered tick): phase, open the run unit, close it with the measured cost, record the candidate
        const run = (units: number) => { const c = on(w); return async () => {
          const phase = await c.jobPhase(jobId);
          if (phase.phase !== "open" && phase.phase !== "candidate") return phase;
          const unitId = `run-${jobId}`;
          const begun = await c.beginUnit({ jobId, unitId, maxUnits: 20 });
          if (!begun.proceed && begun.code !== "UNIT_ALREADY_CLOSED") return begun;
          const done = await c.completeUnit({ jobId, unitId, actualUnits: units });
          if (done.accepted) return c.recordCandidate({ jobId, candidateDigest: `sha256:${"c".repeat(64)}` });
          return done;
        }; };
        actors.push(run(20), run(20), run(10));
        if (rand() < 0.5) actors.push(() => on(w).cancelJob(P));
        if (rand() < 0.4) actors.push(async () => { w.authority.deny.add("before_core"); return "revoke"; });
        if (rand() < 0.3) actors.push(async () => { w.authority.epoch = 8; return "epoch"; });
        actors.push(() => on(w).readJobStatus(P), () => on(w).readJobStatus(P));
      }
      // four paginated sweepers and two keyless ones, all at once
      for (let k = 0; k < 4; k += 1) actors.push(async () => { const { ledger, authority } = keyedController(orphans[0]!, pool[s++ % pool.length]!, undefined, at); return sweepOpenIntents(authority, ledger, { nowMs: at, pageSize: 3, maxPages: 10 }); });
      for (let k = 0; k < 2; k += 1) actors.push(async () => keyedController(orphans[0]!, pool[s++ % pool.length]!, undefined, at).authority.sweepOrphans({ nowMs: at }));
      const delays = actors.map(() => Math.floor(rand() * 30));
      const done = await Promise.all(actors.map((fn, i) => new Promise((r) => setTimeout(r, delays[i]!)).then(() => g(fn))));
      expect(done.filter((d) => (d as { error?: string }).error?.includes("JOB_UNIT_AFTER_STOP")), "the controller refuses first").toEqual([]);
      for (const { w, jobId } of jobs) await g(() => on(w).readJobStatus({ principal: ACTOR, jobId })); // settle what is settleable
      const last = keyedController(orphans[0]!, admin, undefined, at);
      await g(() => sweepOpenIntents(last.authority, last.ledger, { nowMs: at }));
      const releases = await releasesOf();
      expect(releases.every((r) => r.n === 1), "no reservation released twice").toBe(true);
      const settledOrphans = Number((await admin.query<{ n: number }>("select count(*)::int as n from public.foundation_job_intents where job_id is null and settlement is not null")).rows[0]!.n);
      expect(settledOrphans, `seed ${seed} round ${round}: every orphan released`).toBe(3);
      expect(await auditLedger(admin), `seed ${seed} round ${round}`).toEqual([]);
      stats.rounds += 1; stats.jobs += jobs.length; stats.orphans += 3; stats.swept += settledOrphans;
      stats.accepted += Number((await admin.query<{ n: number }>("select count(*)::int as n from public.foundation_job_ledger_entries where kind = 'incur' and units > 0")).rows[0]!.n);
    }
    expect(errors).toEqual([]);
    console.log(JSON.stringify({ event: "w35-08b-realpg-combined", seed, connections: 36, ...stats }));
    await Promise.all(pool.map((p) => p.close()));
  });

});
