import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bindApproval, issueApproval } from "./compile-job-approval";
import {
  type AuthorityPhase, type AuthorityPort, type JobStorePort, type LedgerPort, type LedgerState, createJobAuthority, createMemoryLedger, storeApproval,
} from "./compile-job-v35";
import { checkLedgerInvariants } from "./compile-job-v35-invariants";
import { COMPILE_STATES, type CompileJob, type CompileJobResult, type CompileState, compileIdempotencyKey } from "./compile-job-store";
import type { runCollectionCompile } from "./collection-compile-run";

/*
  W35-08c: the legacy compile worker and the W35-08 ledger.

  The real worker (`runCompileJobTurn`) runs against a small in-memory store that behaves like the database (forward-only
  states, terminal is terminal, a lease that is a compare-and-set), with the REAL job authority and the REAL in-memory
  ledger behind it. The compile itself (`runCollectionCompile`) is the only thing replaced. The mode is a flag, off by default.
*/

const ACTOR = "11111111-1111-4111-8111-111111111111";
const WS = "pilot-alpha";
const DOCS = ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"];
const MANIFEST = `sha256:${"c".repeat(64)}`;
const FLAG = "TAVONEL_COMPILE_LEDGER_MODE";

// ---- the store the worker and the authority share ----------------------------------------------------------------------------

class MiniStore {
  jobs = new Map<string, CompileJob>();
  advances: Array<Record<string, unknown>> = [];
  failRead = false;
  private byKey = new Map<string, string>();
  private nextId = 1;
  private tick = 0;
  private stamp() { this.tick += 1; return new Date(1_700_000_000_000 + this.tick * 1000).toISOString(); }
  port(): JobStorePort {
    return {
      enqueue: async (input) => {
        const key = compileIdempotencyKey(input.workspaceKey, input.documentIds);
        const existing = this.byKey.get(key);
        if (existing) return { ok: true as const, value: { jobId: existing, state: this.jobs.get(existing)!.state, created: false } };
        const jobId = `cjob-${String(this.nextId++).padStart(32, "0")}`;
        const at = this.stamp();
        this.jobs.set(jobId, { jobId, workspaceKey: input.workspaceKey, createdByUserId: input.createdByUserId, authorizationRevision: input.authorizationRevision,
          documentIds: [...new Set(input.documentIds)], state: "preflight", collectionId: null, errorCode: null, blocked: [], blockedResolution: null,
          documentsTotal: input.documentIds.length, documentsReady: 0, corpusId: null, batchIndex: null, batchCount: null, createdAt: at, updatedAt: at, settledAt: null } as CompileJob);
        this.byKey.set(key, jobId);
        return { ok: true as const, value: { jobId, state: "preflight" as const, created: true } };
      },
      read: async (workspaceKey, jobId) => {
        if (this.failRead) return { ok: false as const, code: "COMPILE_JOB_STORE_READ_FAILED" as const };
        const job = this.jobs.get(jobId);
        return job && job.workspaceKey === workspaceKey ? { ok: true as const, value: structuredClone(job) } : { ok: false as const, code: "COMPILE_JOB_NOT_FOUND" as const };
      },
      advance: async (input) => this.advance(input as never) as never,
    };
  }
  advance(input: { workspaceKey: string; jobId: string; state: CompileState; errorCode?: string | null; collectionId?: string | null; documentsReady?: number; candidateManifestDigest?: string | null }): CompileJobResult<{ state: CompileState; changed: boolean }> {
    this.advances.push(structuredClone(input));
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
  /** The job as the scheduler would hand it to a turn. */
  row(jobId: string): CompileJob { return structuredClone(this.jobs.get(jobId)!); }
}

class FakeAuthority {
  epoch: number | null = 7;
  deny = new Set<AuthorityPhase>();
  unavailable = new Set<AuthorityPhase>();
  /** Jobs whose source access was withdrawn: every check after the source read says deny. */
  revokedJobs = new Set<string>();
  hook: ((phase: AuthorityPhase) => Promise<void> | void) | null = null;
  port(): AuthorityPort {
    return {
      policyEpoch: async () => this.epoch,
      sourceAccess: async (ctx) => {
        await this.hook?.(ctx.phase);
        if (ctx.jobId && this.revokedJobs.has(ctx.jobId)) return "deny";
        return this.unavailable.has(ctx.phase) ? "unavailable" : this.deny.has(ctx.phase) ? "deny" : "allow";
      },
    };
  }
}

// ---- the worker, with only the outside world replaced ------------------------------------------------------------------------

const mini = new MiniStore();
const advance = vi.fn(async (input: unknown) => mini.advance(input as never));
const claimLease = vi.fn(async (input: { job: CompileJob }) => mini.claim(input.job));
const runCompile = vi.fn<(...args: Parameters<typeof runCollectionCompile>) => Promise<unknown>>();
const listObjects = vi.fn(async () => ({ ok: true as const, objects: [] as unknown[] }));
const group = vi.fn();
const countDeferrals = vi.fn(async (): Promise<CompileJobResult<number>> => ({ ok: true, value: 0 }));
const recordDeferral = vi.fn(async (): Promise<CompileJobResult<{ recorded: true }>> => ({ ok: true, value: { recorded: true } }));
const recordSizeLimit = vi.fn(async (): Promise<CompileJobResult<{ recorded: true }>> => ({ ok: true, value: { recorded: true } }));

vi.mock("./compile-job-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./compile-job-store")>();
  return {
    ...actual,
    advanceCompileJob: (input: unknown) => advance(input),
    claimCompileJobLease: (input: { job: CompileJob }) => claimLease(input),
    readOpenCompileJobs: async () => ({ ok: true, value: [] }),
    countCompileJobDeferrals: () => countDeferrals(),
    recordCompileJobDeferral: () => recordDeferral(),
    recordCompileJobSizeLimit: () => recordSizeLimit(),
  };
});
vi.mock("./collection-compile-run", () => ({
  runCollectionCompile: (...args: Parameters<typeof runCollectionCompile>) => runCompile(...args),
  isCompileWaitingOnReading: (code: string) => code === "OCR_NOT_READY" || code === "SOURCE_VERSION_CHANGED",
}));
vi.mock("./r2-objects", () => ({ listImmutableWorkspaceObjects: () => listObjects() }));
vi.mock("./compile-job-authority", () => ({
  authorizeCompileJobSourceAccess: async () => ({ ok: true }),
  classifyCompileJobSources: async () => ({ ok: true, scope: "direct_upload" }),
  compileJobAuthorityEnabled: () => false,
}));
vi.mock("./r2-synthetic-canary", () => ({ readR2SignerEnv: () => ({ bucket: "test" }) }));
vi.mock("./immutable-keys", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./immutable-keys")>();
  return { ...actual, groupImmutableDocuments: (...args: unknown[]) => group(...args) };
});

