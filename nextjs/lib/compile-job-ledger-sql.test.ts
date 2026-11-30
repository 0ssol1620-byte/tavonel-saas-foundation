import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { bindApproval, issueApproval } from "./compile-job-approval";
import { createJobAuthority, storeApproval } from "./compile-job-v35";
import {
  type LedgerDiff, LedgerContentionError, LedgerUnsupportedMutation, type LedgerRpc, createSqlLedger, createSqlTombstones, diffLedgerState,
} from "./compile-job-ledger-sql";
import {
  ACTOR, Crasher, WS, applyUp, crashingLedger, doc, makeWorld, openDb, pgliteRpc, resetLedger, sqlSnapshot, sqlWorldLedger,
} from "./compile-job-ledger-sql-testkit";
import { sha256 } from "./native-world-reduction-contract";

/*
  W35-08b against REAL SQL semantics (PostgreSQL in PGlite, no live database): the controller of W35-08 runs unchanged
  on `createSqlLedger`. PGlite serves one connection, so two "concurrent" writers are interleaved deterministically
  at the one point that matters -- between the load and the apply of a transaction -- by the `beforeApply` seam. Lock
  behaviour between two real connections is NOT assessed here.
*/

// The suite default is 5 s; a WASM database under a loaded full run needs more. Every test here is still a few hundred ms alone.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

let db: PGlite;
beforeAll(async () => { db = await openDb(); await applyUp(db); }, 60_000);
afterAll(async () => { await db.close(); });
beforeEach(async () => { await resetLedger(db); });

const count = async (table: string) => Number((await db.query<{ n: string }>(`select count(*)::text as n from public.${table}`)).rows[0]!.n);
const rows = async (sql: string) => (await db.query(sql)).rows as Array<Record<string, unknown>>;

/** A second controller (another "process") over the same store/authority/approval but its own SQL ledger port. */
function controllerOn(w: Awaited<ReturnType<typeof makeWorld>>, ledger = createSqlLedger(pgliteRpc(db))) {
  const crasher = new Crasher();
  return createJobAuthority({ ledger: crashingLedger(ledger, crasher), store: w.store.port(crasher), authority: w.authority.port(crasher), now: () => w.clock.nowMs });
}
const world = async (options: Parameters<typeof makeWorld>[1] = {}) => makeWorld(await sqlWorldLedger(db), options);

/** Counts the retryable failures the port absorbed (stale version, unique violation). */
function countingRpc(options: { bypassVersion?: boolean } = {}) {
  const inner = pgliteRpc(db);
  const seen = { stale: 0, unique: 0, applied: 0 };
  const rpc: LedgerRpc = {
    load: () => inner.load(),
    async apply(version, diff) {
      try {
        // bypassVersion: a writer that does NOT hold the CAS -- it reads the current version right before writing.
        const expected = options.bypassVersion ? ((await inner.load()) as { version: number }).version : version;
        const result = await inner.apply(expected, diff);
        seen.applied += 1;
        return result;
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (code === "40001") seen.stale += 1;
        if (code === "23505") seen.unique += 1;
        throw error;
      }
    },
  };
  return { rpc, seen };
}

