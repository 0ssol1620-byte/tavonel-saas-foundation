import { describe, expect, it, vi } from "vitest";
import { type ApprovalBinding, type ApprovalRecord, OPERATION_APPROVAL_SCHEMA, bindApproval, issueApproval, scopeDigestOf, verifyApprovalUse } from "./compile-job-approval";
import {
  type AuthorityPort, type AuthorityPhase, type CreateJobRequest, type JobStorePort, type LedgerPort, type LedgerState,
  MAX_REJECTED_PINS_PER_PRINCIPAL, SWEEP_GRACE_MS, createJobAuthority, createMemoryLedger, defaultJobStorePort, storeApproval,
} from "./compile-job-v35";
import { checkLedgerInvariants } from "./compile-job-v35-invariants";
import { checkEventStream } from "./compile-job-v35-state";
import { COMPILE_STATES, type CompileJob, type CompileState, compileIdempotencyKey } from "./compile-job-store";

/*
  W35-08 acceptance, against fakes that model what the database guarantees: forward-only states, terminal
  is terminal, and an enqueue key that is the document set (so a lost reply lands on the same row).
  The ledger is the in-memory transactional port; the SQL port is not built here (see evidence: BLOCKED).
*/

const ACTOR = "11111111-1111-4111-8111-111111111111";
const WS = "pilot-alpha";
const doc = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

class SimulatedCrash extends Error {}

/** Counts every durable-boundary call; throws on the Nth, before it runs or after it returned. */
class Crasher {
  calls = 0;
  crashed = false;
  constructor(public crashAt = Number.POSITIVE_INFINITY, public mode: "before" | "after" = "before") {}
  async wrap<T>(run: () => Promise<T>): Promise<T> {
    this.calls += 1;
    const hit = this.calls === this.crashAt;
    if (hit && this.mode === "before") { this.crashed = true; throw new SimulatedCrash("before"); }
    const result = await run();
    if (hit && this.mode === "after") { this.crashed = true; throw new SimulatedCrash("after"); }
    return result;
  }
}

class FakeStore {
  jobs = new Map<string, CompileJob>();
  keyToJob = new Map<string, string>();
  events: Array<{ jobId: string; sequence: number; state: CompileState; errorCode: string | null }> = [];
  digests = new Map<string, string>();
  private sequence = 0;
  private nextId = 1;
  enqueueCalls = 0;
  failAdvance = false;
  failRead = false;
  /** When set, the next read returns its (now stale) answer only after the test calls resume: a window between read and write. */
  parkNextRead: { parked: () => void; resume: Promise<void> } | null = null;
  port(crasher: Crasher): JobStorePort {
    return {
      enqueue: (input) => crasher.wrap(async () => {
        this.enqueueCalls += 1;
        const key = compileIdempotencyKey(input.workspaceKey, input.documentIds);
        const existing = this.keyToJob.get(key);
        if (existing) return { ok: true as const, value: { jobId: existing, state: this.jobs.get(existing)!.state, created: false } };
        const jobId = `cjob-${String(this.nextId++).padStart(32, "0")}`;
        const now = new Date(0).toISOString();
        this.jobs.set(jobId, { jobId, workspaceKey: input.workspaceKey, createdByUserId: input.createdByUserId, authorizationRevision: input.authorizationRevision,
          documentIds: [...new Set(input.documentIds)], state: "preflight", collectionId: null, errorCode: null, blocked: [], blockedResolution: null,
          documentsTotal: input.documentIds.length, documentsReady: 0, corpusId: null, batchIndex: null, batchCount: null, createdAt: now, updatedAt: now, settledAt: null });
        this.keyToJob.set(key, jobId);
        this.log(jobId);
        return { ok: true as const, value: { jobId, state: "preflight" as const, created: true } };
      }),
      read: (workspaceKey, jobId) => crasher.wrap(async () => {
        if (this.failRead) return { ok: false as const, code: "COMPILE_JOB_STORE_READ_FAILED" as const };
        const job = this.jobs.get(jobId);
        const answer = job && job.workspaceKey === workspaceKey ? { ok: true as const, value: structuredClone(job) } : { ok: false as const, code: "COMPILE_JOB_NOT_FOUND" as const };
        const park = this.parkNextRead;
        if (park) { this.parkNextRead = null; park.parked(); await park.resume; }
        return answer;
      }),
      advance: (input) => crasher.wrap(async () => {
        if (this.failAdvance) return { ok: false as const, code: "COMPILE_JOB_STORE_WRITE_FAILED" as const };
        const job = this.jobs.get(input.jobId);
        if (!job || job.workspaceKey !== input.workspaceKey) return { ok: false as const, code: "COMPILE_JOB_NOT_FOUND" as const };
        const rank = (state: CompileState) => COMPILE_STATES.indexOf(state);
        const settled = job.state === "ready" || job.state === "failed" || job.state === "cancelled";
        if (settled || rank(input.state) < rank(job.state)) return { ok: true as const, value: { state: job.state, changed: false } };
        const changed = input.state !== job.state || (input.errorCode ?? null) !== job.errorCode;
        job.state = input.state;
        job.errorCode = input.errorCode ?? job.errorCode;
        if (input.candidateManifestDigest) this.digests.set(job.jobId, input.candidateManifestDigest);
        if (input.state === "ready" || input.state === "failed" || input.state === "cancelled") job.settledAt = new Date(0).toISOString();
        if (changed) this.log(job.jobId);
        return { ok: true as const, value: { state: job.state, changed } };
      }),
    };
  }
  private log(jobId: string) {
    const job = this.jobs.get(jobId)!;
    this.events.push({ jobId, sequence: ++this.sequence, state: job.state, errorCode: job.errorCode });
  }
  forceCancel(jobId: string) {
    const job = this.jobs.get(jobId)!;
    job.state = "cancelled"; this.log(jobId);
  }
  forceComplete(jobId: string, state: "ready" | "review_required") {
    const job = this.jobs.get(jobId)!;
    job.state = state; this.log(jobId);
  }
  /** Direct write as a legacy worker would, outside the controller. */
  forceFail(jobId: string, errorCode: string) {
    const job = this.jobs.get(jobId)!;
    job.state = "failed"; job.errorCode = errorCode; this.log(jobId);
  }
}

class FakeAuthority {
  epoch: number | null = 7;
  deny = new Set<AuthorityPhase>();
  unavailable = new Set<AuthorityPhase>();
  onCall: ((phase: AuthorityPhase) => void) | null = null;
  /** Lets a test park a caller inside the permission check (an async seam) and/or force its answer. */
  beforeAnswer: ((phase: AuthorityPhase) => Promise<"allow" | "deny" | undefined | void>) | null = null;
  port(crasher: Crasher): AuthorityPort {
    return {
      policyEpoch: () => crasher.wrap(async () => this.epoch),
      sourceAccess: (ctx) => crasher.wrap(async () => {
        this.onCall?.(ctx.phase);
        const forced = await this.beforeAnswer?.(ctx.phase);
        if (forced) return forced;
        return this.unavailable.has(ctx.phase) ? "unavailable" : this.deny.has(ctx.phase) ? "deny" : "allow";
      }),
    };
  }
}

function crashingLedger(inner: LedgerPort, crasher: Crasher): LedgerPort {
  return { transact: (fn) => crasher.wrap(() => inner.transact(fn)) };
}

type World = ReturnType<typeof makeWorld>;
function makeWorld(options: { cap?: number; quote?: number; docs?: string[]; nowMs?: number; enforce?: boolean } = {}) {
  const store = new FakeStore();
  const authority = new FakeAuthority();
  const ledger = createMemoryLedger(undefined, { enforce: options.enforce ?? true });
  const quote = options.quote ?? 40;
  const documentIds = options.docs ?? [doc(1), doc(2)];
  const nowMs = options.nowMs ?? 1_000_000;
  const clock = { nowMs };
  const planInput = { planDigest: `sha256:${"a".repeat(64)}`, quotedUnits: quote, destination: "world:cand-1", workspaceKey: WS, documentIds, state: "AWAITING_APPROVAL" };
  const decision = { granted: true, costCapUnits: options.cap ?? 60, ttlMs: 600_000 };
  const bound = bindApproval({ plan: planInput, session: { actorUserId: ACTOR, policyEpoch: 7, nowMs }, decision });
  if (!bound.ok) throw new Error(bound.code);
  const issued = issueApproval(bound.binding);
  const approvals: ApprovalRecord[] = [issued.record];
  const make = (crasher = new Crasher()) => createJobAuthority({
    ledger: crashingLedger(ledger, crasher), store: store.port(crasher), authority: authority.port(crasher), now: () => clock.nowMs,
  });
  const request = (over: Partial<CreateJobRequest> = {}): CreateJobRequest => ({
    principal: ACTOR, clientKey: "client-key-0000000001", approvalToken: issued.token, presented: bound.binding, documentIds,
    acceptedUnits: quote, authorizationRevision: 3, connectorViewerEnabled: false, ...over,
  });
  return { store, authority, ledger, clock, make, request, binding: bound.binding, token: issued.token, issued, approvals, documentIds, quote };
}
async function ready(world: World) { await storeApproval(world.ledger, world.issued.record); return world; }

const charges = (state: LedgerState, kind: string) => state.entries.filter((e) => e.kind === kind);

describe("approval binding at the job boundary (acceptance 1)", () => {
  it("consumes the approval once and an identical retry returns the same job", async () => {
    const w = await ready(makeWorld());
    const a = w.make();
    const first = await a.createJobFromApprovedPlan(w.request());
    expect(first).toMatchObject({ state: "QUEUED", code: "OK", activation: "not_activated" });
    expect(first.job_id).toMatch(/^cjob-/);
    const again = await a.createJobFromApprovedPlan(w.request());
    const newKeySameContent = await a.createJobFromApprovedPlan(w.request({ clientKey: "client-key-0000000002" }));
    expect(again.job_id).toBe(first.job_id);
    expect(newKeySameContent.job_id).toBe(first.job_id);
    const snapshot = w.ledger.snapshot();
    expect(Object.values(snapshot.approvals).filter((r) => r.state === "consumed")).toHaveLength(1);
    expect(Object.keys(snapshot.intents)).toHaveLength(1);
    expect(w.store.jobs.size).toBe(1);
  });

  it("refuses a second, different request on the same approval and a reused client key with other content", async () => {
    const w = await ready(makeWorld());
    const a = w.make();
    await a.createJobFromApprovedPlan(w.request());
    const other = await a.createJobFromApprovedPlan(w.request({ clientKey: "client-key-0000000003", authorizationRevision: 4 }));
    expect(other).toMatchObject({ code: "APPROVAL_ALREADY_CONSUMED", job_id: null });
    const conflict = await a.createJobFromApprovedPlan(w.request({ authorizationRevision: 5 }));
    expect(conflict.code).toBe("IDEMPOTENCY_CONFLICT");
    expect(w.store.jobs.size).toBe(1);
    expect(charges(w.ledger.snapshot(), "reserve")).toHaveLength(1);
  });

  it("changing any bound field requires a new approval: nothing is consumed, nothing is created", async () => {
    const w = await ready(makeWorld());
    const a = w.make();
    const mutated: Array<Partial<ApprovalBinding>> = [
      { planDigest: `sha256:${"c".repeat(64)}` }, { costCapUnits: 61 }, { destination: "world:other" }, { policyEpoch: 8 },
      { actor: "someone-else" }, { expiresAtMs: w.binding.expiresAtMs + 1 }, { workspaceKey: "pilot-beta" },
    ];
    for (const [i, change] of mutated.entries()) {
      const result = await a.createJobFromApprovedPlan(w.request({ clientKey: `client-key-m000000000${i}`, presented: { ...w.binding, ...change } }));
      expect(result.code, JSON.stringify(change)).toBe("APPROVAL_BINDING_MISMATCH");
    }
    const otherScope = await a.createJobFromApprovedPlan(w.request({ clientKey: "client-key-m100000000", documentIds: [doc(1), doc(9)] }));
    expect(otherScope.code).toBe("APPROVAL_BINDING_MISMATCH");
    expect(w.store.jobs.size).toBe(0);
    expect(Object.values(w.ledger.snapshot().approvals).every((r) => r.state === "issued")).toBe(true);
  });

  it("refuses an expired approval, another principal, and an unknown token", async () => {
    const w = await ready(makeWorld());
    const a = w.make();
    expect((await a.createJobFromApprovedPlan(w.request({ principal: "mallory" }))).code).toBe("APPROVAL_ACTOR_MISMATCH");
    expect((await a.createJobFromApprovedPlan(w.request({ approvalToken: "apv_unknown" }))).code).toBe("APPROVAL_UNKNOWN");
    w.clock.nowMs = w.binding.expiresAtMs;
    expect((await a.createJobFromApprovedPlan(w.request())).code).toBe("APPROVAL_EXPIRED");
    expect(w.store.jobs.size).toBe(0);
  });

  it("ignores an actor or cost smuggled onto the request object", async () => {
    const w = await ready(makeWorld());
    const hostile = { ...w.request(), actor: "attacker", costCapUnits: 1e9, cost: 0 } as CreateJobRequest;
    const result = await w.make().createJobFromApprovedPlan(hostile);
    expect(result.charge.cap_units).toBe(60);
    const intent = Object.values(w.ledger.snapshot().intents)[0]!;
    expect(intent.binding.actor).toBe(ACTOR);
    expect(intent.capUnits).toBe(60);
    expect(w.store.jobs.get(result.job_id!)!.createdByUserId).toBe(ACTOR);
  });

  it("a policy-epoch change before the request leaves the approval unconsumed", async () => {
    const w = await ready(makeWorld());
    w.authority.epoch = 8;
    expect((await w.make().createJobFromApprovedPlan(w.request())).code).toBe("POLICY_EPOCH_CHANGED");
    expect(Object.values(w.ledger.snapshot().approvals)[0]!.state).toBe("issued");
  });

  it("a new approval over sources that already have a job does not create or charge a second job", async () => {
    const w = await ready(makeWorld());
    const a = w.make();
    const first = await a.createJobFromApprovedPlan(w.request());
    const second = bindApproval({ plan: { planDigest: `sha256:${"d".repeat(64)}`, quotedUnits: 40, destination: "world:cand-1", workspaceKey: WS, documentIds: w.documentIds, state: "AWAITING_APPROVAL" },
      session: { actorUserId: ACTOR, policyEpoch: 7, nowMs: w.clock.nowMs }, decision: { granted: true, costCapUnits: 90, ttlMs: 600_000 } });
    if (!second.ok) throw new Error(second.code);
    const issued = issueApproval(second.binding);
    await storeApproval(w.ledger, issued.record);
    const dup = await a.createJobFromApprovedPlan(w.request({ clientKey: "client-key-0000000009", approvalToken: issued.token, presented: second.binding }));
    expect(dup).toMatchObject({ state: "FAILED", code: "COMPILE_JOB_DUPLICATE_SCOPE", job_id: null });
    expect(w.store.jobs.size).toBe(1);
    expect(first.job_id).toMatch(/^cjob-/);
    const state = w.ledger.snapshot();
    expect(charges(state, "reserve")).toHaveLength(2);
    expect(charges(state, "reservation_release").map((e) => e.units)).toEqual([40]);
  });
});

function prng(seed: number) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const between = (rand: () => number, lo: number, hi: number) => lo + Math.floor(rand() * (hi - lo + 1));

// ---- acceptance 2: >=200 DISTINCT generated replay/restart/duplicate/crash scenarios -----------------------------------

/** A scenario signature names what was injected AND realised; two runs with the same signature are one scenario. */
const signatures = new Set<string>();