const { runCompileJobTurn } = await import("./compile-job-worker");
const { configureCompileRunLedger, runUnitId } = await import("./compile-job-run-ledger");

const ready = (id: string) => ({ documentId: id, versionKey: "a".repeat(32), sanitizedKey: `k/${id}/s.pdf`, sanitizedSize: 10, ocrJsonKey: `k/${id}/ocr.json`, ocrJsonSize: 10,
  hasOcrJson: true, cdrReceiptKey: null, ocrReviewKey: null, processingState: "ocr_ready" });
const compiled = (documents = DOCS, lifecycle = "candidate") => ({ ok: true, status: 200,
  payload: { collectionId: `collection-${"b".repeat(32)}`, manifestDigest: MANIFEST, lifecycle, sourceDocuments: documents.map((documentId) => ({ documentId, pageCount: 3 })) } });

/*
  The ledger the worker reports to. The in-memory one always runs. The SQL ledger (W35-08b, real SQL semantics in PGlite)
  runs the same suite when its modules are present, which they are only in a tree that has the W35-08b branch merged: this
  lane does not carry that branch, so the import is by a computed path and the SQL run is reported as absent, not as passed.
*/
type Store = { ledger: LedgerPort; snapshot: () => Promise<LedgerState> };
type Backend = { name: string; setup?: () => Promise<void>; teardown?: () => Promise<void>; make: () => Promise<Store> };
const memoryBackend: Backend = { name: "in-memory", make: async () => { const m = createMemoryLedger(); return { ledger: m, snapshot: async () => m.snapshot() }; } };
const KIT = "./compile-job-ledger-sql-testkit";
const SQL = "./compile-job-ledger-sql";
type Kit = { openDb(): Promise<{ close(): Promise<void> }>; applyUp(db: unknown): Promise<unknown>; resetLedger(db: unknown): Promise<unknown>; pgliteRpc(db: unknown): unknown; sqlSnapshot(db: unknown): Promise<LedgerState> };
const kit = (await import(/* @vite-ignore */ KIT).catch(() => null)) as Kit | null;
const sqlPort = (await import(/* @vite-ignore */ SQL).catch(() => null)) as { createSqlLedger(rpc: unknown): LedgerPort } | null;
let db: { close(): Promise<void> } | null = null;
const sqlBackend: Backend | null = kit && sqlPort ? {
  name: "SQL (PGlite)",
  setup: async () => { db = await kit.openDb(); await kit.applyUp(db); },
  teardown: async () => { await db?.close(); },
  make: async () => { await kit.resetLedger(db); return { ledger: sqlPort.createSqlLedger(kit.pgliteRpc(db)), snapshot: () => kit.sqlSnapshot(db) }; },
} : null;
const BACKENDS: Backend[] = sqlBackend ? [memoryBackend, sqlBackend] : [memoryBackend];