describe("concurrent double consume: two transactions over one approval", () => {
  it("different requests on one approval: exactly one wins, the loser reloads and is told it is spent", async () => {
    const w = await world();
    const gate = pauseAtConsume();
    const a = countingRpc();
    const b = countingRpc();
    const ledgerA = createSqlLedger(a.rpc, { beforeApply: gate.beforeApply });
    const ledgerB = createSqlLedger(b.rpc);
    const resultA = controllerOn(w, ledgerA).createJobFromApprovedPlan(w.request({ clientKey: "client-key-AAAAAAAAAAAA", authorizationRevision: 3 }));
    await gate.reached; // A loaded the issued approval and computed "consume it" ...
    const resultB = await controllerOn(w, ledgerB).createJobFromApprovedPlan(w.request({ clientKey: "client-key-BBBBBBBBBBBB", authorizationRevision: 4 })); // ... B commits first
    gate.release();
    const lost = await resultA;
    expect(resultB).toMatchObject({ state: "QUEUED", code: "OK" });
    expect(lost).toMatchObject({ state: "UNKNOWN", code: "APPROVAL_ALREADY_CONSUMED" });
    expect(a.seen.stale).toBe(1);
    expect(await count("foundation_job_intents")).toBe(1);
    expect(await rows("select state, consumed_by from public.foundation_job_approvals")).toHaveLength(1);
    expect((await rows("select kind, units::int as units from public.foundation_job_ledger_entries")).filter((r) => r.kind === "reserve")).toHaveLength(1);
    expect(w.store.jobs.size).toBe(1);
  });

  it("the same request on two processes: the loser lands on the same job (idempotent), not on an error", async () => {
    const w = await world();
    const gate = pauseAtConsume();
    const a = countingRpc();
    const ledgerA = createSqlLedger(a.rpc, { beforeApply: gate.beforeApply });
    const resultA = controllerOn(w, ledgerA).createJobFromApprovedPlan(w.request());
    await gate.reached;
    const resultB = await controllerOn(w).createJobFromApprovedPlan(w.request());
    gate.release();
    const other = await resultA;
    expect(other).toMatchObject({ state: "QUEUED", code: "OK", job_id: resultB.job_id });
    expect(await count("foundation_job_intents")).toBe(1);
    expect(await count("foundation_job_approvals")).toBe(1);
    expect(Number((await rows("select count(*)::int as n from public.foundation_job_ledger_entries where kind = 'reserve'"))[0]!.n)).toBe(1);
  });

  it("without the version CAS the unique constraints still refuse the second consume and the port maps it to the settled answer", async () => {
    const w = await world();
    const gate = pauseAtConsume();
    const a = countingRpc({ bypassVersion: true });
    const ledgerA = createSqlLedger(a.rpc, { beforeApply: gate.beforeApply });
    const resultA = controllerOn(w, ledgerA).createJobFromApprovedPlan(w.request({ clientKey: "client-key-AAAAAAAAAAAA", authorizationRevision: 3 }));
    await gate.reached;
    await controllerOn(w).createJobFromApprovedPlan(w.request({ clientKey: "client-key-BBBBBBBBBBBB", authorizationRevision: 4 }));
    gate.release();
    expect(await resultA).toMatchObject({ code: "APPROVAL_ALREADY_CONSUMED" });
    expect(a.seen.unique).toBeGreaterThanOrEqual(1); // the database said 23505; the port reloaded instead of failing
    expect(await count("foundation_job_intents")).toBe(1);
  });

  it("without the version CAS, the same request twice is a unique violation answered as the first job", async () => {
    const w = await world();
    const gate = pauseAtConsume();
    const a = countingRpc({ bypassVersion: true });
    const ledgerA = createSqlLedger(a.rpc, { beforeApply: gate.beforeApply });
    const resultA = controllerOn(w, ledgerA).createJobFromApprovedPlan(w.request());
    await gate.reached;
    const first = await controllerOn(w).createJobFromApprovedPlan(w.request());
    gate.release();
    const second = await resultA;
    expect(a.seen.unique).toBeGreaterThanOrEqual(1);
    expect(second).toMatchObject({ code: "OK", job_id: first.job_id });
    expect(await count("foundation_job_intents")).toBe(1);
  });

  it("a stale apply writes nothing and the version does not move", async () => {
    const rpc = pgliteRpc(db);
    const before = (await rpc.load()) as { version: number };
    await expect(rpc.apply(before.version + 5, emptyDiff())).rejects.toMatchObject({ code: "40001", message: expect.stringContaining("LEDGER_STALE") });
    expect(((await rpc.load()) as { version: number }).version).toBe(before.version);
  });

  it("gives up with a contention error, never a silent success, when the version never settles", async () => {
    const rpc = pgliteRpc(db);
    const w = await world();
    const always: LedgerRpc = { load: () => rpc.load(), apply: () => Promise.reject(Object.assign(new Error("LEDGER_STALE"), { code: "40001" })) };
    const failing = createJobAuthority({ ledger: createSqlLedger(always, { maxAttempts: 3, backoffMs: () => 0 }), store: w.store.port(new Crasher()), authority: w.authority.port(new Crasher()), now: () => w.clock.nowMs });
    await expect(failing.createJobFromApprovedPlan(w.request())).rejects.toBeInstanceOf(LedgerContentionError);
    expect(await count("foundation_job_intents")).toBe(0);
  });
});

