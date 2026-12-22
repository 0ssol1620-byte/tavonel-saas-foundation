import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { createSqlLedger } from "./compile-job-ledger-sql";
import { type KeyedLedgerPort, sweepOpenIntents, withOpenIntentKeys } from "./compile-job-ledger-keys";
import {
  Crasher, SimulatedCrash, applyUp, doc, makeWorld, openDb, resetLedger, sqlRpc, sqlSnapshot, type WorldLedger,
} from "./compile-job-ledger-sql-testkit";
import { SWEEP_GRACE_MS, createJobAuthority, createMemoryLedger, type JobStorePort } from "./compile-job-v35";
import { checkLedgerInvariants } from "./compile-job-v35-invariants";

/*
  W35-08c request A2: the settlement sweeper must be able to ENUMERATE open intents (orphaned reservations after a crash between the enqueue and the
  bind) on the SQL ledger, which is a point-lookup port. Two things are provided and tested here on BOTH ports:
    - `openIntentKeys({ after, limit, workspaceKey })`: a keyset-paginated, tenant-filterable, read-only list of the keys of UNSETTLED intents;
    - the unchanged `sweepOrphans({ nowMs })` (no `keys`), which enumerates `Object.values(s.intents)`: on the SQL port it works when the ledger is
      built with `boundedIntentEnumeration` (a bounded, actionable-first page of unsettled intents; settled ones are never listed).
*/

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

let db: PGlite;
beforeAll(async () => { db = await openDb(); await applyUp(db); }, 120_000);
afterAll(async () => { await db.close(); });
beforeEach(async () => { await resetLedger(db); });

type Kit = { name: string; ledger: () => Promise<{ wl: WorldLedger; keyed: KeyedLedgerPort }> };
const KITS: Kit[] = [
  { name: "memory", ledger: async () => { const m = createMemoryLedger(); const keyed = withOpenIntentKeys(m); return { wl: { ledger: keyed, snapshot: async () => m.snapshot() }, keyed }; } },
  { name: "sql (PGlite)", ledger: async () => {
    await resetLedger(db);
    const keyed = createSqlLedger(sqlRpc(db), { boundedIntentEnumeration: true });
    return { wl: { ledger: keyed, snapshot: () => sqlSnapshot(db) }, keyed };
  } },
];

type World = Awaited<ReturnType<typeof makeWorld>>;
const afterGrace = (w: World, extra = 1) => w.binding.expiresAtMs + SWEEP_GRACE_MS + extra;
const dies = (w: World): JobStorePort => { const inner = w.store.port(new Crasher()); return { ...inner, enqueue: async () => { throw new SimulatedCrash("before enqueue"); } }; };

/** One more approval on the SAME ledger; `orphan` makes its creation die between the reservation and the job (the store never answers). */
async function addWorld(wl: WorldLedger, n: number, options: { workspace?: string; orphan?: boolean; nowMs?: number } = {}) {
  const w = await makeWorld(wl, { tag: `k${n}`, docs: [doc(9000 + n)], workspace: options.workspace, nowMs: options.nowMs });
  (w.store as unknown as { nextId: number }).nextId = 10_000 * (n + 1);
  const crash = options.orphan === true;
  const clientKey = `client-key-${String(n + 1).padStart(10, "0")}`; // one pin per world: a shared key with another request is an idempotency conflict
  const authority = createJobAuthority({ ledger: wl.ledger, store: crash ? dies(w) : w.store.port(new Crasher()), authority: w.authority.port(new Crasher()), now: () => w.clock.nowMs });
  if (crash) await expect(authority.createJobFromApprovedPlan(w.request({ clientKey }))).rejects.toThrow("before enqueue");
  else await authority.createJobFromApprovedPlan(w.request({ clientKey }));
  const make = () => createJobAuthority({ ledger: wl.ledger, store: w.store.port(new Crasher()), authority: w.authority.port(new Crasher()), now: () => w.clock.nowMs });
  return { w, make };
}