async function makeWorld(backend: Backend, options: { quote?: number; cap?: number; unitsPerDocument?: number } = {}) {
  const quote = options.quote ?? 20;
  const authority = new FakeAuthority();
  const { ledger, snapshot } = await backend.make();
  const clock = { nowMs: 1_000_000 };
  const planInput = { planDigest: `sha256:${"a".repeat(64)}`, quotedUnits: quote, destination: "world:cand-1", workspaceKey: WS, documentIds: DOCS, state: "AWAITING_APPROVAL" };
  const bound = bindApproval({ plan: planInput, session: { actorUserId: ACTOR, policyEpoch: 7, nowMs: clock.nowMs }, decision: { granted: true, costCapUnits: options.cap ?? 40, ttlMs: 600_000 } });
  if (!bound.ok) throw new Error(bound.code);
  const issued = issueApproval(bound.binding);
  await storeApproval(ledger, issued.record);
  const ctl = createJobAuthority({ ledger, store: mini.port(), authority: authority.port(), now: () => clock.nowMs });
  const created = await ctl.createJobFromApprovedPlan({ principal: ACTOR, clientKey: "client-key-0000000001", approvalToken: issued.token, presented: bound.binding,
    documentIds: DOCS, acceptedUnits: quote, authorizationRevision: 3, connectorViewerEnabled: false });
  expect(created.code).toBe("OK");
  const jobId = created.job_id!;
  configureCompileRunLedger({ authority: ctl, unitsPerDocument: options.unitsPerDocument ?? 10 });
  return { ctl, ledger, snapshot, authority, jobId, P: { principal: ACTOR, jobId }, turn: () => runCompileJobTurn(mini.row(jobId)) };
}
type W = Awaited<ReturnType<typeof makeWorld>>;
const intentOf = async (w: Pick<W, "snapshot">) => Object.values((await w.snapshot()).intents)[0]!;
const sum = async (w: Pick<W, "snapshot">, kind: string) => (await w.snapshot()).entries.filter((e) => e.kind === kind).reduce((n, e) => n + e.units, 0);

beforeEach(() => {
  mini.jobs.clear(); mini.advances = []; mini.failRead = false;
  (mini as unknown as { byKey: Map<string, string> }).byKey.clear();
  advance.mockClear(); claimLease.mockClear();
  runCompile.mockReset(); group.mockReset().mockReturnValue(DOCS.map(ready));
  countDeferrals.mockClear(); recordDeferral.mockClear(); recordSizeLimit.mockClear();
  configureCompileRunLedger(null);
  vi.unstubAllEnvs();
});

