import type { PGlite } from "@electric-sql/pglite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { COMPILE_STATES, type CompileJob, type CompileJobResult, type CompileState, compileApprovedPlanIdempotencyKey, compileIdempotencyKey } from "./compile-job-store";
import type { JobStorePort } from "./compile-job-v35";
import { checkLedgerInvariants } from "./compile-job-v35-invariants";
import { auditLedger } from "./compile-job-ledger-sql-audit";
import { PsqlSession, openScratchDatabase } from "./compile-job-ledger-sql-psql";
import { ROLES_SQL, type Sql, applyUp, doc, openDb, prng, sqlSnapshot } from "./compile-job-ledger-sql-testkit";
import { addMember, addWorkspace, applyEpochUp, applyMembershipUp, createEpochBoundJob, newUser } from "./workspace-policy-epoch-testkit";
import { POLICY_EPOCH_RPC } from "./workspace-policy-epoch";
import type { runCollectionCompile } from "./collection-compile-run";

/*
  W35-08d: the END-TO-END money test through the ASSEMBLED path, with TAVONEL_COMPILE_LEDGER_MODE=enforce.

    cron route (GET /api/internal/jobs/run)  ->  registerProductionCompileLedger() (once)  ->  buildCompileRunLedgerConfig()  ->  the REAL compile worker
      ->  reserve (createJobFromApprovedPlan, quote <= cap)  ->  beginUnit  ->  [compile]  ->  completeUnit  ->  recordCandidate  ->  settle  ->  sweeper

  Everything between the worker and the database is the production code: the SQL ledger over the PostgREST transport (`supabaseAdminRequest` -> `fetch`) and the
  policy-epoch reader over the same transport. Only the OUTSIDE world is replaced: `fetch` is a fake PostgREST that runs the migration's functions as
  service_role on PGlite (always) or on a real multi-connection PostgreSQL 17 (when V35_LOCAL_PG_URL is set), the compile itself, the R2 listing and the
  deployed source-permission check. The fake refuses any URL that is not its own, so nothing here can reach a network.

  >= 200 generated job lifecycles per backend: complete, partial, cancel before/during, cap hold, overrun, revoke before/during/late, epoch bump
  before/during/late/other tenant, epoch store down at the start / during, ledger down, a crash at every ledger call of a turn (before and after), duplicate
  deliveries and duplicate creates, a refused compile, a compile that throws, stopped / leftover / reservation orphans for the sweeper, a bound job in off and in
  shadow mode, and a job the ledger does not know in off / shadow / enforce. After them: V1..V10 (checkLedgerInvariants) and the SQL audit on the final ledger,
  and the money conserved against what every lifecycle expected.
*/

vi.setConfig({ testTimeout: 600_000, hookTimeout: 300_000 });

const FLAG = "TAVONEL_COMPILE_LEDGER_MODE";
const ORIGIN = "https://e2e-fake.supabase.test";
const KEY = "e2e-fake-service-key-0123456789abcdef-not-a-secret";
const ACTOR_ID = "11111111-1111-4111-8111-111111111111";

// ---- the compile store, the compile and the outside world (the pattern of compile-job-run-ledger.test.ts) --------------------------------------------

class MiniStore {
  jobs = new Map<string, CompileJob>();
  private byKey = new Map<string, string>();
  private nextId = 1;
  private tick = 0;
  private stamp() { this.tick += 1; return new Date(1_700_000_000_000 + this.tick * 1000).toISOString(); }
  reset() { this.jobs.clear(); this.byKey.clear(); }
  port(): JobStorePort {
    return {
      enqueue: async (input) => {
        const key = (input.approvedPlan ? compileApprovedPlanIdempotencyKey : compileIdempotencyKey)(input.workspaceKey, input.documentIds);
        const existing = this.byKey.get(key);
        if (existing) return { ok: true as const, value: { jobId: existing, state: this.jobs.get(existing)!.state, created: false } };
        const jobId = `cjob-${String(this.nextId++).padStart(32, "0")}`;
        this.jobs.set(jobId, { jobId, workspaceKey: input.workspaceKey, createdByUserId: input.createdByUserId, authorizationRevision: input.authorizationRevision,
          documentIds: [...new Set(input.documentIds)], state: "preflight", collectionId: null, errorCode: null, blocked: [], blockedResolution: null,
          documentsTotal: input.documentIds.length, documentsReady: 0, corpusId: null, batchIndex: null, batchCount: null, createdAt: new Date().toISOString(), updatedAt: this.stamp(), settledAt: null, ...(input.approvedPlan ? { approvedPlan: true as const } : {}) } as CompileJob);
        this.byKey.set(key, jobId);
        return { ok: true as const, value: { jobId, state: "preflight" as const, created: true } };
      },
      read: async (workspaceKey, jobId) => {
        const job = this.jobs.get(jobId);
        return job && job.workspaceKey === workspaceKey ? { ok: true as const, value: structuredClone(job) } : { ok: false as const, code: "COMPILE_JOB_NOT_FOUND" as const };
      },
      advance: async (input) => this.advance(input as never) as never,
    };
  }
  advance(input: { workspaceKey: string; jobId: string; state: CompileState; errorCode?: string | null; collectionId?: string | null; documentsReady?: number }): CompileJobResult<{ state: CompileState; changed: boolean }> {
    const job = this.jobs.get(input.jobId);
    if (!job || job.workspaceKey !== input.workspaceKey) return { ok: false, code: "COMPILE_JOB_NOT_FOUND" } as never;
    const rank = (state: CompileState) => COMPILE_STATES.indexOf(state);
    const settled = job.state === "ready" || job.state === "failed" || job.state === "cancelled";
    if (settled || rank(input.state) < rank(job.state)) return { ok: true, value: { state: job.state, changed: false } };
    const changed = input.state !== job.state || (input.errorCode ?? null) !== job.errorCode;
    job.state = input.state;
    job.errorCode = input.errorCode ?? job.errorCode;
    if (input.collectionId) job.collectionId = input.collectionId;
    if (typeof input.documentsReady === "number") job.documentsReady = input.documentsReady;
    if (changed) job.updatedAt = this.stamp();
    return { ok: true, value: { state: job.state, changed } };
  }
  claim(job: CompileJob): CompileJobResult<{ claimed: boolean }> {
    const current = this.jobs.get(job.jobId);
    if (!current || current.state !== job.state || current.updatedAt !== job.updatedAt || ["ready", "failed", "cancelled"].includes(current.state)) return { ok: true, value: { claimed: false } };
    current.state = "structuring";
    current.updatedAt = this.stamp();
    return { ok: true, value: { claimed: true } };
  }
  row(jobId: string): CompileJob { return structuredClone(this.jobs.get(jobId)!); }
  open(): CompileJob[] { return [...this.jobs.values()].filter((j) => !["ready", "failed", "cancelled", "review_required"].includes(j.state)).map((j) => structuredClone(j)); }
}

