import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { bindApproval, issueApproval } from "./compile-job-approval";
import { createJobAuthority, storeApproval } from "./compile-job-v35";
import {
  type LedgerDiff, LedgerContentionError, LedgerUnsupportedAccess, LedgerUnsupportedMutation, type LedgerRpc, type ReadSet, createSqlLedger, createSqlTombstones,
} from "./compile-job-ledger-sql";
import {
  ACTOR, Crasher, FakeAuthority, FakeStore, WS, applyUp, crashingLedger, doc, makeWorld, memoryWorldLedger, openDb, pgliteRpc, resetLedger, seedJobId, seedJobs, sqlSnapshot, sqlWorldLedger, syntheticStore,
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

const NO_READS: ReadSet = { approvals: [], intents: [] };

/** Counts the retryable failures the port absorbed (stale version, unique violation). */
function countingRpc(options: { bypassVersion?: boolean } = {}) {
  const inner = pgliteRpc(db);
  const seen = { stale: 0, unique: 0, applied: 0 };
  const rpc: LedgerRpc = {
    load: (request) => inner.load(request),
    async apply(reads, diff) {
      try {
        // bypassVersion: a writer that does NOT validate the rows it read (it sends an empty read set).
        const result = await inner.apply(options.bypassVersion ? NO_READS : reads, diff);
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

  it("without the row-version check the unique constraints still refuse the second consume and the port maps it to the settled answer", async () => {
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

  it("without the row-version check, the same request twice is a unique violation answered as the first job", async () => {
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

  it("a stale apply (a row changed since it was read) writes nothing and the row does not move", async () => {
    const w = await world();
    await controllerOn(w).createJobFromApprovedPlan(w.request());
    const rpc = pgliteRpc(db);
    const intent = (await rows("select logical_key, row_version::int as v from public.foundation_job_intents"))[0]!;
    const approval = (await rows("select token_hash, row_version::int as v from public.foundation_job_approvals"))[0]!;
    const before = JSON.stringify(await sqlSnapshot(db));
    for (const reads of [
      { approvals: [], intents: [{ key: intent.logical_key as string, version: Number(intent.v) + 1 }] },
      { approvals: [{ key: approval.token_hash as string, version: Number(approval.v) + 1 }], intents: [] },
      { approvals: [], intents: [{ key: sha256("never existed"), version: 0 }] },
    ]) await expect(rpc.apply(reads, { ...emptyDiff(), clientKeysInsert: [{ scopedKey: sha256("x"), principal: ACTOR, digest: sha256("y") }] }), JSON.stringify(reads)).rejects.toMatchObject({ code: "40001", message: expect.stringContaining("LEDGER_STALE") });
    expect(JSON.stringify(await sqlSnapshot(db))).toBe(before); // the insert that came with the stale read set did not happen
    await rpc.apply({ approvals: [{ key: approval.token_hash as string, version: Number(approval.v) }], intents: [{ key: intent.logical_key as string, version: Number(intent.v) }] }, emptyDiff()); // the right versions pass
  });

  it("gives up with a contention error, never a silent success, when the version never settles", async () => {
    const rpc = pgliteRpc(db);
    const w = await world();
    const always: LedgerRpc = { load: (request) => rpc.load(request), apply: () => Promise.reject(Object.assign(new Error("LEDGER_STALE"), { code: "40001" })) };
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

/** The creation transaction (consume + intent) of a world, captured instead of sent. */
async function captureBegin(w: Awaited<ReturnType<typeof makeWorld>>) {
  let got: { diff: LedgerDiff; reads: ReadSet } | null = null;
  await controllerOn(w, createSqlLedger(pgliteRpc(db), { beforeApply: async (_attempt, diff, reads) => {
    if (diff.approvalsConsume.length > 0) { got = { diff: structuredClone(diff), reads: structuredClone(reads) }; throw new Error("capture"); }
  } })).createJobFromApprovedPlan(w.request()).catch(() => undefined);
  return got!;
}

function emptyDiff(): LedgerDiff {
  return { approvalsInsert: [], approvalsConsume: [], intentsInsert: [], intentsUpdate: [], clientKeysInsert: [], clientKeysDelete: [], entriesInsert: [] };
}

describe("crash between statements: nothing partial survives", () => {
  it("a transaction that applies the whole creation and then dies is rolled back to the empty ledger", async () => {
    const fresh = await world({ docs: [doc(41)], tag: "crash" });
    const { diff, reads } = await captureBegin(fresh);
    await expect(db.transaction(async (tx) => {
      await tx.query("select public.apply_foundation_job_ledger($1::jsonb, $2::jsonb)", [JSON.stringify(reads), JSON.stringify(diff)]);
      expect(Number((await tx.query<{ n: string }>("select count(*)::text as n from public.foundation_job_intents")).rows[0]!.n)).toBe(1); // visible inside
      throw new Error("process died before COMMIT");
    })).rejects.toThrow("process died");
    expect(await count("foundation_job_intents")).toBe(0);
    expect(await count("foundation_job_client_keys")).toBe(1); // only the earlier, separately committed pin
    expect((await rows("select state, row_version::int as v from public.foundation_job_approvals"))[0]).toEqual({ state: "issued", v: 0 });
    // and the restart finishes the job from the unchanged state
    expect((await controllerOn(fresh).createJobFromApprovedPlan(fresh.request())).code).toBe("OK");
    expect(await count("foundation_job_intents")).toBe(1);
  });

  it("a diff whose LAST statement fails leaves none of its earlier statements behind", async () => {
    const fresh = await world({ docs: [doc(42)], tag: "partial" });
    const { diff, reads } = await captureBegin(fresh);
    const rpc = pgliteRpc(db);
    const bad: LedgerDiff = { ...diff, entriesInsert: [{ logicalKey: diff.intentsInsert[0]!.logicalKey, kind: "reserve", units: diff.intentsInsert[0]!.acceptedUnits + 1, ref: "accept:x" }] };
    await expect(rpc.apply(reads, bad)).rejects.toMatchObject({ message: expect.stringContaining("JOB_LEDGER_RESERVE_MISMATCH") });
    expect(await count("foundation_job_intents")).toBe(0);
    expect((await rows("select state, row_version::int as v from public.foundation_job_approvals"))[0]).toEqual({ state: "issued", v: 0 });
    await rpc.apply(reads, diff); // the good diff still applies afterwards
    expect(await count("foundation_job_intents")).toBe(1);
  });

  it("the creation is ONE apply call: consume and intent are never sent separately", async () => {
    const w = await world({ docs: [doc(43)], tag: "one-call" });
    const sent: Array<{ reads: ReadSet; diff: LedgerDiff }> = [];
    const inner = pgliteRpc(db);
    const spy: LedgerRpc = { load: (r) => inner.load(r), async apply(reads, diff) { sent.push({ reads: structuredClone(reads), diff: structuredClone(diff) }); return inner.apply(reads, diff); } };
    await controllerOn(w, createSqlLedger(spy)).createJobFromApprovedPlan(w.request());
    const consumes = sent.filter((c) => c.diff.approvalsConsume.length > 0);
    expect(consumes).toHaveLength(1);
    expect(consumes[0]!.diff.intentsInsert).toHaveLength(1); // the intent travels in the same call as the consume
    expect(consumes[0]!.diff.approvalsConsume[0]!.consumedBy).toBe(consumes[0]!.diff.intentsInsert[0]!.logicalKey);
    expect(sent.filter((c) => c.diff.intentsInsert.length > 0 && c.diff.approvalsConsume.length === 0)).toEqual([]);
    // a failure injected into the call that would be the SECOND half of a split leaves nothing half done
    const doomed: LedgerRpc = { load: (r) => inner.load(r), async apply(reads, diff) { if (diff.approvalsConsume.length > 0) throw Object.assign(new Error("boom"), { code: "XX000" }); return inner.apply(reads, diff); } };
    const w2 = await world({ docs: [doc(44)], tag: "one-call-2" });
    await expect(controllerOn(w2, createSqlLedger(doomed)).createJobFromApprovedPlan(w2.request())).rejects.toThrow("boom");
    expect(await count("foundation_job_intents")).toBe(0);
    expect((await rows("select state from public.foundation_job_approvals where token_hash = (select token_hash from public.foundation_job_approvals order by created_at desc limit 1)"))[0]!.state).toBe("issued");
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
    const tokenHash = (await rows("select token_hash from public.foundation_job_approvals"))[0]!.token_hash as string;
    const logicalKey = (await rows("select logical_key from public.foundation_job_intents"))[0]!.logical_key as string;
    await expect(ledger.transact((s) => { delete s.approvals[tokenHash]; })).rejects.toBeInstanceOf(LedgerUnsupportedMutation);
    await expect(ledger.transact((s) => { s.intents[logicalKey]!.capUnits += 1; })).rejects.toBeInstanceOf(LedgerUnsupportedMutation);
    await expect(ledger.transact((s) => { s.intents[logicalKey]!.approvalTokenHash = "0".repeat(64); })).rejects.toBeInstanceOf(LedgerUnsupportedMutation);
    await expect(ledger.transact((s) => { s.intents[logicalKey]!.requestDigest = sha256("other"); })).rejects.toBeInstanceOf(LedgerUnsupportedMutation);
    await expect(ledger.transact((s) => { void s.intents[logicalKey]; s.entries.pop(); })) /* entries are exposed for the intents read */.rejects.toBeInstanceOf(LedgerUnsupportedMutation);
    // a point-lookup ledger cannot answer a scan; it says so instead of answering from a partial view
    await expect(ledger.transact((s) => Object.keys(s.intents))).rejects.toBeInstanceOf(LedgerUnsupportedAccess);
    await expect(ledger.transact((s) => Object.keys(s.approvals))).rejects.toBeInstanceOf(LedgerUnsupportedAccess);
    await expect(ledger.transact((s) => Object.keys(s.jobOwner))).rejects.toBeInstanceOf(LedgerUnsupportedAccess);
  });
});

describe("replay and duplicate delivery", () => {
  it("replay after commit, on a fresh process, returns the first job and writes no ledger row", async () => {
    const w = await world();
    const first = await controllerOn(w).createJobFromApprovedPlan(w.request());
    const before = JSON.stringify(await sqlSnapshot(db));
    let writes = 0;
    const inner = pgliteRpc(db);
    const counted: LedgerRpc = { load: (r) => inner.load(r), apply: (reads, diff) => { writes += 1; return inner.apply(reads, diff); } };
    const again = await controllerOn(w, createSqlLedger(counted)).createJobFromApprovedPlan(w.request());
    expect(again).toEqual(first);
    expect(JSON.stringify(await sqlSnapshot(db))).toBe(before);
    expect(writes).toBe(0); // nothing was written at all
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
    const { diff: beginDiff, reads: beginReads } = await captureBegin(w);
    const rpc = pgliteRpc(db);
    // Bob's principal / workspace written over Alice's approval
    const forged = structuredClone(beginDiff);
    forged.intentsInsert[0]!.principal = BOB;
    await expect(rpc.apply(beginReads, forged)).rejects.toMatchObject({ message: expect.stringMatching(/JOB_INTENT_KEY_MISMATCH|JOB_INTENT_APPROVAL_MISMATCH|violates check/) });
    const crossWs = structuredClone(beginDiff);
    crossWs.intentsInsert[0]!.workspaceKey = "pilot-beta";
    await expect(rpc.apply(beginReads, crossWs)).rejects.toMatchObject({ code: expect.stringMatching(/23514|P0001/) });
    // Bob as principal over Alice's approval, with the logical key correctly derived for Bob and Alice's binding left as it was
    const asBob = structuredClone(beginDiff);
    const bobKey = (await db.query<{ k: string }>("select public.foundation_job_logical_key($1, 'create_job_from_approved_plan', $2) as k", [BOB, asBob.intentsInsert[0]!.requestDigest])).rows[0]!.k;
    asBob.intentsInsert[0]!.principal = BOB;
    asBob.intentsInsert[0]!.logicalKey = bobKey;
    asBob.approvalsConsume[0]!.consumedBy = bobKey;
    await expect(rpc.apply(beginReads, asBob)).rejects.toBeDefined();
    // Bob's approval consumed by Alice's logical key
    const swapped = structuredClone(beginDiff);
    swapped.approvalsConsume[0]!.tokenHash = bob.token ? (await rows("select token_hash from public.foundation_job_approvals where actor = '" + BOB + "'"))[0]!.token_hash as string : "";
    await expect(rpc.apply(beginReads, swapped)).rejects.toMatchObject({ message: expect.stringContaining("JOB_APPROVAL_CONSUMER_MISMATCH") });
    expect(await count("foundation_job_intents")).toBe(0);
    expect((await rows("select state from public.foundation_job_approvals")).every((r) => r.state === "issued")).toBe(true);
  });

  it("client roles reach nothing: no table read, no function call; the service role can call the two functions and cannot read tables", async () => {
    await expect((async () => { await db.exec("set role authenticated"); try { await db.query("select * from public.foundation_job_intents"); } finally { await db.exec("reset role"); } })()).rejects.toMatchObject({ message: expect.stringContaining("permission denied") });
    await expect((async () => { await db.exec("set role anon"); try { await db.query("select public.load_foundation_job_ledger_rows('{}'::jsonb)"); } finally { await db.exec("reset role"); } })()).rejects.toMatchObject({ message: expect.stringContaining("permission denied") });
    await expect((async () => { await db.exec("set role authenticated"); try { await db.query("select public.apply_foundation_job_ledger('{}'::jsonb, '{}'::jsonb)"); } finally { await db.exec("reset role"); } })()).rejects.toMatchObject({ message: expect.stringContaining("permission denied") });
    await db.exec("set role service_role");
    try {
      expect((await db.query("select public.load_foundation_job_ledger_rows('{}'::jsonb) as r")).rows).toHaveLength(1);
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
    const { diff: beginDiff, reads } = await captureBegin(w);
    const bad = structuredClone(beginDiff);
    bad.intentsInsert[0]!.logicalKey = sha256("something else");
    bad.approvalsConsume[0]!.consumedBy = bad.intentsInsert[0]!.logicalKey;
    const rpc = pgliteRpc(db);
    await expect(rpc.apply(reads, bad)).rejects.toMatchObject({ message: expect.stringContaining("JOB_INTENT_KEY_MISMATCH") });
  });
});

describe("scale shape: a transaction touches only the rows it needs (F2)", () => {
  /** Loads rows per controller call, with the ledger holding `jobs` jobs of the SAME person. */
  async function rowsTouched(jobs: number) {
    await resetLedger(db);
    await seedJobs(db, jobs);
    const fake = new FakeStore();
    const crasher = new Crasher();
    const inner = pgliteRpc(db);
    const seen = { loads: 0, rows: 0, widest: 0, applies: 0, applyRows: 0 };
    const rpc: LedgerRpc = {
      async load(r) {
        const out = await inner.load(r);
        const n = out.approvals.length + out.intents.length + out.entries.length + out.clientKeys.length + out.untiedPins.length;
        seen.loads += 1; seen.rows += n; seen.widest = Math.max(seen.widest, n);
        return out;
      },
      async apply(reads, diff) { seen.applies += 1; seen.applyRows += reads.approvals.length + reads.intents.length; return inner.apply(reads, diff); },
    };
    const controller = createJobAuthority({ ledger: createSqlLedger(rpc), store: syntheticStore(fake, fake.port(crasher)), authority: new FakeAuthority().port(crasher), now: () => 1_000_000 });
    const status = await controller.readJobStatus({ principal: ACTOR, jobId: seedJobId(Math.ceil(jobs / 2)) });
    expect(status.code).toBe("OK");
    const afterStatus = { loads: seen.loads, rows: seen.rows };
    const w = await makeWorld({ ledger: createSqlLedger(inner), snapshot: () => sqlSnapshot(db) }, { docs: [doc(90_000)], tag: `shape${jobs}` });
    const before = { ...seen };
    const created = await controllerOn(w, createSqlLedger(rpc)).createJobFromApprovedPlan(w.request());
    expect(created.code).toBe("OK");
    return { status: afterStatus, create: { loads: seen.loads - before.loads, rows: seen.rows - before.rows, widest: seen.widest, applyRows: seen.applyRows - before.applyRows } };
  }

  it("a status poll and a create load the same few rows whether the person has 20 jobs or 220", async () => {
    const small = await rowsTouched(20);
    const large = await rowsTouched(220);
    expect(large.status.rows).toBe(small.status.rows);
    expect(large.status.loads).toBe(small.status.loads);
    expect(large.create.rows).toBe(small.create.rows);
    expect(large.create.loads).toBe(small.create.loads);
    expect(large.status.rows).toBeLessThanOrEqual(6);
    expect(large.create.rows).toBeLessThanOrEqual(40);
    expect(large.create.widest).toBeLessThanOrEqual(6); // no single load is more than a few rows
    expect(large.create.applyRows).toBeLessThanOrEqual(8); // and only a few rows are locked and validated
  });

  it("the load function returns exactly the rows named, never a table", async () => {
    await resetLedger(db);
    await seedJobs(db, 60);
    const rpc = pgliteRpc(db);
    const key = (await rows("select logical_key from public.foundation_job_intents order by created_seq limit 1 offset 17"))[0]!.logical_key as string;
    const one = await rpc.load({ approvals: [], intents: [key], jobs: [], clientKeys: [], pinPrincipals: [] });
    expect([one.intents.length, one.entries.length, one.approvals.length, one.clientKeys.length, one.untiedPins.length]).toEqual([1, 1, 0, 0, 0]);
    const nothing = await rpc.load({ approvals: [], intents: [], jobs: [], clientKeys: [], pinPrincipals: [] });
    expect(Object.values(nothing).flat()).toEqual([]);
    const byJob = await rpc.load({ approvals: [], intents: [], jobs: [seedJobId(5), seedJobId(6)], clientKeys: [], pinPrincipals: [] });
    expect(byJob.intents.map((i) => i.jobId).sort()).toEqual([seedJobId(5), seedJobId(6)].sort());
    const pins = await rpc.load({ approvals: [], intents: [], jobs: [], clientKeys: [], pinPrincipals: [ACTOR] });
    expect(pins.untiedPins).toEqual([]); // 60 pins of this person, every one tied to a job: none is offered for eviction
  });
});

describe("client key pins: eviction runs on SQL like it does in memory", () => {
  const refuseMany = async (w: Awaited<ReturnType<typeof makeWorld>>, c: ReturnType<typeof controllerOn>, n: number) => {
    for (let i = 0; i < n; i += 1) {
      // an unknown approval token: the key is pinned, then the request is refused, so the pin never becomes a job
      const out = await c.createJobFromApprovedPlan(w.request({ clientKey: `evict-key-${String(i).padStart(10, "0")}`, approvalToken: `unknown-token-${i}-xxxxxxxxxxxx`, authorizationRevision: 10 + i }));
      expect(out.code).not.toBe("OK");
    }
  };

  it("keeps the newest 256 pins that never became a job and never touches a pin tied to a job; memory and SQL end identical", async () => {
    const m = await makeWorld(memoryWorldLedger(), { docs: [doc(78)], tag: "evict" });
    const s = await world({ docs: [doc(78)], tag: "evict" });
    expect((await m.make().createJobFromApprovedPlan(m.request())).code).toBe("OK"); // one pin tied to a job
    expect((await controllerOn(s).createJobFromApprovedPlan(s.request())).code).toBe("OK");
    await refuseMany(m, m.make(), 262);
    await refuseMany(s, controllerOn(s), 262);
    const keysOf = (state: Awaited<ReturnType<typeof sqlSnapshot>>) => Object.keys(state.clientKeys);
    const sqlKeys = keysOf(await s.snapshot());
    expect(sqlKeys.sort()).toEqual(keysOf(await m.snapshot()).sort()); // the same pins survive
    expect(sqlKeys).toHaveLength(257); // 256 refused ones + the one tied to the job
    expect(await count("foundation_job_client_keys")).toBe(257);
    expect((await rows("select count(*)::int as n from public.foundation_job_client_keys where tied"))[0]!.n).toBe(1);
    expect((await rows("select count(*)::int as n from public.foundation_job_client_keys where not tied"))[0]!.n).toBe(256);
  });
});

describe("a read-modify-write on an existing row cannot lose an update (row versions, interleaved)", () => {
  it("two writers read the same intent; the second to apply is told the row moved, re-reads, and BOTH changes survive", async () => {
    const w = await world({ docs: [doc(79)], tag: "rmw" });
    await controllerOn(w).createJobFromApprovedPlan(w.request());
    const key = (await rows("select logical_key from public.foundation_job_intents"))[0]!.logical_key as string;
    const attempts: number[] = [];
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let reached!: () => void;
    const atApply = new Promise<void>((resolve) => { reached = resolve; });
    const slow = createSqlLedger(pgliteRpc(db), { beforeApply: async (attempt) => { attempts.push(attempt); if (attempt === 1) { reached(); await held; } } });
    const fast = createSqlLedger(pgliteRpc(db));
    const first = slow.transact((s) => { s.intents[key]!.cancelRequested = true; });
    await atApply; // the slow writer has read version v and is about to apply
    await fast.transact((s) => { s.intents[key]!.heldCode = "COST_CAP_EXCEEDED"; }); // moves the row to v+1 (a hold before a cancel is the order the database allows)
    release();
    await first;
    expect(attempts).toEqual([1, 2]); // the stale apply was refused and the function ran again on the committed row
    const row = (await rows("select held_code, cancel_requested, row_version::int as v from public.foundation_job_intents"))[0]!;
    expect(row).toMatchObject({ held_code: "COST_CAP_EXCEEDED", cancel_requested: true });
  });
});

/*
  R6 (W35-08 @ 7612dbd2): a unit completes exactly once. The completion is a compare-and-set inside ONE ledger transaction; the final outcome is
  decided there (cancel, then held/failed, then what the caller observed); the incur entry is appended in the same transaction and only by the
  winner; the loser returns the stored outcome and code and writes nothing. On SQL the transaction is "run fn on the rows it read, then lock and
  version-check every row it read": a loser whose apply is refused as stale runs again on the winner's committed row.
*/
describe("a unit completes exactly once (R6): double completion, double charge, completion racing cancel and revoke", () => {
  /** Holds the FIRST completion at the write that closes the unit (the diff that appends the incur entry). */
  function holdAtRecord() {
    let release!: () => void;
    let reached!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    const hit = new Promise<void>((resolve) => { reached = resolve; });
    return { reached: hit, release, beforeApply: async (attempt: number, diff: LedgerDiff) => { if (attempt === 1 && diff.entriesInsert.some((e) => e.kind === "incur")) { reached(); await released; } } };
  }
  async function runningJob(tag: string, n: number, quote = 40, cap = 60) {
    const w = await world({ docs: [doc(n)], tag, quote, cap });
    const c = controllerOn(w);
    const jobId = (await c.createJobFromApprovedPlan(w.request())).job_id!;
    expect((await c.beginUnit({ jobId, unitId: "u0", maxUnits: 10 })).proceed).toBe(true);
    return { w, c, jobId };
  }
  const unitRow = async () => ((await rows("select units, held_code, cancel_requested from public.foundation_job_intents"))[0]!);
  const incurs = async () => rows("select units::int as u, ref from public.foundation_job_ledger_entries where kind = 'incur' order by seq");

  it("a loser that observed a revoke while the winner saw none returns the winner's reply, writes nothing, holds nothing", async () => {
    const { w, c, jobId } = await runningJob("r6a", 120);
    const hold = holdAtRecord();
    const slow = controllerOn(w, createSqlLedger(pgliteRpc(db), { beforeApply: hold.beforeApply }));
    w.authority.deny.add("after_core"); // the slow delivery sees the revoke ...
    const first = slow.completeUnit({ jobId, unitId: "u0", actualUnits: 10 });
    await hold.reached;
    w.authority.deny.clear(); // ... the fast one does not
    const winner = await c.completeUnit({ jobId, unitId: "u0", actualUnits: 10 });
    expect(winner).toEqual({ accepted: true, code: "OK" });
    hold.release();
    expect(await first).toEqual(winner); // no error, the stored reply
    const row = await unitRow();
    expect((row.units as Record<string, { outcome: string; code: string; actualUnits: number }>).u0).toEqual({ maxUnits: 10, actualUnits: 10, outcome: "accepted", code: "OK" });
    expect(row.held_code).toBeNull(); // the loser's own observation is dropped
    expect(await incurs()).toEqual([{ u: 10, ref: "unit:u0" }]); // charged once
  });

  it("a completion racing a cancel: the cancel that landed first decides, the cost is still charged once", async () => {
    const { w, c, jobId } = await runningJob("r6b", 121);
    const hold = holdAtRecord();
    const slow = controllerOn(w, createSqlLedger(pgliteRpc(db), { beforeApply: hold.beforeApply }));
    const completing = slow.completeUnit({ jobId, unitId: "u0", actualUnits: 10 }); // decided "accepted" from what it saw
    await hold.reached;
    await c.cancelJob({ principal: ACTOR, jobId });
    hold.release();
    expect(await completing).toEqual({ accepted: false, code: "JOB_CANCELLED" });
    const row = await unitRow();
    expect((row.units as Record<string, { outcome: string; code: string }>).u0).toMatchObject({ outcome: "discarded_cancelled", code: "JOB_CANCELLED", actualUnits: 10 });
    expect(row.cancel_requested).toBe(true);
    expect(await incurs()).toEqual([{ u: 10, ref: "unit:u0" }]);
    expect(await c.completeUnit({ jobId, unitId: "u0", actualUnits: 10 })).toEqual({ accepted: false, code: "JOB_CANCELLED" }); // replays repeat it
  });

  it("a completion racing a hold: held beats the observed outcome, and the stored reply names the hold", async () => {
    const { w, c, jobId } = await runningJob("r6c", 122);
    const hold = holdAtRecord();
    const slow = controllerOn(w, createSqlLedger(pgliteRpc(db), { beforeApply: hold.beforeApply }));
    const completing = slow.completeUnit({ jobId, unitId: "u0", actualUnits: 10 });
    await hold.reached;
    expect((await c.beginUnit({ jobId, unitId: "u1", maxUnits: 100 })).code).toBe("COST_CAP_EXCEEDED"); // a hold lands: over the cap
    hold.release();
    expect(await completing).toEqual({ accepted: false, code: "COST_CAP_EXCEEDED" });
    expect(((await unitRow()).units as Record<string, { outcome: string; code: string }>).u0).toMatchObject({ outcome: "discarded_held", code: "COST_CAP_EXCEEDED" });
    expect(await incurs()).toEqual([{ u: 10, ref: "unit:u0" }]);
  });

  it("cancel and hold both landed before the completion: the order is cancel, then held, then what was observed", async () => {
    const { w, jobId } = await runningJob("r6f", 125);
    const key = (await rows("select logical_key from public.foundation_job_intents"))[0]!.logical_key as string;
    await createSqlLedger(pgliteRpc(db)).transact((st) => { st.intents[key]!.cancelRequested = true; st.intents[key]!.heldCode = "COST_CAP_EXCEEDED"; });
    expect(await controllerOn(w).completeUnit({ jobId, unitId: "u0", actualUnits: 10 })).toEqual({ accepted: false, code: "JOB_CANCELLED" });
    expect(((await unitRow()).units as Record<string, { outcome: string }>).u0!.outcome).toBe("discarded_cancelled");
  });

  it("eight deliveries of one completion, half of them seeing a revoke: one winner, eight identical replies, one charge", async () => {
    const { w, jobId } = await runningJob("r6d", 123);
    const ports = Array.from({ length: 8 }, () => controllerOn(w, createSqlLedger(pgliteRpc(db), { backoffMs: () => Math.random() * 3 })));
    w.authority.onCall = (phase) => { if (phase === "after_core" && Math.random() < 0.5) w.authority.deny.add("after_core"); else w.authority.deny.delete("after_core"); };
    const replies = await Promise.all(ports.map((p) => p.completeUnit({ jobId, unitId: "u0", actualUnits: 10 })));
    expect(new Set(replies.map((r) => JSON.stringify(r))).size).toBe(1);
    expect((await incurs())).toHaveLength(1);
    const row = await unitRow();
    const unit = (row.units as Record<string, { outcome: string; code: string }>).u0!;
    expect(replies[0]).toEqual({ accepted: unit.outcome === "accepted", code: unit.code });
    expect(await count("foundation_job_ledger_entries")).toBeLessThanOrEqual(3); // reserve + one incur (+ the release, when the winner's outcome stopped the job)
    expect((await rows("select count(*)::int as n from public.foundation_job_ledger_entries where kind = 'reserve'"))[0]!.n).toBe(1);
  });

  it("two completions with DIFFERENT actual units: the first one's figure is the record, the second is not charged", async () => {
    const { c, jobId } = await runningJob("r6e", 124);
    const first = await c.completeUnit({ jobId, unitId: "u0", actualUnits: 7 });
    const second = await c.completeUnit({ jobId, unitId: "u0", actualUnits: 9 });
    expect(second).toEqual(first);
    expect(await incurs()).toEqual([{ u: 7, ref: "unit:u0" }]);
  });
});

describe("the controller's own completion-race scenarios (W35-08 @ 7612dbd2) on the SQL port: invariants whoever wins", () => {
  /** Holds the first n callers until all n have arrived. */
  function barrier(n: number) {
    let arrived = 0;
    let release!: () => void;
    const open = new Promise<void>((resolve) => { release = resolve; });
    return async () => { arrived += 1; if (arrived >= n) release(); await open; };
  }
  async function running(tag: string, n: number) {
    const w = await world({ docs: [doc(n)], tag, quote: 40, cap: 60 });
    const jobId = (await controllerOn(w).createJobFromApprovedPlan(w.request())).job_id!;
    await controllerOn(w).beginUnit({ jobId, unitId: "u0", maxUnits: 9 });
    return { w, jobId };
  }
  const incurs = async () => (await sqlSnapshot(db)).entries.filter((e) => e.kind === "incur");
  const unit = async () => Object.values((await sqlSnapshot(db)).intents)[0]!.units.u0!;
  const ports = (w: Awaited<ReturnType<typeof makeWorld>>, k: number) => Array.from({ length: k }, () => controllerOn(w, createSqlLedger(pgliteRpc(db), { backoffMs: () => Math.random() * 3 })));

  it("concurrent completions with different costs (one an overrun): one outcome recorded, everyone told it, the hold matches, record == charge", async () => {
    for (const order of [[3, 4, 5, 20, 2], [20, 3, 4, 5, 2], [2, 20, 3, 5, 4]]) {
      const { w, jobId } = await running(`race-cost-${order.join("-")}`, 130 + order[0]!);
      const wait = barrier(order.length);
      w.authority.beforeAnswer = async (phase) => { if (phase === "after_core") await wait(); return undefined; };
      const replies = await Promise.all(ports(w, order.length).map((c, i) => c.completeUnit({ jobId, unitId: "u0", actualUnits: order[i]! })));
      const label = JSON.stringify(order);
      expect(new Set(replies.map((r) => JSON.stringify(r))).size, label).toBe(1);
      const charged = await incurs();
      expect(charged, label).toHaveLength(1);
      const u = await unit();
      expect(u.actualUnits, label).toBe(charged[0]!.units);
      const view = await controllerOn(w).readJobStatus({ principal: ACTOR, jobId });
      if (u.outcome === "overrun") expect(view, label).toMatchObject({ state: "HELD", code: "COST_CAP_EXCEEDED" });
      else expect(view.state, label).toBe("RUNNING");
      expect(replies[0]!.accepted, label).toBe(u.outcome === "accepted");
    }
  });

  it("a revoke seen by only ONE of two deliveries: whichever wins, the loser is told the winner's outcome and holds nothing of its own", async () => {
    for (let round = 0; round < 6; round += 1) {
      const { w, jobId } = await running(`race-revoke-${round}`, 140 + round);
      let calls = 0;
      const wait = barrier(2);
      w.authority.beforeAnswer = async (phase) => { if (phase !== "after_core") return undefined; const mine = ++calls; await wait(); return mine === 1 ? "allow" : "deny"; };
      const [first, second] = await Promise.all(ports(w, 2).map((c) => c.completeUnit({ jobId, unitId: "u0", actualUnits: 3 })));
      expect(second).toEqual(first);
      const u = await unit();
      expect(await incurs()).toHaveLength(1);
      const state = (await controllerOn(w).readJobStatus({ principal: ACTOR, jobId })).state;
      if (u.outcome === "accepted") { expect(first).toEqual({ accepted: true, code: "OK" }); expect(state).toBe("RUNNING"); }
      else { expect(u.outcome).toBe("discarded_revoked"); expect(first).toEqual({ accepted: false, code: "COMPILE_SOURCE_AUTHORITY_REVOKED" }); expect(state).toBe("HELD"); }
    }
  });

  it("a cancel that lands while the unit is in flight discards it even though the completion had decided to accept; cost 4 still charged, 36 released", async () => {
    const { w, jobId } = await running("race-cancel", 150);
    let parked!: () => void;
    const parkedSignal = new Promise<void>((resolve) => { parked = resolve; });
    let resume!: () => void;
    const resumeSignal = new Promise<void>((resolve) => { resume = resolve; });
    w.authority.beforeAnswer = async (phase) => { if (phase === "after_core") { parked(); await resumeSignal; } return undefined; };
    const completing = controllerOn(w).completeUnit({ jobId, unitId: "u0", actualUnits: 4 });
    await parkedSignal;
    expect((await controllerOn(w).cancelJob({ principal: ACTOR, jobId })).charge.settlement).toBe("pending");
    resume();
    expect(await completing).toEqual({ accepted: false, code: "JOB_CANCELLED" });
    expect((await unit()).outcome).toBe("discarded_cancelled");
    expect((await controllerOn(w).readJobStatus({ principal: ACTOR, jobId })).charge).toMatchObject({ incurred_units: 4, released_units: 36, settlement: "settled" });
    expect(await incurs()).toHaveLength(1);
  });

  it("duplicate delivery after the fact repeats the first reply exactly, discarded outcomes included, with no second charge", async () => {
    const { w, jobId } = await running("race-dup", 151);
    const c = controllerOn(w);
    w.authority.deny.add("after_core");
    const first = await c.completeUnit({ jobId, unitId: "u0", actualUnits: 3 });
    expect(first).toEqual({ accepted: false, code: "COMPILE_SOURCE_AUTHORITY_REVOKED" });
    w.authority.deny.clear();
    for (let i = 0; i < 3; i += 1) expect(await controllerOn(w).completeUnit({ jobId, unitId: "u0", actualUnits: i === 1 ? 9 : 3 })).toEqual(first);
    expect(await incurs()).toHaveLength(1);
    expect((await unit()).actualUnits).toBe(3);
  });
});