describe("one logical job and one accepted-unit charge under replay, restart, duplicates and crashes (acceptance 2)", () => {
  const DUPLICATES = [
    { name: "same-key-x1", keys: ["client-key-0000000001"] },
    { name: "same-key-x3", keys: ["client-key-0000000001", "client-key-0000000001", "client-key-0000000001"] },
    { name: "new-key-x2", keys: ["client-key-0000000001", "client-key-0000000002"] },
    { name: "mixed-x3", keys: ["client-key-0000000002", "client-key-0000000001", "client-key-0000000003"] },
  ];

  it("creation: crash before/after EVERY durable call x 4 duplicate patterns x a second crash during the restart", async () => {
    const stats = { executed: 0, crashed: 0, secondCrashed: 0, deliveries: 0 };
    // How many durable-boundary calls one clean creation makes: the crash points enumerate exactly that range.
    const probeWorld = await ready(makeWorld());
    const probe = new Crasher();
    await probeWorld.make(probe).createJobFromApprovedPlan(probeWorld.request());
    const createCalls = probe.calls;
    expect(createCalls).toBeGreaterThan(10);
    let index = 0;
    for (let crashAt = 1; crashAt <= createCalls; crashAt += 1) for (const mode of ["before", "after"] as const) for (const [d, dup] of DUPLICATES.entries()) {
      index += 1;
      const rand = prng(index);
      const quote = between(rand, 1, 50);
      const cap = quote + between(rand, 0, 25);
      const docs = Array.from({ length: between(rand, 1, 4) }, (_, i) => doc(100 * index + i));
      const w = await ready(makeWorld({ quote, cap, docs }));
      const crash2At = (crashAt * 7 + d * 3) % (createCalls + 1); // 0 = the restart does not crash
      const first = new Crasher(crashAt, mode);
      const second = new Crasher(crash2At === 0 ? Number.POSITIVE_INFINITY : crash2At, crashAt % 2 === 0 ? "before" : "after");
      const attempt = async (authority: ReturnType<World["make"]>, key: string) => {
        try { return await authority.createJobFromApprovedPlan(w.request({ clientKey: key })); } catch (error) { if (error instanceof SimulatedCrash) return null; throw error; }
      };
      await attempt(w.make(first), "client-key-0000000001"); // attempt 1 may die anywhere
      await attempt(w.make(second), "client-key-0000000001"); // the restart may die too
      const results = await Promise.all(dup.keys.map((key) => attempt(w.make(), key))); // duplicate delivery on a fresh process
      const final = await w.make().createJobFromApprovedPlan(w.request()); // a client retry after the dust settles
      const label = `crashAt ${crashAt}/${mode} crash2 ${crash2At} ${dup.name}`;
      expect(final, label).toMatchObject({ state: "QUEUED", code: "OK" });
      for (const result of results) if (result) expect(result.job_id, label).toBe(final.job_id);
      const state = w.ledger.snapshot();
      expect(w.store.jobs.size, label).toBe(1);
      expect([...w.store.jobs.keys()], label).toEqual([final.job_id]);
      expect(Object.keys(state.intents), label).toHaveLength(1);
      expect(charges(state, "reserve").map((e) => e.units), label).toEqual([quote]);
      expect(Object.values(state.approvals).filter((r) => r.state === "consumed"), label).toHaveLength(1);
      expect(w.store.jobs.get(final.job_id!)!.state, label).toBe("uploading");
      expect(checkEventStream(w.store.events, docs).ok, label).toBe(true);
      stats.executed += 1;
      stats.deliveries += 2 + dup.keys.length;
      if (first.crashed) { stats.crashed += 1; signatures.add(`create|${crashAt}|${mode}|${second.crashed ? crash2At : "-"}|${dup.name}`); }
      if (second.crashed) stats.secondCrashed += 1;
    }
    expect(stats.crashed).toBe(stats.executed); // every crash point lies inside the clean flow
    expect(stats.executed).toBe(createCalls * 2 * DUPLICATES.length);
    console.log(JSON.stringify({ event: "w35-08-create-stats", ...stats, createCalls }));
  });

  it("run phase: crash before/after EVERY durable call of units, cancel, revoke, cap hold and completion, then restart and redeliver", async () => {
    const stats = { executed: 0, crashed: 0 };
    const probeWorld = await ready(makeWorld({ quote: 30, cap: 35, docs: [doc(4999)] }));
    const probe = new Crasher();
    const probeAuthority = probeWorld.make(probe);
    const probeJob = (await probeAuthority.createJobFromApprovedPlan(probeWorld.request())).job_id!;
    probe.calls = 0;
    for (const id of ["u0", "u1", "u2"]) { await probeAuthority.beginUnit({ jobId: probeJob, unitId: id, maxUnits: 5 }); await probeAuthority.completeUnit({ jobId: probeJob, unitId: id, actualUnits: 3 }); }
    await probeAuthority.completeJob({ jobId: probeJob, candidateDigest: `sha256:${"e".repeat(64)}`, reviewRequired: false });
    const runCalls = probe.calls;
    let index = 0;
    for (const scenario of ["complete", "cancel", "revoke", "cap"] as const) for (let crashAt = 1; crashAt <= runCalls; crashAt += 1) for (const mode of ["before", "after"] as const) {
      index += 1;
      const rand = prng(index * 7919);
      const review = scenario === "complete" && crashAt % 2 === 0;
      // "cap": the third unit cannot fit in what was accepted, so it must never start.
      const quote = scenario === "cap" ? between(rand, 6, 8) : between(rand, 25, 60);
      const w = await ready(makeWorld({ quote, cap: quote + 5, docs: [doc(5000 + index)] }));
      const jobId = (await w.make().createJobFromApprovedPlan(w.request())).job_id!;
      const unitCosts = scenario === "cap" ? [3, 3, 3] : [between(rand, 1, 5), between(rand, 1, 5), between(rand, 1, 5)];
      const crasher = new Crasher(crashAt, mode);
      const drive = async (authority: ReturnType<World["make"]>) => {
        try {
          for (const [i, cost] of unitCosts.entries()) {
            if (scenario === "revoke" && i === 1) w.authority.deny.add("after_core");
            if (scenario === "cancel" && i === 1) await authority.cancelJob({ principal: ACTOR, jobId });
            const began = await authority.beginUnit({ jobId, unitId: `u${i}`, maxUnits: scenario === "cap" ? cost : cost + 1 });
            if (!began.proceed) { if (began.code === "UNIT_ALREADY_CLOSED") continue; break; } // a restarted worker skips units that already closed
            await authority.completeUnit({ jobId, unitId: `u${i}`, actualUnits: cost });
          }
          if (scenario === "complete") await authority.completeJob({ jobId, candidateDigest: `sha256:${"e".repeat(64)}`, reviewRequired: review });
        } catch (error) { if (!(error instanceof SimulatedCrash)) throw error; }
      };
      await drive(w.make(crasher));
      await drive(w.make()); // restart: same durable state, replay everything
      await drive(w.make()); // duplicate delivery
      const view = await w.make().readJobStatus({ principal: ACTOR, jobId });
      const label = `${scenario} crashAt ${crashAt}/${mode}`;
      const state = w.ledger.snapshot();
      const intent = Object.values(state.intents)[0]!;
      expect(charges(state, "reserve").map((e) => e.units), label).toEqual([quote]);
      expect(w.store.jobs.size, label).toBe(1);
      const incurred = Object.values(intent.units).reduce((n, u) => n + (u.actualUnits ?? 0), 0);
      // Never overspent: incurred stays inside what was accepted, and every unit was charged exactly once.
      expect(incurred, label).toBeLessThanOrEqual(quote);
      expect(charges(state, "incur").reduce((n, e) => n + e.units, 0), label).toBe(incurred);
      expect(new Set(charges(state, "incur").map((e) => e.ref)).size, label).toBe(charges(state, "incur").length);
      expect(charges(state, "refund" as never), label).toHaveLength(0);
      expect(view.state, label).toBe(scenario === "cancel" ? "CANCELLED" : scenario === "revoke" || scenario === "cap" ? "HELD" : review ? "REVIEW_REQUIRED" : "VERIFIED_CANDIDATE");
      expect(view.activation, label).toBe("not_activated");
      expect(view.charge.settlement, label).toBe("settled");
      expect(view.charge.released_units! + view.charge.incurred_units, label).toBe(quote);
      expect(checkEventStream(w.store.events, [doc(5000 + index)]).ok, label).toBe(true);
      stats.executed += 1;
      if (crasher.crashed) { stats.crashed += 1; signatures.add(`run|${scenario}|${crashAt}|${mode}`); }
    }
    expect(stats.crashed).toBeGreaterThanOrEqual(150);
    console.log(JSON.stringify({ event: "w35-08-run-stats", ...stats, runCalls }));
  });

  it("reports the number of DISTINCT realised scenario signatures, which is at least 200", () => {
    const create = [...signatures].filter((s) => s.startsWith("create|")).length;
    const run = [...signatures].filter((s) => s.startsWith("run|")).length;
    console.log(JSON.stringify({ event: "w35-08-distinct-signatures", distinct: signatures.size, create, run }));
    expect(signatures.size).toBeGreaterThanOrEqual(200);
    expect(create + run).toBe(signatures.size);
  });
});

// ---- acceptance 3: revalidation before scheduling and after async work ----------------------------------------------

describe("revalidation before scheduling and after async work (acceptance 3)", () => {
  it("revoked source access before scheduling holds the request: no job, no charge, released", async () => {
    const w = await ready(makeWorld());
    w.authority.deny.add("before_source_read");
    const result = await w.make().createJobFromApprovedPlan(w.request());
    expect(result).toMatchObject({ state: "HELD", code: "COMPILE_SOURCE_AUTHORITY_REVOKED", job_id: null });
    expect(w.store.enqueueCalls).toBe(0);
    expect(charges(w.ledger.snapshot(), "reserve")).toHaveLength(0);
  });

  it("an epoch bump between approval and scheduling holds it", async () => {
    const w = await ready(makeWorld());
    const crasher = new Crasher(3, "after");
    await w.make(crasher).createJobFromApprovedPlan(w.request()).catch(() => undefined);
    w.authority.epoch = 8;
    const result = await w.make().createJobFromApprovedPlan(w.request());
    expect(result).toMatchObject({ state: "HELD", code: "POLICY_EPOCH_CHANGED", current_policy_epoch: 8 });
    expect(w.store.jobs.size).toBe(0);
  });

  it("an unreadable epoch or unavailable permission check is retryable and changes nothing", async () => {
    const w = await ready(makeWorld());
    w.authority.epoch = null;
    expect(await w.make().createJobFromApprovedPlan(w.request())).toMatchObject({ code: "AUTHORITY_UNAVAILABLE", retryable: true });
    expect(Object.values(w.ledger.snapshot().approvals)[0]!.state).toBe("issued");
    w.authority.epoch = 7;
    w.authority.unavailable.add("before_source_read");
    expect(await w.make().createJobFromApprovedPlan(w.request())).toMatchObject({ code: "AUTHORITY_UNAVAILABLE", retryable: true });
    w.authority.unavailable.clear();
    expect(await w.make().createJobFromApprovedPlan(w.request())).toMatchObject({ state: "QUEUED", code: "OK" });
  });

  it("a revoke that lands during async work: the result is discarded, cost is still recorded, future work stops", async () => {
    const w = await ready(makeWorld({ quote: 40, cap: 60 }));
    const a = w.make();
    const { job_id: jobId } = await a.createJobFromApprovedPlan(w.request());
    expect(await a.beginUnit({ jobId: jobId!, unitId: "u0", maxUnits: 10 })).toEqual({ proceed: true, code: "OK" });
    w.authority.onCall = (phase) => { if (phase === "after_core") w.authority.deny.add("after_core"); };
    expect(await a.completeUnit({ jobId: jobId!, unitId: "u0", actualUnits: 9 })).toEqual({ accepted: false, code: "COMPILE_SOURCE_AUTHORITY_REVOKED" });
    const view = await a.readJobStatus({ principal: ACTOR, jobId: jobId! });
    expect(view).toMatchObject({ state: "HELD", code: "COMPILE_SOURCE_AUTHORITY_REVOKED" });
    expect(view.charge).toMatchObject({ accepted_units: 40, incurred_units: 9, released_units: 31, settlement: "settled" });
    expect(await a.beginUnit({ jobId: jobId!, unitId: "u1", maxUnits: 1 })).toEqual({ proceed: false, code: "COMPILE_SOURCE_AUTHORITY_REVOKED" });
    expect(w.store.jobs.get(jobId!)).toMatchObject({ state: "failed", errorCode: "COMPILE_SOURCE_AUTHORITY_REVOKED" });
  });

  it("a revoke before the next unit stops at that checkpoint and no unit starts", async () => {
    const w = await ready(makeWorld());
    const a = w.make();
    const { job_id: jobId } = await a.createJobFromApprovedPlan(w.request());
    await a.beginUnit({ jobId: jobId!, unitId: "u0", maxUnits: 5 });
    await a.completeUnit({ jobId: jobId!, unitId: "u0", actualUnits: 5 });
    w.authority.epoch = 8;
    expect(await a.beginUnit({ jobId: jobId!, unitId: "u1", maxUnits: 5 })).toEqual({ proceed: false, code: "POLICY_EPOCH_CHANGED" });
    expect(Object.keys(Object.values(w.ledger.snapshot().intents)[0]!.units)).toEqual(["u0"]);
  });

  it("revoked access before persisting keeps the candidate out: held, not ready", async () => {
    const w = await ready(makeWorld());
    const a = w.make();
    const { job_id: jobId } = await a.createJobFromApprovedPlan(w.request());
    await a.beginUnit({ jobId: jobId!, unitId: "u0", maxUnits: 5 });
    await a.completeUnit({ jobId: jobId!, unitId: "u0", actualUnits: 5 });
    w.authority.deny.add("before_persist");
    const result = await a.completeJob({ jobId: jobId!, candidateDigest: `sha256:${"f".repeat(64)}`, reviewRequired: false });
    expect(result).toMatchObject({ state: "HELD", code: "COMPILE_SOURCE_AUTHORITY_REVOKED", candidate_digest: null });
    expect(w.store.digests.has(jobId!)).toBe(false);
  });

  it("accepted units above the approved cap are refused before anything is consumed, enqueued or reserved", async () => {
    const w = await ready(makeWorld({ quote: 40, cap: 60 }));
    const result = await w.make().createJobFromApprovedPlan(w.request({ acceptedUnits: 61 }));
    expect(result).toMatchObject({ code: "ACCEPTED_UNITS_NOT_APPROVED", job_id: null });
    expect(w.store.enqueueCalls).toBe(0);
    expect(charges(w.ledger.snapshot(), "reserve")).toHaveLength(0);
    expect(Object.values(w.ledger.snapshot().approvals)[0]!.state).toBe("issued");
  });

  it("a unit that would pass the accepted amount is never started: held, and spend stays inside the bound", async () => {
    const w = await ready(makeWorld({ quote: 10, cap: 12 }));
    const a = w.make();
    const { job_id: jobId } = await a.createJobFromApprovedPlan(w.request());
    expect((await a.beginUnit({ jobId: jobId!, unitId: "u0", maxUnits: 6 })).proceed).toBe(true);
    await a.completeUnit({ jobId: jobId!, unitId: "u0", actualUnits: 6 });
    expect(await a.beginUnit({ jobId: jobId!, unitId: "u1", maxUnits: 5 })).toEqual({ proceed: false, code: "COST_CAP_EXCEEDED" });
    const view = await a.readJobStatus({ principal: ACTOR, jobId: jobId! });
    expect(view).toMatchObject({ state: "HELD", code: "COST_CAP_EXCEEDED" });
    expect(view.charge).toMatchObject({ incurred_units: 6, released_units: 4, overage_units: 0 });
  });

  it("a provider overrun is recorded as incurred, never trimmed, and holds the job and reports the overage", async () => {
    const w = await ready(makeWorld({ quote: 10, cap: 10 }));
    const a = w.make();
    const { job_id: jobId } = await a.createJobFromApprovedPlan(w.request());
    await a.beginUnit({ jobId: jobId!, unitId: "u0", maxUnits: 8 });
    expect(await a.completeUnit({ jobId: jobId!, unitId: "u0", actualUnits: 13 })).toEqual({ accepted: false, code: "COST_CAP_EXCEEDED" });
    const view = await a.readJobStatus({ principal: ACTOR, jobId: jobId! });
    expect(view).toMatchObject({ state: "HELD", code: "COST_CAP_EXCEEDED" });
    expect(view.charge).toMatchObject({ accepted_units: 10, incurred_units: 13, released_units: 0, overage_units: 3 });
  });

  it("a worker that failed the job on its own (revoked) is still settled when the status is read", async () => {
    const w = await ready(makeWorld());
    const a = w.make();
    const { job_id: jobId } = await a.createJobFromApprovedPlan(w.request());
    w.store.forceFail(jobId!, "COMPILE_SOURCE_AUTHORITY_REVOKED");
    const view = await a.readJobStatus({ principal: ACTOR, jobId: jobId! });
    expect(view).toMatchObject({ state: "HELD", code: "COMPILE_SOURCE_AUTHORITY_REVOKED" });
    expect(view.charge).toMatchObject({ accepted_units: 40, released_units: 40, settlement: "settled" });
  });
});

