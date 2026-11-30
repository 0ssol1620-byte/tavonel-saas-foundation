import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { createJobAuthority } from "./compile-job-v35";
import { createSqlLedger } from "./compile-job-ledger-sql";
import { auditLedger } from "./compile-job-ledger-sql-audit";
import { checkLedgerInvariants } from "./compile-job-v35-invariants";
import { ACTOR, Crasher, applyUp, doc, makeWorld, openDb, pgliteRpc, resetLedger, sqlSnapshot, sqlWorldLedger } from "./compile-job-ledger-sql-testkit";

/*
  W35-08b, independent re-review R2 (N1, N2) on PGlite.

  N1 (money): a unit begun after the job was cancelled/held AND settled would charge an incur the settlement never saw
  (reserve 40, released 30, incur 10 + 10 => 50). The controller defect is W35-08's; this layer must not let the database
  accept it either. These tests assert the MONEY OUTCOME (the audit is clean and no unit is open on a settled job), so they
  hold whether the controller answers `proceed: false` (after its own fix) or the database refuses the write.

  N2 (availability): a client-key pin left `tied = false` while its job exists must never make a later create throw.
*/

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

let db: PGlite;
beforeAll(async () => { db = await openDb(); await applyUp(db); }, 60_000);
afterAll(async () => { await db.close(); });
beforeEach(async () => { await resetLedger(db); });

const rows = async (sql: string) => (await db.query(sql)).rows as Array<Record<string, unknown>>;
const world = async (options: Parameters<typeof makeWorld>[1] = {}) => makeWorld(await sqlWorldLedger(db), options);
const controllerOn = (w: Awaited<ReturnType<typeof makeWorld>>) => {
  const crasher = new Crasher();
  return createJobAuthority({ ledger: createSqlLedger(pgliteRpc(db)), store: w.store.port(crasher), authority: w.authority.port(crasher), now: () => w.clock.nowMs });
};
const asRefusal = (e: unknown) => ({ proceed: false as const, code: `THROWN ${String((e as Error).message).slice(0, 80)}` });

describe("the money audit itself is not vacuous", () => {
  it("is clean on an honest job and names each broken invariant when the state is corrupted (triggers off)", async () => {
    const w = await world({ quote: 40, cap: 60, docs: [doc(9001)], tag: "audit" });
    const c = controllerOn(w);
    const jobId = (await c.createJobFromApprovedPlan(w.request())).job_id!;
    await c.beginUnit({ jobId, unitId: "u0", maxUnits: 10 });
    await c.completeUnit({ jobId, unitId: "u0", actualUnits: 10 });
    await c.cancelJob({ principal: ACTOR, jobId });
    await c.readJobStatus({ principal: ACTOR, jobId }); // settles: incur 10, release 30
    expect(await auditLedger(db)).toEqual([]);

    const key = (await rows("select logical_key from public.foundation_job_intents"))[0]!.logical_key as string;
    const broken = async (label: string, sql: string) => {
      await db.exec("alter table public.foundation_job_intents disable trigger user; alter table public.foundation_job_ledger_entries disable trigger user; alter table public.foundation_job_client_keys disable trigger user;");
      await db.exec("begin");
      try {
        await db.exec(sql);
        expect((await auditLedger(db)).map((v) => v.v.split(" ")[0]), label).toContain(label);
      } finally {
        await db.exec("rollback");
        await db.exec("alter table public.foundation_job_intents enable trigger user; alter table public.foundation_job_ledger_entries enable trigger user; alter table public.foundation_job_client_keys enable trigger user;");
      }
    };
    // a unit begun after settlement and charged: reserve 40 - incur 20 - release 30 <> 0, and the settlement record no longer equals the entries
    await broken("V4", `update public.foundation_job_intents set units = units || '{"u1":{"maxUnits":10,"actualUnits":10,"outcome":"accepted","code":"OK"}}'::jsonb;
      insert into public.foundation_job_ledger_entries (logical_key, kind, units, ref) values ('${key}', 'incur', 10, 'unit:u1');`);
    await broken("V12", `update public.foundation_job_intents set units = units || '{"u1":{"maxUnits":10,"actualUnits":null,"outcome":"open"}}'::jsonb;`);
    await broken("V2", `update public.foundation_job_intents set units = units || '{"u1":{"maxUnits":10,"actualUnits":10,"outcome":"accepted","code":"OK"}}'::jsonb;`); // closed with no incur
    await broken("V10", `update public.foundation_job_intents set units = jsonb_set(units, '{u0,code}', 'null'::jsonb);`);
    await broken("V11", `insert into public.foundation_job_client_keys (scoped_key, principal, request_digest, tied)
      select 'sha256:' || repeat('7', 64), principal, request_digest, false from public.foundation_job_intents;`);
    await broken("V1", `update public.foundation_job_ledger_entries set units = 41 where kind = 'reserve';`);
  });
});