const mini = new MiniStore();
const h = vi.hoisted(() => ({
  runCompile: vi.fn(), group: vi.fn(), authorize: vi.fn(), readOpen: vi.fn(), workerAuth: vi.fn(), claimJob: vi.fn(), importBatch: vi.fn(), funnel: vi.fn(),
}));
vi.mock("./compile-job-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./compile-job-store")>();
  return {
    ...actual,
    enqueueCompileJob: (input: never) => (mini.port().enqueue as (i: never) => unknown)(input),
    readCompileJob: (workspaceKey: string, jobId: string) => mini.port().read(workspaceKey, jobId),
    advanceCompileJob: (input: unknown) => mini.advance(input as never),
    claimCompileJobLease: (input: { job: CompileJob }) => mini.claim(input.job),
    readOpenCompileJobs: () => h.readOpen(),
    countCompileJobDeferrals: async () => ({ ok: true, value: 0 }),
    recordCompileJobDeferral: async () => ({ ok: true, value: { recorded: true } }),
    recordCompileJobSizeLimit: async () => ({ ok: true, value: { recorded: true } }),
    readExpiredBlockedCompileJobs: async () => ({ ok: true, value: [] }),
  };
});
vi.mock("./collection-compile-run", () => ({
  runCollectionCompile: (...args: Parameters<typeof runCollectionCompile>) => h.runCompile(...args),
  isCompileWaitingOnReading: (code: string) => code === "OCR_NOT_READY" || code === "SOURCE_VERSION_CHANGED",
}));
vi.mock("./r2-objects", () => ({ listImmutableWorkspaceObjects: async () => ({ ok: true as const, objects: [] as unknown[] }) }));
vi.mock("./compile-job-authority", () => ({
  authorizeCompileJobSourceAccess: (ctx: unknown) => h.authorize(ctx),
  classifyCompileJobSources: async () => ({ ok: true, scope: "direct_upload" }),
  compileJobAuthorityEnabled: () => false,
}));
vi.mock("./r2-synthetic-canary", () => ({ readR2SignerEnv: () => ({ bucket: "test" }) }));
vi.mock("./immutable-keys", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./immutable-keys")>();
  return { ...actual, groupImmutableDocuments: (...args: unknown[]) => h.group(...args) };
});
vi.mock("@/lib/job-store", () => ({ claimJob: h.claimJob }));
vi.mock("@/lib/sync-worker", () => ({ runSourceImportBatch: h.importBatch }));
vi.mock("@/lib/internal-worker-auth", () => ({ isInternalWorkerAuthorized: h.workerAuth }));
vi.mock("@/lib/funnel-events", () => ({ recordServerFunnel: h.funnel }));

const { runCompileJobTurn } = await import("./compile-job-worker");
const { compileRunLedgerConfigured, configureCompileRunLedger, runUnitId } = await import("./compile-job-run-ledger");
const { createDefaultSqlLedger } = await import("./compile-job-ledger-sql-supabase");
const { createDefaultPolicyEpochReader } = await import("./compile-job-ledger-production");
const { GET: cronGet } = await import("@/app/api/internal/jobs/run/route");

// ---- the fake PostgREST: runs the migration's functions as service_role on the active backend ------------------------------------------------------

type Handled = { status: number; body: unknown };
type Backend = { name: string; admin: Sql; handle(fn: string, args: Record<string, unknown>, afterRun?: () => void): Promise<Handled>; setup(): Promise<void>; teardown(): Promise<void> };

const FN = /^[a-z_]+$/;
const callSql = (fn: string, args: Record<string, unknown>) => {
  if (!FN.test(fn)) throw new Error(`e2e fake PostgREST: refusing function name ${fn}`);
  const names = Object.keys(args);
  const params = names.map((name, i) => `${name} => $${i + 1}${typeof args[name] === "object" && args[name] !== null ? "::jsonb" : ""}`);
  return { sql: `select public.${fn}(${params.join(", ")}) as r`, values: names.map((n) => (typeof args[n] === "object" && args[n] !== null ? JSON.stringify(args[n]) : args[n])) };
};
const asHandled = (run: () => Promise<{ rows: Array<{ r: unknown }> }>) => run().then(
  (res): Handled => ({ status: 200, body: res.rows[0]?.r ?? null }),
  (error: { code?: string; message?: string }): Handled => ({ status: error.code === "40001" || error.code === "23505" ? 409 : 400, body: { code: error.code ?? "XX000", message: String(error.message ?? error).slice(0, 300) } }),
);

function pgliteBackend(): Backend {
  let db: PGlite;
  return {
    name: "PGlite",
    get admin() { return db as unknown as Sql; },
    async setup() { db = await openDb(); await db.exec(ROLES_SQL); await applyMembershipUp(db); await applyEpochUp(db); await applyUp(db); },
    async teardown() { await db?.close(); },
    // One transaction per call as service_role (the only role the product uses); PGlite serialises them on its single connection.
    handle: (fn, args, afterRun) => {
      const { sql, values } = callSql(fn, args);
      return asHandled(() => db.transaction(async (tx) => { await tx.exec("set local role service_role"); const res = await tx.query<{ r: unknown }>(sql, values); afterRun?.(); return res; }));
    },
  };
}

