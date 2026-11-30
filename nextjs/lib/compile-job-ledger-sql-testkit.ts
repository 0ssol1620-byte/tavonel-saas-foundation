import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { type ApprovalRecord, bindApproval, issueApproval } from "./compile-job-approval";
import {
  type AuthorityPhase, type AuthorityPort, type CreateJobRequest, type JobEnvelope, type JobStorePort, type LedgerPort, type LedgerState,
  createJobAuthority, createMemoryLedger, storeApproval,
} from "./compile-job-v35";
import { COMPILE_STATES, type CompileJob, type CompileState, compileIdempotencyKey } from "./compile-job-store";
import { type LedgerRpc, type TombstoneRpc, createSqlLedger, hydrate } from "./compile-job-ledger-sql";
import { canonical } from "./native-world-reduction-contract";
import { checkEventStream } from "./compile-job-v35-state";

/*
  TEST SUPPORT ONLY (imports a devDependency; nothing in the product imports this file).

  Part 1: an in-process PostgreSQL (PGlite) with the Supabase roles the migration grants to, and helpers that apply the
  migration and its rollback. No network, no live database, no environment variable is read.

  Part 2: the fakes and the replay/restart/duplicate/crash scenario generator of W35-08
  (nextjs/lib/compile-job-v35.test.ts). That file does not export them and is outside this lane's write lock, so they are
  COPIED here, with the same seeds, the same crash grid and the same duplicate patterns, and parameterised by the
  ledger so one generator drives the in-memory port and the SQL port.
*/

export const MIGRATION_UP = resolve(import.meta.dirname, "../../supabase/migrations/20261130100000_v35_job_ledger.sql");
export const MIGRATION_DOWN = resolve(import.meta.dirname, "../../supabase/drafts/rollback-20261130100000-v35-job-ledger.sql");
export const LEDGER_TABLES = ["foundation_job_approvals", "foundation_job_intents", "foundation_job_client_keys", "foundation_job_ledger_entries", "foundation_job_tombstones", "foundation_job_ledger_gate"] as const;

/** psql meta-commands (`\set ...`) are not SQL; the file is otherwise sent as written. */
export const sqlOf = (file: string, edit: (sql: string) => string = (sql) => sql): string =>
  edit(readFileSync(file, "utf8")).split(/\r?\n/).filter((line) => !line.startsWith("\\")).join("\n");

export async function openDb(): Promise<PGlite> {
  const db = new PGlite();
  await db.exec(`
    create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
    grant usage on schema public to anon, authenticated, service_role;`);
  return db;
}
/** The files open their own transaction; when a statement fails the transaction is left aborted, so close it before the next call. */
const run = async (db: PGlite, sql: string) => { try { return await db.exec(sql); } catch (error) { await db.exec("rollback").catch(() => undefined); throw error; } };
export const applyUp = (db: PGlite, edit?: (sql: string) => string) => run(db, sqlOf(MIGRATION_UP, edit));
export const applyDown = (db: PGlite) => run(db, sqlOf(MIGRATION_DOWN));

/** Remove every row and restart the counters. TRUNCATE does not fire the append-only row triggers; this is a test-only reset. */
export async function resetLedger(db: PGlite) {
  await db.exec(`truncate public.foundation_job_ledger_entries, public.foundation_job_client_keys, public.foundation_job_tombstones,
    public.foundation_job_approvals, public.foundation_job_intents, public.foundation_job_ledger_gate restart identity;
    insert into public.foundation_job_ledger_gate (id) values (1);`);
}

export const pgliteRpc = (db: PGlite): LedgerRpc & TombstoneRpc => ({
  async load() { return (await db.query<{ r: unknown }>("select public.load_foundation_job_ledger() as r")).rows[0]!.r; },
  async apply(expectedVersion, diff) {
    return (await db.query<{ r: unknown }>("select public.apply_foundation_job_ledger($1::bigint, $2::jsonb) as r", [expectedVersion, JSON.stringify(diff)])).rows[0]!.r;
  },
  async record(kind, refHash, workspaceKey, reason) {
    return (await db.query<{ r: boolean }>("select public.record_foundation_job_tombstone($1, $2, $3, $4) as r", [kind, refHash, workspaceKey, reason])).rows[0]!.r;
  },
  async exists(kind, refHash) {
    return (await db.query<{ r: boolean }>("select public.foundation_job_tombstoned($1, $2) as r", [kind, refHash])).rows[0]!.r;
  },
});