/** Holds the first writer between its load and its apply, at the one write that consumes an approval. */
function pauseAtConsume() {
  let release!: () => void;
  let reached!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  const hit = new Promise<void>((resolve) => { reached = resolve; });
  return { reached: hit, release, beforeApply: async (attempt: number, diff: LedgerDiff) => { if (attempt === 1 && diff.approvalsConsume.length > 0) { reached(); await released; } } };
}

function emptyDiff(): LedgerDiff {
  return { approvalsInsert: [], approvalsConsume: [], intentsInsert: [], intentsUpdate: [], clientKeysInsert: [], clientKeysDelete: [], entriesInsert: [] };
}

describe("crash between statements: nothing partial survives", () => {
  it("a transaction that applies the whole creation and then dies is rolled back to the empty ledger", async () => {
    const fresh = await world({ docs: [doc(41)], tag: "crash" });
    const grab: LedgerDiff[] = [];
    await controllerOn(fresh, createSqlLedger(pgliteRpc(db), { beforeApply: async (_a, d) => { grab.push(structuredClone(d)); if (d.approvalsConsume.length > 0) throw new Error("capture"); } }))
      .createJobFromApprovedPlan(fresh.request()).catch(() => undefined);
    const beginDiff = grab.find((d) => d.approvalsConsume.length > 0)!;
    const version = ((await pgliteRpc(db).load()) as { version: number }).version;
    await expect(db.transaction(async (tx) => {
      await tx.query("select public.apply_foundation_job_ledger($1::bigint, $2::jsonb)", [version, JSON.stringify(beginDiff)]);
      expect(Number((await tx.query<{ n: string }>("select count(*)::text as n from public.foundation_job_intents")).rows[0]!.n)).toBe(1); // visible inside
      throw new Error("process died before COMMIT");
    })).rejects.toThrow("process died");
    expect(await count("foundation_job_intents")).toBe(0);
    expect(await count("foundation_job_client_keys")).toBe(1); // only the earlier, separately committed pin
    expect((await rows("select state from public.foundation_job_approvals"))[0]!.state).toBe("issued");
    expect(((await pgliteRpc(db).load()) as { version: number }).version).toBe(version);
    // and the restart finishes the job from the unchanged state
    expect((await controllerOn(fresh).createJobFromApprovedPlan(fresh.request())).code).toBe("OK");
    expect(await count("foundation_job_intents")).toBe(1);
  });

  it("a diff whose LAST statement fails leaves none of its earlier statements behind", async () => {
    const fresh = await world({ docs: [doc(42)], tag: "partial" });
    const grab: LedgerDiff[] = [];
    await controllerOn(fresh, createSqlLedger(pgliteRpc(db), { beforeApply: async (_a, d) => { grab.push(structuredClone(d)); if (d.approvalsConsume.length > 0) throw new Error("capture"); } }))
      .createJobFromApprovedPlan(fresh.request()).catch(() => undefined);
    const beginDiff = grab.find((d) => d.approvalsConsume.length > 0)!;
    const rpc = pgliteRpc(db);
    const version = ((await rpc.load()) as { version: number }).version;
    const bad: LedgerDiff = { ...beginDiff, entriesInsert: [{ logicalKey: beginDiff.intentsInsert[0]!.logicalKey, kind: "reserve", units: beginDiff.intentsInsert[0]!.acceptedUnits + 1, ref: "accept:x" }] };
    await expect(rpc.apply(version, bad)).rejects.toMatchObject({ message: expect.stringContaining("JOB_LEDGER_RESERVE_MISMATCH") });
    expect(await count("foundation_job_intents")).toBe(0);
    expect((await rows("select state from public.foundation_job_approvals"))[0]!.state).toBe("issued");
    expect(((await rpc.load()) as { version: number }).version).toBe(version);
    await rpc.apply(version, beginDiff); // the good diff still applies afterwards
    expect(await count("foundation_job_intents")).toBe(1);
  });

  it("a function that throws inside transact writes nothing", async () => {
    const ledger = createSqlLedger(pgliteRpc(db));
    await expect(ledger.transact((s) => { s.clientKeys["sha256:" + "1".repeat(64)] = { digest: "sha256:" + "2".repeat(64), principal: ACTOR }; throw new Error("boom"); })).rejects.toThrow("boom");
    expect(await count("foundation_job_client_keys")).toBe(0);
  });

  it("a function that changes what the database never lets change is refused before any SQL runs", async () => {
    const w = await world();
    await controllerOn(w).createJobFromApprovedPlan(w.request());
    const ledger = createSqlLedger(pgliteRpc(db));
    await expect(ledger.transact((s) => { delete s.approvals[Object.keys(s.approvals)[0]!]; })).rejects.toBeInstanceOf(LedgerUnsupportedMutation);
    await expect(ledger.transact((s) => { Object.values(s.intents)[0]!.capUnits += 1; })).rejects.toBeInstanceOf(LedgerUnsupportedMutation);
    await expect(ledger.transact((s) => { s.entries.pop(); })).rejects.toBeInstanceOf(LedgerUnsupportedMutation);
    expect(diffLedgerState(await sqlSnapshot(db), await sqlSnapshot(db))).toEqual(emptyDiff());
  });
});

