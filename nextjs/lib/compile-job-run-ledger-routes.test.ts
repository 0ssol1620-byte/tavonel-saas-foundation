import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/*
  W35-08c review: the bypass paths and the production wiring, at the routes.

  With TAVONEL_COMPILE_LEDGER_MODE=enforce the two routes that create or run a compile WITHOUT an approved plan refuse (409,
  stable code, after authentication); the cron route configures the ledger before the batch and a wiring that fails only
  costs the batch its ledger (the worker then compiles nothing). Off (and shadow, for the two bypass routes) the routes are
  what they were.
*/

const FLAG = "TAVONEL_COMPILE_LEDGER_MODE";
const h = vi.hoisted(() => ({
  authorize: vi.fn(), runBatch: vi.fn(), expire: vi.fn(), claim: vi.fn(), importBatch: vi.fn(), workerAuth: vi.fn(), build: vi.fn(), register: vi.fn(),
  runCompile: vi.fn(), enqueueSingle: vi.fn(), enqueueCorpus: vi.fn(), listJobs: vi.fn(), assertIntake: vi.fn(), memberRefusal: vi.fn(),
}));

vi.mock("@/lib/developer-auth", () => ({ authorizeFoundationRequest: h.authorize }));
vi.mock("@/lib/compile-job-worker", () => ({ runCompileJobBatch: h.runBatch, expireBlockedCompileJobs: h.expire, recheckStalledCompileJobs: vi.fn(async () => []) }));
vi.mock("@/lib/job-store", () => ({ claimJob: h.claim }));
vi.mock("@/lib/sync-worker", () => ({ runSourceImportBatch: h.importBatch }));
vi.mock("@/lib/internal-worker-auth", () => ({ isInternalWorkerAuthorized: h.workerAuth }));
vi.mock("@/lib/funnel-events", () => ({ recordServerFunnel: vi.fn() }));
vi.mock("@/lib/compile-job-run-ledger-wiring", () => ({ buildCompileRunLedgerConfig: h.build }));
vi.mock("@/lib/compile-job-ledger-production", () => ({ registerProductionCompileLedger: h.register }));
vi.mock("@/lib/collection-compile-run", () => ({ runCollectionCompile: h.runCompile }));
vi.mock("@/lib/compile-limits", () => ({ COMPILE_MAX_DOCUMENTS: 8, judgeCompileSet: () => ({ ok: true }) }));
vi.mock("@/lib/member-source-scope", () => ({ memberSourcesRefusal: h.memberRefusal }));
vi.mock("@/lib/enterprise-http", () => ({ readBoundedJson: async (request: Request) => { try { return { ok: true, value: await request.json() }; } catch { return { ok: false, code: "INVALID_JSON" }; } } }));
vi.mock("@/lib/immutable-keys", () => ({ DOCUMENT_ID_PATTERN: /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i }));
vi.mock("@/lib/compute-reservation", () => ({ assertFoundationIntakeCompileSet: h.assertIntake }));
vi.mock("@/lib/compile-job-store", () => ({ compileIdempotencyKey: () => "k", enqueueCompileJob: h.enqueueSingle, enqueueCorpusCompile: h.enqueueCorpus, listWorkspaceCompileJobs: h.listJobs }));
vi.mock("@/lib/corpus-batching", () => ({ CORPUS_MAX_DOCUMENTS: 128, judgeCorpusSet: () => ({ ok: true }), needsCorpusCompile: () => false }));
vi.mock("@/lib/connector-source-access", () => ({ checkConnectorSourceAccessForViewer: vi.fn() }));
vi.mock("@/lib/connector-oauth", () => ({ googleDriveViewerLinkEnabled: () => false }));
vi.mock("@/lib/customer-data-admission", () => ({ canAdmitCustomerSource: vi.fn() }));
vi.mock("@/lib/customer-source-scope", () => ({ readCustomerSourceScope: vi.fn() }));
vi.mock("@/lib/self-service-trial", () => ({ checkTrialCompileCapacity: vi.fn() }));

