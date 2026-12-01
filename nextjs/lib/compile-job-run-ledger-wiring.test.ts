import { beforeEach, describe, expect, it, vi } from "vitest";
import { bindApproval, issueApproval } from "./compile-job-approval";
import { createMemoryLedger, storeApproval } from "./compile-job-v35";
import { checkLedgerInvariants } from "./compile-job-v35-invariants";

const authorize = vi.hoisted(() => vi.fn());
vi.mock("./compile-job-authority", () => ({ authorizeCompileJobSourceAccess: authorize }));

import {
  COMPILE_UNITS_PER_DOCUMENT, CompileLedgerWiringError, assembleCompileRunLedger, buildCompileRunLedgerConfig, provideCompileLedgerDeps, sourceAccessFromDatabase,
} from "./compile-job-run-ledger-wiring";

const ACTOR = "11111111-1111-4111-8111-111111111111";
const DOCS = ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"];
const JOB = "cjob-00000000000000000000000000000001";
beforeEach(() => authorize.mockReset());

describe("the unit the worker charges per document is the unit the quote uses", () => {
  it("is 10 credits per document (W35-03b WORKFLOW_UNITS_PER_DOCUMENT); a change must be a decision", () => {
    expect(COMPILE_UNITS_PER_DOCUMENT).toBe(10);
  });
});

describe("the permission check, as the authority port answers it", () => {
  const ask = (jobId: string | null = JOB, phase: "before_core" | "after_core" | "before_persist" | "before_source_read" = "before_core") =>
    sourceAccessFromDatabase({ phase, jobId, workspaceKey: "pilot-alpha", actor: ACTOR, documentIds: DOCS });

  it("yes is allow, an explicit no is deny, and anything else (the database down, a malformed answer) is unavailable, never allow", async () => {
    authorize.mockResolvedValueOnce({ ok: true });
    expect(await ask()).toBe("allow");
    authorize.mockResolvedValueOnce({ ok: false, code: "COMPILE_JOB_AUTHORITY_DENIED" });
    expect(await ask()).toBe("deny");
    authorize.mockResolvedValueOnce({ ok: false, code: "COMPILE_JOB_AUTHORITY_UNAVAILABLE" });
    expect(await ask()).toBe("unavailable");
  });

  it("passes the job, the scope and the phase to the database check unchanged, and asks nothing before a job exists", async () => {
    authorize.mockResolvedValue({ ok: true });
    await ask(JOB, "after_core");
    expect(authorize).toHaveBeenCalledWith({ jobId: JOB, workspaceKey: "pilot-alpha", documentIds: DOCS, phase: "after_core" });
    authorize.mockClear();
    expect(await ask(null, "before_source_read")).toBe("unavailable");
    expect(authorize).not.toHaveBeenCalled();
  });
});