describe.each(BACKENDS)("the worker on the $name ledger", (backend) => {
  beforeAll(async () => { await backend.setup?.(); }, 120_000);
  afterAll(async () => { await backend.teardown?.(); });
  const world = (options: Parameters<typeof makeWorld>[1] = {}) => makeWorld(backend, options);

describe("the mode: off by default, and byte-compatible when off", () => {
  it("is named TAVONEL_COMPILE_LEDGER_MODE and only the exact value enforce turns it on", async () => {
    const { compileLedgerEnforced, COMPILE_LEDGER_FLAG } = await import("./compile-job-run-ledger");
    expect(COMPILE_LEDGER_FLAG).toBe(FLAG);
    expect(compileLedgerEnforced()).toBe(false);
    for (const value of ["", "on", "true", "1", "ENFORCE", "enforced", " enforce"]) { vi.stubEnv(FLAG, value); expect(compileLedgerEnforced(), value).toBe(false); }
    vi.stubEnv(FLAG, "enforce");
    expect(compileLedgerEnforced()).toBe(true);
  });

  it("flag off, authority configured: the ledger is not called at all, the job is compiled and settled as before", async () => {
    const w = await world();
    const spy = vi.spyOn(w.ctl, "beginUnit");
    runCompile.mockResolvedValue(compiled());
    const turn = await w.turn();
    expect(turn.note).toBe("compiled");
    expect(spy).not.toHaveBeenCalled();
    expect((await intentOf(w)).units).toEqual({});
    expect((await sum(w, "incur"))).toBe(0);
    expect(mini.jobs.get(w.jobId)!.state).toBe("ready");
  });

  it("flag off, nothing configured: the same", async () => {
    const w = await world();
    configureCompileRunLedger(null);
    runCompile.mockResolvedValue(compiled());
    expect((await w.turn()).note).toBe("compiled");
    expect(runCompile).toHaveBeenCalledTimes(1);
  });

  it("flag on, nothing configured: fails closed, nothing is compiled and nothing is written", async () => {
    const w = await world();
    configureCompileRunLedger(null);
    vi.stubEnv(FLAG, "enforce");
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const written = mini.advances.length;
    const turn = await w.turn();
    expect(turn).toMatchObject({ note: "skipped" });
    expect(runCompile).not.toHaveBeenCalled();
    expect(claimLease).not.toHaveBeenCalled();
    expect(mini.advances).toHaveLength(written);
    expect(errors).toHaveBeenCalled();
    errors.mockRestore();
  });

  it("flag on, a job the ledger does not know (a legacy job): the legacy path, no unit, no charge", async () => {
    const w = await world();
    vi.stubEnv(FLAG, "enforce");
    const spy = vi.spyOn(w.ctl, "beginUnit");
    const legacy: CompileJob = { ...mini.row(w.jobId), jobId: "cjob-0000000000000000000000000000ffff" };
    mini.jobs.set(legacy.jobId, structuredClone(legacy));
    runCompile.mockResolvedValue(compiled());
    expect((await runCompileJobTurn(legacy)).note).toBe("compiled");
    expect(spy).not.toHaveBeenCalled();
    expect(runCompile).toHaveBeenCalledTimes(1);
  });
});

describe("flag on: a ledger job is run as one unit, opened before the work and closed after it", () => {
  it("opens the unit BEFORE the compile starts, charges the measured units once, records the candidate, settles, and the job is ready", async () => {
    const w = await world();
    vi.stubEnv(FLAG, "enforce");
    let openAtCompile: unknown = null;
    runCompile.mockImplementation(async () => { openAtCompile = structuredClone((await intentOf(w)).units); return compiled(); });
    const turn = await w.turn();
    expect(turn).toMatchObject({ note: "compiled", state: "ready" });
    expect(openAtCompile).toEqual({ [runUnitId(w.jobId)]: { maxUnits: 20, actualUnits: null, outcome: "open" } });
    const intent = (await intentOf(w));
    expect(intent.units[runUnitId(w.jobId)]).toMatchObject({ outcome: "accepted", actualUnits: 20 });
    expect(intent).toMatchObject({ candidateDigest: MANIFEST, settlement: { acceptedUnits: 20, incurredUnits: 20, releasedUnits: 0, overageUnits: 0 } });
    expect((await sum(w, "incur"))).toBe(20);
    expect(checkLedgerInvariants(await w.snapshot())).toEqual([]);
    const states = mini.advances.map((a) => a.state);
    expect(states.filter((s) => s === "ready")).toHaveLength(1);
  });

  it("a compile that read fewer documents than were approved is charged for what it read, and the rest is released", async () => {
    const w = await world();
    vi.stubEnv(FLAG, "enforce");
    runCompile.mockResolvedValue(compiled([DOCS[0]!]));
    await w.turn();
    expect((await intentOf(w))).toMatchObject({ settlement: { acceptedUnits: 20, incurredUnits: 10, releasedUnits: 10 } });
  });

  it("cap exhaustion is decided BEFORE the work: an estimate above what was approved holds the job and compiles nothing", async () => {
    const w = await world({ quote: 20, cap: 40, unitsPerDocument: 50 }); // 2 documents x 50 = 100 > min(20, 40)
    vi.stubEnv(FLAG, "enforce");
    const turn = await w.turn();
    expect(runCompile).not.toHaveBeenCalled();
    expect(turn.note).toBe("skipped");
    expect((await intentOf(w))).toMatchObject({ heldCode: "COST_CAP_EXCEEDED", units: {}, settlement: { incurredUnits: 0, releasedUnits: 20 } });
    expect(mini.jobs.get(w.jobId)).toMatchObject({ state: "failed", errorCode: "COST_CAP_EXCEEDED" });
    expect(checkLedgerInvariants(await w.snapshot())).toEqual([]);
  });

  it("a measured cost above the unit's own ask is recorded as incurred, never trimmed, holds the job and is not delivered", async () => {
    const w = await world();
    vi.stubEnv(FLAG, "enforce");
    runCompile.mockResolvedValue(compiled([...DOCS, "00000000-0000-4000-8000-000000000003"])); // 3 documents x 10 > ask of 20
    const turn = await w.turn();
    expect(turn.note).not.toBe("compiled");
    expect((await intentOf(w))).toMatchObject({ heldCode: "COST_CAP_EXCEEDED", units: { [runUnitId(w.jobId)]: { outcome: "overrun", actualUnits: 30 } }, settlement: { overageUnits: 10 } });
    expect(mini.advances.some((a) => a.state === "ready")).toBe(false);
    expect(checkLedgerInvariants(await w.snapshot())).toEqual([]);
  });

  it("a job cancelled before the run is not compiled", async () => {
    const w = await world();
    vi.stubEnv(FLAG, "enforce");
    // the cancel lands after the worker took the lease and before it opened the unit
    claimLease.mockImplementationOnce(async (input) => { const claimed = mini.claim(input.job); await w.ctl.cancelJob(w.P); return claimed; });
    expect((await w.turn()).note).toBe("skipped");
    expect(runCompile).not.toHaveBeenCalled();
    expect((await intentOf(w)).units).toEqual({});
    expect(mini.jobs.get(w.jobId)!.state).toBe("cancelled");
  });

  it("a job whose source access was revoked before the run is held and not compiled", async () => {
    const w = await world();
    vi.stubEnv(FLAG, "enforce");
    w.authority.deny.add("before_core");
    const turn = await w.turn();
    expect(turn.note).toBe("skipped");
    expect(runCompile).not.toHaveBeenCalled();
    expect((await intentOf(w)).heldCode).toBe("COMPILE_SOURCE_AUTHORITY_REVOKED");
    expect((await sum(w, "incur"))).toBe(0);
  });

  it("the permission service being down before the run waits and retries: nothing is compiled, nothing is held", async () => {
    const w = await world();
    vi.stubEnv(FLAG, "enforce");
    w.authority.unavailable.add("before_core");
    const turn = await w.turn();
    expect(turn).toMatchObject({ note: "waiting", retryable: true });
    expect(runCompile).not.toHaveBeenCalled();
    expect((await intentOf(w)).heldCode).toBeNull();
    w.authority.unavailable.clear();
    runCompile.mockResolvedValue(compiled());
    mini.jobs.get(w.jobId)!.updatedAt = new Date(0).toISOString(); // the lease the first turn took has long expired
    expect((await w.turn()).note).toBe("compiled");
  });

  it("cancel racing the compile: the result is discarded, the job stays cancelled, the spent units are charged once and settled", async () => {
    const w = await world();
    vi.stubEnv(FLAG, "enforce");
    runCompile.mockImplementation(async () => { await w.ctl.cancelJob(w.P); return compiled(); });
    const turn = await w.turn();
    expect(turn.note).not.toBe("compiled");
    expect(mini.advances.some((a) => a.state === "ready" || a.state === "building_world")).toBe(false);
    expect(mini.jobs.get(w.jobId)!.state).toBe("cancelled");
    expect((await intentOf(w)).units[runUnitId(w.jobId)]).toMatchObject({ outcome: "discarded_cancelled", actualUnits: 20 });
    expect((await intentOf(w)).candidateDigest).toBeNull();
    expect((await sum(w, "incur"))).toBe(20);
    expect((await intentOf(w)).settlement).toMatchObject({ incurredUnits: 20 });
    expect(checkLedgerInvariants(await w.snapshot())).toEqual([]);
  });

  it("a revoke that lands while the compile runs: the result is discarded, the job is held, nothing is delivered", async () => {
    const w = await world();
    vi.stubEnv(FLAG, "enforce");
    runCompile.mockImplementation(async () => { w.authority.deny.add("after_core"); return compiled(); });
    const turn = await w.turn();
    expect(turn.note).not.toBe("compiled");
    expect((await intentOf(w))).toMatchObject({ heldCode: "COMPILE_SOURCE_AUTHORITY_REVOKED", units: { [runUnitId(w.jobId)]: { outcome: "discarded_revoked" } } });
    expect(mini.advances.some((a) => a.state === "ready")).toBe(false);
    expect(mini.jobs.get(w.jobId)!.state).toBe("failed");
  });

  it("a revoke that lands between the compile and the finish (persist check) holds the job and the job is not ready", async () => {
    const w = await world();
    vi.stubEnv(FLAG, "enforce");
    w.authority.hook = (phase) => { if (phase === "after_core") w.authority.deny.add("before_persist"); };
    runCompile.mockResolvedValue(compiled());
    const turn = await w.turn();
    expect(turn.note).not.toBe("compiled");
    expect((await intentOf(w))).toMatchObject({ heldCode: "COMPILE_SOURCE_AUTHORITY_REVOKED", candidateDigest: null });
    expect(mini.advances.some((a) => a.state === "ready")).toBe(false);
  });

  it("a compile the compiler refuses: the unit is closed at zero, the job fails, the whole reservation is released", async () => {
    const w = await world();
    vi.stubEnv(FLAG, "enforce");
    runCompile.mockResolvedValue({ ok: false, status: 503, code: "CORE_V2_TIMEOUT", payload: {} });
    const turn = await w.turn();
    expect(turn).toMatchObject({ note: "failed", errorCode: "CORE_V2_TIMEOUT" });
    expect((await intentOf(w)).units[runUnitId(w.jobId)]).toMatchObject({ outcome: "accepted", actualUnits: 0 });
    expect((await intentOf(w)).settlement).toMatchObject({ incurredUnits: 0, releasedUnits: 20 });
    expect(checkLedgerInvariants(await w.snapshot())).toEqual([]);
  });

  it("a deferral (the reading is not finished) leaves the unit open and charges nothing; the next turn reuses the SAME unit", async () => {
    const w = await world();
    vi.stubEnv(FLAG, "enforce");
    runCompile.mockResolvedValueOnce({ ok: false, status: 409, code: "OCR_NOT_READY", payload: {} });
    expect((await w.turn()).note).toBe("waiting");
    expect((await intentOf(w)).units[runUnitId(w.jobId)]).toMatchObject({ outcome: "open", actualUnits: null });
    expect((await sum(w, "incur"))).toBe(0);
    mini.jobs.get(w.jobId)!.updatedAt = new Date(0).toISOString();
    runCompile.mockResolvedValueOnce(compiled());
    expect((await w.turn()).note).toBe("compiled");
    expect(Object.keys((await intentOf(w)).units)).toEqual([runUnitId(w.jobId)]);
    expect((await sum(w, "incur"))).toBe(20);
  });

  it("the ledger cannot read the store: the turn waits and retries, nothing is compiled, nothing is written to the ledger", async () => {
    const w = await world();
    vi.stubEnv(FLAG, "enforce");
    mini.failRead = true;
    const before = JSON.stringify(await w.snapshot());
    expect(await w.turn()).toMatchObject({ note: "waiting", retryable: true });
    expect(runCompile).not.toHaveBeenCalled();
    expect(JSON.stringify(await w.snapshot())).toBe(before);
  });

  it("the permission service being down at the persist check: the unit stays charged, the candidate is not recorded, the job is not finished and the turn retries", async () => {
    const w = await world();
    vi.stubEnv(FLAG, "enforce");
    w.authority.unavailable.add("before_persist");
    runCompile.mockResolvedValue(compiled());
    expect(await w.turn()).toMatchObject({ note: "waiting", retryable: true });
    expect((await intentOf(w)).units[runUnitId(w.jobId)]).toMatchObject({ outcome: "accepted", actualUnits: 20 });
    expect((await intentOf(w)).candidateDigest).toBeNull();
    expect(mini.advances.some((a) => a.state === "ready")).toBe(false);
    w.authority.unavailable.clear();
    expect((await w.turn()).note).toBe("compiled");
    expect(await sum(w, "incur")).toBe(20);
  });

  it("a payload without a usable manifest digest cannot become a candidate: the job fails, the unit's cost stays recorded", async () => {
    const w = await world();
    vi.stubEnv(FLAG, "enforce");
    runCompile.mockResolvedValue({ ok: true, status: 200, payload: { collectionId: "c", manifestDigest: "not-a-digest", lifecycle: "candidate", sourceDocuments: DOCS.map((documentId) => ({ documentId })) } });
    const turn = await w.turn();
    expect(turn).toMatchObject({ note: "failed", errorCode: "LEDGER_CANDIDATE_DIGEST_INVALID" });
    expect(mini.advances.some((a) => a.state === "ready")).toBe(false);
    expect(checkLedgerInvariants(await w.snapshot())).toEqual([]);
  });
});

describe("flag on: restarts, redelivery and duplicates charge exactly once", () => {
  it("a crash in the middle of the compile (the turn throws) and a restart: one unit, one charge, the job ready", async () => {
    const w = await world();
    vi.stubEnv(FLAG, "enforce");
    runCompile.mockRejectedValueOnce(new Error("process died"));
    await expect(w.turn()).rejects.toThrow("process died");
    expect((await intentOf(w)).units[runUnitId(w.jobId)]).toMatchObject({ outcome: "open" });
    // the lease expires, another worker takes the row over
    mini.jobs.get(w.jobId)!.updatedAt = new Date(0).toISOString();
    runCompile.mockResolvedValue(compiled());
    expect((await w.turn()).note).toBe("compiled");
    expect(Object.keys((await intentOf(w)).units)).toEqual([runUnitId(w.jobId)]);
    expect((await sum(w, "incur"))).toBe(20);
    expect((await sum(w, "reserve"))).toBe(20);
    expect(checkLedgerInvariants(await w.snapshot())).toEqual([]);
  });

  it("a crash AFTER the unit was closed (before the candidate was recorded): the replay compiles again but is not charged again", async () => {
    const w = await world();
    vi.stubEnv(FLAG, "enforce");
    runCompile.mockResolvedValue(compiled());
    let died = false;
    w.authority.hook = (phase) => { if (phase === "before_persist" && !died) { died = true; throw new Error("process died before the candidate was recorded"); } };
    await expect(w.turn()).rejects.toThrow("process died");
    expect((await intentOf(w)).units[runUnitId(w.jobId)]).toMatchObject({ outcome: "accepted", actualUnits: 20 });
    expect((await intentOf(w)).candidateDigest).toBeNull();
    mini.jobs.get(w.jobId)!.updatedAt = new Date(0).toISOString();
    expect((await w.turn()).note).toBe("compiled");
    expect((await sum(w, "incur"))).toBe(20);
    expect(Object.keys((await intentOf(w)).units)).toHaveLength(1);
    expect(mini.jobs.get(w.jobId)!.state).toBe("ready");
    expect(checkLedgerInvariants(await w.snapshot())).toEqual([]);
  });

  it("a crash AFTER the candidate was recorded (before the store moved): the replay finishes the job and charges nothing more", async () => {
    const w = await world();
    vi.stubEnv(FLAG, "enforce");
    runCompile.mockResolvedValue(compiled());
    let calls = 0;
    advance.mockImplementation(async (input: unknown) => { calls += 1; if (calls === 1) throw new Error("process died"); return mini.advance(input as never); });
    // the first store write of the turn is the lease-independent building_world advance; make the FIRST one die only after the ledger finished
    await expect(w.turn()).rejects.toThrow("process died");
    advance.mockImplementation(async (input: unknown) => mini.advance(input as never));
    mini.jobs.get(w.jobId)!.updatedAt = new Date(0).toISOString();
    // the replay recognises the recorded candidate: it opens no unit and closes none (the money is already booked)
    const begun = vi.spyOn(w.ctl, "beginUnit");
    const completed = vi.spyOn(w.ctl, "completeUnit");
    const turn = await w.turn();
    expect(begun).not.toHaveBeenCalled();
    expect(completed).not.toHaveBeenCalled();
    expect(turn.note).toBe("compiled");
    expect(mini.jobs.get(w.jobId)!.state).toBe("ready");
    expect((await sum(w, "incur"))).toBe(20);
    expect((await intentOf(w)).candidateDigest).toBe(MANIFEST);
    expect(checkLedgerInvariants(await w.snapshot())).toEqual([]);
  });

  it("when the ledger already holds the candidate, a replay that compiles to a DIFFERENT digest does not move the job", async () => {
    const w = await world();
    vi.stubEnv(FLAG, "enforce");
    runCompile.mockResolvedValue(compiled());
    await w.turn();
    // simulate: store never reached ready although the ledger finished
    const row = mini.jobs.get(w.jobId)!;
    row.state = "structuring"; row.updatedAt = new Date(0).toISOString(); row.errorCode = null;
    runCompile.mockResolvedValue({ ...compiled(), payload: { ...compiled().payload, manifestDigest: `sha256:${"d".repeat(64)}` } });
    const turn = await w.turn();
    expect(turn.note).not.toBe("compiled");
    expect(mini.jobs.get(w.jobId)!.state).not.toBe("ready");
    expect((await intentOf(w)).candidateDigest).toBe(MANIFEST);
  });

  it("two schedulers firing together: the lease admits one, one unit is opened, one charge", async () => {
    const w = await world();
    vi.stubEnv(FLAG, "enforce");
    runCompile.mockImplementation(async () => { await Promise.resolve(); return compiled(); });
    const row = mini.row(w.jobId);
    const [a, b] = await Promise.all([runCompileJobTurn(structuredClone(row)), runCompileJobTurn(structuredClone(row))]);
    expect([a.note, b.note].sort()).toEqual(["compiled", "skipped"]);
    expect(runCompile).toHaveBeenCalledTimes(1);
    expect((await sum(w, "incur"))).toBe(20);
  });

  it("a redelivered turn for a job that already finished does nothing", async () => {
    const w = await world();
    vi.stubEnv(FLAG, "enforce");
    runCompile.mockResolvedValue(compiled());
    await w.turn();
    const before = JSON.stringify(await w.snapshot());
    const calls = runCompile.mock.calls.length;
    await runCompileJobTurn(mini.row(w.jobId));
    expect(runCompile.mock.calls.length).toBe(calls);
    expect(JSON.stringify(await w.snapshot())).toBe(before);
  });
});

  describe("stress: several jobs, interleaved turns, duplicates, crashes, cancels, revokes and cap exhaustion", () => {
    const ticks = async (n: number) => { for (let i = 0; i < n; i += 1) await Promise.resolve(); };
    const prng = (seed: number) => { let a = seed >>> 0; return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; };
    const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    type Plan = { slow: number; crashOnce: boolean; cancel: boolean; revoke: boolean; duplicate: boolean; lowCap: boolean; crashed?: boolean; cancelled?: boolean };
    const ROUNDS = backend.name.startsWith("SQL") ? 8 : 40;
    const JOBS = 4;

    it(`${ROUNDS} rounds x ${JOBS} jobs: every round ends with all money invariants true, one charge per job, and no job finished without its candidate recorded`, async () => {
      vi.stubEnv(FLAG, "enforce");
      const rand = prng(20261201);
      const pick = (p: number) => rand() < p;
      const problems: string[] = [];
      const endings = new Map<string, number>();
      for (let round = 0; round < ROUNDS; round += 1) {
        mini.jobs.clear(); mini.advances = []; (mini as unknown as { byKey: Map<string, string> }).byKey.clear();
        const authority = new FakeAuthority();
        const clock = { nowMs: 1_000_000 };
        const store = await backend.make();
        const ctl = createJobAuthority({ ledger: store.ledger, store: mini.port(), authority: authority.port(), now: () => clock.nowMs });
        configureCompileRunLedger({ authority: ctl, unitsPerDocument: 10 });
        const plans = new Map<string, Plan>();
        const jobs: string[] = [];
        for (let i = 0; i < JOBS; i += 1) {
          const lowCap = pick(0.2);
          const docs = [uuid(round * 100 + i * 2 + 1), uuid(round * 100 + i * 2 + 2)];
          const quote = lowCap ? 10 : 20;
          const bound = bindApproval({ plan: { planDigest: `sha256:${String(i).repeat(64)}`, quotedUnits: quote, destination: "world:cand-1", workspaceKey: WS, documentIds: docs, state: "AWAITING_APPROVAL" },
            session: { actorUserId: ACTOR, policyEpoch: 7, nowMs: clock.nowMs }, decision: { granted: true, costCapUnits: quote * 2, ttlMs: 600_000 } });
          if (!bound.ok) throw new Error(bound.code);
          const issued = issueApproval(bound.binding);
          await storeApproval(store.ledger, issued.record);
          const created = await ctl.createJobFromApprovedPlan({ principal: ACTOR, clientKey: `client-key-${String(round * 10 + i).padStart(10, "0")}`, approvalToken: issued.token, presented: bound.binding,
            documentIds: docs, acceptedUnits: quote, authorizationRevision: 3, connectorViewerEnabled: false });
          if (created.code !== "OK") throw new Error(`create ${created.code}`);
          jobs.push(created.job_id!);
          plans.set(created.job_id!, { slow: Math.floor(rand() * 12), crashOnce: pick(0.25), cancel: pick(0.2), revoke: pick(0.2), duplicate: pick(0.4), lowCap });
        }
        group.mockImplementation(() => [...mini.jobs.values()].flatMap((j) => j.documentIds).map(ready));
        runCompile.mockReset();
        runCompile.mockImplementation(async (...args) => {
          const jobId = args[3] as string; const docs = args[1] as string[];
          const plan = plans.get(jobId)!;
          await ticks(plan.slow);
          if (plan.crashOnce && !plan.crashed) { plan.crashed = true; throw new Error("process died"); }
          if (plan.cancel && !plan.cancelled) { plan.cancelled = true; await ctl.cancelJob({ principal: ACTOR, jobId }); }
          if (plan.revoke) authority.revokedJobs.add(jobId);
          return compiled(docs as string[]);
        });
        authority.hook = async () => { await ticks(Math.floor(rand() * 8)); };
        const turnOf = async (jobId: string) => { try { return await runCompileJobTurn(mini.row(jobId)); } catch { return null; } };
        const drive = async (jobId: string) => {
          const plan = plans.get(jobId)!;
          await ticks(Math.floor(rand() * 10));
          for (let attempt = 0; attempt < 6; attempt += 1) {
            const state = mini.jobs.get(jobId)!.state;
            if (state === "ready" || state === "failed" || state === "cancelled") break;
            if (plan.duplicate && attempt === 0) await Promise.all([turnOf(jobId), turnOf(jobId)]);
            else await turnOf(jobId);
          }
        };
        await Promise.all(jobs.map(drive));
        for (const jobId of jobs) await ctl.readJobStatus({ principal: ACTOR, jobId }); // whoever reads a stopped job settles it
        const snapshot = await store.snapshot();
        for (const v of checkLedgerInvariants(snapshot)) problems.push(`round ${round}: ${v.invariant} ${v.detail}`);
        for (const jobId of jobs) {
          const intent = Object.values(snapshot.intents).find((i) => i.jobId === jobId)!;
          const entries = snapshot.entries.filter((e) => e.logicalKey === intent.logicalKey);
          const state = mini.jobs.get(jobId)!.state;
          const incurs = entries.filter((e) => e.kind === "incur").length;
          if (incurs > 1) problems.push(`round ${round} ${jobId}: ${incurs} incur entries for one run`);
          if (entries.filter((e) => e.kind === "reserve").length !== 1) problems.push(`round ${round} ${jobId}: reserve entries`);
          if (!["ready", "failed", "cancelled"].includes(state)) problems.push(`round ${round} ${jobId}: stuck in ${state}`);
          if (state === "ready" && (intent.candidateDigest !== MANIFEST || intent.units[runUnitId(jobId)]?.outcome !== "accepted")) problems.push(`round ${round} ${jobId}: ready without an accepted unit and a recorded candidate`);
          if (intent.candidateDigest !== null && state !== "ready") problems.push(`round ${round} ${jobId}: candidate recorded but the job is ${state}`);
          if (state !== "ready" && intent.candidateDigest === null && !intent.settlement) problems.push(`round ${round} ${jobId}: stopped and not settled`);
          if (plans.get(jobId)!.lowCap && state === "ready") problems.push(`round ${round} ${jobId}: a job over its cap was compiled`);
          const ending = `${state}${intent.heldCode ? `:${intent.heldCode}` : ""}`;
          endings.set(ending, (endings.get(ending) ?? 0) + 1);
        }
      }
      console.info(`[stress ${backend.name}] ${ROUNDS * JOBS} jobs, endings: ${JSON.stringify([...endings].sort())}`);
      expect(problems).toEqual([]);
      expect([...endings.keys()].some((k) => k === "ready")).toBe(true);
      expect(endings.size).toBeGreaterThanOrEqual(4); // the interleavings really reached different endings
    }, 240_000);
  });
});