describe("N1: a unit cannot be begun after the job stopped (cancel / hold / failure / settlement)", () => {
  async function lateBegin(stop: "cancel-and-settle" | "hold") {
    const w = await world({ quote: 40, cap: 60, docs: [doc(9100 + (stop === "hold" ? 1 : 0))], tag: `late-${stop}` });
    const c0 = controllerOn(w);
    const jobId = (await c0.createJobFromApprovedPlan(w.request())).job_id!;
    expect((await c0.beginUnit({ jobId, unitId: "u0", maxUnits: 10 })).proceed).toBe(true);
    expect((await c0.completeUnit({ jobId, unitId: "u0", actualUnits: 10 })).accepted).toBe(true);
    let entered!: () => void;
    const inside = new Promise<void>((r) => { entered = r; });
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    w.authority.beforeAnswer = async (phase) => { if (phase === "before_core") { w.authority.beforeAnswer = null; entered(); await gate; } return undefined; };
    const late = controllerOn(w).beginUnit({ jobId, unitId: "u1", maxUnits: 10 }).catch(asRefusal); // passed every pre-check, now parked inside the permission check
    await inside;
    if (stop === "cancel-and-settle") {
      await c0.cancelJob({ principal: ACTOR, jobId });
      expect((await c0.readJobStatus({ principal: ACTOR, jobId })).charge.settlement).toBe("settled"); // released 30, incurred 10
    } else {
      w.authority.epoch = 8;
      await c0.beginUnit({ jobId, unitId: "u2", maxUnits: 10 }); // sees the new epoch and holds the job
      await c0.readJobStatus({ principal: ACTOR, jobId });
    }
    release();
    const begun = await late;
    let completed: unknown = null;
    if (begun.proceed) completed = await c0.completeUnit({ jobId, unitId: "u1", actualUnits: 10 });
    await c0.readJobStatus({ principal: ACTOR, jobId });
    return { begun, completed };
  }

  it("the deterministic reviewer scenario: a begin parked before the cancel lands after the settlement and does not become a charge", async () => {
    const { begun } = await lateBegin("cancel-and-settle");
    expect(begun.proceed).toBe(false);
    expect(await auditLedger(db)).toEqual([]);
    const units = Object.keys(Object.values((await sqlSnapshot(db)).intents)[0]!.units);
    expect(units).toEqual(["u0"]); // no u1 on a settled job
    const entries = (await sqlSnapshot(db)).entries;
    expect(entries.filter((e) => e.kind === "incur")).toHaveLength(1);
  });

  it("the same race against a hold (policy epoch change): no unit opens after the hold, the audit is clean", async () => {
    const { begun } = await lateBegin("hold");
    expect(begun.proceed).toBe(false);
    expect(await auditLedger(db)).toEqual([]);
    expect(Object.keys(Object.values((await sqlSnapshot(db)).intents)[0]!.units)).toEqual(["u0"]);
  });
});

