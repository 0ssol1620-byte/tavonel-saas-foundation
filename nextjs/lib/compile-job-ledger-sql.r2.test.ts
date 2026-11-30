import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { createJobAuthority } from "./compile-job-v35";
import { createSqlLedger } from "./compile-job-ledger-sql";
import { auditLedger } from "./compile-job-ledger-sql-audit";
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
  it("270 refused requests after one poisoned pin: zero throws, a fresh honest create succeeds, no untied pin is left over a job", async () => {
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
    expect((await controllerOn(fresh).createJobFromApprovedPlan(fresh.request({ clientKey: "fresh-key-000000000001" }))).code).toBe("OK");
    expect((await auditLedger(db)).filter((v) => v.v.startsWith("V11"))).toEqual([]);
  });
});