export const sqlSnapshot = async (db: PGlite): Promise<LedgerState> => hydrate(await pgliteRpc(db).load() as never);

// ---- fakes (copied from W35-08's test file) -----------------------------------------------------------------------

export const ACTOR = "11111111-1111-4111-8111-111111111111";
export const WS = "pilot-alpha";
export const doc = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

export class SimulatedCrash extends Error {}

/** Counts every durable-boundary call; throws on the Nth, before it runs or after it returned. */
export class Crasher {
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

export class FakeStore {
  jobs = new Map<string, CompileJob>();
  keyToJob = new Map<string, string>();
  events: Array<{ jobId: string; sequence: number; state: CompileState; errorCode: string | null }> = [];
  digests = new Map<string, string>();
  private sequence = 0;
  private nextId = 1;
  enqueueCalls = 0;
  failAdvance = false;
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
        const job = this.jobs.get(jobId);
        return job && job.workspaceKey === workspaceKey ? { ok: true as const, value: structuredClone(job) } : { ok: false as const, code: "COMPILE_JOB_NOT_FOUND" as const };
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
  forceCancel(jobId: string) { this.jobs.get(jobId)!.state = "cancelled"; this.log(jobId); }
  forceComplete(jobId: string, state: "ready" | "review_required") { this.jobs.get(jobId)!.state = state; this.log(jobId); }
  forceFail(jobId: string, errorCode: string) { const job = this.jobs.get(jobId)!; job.state = "failed"; job.errorCode = errorCode; this.log(jobId); }
}

export class FakeAuthority {
  epoch: number | null = 7;
  deny = new Set<AuthorityPhase>();
  unavailable = new Set<AuthorityPhase>();
  onCall: ((phase: AuthorityPhase) => void) | null = null;
  port(crasher: Crasher): AuthorityPort {
    return {
      policyEpoch: () => crasher.wrap(async () => this.epoch),
      sourceAccess: (ctx) => crasher.wrap(async () => {
        this.onCall?.(ctx.phase);
        return this.unavailable.has(ctx.phase) ? "unavailable" : this.deny.has(ctx.phase) ? "deny" : "allow";
      }),
    };
  }
}

export const crashingLedger = (inner: LedgerPort, crasher: Crasher): LedgerPort => ({ transact: (fn) => crasher.wrap(() => inner.transact(fn)) });

/** Same bytes every run, so an approval token, its hash and its id are identical on every port. */
const deterministicRandom = (tag: string) => { let n = 0; return (size: number) => createHash("sha256").update(`${tag}:${n++}`).digest().subarray(0, size); };

export type WorldLedger = { ledger: LedgerPort; snapshot: () => Promise<LedgerState> };
export type World = Awaited<ReturnType<typeof makeWorld>>;
export async function makeWorld(wl: WorldLedger, options: { cap?: number; quote?: number; docs?: string[]; nowMs?: number; tag?: string } = {}) {
  const store = new FakeStore();
  const authority = new FakeAuthority();
  const ledger = wl.ledger;
  const quote = options.quote ?? 40;
  const documentIds = options.docs ?? [doc(1), doc(2)];
  const nowMs = options.nowMs ?? 1_000_000;
  const clock = { nowMs };
  const planInput = { planDigest: `sha256:${"a".repeat(64)}`, quotedUnits: quote, destination: "world:cand-1", workspaceKey: WS, documentIds, state: "AWAITING_APPROVAL" };
  const decision = { granted: true, costCapUnits: options.cap ?? 60, ttlMs: 600_000 };
  const bound = bindApproval({ plan: planInput, session: { actorUserId: ACTOR, policyEpoch: 7, nowMs }, decision });
  if (!bound.ok) throw new Error(bound.code);
  const issued = issueApproval(bound.binding, deterministicRandom(options.tag ?? "w"));
  const approvals: ApprovalRecord[] = [issued.record];
  const make = (crasher = new Crasher()) => createJobAuthority({
    ledger: crashingLedger(ledger, crasher), store: store.port(crasher), authority: authority.port(crasher), now: () => clock.nowMs,
  });
  const request = (over: Partial<CreateJobRequest> = {}): CreateJobRequest => ({
    principal: ACTOR, clientKey: "client-key-0000000001", approvalToken: issued.token, presented: bound.binding, documentIds,
    acceptedUnits: quote, authorizationRevision: 3, connectorViewerEnabled: false, ...over,
  });
  await storeApproval(ledger, issued.record);
  return { store, authority, ledger, snapshot: wl.snapshot, clock, make, request, binding: bound.binding, token: issued.token, issued, approvals, documentIds, quote };
}

export const memoryWorldLedger = (): WorldLedger => { const m = createMemoryLedger(); return { ledger: m, snapshot: async () => m.snapshot() }; };
export const sqlWorldLedger = async (db: PGlite): Promise<WorldLedger> => {
  await resetLedger(db);
  return { ledger: createSqlLedger(pgliteRpc(db)), snapshot: () => sqlSnapshot(db) };
};

// ---- the generator ---------------------------------------------------------------------------------------------------

export function prng(seed: number) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
export const between = (rand: () => number, lo: number, hi: number) => lo + Math.floor(rand() * (hi - lo + 1));

const DUPLICATES = [
  { name: "same-key-x1", keys: ["client-key-0000000001"] },
  { name: "same-key-x3", keys: ["client-key-0000000001", "client-key-0000000001", "client-key-0000000001"] },
  { name: "new-key-x2", keys: ["client-key-0000000001", "client-key-0000000002"] },
  { name: "mixed-x3", keys: ["client-key-0000000002", "client-key-0000000001", "client-key-0000000003"] },
];

export type Outcome = {
  label: string; signature: string | null; crashed: boolean; secondCrashed: boolean;
  deliveries: Array<JobEnvelope | null>; final: JobEnvelope; ledger: unknown; store: unknown; problems: string[];
  /** How many times the (idempotent) store was asked to enqueue: depends on how concurrent deliveries interleave, so it is reported but NOT part of the compared outcome. */
  enqueueCalls: number;
};

/** Everything that is allowed to differ between ports (ledger seq numbers, creation counters) is removed; the rest is compared byte for byte. */
export function normalize(state: LedgerState): unknown {
  const sortKeys = <T>(o: Record<string, T>) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  return JSON.parse(canonical({
    approvals: sortKeys(state.approvals), clientKeys: sortKeys(state.clientKeys), intents: sortKeys(state.intents), jobOwner: sortKeys(state.jobOwner),
    entries: state.entries.map(({ logicalKey, kind, units, ref }) => ({ logicalKey, kind, units, ref })),
  }));
}
const storeView = (store: FakeStore) => ({
  jobs: [...store.jobs.values()].map((j) => ({ jobId: j.jobId, state: j.state, errorCode: j.errorCode, documentIds: j.documentIds })),
  digests: [...store.digests.entries()], events: store.events.map(({ jobId, sequence, state, errorCode }) => ({ jobId, sequence, state, errorCode })),
});
const charges = (state: LedgerState, kind: string) => state.entries.filter((e) => e.kind === kind);
const need = (problems: string[], ok: boolean, text: string) => { if (!ok) problems.push(text); };

/** The create phase: crash before/after EVERY durable call x 4 duplicate patterns x a second crash during the restart. */
export async function createPhase(newLedger: () => Promise<WorldLedger>, visit?: (outcome: Outcome) => void): Promise<{ executed: number; crashed: number; signatures: Set<string>; createCalls: number }> {
  const stats = { executed: 0, crashed: 0, signatures: new Set<string>(), createCalls: 0 };
  const probeWorld = await makeWorld(await newLedger());
  const probe = new Crasher();
  await probeWorld.make(probe).createJobFromApprovedPlan(probeWorld.request());
  stats.createCalls = probe.calls;
  let index = 0;
  for (let crashAt = 1; crashAt <= stats.createCalls; crashAt += 1) for (const mode of ["before", "after"] as const) for (const [d, dup] of DUPLICATES.entries()) {
    index += 1;
    const rand = prng(index);
    const quote = between(rand, 1, 50);
    const cap = quote + between(rand, 0, 25);
    const docs = Array.from({ length: between(rand, 1, 4) }, (_, i) => doc(100 * index + i));
    const w = await makeWorld(await newLedger(), { quote, cap, docs, tag: `c${index}` });
    const crash2At = (crashAt * 7 + d * 3) % (stats.createCalls + 1);
    const first = new Crasher(crashAt, mode);
    const second = new Crasher(crash2At === 0 ? Number.POSITIVE_INFINITY : crash2At, crashAt % 2 === 0 ? "before" : "after");
    const attempt = async (authority: ReturnType<World["make"]>, key: string) => {
      try { return await authority.createJobFromApprovedPlan(w.request({ clientKey: key })); } catch (error) { if (error instanceof SimulatedCrash) return null; throw error; }
    };
    await attempt(w.make(first), "client-key-0000000001");
    await attempt(w.make(second), "client-key-0000000001");
    const results = await Promise.all(dup.keys.map((key) => attempt(w.make(), key)));
    const final = await w.make().createJobFromApprovedPlan(w.request());
    const label = `create crashAt ${crashAt}/${mode} crash2 ${crash2At} ${dup.name}`;
    const state = await w.snapshot();
    const problems: string[] = [];
    need(problems, final.state === "QUEUED" && final.code === "OK", "final is not QUEUED/OK");
    for (const result of results) if (result) need(problems, result.job_id === final.job_id, "a delivery answered a different job");
    need(problems, w.store.jobs.size === 1 && [...w.store.jobs.keys()][0] === final.job_id, "not exactly one stored job");
    need(problems, Object.keys(state.intents).length === 1, "not exactly one logical job");
    need(problems, JSON.stringify(charges(state, "reserve").map((e) => e.units)) === JSON.stringify([quote]), "accepted-unit charge is not exactly once");
    need(problems, Object.values(state.approvals).filter((r) => r.state === "consumed").length === 1, "approval not consumed exactly once");
    need(problems, w.store.jobs.get(final.job_id!)?.state === "uploading", "stored job is not uploading");
    need(problems, checkEventStream(w.store.events, docs).ok, "event stream broken");
    stats.executed += 1;
    const signature = first.crashed ? `create|${crashAt}|${mode}|${second.crashed ? crash2At : "-"}|${dup.name}` : null;
    if (signature) { stats.crashed += 1; stats.signatures.add(signature); }
    visit?.({ label, signature, crashed: first.crashed, secondCrashed: second.crashed, deliveries: results, final, ledger: normalize(state), store: storeView(w.store), problems, enqueueCalls: w.store.enqueueCalls });
  }
  return stats;
}

/** The run phase: crash before/after EVERY durable call of units, cancel, revoke, cap hold and completion; restart and redeliver. */
export async function runPhase(newLedger: () => Promise<WorldLedger>, visit?: (outcome: Outcome) => void): Promise<{ executed: number; crashed: number; signatures: Set<string>; runCalls: number }> {
  const stats = { executed: 0, crashed: 0, signatures: new Set<string>(), runCalls: 0 };
  const probeWorld = await makeWorld(await newLedger(), { quote: 30, cap: 35, docs: [doc(4999)] });
  const probe = new Crasher();
  const probeAuthority = probeWorld.make(probe);
  const probeJob = (await probeAuthority.createJobFromApprovedPlan(probeWorld.request())).job_id!;
  probe.calls = 0;
  for (const id of ["u0", "u1", "u2"]) { await probeAuthority.beginUnit({ jobId: probeJob, unitId: id, maxUnits: 5 }); await probeAuthority.completeUnit({ jobId: probeJob, unitId: id, actualUnits: 3 }); }
  await probeAuthority.completeJob({ jobId: probeJob, candidateDigest: `sha256:${"e".repeat(64)}`, reviewRequired: false });
  stats.runCalls = probe.calls;
  let index = 0;
  for (const scenario of ["complete", "cancel", "revoke", "cap"] as const) for (let crashAt = 1; crashAt <= stats.runCalls; crashAt += 1) for (const mode of ["before", "after"] as const) {
    index += 1;
    const rand = prng(index * 7919);
    const review = scenario === "complete" && crashAt % 2 === 0;
    const quote = scenario === "cap" ? between(rand, 6, 8) : between(rand, 25, 60);
    const w = await makeWorld(await newLedger(), { quote, cap: quote + 5, docs: [doc(5000 + index)], tag: `r${index}` });
    const jobId = (await w.make().createJobFromApprovedPlan(w.request())).job_id!;
    const unitCosts = scenario === "cap" ? [3, 3, 3] : [between(rand, 1, 5), between(rand, 1, 5), between(rand, 1, 5)];
    const crasher = new Crasher(crashAt, mode);
    const drive = async (authority: ReturnType<World["make"]>) => {
      try {
        for (const [i, cost] of unitCosts.entries()) {
          if (scenario === "revoke" && i === 1) w.authority.deny.add("after_core");
          if (scenario === "cancel" && i === 1) await authority.cancelJob({ principal: ACTOR, jobId });
          const began = await authority.beginUnit({ jobId, unitId: `u${i}`, maxUnits: scenario === "cap" ? cost : cost + 1 });
          if (!began.proceed) { if (began.code === "UNIT_ALREADY_CLOSED") continue; break; }
          await authority.completeUnit({ jobId, unitId: `u${i}`, actualUnits: cost });
        }
        if (scenario === "complete") await authority.completeJob({ jobId, candidateDigest: `sha256:${"e".repeat(64)}`, reviewRequired: review });
      } catch (error) { if (!(error instanceof SimulatedCrash)) throw error; }
    };
    await drive(w.make(crasher));
    await drive(w.make());
    await drive(w.make());
    const view = await w.make().readJobStatus({ principal: ACTOR, jobId });
    const label = `run ${scenario} crashAt ${crashAt}/${mode}`;
    const state = await w.snapshot();
    const intent = Object.values(state.intents)[0]!;
    const problems: string[] = [];
    need(problems, JSON.stringify(charges(state, "reserve").map((e) => e.units)) === JSON.stringify([quote]), "accepted-unit charge is not exactly once");
    need(problems, w.store.jobs.size === 1, "not exactly one stored job");
    const incurred = Object.values(intent.units).reduce((n, u) => n + (u.actualUnits ?? 0), 0);
    need(problems, incurred <= quote, "overspent");
    need(problems, charges(state, "incur").reduce((n, e) => n + e.units, 0) === incurred, "incur entries differ from unit costs");
    need(problems, new Set(charges(state, "incur").map((e) => e.ref)).size === charges(state, "incur").length, "a unit was charged twice");
    need(problems, charges(state, "refund" as never).length === 0, "a refund exists");
    const expectedState = scenario === "cancel" ? "CANCELLED" : scenario === "revoke" || scenario === "cap" ? "HELD" : review ? "REVIEW_REQUIRED" : "VERIFIED_CANDIDATE";
    need(problems, view.state === expectedState, `state ${view.state} != ${expectedState}`);
    need(problems, view.activation === "not_activated", "activation is not not_activated");
    need(problems, view.charge.settlement === "settled", "not settled");
    need(problems, view.charge.released_units! + view.charge.incurred_units === quote, "released + incurred != accepted");
    need(problems, checkEventStream(w.store.events, [doc(5000 + index)]).ok, "event stream broken");
    stats.executed += 1;
    const signature = crasher.crashed ? `run|${scenario}|${crashAt}|${mode}` : null;
    if (signature) { stats.crashed += 1; stats.signatures.add(signature); }
    visit?.({ label, signature, crashed: crasher.crashed, secondCrashed: false, deliveries: [], final: view, ledger: normalize(state), store: storeView(w.store), problems, enqueueCalls: w.store.enqueueCalls });
  }
  return stats;
}