// ---- acceptance 4: cancel and settlement ------------------------------------------------------------------------------

describe("cancel and settlement (acceptance 4)", () => {
  it("cancel before any work releases the whole reservation and says so; nothing is called a refund", async () => {
    const w = await ready(makeWorld());
    const a = w.make();
    const { job_id: jobId } = await a.createJobFromApprovedPlan(w.request());
    const cancelled = await a.cancelJob({ principal: ACTOR, jobId: jobId! });
    expect(cancelled).toMatchObject({ state: "CANCELLED", code: "OK" });
    expect(cancelled.charge).toMatchObject({ accepted_units: 40, incurred_units: 0, released_units: 40, settlement: "settled" });
    expect(w.ledger.snapshot().entries.map((e) => e.kind)).toEqual(["reserve", "reservation_release"]);
    expect((await a.cancelJob({ principal: ACTOR, jobId: jobId! })).state).toBe("CANCELLED");
    expect(w.ledger.snapshot().entries).toHaveLength(2);
  });

  it("cancel with a unit in flight stops new work at once and settles only when that unit reports its real cost", async () => {
    const w = await ready(makeWorld());
    const a = w.make();
    const { job_id: jobId } = await a.createJobFromApprovedPlan(w.request());
    await a.beginUnit({ jobId: jobId!, unitId: "u0", maxUnits: 15 });
    const cancelled = await a.cancelJob({ principal: ACTOR, jobId: jobId! });
    expect(cancelled).toMatchObject({ state: "CANCELLED" });
    expect(cancelled.charge.settlement).toBe("pending");
    expect(cancelled.charge.released_units).toBeNull();
    expect(await a.beginUnit({ jobId: jobId!, unitId: "u1", maxUnits: 1 })).toEqual({ proceed: false, code: "JOB_NOT_RUNNING" });
    expect(await a.completeUnit({ jobId: jobId!, unitId: "u0", actualUnits: 11 })).toEqual({ accepted: false, code: "JOB_CANCELLED" });
    const settled = await a.readJobStatus({ principal: ACTOR, jobId: jobId! });
    expect(settled.charge).toMatchObject({ accepted_units: 40, incurred_units: 11, released_units: 29, overage_units: 0, settlement: "settled" });
  });

  it("settlement ledger: reserve - release = incurred, one entry per kind, no refund kind, replay adds nothing", async () => {
    const w = await ready(makeWorld({ quote: 30, cap: 30 }));
    const a = w.make();
    const { job_id: jobId } = await a.createJobFromApprovedPlan(w.request());
    for (const [id, cost] of [["u0", 7], ["u1", 8]] as const) { await a.beginUnit({ jobId: jobId!, unitId: id, maxUnits: cost }); await a.completeUnit({ jobId: jobId!, unitId: id, actualUnits: cost }); }
    await a.cancelJob({ principal: ACTOR, jobId: jobId! });
    for (let i = 0; i < 3; i += 1) await a.readJobStatus({ principal: ACTOR, jobId: jobId! });
    const entries = w.ledger.snapshot().entries;
    const total = (kind: string) => entries.filter((e) => e.kind === kind).reduce((n, e) => n + e.units, 0);
    expect(entries.map((e) => e.kind)).toEqual(["reserve", "incur", "incur", "reservation_release"]);
    expect(total("reserve") - total("reservation_release")).toBe(total("incur"));
    expect(total("incur")).toBe(15);
    expect(new Set(entries.map((e) => e.kind))).not.toContain("refund");
    expect(entries.map((e) => e.seq)).toEqual([1, 2, 3, 4]);
  });

  it("a cancel whose store write failed still stops all new work, says retry, and finishes on the retry", async () => {
    const w = await ready(makeWorld());
    const a = w.make();
    const { job_id: jobId } = await a.createJobFromApprovedPlan(w.request());
    w.store.failAdvance = true;
    expect(await a.cancelJob({ principal: ACTOR, jobId: jobId! })).toMatchObject({ state: "CANCELLED", code: "COMPILE_JOB_STORE_WRITE_FAILED", retryable: true });
    expect(await a.beginUnit({ jobId: jobId!, unitId: "u0", maxUnits: 1 })).toEqual({ proceed: false, code: "JOB_NOT_RUNNING" });
    w.store.failAdvance = false;
    expect(await a.cancelJob({ principal: ACTOR, jobId: jobId! })).toMatchObject({ state: "CANCELLED", code: "OK", retryable: false });
    expect(w.store.jobs.get(jobId!)!.state).toBe("cancelled");
  });

  it("cancel is refused for another principal and for a job whose candidate already exists", async () => {
    const w = await ready(makeWorld());
    const a = w.make();
    const { job_id: jobId } = await a.createJobFromApprovedPlan(w.request());
    expect((await a.cancelJob({ principal: "mallory", jobId: jobId! })).code).toBe("JOB_NOT_FOUND");
    expect((await a.readJobStatus({ principal: "mallory", jobId: jobId! })).code).toBe("JOB_NOT_FOUND");
    await a.beginUnit({ jobId: jobId!, unitId: "u0", maxUnits: 5 });
    await a.completeUnit({ jobId: jobId!, unitId: "u0", actualUnits: 5 });
    await a.completeJob({ jobId: jobId!, candidateDigest: `sha256:${"1".repeat(64)}`, reviewRequired: false });
    expect(await a.cancelJob({ principal: ACTOR, jobId: jobId! })).toMatchObject({ state: "VERIFIED_CANDIDATE", code: "JOB_ALREADY_SETTLED" });
  });
});

// ---- acceptance 5: state machine and no active pointer from a job -----------------------------------------------------

describe("job completion never moves an active pointer (acceptance 5)", () => {
  it("runs QUEUED -> RUNNING -> VERIFYING -> VERIFIED_CANDIDATE with a monotonic event stream", async () => {
    const w = await ready(makeWorld());
    const a = w.make();
    const created = await a.createJobFromApprovedPlan(w.request());
    expect(created.state).toBe("QUEUED");
    await a.beginUnit({ jobId: created.job_id!, unitId: "u0", maxUnits: 5 });
    expect((await a.readJobStatus({ principal: ACTOR, jobId: created.job_id! })).state).toBe("RUNNING");
    await a.completeUnit({ jobId: created.job_id!, unitId: "u0", actualUnits: 4 });
    expect((await a.completeJob({ jobId: created.job_id!, candidateDigest: `sha256:${"2".repeat(64)}`, reviewRequired: false })).state).toBe("VERIFIED_CANDIDATE");
    const stream = checkEventStream(w.store.events, w.documentIds);
    expect(stream).toEqual({ ok: true, states: ["PREFLIGHTED", "AWAITING_APPROVAL", "QUEUED", "RUNNING", "VERIFYING", "VERIFIED_CANDIDATE"] });
    expect(w.store.events.map((e) => e.sequence)).toEqual([...w.store.events.map((e) => e.sequence)].sort((x, y) => x - y));
  });

  it("completion leaves a separately owned pointer untouched; only an explicit CAS call moves it", async () => {
    const pointer = { active: "snap-1", epoch: 4, casCalls: 0 };
    const cas = (expected: string, next: string) => { pointer.casCalls += 1; if (pointer.active !== expected) return false; pointer.active = next; pointer.epoch += 1; return true; };
    const w = await ready(makeWorld());
    const a = w.make();
    const { job_id: jobId } = await a.createJobFromApprovedPlan(w.request());
    await a.beginUnit({ jobId: jobId!, unitId: "u0", maxUnits: 5 });
    await a.completeUnit({ jobId: jobId!, unitId: "u0", actualUnits: 5 });
    const done = await a.completeJob({ jobId: jobId!, candidateDigest: `sha256:${"3".repeat(64)}`, reviewRequired: false });
    expect(done).toMatchObject({ state: "VERIFIED_CANDIDATE", activation: "not_activated" });
    expect(pointer).toEqual({ active: "snap-1", epoch: 4, casCalls: 0 });
    expect(Object.keys(a).some((name) => /activ|pointer/i.test(name))).toBe(false);
    expect(cas("stale", "snap-2")).toBe(false);
    expect(cas("snap-1", done.candidate_digest!)).toBe(true);
    expect(pointer.casCalls).toBe(2);
  });

  it("completion is idempotent, and a different digest for the same job is a conflict", async () => {
    const w = await ready(makeWorld());
    const a = w.make();
    const { job_id: jobId } = await a.createJobFromApprovedPlan(w.request());
    await a.beginUnit({ jobId: jobId!, unitId: "u0", maxUnits: 5 });
    await a.completeUnit({ jobId: jobId!, unitId: "u0", actualUnits: 2 });
    const digest = `sha256:${"4".repeat(64)}`;
    const first = await a.completeJob({ jobId: jobId!, candidateDigest: digest, reviewRequired: true });
    expect(first).toMatchObject({ state: "REVIEW_REQUIRED", candidate_digest: digest });
    expect(await a.completeJob({ jobId: jobId!, candidateDigest: digest, reviewRequired: true })).toEqual(first);
    expect((await a.completeJob({ jobId: jobId!, candidateDigest: `sha256:${"5".repeat(64)}`, reviewRequired: true })).code).toBe("CANDIDATE_DIGEST_CONFLICT");
  });
});

describe("the default store port is the existing store", () => {
  it("is the three functions of compile-job-store, not a second queue", async () => {
    const store = await import("./compile-job-store");
    expect(defaultJobStorePort.enqueue).toBe(store.enqueueCompileJob);
    expect(defaultJobStorePort.read).toBe(store.readCompileJob);
    expect(defaultJobStorePort.advance).toBe(store.advanceCompileJob);
  });
});


// ---- independent review conditions (REVIEW_W35-08.md): each of these was ACCEPTED wrongly before the fix ----------------

const DIGEST_OK = `sha256:${"7".repeat(64)}`;
async function runningJob(options: Parameters<typeof makeWorld>[0] = {}) {
  const w = await ready(makeWorld(options));
  const a = w.make();
  const { job_id: jobId } = await a.createJobFromApprovedPlan(w.request());
  return { w, a, jobId: jobId! };
}

describe("review: accepted units are bound to the approved quote and cap (T14)", () => {
  it.each([1, 39, 41, 60, 61, 0, -1, 40.5])("quote 40 / cap 60: acceptedUnits %s is refused, nothing is consumed or created", async (accepted) => {
    const w = await ready(makeWorld({ quote: 40, cap: 60 }));
    const result = await w.make().createJobFromApprovedPlan(w.request({ acceptedUnits: accepted }));
    expect(["ACCEPTED_UNITS_NOT_APPROVED", "REQUEST_INVALID"]).toContain(result.code);
    expect(result.job_id).toBeNull();
    expect(w.store.jobs.size).toBe(0);
    expect(w.ledger.snapshot().entries).toHaveLength(0);
    expect(Object.values(w.ledger.snapshot().approvals)[0]!.state).toBe("issued");
    expect(Object.keys(w.ledger.snapshot().intents)).toHaveLength(0);
  });

  it("a binding whose quote exceeds its own cap is refused even though its digest is genuine", async () => {
    const w = makeWorld({ quote: 40, cap: 60 });
    const forged: ApprovalBinding = { ...w.binding, quotedUnits: 61 };
    const issued = issueApproval(forged);
    await storeApproval(w.ledger, issued.record);
    const result = await w.make().createJobFromApprovedPlan(w.request({ approvalToken: issued.token, presented: forged, acceptedUnits: 61 }));
    expect(result).toMatchObject({ code: "ACCEPTED_UNITS_NOT_APPROVED", job_id: null });
    expect(w.store.jobs.size).toBe(0);
  });

  it("the exact quote is accepted and is what gets reserved", async () => {
    const { w } = await runningJob({ quote: 40, cap: 60 });
    expect(charges(w.ledger.snapshot(), "reserve").map((e) => e.units)).toEqual([40]);
  });
});

describe("review: results are refused for a job the store already settled (T19)", () => {
  it("a legacy cancel written straight to the store: the straggler unit is not accepted and no candidate is recorded", async () => {
    const { w, a, jobId } = await runningJob();
    await a.beginUnit({ jobId, unitId: "u0", maxUnits: 5 });
    w.store.forceCancel(jobId);
    expect(await a.completeUnit({ jobId, unitId: "u0", actualUnits: 4 })).toEqual({ accepted: false, code: "JOB_CANCELLED" });
    const done = await a.completeJob({ jobId, candidateDigest: DIGEST_OK, reviewRequired: false });
    expect(done).toMatchObject({ state: "CANCELLED", candidate_digest: null });
    expect(Object.values(w.ledger.snapshot().intents)[0]!.candidateDigest).toBeNull();
    expect(w.store.digests.has(jobId)).toBe(false);
    expect(done.charge).toMatchObject({ incurred_units: 4, released_units: 36, settlement: "settled" });
  });

  it("a legacy failure (revoked) written straight to the store: the straggler unit is not accepted and no candidate is recorded", async () => {
    const { w, a, jobId } = await runningJob();
    await a.beginUnit({ jobId, unitId: "u0", maxUnits: 5 });
    w.store.forceFail(jobId, "COMPILE_SOURCE_AUTHORITY_REVOKED");
    expect((await a.completeUnit({ jobId, unitId: "u0", actualUnits: 4 })).accepted).toBe(false);
    const done = await a.completeJob({ jobId, candidateDigest: DIGEST_OK, reviewRequired: false });
    expect(done).toMatchObject({ state: "HELD", candidate_digest: null });
    expect(Object.values(w.ledger.snapshot().intents)[0]!.candidateDigest).toBeNull();
  });

  it("a legacy non-held failure: unit refused, state FAILED", async () => {
    const { w, a, jobId } = await runningJob();
    await a.beginUnit({ jobId, unitId: "u0", maxUnits: 5 });
    w.store.forceFail(jobId, "NO_DOCUMENT_COULD_BE_READ");
    expect((await a.completeUnit({ jobId, unitId: "u0", actualUnits: 2 })).accepted).toBe(false);
    expect((await a.completeJob({ jobId, candidateDigest: DIGEST_OK, reviewRequired: false })).state).toBe("FAILED");
  });

  it("units still open after a hold are not accepted when they finish, but their real cost is recorded", async () => {
    const { w, a, jobId } = await runningJob({ quote: 40, cap: 60 });
    await a.beginUnit({ jobId, unitId: "u0", maxUnits: 5 });
    await a.beginUnit({ jobId, unitId: "u1", maxUnits: 5 });
    w.authority.epoch = 8;
    expect(await a.beginUnit({ jobId, unitId: "u2", maxUnits: 5 })).toEqual({ proceed: false, code: "POLICY_EPOCH_CHANGED" });
    const late = await a.completeUnit({ jobId, unitId: "u0", actualUnits: 3 });
    expect(late.accepted).toBe(false);
    expect((await a.completeUnit({ jobId, unitId: "u1", actualUnits: 2 })).accepted).toBe(false);
    const view = await a.readJobStatus({ principal: ACTOR, jobId });
    expect(view).toMatchObject({ state: "HELD" });
    expect(view.charge).toMatchObject({ incurred_units: 5, released_units: 35, settlement: "settled" });
  });
});