describe("replay and duplicate delivery", () => {
  it("replay after commit, on a fresh process, returns the first job and writes no ledger row", async () => {
    const w = await world();
    const first = await controllerOn(w).createJobFromApprovedPlan(w.request());
    const before = JSON.stringify(await sqlSnapshot(db));
    const version = ((await pgliteRpc(db).load()) as { version: number }).version;
    const again = await controllerOn(w).createJobFromApprovedPlan(w.request());
    expect(again).toEqual(first);
    expect(JSON.stringify(await sqlSnapshot(db))).toBe(before);
    expect(((await pgliteRpc(db).load()) as { version: number }).version).toBe(version); // nothing was written at all
    const newKey = await controllerOn(w).createJobFromApprovedPlan(w.request({ clientKey: "client-key-0000000077" }));
    expect(newKey.job_id).toBe(first.job_id);
    expect(await count("foundation_job_intents")).toBe(1);
    expect(await count("foundation_job_ledger_entries")).toBe(1);
    expect(await count("foundation_job_client_keys")).toBe(2); // the new key was pinned, nothing else changed
  });

  it("duplicate delivery: eight concurrent deliveries on eight ports create one job, one reserve, one consumed approval", async () => {
    const w = await world();
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => controllerOn(w).createJobFromApprovedPlan(w.request({ clientKey: i % 2 === 0 ? "client-key-0000000001" : `client-key-000000000${i + 1}` }))));
    const ids = new Set(results.map((r) => r.job_id));
    expect(ids.size).toBe(1);
    expect(results.every((r) => r.code === "OK" && r.state === "QUEUED")).toBe(true);
    expect(await count("foundation_job_intents")).toBe(1);
    expect(Number((await rows("select count(*)::int as n from public.foundation_job_ledger_entries where kind = 'reserve'"))[0]!.n)).toBe(1);
    expect((await rows("select consumed_by from public.foundation_job_approvals"))[0]!.consumed_by).toBe((await rows("select logical_key from public.foundation_job_intents"))[0]!.logical_key);
    expect(w.store.jobs.size).toBe(1);
  });

  it("a client key stays bound to its first request digest across processes", async () => {
    const w = await world();
    await controllerOn(w).createJobFromApprovedPlan(w.request());
    const conflict = await controllerOn(w).createJobFromApprovedPlan(w.request({ authorizationRevision: 9 }));
    expect(conflict.code).toBe("IDEMPOTENCY_CONFLICT");
    expect(await count("foundation_job_intents")).toBe(1);
  });

  it("the ledger sequence is strictly increasing in commit order", async () => {
    const w = await world({ quote: 30, cap: 35 });
    const c = controllerOn(w);
    const job = (await c.createJobFromApprovedPlan(w.request())).job_id!;
    for (const id of ["u0", "u1", "u2"]) { await c.beginUnit({ jobId: job, unitId: id, maxUnits: 5 }); await c.completeUnit({ jobId: job, unitId: id, actualUnits: 3 }); }
    await c.completeJob({ jobId: job, candidateDigest: `sha256:${"e".repeat(64)}`, reviewRequired: false });
    const seqs = (await rows("select seq::int as seq from public.foundation_job_ledger_entries order by seq")).map((r) => Number(r.seq));
    expect(seqs.length).toBeGreaterThanOrEqual(5);
    expect(seqs.every((v, i) => i === 0 || v > seqs[i - 1]!)).toBe(true);
    expect((await sqlSnapshot(db)).entries.map((e) => e.seq)).toEqual(seqs);
  });
});