import { GET as cronGet } from "@/app/api/internal/jobs/run/route";
import { POST as syncCompile } from "@/app/api/collections/compile/route";
import { POST as createJob } from "@/app/api/compile-jobs/route";
import { configureCompileRunLedger, compileRunLedgerConfigured } from "./compile-job-run-ledger";

const DOCS = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"];
const principal = { kind: "session", workspaceKey: "pilot-969dc192daa24119", userId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", authorizationRevision: 17, accessSource: "paid" };
const post = (body: unknown) => new Request("https://x.test/api", { method: "POST", headers: { "content-type": "application/json", "content-length": "100" }, body: typeof body === "string" ? body : JSON.stringify(body) });

beforeEach(() => {
  vi.unstubAllEnvs();
  configureCompileRunLedger(null);
  for (const fn of Object.values(h)) fn.mockReset();
  h.authorize.mockResolvedValue({ ok: true, principal });
  h.workerAuth.mockReturnValue(true);
  h.runBatch.mockResolvedValue([]); h.expire.mockResolvedValue({ expired: 0, failed: 0 }); h.claim.mockResolvedValue({ ok: true, value: null });
  h.memberRefusal.mockResolvedValue(null); h.assertIntake.mockResolvedValue({ ok: true });
  h.enqueueSingle.mockResolvedValue({ ok: true, value: { jobId: "cjob-1", state: "preflight", created: true } });
  h.listJobs.mockResolvedValue({ ok: true, value: [] });
});
afterEach(() => { vi.unstubAllEnvs(); configureCompileRunLedger(null); });

describe("POST /api/collections/compile (the synchronous compile has no job, so it has no cap)", () => {
  it("enforce: 409 COMPILE_JOB_REQUIRED after authentication, nothing compiled", async () => {
    vi.stubEnv(FLAG, "enforce");
    const response = await syncCompile(post({ documentIds: DOCS }));
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ code: "COMPILE_JOB_REQUIRED" });
    expect(h.runCompile).not.toHaveBeenCalled();
    expect(h.authorize).toHaveBeenCalledTimes(1);
  });

  it("enforce: an unauthenticated caller still gets the authentication answer, a trial still gets 402 (the gate is after both)", async () => {
    vi.stubEnv(FLAG, "enforce");
    h.authorize.mockResolvedValueOnce({ ok: false, code: "AUTH_REQUIRED", status: 401 });
    expect((await syncCompile(post({ documentIds: DOCS }))).status).toBe(401);
    h.authorize.mockResolvedValueOnce({ ok: true, principal: { ...principal, accessSource: "trial" } });
    expect((await syncCompile(post({ documentIds: DOCS }))).status).toBe(402);
  });

  it("off, shadow and an unset flag: the route is untouched (it goes on to read the body)", async () => {
    for (const value of [undefined, "", "off", "shadow"]) {
      vi.unstubAllEnvs();
      if (value !== undefined) vi.stubEnv(FLAG, value);
      const response = await syncCompile(post("{not json"));
      expect(response.status, String(value)).toBe(400);
      expect(await response.json()).toEqual({ code: "INVALID_JSON" });
    }
  });

  it("an unrecognised value is enforce here too (a typo never opens the bypass)", async () => {
    vi.stubEnv(FLAG, "true");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect((await syncCompile(post({ documentIds: DOCS }))).status).toBe(409);
  });
});

describe("POST /api/compile-jobs (a job created here is unknown to the ledger: no cap, no charge)", () => {
  it("enforce: 409 COMPILE_JOB_APPROVED_PLAN_REQUIRED after authentication, nothing enqueued", async () => {
    vi.stubEnv(FLAG, "enforce");
    const response = await createJob(post({ documentIds: DOCS }));
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ code: "COMPILE_JOB_APPROVED_PLAN_REQUIRED" });
    expect(h.enqueueSingle).not.toHaveBeenCalled();
    expect(h.enqueueCorpus).not.toHaveBeenCalled();
    h.authorize.mockResolvedValueOnce({ ok: false, code: "AUTH_REQUIRED", status: 401 });
    expect((await createJob(post({ documentIds: DOCS }))).status).toBe(401);
  });

  it("off, shadow and an unset flag: the route is untouched (it goes on to read the body)", async () => {
    for (const value of [undefined, "off", "shadow"]) {
      vi.unstubAllEnvs();
      if (value !== undefined) vi.stubEnv(FLAG, value);
      const response = await createJob(post("{not json"));
      expect(response.status, String(value)).toBe(400);
    }
  });
});