describe("review: a job with no accepted work is not a candidate (T25)", () => {
  it("completeJob with zero units is refused, nothing is released, the store is untouched", async () => {
    const { w, a, jobId } = await runningJob();
    const result = await a.completeJob({ jobId, candidateDigest: DIGEST_OK, reviewRequired: false });
    expect(result).toMatchObject({ code: "NO_ACCEPTED_WORK", candidate_digest: null, retryable: false });
    expect(result.state).not.toBe("VERIFIED_CANDIDATE");
    expect(result.charge.settlement).toBe("pending");
    expect(w.store.jobs.get(jobId)!.state).toBe("uploading");
    expect(w.store.digests.has(jobId)).toBe(false);
    expect(charges(w.ledger.snapshot(), "reservation_release")).toHaveLength(0);
  });

  it("only discarded units do not count as work either", async () => {
    const { w, a, jobId } = await runningJob();
    await a.beginUnit({ jobId, unitId: "u0", maxUnits: 5 });
    w.authority.deny.add("after_core");
    await a.completeUnit({ jobId, unitId: "u0", actualUnits: 2 });
    w.authority.deny.clear();
    expect((await a.completeJob({ jobId, candidateDigest: DIGEST_OK, reviewRequired: false })).state).toBe("HELD");
  });
});

describe("review: candidate digest has the database's shape and is recorded only after the store took it (T21, D8)", () => {
  it.each(["not-a-sha-digest", `sha256:${"7".repeat(63)}`, `sha256:${"7".repeat(65)}`, `sha256:${"A".repeat(64)}`, `sha256:${"g".repeat(64)}`, `SHA256:${"7".repeat(64)}`, "7".repeat(64), "", `sha256:${"7".repeat(64)}\n`])("refuses %j", async (digest) => {
    const { w, a, jobId } = await runningJob();
    await a.beginUnit({ jobId, unitId: "u0", maxUnits: 5 });
    await a.completeUnit({ jobId, unitId: "u0", actualUnits: 2 });
    expect((await a.completeJob({ jobId, candidateDigest: digest, reviewRequired: false })).code).toBe("REQUEST_INVALID");
    expect(w.store.digests.has(jobId)).toBe(false);
    expect(Object.values(w.ledger.snapshot().intents)[0]!.candidateDigest).toBeNull();
  });

  it("the store holds the exact digest after completion", async () => {
    const { w, a, jobId } = await runningJob();
    await a.beginUnit({ jobId, unitId: "u0", maxUnits: 5 });
    await a.completeUnit({ jobId, unitId: "u0", actualUnits: 2 });
    const done = await a.completeJob({ jobId, candidateDigest: DIGEST_OK, reviewRequired: false });
    expect(done).toMatchObject({ state: "VERIFIED_CANDIDATE", candidate_digest: DIGEST_OK });
    expect(w.store.digests.get(jobId)).toBe(DIGEST_OK);
  });

  it("a store that refuses the write leaves no digest in the ledger, and a retry may still succeed", async () => {
    const { w, a, jobId } = await runningJob();
    await a.beginUnit({ jobId, unitId: "u0", maxUnits: 5 });
    await a.completeUnit({ jobId, unitId: "u0", actualUnits: 2 });
    w.store.failAdvance = true;
    expect(await a.completeJob({ jobId, candidateDigest: DIGEST_OK, reviewRequired: false })).toMatchObject({ retryable: true, candidate_digest: null });
    expect(Object.values(w.ledger.snapshot().intents)[0]!.candidateDigest).toBeNull();
    w.store.failAdvance = false;
    expect((await a.completeJob({ jobId, candidateDigest: DIGEST_OK, reviewRequired: false })).state).toBe("VERIFIED_CANDIDATE");
  });
});

describe("review: a broken clock fails closed (T11c)", () => {
  it.each([Number.NaN, undefined, "1000000", null, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, {}])("now() = %s is treated as expired, never as 'never expires'", async (bad) => {
    const w = await ready(makeWorld());
    w.clock.nowMs = bad as unknown as number;
    const result = await w.make().createJobFromApprovedPlan(w.request());
    expect(result).toMatchObject({ code: "APPROVAL_EXPIRED", job_id: null });
    expect(w.store.jobs.size).toBe(0);
    expect(Object.values(w.ledger.snapshot().approvals)[0]!.state).toBe("issued");
  });
});

describe("review: unit replay is revalidated and bounded (T15d)", () => {
  it("replaying a unit with a larger max is refused; the same max is answered after a fresh revalidation", async () => {
    const { w, a, jobId } = await runningJob();
    expect(await a.beginUnit({ jobId, unitId: "u0", maxUnits: 3 })).toEqual({ proceed: true, code: "OK" });
    expect(await a.beginUnit({ jobId, unitId: "u0", maxUnits: 1_000_000 })).toEqual({ proceed: false, code: "UNIT_MAX_MISMATCH" });
    expect(await a.beginUnit({ jobId, unitId: "u0", maxUnits: 2 })).toEqual({ proceed: false, code: "UNIT_MAX_MISMATCH" });
    expect(await a.beginUnit({ jobId, unitId: "u0", maxUnits: 3 })).toEqual({ proceed: true, code: "OK" });
    w.authority.deny.add("before_core");
    expect(await a.beginUnit({ jobId, unitId: "u0", maxUnits: 3 })).toEqual({ proceed: false, code: "COMPILE_SOURCE_AUTHORITY_REVOKED" });
    expect((await a.readJobStatus({ principal: ACTOR, jobId })).state).toBe("HELD");
  });
});

describe("review: a client key stays bound to the first digest even when the first attempt was refused (T20b)", () => {
  it("refused for a policy epoch, then the same key with different content is still a conflict", async () => {
    const w = await ready(makeWorld());
    w.authority.epoch = 8;
    expect((await w.make().createJobFromApprovedPlan(w.request())).code).toBe("POLICY_EPOCH_CHANGED");
    w.authority.epoch = 7;
    expect((await w.make().createJobFromApprovedPlan(w.request({ authorizationRevision: 9 }))).code).toBe("IDEMPOTENCY_CONFLICT");
    expect(w.store.jobs.size).toBe(0);
    expect((await w.make().createJobFromApprovedPlan(w.request())).state).toBe("QUEUED");
  });

  it("refused because permissions were unreadable, then the same key with different content is still a conflict", async () => {
    const w = await ready(makeWorld());
    w.authority.epoch = null;
    expect((await w.make().createJobFromApprovedPlan(w.request())).code).toBe("AUTHORITY_UNAVAILABLE");
    w.authority.epoch = 7;
    expect((await w.make().createJobFromApprovedPlan(w.request({ authorizationRevision: 9 }))).code).toBe("IDEMPOTENCY_CONFLICT");
  });
});

describe("review: shapes the real enqueue refuses are refused before the approval is consumed (D7)", () => {
  it("a non-canonical document id", async () => {
    const w = await ready(makeWorld());
    const result = await w.make().createJobFromApprovedPlan(w.request({ documentIds: ["NOT-A-UUID"] }));
    expect(["REQUEST_INVALID", "APPROVAL_BINDING_MISMATCH"]).toContain(result.code);
    expect(Object.values(w.ledger.snapshot().approvals)[0]!.state).toBe("issued");
  });
  it("an approval for a non-uuid actor or a non-canonical document id cannot be issued", () => {
    const plan = { planDigest: `sha256:${"a".repeat(64)}`, quotedUnits: 40, destination: "world:c", workspaceKey: WS, documentIds: [doc(1)], state: "AWAITING_APPROVAL" };
    const session = { actorUserId: ACTOR, policyEpoch: 7, nowMs: 1_000_000 };
    const decision = { granted: true, costCapUnits: 60, ttlMs: 60_000 };
    expect(bindApproval({ plan, session: { ...session, actorUserId: "someone" }, decision })).toEqual({ ok: false, code: "APPROVAL_INPUT_INVALID" });
    expect(bindApproval({ plan: { ...plan, documentIds: ["DOC-1"] }, session, decision })).toEqual({ ok: false, code: "APPROVAL_INPUT_INVALID" });
    expect(bindApproval({ plan, session, decision }).ok).toBe(true);
  });
});

// ---- re-review LOW findings (N12, N13, N19, N17, N05): tests first ---------------------------------------------------------

describe("re-review: unit ids are validated and looked up without the prototype chain (N12)", () => {
  it.each(["constructor", "__proto__", "toString", "valueOf", "hasOwnProperty", "prototype", "isPrototypeOf", "", "a".repeat(65), "u0​", "u 0", "аbc", "u0\n"])("unit id %j is rejected with a machine-readable code and never throws", async (unitId) => {
    const { w, a, jobId } = await runningJob();
    expect(await a.beginUnit({ jobId, unitId, maxUnits: 3 })).toEqual({ proceed: false, code: "UNIT_ID_INVALID" });
    expect(await a.completeUnit({ jobId, unitId, actualUnits: 1 })).toEqual({ accepted: false, code: "UNIT_ID_INVALID" });
    expect(Object.keys(Object.values(w.ledger.snapshot().intents)[0]!.units)).toEqual([]);
    expect(w.ledger.snapshot().entries.filter((e) => e.kind === "incur")).toHaveLength(0);
  });

  it("an unknown but well-formed unit id is UNIT_UNKNOWN, and ordinary ids still work", async () => {
    const { a, jobId } = await runningJob();
    expect(await a.completeUnit({ jobId, unitId: "never-begun", actualUnits: 1 })).toEqual({ accepted: false, code: "UNIT_UNKNOWN" });
    for (const unitId of ["u0", "unit-1", "A_b-2", "0"]) {
      expect((await a.beginUnit({ jobId, unitId, maxUnits: 2 })).proceed).toBe(true);
      expect((await a.completeUnit({ jobId, unitId, actualUnits: 1 })).accepted).toBe(true);
    }
  });
});

describe("re-review: concurrent first begins of one unit must agree on the max (N05)", () => {
  it("of five racing begins with different maxUnits exactly the first max proceeds", async () => {
    const { w, a, jobId } = await runningJob();
    const answers = await Promise.all([6, 7, 100, 6, 7].map((maxUnits) => a.beginUnit({ jobId, unitId: "race", maxUnits })));
    expect(answers.filter((r) => r.proceed)).toHaveLength(2); // the two that asked for the recorded max
    expect(answers.filter((r) => r.code === "UNIT_MAX_MISMATCH")).toHaveLength(3);
    expect(Object.values(w.ledger.snapshot().intents)[0]!.units.race!.maxUnits).toBe(answers.find((r) => r.proceed) ? 6 : -1);
  });
});

describe("re-review: a job a legacy writer completed is not shown as a reconciled full release (N13)", () => {
  it.each([["ready", "VERIFIED_CANDIDATE"], ["review_required", "REVIEW_REQUIRED"]] as const)("store -> %s with NO accepted ledger unit reads as unreconciled, not as %s and 100 percent released", async (storeState, _shown) => {
    void _shown;
    const { w, a, jobId } = await runningJob();
    w.store.forceComplete(jobId, storeState);
    const view = await a.readJobStatus({ principal: ACTOR, jobId });
    expect(view).toMatchObject({ state: "UNKNOWN", code: "LEDGER_UNRECONCILED", candidate_digest: null, activation: "not_activated" });
    expect(view.charge).toMatchObject({ settlement: "unreconciled", released_units: null, overage_units: null });
    expect(view.charge.accepted_units).toBe(0);
    expect(w.ledger.snapshot().entries.map((e) => e.kind)).toEqual(["reserve"]); // nothing released on its behalf
    expect(await a.readJobStatus({ principal: ACTOR, jobId })).toEqual(view);
  });

  it("when the ledger did accept units the completed state is shown and the unspent part is released", async () => {
    const { w, a, jobId } = await runningJob();
    await a.beginUnit({ jobId, unitId: "u0", maxUnits: 5 });
    await a.completeUnit({ jobId, unitId: "u0", actualUnits: 5 });
    w.store.forceComplete(jobId, "ready");
    const view = await a.readJobStatus({ principal: ACTOR, jobId });
    expect(view).toMatchObject({ state: "VERIFIED_CANDIDATE", code: "OK" });
    expect(view.charge).toMatchObject({ incurred_units: 5, released_units: 35, settlement: "settled" });
  });

  it("a legacy failure with no accepted unit still releases the reservation (nothing completed)", async () => {
    const { w, a, jobId } = await runningJob();
    w.store.forceFail(jobId, "NO_DOCUMENT_COULD_BE_READ");
    expect((await a.readJobStatus({ principal: ACTOR, jobId })).charge).toMatchObject({ released_units: 40, settlement: "settled" });
  });
});

describe("re-review: document count follows the real limit (N19)", () => {
  const plan = (count: number) => ({ planDigest: `sha256:${"a".repeat(64)}`, quotedUnits: 40, destination: "world:c", workspaceKey: WS,
    documentIds: Array.from({ length: count }, (_, i) => doc(i + 1)), state: "AWAITING_APPROVAL" });
  const session = { actorUserId: ACTOR, policyEpoch: 7, nowMs: 1_000_000 };
  const decision = { granted: true, costCapUnits: 60, ttlMs: 60_000 };

  it.each([[127, true], [128, true], [129, false], [500, false]])("bindApproval with %s documents: ok=%s", (count, ok) => {
    const result = bindApproval({ plan: plan(count), session, decision });
    expect(result.ok).toBe(ok);
    if (!result.ok) expect(result.code).toBe("APPROVAL_INPUT_INVALID");
  });

  it("128 documents create a job; 129 are refused before the approval is consumed", async () => {
    const w128 = await ready(makeWorld({ docs: Array.from({ length: 128 }, (_, i) => doc(i + 1)) }));
    expect(await w128.make().createJobFromApprovedPlan(w128.request())).toMatchObject({ state: "QUEUED", code: "OK" });
    const docs129 = Array.from({ length: 129 }, (_, i) => doc(i + 1));
    const w129 = await ready(makeWorld({ docs: docs129.slice(0, 128) }));
    const result = await w129.make().createJobFromApprovedPlan(w129.request({ documentIds: docs129, presented: { ...w129.binding, scopeDigest: scopeDigestOf(WS, docs129) } }));
    expect(result).toMatchObject({ code: "REQUEST_INVALID", job_id: null });
    expect(w129.store.jobs.size).toBe(0);
    expect(Object.values(w129.ledger.snapshot().approvals)[0]!.state).toBe("issued");
  });
});