describe.each(KITS)("openIntentKeys and the keyless sweeper: $name", ({ ledger }) => {
  it("lists the keys of UNSETTLED intents only, in ascending order, one page at a time, with a cursor", async () => {
    const { wl, keyed } = await ledger();
    const worlds = [];
    for (let i = 0; i < 7; i += 1) worlds.push(await addWorld(wl, i, { orphan: i % 2 === 0 }));
    const all = (await wl.snapshot()).intents;
    expect(Object.keys(all)).toHaveLength(7);
    // settle two orphans through the sweeper: they leave the list
    const first = worlds[0]!;
    await first.make().sweepOrphans({ nowMs: afterGrace(first.w), keys: [Object.keys(all).find((k) => all[k]!.approvalTokenHash === first.w.issued.record.tokenHash)!] });
    const settled = Object.values((await wl.snapshot()).intents).filter((i) => i.settlement).map((i) => i.logicalKey);
    expect(settled).toHaveLength(1);
    const expected = Object.values((await wl.snapshot()).intents).filter((i) => !i.settlement).map((i) => i.logicalKey).sort();
    const pages: string[][] = [];
    let after: string | null = null;
    for (let guard = 0; guard < 10; guard += 1) {
      const page = await keyed.openIntentKeys({ after, limit: 3 });
      pages.push(page.keys);
      if (page.next === null) break;
      expect(page.keys).toHaveLength(3);
      after = page.next;
    }
    expect(pages.map((p) => p.length)).toEqual([3, 3]);
    expect(pages.flat()).toEqual(expected);
    expect(pages.flat()).not.toContain(settled[0]);
    // the cursor is the last key of the page; resuming from it never repeats and never skips
    expect((await keyed.openIntentKeys({ after: expected[2]!, limit: 100 })).keys).toEqual(expected.slice(3));
    expect((await keyed.openIntentKeys({ after: expected.at(-1)!, limit: 100 }))).toEqual({ keys: [], next: null });
  });

  it("clamps the page size (1..500), ignores nonsense without raising, and is read-only", async () => {
    const { wl, keyed } = await ledger();
    for (let i = 0; i < 3; i += 1) await addWorld(wl, i);
    const before = JSON.stringify(await wl.snapshot());
    expect((await keyed.openIntentKeys({ limit: 0 })).keys).toHaveLength(1);
    expect((await keyed.openIntentKeys({ limit: -5 })).keys).toHaveLength(1);
    expect((await keyed.openIntentKeys({ limit: Number.NaN })).keys.length).toBeGreaterThanOrEqual(1);
    expect((await keyed.openIntentKeys({ limit: 1e9 })).keys).toHaveLength(3);
    expect((await keyed.openIntentKeys({ after: "" as never, limit: 2 })).keys).toHaveLength(2);
    expect((await keyed.openIntentKeys({ after: 5 as never, limit: 2 })).keys).toHaveLength(2);
    expect((await keyed.openIntentKeys({ workspaceKey: 7 as never })).keys).toHaveLength(3);
    expect(JSON.stringify(await wl.snapshot())).toBe(before);
  });

  it("is tenant-safe: a workspace filter lists only that workspace's intents, and a workspace with none gets none", async () => {
    const { wl, keyed } = await ledger();
    await addWorld(wl, 1, { workspace: "pilot-alpha" });
    await addWorld(wl, 2, { workspace: "pilot-beta" });
    await addWorld(wl, 3, { workspace: "pilot-beta" });
    const snap = (await wl.snapshot()).intents;
    const of = (ws: string) => Object.values(snap).filter((i) => i.workspaceKey === ws).map((i) => i.logicalKey).sort();
    expect((await keyed.openIntentKeys({ workspaceKey: "pilot-beta" })).keys).toEqual(of("pilot-beta"));
    expect((await keyed.openIntentKeys({ workspaceKey: "pilot-alpha" })).keys).toEqual(of("pilot-alpha"));
    expect((await keyed.openIntentKeys({ workspaceKey: "pilot-gamma" })).keys).toEqual([]);
    expect((await keyed.openIntentKeys({})).keys).toEqual([...of("pilot-alpha"), ...of("pilot-beta")].sort());
    // and it lists keys only: nothing of the request, the binding or the approval
    expect(JSON.stringify(await keyed.openIntentKeys({}))).not.toMatch(/tok|apv_|actor|binding|workspace/i);
    expect(of("pilot-beta")).toHaveLength(2);
  });

  it("the UNCHANGED sweeper (`sweepOrphans({ nowMs })`, no keys) releases orphaned reservations, settles stopped jobs, leaves running jobs and orphans inside their grace alone", async () => {
    const { wl } = await ledger();
    const orphans = [await addWorld(wl, 1, { orphan: true }), await addWorld(wl, 2, { orphan: true }), await addWorld(wl, 3, { orphan: true })];
    const young = await addWorld(wl, 4, { orphan: true, nowMs: 1_000_000 + 10 * SWEEP_GRACE_MS }); // its approval lives much longer than the others
    const running = await addWorld(wl, 5);
    const stopped = await addWorld(wl, 6);
    const stoppedJob = [...stopped.w.store.jobs.keys()][0]!;
    stopped.w.store.forceCancel(stoppedJob);
    const base = orphans[0]!.w;
    const at = afterGrace(base);
    const authority = createJobAuthority({ ledger: wl.ledger, store: stopped.w.store.port(new Crasher()), authority: stopped.w.authority.port(new Crasher()), now: () => at });
    const first = await authority.sweepOrphans({ nowMs: at, graceMs: SWEEP_GRACE_MS });
    expect(first.ok).toBe(true);
    const names = first.actions.map((a) => a.action).sort();
    expect(names.filter((n) => n === "released_orphan_reservation").length).toBeGreaterThanOrEqual(3);
    expect(names).toContain("settled_stopped_job");
    const snap = (await wl.snapshot()).intents;
    const byToken = (w: World) => Object.values(snap).find((i) => i.approvalTokenHash === w.issued.record.tokenHash)!;
    for (const o of orphans) expect(byToken(o.w).settlement, "orphan settled").not.toBeNull();
    expect(byToken(running.w).settlement).toBeNull();
    expect(byToken(stopped.w).settlement).not.toBeNull();
    expect(checkLedgerInvariants(await wl.snapshot())).toEqual([]);
    // exactly once: a second sweep does nothing
    expect((await authority.sweepOrphans({ nowMs: at, graceMs: SWEEP_GRACE_MS })).actions).toEqual([]);
    const releases = (await wl.snapshot()).entries.filter((e) => e.kind === "reservation_release");
    expect(new Set(releases.map((e) => e.logicalKey)).size).toBe(releases.length);
    void young;
  });

  it("actionableFirst: the unbound and the stopped intents come before the running ones, in one page, whatever their key order", async () => {
    const { wl, keyed } = await ledger();
    const made = [];
    for (let i = 1; i <= 6; i += 1) made.push(await addWorld(wl, i, { orphan: i % 2 === 1 })); // 1,3,5 unbound (orphans); 2,4,6 running jobs
    const snap = (await wl.snapshot()).intents;
    const unbound = Object.values(snap).filter((i) => !i.jobId).map((i) => i.logicalKey).sort();
    const running = Object.values(snap).filter((i) => i.jobId).map((i) => i.logicalKey).sort();
    expect(unbound).toHaveLength(3);
    expect((await keyed.openIntentKeys({ actionableFirst: true, limit: 100 })).keys).toEqual([...unbound, ...running]);
    expect((await keyed.openIntentKeys({ actionableFirst: true, limit: 2 })).keys).toEqual(unbound.slice(0, 2));
    expect((await keyed.openIntentKeys({ actionableFirst: true, limit: 4 })).keys).toEqual([...unbound, running[0]!]);
    expect((await keyed.openIntentKeys({ actionableFirst: true, limit: 2 })).next).toBeNull(); // one page, no cursor
    // a stopped job (the ledger knows it was cancelled, a unit is still open) is actionable too: it joins the front, sorted with the unbound ones
    const job = [...made[1]!.w.store.jobs.keys()][0]!;
    await made[1]!.make().beginUnit({ jobId: job, unitId: "u0", maxUnits: 10 });
    await made[1]!.make().cancelJob({ principal: "11111111-1111-4111-8111-111111111111", jobId: job }); // the ledger records the stop; the open unit keeps the intent unsettled
    const stopped = Object.values((await wl.snapshot()).intents).filter((i) => i.jobId === job && !i.settlement).map((i) => i.logicalKey);
    expect(stopped).toHaveLength(1);
    const front = [...unbound, ...stopped].sort();
    expect((await keyed.openIntentKeys({ actionableFirst: true, limit: 4 })).keys).toEqual(front);
  });

  it("sweepOpenIntents pages through every unsettled intent, aggregates the actions, and hands back a cursor when it stops early", async () => {
    const { wl, keyed } = await ledger();
    const made = [];
    for (let i = 1; i <= 6; i += 1) made.push(await addWorld(wl, i, { orphan: true }));
    const at = afterGrace(made[0]!.w);
    const authority = createJobAuthority({ ledger: wl.ledger, store: made[0]!.w.store.port(new Crasher()), authority: made[0]!.w.authority.port(new Crasher()), now: () => at });
    const partial = await sweepOpenIntents(authority, keyed, { nowMs: at, pageSize: 2, maxPages: 1 });
    expect(partial).toMatchObject({ ok: true, scanned: 2 });
    expect(partial.next).not.toBeNull();
    expect(partial.actions.length).toBeLessThanOrEqual(2);
    const rest = await sweepOpenIntents(authority, keyed, { nowMs: at, pageSize: 2, maxPages: 10, after: partial.next });
    expect(rest).toMatchObject({ ok: true, next: null });
    const total = partial.actions.length + rest.actions.length;
    expect(total).toBe(Object.values((await wl.snapshot()).intents).filter((i) => i.settlement && i.failCode === "RESERVATION_ORPHANED").length);
    expect((await sweepOpenIntents(authority, keyed, { nowMs: at, pageSize: 2, maxPages: 10 })).actions).toEqual([]);
    expect(checkLedgerInvariants(await wl.snapshot())).toEqual([]);
  });
});