function realPgBackend(url: string, connections = 8): Backend {
  let scratch: Awaited<ReturnType<typeof openScratchDatabase>>;
  let admin: PsqlSession;
  const free: PsqlSession[] = [];
  const waiting: Array<(s: PsqlSession) => void> = [];
  const acquire = () => new Promise<PsqlSession>((resolve) => { const s = free.pop(); if (s) resolve(s); else waiting.push(resolve); });
  const release = (s: PsqlSession) => { const next = waiting.shift(); if (next) next(s); else free.push(s); };
  return {
    name: "real PostgreSQL 17",
    get admin() { return admin; },
    async setup() {
      scratch = await openScratchDatabase(url);
      admin = scratch.open();
      await admin.exec(ROLES_SQL);
      await applyMembershipUp(admin);
      await applyEpochUp(admin);
      await applyUp(admin);
      for (let i = 0; i < connections; i += 1) free.push(scratch.open(["set role service_role"]));
    },
    async teardown() { await scratch?.drop(); },
    async handle(fn, args, afterRun) {
      const { sql, values } = callSql(fn, args);
      const session = await acquire();
      try { return await asHandled(async () => { const res = await session.query<{ r: unknown }>(sql, values); afterRun?.(); return res; }); } finally { release(session); }
    },
  };
}

type Arm = { at: number; mode: "before" | "after" };
const net = {
  backend: null as Backend | null,
  calls: [] as string[],
  /** counts only the ledger's own calls (not the epoch reader's), since the arm is the Nth of those */
  ledgerCalls: 0,
  arm: null as Arm | null,
  epochDown: false,
  ledgerDown: false,
  reset() { this.calls = []; this.ledgerCalls = 0; this.arm = null; this.epochDown = false; this.ledgerDown = false; },
};
const reply = (handled: Handled) => new Response(JSON.stringify(handled.body, (_k, v) => (typeof v === "bigint" ? Number(v) : v)), { status: handled.status, headers: { "content-type": "application/json" } });
async function fakeFetch(input: unknown, init?: RequestInit): Promise<Response> {
  const url = typeof input === "string" ? input : String((input as { url?: string }).url ?? input);
  const prefix = `${ORIGIN}/rest/v1/rpc/`;
  if (!url.startsWith(prefix)) throw new Error(`e2e: refusing a request to ${url}`);
  const fn = url.slice(prefix.length);
  const args = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
  net.calls.push(fn);
  if (fn === POLICY_EPOCH_RPC) {
    if (net.epochDown) { if (Math.random() < 0.5) throw new TypeError("fetch failed"); return reply({ status: 503, body: "" }); }
    return reply(await net.backend!.handle(fn, args));
  }
  net.ledgerCalls += 1;
  if (net.ledgerDown) return reply({ status: 503, body: { code: "PGRST000", message: "connection refused" } });
  const hit = net.arm && net.arm.at === net.ledgerCalls ? net.arm : null;
  if (hit?.mode === "before") throw new TypeError("fetch failed"); // the process died before the request left
  const handled = await net.backend!.handle(fn, args);
  if (hit?.mode === "after") throw new TypeError("fetch failed"); // the database committed, the answer never arrived
  return reply(handled);
}

// ---- helpers ---------------------------------------------------------------------------------------------------------------------------------

const MANIFEST = (i: number) => `sha256:${createHash("sha256").update(`manifest-${i}`).digest("hex")}`;
const ready = (id: string) => ({ documentId: id, versionKey: "a".repeat(32), sanitizedKey: `k/${id}/s.pdf`, sanitizedSize: 10, ocrJsonKey: `k/${id}/ocr.json`, ocrJsonSize: 10,
  hasOcrJson: true, cdrReceiptKey: null, ocrReviewKey: null, processingState: "ocr_ready" });
const compiled = (documents: string[], digest: string) => ({ ok: true, status: 200,
  payload: { collectionId: `collection-${"b".repeat(32)}`, manifestDigest: digest, lifecycle: "candidate", sourceDocuments: documents.map((documentId) => ({ documentId, pageCount: 3 })) } });

type IntentRow = { units: Record<string, { outcome: string; actualUnits: number | null }>; settlement: { acceptedUnits: number; incurredUnits: number; releasedUnits: number; overageUnits: number } | null;
  held_code: string | null; fail_code: string | null; cancel_requested: boolean; candidate_digest: string | null; step: string; accepted_units: number; logical_key: string };
async function intentOf(admin: Sql, jobId: string): Promise<IntentRow | null> {
  return (await admin.query<IntentRow>("select logical_key, units, settlement, held_code, fail_code, cancel_requested, candidate_digest, step, accepted_units from public.foundation_job_intents where job_id = $1", [jobId])).rows[0] ?? null;
}
async function entriesOf(admin: Sql, logicalKey: string): Promise<Record<string, number>> {
  const rows = (await admin.query<{ kind: string; n: number }>("select kind, sum(units)::bigint as n from public.foundation_job_ledger_entries where logical_key = $1 group by kind", [logicalKey])).rows;
  return Object.fromEntries(rows.map((r) => [r.kind, Number(r.n)]));
}
const totalEntries = async (admin: Sql) => Number((await admin.query<{ n: number }>("select count(*)::int as n from public.foundation_job_ledger_entries")).rows[0]!.n);

const WORKSPACES = ["pilot-e2eaa", "pilot-e2ebb", "pilot-e2ecc", "pilot-e2edd", "pilot-e2eee", "pilot-e2eff"];
const MIN = 60_000;
const HOUR = 60 * MIN;

type Expect = {
  /** units the lifecycle expects to be charged (sum of `incur`) */ incur: number;
  /** the store's final state */ store?: string | string[];
  /** the ledger's hold code */ held?: string | null;
  /** the unit outcome */ unit?: string | null;
  /** is a candidate recorded */ candidate?: boolean;
  /** is the intent settled once the lifecycle (and, for orphans, the sweep) is done */ settled?: boolean;
  /** units released at settlement */ released?: number;
  /** the job is expected to stay open in the ledger on purpose (rollback / shadow: the S7 mechanism) */ stranded?: boolean;
};

// ---- the suite, once per backend ------------------------------------------------------------------------------------------------------------------

const REAL = process.env.V35_LOCAL_PG_URL;
const BACKENDS: Array<() => Backend> = [() => pgliteBackend(), ...(REAL ? [() => realPgBackend(REAL)] : [])];
const LIFECYCLES = Number(process.env.V35_E2E_LIFECYCLES ?? 252);