describe("re-review: pinned client keys of rejected requests are bounded (N17)", () => {
  const key = (n: number) => `flood-key-${String(n).padStart(8, "0")}`;
  const pins = (w: World) => Object.keys(w.ledger.snapshot().clientKeys).length;

  it("a flood of rejected requests leaves at most MAX_REJECTED_PINS pins for that principal", async () => {
    const w = await ready(makeWorld());
    const a = w.make();
    for (let i = 0; i < MAX_REJECTED_PINS_PER_PRINCIPAL * 3; i += 1) {
      expect((await a.createJobFromApprovedPlan(w.request({ clientKey: key(i), approvalToken: "apv_unknown" }))).code).toBe("APPROVAL_UNKNOWN");
    }
    expect(pins(w)).toBe(MAX_REJECTED_PINS_PER_PRINCIPAL);
    expect(Object.values(w.ledger.snapshot().approvals)[0]!.state).toBe("issued");
  });

  it("the keys of an accepted job survive the flood and keep their conflict protection and their replay", async () => {
    const w = await ready(makeWorld());
    const a = w.make();
    const first = await a.createJobFromApprovedPlan(w.request());
    // different content from the accepted job, so every one of these is a refusal, not a replay
    for (let i = 0; i < MAX_REJECTED_PINS_PER_PRINCIPAL * 2; i += 1) await a.createJobFromApprovedPlan(w.request({ clientKey: key(i), authorizationRevision: 10 + i, approvalToken: "apv_unknown" }));
    expect((await a.createJobFromApprovedPlan(w.request({ authorizationRevision: 9 }))).code).toBe("IDEMPOTENCY_CONFLICT");
    expect((await a.createJobFromApprovedPlan(w.request())).job_id).toBe(first.job_id);
    expect(pins(w)).toBe(MAX_REJECTED_PINS_PER_PRINCIPAL + 1);
  });

  it("the oldest rejected pins go first, and another principal's pins are not touched", async () => {
    const w = await ready(makeWorld());
    const a = w.make();
    await a.createJobFromApprovedPlan(w.request({ principal: "other-principal", clientKey: key(900000), approvalToken: "apv_unknown" }));
    for (let i = 0; i < MAX_REJECTED_PINS_PER_PRINCIPAL + 5; i += 1) await a.createJobFromApprovedPlan(w.request({ clientKey: key(i), approvalToken: "apv_unknown" }));
    // oldest (0..4) were evicted: the same key with different content is no longer pinned; the newest still is
    expect((await a.createJobFromApprovedPlan(w.request({ clientKey: key(0), authorizationRevision: 9, approvalToken: "apv_unknown" }))).code).toBe("APPROVAL_UNKNOWN");
    expect((await a.createJobFromApprovedPlan(w.request({ clientKey: key(MAX_REJECTED_PINS_PER_PRINCIPAL + 4), authorizationRevision: 9, approvalToken: "apv_unknown" }))).code).toBe("IDEMPOTENCY_CONFLICT");
    expect((await a.createJobFromApprovedPlan(w.request({ principal: "other-principal", clientKey: key(900000), authorizationRevision: 9, approvalToken: "apv_unknown" }))).code).toBe("IDEMPOTENCY_CONFLICT");
  });
});

// ---- coordinator defect (W35-08b R6): the same unit completed twice under a race ----------------------------------------

/** Holds the first n callers until all n have arrived, then lets them go in arrival order. */
function barrier(n: number) {
  let arrived = 0;
  let release!: () => void;
  const open = new Promise<void>((resolve) => { release = resolve; });
  return async () => { arrived += 1; if (arrived >= n) release(); await open; };
}

describe("race: a unit completes exactly once and is charged exactly once", () => {
  const incurEntries = (w: World) => w.ledger.snapshot().entries.filter((e) => e.kind === "incur");
  const unitOfJob = (w: World, id: string) => Object.values(w.ledger.snapshot().intents)[0]!.units[id]!;

  it("two concurrent completions with different costs: one wins, the loser gets the first outcome, one charge, record == charge", async () => {
    const { w, a, jobId } = await runningJob();
    await a.beginUnit({ jobId, unitId: "u0", maxUnits: 9 });
    w.authority.beforeAnswer = (() => { const wait = barrier(2); return async (phase: AuthorityPhase) => { if (phase === "after_core") await wait(); }; })();
    const [first, second] = await Promise.all([a.completeUnit({ jobId, unitId: "u0", actualUnits: 3 }), a.completeUnit({ jobId, unitId: "u0", actualUnits: 5 })]);
    expect(second).toEqual(first);
    expect(incurEntries(w)).toHaveLength(1);
    expect(unitOfJob(w, "u0").actualUnits).toBe(incurEntries(w)[0]!.units);
    expect(unitOfJob(w, "u0").outcome).toBe("accepted");
    const view = await a.readJobStatus({ principal: ACTOR, jobId });
    expect(view.charge.incurred_units).toBe(incurEntries(w)[0]!.units);
  });

  it("five concurrent completions (one an overrun): exactly one outcome is recorded, everyone is told that outcome, the hold matches it", async () => {
    for (const order of [[3, 4, 5, 20, 2], [20, 3, 4, 5, 2], [2, 20, 3, 5, 4]]) {
      const { w, a, jobId } = await runningJob();
      await a.beginUnit({ jobId, unitId: "u0", maxUnits: 9 });
      w.authority.beforeAnswer = (() => { const wait = barrier(order.length); return async (phase: AuthorityPhase) => { if (phase === "after_core") await wait(); }; })();
      const replies = await Promise.all(order.map((actualUnits) => a.completeUnit({ jobId, unitId: "u0", actualUnits })));
      const label = JSON.stringify(order);
      expect(new Set(replies.map((r) => JSON.stringify(r))).size, label).toBe(1);
      expect(incurEntries(w), label).toHaveLength(1);
      const unit = unitOfJob(w, "u0");
      expect(unit.actualUnits, label).toBe(incurEntries(w)[0]!.units);
      const view = await a.readJobStatus({ principal: ACTOR, jobId });
      if (unit.outcome === "overrun") expect(view, label).toMatchObject({ state: "HELD", code: "COST_CAP_EXCEEDED" });
      else expect(view.state, label).toBe("RUNNING");
      expect(replies[0]!.accepted, label).toBe(unit.outcome === "accepted");
    }
  });

  it("a revoke seen only by the LOSER does not hold the job or change the winner's outcome", async () => {
    const { w, a, jobId } = await runningJob();
    await a.beginUnit({ jobId, unitId: "u0", maxUnits: 9 });
    let calls = 0;
    const wait = barrier(2);
    w.authority.beforeAnswer = async (phase) => { if (phase !== "after_core") return undefined; const mine = ++calls; await wait(); return mine === 1 ? "allow" : "deny"; };
    const [first, second] = await Promise.all([a.completeUnit({ jobId, unitId: "u0", actualUnits: 3 }), a.completeUnit({ jobId, unitId: "u0", actualUnits: 3 })]);
    expect(first).toEqual({ accepted: true, code: "OK" });
    expect(second).toEqual(first);
    expect(unitOfJob(w, "u0").outcome).toBe("accepted");
    expect((await a.readJobStatus({ principal: ACTOR, jobId })).state).toBe("RUNNING");
    expect(incurEntries(w)).toHaveLength(1);
  });

  it("a revoke seen only by the WINNER holds the job and the loser is told the same discarded outcome", async () => {
    const { w, a, jobId } = await runningJob();
    await a.beginUnit({ jobId, unitId: "u0", maxUnits: 9 });
    let calls = 0;
    const wait = barrier(2);
    w.authority.beforeAnswer = async (phase) => { if (phase !== "after_core") return undefined; const mine = ++calls; await wait(); return mine === 1 ? "deny" : "allow"; };
    const [first, second] = await Promise.all([a.completeUnit({ jobId, unitId: "u0", actualUnits: 3 }), a.completeUnit({ jobId, unitId: "u0", actualUnits: 3 })]);
    expect(first).toEqual({ accepted: false, code: "COMPILE_SOURCE_AUTHORITY_REVOKED" });
    expect(second).toEqual(first);
    expect(unitOfJob(w, "u0").outcome).toBe("discarded_revoked");
    expect((await a.readJobStatus({ principal: ACTOR, jobId })).state).toBe("HELD");
    expect(incurEntries(w)).toHaveLength(1);
  });

  it("a cancel that lands while the unit is in flight discards the unit, even though the completion had already decided to accept it", async () => {
    const { w, a, jobId } = await runningJob();
    await a.beginUnit({ jobId, unitId: "u0", maxUnits: 9 });
    let parked!: () => void;
    const parkedSignal = new Promise<void>((resolve) => { parked = resolve; });
    let resume!: () => void;
    const resumeSignal = new Promise<void>((resolve) => { resume = resolve; });
    w.authority.beforeAnswer = async (phase) => { if (phase === "after_core") { parked(); await resumeSignal; } return undefined; };
    const completing = a.completeUnit({ jobId, unitId: "u0", actualUnits: 4 });
    await parkedSignal; // the completion is inside its authority check, i.e. after it read "not cancelled"
    const cancelled = await a.cancelJob({ principal: ACTOR, jobId });
    expect(cancelled.charge.settlement).toBe("pending");
    resume();
    expect(await completing).toEqual({ accepted: false, code: "JOB_CANCELLED" });
    expect(unitOfJob(w, "u0").outcome).toBe("discarded_cancelled");
    const view = await a.readJobStatus({ principal: ACTOR, jobId });
    expect(view.charge).toMatchObject({ incurred_units: 4, released_units: 36, settlement: "settled" });
    expect(incurEntries(w)).toHaveLength(1);
  });

  it("duplicate delivery after the fact repeats the first reply exactly, discarded outcomes included, with no second charge", async () => {
    const { w, a, jobId } = await runningJob();
    await a.beginUnit({ jobId, unitId: "u0", maxUnits: 9 });
    w.authority.deny.add("after_core");
    const first = await a.completeUnit({ jobId, unitId: "u0", actualUnits: 3 });
    expect(first).toEqual({ accepted: false, code: "COMPILE_SOURCE_AUTHORITY_REVOKED" });
    w.authority.deny.clear();
    for (let i = 0; i < 3; i += 1) expect(await a.completeUnit({ jobId, unitId: "u0", actualUnits: i === 1 ? 9 : 3 })).toEqual(first);
    expect(incurEntries(w)).toHaveLength(1);
    expect(unitOfJob(w, "u0").actualUnits).toBe(3);
  });

  it("many units completing at once are each charged once and add up", async () => {
    const { w, a, jobId } = await runningJob({ quote: 40, cap: 60 });
    const ids = ["u0", "u1", "u2", "u3"];
    for (const id of ids) await a.beginUnit({ jobId, unitId: id, maxUnits: 5 });
    const wait = barrier(ids.length * 2);
    w.authority.beforeAnswer = async (phase) => { if (phase === "after_core") await wait(); return undefined; };
    await Promise.all(ids.flatMap((id) => [a.completeUnit({ jobId, unitId: id, actualUnits: 2 }), a.completeUnit({ jobId, unitId: id, actualUnits: 4 })]));
    expect(incurEntries(w)).toHaveLength(4);
    const intent = Object.values(w.ledger.snapshot().intents)[0]!;
    for (const id of ids) expect(intent.units[id]!.actualUnits).toBe(incurEntries(w).find((e) => e.ref === `unit:${id}`)!.units);
  });
});

describe("race: a cancel or legacy cancel that lands between the last read and the record is still honoured", () => {
  it("cancelJob after the post-authority read: the record step sees the ledger's cancel flag and discards the unit", async () => {
    const { w, a, jobId } = await runningJob();
    await a.beginUnit({ jobId, unitId: "u0", maxUnits: 9 });
    let parked!: () => void;
    const parkedSignal = new Promise<void>((resolve) => { parked = resolve; });
    let resume!: () => void;
    const resumeSignal = new Promise<void>((resolve) => { resume = resolve; });
    // arm the park right after the permission check, so it catches the completion's SECOND store read
    w.authority.onCall = (phase) => { if (phase === "after_core") w.store.parkNextRead = { parked, resume: resumeSignal }; };
    const completing = a.completeUnit({ jobId, unitId: "u0", actualUnits: 4 });
    await parkedSignal;
    await a.cancelJob({ principal: ACTOR, jobId });
    resume();
    expect(await completing).toEqual({ accepted: false, code: "JOB_CANCELLED" });
    expect(Object.values(w.ledger.snapshot().intents)[0]!.units.u0!.outcome).toBe("discarded_cancelled");
    expect((await a.readJobStatus({ principal: ACTOR, jobId })).charge).toMatchObject({ incurred_units: 4, released_units: 36, settlement: "settled" });
  });

  it("a legacy cancel written to the store while the completion waits on the permission check is learned and honoured", async () => {
    const { w, a, jobId } = await runningJob();
    await a.beginUnit({ jobId, unitId: "u0", maxUnits: 9 });
    let parked!: () => void;
    const parkedSignal = new Promise<void>((resolve) => { parked = resolve; });
    let resume!: () => void;
    const resumeSignal = new Promise<void>((resolve) => { resume = resolve; });
    w.authority.beforeAnswer = async (phase) => { if (phase === "after_core") { parked(); await resumeSignal; } return undefined; };
    const completing = a.completeUnit({ jobId, unitId: "u0", actualUnits: 4 });
    await parkedSignal;
    w.store.forceCancel(jobId);
    resume();
    expect(await completing).toEqual({ accepted: false, code: "JOB_CANCELLED" });
    expect(Object.values(w.ledger.snapshot().intents)[0]!.units.u0!.outcome).toBe("discarded_cancelled");
  });
});

// ---- coordinator defect (W35-08b N1): a unit opened after the job was settled ------------------------------------------

/** Parks the NEXT caller inside its permission check for `phase` (it has passed every pre-check) and answers `verdict` when released. */
function parkAt(w: World, phase: AuthorityPhase, verdict: "allow" | "deny" = "allow") {
  let entered!: () => void;
  const inside = new Promise<void>((resolve) => { entered = resolve; });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  w.authority.beforeAnswer = async (seen) => { if (seen === phase) { w.authority.beforeAnswer = null; entered(); await gate; return verdict; } return undefined; };
  return { inside, release: () => release() };
}
const frozen = (w: World) => JSON.stringify(w.ledger.snapshot());
const onlyIntent = (w: World) => Object.values(w.ledger.snapshot().intents)[0]!;
const sumOf = (w: World, kind: string) => w.ledger.snapshot().entries.filter((e) => e.kind === kind).reduce((n, e) => n + e.units, 0);

/** A job with u0 begun and completed (10 of 40 spent), ready for a late begin of u1 to be parked. */
async function jobWithOneUnitDone(options: Parameters<typeof makeWorld>[0] = {}) {
  const job = await runningJob({ quote: 40, cap: 60, ...options });
  expect((await job.a.beginUnit({ jobId: job.jobId, unitId: "u0", maxUnits: 10 })).proceed).toBe(true);
  expect(await job.a.completeUnit({ jobId: job.jobId, unitId: "u0", actualUnits: 10 })).toEqual({ accepted: true, code: "OK" });
  return job;
}