describe("cost cap, before and after the async work", () => {
  async function running(quote: number, cap: number) {
    const w = await world({ quote, cap });
    const c = controllerOn(w);
    const jobId = (await c.createJobFromApprovedPlan(w.request())).job_id!;
    return { w, c, jobId };
  }
  const entriesOf = async () => (await rows("select kind, units::int as units from public.foundation_job_ledger_entries order by seq")).map((r) => `${r.kind}:${r.units}`);

  it("overspend by one BEFORE the work: the unit never starts and the job is held", async () => {
    const { c, jobId } = await running(10, 10);
    expect(await c.beginUnit({ jobId, unitId: "u0", maxUnits: 6 })).toEqual({ proceed: true, code: "OK" });
    await c.completeUnit({ jobId, unitId: "u0", actualUnits: 6 });
    expect(await c.beginUnit({ jobId, unitId: "u1", maxUnits: 5 })).toEqual({ proceed: false, code: "COST_CAP_EXCEEDED" }); // 6 + 5 = 11 > 10
    const view = await c.readJobStatus({ principal: ACTOR, jobId });
    expect(view).toMatchObject({ state: "HELD", code: "COST_CAP_EXCEEDED" });
    expect(await entriesOf()).toEqual(["reserve:10", "incur:6", "reservation_release:4"]);
  });

  it("exactly at the cap is allowed", async () => {
    const { c, jobId } = await running(10, 10);
    expect((await c.beginUnit({ jobId, unitId: "u0", maxUnits: 10 })).proceed).toBe(true);
    expect((await c.completeUnit({ jobId, unitId: "u0", actualUnits: 10 })).accepted).toBe(true);
  });

  it("overspend by one AFTER the work: the cost is recorded as incurred, the result is refused, the overage is its own row", async () => {
    const { c, jobId } = await running(10, 10);
    await c.beginUnit({ jobId, unitId: "u0", maxUnits: 10 });
    expect(await c.completeUnit({ jobId, unitId: "u0", actualUnits: 11 })).toEqual({ accepted: false, code: "COST_CAP_EXCEEDED" });
    expect(await entriesOf()).toEqual(["reserve:10", "incur:11", "overage_incurred:1"]);
    expect(await c.readJobStatus({ principal: ACTOR, jobId })).toMatchObject({ state: "HELD", code: "COST_CAP_EXCEEDED" });
    expect((await c.completeJob({ jobId, candidateDigest: `sha256:${"e".repeat(64)}`, reviewRequired: false })).candidate_digest).toBeNull();
  });
});