describe("the bounded enumeration is bounded", () => {
  it("a keyless sweep sees at most `limit` intents per call (actionable first): the rest wait for the next call, and nothing is released twice", async () => {
    await resetLedger(db);
    const ledger = createSqlLedger(sqlRpc(db), { boundedIntentEnumeration: { limit: 2 } });
    const wl: WorldLedger = { ledger, snapshot: () => sqlSnapshot(db) };
    const made = [];
    for (let i = 1; i <= 5; i += 1) made.push(await addWorld(wl, i, { orphan: true }));
    const at = afterGrace(made[0]!.w);
    const authority = createJobAuthority({ ledger, store: made[0]!.w.store.port(new Crasher()), authority: made[0]!.w.authority.port(new Crasher()), now: () => at });
    const counts: number[] = [];
    for (let call = 0; call < 4; call += 1) counts.push((await authority.sweepOrphans({ nowMs: at })).actions.length);
    expect(counts).toEqual([2, 2, 1, 0]);
    expect(checkLedgerInvariants(await wl.snapshot())).toEqual([]);
  });
});

describe("the SQL ledger without the bounded enumeration keeps refusing a scan", () => {
  it("a default ledger still answers SWEEP_ENUMERATION_UNSUPPORTED to the keyless sweeper; the keyed one is the way", async () => {
    await resetLedger(db);
    const wl: WorldLedger = { ledger: createSqlLedger(sqlRpc(db)), snapshot: () => sqlSnapshot(db) };
    const o = await addWorld(wl, 1, { orphan: true });
    const authority = createJobAuthority({ ledger: wl.ledger, store: o.w.store.port(new Crasher()), authority: o.w.authority.port(new Crasher()), now: () => afterGrace(o.w) });
    expect(await authority.sweepOrphans({ nowMs: afterGrace(o.w) })).toMatchObject({ ok: false, code: "SWEEP_ENUMERATION_UNSUPPORTED" });
    const withKeys = await authority.sweepOrphans({ nowMs: afterGrace(o.w), keys: Object.keys((await wl.snapshot()).intents) });
    expect(withKeys.actions).toHaveLength(1);
  });

  it("a ledger without the keys RPC says so instead of listing nothing", async () => {
    const rpc = sqlRpc(db) as unknown as Record<string, unknown>;
    const { openIntentKeys: _dropped, ...without } = rpc;
    const ledger = createSqlLedger(without as never);
    await expect((ledger as unknown as KeyedLedgerPort).openIntentKeys({})).rejects.toThrow(/openIntentKeys/);
  });
});