describe("N1: no unit opens on a job that has been stopped or settled (the check is inside the opening transaction)", () => {
  it("cancel, then settle, while a begin is parked inside its permission check: reserve 40 = release 30 + incur 10, the late unit is refused", async () => {
    const { w, a, jobId } = await jobWithOneUnitDone();
    const park = parkAt(w, "before_core");
    const late = w.make().beginUnit({ jobId, unitId: "u1", maxUnits: 10 });
    await park.inside;
    await a.cancelJob({ principal: ACTOR, jobId });
    expect((await a.readJobStatus({ principal: ACTOR, jobId })).charge).toMatchObject({ settlement: "settled", incurred_units: 10, released_units: 30 });
    const atSettlement = frozen(w);
    park.release();
    expect(await late).toEqual({ proceed: false, code: "JOB_NOT_RUNNING" });
    expect(frozen(w)).toBe(atSettlement);
    expect(Object.keys(onlyIntent(w).units)).toEqual(["u0"]);
    expect([sumOf(w, "reserve"), sumOf(w, "reservation_release"), sumOf(w, "incur"), sumOf(w, "overage_incurred")]).toEqual([40, 30, 10, 0]);
    expect(checkLedgerInvariants(w.ledger.snapshot())).toEqual([]);
  });

  it("a hold, then settlement, while a begin is parked: the late unit is refused with the hold's own code and nothing changes", async () => {
    const { w, a, jobId } = await jobWithOneUnitDone();
    const park = parkAt(w, "before_core");
    const late = w.make().beginUnit({ jobId, unitId: "u1", maxUnits: 10 });
    await park.inside;
    w.authority.deny.add("before_core");
    expect(await a.beginUnit({ jobId, unitId: "u2", maxUnits: 10 })).toEqual({ proceed: false, code: "COMPILE_SOURCE_AUTHORITY_REVOKED" });
    w.authority.deny.delete("before_core");
    expect((await a.readJobStatus({ principal: ACTOR, jobId })).charge.settlement).toBe("settled");
    const atSettlement = frozen(w);
    park.release();
    expect(await late).toEqual({ proceed: false, code: "COMPILE_SOURCE_AUTHORITY_REVOKED" });
    expect(frozen(w)).toBe(atSettlement);
    expect(checkLedgerInvariants(w.ledger.snapshot())).toEqual([]);
  });

  it("cancelled but NOT yet settled (another unit is still open): the late begin is refused and opens nothing", async () => {
    const { w, a, jobId } = await runningJob({ quote: 40, cap: 60 });
    await a.beginUnit({ jobId, unitId: "u0", maxUnits: 10 });
    const park = parkAt(w, "before_core");
    const late = w.make().beginUnit({ jobId, unitId: "u1", maxUnits: 10 });
    await park.inside;
    await a.cancelJob({ principal: ACTOR, jobId });
    expect(onlyIntent(w).settlement).toBeNull();
    const before = frozen(w);
    park.release();
    expect(await late).toEqual({ proceed: false, code: "JOB_NOT_RUNNING" });
    expect(frozen(w)).toBe(before);
    expect(Object.keys(onlyIntent(w).units)).toEqual(["u0"]);
  });

  it("held but NOT yet settled: the late begin is refused with the hold code and opens nothing", async () => {
    const { w, a, jobId } = await runningJob({ quote: 40, cap: 60 });
    await a.beginUnit({ jobId, unitId: "u0", maxUnits: 10 });
    const park = parkAt(w, "before_core");
    const late = w.make().beginUnit({ jobId, unitId: "u1", maxUnits: 10 });
    await park.inside;
    w.authority.deny.add("before_core");
    await a.beginUnit({ jobId, unitId: "u2", maxUnits: 10 });
    w.authority.deny.delete("before_core");
    expect(onlyIntent(w)).toMatchObject({ heldCode: "COMPILE_SOURCE_AUTHORITY_REVOKED", settlement: null });
    const before = frozen(w);
    park.release();
    expect(await late).toEqual({ proceed: false, code: "COMPILE_SOURCE_AUTHORITY_REVOKED" });
    expect(frozen(w)).toBe(before);
  });

  it("failed by a legacy writer and learned by the ledger, NOT yet settled: the late begin is refused and opens nothing", async () => {
    const { w, a, jobId } = await runningJob({ quote: 40, cap: 60 });
    await a.beginUnit({ jobId, unitId: "u0", maxUnits: 10 });
    const park = parkAt(w, "before_core");
    const late = w.make().beginUnit({ jobId, unitId: "u1", maxUnits: 10 });
    await park.inside;
    w.store.forceFail(jobId, "COMPILE_FAILED_LEGACY");
    expect(await a.beginUnit({ jobId, unitId: "u9", maxUnits: 10 })).toEqual({ proceed: false, code: "JOB_NOT_RUNNING" }); // learns the failure
    expect(onlyIntent(w)).toMatchObject({ failCode: "COMPILE_FAILED_LEGACY", settlement: null });
    const before = frozen(w);
    park.release();
    expect(await late).toEqual({ proceed: false, code: "JOB_NOT_RUNNING" });
    expect(frozen(w)).toBe(before);
  });

  it("settled with no flag at all (the store completed the job and a reader settled it): the late begin is refused as JOB_SETTLED", async () => {
    const { w, a, jobId } = await jobWithOneUnitDone();
    const park = parkAt(w, "before_core");
    const late = w.make().beginUnit({ jobId, unitId: "u1", maxUnits: 10 });
    await park.inside;
    w.store.forceComplete(jobId, "ready");
    await a.readJobStatus({ principal: ACTOR, jobId });
    expect(onlyIntent(w)).toMatchObject({ settlement: expect.anything(), cancelRequested: false, heldCode: null, failCode: null, candidateDigest: null });
    const before = frozen(w);
    park.release();
    expect(await late).toEqual({ proceed: false, code: "JOB_SETTLED" });
    expect(frozen(w)).toBe(before);
    expect(checkLedgerInvariants(w.ledger.snapshot())).toEqual([]);
  });

  it("a candidate was recorded and the job settled while a begin was parked: the late begin is refused", async () => {
    const { w, a, jobId } = await jobWithOneUnitDone();
    const park = parkAt(w, "before_core");
    const late = w.make().beginUnit({ jobId, unitId: "u1", maxUnits: 10 });
    await park.inside;
    expect((await a.completeJob({ jobId, candidateDigest: DIGEST_OK, reviewRequired: false })).code).toBe("OK");
    const before = frozen(w);
    park.release();
    expect(await late).toEqual({ proceed: false, code: "JOB_NOT_RUNNING" });
    expect(frozen(w)).toBe(before);
    expect(checkLedgerInvariants(w.ledger.snapshot())).toEqual([]);
  });

  it("a late revoke on a job that already finished does not turn the finished candidate into a hold", async () => {
    const { w, a, jobId } = await jobWithOneUnitDone();
    const park = parkAt(w, "before_core", "deny");
    const late = w.make().beginUnit({ jobId, unitId: "u1", maxUnits: 10 });
    await park.inside;
    await a.completeJob({ jobId, candidateDigest: DIGEST_OK, reviewRequired: false });
    const before = frozen(w);
    park.release();
    expect((await late).proceed).toBe(false);
    expect(frozen(w)).toBe(before);
    expect(onlyIntent(w).heldCode).toBeNull();
    expect((await a.readJobStatus({ principal: ACTOR, jobId })).state).toBe("VERIFIED_CANDIDATE");
  });

  it("a replayed begin of a unit that was completed while it waited is told UNIT_ALREADY_CLOSED, not proceed", async () => {
    const { w, a, jobId } = await runningJob({ quote: 40, cap: 60 });
    await a.beginUnit({ jobId, unitId: "u0", maxUnits: 10 });
    const park = parkAt(w, "before_core");
    const replay = w.make().beginUnit({ jobId, unitId: "u0", maxUnits: 10 });
    await park.inside;
    await a.completeUnit({ jobId, unitId: "u0", actualUnits: 10 });
    const before = frozen(w);
    park.release();
    expect(await replay).toEqual({ proceed: false, code: "UNIT_ALREADY_CLOSED" });
    expect(frozen(w)).toBe(before);
  });

  it("a replayed begin of a still-open unit on a job that was cancelled while it waited is refused too", async () => {
    const { w, a, jobId } = await runningJob({ quote: 40, cap: 60 });
    await a.beginUnit({ jobId, unitId: "u0", maxUnits: 10 });
    const park = parkAt(w, "before_core");
    const replay = w.make().beginUnit({ jobId, unitId: "u0", maxUnits: 10 });
    await park.inside;
    await a.cancelJob({ principal: ACTOR, jobId });
    park.release();
    expect(await replay).toEqual({ proceed: false, code: "JOB_NOT_RUNNING" });
  });

  it("two begins of the same unit with different asks race: still exactly one record", async () => {
    const { w, a, jobId } = await runningJob({ quote: 40, cap: 60 });
    const wait = barrier(2);
    w.authority.beforeAnswer = async (phase) => { if (phase === "before_core") await wait(); return undefined; };
    const [x, y] = await Promise.all([a.beginUnit({ jobId, unitId: "u0", maxUnits: 10 }), a.beginUnit({ jobId, unitId: "u0", maxUnits: 11 })]);
    expect([x.code, y.code].sort()).toEqual(["OK", "UNIT_MAX_MISMATCH"]);
    expect(Object.keys(onlyIntent(w).units)).toEqual(["u0"]);
  });
});

describe("N1: the other steps that add exposure or finish a job recheck the job inside their own transaction", () => {
  it("reserve: a hold that settled the job (nothing reserved yet) while the first caller waited in its permission check means NO reserve afterwards", async () => {
    const w = await ready(makeWorld({ quote: 40, cap: 60 }));
    const park = parkAt(w, "before_source_read");
    const first = w.make().createJobFromApprovedPlan(w.request());
    await park.inside;
    w.authority.deny.add("before_source_read");
    const second = await w.make().createJobFromApprovedPlan(w.request()); // the identical request: same logical job, now refused and settled
    w.authority.deny.delete("before_source_read");
    expect(second).toMatchObject({ state: "HELD", code: "COMPILE_SOURCE_AUTHORITY_REVOKED" });
    expect(onlyIntent(w).settlement).toEqual(expect.objectContaining({ acceptedUnits: 0, releasedUnits: 0 }));
    const settled = frozen(w);
    park.release();
    expect(await first).toMatchObject({ state: "HELD" });
    expect(frozen(w)).toBe(settled);
    expect(sumOf(w, "reserve")).toBe(0);
    expect(checkLedgerInvariants(w.ledger.snapshot())).toEqual([]);
  });

  it("completeJob: a unit opened after its last check means the candidate is NOT recorded", async () => {
    const { w, a, jobId } = await jobWithOneUnitDone();
    const park = parkAt(w, "before_persist");
    const finishing = a.completeJob({ jobId, candidateDigest: DIGEST_OK, reviewRequired: false });
    await park.inside;
    expect(await a.beginUnit({ jobId, unitId: "u1", maxUnits: 10 })).toEqual({ proceed: true, code: "OK" });
    park.release();
    expect(await finishing).toMatchObject({ code: "UNITS_OPEN" });
    expect(onlyIntent(w).candidateDigest).toBeNull();
    expect(onlyIntent(w).units.u1!.outcome).toBe("open");
  });

  it("completeJob: a cancel that landed after its last check means the candidate is NOT recorded", async () => {
    const { w, a, jobId } = await jobWithOneUnitDone();
    const park = parkAt(w, "before_persist");
    const finishing = a.completeJob({ jobId, candidateDigest: DIGEST_OK, reviewRequired: false });
    await park.inside;
    await a.cancelJob({ principal: ACTOR, jobId });
    park.release();
    expect((await finishing).code).toBe("JOB_NOT_RUNNING");
    expect(onlyIntent(w).candidateDigest).toBeNull();
    expect((await a.readJobStatus({ principal: ACTOR, jobId })).state).toBe("CANCELLED");
  });

  it("completeJob replay after a crash between the store and the ledger still records the candidate (settled by a reader in between)", async () => {
    const { w, a, jobId } = await jobWithOneUnitDone();
    w.store.forceComplete(jobId, "ready");
    await a.readJobStatus({ principal: ACTOR, jobId }); // settles; the candidate was never recorded in the ledger
    expect(onlyIntent(w)).toMatchObject({ candidateDigest: null, settlement: expect.anything() });
    expect((await a.completeJob({ jobId, candidateDigest: DIGEST_OK, reviewRequired: false })).code).toBe("OK");
    expect(onlyIntent(w).candidateDigest).toBe(DIGEST_OK);
  });

  it("completeUnit: a unit that is still open on an already-settled job (a pre-fix database) is not charged: no incur, no state change", async () => {
    const { w, a, jobId } = await runningJob({ quote: 40, cap: 60, enforce: false });
    await a.beginUnit({ jobId, unitId: "u0", maxUnits: 10 });
    await w.ledger.transact((s) => {
      const row = Object.values(s.intents)[0]!;
      s.entries.push({ seq: s.entries.length + 1, logicalKey: row.logicalKey, kind: "reservation_release", units: 40, ref: `settle:${row.logicalKey}` });
      row.settlement = { acceptedUnits: 40, incurredUnits: 0, releasedUnits: 40, overageUnits: 0, atSeq: s.entries.length };
    });
    const before = frozen(w);
    expect(await a.completeUnit({ jobId, unitId: "u0", actualUnits: 10 })).toEqual({ accepted: false, code: "JOB_SETTLED" });
    expect(frozen(w)).toBe(before);
    expect(sumOf(w, "incur")).toBe(0);
  });
});

describe("N1: settlement records where in the ledger it happened, and what the status reports stays the same", () => {
  it("atSeq is the ledger position of the release, or of the last entry when nothing was released", async () => {
    const { w, a, jobId } = await jobWithOneUnitDone();
    await a.cancelJob({ principal: ACTOR, jobId });
    await a.readJobStatus({ principal: ACTOR, jobId });
    const entries = w.ledger.snapshot().entries;
    expect(onlyIntent(w).settlement).toEqual({ acceptedUnits: 40, incurredUnits: 10, releasedUnits: 30, overageUnits: 0, atSeq: entries.length });
    expect(entries.at(-1)).toMatchObject({ kind: "reservation_release" });

    const exact = await runningJob({ quote: 40, cap: 60 });
    await exact.a.beginUnit({ jobId: exact.jobId, unitId: "u0", maxUnits: 40 });
    await exact.a.completeUnit({ jobId: exact.jobId, unitId: "u0", actualUnits: 40 });
    await exact.a.cancelJob({ principal: ACTOR, jobId: exact.jobId });
    await exact.a.readJobStatus({ principal: ACTOR, jobId: exact.jobId });
    expect(onlyIntent(exact.w).settlement).toEqual({ acceptedUnits: 40, incurredUnits: 40, releasedUnits: 0, overageUnits: 0, atSeq: exact.w.ledger.snapshot().entries.length });
  });

  it("a settled job's status is the same on every later read, and the status carries no internal ledger position", async () => {
    const { a, jobId } = await jobWithOneUnitDone();
    await a.cancelJob({ principal: ACTOR, jobId });
    const first = await a.readJobStatus({ principal: ACTOR, jobId });
    const second = await a.readJobStatus({ principal: ACTOR, jobId });
    expect(second).toEqual(first);
    expect(JSON.stringify(first)).not.toContain("atSeq");
  });
});