describe("N2: a poisoned pin (untied although its job exists) never makes a create throw", () => {
  it("270 refused requests after one poisoned pin: zero throws, a fresh honest create succeeds, no new untied pin over a job", async () => {
    const w = await world({ quote: 40, cap: 60, docs: [doc(9200)], tag: "poison" });
    const c = controllerOn(w);
    expect((await c.createJobFromApprovedPlan(w.request())).code).toBe("OK");
    const digest = (await rows("select request_digest from public.foundation_job_intents"))[0]!.request_digest as string;
    // the state a two-session tie race used to leave behind, installed directly (triggers off only so the poison can be written)
    await db.exec("alter table public.foundation_job_client_keys disable trigger user");
    await db.query("insert into public.foundation_job_client_keys (scoped_key, principal, request_digest, tied) values ($1, $2, $3, false)", [`sha256:${"5".repeat(64)}`, ACTOR, digest]);
    await db.exec("alter table public.foundation_job_client_keys enable trigger user");
    const thrown: string[] = [];
    for (let i = 0; i < 270; i += 1) {
      try { await c.createJobFromApprovedPlan(w.request({ clientKey: `poison-key-${String(i).padStart(6, "0")}-xxxx`, authorizationRevision: 100 + i })); }
      catch (e) { thrown.push(String((e as Error).message).slice(0, 80)); }
    }
    expect(thrown).toEqual([]);
    const fresh = await makeWorld({ ledger: createSqlLedger(pgliteRpc(db)), snapshot: () => sqlSnapshot(db) }, { quote: 40, cap: 60, docs: [doc(9201)], tag: "poison-fresh" });
    (fresh.store as unknown as { nextId: number }).nextId = 5000; // a second deployment's store must not mint the first one's job ids
    expect((await controllerOn(fresh).createJobFromApprovedPlan(fresh.request({ clientKey: "fresh-key-000000000001" }))).code).toBe("OK");
    // the legacy poisoned pin itself is never offered for eviction, so it stays as it was: harmless (a replay by its key still finds the job); no NEW untied pin appeared
    expect((await auditLedger(db)).filter((v) => v.v.startsWith("V11")).map((v) => v.logical_key)).toEqual([`sha256:${"5".repeat(64)}`]);
  });
});

describe("the read set: a row that was only READ is locked and version-checked like a row that was written", () => {
  it("a transaction that reads intent B and writes intent A is told B moved, and decides again on B's committed state", async () => {
    const wa = await world({ quote: 40, cap: 60, docs: [doc(9300)], tag: "rs-a" });
    const wb = await makeWorld({ ledger: createSqlLedger(pgliteRpc(db)), snapshot: () => sqlSnapshot(db) }, { quote: 40, cap: 60, docs: [doc(9301)], tag: "rs-b" });
    (wb.store as unknown as { nextId: number }).nextId = 5000;
    await controllerOn(wa).createJobFromApprovedPlan(wa.request({ clientKey: "client-key-0000000001" }));
    await controllerOn(wb).createJobFromApprovedPlan(wb.request({ clientKey: "client-key-0000000002" }));
    const keyOf = async (jobId: string) => (await rows(`select logical_key from public.foundation_job_intents where job_id = '${jobId}'`))[0]!.logical_key as string;
    const [ja, jb] = [...wa.store.jobs.keys(), ...wb.store.jobs.keys()] as string[];
    const [kA, kB] = [await keyOf(ja!), await keyOf(jb!)];
    const attempts: number[] = [];
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let reached!: () => void;
    const atApply = new Promise<void>((resolve) => { reached = resolve; });
    const slow = createSqlLedger(pgliteRpc(db), { beforeApply: async (attempt) => { attempts.push(attempt); if (attempt === 1) { reached(); await held; } } });
    const first = slow.transact((s) => { s.intents[kA]!.heldCode = s.intents[kB]!.cancelRequested ? "B_WAS_CANCELLED" : "B_WAS_LIVE"; });
    await atApply; // the slow transaction has read B (live) and decided to write A
    await createSqlLedger(pgliteRpc(db)).transact((s) => { s.intents[kB]!.cancelRequested = true; }); // B moves
    release();
    await first;
    expect(attempts).toEqual([1, 2]); // refused as stale, run again on B's committed row
    expect((await rows(`select held_code from public.foundation_job_intents where logical_key = '${kA}'`))[0]!.held_code).toBe("B_WAS_CANCELLED");
  });
});