describe("revoke between schedule and complete", () => {
  it("is durable: the hold survives a restart and a later allow cannot resurrect the job", async () => {
    const w = await world({ quote: 20, cap: 25 });
    const c = controllerOn(w);
    const jobId = (await c.createJobFromApprovedPlan(w.request())).job_id!;
    expect((await c.beginUnit({ jobId, unitId: "u0", maxUnits: 5 })).proceed).toBe(true);
    w.authority.deny.add("after_core"); // revoked while the unit ran
    expect(await c.completeUnit({ jobId, unitId: "u0", actualUnits: 4 })).toEqual({ accepted: false, code: "COMPILE_SOURCE_AUTHORITY_REVOKED" });
    w.authority.deny.clear(); // access comes back; the job must not
    const restarted = controllerOn(w);
    expect(await restarted.beginUnit({ jobId, unitId: "u1", maxUnits: 5 })).toEqual({ proceed: false, code: "COMPILE_SOURCE_AUTHORITY_REVOKED" });
    expect(await restarted.readJobStatus({ principal: ACTOR, jobId })).toMatchObject({ state: "HELD", code: "COMPILE_SOURCE_AUTHORITY_REVOKED", charge: { settlement: "settled", incurred_units: 4, released_units: 16 } });
    expect((await rows("select held_code from public.foundation_job_intents"))[0]!.held_code).toBe("COMPILE_SOURCE_AUTHORITY_REVOKED");
    await expect(db.query("update public.foundation_job_intents set held_code = null")).rejects.toMatchObject({ message: expect.stringContaining("JOB_INTENT_HOLD_FIXED") });
    await expect(db.query("update public.foundation_job_intents set held_code = 'SOMETHING_ELSE'")).rejects.toMatchObject({ message: expect.stringContaining("JOB_INTENT_HOLD_FIXED") });
  });

  it("revoked before the job starts: held, nothing reserved", async () => {
    const w = await world();
    w.authority.deny.add("before_source_read");
    const view = await controllerOn(w).createJobFromApprovedPlan(w.request());
    expect(view).toMatchObject({ state: "HELD", code: "COMPILE_SOURCE_AUTHORITY_REVOKED" });
    expect(await count("foundation_job_ledger_entries")).toBe(0);
    expect(w.store.jobs.size).toBe(0);
  });
});