describe("N1 chaos: begin, complete, cancel, hold, status, finish and a legacy writer interleaved (seeded, 80 rounds)", () => {
  const ticks = async (n: number) => { for (let i = 0; i < n; i += 1) await Promise.resolve(); };

  it("every round ends with every money invariant true, no actor sees a thrown error, and no unit is open on a settled job", async () => {
    const rand = prng(20261201);
    const problems: string[] = [];
    const outcomes = new Map<string, number>();
    for (let round = 0; round < 80; round += 1) {
      const w = await ready(makeWorld({ quote: 40, cap: 60 }));
      const { job_id: jobId } = await w.make(new Crasher()).createJobFromApprovedPlan(w.request());
      const crasher = new Crasher();
      const jitterLedger: LedgerPort = { transact: async (fn) => { await ticks(between(rand, 0, 6)); return w.ledger.transact(fn); } };
      const store = w.store.port(crasher);
      const jitterStore: JobStorePort = { enqueue: store.enqueue, advance: async (i) => { await ticks(between(rand, 0, 4)); return store.advance(i); }, read: async (k, j) => { await ticks(between(rand, 0, 4)); return store.read(k, j); } };
      const ctl = createJobAuthority({ ledger: jitterLedger, store: jitterStore, authority: w.authority.port(crasher), now: () => w.clock.nowMs });
      w.authority.beforeAnswer = async (phase) => { await ticks(phase === "before_core" ? between(rand, 0, 150) : between(rand, 0, 10)); if (phase === "after_core" && rand() < 0.25) return "deny"; if (phase === "before_core" && rand() < 0.1) return "deny"; return undefined; };
      for (const [id, max] of [["u0", 10], ["u1", 10], ["u2", 10]] as const) await ctl.beginUnit({ jobId: jobId!, unitId: id, maxUnits: max });
      const P = { principal: ACTOR, jobId: jobId! };
      const actors: Array<() => Promise<unknown>> = [
        () => ctl.completeUnit({ jobId: jobId!, unitId: "u0", actualUnits: 10 }), () => ctl.completeUnit({ jobId: jobId!, unitId: "u0", actualUnits: 7 }),
        () => ctl.completeUnit({ jobId: jobId!, unitId: "u1", actualUnits: 8 }), () => ctl.completeUnit({ jobId: jobId!, unitId: "u2", actualUnits: 12 }),
        () => ctl.cancelJob(P), () => ctl.cancelJob(P),
        () => ctl.readJobStatus(P), () => ctl.readJobStatus(P), () => ctl.readJobStatus(P),
        async () => { const r = await ctl.beginUnit({ jobId: jobId!, unitId: "u3", maxUnits: 10 }); if (r.proceed) await ctl.completeUnit({ jobId: jobId!, unitId: "u3", actualUnits: 10 }); return r; },
        ...["u4", "u5", "u6", "u7"].map((unitId) => async () => { const r = await ctl.beginUnit({ jobId: jobId!, unitId, maxUnits: 3 }); if (r.proceed) await ctl.completeUnit({ jobId: jobId!, unitId, actualUnits: 3 }); return r; }),
        () => ctl.completeJob({ jobId: jobId!, candidateDigest: DIGEST_OK, reviewRequired: false }), () => ctl.completeJob({ jobId: jobId!, candidateDigest: DIGEST_OK, reviewRequired: false }),
      ];
      if (round % 3 === 0) actors.push(async () => { w.authority.epoch = 8; });
      if (round % 2 === 0) actors.push(async () => { if (rand() < 0.5) w.store.forceFail(jobId!, "COMPILE_FAILED_LEGACY"); });
      const scheduled = actors.map((fn) => ({ fn, at: between(rand, 0, 40) }));
      await Promise.all(scheduled.map(async ({ fn, at }) => { await ticks(at); try { await fn(); } catch (error) { problems.push(`round ${round}: actor threw ${(error as Error).message.slice(0, 160)}`); } }));
      w.authority.beforeAnswer = null;
      await ctl.readJobStatus(P);
      await ctl.readJobStatus(P);
      const snapshot = w.ledger.snapshot();
      for (const v of checkLedgerInvariants(snapshot)) problems.push(`round ${round}: ${v.invariant} ${v.detail}`);
      const intent = Object.values(snapshot.intents)[0]!;
      if (intent.settlement && Object.values(intent.units).some((u) => u.outcome === "open")) problems.push(`round ${round}: open unit on a settled job`);
      const label = intent.heldCode ?? intent.failCode ?? (intent.cancelRequested ? "CANCELLED" : intent.candidateDigest ? "CANDIDATE" : "OPEN");
      outcomes.set(label, (outcomes.get(label) ?? 0) + 1);
    }
    expect(problems).toEqual([]);
    expect(outcomes.size).toBeGreaterThanOrEqual(3); // the interleavings really reached different endings
  });
});

// ---- W35-15 review C9: the compile path never consumes a binding of another schema --------------------------------------

describe("a transfer-schema approval can never be consumed by the compile path", () => {
  const transferApproval = (w: World, extra: Record<string, unknown> = {}) => {
    const binding = { schema: OPERATION_APPROVAL_SCHEMA, kind: "world_transfer", workspaceKey: WS, transferId: "transfer-1", policyEpoch: 7, actor: ACTOR, expiresAtMs: w.clock.nowMs + 600_000, ...extra };
    return { binding, issued: issueApproval(binding) };
  };
  const untouched = (w: World) => {
    const snapshot = w.ledger.snapshot();
    expect(Object.keys(snapshot.intents)).toEqual([]);
    expect(snapshot.entries).toEqual([]);
    expect(Object.keys(snapshot.clientKeys)).toEqual([]);
    expect(w.store.jobs.size).toBe(0);
    expect(w.store.enqueueCalls).toBe(0);
    expect(checkLedgerInvariants(snapshot)).toEqual([]);
  };

  it("stored in the same ledger and presented to createJobFromApprovedPlan: refused with a stable code, nothing consumed, pinned, reserved or enqueued", async () => {
    const w = await ready(makeWorld());
    const { binding, issued } = transferApproval(w);
    await storeApproval(w.ledger, issued.record as never);
    const before = frozen(w);
    const result = await w.make().createJobFromApprovedPlan(w.request({ approvalToken: issued.token, presented: binding as never }));
    expect(result).toMatchObject({ code: "APPROVAL_BINDING_MISMATCH", job_id: null });
    expect(frozen(w)).toBe(before);
    expect(w.ledger.snapshot().approvals[issued.record.tokenHash]).toMatchObject({ state: "issued", consumedBy: null });
    untouched(w);
  });

  it("a transfer binding stuffed with money fields to look like a compile binding is refused just the same", async () => {
    const w = await ready(makeWorld());
    const { binding, issued } = transferApproval(w, { planDigest: w.binding.planDigest, quotedUnits: 40, costCapUnits: 60, destination: w.binding.destination, scopeDigest: w.binding.scopeDigest });
    await storeApproval(w.ledger, issued.record as never);
    const result = await w.make().createJobFromApprovedPlan(w.request({ approvalToken: issued.token, presented: binding as never }));
    expect(result).toMatchObject({ code: "APPROVAL_BINDING_MISMATCH", job_id: null });
    untouched(w);
  });

  it("a genuine compile approval whose binding is relabelled with the transfer schema is refused, and stays usable with its true binding", async () => {
    const w = await ready(makeWorld());
    const relabelled = { ...w.binding, schema: OPERATION_APPROVAL_SCHEMA } as never;
    const result = await w.make().createJobFromApprovedPlan(w.request({ presented: relabelled }));
    expect(result).toMatchObject({ code: "APPROVAL_BINDING_MISMATCH", job_id: null });
    untouched(w);
    expect(Object.values(w.ledger.snapshot().approvals)[0]!.state).toBe("issued");
    expect((await w.make().createJobFromApprovedPlan(w.request())).code).toBe("OK");
  });

  it("a stored record whose own binding carries another schema is refused even if the caller presents it unchanged", async () => {
    const w = makeWorld();
    const foreign = issueApproval({ ...w.binding, schema: OPERATION_APPROVAL_SCHEMA });
    await storeApproval(w.ledger, foreign.record as never);
    const result = await w.make().createJobFromApprovedPlan(w.request({ approvalToken: foreign.token, presented: foreign.record.binding as never }));
    expect(result).toMatchObject({ code: "APPROVAL_BINDING_MISMATCH", job_id: null });
    untouched(w);
  });

  it("a missing or non-string schema is refused too, and a refused request does not pin its client key", async () => {
    const w = await ready(makeWorld());
    for (const schema of [undefined, null, 7, "", "tavonel.v35.job_approval.v2"]) {
      const result = await w.make().createJobFromApprovedPlan(w.request({ presented: { ...w.binding, schema } as never }));
      expect(result.code, String(schema)).toBe("APPROVAL_BINDING_MISMATCH");
    }
    untouched(w);
  });

  it("the compile path is unchanged for a compile approval: one job, one reserve, replay returns the same job", async () => {
    const w = await ready(makeWorld());
    const first = await w.make().createJobFromApprovedPlan(w.request());
    const again = await w.make().createJobFromApprovedPlan(w.request());
    expect(first.code).toBe("OK");
    expect(again.job_id).toBe(first.job_id);
    expect(charges(w.ledger.snapshot(), "reserve")).toHaveLength(1);
    expect(checkLedgerInvariants(w.ledger.snapshot())).toEqual([]);
  });

  it("an approval consumed by a compile job cannot be replayed by a transfer consumer under the compile job's own logical key", async () => {
    const w = await ready(makeWorld());
    await w.make().createJobFromApprovedPlan(w.request());
    const record = Object.values(w.ledger.snapshot().approvals)[0]!;
    expect(record.state).toBe("consumed");
    const context = { principal: ACTOR, nowMs: w.clock.nowMs, currentPolicyEpoch: 7, logicalKey: record.consumedBy! };
    expect(verifyApprovalUse(record, record.binding, context, OPERATION_APPROVAL_SCHEMA)).toMatchObject({ ok: false, code: "APPROVAL_BINDING_MISMATCH" });
    expect(verifyApprovalUse(record, record.binding, context)).toEqual({ ok: true, replay: true });
  });
});

// ---- W35-08c: the two calls a worker that owns its own store writes needs from the job authority -----------------------------

describe("W35-08c: jobPhase and recordCandidate (the legacy worker keeps writing the store; the ledger stays the money authority)", () => {
  const storeEvents = (w: World) => w.store.events.length;

  it("jobPhase: unknown job, open job, candidate recorded, stopped job (cancel, hold, legacy failure, settled)", async () => {
    const { w, a, jobId } = await jobWithOneUnitDone();
    expect(await a.jobPhase("cjob-ffffffffffffffffffffffffffffffff")).toEqual({ phase: "unknown", candidateDigest: null });
    expect(await a.jobPhase("not a job id")).toEqual({ phase: "unknown", candidateDigest: null });
    for (const name of ["constructor", "__proto__", "toString", "hasOwnProperty"]) expect(await a.jobPhase(name), name).toEqual({ phase: "unknown", candidateDigest: null });
    expect(await a.jobPhase(jobId)).toEqual({ phase: "open", candidateDigest: null });
    await a.recordCandidate({ jobId, candidateDigest: DIGEST_OK });
    expect(await a.jobPhase(jobId)).toEqual({ phase: "candidate", candidateDigest: DIGEST_OK });

    const cancelled = await jobWithOneUnitDone();
    await cancelled.a.cancelJob({ principal: ACTOR, jobId: cancelled.jobId });
    expect((await cancelled.a.jobPhase(cancelled.jobId)).phase).toBe("stopped");

    const held = await jobWithOneUnitDone();
    held.w.authority.deny.add("before_core");
    await held.a.beginUnit({ jobId: held.jobId, unitId: "u1", maxUnits: 10 });
    expect((await held.a.jobPhase(held.jobId)).phase).toBe("stopped");

    const failed = await jobWithOneUnitDone();
    failed.w.store.forceFail(failed.jobId, "COMPILE_FAILED_LEGACY");
    expect((await failed.a.jobPhase(failed.jobId)).phase).toBe("stopped"); // learned from the store, not only from the ledger
    expect(w.store.jobs.size).toBe(1);
  });

  it("jobPhase says unavailable, and changes nothing, while the store cannot be read", async () => {
    const { w, jobId } = await jobWithOneUnitDone();
    const a = w.make();
    w.store.failRead = true;
    const before = frozen(w);
    await expect(a.jobPhase(jobId)).resolves.toMatchObject({ phase: "unavailable" });
    expect(frozen(w)).toBe(before);
  });

  it("jobPhase settles a stopped job that has nothing in flight (the worker never calls the status read), and leaves an open unit alone", async () => {
    const done = await jobWithOneUnitDone();
    done.w.store.forceFail(done.jobId, "COMPILE_FAILED_LEGACY");
    expect(onlyIntent(done.w).settlement).toBeNull();
    await done.a.jobPhase(done.jobId);
    expect(onlyIntent(done.w).settlement).toMatchObject({ acceptedUnits: 40, incurredUnits: 10, releasedUnits: 30 });
    expect(checkLedgerInvariants(done.w.ledger.snapshot())).toEqual([]);

    const inFlight = await runningJob({ quote: 40, cap: 60 });
    await inFlight.a.beginUnit({ jobId: inFlight.jobId, unitId: "u0", maxUnits: 10 });
    inFlight.w.store.forceFail(inFlight.jobId, "COMPILE_FAILED_LEGACY");
    await inFlight.a.jobPhase(inFlight.jobId);
    expect(onlyIntent(inFlight.w)).toMatchObject({ failCode: "COMPILE_FAILED_LEGACY", settlement: null });
  });

  it("jobPhase calls a cancelled job stopped even while its unit is still in flight (not yet settled)", async () => {
    const live = await runningJob({ quote: 40, cap: 60 });
    await live.a.beginUnit({ jobId: live.jobId, unitId: "u0", maxUnits: 10 });
    await live.a.cancelJob({ principal: ACTOR, jobId: live.jobId });
    expect(onlyIntent(live.w)).toMatchObject({ cancelRequested: true, settlement: null });
    expect(await live.a.jobPhase(live.jobId)).toEqual({ phase: "stopped", candidateDigest: null });
    expect(onlyIntent(live.w).settlement).toBeNull();
  });

  it("recordCandidate: records the candidate and settles, with NO store write (the caller owns the store)", async () => {
    const { w, a, jobId } = await jobWithOneUnitDone();
    const events = storeEvents(w);
    expect(await a.recordCandidate({ jobId, candidateDigest: DIGEST_OK })).toEqual({ ok: true, code: "OK" });
    expect(storeEvents(w)).toBe(events);
    expect(onlyIntent(w)).toMatchObject({ candidateDigest: DIGEST_OK, settlement: { acceptedUnits: 40, incurredUnits: 10, releasedUnits: 30, overageUnits: 0 } });
    expect(checkLedgerInvariants(w.ledger.snapshot())).toEqual([]);
  });

  it("recordCandidate: a replay of the same candidate is OK and writes nothing; a different one is refused", async () => {
    const { w, a, jobId } = await jobWithOneUnitDone();
    await a.recordCandidate({ jobId, candidateDigest: DIGEST_OK });
    const before = frozen(w);
    expect(await a.recordCandidate({ jobId, candidateDigest: DIGEST_OK })).toEqual({ ok: true, code: "OK" });
    expect(await a.recordCandidate({ jobId, candidateDigest: `sha256:${"8".repeat(64)}` })).toEqual({ ok: false, code: "CANDIDATE_DIGEST_CONFLICT" });
    expect(frozen(w)).toBe(before);
  });

  it("recordCandidate: refused with an open unit, with no accepted work, on a stopped job, on a bad digest or an unknown job; nothing changes", async () => {
    const open = await runningJob({ quote: 40, cap: 60 });
    await open.a.beginUnit({ jobId: open.jobId, unitId: "u0", maxUnits: 10 });
    let before = frozen(open.w);
    expect(await open.a.recordCandidate({ jobId: open.jobId, candidateDigest: DIGEST_OK })).toEqual({ ok: false, code: "UNITS_OPEN" });
    expect(frozen(open.w)).toBe(before);

    const none = await runningJob({ quote: 40, cap: 60 });
    before = frozen(none.w);
    expect(await none.a.recordCandidate({ jobId: none.jobId, candidateDigest: DIGEST_OK })).toEqual({ ok: false, code: "NO_ACCEPTED_WORK" });
    expect(frozen(none.w)).toBe(before);

    const stopped = await jobWithOneUnitDone();
    await stopped.a.cancelJob({ principal: ACTOR, jobId: stopped.jobId });
    expect(await stopped.a.recordCandidate({ jobId: stopped.jobId, candidateDigest: DIGEST_OK })).toEqual({ ok: false, code: "JOB_NOT_RUNNING" });
    expect(onlyIntent(stopped.w).candidateDigest).toBeNull();

    const fine = await jobWithOneUnitDone();
    for (const candidateDigest of ["sha256:abc", "", "SHA256:" + "7".repeat(64)]) expect((await fine.a.recordCandidate({ jobId: fine.jobId, candidateDigest })).code).toBe("REQUEST_INVALID");
    expect((await fine.a.recordCandidate({ jobId: "cjob-ffffffffffffffffffffffffffffffff", candidateDigest: DIGEST_OK })).code).toBe("REQUEST_INVALID");
  });

  it("recordCandidate: a revoke seen at the persist check holds the job and records nothing", async () => {
    const { w, a, jobId } = await jobWithOneUnitDone();
    w.authority.deny.add("before_persist");
    expect(await a.recordCandidate({ jobId, candidateDigest: DIGEST_OK })).toMatchObject({ ok: false, code: "COMPILE_SOURCE_AUTHORITY_REVOKED" });
    expect(onlyIntent(w)).toMatchObject({ candidateDigest: null, heldCode: "COMPILE_SOURCE_AUTHORITY_REVOKED" });
    expect(checkLedgerInvariants(w.ledger.snapshot())).toEqual([]);
  });

  it("recordCandidate: a unit opened after its check means the candidate is NOT recorded (same compare-and-set as completeJob)", async () => {
    const { w, a, jobId } = await jobWithOneUnitDone();
    const park = parkAt(w, "before_persist");
    const finishing = a.recordCandidate({ jobId, candidateDigest: DIGEST_OK });
    await park.inside;
    await a.beginUnit({ jobId, unitId: "u1", maxUnits: 10 });
    park.release();
    expect(await finishing).toEqual({ ok: false, code: "UNITS_OPEN" });
    expect(onlyIntent(w).candidateDigest).toBeNull();
  });

  it("completeJob is unchanged: it still writes the store and a status read after it is settled", async () => {
    const { w, a, jobId } = await jobWithOneUnitDone();
    const events = storeEvents(w);
    expect((await a.completeJob({ jobId, candidateDigest: DIGEST_OK, reviewRequired: false })).code).toBe("OK");
    expect(storeEvents(w)).toBeGreaterThan(events);
    expect(w.store.jobs.get(jobId)!.state).toBe("ready");
  });
});

