import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createJobAuthority } from "./compile-job-v35";
import { type LedgerDiff, type LedgerRpc, type ReadSet, createSqlLedger } from "./compile-job-ledger-sql";
import { PgError, PsqlSession, openScratchDatabase, parseLocalPgUrl } from "./compile-job-ledger-sql-psql";
import {
  ACTOR, Crasher, ROLES_SQL, applyDown, applyUp, doc, makeWorld, resetLedger, sqlRpc, sqlSnapshot, sqlWorldLedger,
} from "./compile-job-ledger-sql-testkit";
import { sha256 } from "./native-world-reduction-contract";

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
  });
  afterAll(async () => { await scratch?.drop(); });

  const count = async (table: string) => Number((await admin.query<{ n: number }>(`select count(*)::int as n from public.${table}`)).rows[0]!.n);
  /** A fresh world on an EMPTY ledger (the ledger is reset), or, with keep, one more approval beside what is already there. */
  const world = async (opts: Parameters<typeof makeWorld>[1] = {}, keep = false) =>
    makeWorld(keep ? { ledger: createSqlLedger(sqlRpc(admin)), snapshot: () => sqlSnapshot(admin) } : await sqlWorldLedger(admin), opts);
  const controllerOn = (w: Awaited<ReturnType<typeof makeWorld>>, session: PsqlSession, ledger = createSqlLedger(sqlRpc(session), { backoffMs: () => Math.random() * 6 })) =>
    createJobAuthority({ ledger, store: w.store.port(new Crasher()), authority: w.authority.port(new Crasher()), now: () => w.clock.nowMs });
  const unexpected: unknown[] = [];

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
  const isDoubleClose = (e: unknown) => /JOB_UNIT_CLOSED_FIXED/.test(String((e as Error)?.message ?? e));
  void isDoubleClose;

  it("C. cancel / revoke / begin / complete x2 / completeJob racing on one job over five connections keep every charge invariant (two deliveries of one completion included: zero errors)", async () => {
    const outcomes: Record<string, number> = {};
    let doubleCloses = 0;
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
      for (const r of settled) if (r.status === "rejected") unexpected.push(r.reason);
      await controllerOn(w, admin).readJobStatus({ principal: ACTOR, jobId }).catch((e) => { unexpected.push(e); }); // settles whatever is settleable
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
    expect(doubleCloses).toBe(0);
    console.log(JSON.stringify({ event: "w35-08b-realpg-race-C", rounds: ROUNDS, outcomes, doubleCloseRefusals: doubleCloses }));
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
      expect(settled.filter((r) => r.status === "rejected").map((r) => (r as PromiseRejectedResult).reason), `round ${round}`).toEqual([]);
      const entries = (await sqlSnapshot(admin)).entries;
      expect(entries.filter((x) => x.kind === "reserve")).toHaveLength(1);
      expect(entries.filter((x) => x.kind === "incur").length).toBeLessThanOrEqual(2);
      await Promise.all(sessions.map((s) => s.close()));
    }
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
});