describe("tenant isolation", () => {
  const BOB = "22222222-2222-4222-8222-222222222222";
  async function bobApproval(docs = [doc(900)]) {
    const bound = bindApproval({
      plan: { planDigest: `sha256:${"b".repeat(64)}`, quotedUnits: 10, destination: "world:bob", workspaceKey: "pilot-beta", documentIds: docs, state: "AWAITING_APPROVAL" },
      session: { actorUserId: BOB, policyEpoch: 7, nowMs: 1_000_000 }, decision: { granted: true, costCapUnits: 20, ttlMs: 600_000 },
    });
    if (!bound.ok) throw new Error(bound.code);
    const issued = issueApproval(bound.binding);
    await storeApproval(createSqlLedger(pgliteRpc(db)), issued.record);
    return { binding: bound.binding, token: issued.token, docs };
  }

  it("tenant B cannot consume tenant A's approval, with A's binding or with its own", async () => {
    const w = await world();
    const bob = await bobApproval();
    const c = controllerOn(w);
    const asBobWithAlicesBinding = await c.createJobFromApprovedPlan({ ...w.request(), principal: BOB, clientKey: "client-key-BOBBOBBOBBOB" });
    expect(asBobWithAlicesBinding.code).toBe("APPROVAL_ACTOR_MISMATCH");
    const asBobWithOwnBindingAndAlicesToken = await c.createJobFromApprovedPlan({
      principal: BOB, clientKey: "client-key-BOBBOBBOBB02", approvalToken: w.token, presented: bob.binding, documentIds: bob.docs,
      acceptedUnits: 10, authorizationRevision: 1, connectorViewerEnabled: false });
    expect(asBobWithOwnBindingAndAlicesToken.code).toBe("APPROVAL_BINDING_MISMATCH");
    expect((await rows("select state from public.foundation_job_approvals where actor = '" + ACTOR + "'"))[0]!.state).toBe("issued");
    expect(await count("foundation_job_intents")).toBe(0);
    expect(w.store.jobs.size).toBe(0);
  });

  it("tenant B cannot read, cancel or run tenant A's job; A's rows do not change", async () => {
    const w = await world();
    const mine = await controllerOn(w).createJobFromApprovedPlan(w.request());
    const before = JSON.stringify(await sqlSnapshot(db));
    const c = controllerOn(w);
    expect(await c.readJobStatus({ principal: BOB, jobId: mine.job_id! })).toMatchObject({ state: "UNKNOWN", code: "JOB_NOT_FOUND", job_id: null });
    expect(await c.cancelJob({ principal: BOB, jobId: mine.job_id! })).toMatchObject({ code: "JOB_NOT_FOUND" });
    expect(JSON.stringify(await sqlSnapshot(db))).toBe(before);
    expect((await c.readJobStatus({ principal: ACTOR, jobId: mine.job_id! })).job_id).toBe(mine.job_id);
  });

  it("two tenants with the same documents and quote keep separate logical jobs and separate charges", async () => {
    const w = await world({ docs: [doc(1)] });
    const bob = await bobApproval([doc(1)]);
    const c = controllerOn(w);
    const a = await c.createJobFromApprovedPlan(w.request());
    const b = await c.createJobFromApprovedPlan({ principal: BOB, clientKey: "client-key-0000000001", approvalToken: bob.token, presented: bob.binding, documentIds: bob.docs, acceptedUnits: 10, authorizationRevision: 1, connectorViewerEnabled: false });
    expect(a.code).toBe("OK");
    expect(b.code).toBe("OK"); // the same client key text is a different key for a different principal
    expect(await count("foundation_job_intents")).toBe(2);
    expect((await rows("select principal, workspace_key, accepted_units::int as u from public.foundation_job_intents order by workspace_key")).map((r) => `${r.workspace_key}:${r.principal === ACTOR ? "A" : "B"}:${r.u}`)).toEqual(["pilot-alpha:A:40", "pilot-beta:B:10"]);
  });

  it("at the database: an intent cannot be written over another person's approval, and a consume needs the matching intent", async () => {
    const w = await world();
    const bob = await bobApproval();
    const grab: LedgerDiff[] = [];
    await controllerOn(w, createSqlLedger(pgliteRpc(db), { beforeApply: async (_a, d) => { grab.push(structuredClone(d)); if (d.approvalsConsume.length > 0) throw new Error("capture"); } }))
      .createJobFromApprovedPlan(w.request()).catch(() => undefined);
    const beginDiff = grab.find((d) => d.approvalsConsume.length > 0)!;
    const rpc = pgliteRpc(db);
    const version = () => rpc.load().then((l) => (l as { version: number }).version);
    // Bob's principal / workspace written over Alice's approval
    const forged = structuredClone(beginDiff);
    forged.intentsInsert[0]!.principal = BOB;
    await expect(rpc.apply(await version(), forged)).rejects.toMatchObject({ message: expect.stringMatching(/JOB_INTENT_KEY_MISMATCH|JOB_INTENT_APPROVAL_MISMATCH|violates check/) });
    const crossWs = structuredClone(beginDiff);
    crossWs.intentsInsert[0]!.workspaceKey = "pilot-beta";
    await expect(rpc.apply(await version(), crossWs)).rejects.toMatchObject({ code: expect.stringMatching(/23514|P0001/) });
    // Bob as principal over Alice's approval, with the logical key correctly derived for Bob and Alice's binding left as it was
    const asBob = structuredClone(beginDiff);
    const bobKey = (await db.query<{ k: string }>("select public.foundation_job_logical_key($1, 'create_job_from_approved_plan', $2) as k", [BOB, asBob.intentsInsert[0]!.requestDigest])).rows[0]!.k;
    asBob.intentsInsert[0]!.principal = BOB;
    asBob.intentsInsert[0]!.logicalKey = bobKey;
    asBob.approvalsConsume[0]!.consumedBy = bobKey;
    await expect(rpc.apply(await version(), asBob)).rejects.toBeDefined();
    // Bob's approval consumed by Alice's logical key
    const swapped = structuredClone(beginDiff);
    swapped.approvalsConsume[0]!.tokenHash = bob.token ? (await rows("select token_hash from public.foundation_job_approvals where actor = '" + BOB + "'"))[0]!.token_hash as string : "";
    await expect(rpc.apply(await version(), swapped)).rejects.toMatchObject({ message: expect.stringContaining("JOB_APPROVAL_CONSUMER_MISMATCH") });
    expect(await count("foundation_job_intents")).toBe(0);
    expect((await rows("select state from public.foundation_job_approvals")).every((r) => r.state === "issued")).toBe(true);
  });

  it("client roles reach nothing: no table read, no function call; the service role can call the two functions and cannot read tables", async () => {
    await expect((async () => { await db.exec("set role authenticated"); try { await db.query("select * from public.foundation_job_intents"); } finally { await db.exec("reset role"); } })()).rejects.toMatchObject({ message: expect.stringContaining("permission denied") });
    await expect((async () => { await db.exec("set role anon"); try { await db.query("select public.load_foundation_job_ledger()"); } finally { await db.exec("reset role"); } })()).rejects.toMatchObject({ message: expect.stringContaining("permission denied") });
    await expect((async () => { await db.exec("set role authenticated"); try { await db.query("select public.apply_foundation_job_ledger(0, '{}'::jsonb)"); } finally { await db.exec("reset role"); } })()).rejects.toMatchObject({ message: expect.stringContaining("permission denied") });
    await db.exec("set role service_role");
    try {
      expect((await db.query("select public.load_foundation_job_ledger() as r")).rows).toHaveLength(1);
      await expect(db.query("select * from public.foundation_job_approvals")).rejects.toMatchObject({ message: expect.stringContaining("permission denied") });
    } finally { await db.exec("reset role"); }
  });
});