describe("W35-08c review D2: a unit is never accepted at zero units, and a stopped job's unit closes at zero as a discard", () => {
  it("completeUnit at 0 on a running job is refused: the unit stays open and nothing is charged (the compile is charged when it really finishes)", async () => {
    const { w, a, jobId } = await runningJob({ quote: 40, cap: 60 });
    await a.beginUnit({ jobId, unitId: "u0", maxUnits: 10 });
    expect(await a.completeUnit({ jobId, unitId: "u0", actualUnits: 0 })).toEqual({ accepted: false, code: "ZERO_UNITS_NOT_ACCEPTABLE" });
    expect(onlyIntent(w).units.u0).toMatchObject({ outcome: "open", actualUnits: null });
    expect(sumOf(w, "incur")).toBe(0);
    expect(await a.completeUnit({ jobId, unitId: "u0", actualUnits: 10 })).toEqual({ accepted: true, code: "OK" });
    expect(onlyIntent(w).units.u0).toMatchObject({ outcome: "accepted", actualUnits: 10 });
    expect(checkLedgerInvariants(w.ledger.snapshot())).toEqual([]);
  });

  it("after the store failed the job (legacy failure) the unit closes at 0 as a discard, never as an accepted unit, and the job settles", async () => {
    const { w, a, jobId } = await runningJob({ quote: 40, cap: 60 });
    await a.beginUnit({ jobId, unitId: "u0", maxUnits: 10 });
    w.store.forceFail(jobId, "COMPILE_FAILED_LEGACY");
    expect(await a.completeUnit({ jobId, unitId: "u0", actualUnits: 0 })).toEqual({ accepted: false, code: "COMPILE_FAILED_LEGACY" });
    expect(onlyIntent(w).units.u0).toMatchObject({ outcome: "discarded_held", actualUnits: 0 });
    expect(onlyIntent(w).settlement).toMatchObject({ incurredUnits: 0, releasedUnits: 40 });
    expect(checkLedgerInvariants(w.ledger.snapshot())).toEqual([]);
  });

  it("after a cancel the unit closes at 0 as a cancelled discard", async () => {
    const { w, a, jobId } = await runningJob({ quote: 40, cap: 60 });
    await a.beginUnit({ jobId, unitId: "u0", maxUnits: 10 });
    await a.cancelJob({ principal: ACTOR, jobId });
    expect(await a.completeUnit({ jobId, unitId: "u0", actualUnits: 0 })).toEqual({ accepted: false, code: "JOB_CANCELLED" });
    expect(onlyIntent(w).units.u0).toMatchObject({ outcome: "discarded_cancelled", actualUnits: 0 });
    expect(onlyIntent(w).settlement).toMatchObject({ incurredUnits: 0, releasedUnits: 40 });
  });
});

describe("W35-08c review D1: a job binds only a store row that is still its own (unadvanced), and a creation that died between enqueue and bind resumes", () => {
  const diesAfterEnqueue = (w: World, crasher = new Crasher()): JobStorePort => {
    const inner = w.store.port(crasher);
    return { ...inner, enqueue: async (input) => { await inner.enqueue(input); throw new SimulatedCrash("after enqueue"); } };
  };
  const controllerOver = (w: World, store: JobStorePort) => createJobAuthority({ ledger: w.ledger, store, authority: w.authority.port(new Crasher()), now: () => w.clock.nowMs });

  it("dies after enqueue, before the bind: the retry binds the SAME job once, one reserve, the job is bound exactly once", async () => {
    const w = await ready(makeWorld());
    await expect(controllerOver(w, diesAfterEnqueue(w)).createJobFromApprovedPlan(w.request())).rejects.toThrow("after enqueue");
    expect(w.store.jobs.size).toBe(1);
    expect(Object.keys(w.ledger.snapshot().jobOwner)).toHaveLength(0);
    expect(onlyIntent(w)).toMatchObject({ step: "reserved", jobId: null });
    const retried = await w.make().createJobFromApprovedPlan(w.request());
    expect(retried).toMatchObject({ code: "OK", state: "QUEUED" });
    expect(Object.keys(w.ledger.snapshot().jobOwner)).toEqual([retried.job_id]);
    expect(w.store.jobs.size).toBe(1);
    expect(charges(w.ledger.snapshot(), "reserve")).toHaveLength(1);
    expect(checkLedgerInvariants(w.ledger.snapshot())).toEqual([]);
  });

  it("a row somebody else already moved on (a legacy job over the same documents, past its first state) is not bound: refused, the reservation is released", async () => {
    const w = await ready(makeWorld());
    const legacy = w.store.port(new Crasher());
    const queued = await legacy.enqueue({ workspaceKey: WS, createdByUserId: ACTOR, authorizationRevision: 3, connectorViewerEnabled: false, documentIds: w.documentIds });
    expect(queued.ok).toBe(true);
    const legacyId = (queued as { value: { jobId: string } }).value.jobId;
    await legacy.advance({ workspaceKey: WS, jobId: legacyId, state: "reading" });
    const result = await w.make().createJobFromApprovedPlan(w.request());
    expect(result).toMatchObject({ state: "FAILED", code: "COMPILE_JOB_DUPLICATE_SCOPE" });
    expect(Object.keys(w.ledger.snapshot().jobOwner)).toHaveLength(0);
    expect(onlyIntent(w).settlement).toMatchObject({ acceptedUnits: 40, incurredUnits: 0, releasedUnits: 40 });
    expect(w.store.jobs.get(legacyId)!.state).toBe("reading");
    expect(checkLedgerInvariants(w.ledger.snapshot())).toEqual([]);
  });

  it("a legacy row that is still in its first state (enqueued, not advanced) is the same row a crashed creation left: it is bound", async () => {
    const w = await ready(makeWorld());
    await w.store.port(new Crasher()).enqueue({ workspaceKey: WS, createdByUserId: ACTOR, authorizationRevision: 3, connectorViewerEnabled: false, documentIds: w.documentIds });
    expect(await w.make().createJobFromApprovedPlan(w.request())).toMatchObject({ code: "OK", state: "QUEUED" });
    expect(w.store.jobs.size).toBe(1);
  });
});

describe("W35-08c review D1/D6: the sweeper releases orphaned reservations and settles stopped jobs nobody read, audit-logged", () => {
  const afterGrace = (w: World, extra = 1) => w.binding.expiresAtMs + SWEEP_GRACE_MS + extra;
  const dies = (w: World): JobStorePort => { const inner = w.store.port(new Crasher()); return { ...inner, enqueue: async () => { throw new SimulatedCrash("before enqueue"); } }; };
  const orphan = async () => {
    const w = await ready(makeWorld());
    await expect(createJobAuthority({ ledger: w.ledger, store: dies(w), authority: w.authority.port(new Crasher()), now: () => w.clock.nowMs }).createJobFromApprovedPlan(w.request())).rejects.toThrow("before enqueue");
    expect(onlyIntent(w)).toMatchObject({ step: "reserved", jobId: null, settlement: null });
    return w;
  };

  it("an orphaned reservation (the creation died before the job existed and nobody retried) is released after the grace, once, with an audit line", async () => {
    const w = await orphan();
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    expect(await w.make().sweepOrphans({ nowMs: afterGrace(w, -2) })).toMatchObject({ ok: true, actions: [] });
    expect(onlyIntent(w).settlement).toBeNull();
    const swept = await w.make().sweepOrphans({ nowMs: afterGrace(w) });
    expect(swept).toMatchObject({ ok: true, code: "OK", actions: [{ action: "released_orphan_reservation", units: 40, jobId: null }] });
    expect(onlyIntent(w)).toMatchObject({ failCode: "RESERVATION_ORPHANED", settlement: { acceptedUnits: 40, incurredUnits: 0, releasedUnits: 40 } });
    expect(checkLedgerInvariants(w.ledger.snapshot())).toEqual([]);
    expect((await w.make().sweepOrphans({ nowMs: afterGrace(w, 5) })).actions).toEqual([]);
    const audit = log.mock.calls.map((call) => String(call[0])).filter((line) => line.includes("compile_ledger_sweep"));
    expect(audit).toHaveLength(1);
    expect(JSON.parse(audit[0]!)).toMatchObject({ event: "compile_ledger_sweep", action: "released_orphan_reservation", units: 40 });
    expect(audit[0]).not.toContain(w.token);
    log.mockRestore();
    // the client retrying afterwards sees the outcome and does not enqueue anything
    const enqueued = w.store.enqueueCalls;
    expect(await w.make().createJobFromApprovedPlan(w.request())).toMatchObject({ state: "FAILED", code: "RESERVATION_ORPHANED" });
    expect(w.store.enqueueCalls).toBe(enqueued);
  });

  it("a stopped job nobody ever polled (cancelled by the legacy route) is settled by the sweep", async () => {
    const { w, a, jobId } = await runningJob({ quote: 40, cap: 60 });
    w.store.forceCancel(jobId);
    expect(onlyIntent(w).settlement).toBeNull();
    const swept = await a.sweepOrphans({ nowMs: afterGrace(w) });
    expect(swept.actions).toMatchObject([{ action: "settled_stopped_job", jobId }]);
    expect(onlyIntent(w)).toMatchObject({ cancelRequested: true, settlement: { releasedUnits: 40, incurredUnits: 0 } });
  });

  it("a unit left open on a job the store already ended (the worker died between the failed write and the close) is closed at zero as a discard, then the job settles", async () => {
    const { w, a, jobId } = await runningJob({ quote: 40, cap: 60 });
    await a.beginUnit({ jobId, unitId: "u0", maxUnits: 10 });
    w.store.forceFail(jobId, "CORE_V2_TIMEOUT");
    expect((await a.sweepOrphans({ nowMs: w.binding.expiresAtMs + 1 })).actions).toEqual([]); // inside the grace a late completion may still be on its way
    const swept = await a.sweepOrphans({ nowMs: afterGrace(w) });
    expect(swept.actions).toMatchObject([{ action: "closed_leftover_unit", jobId, units: 0 }]);
    expect(onlyIntent(w).units.u0).toMatchObject({ outcome: "discarded_held", actualUnits: 0 });
    expect(onlyIntent(w).settlement).toMatchObject({ incurredUnits: 0, releasedUnits: 40 });
    expect(checkLedgerInvariants(w.ledger.snapshot())).toEqual([]);
  });

  it("never touches a running job (even far in the future), a settled job, or a candidate", async () => {
    const running = await runningJob({ quote: 40, cap: 60 });
    await running.a.beginUnit({ jobId: running.jobId, unitId: "u0", maxUnits: 10 });
    const before = frozen(running.w);
    expect((await running.a.sweepOrphans({ nowMs: afterGrace(running.w, 10_000_000) })).actions).toEqual([]);
    expect(frozen(running.w)).toBe(before);

    // a running job with no unit in flight (the first unit done, the next not begun) is still running: it is not settled early
    const between = await jobWithOneUnitDone();
    const midway = frozen(between.w);
    expect((await between.a.sweepOrphans({ nowMs: afterGrace(between.w, 10_000_000) })).actions).toEqual([]);
    expect(frozen(between.w)).toBe(midway);

    const done = await jobWithOneUnitDone();
    await done.a.recordCandidate({ jobId: done.jobId, candidateDigest: DIGEST_OK });
    const settled = frozen(done.w);
    expect((await done.a.sweepOrphans({ nowMs: afterGrace(done.w) })).actions).toEqual([]);
    expect(frozen(done.w)).toBe(settled);
  });

  it("a job whose sweep throws (the store throws, not just refuses) is skipped; the sweep itself does not throw", async () => {
    const { w, a, jobId } = await runningJob({ quote: 40, cap: 60 });
    w.store.forceCancel(jobId);
    const key = onlyIntent(w).logicalKey;
    const inner = w.store.port(new Crasher());
    const throwing = createJobAuthority({ ledger: w.ledger, store: { ...inner, read: async () => { throw new Error("connection lost"); } }, authority: w.authority.port(new Crasher()) });
    expect(await throwing.sweepOrphans({ nowMs: afterGrace(w), keys: [key] })).toEqual({ ok: true, code: "OK", actions: [], skipped: 1 });
    expect((await a.sweepOrphans({ nowMs: afterGrace(w), keys: [key] })).actions).toMatchObject([{ action: "settled_stopped_job" }]);
  });

  it("a store that cannot be read skips that job without a throw; an unknown key is ignored; a ledger that cannot enumerate says so", async () => {
    const { w, a, jobId } = await runningJob({ quote: 40, cap: 60 });
    w.store.forceCancel(jobId);
    w.store.failRead = true;
    const skipped = await a.sweepOrphans({ nowMs: afterGrace(w) });
    expect(skipped).toMatchObject({ ok: true, actions: [], skipped: 1 });
    w.store.failRead = false;
    expect((await a.sweepOrphans({ nowMs: afterGrace(w), keys: ["not-a-key"] })).actions).toEqual([]);
    const blind = createJobAuthority({ ledger: { transact: async () => { throw new Error("enumerating intents is not possible on a point-lookup ledger"); } }, store: w.store.port(new Crasher()), authority: w.authority.port(new Crasher()) });
    expect(await blind.sweepOrphans({ nowMs: 1 })).toEqual({ ok: false, code: "SWEEP_ENUMERATION_UNSUPPORTED", actions: [], skipped: 0 });
  });
});