describe("GET /api/internal/jobs/run (the cron configures the ledger before the batch)", () => {
  const cron = () => cronGet(new Request("https://x.test/api/internal/jobs/run"));
  const config = { authority: {} as never, unitsPerDocument: 10 };

  it("off: the wiring is not even loaded, and the batch runs", async () => {
    expect((await cron()).status).toBe(200);
    expect(h.build).not.toHaveBeenCalled();
    expect(h.runBatch).toHaveBeenCalledTimes(1);
    expect(compileRunLedgerConfigured()).toBe(false);
  });

  it("enforce and shadow: the config is built and configured BEFORE the batch, once per cold start", async () => {
    for (const value of ["enforce", "shadow"]) {
      configureCompileRunLedger(null);
      h.build.mockReset().mockResolvedValue(config);
      h.runBatch.mockReset().mockImplementation(async () => { expect(compileRunLedgerConfigured()).toBe(true); return []; });
      vi.stubEnv(FLAG, value);
      expect((await cron()).status, value).toBe(200);
      expect((await cron()).status, value).toBe(200);
      expect(h.build, value).toHaveBeenCalledTimes(1);
      expect(h.runBatch, value).toHaveBeenCalledTimes(2);
    }
  });

  it("W35-08d: the production ledger and the policy-epoch reader are registered BEFORE the config is built, in enforce and in shadow, and never when the mode is off", async () => {
    const order: string[] = [];
    for (const value of [undefined, "off", "shadow", "enforce"]) {
      configureCompileRunLedger(null); order.length = 0;
      h.register.mockReset().mockImplementation(() => { order.push("register"); });
      h.build.mockReset().mockImplementation(async () => { order.push("build"); return config; });
      vi.unstubAllEnvs(); if (value !== undefined) vi.stubEnv(FLAG, value);
      expect((await cron()).status, String(value)).toBe(200);
      if (value === undefined || value === "off") { expect(order, String(value)).toEqual([]); expect(h.register).not.toHaveBeenCalled(); }
      else expect(order, String(value)).toEqual(["register", "build"]);
    }
  });

  it("W35-08d: a registration that throws is logged as a wiring failure, nothing is built, and the batch runs unconfigured (the worker compiles nothing)", async () => {
    vi.stubEnv(FLAG, "enforce");
    h.register.mockImplementation(() => { throw new Error("SQL_LEDGER_NOT_CONFIGURED: NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required"); });
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect((await cron()).status).toBe(200);
    expect(h.build).not.toHaveBeenCalled();
    expect(h.runBatch).toHaveBeenCalledTimes(1);
    expect(compileRunLedgerConfigured()).toBe(false);
    expect(errors.mock.calls.map((call) => String(call[0])).some((text) => text.includes("compile_ledger_wiring_failed") && text.includes("SQL_LEDGER_NOT_CONFIGURED"))).toBe(true);
    errors.mockRestore();
  });

  it("a wiring that fails (the production dependencies are missing) is logged and the batch still runs unconfigured: the worker compiles nothing", async () => {
    vi.stubEnv(FLAG, "enforce");
    h.build.mockRejectedValue(new Error("COMPILE_LEDGER_WIRING_INCOMPLETE: ledger"));
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect((await cron()).status).toBe(200);
    expect(h.runBatch).toHaveBeenCalledTimes(1);
    expect(compileRunLedgerConfigured()).toBe(false);
    const line = errors.mock.calls.map((call) => String(call[0])).find((text) => text.includes("compile_ledger_wiring_failed"));
    expect(JSON.parse(line!)).toMatchObject({ event: "compile_ledger_wiring_failed", message: "COMPILE_LEDGER_WIRING_INCOMPLETE: ledger" });
    errors.mockRestore();
  });
});