describe("revocation and consume-once marks are durable", () => {
  const ref = (s: string) => sha256(s);
  it("record once, answer the first outcome on every retry, survive a new client object", async () => {
    const first = createSqlTombstones(pgliteRpc(db));
    expect(await first.revoke("token_jti", ref("jti-1"), "TOKEN_REVOKED", WS)).toBe(true);
    expect(await first.revoke("token_jti", ref("jti-1"), "A_DIFFERENT_REASON", WS)).toBe(false);
    const restarted = createSqlTombstones(pgliteRpc(db));
    expect(await restarted.isRevoked("token_jti", ref("jti-1"))).toBe(true);
    expect(await restarted.isRevoked("token_jti", ref("jti-2"))).toBe(false);
    expect((await rows("select reason from public.foundation_job_tombstones"))[0]!.reason).toBe("TOKEN_REVOKED"); // the first reason stays
    expect(await restarted.consumeOnce("auth_code", ref("code-1"))).toBe(true);
    expect(await restarted.consumeOnce("auth_code", ref("code-1"))).toBe(false);
    expect(await restarted.isRevoked("auth_code", ref("jti-1"))).toBe(false); // kinds do not collide
    await expect(db.query("delete from public.foundation_job_tombstones")).rejects.toMatchObject({ message: expect.stringContaining("JOB_LEDGER_APPEND_ONLY") });
    await expect(db.query("update public.foundation_job_tombstones set reason = 'X_REASON'")).rejects.toMatchObject({ message: expect.stringContaining("JOB_LEDGER_APPEND_ONLY") });
  });

  it("fails closed: when the database cannot answer, isRevoked throws instead of answering false", async () => {
    const broken = createSqlTombstones({ ...pgliteRpc(db), exists: () => Promise.reject(new Error("db down")) });
    await expect(broken.isRevoked("token_jti", ref("jti-1"))).rejects.toThrow("db down");
  });

  it("rejects malformed marks at the database", async () => {
    const t = createSqlTombstones(pgliteRpc(db));
    await expect(t.revoke("token_jti", "not-a-digest", "TOKEN_REVOKED")).rejects.toMatchObject({ code: "23514" });
    await expect(t.revoke("token_jti", ref("x"), "lower case reason")).rejects.toMatchObject({ code: "23514" });
    await expect(t.revoke("nonsense" as never, ref("x"), "TOKEN_REVOKED")).rejects.toMatchObject({ code: "23514" });
  });
});

describe("the same logical key is derived the same way on both sides", () => {
  it("the database refuses an intent whose key is not sha256(principal, operation, request digest)", async () => {
    const w = await world();
    const grab: LedgerDiff[] = [];
    await controllerOn(w, createSqlLedger(pgliteRpc(db), { beforeApply: async (_a, d) => { grab.push(structuredClone(d)); if (d.approvalsConsume.length > 0) throw new Error("capture"); } }))
      .createJobFromApprovedPlan(w.request()).catch(() => undefined);
    const beginDiff = grab.find((d) => d.approvalsConsume.length > 0)!;
    const bad = structuredClone(beginDiff);
    bad.intentsInsert[0]!.logicalKey = sha256("something else");
    bad.approvalsConsume[0]!.consumedBy = bad.intentsInsert[0]!.logicalKey;
    const rpc = pgliteRpc(db);
    await expect(rpc.apply(((await rpc.load()) as { version: number }).version, bad)).rejects.toMatchObject({ message: expect.stringContaining("JOB_INTENT_KEY_MISMATCH") });
  });
});