describe("assembleCompileRunLedger: a ledger, a policy-epoch reader and a store become the worker's config", () => {
  it("runs a whole job through the assembled authority: begin, charge once, candidate, settle, invariants", async () => {
    const ledger = createMemoryLedger();
    const jobs = new Map<string, { state: string; errorCode: string | null }>();
    const store = {
      enqueue: async (input: { workspaceKey: string; documentIds: readonly string[] }) => { jobs.set(JOB, { state: "preflight", errorCode: null }); return { ok: true as const, value: { jobId: JOB, state: "preflight" as const, created: true, workspaceKey: input.workspaceKey } }; },
      read: async (workspaceKey: string, jobId: string) => { const row = jobs.get(jobId); return row ? { ok: true as const, value: { jobId, workspaceKey, documentIds: DOCS, state: row.state, errorCode: row.errorCode } } : { ok: false as const, code: "COMPILE_JOB_NOT_FOUND" as const }; },
      advance: async (input: { jobId: string; state: string; errorCode?: string | null }) => { jobs.set(input.jobId, { state: input.state, errorCode: input.errorCode ?? null }); return { ok: true as const, value: { state: input.state, changed: true } }; },
    };
    authorize.mockResolvedValue({ ok: true });
    const config = assembleCompileRunLedger({ ledger, store: store as never, policyEpoch: async () => 7, sourceAccess: async () => "allow", now: () => 1_000_000 });
    expect(config.unitsPerDocument).toBe(10);
    const bound = bindApproval({ plan: { planDigest: `sha256:${"a".repeat(64)}`, quotedUnits: 20, destination: "world:cand-1", workspaceKey: "pilot-alpha", documentIds: DOCS, state: "AWAITING_APPROVAL" },
      session: { actorUserId: ACTOR, policyEpoch: 7, nowMs: 1_000_000 }, decision: { granted: true, costCapUnits: 40, ttlMs: 600_000 } });
    if (!bound.ok) throw new Error(bound.code);
    const issued = issueApproval(bound.binding);
    await storeApproval(ledger, issued.record);
    // the config carries the full job authority: a creation through it, then the worker's four calls
    const full = config.authority as unknown as { createJobFromApprovedPlan(request: unknown): Promise<{ code: string; job_id: string | null }> };
    const created = await full.createJobFromApprovedPlan({ principal: ACTOR, clientKey: "client-key-0000000001", approvalToken: issued.token, presented: bound.binding,
      documentIds: DOCS, acceptedUnits: 20, authorizationRevision: 3, connectorViewerEnabled: false });
    expect(created.code).toBe("OK");
    expect(await config.authority.jobPhase(created.job_id!)).toEqual({ phase: "open", candidateDigest: null });
    expect(await config.authority.beginUnit({ jobId: created.job_id!, unitId: "run-1", maxUnits: 20 })).toEqual({ proceed: true, code: "OK" });
    expect(await config.authority.completeUnit({ jobId: created.job_id!, unitId: "run-1", actualUnits: 20 })).toEqual({ accepted: true, code: "OK" });
    expect(await config.authority.recordCandidate({ jobId: created.job_id!, candidateDigest: `sha256:${"c".repeat(64)}` })).toEqual({ ok: true, code: "OK" });
    expect(Object.values(ledger.snapshot().intents)[0]).toMatchObject({ settlement: { acceptedUnits: 20, incurredUnits: 20, releasedUnits: 0 } });
    expect(checkLedgerInvariants(ledger.snapshot())).toEqual([]);
  });

  it("uses the unit per document it is given (a mismatch with the quote is the operator's decision, not a default)", () => {
    expect(assembleCompileRunLedger({ ledger: createMemoryLedger(), policyEpoch: async () => 1, unitsPerDocument: 7 }).unitsPerDocument).toBe(7);
  });
});

describe("buildCompileRunLedgerConfig with a registered loader: memoised per cold start, a failed build is retried", () => {
  it("builds once and remembers the config; a loader that fails is not remembered, the next call asks again", async () => {
    let calls = 0;
    provideCompileLedgerDeps(async () => { calls += 1; if (calls === 1) throw new Error("policy store down"); return { ledger: createMemoryLedger(), policyEpoch: async () => 3 }; });
    await expect(buildCompileRunLedgerConfig()).rejects.toThrow("policy store down");
    const first = await buildCompileRunLedgerConfig();
    const second = await buildCompileRunLedgerConfig();
    expect(second).toBe(first);
    expect(calls).toBe(2);
    provideCompileLedgerDeps(null);
    await expect(buildCompileRunLedgerConfig()).rejects.toBeInstanceOf(CompileLedgerWiringError);
  });
});

describe("buildCompileRunLedgerConfig: the production dependencies are not in this tree, so it says exactly what is missing", () => {
  it("given its dependencies it assembles; without them it throws CompileLedgerWiringError naming the SQL ledger and the policy-epoch reader, and a failure is not remembered", async () => {
    const config = await buildCompileRunLedgerConfig({ ledger: createMemoryLedger(), policyEpoch: async () => 1 });
    expect(config.unitsPerDocument).toBe(10);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const failure = await buildCompileRunLedgerConfig().then(() => null, (error: unknown) => error);
      expect(failure).toBeInstanceOf(CompileLedgerWiringError);
      expect((failure as CompileLedgerWiringError).missing.join(" ")).toMatch(/createSqlLedger/);
      expect((failure as CompileLedgerWiringError).missing.join(" ")).toMatch(/policy epoch/);
      expect((failure as Error).message).toMatch(/^COMPILE_LEDGER_WIRING_INCOMPLETE/);
    }
  });
});