describe("N1 chaos on PGlite (interleaved at every await): the money audit is clean after every round", () => {
  it("completions x cancel x revoke x epoch change x hold x begin+complete x status x completeJob, 12 rounds, 24 actors", async () => {
    const errors: string[] = [];
    const g = async (fn: () => Promise<unknown>) => { try { return await fn(); } catch (e) { const m = String((e as Error).message).slice(0, 120); if (!/JOB_UNIT_AFTER_STOP/.test(m)) errors.push(m); return null; } };
    const jitter = (max: number) => new Promise((r) => setTimeout(r, Math.floor(Math.random() * max)));
    for (let round = 0; round < 12; round += 1) {
      const w = await world({ quote: 40, cap: 60, docs: [doc(9400 + round)], tag: `chaos${round}` });
      const jobId = (await controllerOn(w).createJobFromApprovedPlan(w.request())).job_id!;
      for (const id of ["u0", "u1", "u2"]) await controllerOn(w).beginUnit({ jobId, unitId: id, maxUnits: 10 });
      w.authority.onCall = (phase) => { if (phase === "after_core" && Math.random() < 0.3) w.authority.deny.add("after_core"); else w.authority.deny.delete("after_core"); };
      const P = { principal: ACTOR, jobId };
      const actors: Array<(c: ReturnType<typeof controllerOn>) => Promise<unknown>> = [
        ...Array.from({ length: 5 }, () => (c: ReturnType<typeof controllerOn>) => c.completeUnit({ jobId, unitId: "u0", actualUnits: 10 })),
        ...Array.from({ length: 4 }, () => (c: ReturnType<typeof controllerOn>) => c.completeUnit({ jobId, unitId: "u1", actualUnits: 8 })),
        ...Array.from({ length: 2 }, () => (c: ReturnType<typeof controllerOn>) => c.completeUnit({ jobId, unitId: "u2", actualUnits: 12 })),
        ...Array.from({ length: 3 }, () => (c: ReturnType<typeof controllerOn>) => c.cancelJob(P)),
        ...Array.from({ length: 3 }, () => (c: ReturnType<typeof controllerOn>) => c.readJobStatus(P)),
        ...Array.from({ length: 3 }, () => async (c: ReturnType<typeof controllerOn>) => { const r = await c.beginUnit({ jobId, unitId: "u3", maxUnits: 10 }); if (r.proceed) await c.completeUnit({ jobId, unitId: "u3", actualUnits: 10 }); return r; }),
        ...Array.from({ length: 2 }, () => (c: ReturnType<typeof controllerOn>) => c.completeJob({ jobId, candidateDigest: `sha256:${"c".repeat(64)}`, reviewRequired: false })),
        () => { w.authority.epoch = 8; return Promise.resolve("epoch"); },
      ];
      if (round % 2) actors.pop();
      await Promise.all(actors.map((fn) => jitter(15).then(() => g(() => fn(controllerOn(w))))));
      await g(() => controllerOn(w).readJobStatus(P));
      expect(await auditLedger(db), `round ${round}`).toEqual([]);
    }
    expect(errors).toEqual([]);
  });
});

describe("W35-08 N1: the pure invariant check (checkLedgerInvariants) holds on state LOADED FROM SQL", () => {
  it("with other jobs' entries in the ledger, a settled job still satisfies V7 (settlement.atSeq is on the database's sequence, not a local count)", async () => {
    const wa = await world({ quote: 40, cap: 60, docs: [doc(9500)], tag: "inv-a" });
    const ca = controllerOn(wa);
    const jobA = (await ca.createJobFromApprovedPlan(wa.request({ clientKey: "client-key-0000000001" }))).job_id!;
    await ca.beginUnit({ jobId: jobA, unitId: "u0", maxUnits: 10 });
    await ca.completeUnit({ jobId: jobA, unitId: "u0", actualUnits: 10 }); // job A already wrote two entries: the next job's entries start at sequence 3
    const wb = await makeWorld({ ledger: createSqlLedger(pgliteRpc(db)), snapshot: () => sqlSnapshot(db) }, { quote: 40, cap: 60, docs: [doc(9501)], tag: "inv-b" });
    (wb.store as unknown as { nextId: number }).nextId = 5000;
    const c = controllerOn(wb);
    const jobId = (await c.createJobFromApprovedPlan(wb.request({ clientKey: "client-key-0000000002" }))).job_id!;
    await c.beginUnit({ jobId, unitId: "u0", maxUnits: 10 });
    await c.completeUnit({ jobId, unitId: "u0", actualUnits: 10 });
    await c.cancelJob({ principal: ACTOR, jobId });
    expect((await c.readJobStatus({ principal: ACTOR, jobId })).charge.settlement).toBe("settled");
    const state = await sqlSnapshot(db);
    const settled = Object.values(state.intents).find((i) => i.jobId === jobId)!.settlement!;
    expect(typeof settled.atSeq).toBe("number");
    expect(checkLedgerInvariants(state)).toEqual([]);
    expect(await auditLedger(db)).toEqual([]);
  });
});