for (const make of BACKENDS) describe(`the assembled compile money path (enforce) on ${make().name}`, () => {
  const backend = make();
  let t0 = Date.now();
  const owners: string[] = [];
  const members: Array<{ ws: string; user: string }> = [];

  let log: ReturnType<typeof vi.spyOn>;
  let errors: ReturnType<typeof vi.spyOn>;
  beforeAll(async () => {
    mini.reset(); configureCompileRunLedger(null); // the second backend starts as a cold start too
    log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await backend.setup();
    for (const ws of WORKSPACES) {
      const owner = await addWorkspace(backend.admin, ws);
      await addMember(backend.admin, ws, owner, "owner");
      owners.push(owner);
      const user = await newUser(backend.admin);
      await addMember(backend.admin, ws, user, "member");
      members.push({ ws, user });
    }
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", ORIGIN);
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", KEY);
    vi.stubGlobal("fetch", fakeFetch);
    net.backend = backend;
    t0 = Date.now();
    vi.useFakeTimers({ toFake: ["Date"], now: t0 });
  });
  afterAll(async () => {
    log.mockRestore(); errors.mockRestore();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    configureCompileRunLedger(null);
    await backend.teardown();
  });

  const advance = (ms: number) => vi.setSystemTime(Date.now() + ms);
  beforeEach(() => { vi.stubEnv(FLAG, "enforce"); net.reset(); });
  afterEach(() => { vi.stubEnv(FLAG, "enforce"); });

  const reader = () => createDefaultPolicyEpochReader({ env: { NEXT_PUBLIC_SUPABASE_URL: ORIGIN, SUPABASE_SERVICE_ROLE_KEY: KEY } });
  const bumpEpoch = async (ws: string, how: "function" | "member") => {
    if (how === "function") { const r = await backend.handle("bump_foundation_workspace_policy_epoch", { p_workspace_key: ws, p_reason: "e2e_policy_changed" }); expect(r.status).toBe(200); return; }
    const m = members.find((x) => x.ws === ws)!;
    await backend.admin.query("update public.foundation_workspace_members set role = case when role = 'admin' then 'member' else 'admin' end where workspace_key = $1 and user_id = $2", [ws, m.user]);
  };

  /** A job created through the real authority from an approval bound to the epoch the production reader reports. */
  async function newJob(i: number, ws: string, n: number, over: { quote?: number; dies?: boolean } = {}) {
    const docs = Array.from({ length: n }, (_, k) => doc(100_000 + i * 10 + k));
    h.group.mockReturnValue(docs.map(ready));
    const inner = mini.port();
    const storePort: JobStorePort = over.dies ? { ...inner, enqueue: async (input) => { await inner.enqueue(input); throw new Error("process died after enqueue"); } } : inner;
    const ledger = createDefaultSqlLedger({ request: (path, init) => fakeFetch(`${ORIGIN}${path}`, init) });
    const made = await createEpochBoundJob({ ledger, reader: reader(), workspace: ws, tag: `e2e-${i}`, clock: { get nowMs() { return Date.now(); } } as { nowMs: number }, docs, quote: over.quote ?? n * 10, storePort });
    return { ...made, docs, ws, i, digest: MANIFEST(i) };
  }
  type Job = Awaited<ReturnType<typeof newJob>>;
  const turnOf = (job: Job, snapshot?: CompileJob) => runCompileJobTurn(snapshot ?? mini.row(job.jobId!));
  const compileOk = (job: Job, docs = job.docs) => h.runCompile.mockImplementation(async () => compiled(docs, job.digest));

  // ---- the lifecycles ---------------------------------------------------------------------------------------------------------------------------

  type Kind = { name: string; run: (job: Job, rand: () => number) => Promise<Expect>; n?: (rand: () => number) => number; quote?: (n: number) => number };
  const full = (n: number) => n * 10;
  const kinds: Kind[] = [
    { name: "complete", run: async (job) => { compileOk(job); expect((await turnOf(job)).note).toBe("compiled"); return { incur: full(job.docs.length), store: "ready", unit: "accepted", candidate: true, settled: true, released: 0, held: null }; } },
    { name: "complete via the cron route", run: async (job) => {
      compileOk(job); h.readOpen.mockResolvedValue({ ok: true, value: mini.open().filter((j) => j.jobId === job.jobId) });
      expect((await cronGet(new Request("https://x.test/api/internal/jobs/run"))).status).toBe(200);
      return { incur: full(job.docs.length), store: "ready", unit: "accepted", candidate: true, settled: true, released: 0, held: null }; } },
    { name: "partial: fewer documents read than approved", n: (r) => 2 + Math.floor(r() * 2), run: async (job) => {
      compileOk(job, job.docs.slice(0, -1)); expect((await turnOf(job)).note).toBe("compiled");
      return { incur: full(job.docs.length - 1), store: "ready", unit: "accepted", candidate: true, settled: true, released: 10, held: null }; } },
    { name: "cancel before the work", run: async (job) => {
      const before = mini.row(job.jobId!);
      expect((await job.ctl.cancelJob({ principal: ACTOR_ID, jobId: job.jobId! })).code).toBe("OK");
      compileOk(job); await turnOf(job, before);
      expect(h.runCompile).not.toHaveBeenCalled();
      return { incur: 0, store: "cancelled", unit: null, candidate: false, settled: true, released: full(job.docs.length) }; } },
    { name: "cancel while the compile runs", run: async (job) => {
      h.runCompile.mockImplementation(async () => { await job.ctl.cancelJob({ principal: ACTOR_ID, jobId: job.jobId! }); return compiled(job.docs, job.digest); });
      expect((await turnOf(job)).note).not.toBe("compiled");
      return { incur: full(job.docs.length), store: "cancelled", unit: "discarded_cancelled", candidate: false, settled: true, released: 0 }; } },
    { name: "cap exceeded before the work (ask > approved)", n: (r) => 2 + Math.floor(r() * 2), quote: (n) => full(n - 1), run: async (job) => {
      compileOk(job); await turnOf(job); expect(h.runCompile).not.toHaveBeenCalled();
      return { incur: 0, store: "failed", held: "COST_CAP_EXCEEDED", unit: null, candidate: false, settled: true, released: full(job.docs.length - 1) }; } },
    { name: "overrun: the compile read more than asked", run: async (job) => {
      const more = [...job.docs, doc(900_000 + job.i)]; compileOk(job, more); expect((await turnOf(job)).note).not.toBe("compiled");
      return { incur: full(more.length), store: "failed", held: "COST_CAP_EXCEEDED", unit: "overrun", candidate: false, settled: true }; } },
    { name: "access revoked before the work", run: async (job) => {
      h.authorize.mockImplementation(async (c: { phase: string }) => (c.phase === "before_core" ? { ok: false, code: "COMPILE_JOB_AUTHORITY_DENIED" } : { ok: true }));
      compileOk(job); await turnOf(job); expect(h.runCompile).not.toHaveBeenCalled();
      return { incur: 0, store: "failed", held: "COMPILE_SOURCE_AUTHORITY_REVOKED", unit: null, candidate: false, settled: true, released: full(job.docs.length) }; } },
    { name: "access revoked while the compile runs", run: async (job) => {
      h.authorize.mockImplementation(async (c: { phase: string }) => (c.phase === "after_core" ? { ok: false, code: "COMPILE_JOB_AUTHORITY_DENIED" } : { ok: true }));
      compileOk(job); expect((await turnOf(job)).note).not.toBe("compiled");
      return { incur: full(job.docs.length), store: "failed", held: "COMPILE_SOURCE_AUTHORITY_REVOKED", unit: "discarded_revoked", candidate: false, settled: true, released: 0 }; } },
    { name: "access revoked just before the candidate is persisted", run: async (job) => {
      h.authorize.mockImplementation(async (c: { phase: string }) => (c.phase === "before_persist" ? { ok: false, code: "COMPILE_JOB_AUTHORITY_DENIED" } : { ok: true }));
      compileOk(job); expect((await turnOf(job)).note).not.toBe("compiled");
      return { incur: full(job.docs.length), store: "failed", held: "COMPILE_SOURCE_AUTHORITY_REVOKED", unit: "accepted", candidate: false, settled: true }; } },
    { name: "epoch bump before the work", run: async (job, r) => {
      await bumpEpoch(job.ws, r() < 0.5 ? "function" : "member"); compileOk(job); await turnOf(job); expect(h.runCompile).not.toHaveBeenCalled();
      return { incur: 0, store: "failed", held: "POLICY_EPOCH_CHANGED", unit: null, candidate: false, settled: true, released: full(job.docs.length) }; } },
    { name: "epoch bump while the compile runs", run: async (job, r) => {
      const how = r() < 0.5 ? "function" : "member";
      h.runCompile.mockImplementation(async () => { await bumpEpoch(job.ws, how); return compiled(job.docs, job.digest); });
      expect((await turnOf(job)).note).not.toBe("compiled");
      return { incur: full(job.docs.length), store: "failed", held: "POLICY_EPOCH_CHANGED", unit: "discarded_revoked", candidate: false, settled: true, released: 0 }; } },
    { name: "epoch bump after the unit was accepted", run: async (job) => {
      h.authorize.mockImplementation(async (c: { phase: string }) => { if (c.phase === "after_core") await bumpEpoch(job.ws, "function"); return { ok: true }; });
      compileOk(job); expect((await turnOf(job)).note).not.toBe("compiled");
      return { incur: full(job.docs.length), store: "failed", held: "POLICY_EPOCH_CHANGED", unit: "accepted", candidate: false, settled: true }; } },
    { name: "epoch bump in ANOTHER workspace changes nothing", run: async (job, r) => {
      const other = WORKSPACES.find((w) => w !== job.ws)!;
      h.runCompile.mockImplementation(async () => { await bumpEpoch(other, r() < 0.5 ? "function" : "member"); return compiled(job.docs, job.digest); });
      expect((await turnOf(job)).note).toBe("compiled");
      return { incur: full(job.docs.length), store: "ready", unit: "accepted", candidate: true, settled: true, released: 0, held: null }; } },
    { name: "epoch store down at the start: the job waits, then runs", run: async (job) => {
      compileOk(job); net.epochDown = true; const first = await turnOf(job); net.epochDown = false;
      expect(first.note).toBe("waiting"); expect(h.runCompile).not.toHaveBeenCalled();
      expect((await turnOf(job)).note).toBe("compiled");
      return { incur: full(job.docs.length), store: "ready", unit: "accepted", candidate: true, settled: true, released: 0, held: null }; } },
    { name: "epoch store down while the compile runs: the job is revoked (never a default epoch)", run: async (job) => {
      h.runCompile.mockImplementation(async () => { net.epochDown = true; return compiled(job.docs, job.digest); });
      expect((await turnOf(job)).note).not.toBe("compiled"); net.epochDown = false;
      return { incur: full(job.docs.length), store: "failed", held: "COMPILE_SOURCE_AUTHORITY_REVOKED", unit: "discarded_revoked", candidate: false, settled: true, released: 0 }; } },
    { name: "ledger store down for a turn: that job waits, nothing is charged, then it runs once", run: async (job) => {
      compileOk(job); net.ledgerDown = true; const first = await turnOf(job); net.ledgerDown = false;
      expect(first.note).toBe("waiting"); expect(h.runCompile).not.toHaveBeenCalled();
      expect((await turnOf(job)).note).toBe("compiled");
      return { incur: full(job.docs.length), store: "ready", unit: "accepted", candidate: true, settled: true, released: 0, held: null }; } },
    { name: "crash at a ledger call (before or after it committed), then restart", run: async (job, r) => {
      compileOk(job); const at = 1 + Math.floor(r() * 24); net.ledgerCalls = 0; net.arm = { at, mode: r() < 0.5 ? "before" : "after" };
      let note = "";
      try { note = (await turnOf(job)).note; } catch { note = "threw"; }
      net.arm = null;
      for (let k = 0; k < 6 && mini.jobs.get(job.jobId!)!.state !== "ready"; k += 1) { note = (await turnOf(job)).note; }
      expect(mini.jobs.get(job.jobId!)!.state, `crash at ${at} ended ${note}`).toBe("ready");
      expect(h.runCompile.mock.calls.length).toBeLessThanOrEqual(3);
      return { incur: full(job.docs.length), store: "ready", unit: "accepted", candidate: true, settled: true, released: 0, held: null }; } },
    { name: "duplicate deliveries of one turn at the same time", run: async (job) => {
      compileOk(job); const snapshot = mini.row(job.jobId!);
      await Promise.all([turnOf(job, snapshot), turnOf(job, snapshot), turnOf(job, snapshot)]);
      expect(h.runCompile).toHaveBeenCalledTimes(1);
      await turnOf(job, snapshot); await turnOf(job); // late redeliveries of the stale row and of the finished one
      expect(h.runCompile).toHaveBeenCalledTimes(1);
      return { incur: full(job.docs.length), store: "ready", unit: "accepted", candidate: true, settled: true, released: 0, held: null }; } },
    { name: "duplicate create deliveries of one approval", run: async (job) => {
      const again = await Promise.all([job.ctl.createJobFromApprovedPlan(job.request), job.ctl.createJobFromApprovedPlan(job.request), job.ctl.createJobFromApprovedPlan(job.request)]);
      expect(new Set(again.map((a) => a.job_id))).toEqual(new Set([job.jobId]));
      compileOk(job); await turnOf(job);
      return { incur: full(job.docs.length), store: "ready", unit: "accepted", candidate: true, settled: true, released: 0, held: null }; } },
    { name: "the compiler refuses: charged nothing, reservation released", run: async (job) => {
      h.runCompile.mockResolvedValue({ ok: false, status: 422, code: "COMPILE_REFUSED_FOR_TEST", payload: {} });
      expect((await turnOf(job)).note).toBe("failed");
      return { incur: 0, store: "failed", unit: "discarded_held", candidate: false, settled: true, released: full(job.docs.length) }; } },
    { name: "the compile throws, the next tick compiles: charged once", run: async (job) => {
      h.runCompile.mockRejectedValueOnce(new Error("process killed during the compile")); compileOk(job);
      await expect(turnOf(job)).rejects.toThrow("killed");
      expect((await turnOf(job)).note).toBe("compiled");
      return { incur: full(job.docs.length), store: "ready", unit: "accepted", candidate: true, settled: true, released: 0, held: null }; } },
    { name: "an approved-plan job the ledger does not know, enforce: refused, no compile, no ledger row", run: async (job) => {
      const orphanDocs = [doc(700_000 + job.i)]; h.group.mockReturnValue(orphanDocs.map(ready));
      const made = await mini.port().enqueue({ workspaceKey: job.ws, documentIds: orphanDocs, createdByUserId: ACTOR_ID, authorizationRevision: 3, approvedPlan: true } as never);
      const unboundId = (made as { value: { jobId: string } }).value.jobId;
      const entries = await totalEntries(backend.admin);
      compileOk(job); const turn = await runCompileJobTurn(mini.row(unboundId));
      expect(turn.note).toBe("waiting"); expect(h.runCompile).not.toHaveBeenCalled();
      expect(await intentOf(backend.admin, unboundId)).toBeNull(); expect(await totalEntries(backend.admin)).toBe(entries);
      mini.jobs.get(unboundId)!.createdAt = new Date(Date.now() - 31 * MIN).toISOString(); // long unbound: failed, not kept for ever
      await runCompileJobTurn(mini.row(unboundId)); expect(mini.jobs.get(unboundId)!.state).toBe("failed"); expect(mini.jobs.get(unboundId)!.errorCode).toBe("LEDGER_JOB_UNBOUND");
      // the bound job of this lifecycle is not run here: it is stopped by its person, which settles it
      await job.ctl.cancelJob({ principal: ACTOR_ID, jobId: job.jobId! });
      return { incur: 0, store: "cancelled", unit: null, candidate: false, settled: true, released: full(job.docs.length) }; } },
    { name: "an approved-plan job the ledger does not know, shadow: observed only, runs as before", run: async (job) => {
      const orphanDocs = [doc(700_000 + job.i)]; h.group.mockReturnValue(orphanDocs.map(ready));
      const made = await mini.port().enqueue({ workspaceKey: job.ws, documentIds: orphanDocs, createdByUserId: ACTOR_ID, authorizationRevision: 3, approvedPlan: true } as never);
      const unboundId = (made as { value: { jobId: string } }).value.jobId;
      vi.stubEnv(FLAG, "shadow"); log.mockClear(); const entries = await totalEntries(backend.admin);
      h.runCompile.mockImplementation(async () => compiled(orphanDocs, MANIFEST(800_000 + job.i)));
      expect((await runCompileJobTurn(mini.row(unboundId))).note).toBe("compiled");
      expect(log.mock.calls.map((c) => String(c[0])).some((l) => l.includes('"compile_ledger_shadow"') && l.includes('"refuse_unbound"') && l.includes(unboundId))).toBe(true);
      expect(await totalEntries(backend.admin)).toBe(entries); expect(await intentOf(backend.admin, unboundId)).toBeNull();
      vi.stubEnv(FLAG, "enforce"); await job.ctl.cancelJob({ principal: ACTOR_ID, jobId: job.jobId! });
      return { incur: 0, store: "cancelled", unit: null, candidate: false, settled: true, released: full(job.docs.length) }; } },
    { name: "a web UI job, enforce: compiles as before, not one ledger call", run: async (job) => {
      const orphanDocs = [doc(700_000 + job.i)]; h.group.mockReturnValue(orphanDocs.map(ready));
      const made = await mini.port().enqueue({ workspaceKey: job.ws, documentIds: orphanDocs, createdByUserId: ACTOR_ID, authorizationRevision: 3 } as never);
      const uiId = (made as { value: { jobId: string } }).value.jobId;
      net.calls = [];
      h.runCompile.mockImplementation(async () => compiled(orphanDocs, MANIFEST(800_000 + job.i)));
      expect((await runCompileJobTurn(mini.row(uiId))).note).toBe("compiled");
      expect(net.calls).toEqual([]);
      await job.ctl.cancelJob({ principal: ACTOR_ID, jobId: job.jobId! });
      return { incur: 0, store: "cancelled", unit: null, candidate: false, settled: true, released: full(job.docs.length) }; } },
    { name: "a job the ledger does not know, off: untouched, not one ledger call", run: async (job) => {
      const orphanDocs = [doc(700_000 + job.i)]; h.group.mockReturnValue(orphanDocs.map(ready));
      const made = await mini.port().enqueue({ workspaceKey: job.ws, documentIds: orphanDocs, createdByUserId: ACTOR_ID, authorizationRevision: 3 } as never);
      const unboundId = (made as { value: { jobId: string } }).value.jobId;
      vi.stubEnv(FLAG, "off"); net.calls = [];
      h.runCompile.mockImplementation(async () => compiled(orphanDocs, MANIFEST(800_000 + job.i)));
      expect((await runCompileJobTurn(mini.row(unboundId))).note).toBe("compiled");
      expect(net.calls).toEqual([]);
      vi.stubEnv(FLAG, "enforce"); await job.ctl.cancelJob({ principal: ACTOR_ID, jobId: job.jobId! });
      return { incur: 0, store: "cancelled", unit: null, candidate: false, settled: true, released: full(job.docs.length) }; } },
    { name: "a BOUND job with the flag off: the legacy worker, the ledger untouched (it stays open: the rollback mechanism)", run: async (job) => {
      vi.stubEnv(FLAG, "off"); net.calls = []; compileOk(job);
      expect((await turnOf(job)).note).toBe("compiled"); expect(net.calls).toEqual([]);
      vi.stubEnv(FLAG, "enforce");
      return { incur: 0, store: "ready", unit: null, candidate: false, settled: false, stranded: true }; } },
    { name: "a BOUND job in shadow: only read, nothing charged, nothing refused", run: async (job) => {
      vi.stubEnv(FLAG, "shadow"); log.mockClear(); net.calls = []; compileOk(job);
      expect((await turnOf(job)).note).toBe("compiled");
      expect(log.mock.calls.map((c) => String(c[0])).some((l) => l.includes('"compile_ledger_shadow"') && l.includes(job.jobId!) && l.includes('"run_under_cap"'))).toBe(true);
      expect(net.calls.some((c) => c === "apply_foundation_job_ledger")).toBe(false); // a shadow tick never writes the ledger
      vi.stubEnv(FLAG, "enforce");
      return { incur: 0, store: "ready", unit: null, candidate: false, settled: false, stranded: true }; } },
  ];

  /** Orphans for the sweeper: created in their own lifecycle, settled by the sweep that follows (see `sweep`). */
  const orphans: Array<{ jobId: string | null; logicalKey?: string; kind: string; expectReleased: number; expectAction: string }> = [];
  const orphanKinds: Kind[] = [
    { name: "orphan: the job was stopped by the legacy path and nobody told the ledger", run: async (job) => {
      mini.advance({ workspaceKey: job.ws, jobId: job.jobId!, state: "cancelled" });
      orphans.push({ jobId: job.jobId!, kind: "stopped", expectReleased: full(job.docs.length), expectAction: "settled_stopped_job" });
      return { incur: 0, store: "cancelled", unit: null, candidate: false, settled: false }; } },
    { name: "orphan: a unit was left open by a worker that died, then the job failed", run: async (job) => {
      compileOk(job); net.arm = null;
      h.runCompile.mockImplementation(async () => { throw new Error("worker died with the unit open"); });
      await expect(turnOf(job)).rejects.toThrow("died");
      mini.advance({ workspaceKey: job.ws, jobId: job.jobId!, state: "failed", errorCode: "WORKER_LOST" });
      orphans.push({ jobId: job.jobId!, kind: "leftover", expectReleased: full(job.docs.length), expectAction: "closed_leftover_unit" });
      return { incur: 0, store: "failed", unit: "open", candidate: false, settled: false }; } },
  ];

  /** Advance past the approval window and the grace, then let the cron run its sweeper (enforce), and check every orphan was settled by it and nothing else was. */
  async function sweep(openStranded: Set<string>) {
    advance(3 * HOUR);
    const before = await backend.admin.query<{ job_id: string | null; logical_key: string }>("select job_id, logical_key from public.foundation_job_intents where settlement is null");
    h.readOpen.mockResolvedValue({ ok: true, value: [] });
    log.mockClear();
    expect((await cronGet(new Request("https://x.test/api/internal/jobs/run"))).status).toBe(200);
    const actions = log.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('"compile_ledger_sweep"')).map((l) => JSON.parse(l) as { action: string; jobId: string | null; units: number });
    const stillOpen = (await backend.admin.query<{ job_id: string | null }>("select job_id from public.foundation_job_intents where settlement is null")).rows.map((r) => r.job_id);
    // only what the sweeper is meant to leave open is open: the stranded bound jobs of the off / shadow lifecycles
    for (const id of stillOpen) expect(openStranded.has(String(id)), `${id} is still open after the sweep`).toBe(true);
    for (const o of orphans.splice(0)) {
      if (o.jobId === null) { expect(actions.some((a) => a.action === o.expectAction && a.jobId === null && a.units === o.expectReleased), o.kind).toBe(true); continue; }
      const intent = await intentOf(backend.admin, o.jobId);
      expect(intent!.settlement, o.kind).not.toBeNull();
      expect(intent!.settlement!.releasedUnits, o.kind).toBe(o.expectReleased);
      if (o.kind === "leftover") expect(intent!.units[runUnitId(o.jobId)]).toMatchObject({ outcome: "discarded_held", actualUnits: 0 });
      expect(actions.some((a) => a.jobId === o.jobId && a.action === o.expectAction), `${o.kind} ${o.jobId}: ${JSON.stringify(actions)}`).toBe(true);
    }
    // an action on a job that was not an orphan would be a sweeper that settles live work: every action names a job that was open before
    const beforeIds = new Set(before.rows.map((r) => String(r.job_id)));
    for (const a of actions) expect(a.jobId === null || beforeIds.has(a.jobId)).toBe(true);
  }

  it(`runs >= 200 generated job lifecycles through the assembled path with the flag on enforce, and the final ledger is clean (V1..V10, SQL audit, money conserved)`, async () => {
    expect(compileRunLedgerConfigured()).toBe(false); // nothing configured before the first tick: the route has to do it
    const rand = prng(0x35_08d);
    const allKinds = [...kinds, ...orphanKinds, { name: "orphan: a reservation that never became a job", run: async () => ({ incur: 0 }) as Expect }];
    let expectedIncur = 0;
    let lifecycles = 0;
    const stranded = new Set<string>();
    const perKind = new Map<string, number>();

    // ---- start-up: the FIRST cron tick registers and configures (the one-time call), before any job exists
    h.workerAuth.mockReturnValue(true); h.claimJob.mockResolvedValue({ ok: true, value: null }); h.readOpen.mockResolvedValue({ ok: true, value: [] });
    expect((await cronGet(new Request("https://x.test/api/internal/jobs/run"))).status).toBe(200);
    expect(compileRunLedgerConfigured()).toBe(true);

    for (let i = 1; lifecycles < LIFECYCLES; i += 1) {
      const kind = allKinds[(i - 1) % allKinds.length]!;
      const ws = WORKSPACES[Math.floor(rand() * WORKSPACES.length)]!;
      const n = kind.n ? kind.n(rand) : 1 + Math.floor(rand() * 3);
      h.runCompile.mockReset(); h.authorize.mockReset().mockResolvedValue({ ok: true }); net.reset(); vi.stubEnv(FLAG, "enforce");
      advance(2_000);
      if (kind.name.startsWith("orphan: a reservation")) {
        const reservedBefore = (await backend.admin.query<{ n: number }>("select count(*)::int as n from public.foundation_job_ledger_entries where kind = 'reserve'")).rows[0]!.n;
        await expect(newJob(i, ws, n, { dies: true })).rejects.toThrow("died after enqueue");
        const row = (await backend.admin.query<{ logical_key: string; accepted_units: number; job_id: string | null }>("select logical_key, accepted_units, job_id from public.foundation_job_intents where job_id is null order by created_seq desc limit 1")).rows[0]!;
        expect((await backend.admin.query<{ n: number }>("select count(*)::int as n from public.foundation_job_ledger_entries where kind = 'reserve'")).rows[0]!.n).toBe(reservedBefore + 1);
        orphans.push({ jobId: null, logicalKey: row.logical_key, kind: "reservation", expectReleased: Number(row.accepted_units), expectAction: "released_orphan_reservation" });
      } else {
        const job = await newJob(i, ws, n, kind.quote ? { quote: kind.quote(n) } : {});
        expect(job.created.code, kind.name).toBe("OK");
        const exp = await kind.run(job, rand);
        expectedIncur += exp.incur;
        // ---- the generic checks every lifecycle must pass
        const intent = await intentOf(backend.admin, job.jobId!);
        expect(intent, kind.name).not.toBeNull();
        const stored = mini.jobs.get(job.jobId!)!;
        if (exp.store) expect(Array.isArray(exp.store) ? exp.store : [exp.store], `${kind.name}: store state ${stored.state}/${stored.errorCode}`).toContain(stored.state);
        if (exp.held !== undefined) expect(intent!.held_code, `${kind.name}: held`).toBe(exp.held);
        const unit = intent!.units[runUnitId(job.jobId!)];
        if (exp.unit !== undefined) expect(unit?.outcome ?? null, `${kind.name}: unit`).toBe(exp.unit);
        if (exp.candidate !== undefined) expect(intent!.candidate_digest !== null, `${kind.name}: candidate`).toBe(exp.candidate);
        const entries = await entriesOf(backend.admin, intent!.logical_key);
        expect(entries.reserve, `${kind.name}: reserved once, the approved quote`).toBe(intent!.accepted_units);
        expect(entries.incur ?? 0, `${kind.name}: charged`).toBe(exp.incur);
        if (exp.settled === true) {
          expect(intent!.settlement, `${kind.name}: settled`).not.toBeNull();
          if (exp.released !== undefined) expect(intent!.settlement!.releasedUnits, `${kind.name}: released`).toBe(exp.released);
        }
        if (exp.stranded) { expect(intent!.settlement).toBeNull(); stranded.add(job.jobId!); }
        // the one rule that matters most: nothing is delivered that the ledger did not accept and a person was not charged for
        if (stored.state === "ready" && !exp.stranded) { expect(intent!.candidate_digest, `${kind.name}: delivered without a candidate`).not.toBeNull(); expect(unit?.outcome, `${kind.name}: delivered without an accepted unit`).toBe("accepted"); }
        if (kind.name.startsWith("orphan:")) { /* its settlement is the sweeper's job, below */ }
        else if (!exp.stranded && exp.settled !== false) expect(intent!.settlement, `${kind.name}: left unsettled`).not.toBeNull();
      }
      perKind.set(kind.name, (perKind.get(kind.name) ?? 0) + 1);
      lifecycles += 1;
      if (lifecycles % 28 === 0 || lifecycles === LIFECYCLES) { await sweep(stranded); }
      if (lifecycles % 40 === 0) {
        expect(checkLedgerInvariants(await sqlSnapshot(backend.admin))).toEqual([]);
      }
    }

    // ---- the final ledger
    const finalState = await sqlSnapshot(backend.admin);
    expect(lifecycles).toBeGreaterThanOrEqual(200);
    expect(checkLedgerInvariants(finalState)).toEqual([]); // V1..V10 of W35-08
    expect(await auditLedger(backend.admin)).toEqual([]);  // the SQL audit + the same function over the loaded rows
    const incurred = finalState.entries.filter((e) => e.kind === "incur").reduce((n, e) => n + e.units, 0);
    expect(incurred, "money conserved: what the ledger charged equals what every lifecycle expected").toBe(expectedIncur);
    // every approval spent once, every intent has exactly one reserve entry
    for (const intent of Object.values(finalState.intents)) expect(finalState.entries.filter((e) => e.logicalKey === intent.logicalKey && e.kind === "reserve")).toHaveLength(1);
    // every kind ran at least 8 times
    for (const kind of allKinds) expect(perKind.get(kind.name) ?? 0, kind.name).toBeGreaterThanOrEqual(8);
    // the stranded bound jobs (flag off / shadow) are the only open intents, and none holds a unit or a charge
    const open = Object.values(finalState.intents).filter((i) => !i.settlement);
    for (const intent of open) { expect(stranded.has(String(intent.jobId))).toBe(true); expect(Object.keys(intent.units)).toEqual([]); }
  });
});
