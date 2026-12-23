/* eslint-disable @typescript-eslint/no-explicit-any -- test code reads untyped JSON */
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { COMPILE_STATES, type CompileJob, type CompileJobResult, type CompileState, compileApprovedPlanIdempotencyKey, compileIdempotencyKey } from "./compile-job-store";
import type { JobStorePort } from "./compile-job-v35";
import { checkLedgerInvariants } from "./compile-job-v35-invariants";
import { auditLedger } from "./compile-job-ledger-sql-audit";
import { doc, prng, sqlSnapshot } from "./compile-job-ledger-sql-testkit";
import { addMember, addWorkspace, bumpPolicyEpoch, epochRow, newUser } from "./workspace-policy-epoch-testkit";
import { FAKE_ORIGIN, FAKE_SERVICE_KEY, PYTHON, SDK_SCRIPT, SdkSession, fakeSupabase, pgliteBackend, realPgBackend, startHttpServer, type Backend } from "./workflow-mcp-assembled-testkit";
import { everySource } from "./workflow-mcp-durable-testkit";
import { setWorkflowMcpRuntimeForTests } from "./workflow-mcp-testkit";
import { buildWorkflowMcpRuntime, workflowSealingKey } from "./workflow-mcp-runtime";
import { createPostgrestRpc } from "./workflow-mcp-durable";
import { createDefaultPolicyEpochReader } from "./compile-job-ledger-production";
import { readSupabaseAdminConfig, supabaseAdminRequest } from "./supabase-admin";
import { WORKFLOW_SCOPES } from "./workflow-mcp";
import type { WorkflowJobPort } from "./workflow-mcp-jobs";
import type { runCollectionCompile } from "./collection-compile-run";
import * as mcpRoute from "@/app/api/mcp-workflow/route";
import * as metadataRoute from "@/app/api/mcp-workflow/metadata/route";
import * as registerRoute from "@/app/api/mcp-workflow/oauth/register/route";
import * as authorizeRoute from "@/app/api/mcp-workflow/oauth/authorize/route";
import * as tokenRoute from "@/app/api/mcp-workflow/oauth/token/route";
import * as asMetadataRoute from "@/app/.well-known/oauth-authorization-server/api/mcp-workflow/route";
import * as prMetadataRoute from "@/app/.well-known/oauth-protected-resource/api/mcp-workflow/route";
import * as approvalRoute from "@/app/api/approvals/workflow/route";

/*
  W35-08e: a job CREATED BY THE WORKFLOW MCP, end to end, through the REAL HTTP transport, with TAVONEL_COMPILE_LEDGER_MODE=enforce.

    official MCP SDK client (Python, Streamable HTTP)  --http-->  /api/mcp-workflow (+ the OAuth issuer, + the trusted approval route)
      -> the Workflow-MCP runtime graph (the production one: buildWorkflowMcpRuntime over createPostgrestRpc over supabaseAdminRequest, the W35-08d
         policy-epoch reader, the SQL ledger)
      -> reserve  -> [the trusted approval, simulated through the approval route with the signed-in person's session]  -> request_compile
      -> the REAL compile worker (cron route registers the production ledger; runCompileJobTurn)  ->  beginUnit  ->  compile  ->  completeUnit  ->  settle

  What is real: the HTTP sockets, the MCP SDK client, the OAuth/PKCE exchange, the approval route's origin/CSRF/session checks, the approval service, the
  SQL ledger functions and the policy-epoch functions (on PGlite and on a throwaway PostgreSQL 17), the membership triggers that bump the epoch, the worker.
  What is stood in: the signed-in session / membership directory (read from the same database rows), the compile job store (MiniStore), the source catalog,
  the compile itself, the deployed per-job source permission check, and the rate limiter (permissive: the limits are not under test). PostgREST is a fake
  `fetch` that runs the migration functions as service_role and refuses every other URL.
*/

vi.setConfig({ testTimeout: 600_000, hookTimeout: 300_000 });

const realFetch = globalThis.fetch;
const FLAG = "TAVONEL_COMPILE_LEDGER_MODE";
const SIGNING_ROOT = "e2e-test-root-0123456789abcdef0123456789abcdef-not-a-secret";
const WORKSPACES = ["pilot-e2eaa", "pilot-e2ebb", "pilot-e2ecc"];
const REDIRECT = "http://127.0.0.1:8765/cb";
const MANIFEST = (i: number) => `sha256:${createHash("sha256").update(`manifest-${i}`).digest("hex")}`;
const UNITS_PER_DOCUMENT = 10; // = the quote's unit (R6): quote 10 per document, the worker charges 10 per document read

/* ------------------------------------------------------------------ the compile store and the compile (the 08d e2e's pattern) */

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
}

const mini = new MiniStore();
const h = vi.hoisted(() => ({ runCompile: vi.fn(), group: vi.fn(), authorize: vi.fn(), readOpen: vi.fn(), workerAuth: vi.fn(), claimJob: vi.fn(), importBatch: vi.fn(), funnel: vi.fn() }));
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
const { compileRunLedgerConfigured, configureCompileRunLedger } = await import("./compile-job-run-ledger");
const { GET: cronGet } = await import("@/app/api/internal/jobs/run/route");

const ready = (id: string) => ({ documentId: id, versionKey: "a".repeat(32), sanitizedKey: `k/${id}/s.pdf`, sanitizedSize: 10, ocrJsonKey: `k/${id}/ocr.json`, ocrJsonSize: 10,
  hasOcrJson: true, cdrReceiptKey: null, ocrReviewKey: null, processingState: "ocr_ready" });
const compiled = (documents: string[], digest: string) => ({ ok: true, status: 200,
  payload: { collectionId: `collection-${"b".repeat(32)}`, manifestDigest: digest, lifecycle: "candidate", sourceDocuments: documents.map((documentId) => ({ documentId, pageCount: 3 })) } });

/* ------------------------------------------------------------------------------------------------------------------------------- the suite */

const REAL = process.env.V35_LOCAL_PG_URL;
const BACKENDS: Array<() => Backend> = [() => pgliteBackend(), ...(REAL ? [() => realPgBackend(REAL)] : [])];
const LIFECYCLES = Number(process.env.V35_E2E_MCP_LIFECYCLES ?? 24);
const SDK_AVAILABLE = existsSync(PYTHON) && existsSync(SDK_SCRIPT);

for (const make of BACKENDS) describe.skipIf(!SDK_AVAILABLE)(`Workflow MCP -> approval -> job -> worker, enforce, real HTTP + official SDK, on ${make().name}`, () => {
  const backend = make();
  const supabase = fakeSupabase(() => backend);
  let http: Awaited<ReturnType<typeof startHttpServer>>;
  let log: ReturnType<typeof vi.spyOn>;
  let errors: ReturnType<typeof vi.spyOn>;
  const owners = new Map<string, string>();
  const members = new Map<string, string>();
  const sources = { state: null as null | "deny" | "unavailable" };
  const sessions = new Set<SdkSession>();

  /** The stand-in for the signed-in person: Authorization `Bearer e2e-session-<workspace>` is that workspace's owner, read from the SAME database rows. */
  const SESSION = /^Bearer e2e-session-(pilot-e2e[a-z]{2})$/;
  // The per-member authorization_revision column belongs to a later migration (20260920120000) that this path does not need; the stand-in keeps the member's
  // revision in its own counter (7 to start): a number space of its own that is NOT the workspace epoch.
  const revisions = new Map<string, number>(WORKSPACES.map((ws) => [ws, 7]));
  const memberRow = async (ws: string, user: string) => {
    const row = (await backend.admin.query<{ role: string; state: string }>("select role, state from public.foundation_workspace_members where workspace_key = $1 and user_id = $2", [ws, user])).rows[0];
    return row ? { ...row, authorization_revision: revisions.get(ws)! } : null;
  };

  beforeAll(async () => {
    log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    errors = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { if (process.env.V35_E2E_DEBUG) process.stderr.write(`console.error: ${args.map(String).join(" ")}
`); });
    await backend.setup();
    for (const ws of WORKSPACES) {
      const owner = await addWorkspace(backend.admin, ws);
      await addMember(backend.admin, ws, owner, "owner");
      owners.set(ws, owner);
      const user = await newUser(backend.admin);
      await addMember(backend.admin, ws, user, "member");
      members.set(ws, user);
    }
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", FAKE_ORIGIN);
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", FAKE_SERVICE_KEY);
    vi.stubEnv("TAVONEL_WORKFLOW_MCP_ENABLED", "true");
    vi.stubEnv("TAVONEL_WORKFLOW_MCP_COHORT", WORKSPACES.join(","));
    vi.stubEnv(FLAG, "enforce");
    vi.stubGlobal("fetch", supabase.fetch);

    const config = readSupabaseAdminConfig();
    expect(config, "the production config reader sees the stubbed Supabase environment").not.toBeNull();
    const jobsPort: WorkflowJobPort = {
      async checkSources() { return sources.state === "deny" ? { ok: false, code: "CUSTOMER_DATA_NOT_ENABLED_FOR_WORKSPACE", retryable: false } : sources.state === "unavailable" ? { ok: false, code: "CONNECTOR_SOURCE_ACCESS_UNAVAILABLE", retryable: true } : { ok: true }; },
      async enqueue() { throw new Error("the durable path creates jobs through the job authority"); },
      async read(p, jobId) {
        const job = mini.jobs.get(jobId);
        if (!job || job.workspaceKey !== p.workspaceKey) return { ok: false, code: "COMPILE_JOB_NOT_FOUND", retryable: false };
        return { ok: true, job: { jobId, createdByUserId: job.createdByUserId, state: job.state, documentsTotal: job.documentsTotal, documentsReady: job.documentsReady, blocked: [], errorCode: job.errorCode, updatedAt: job.updatedAt } };
      },
      async events() { return { ok: true, events: [] }; },
      async cancel() { throw new Error("the durable path cancels through the job authority"); },
    };
    const root = Buffer.from(SIGNING_ROOT);
    setWorkflowMcpRuntimeForTests(buildWorkflowMcpRuntime({
      key: workflowSealingKey(root),
      // exactly production's adapter: createPostgrestRpc over supabaseAdminRequest (-> the fake fetch)
      rpc: createPostgrestRpc(async (path, init) => { try { return await supabaseAdminRequest(config!, path, init); } catch { return null; } }),
      now: () => Date.now(), env: { TAVONEL_WORKFLOW_MCP_COHORT: WORKSPACES.join(",") },
      identity: {
        session: async (request: Request) => {
          const match = SESSION.exec(request.headers.get("authorization") ?? "");
          if (!match) return { ok: false, code: "AUTH_REQUIRED", status: 401 };
          const ws = match[1]!;
          const member = await memberRow(ws, owners.get(ws)!);
          if (!member || member.state !== "active") return { ok: false, code: "AUTH_REQUIRED", status: 401 };
          return { ok: true, principal: { userId: owners.get(ws)!, workspaceKey: ws, workspaceRole: member.role, authorizationRevision: Number(member.authorization_revision), accessSource: "paid" } };
        },
        product: async () => ({ ok: true, source: "paid" }),
        directory: { current: async (ws: string, user: string) => {
          const member = await memberRow(ws, user);
          return member ? { ok: true, active: member.state === "active", role: member.role as "owner", authorizationRevision: Number(member.authorization_revision) } : { ok: true, active: false, role: "member", authorizationRevision: -1 };
        } },
      },
      jobs: jobsPort, store: mini.port(), connectorViewerEnabled: () => false, sources: everySource,
      // the W35-08d reader, built exactly as production builds it (no cache)
      policyEpoch: createDefaultPolicyEpochReader({ cacheMs: 0 }),
      limiter: { consume: async () => ({ allowed: true, retryAfterSeconds: 0 }) as never },
    }));
    http = await startHttpServer({
      "/api/mcp-workflow": mcpRoute, "/api/mcp-workflow/metadata": metadataRoute, "/api/mcp-workflow/oauth/register": registerRoute, "/api/mcp-workflow/oauth/authorize": authorizeRoute,
      "/api/mcp-workflow/oauth/token": tokenRoute, "/.well-known/oauth-authorization-server/api/mcp-workflow": asMetadataRoute, "/.well-known/oauth-protected-resource/api/mcp-workflow": prMetadataRoute,
      "/api/approvals/workflow": approvalRoute,
    });
    mini.reset();
    configureCompileRunLedger(null); // the second backend starts as a cold start too
    h.workerAuth.mockReturnValue(true); h.claimJob.mockResolvedValue({ ok: true, value: null }); h.readOpen.mockResolvedValue({ ok: true, value: [] });
  });
  afterAll(async () => {
    for (const s of sessions) await s.close();
    await http?.close();
    setWorkflowMcpRuntimeForTests(null);
    log.mockRestore(); errors.mockRestore();
    vi.unstubAllGlobals(); vi.unstubAllEnvs();
    configureCompileRunLedger(null);
    await backend.teardown();
  });

  /* ---------------------------------------------------------------- the client side: connect, plan, approve, request */

  const url = (path: string) => `${http.origin}${path}`;
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    realFetch(url(path), { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json", ...headers } });
  const resource = () => url("/api/mcp-workflow");

  /** discovery -> DCR -> consent (approve, effect scope ticked) -> PKCE token -> the official SDK client's initialize handshake. */
  async function connect(ws: string): Promise<{ sdk: SdkSession; token: string }> {
    const prm = await (await realFetch(url("/.well-known/oauth-protected-resource/api/mcp-workflow"))).json() as any;
    expect(prm.resource).toBe(resource());
    const asm = await (await realFetch(url("/.well-known/oauth-authorization-server/api/mcp-workflow"))).json() as any;
    expect(asm.code_challenge_methods_supported).toEqual(["S256"]);
    expect(JSON.stringify(asm)).not.toContain("refresh_token");
    const registered = await post("/api/mcp-workflow/oauth/register", { client_name: "e2e host", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" });
    expect(registered.status).toBe(201);
    const { client_id } = await registered.json() as { client_id: string };
    const verifier = randomBytes(48).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const params = { response_type: "code", client_id, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "S256", state: "st-e2e", scope: WORKFLOW_SCOPES.join(" "), resource: resource() };
    const consent = await post("/api/mcp-workflow/oauth/authorize", { decision: "approve", request: params, allowRequest: true }, { authorization: `Bearer e2e-session-${ws}` });
    expect(consent.status, await consent.clone().text()).toBe(200);
    const code = new URL(((await consent.json()) as any).redirectTo).searchParams.get("code");
    expect(code).toBeTruthy();
    const exchanged = await realFetch(url("/api/mcp-workflow/oauth/token"), {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", client_id, code: code!, redirect_uri: REDIRECT, code_verifier: verifier, resource: resource() }).toString(),
    });
    expect(exchanged.status).toBe(200);
    const token = ((await exchanged.json()) as any).access_token as string;
    const sdk = new SdkSession(resource(), token);
    sessions.add(sdk);
    const ready = await sdk.ready;
    expect(ready, JSON.stringify(ready)).toMatchObject({ ready: true, server: "tavonel-workflow" });
    return { sdk, token };
  }
  /** The one-time start-up registration the cron route performs on its first tick (production does it there); a scenario run alone does it too. */
  async function ensureWorker() {
    if (compileRunLedgerConfigured()) return;
    expect((await cronGet(new Request("https://x.test/api/internal/jobs/run"))).status).toBe(200);
    expect(compileRunLedgerConfigured()).toBe(true);
  }
  const clients = new Map<string, SdkSession>();
  async function clientFor(ws: string): Promise<SdkSession> {
    const found = clients.get(ws);
    if (found) return found;
    const { sdk } = await connect(ws);
    clients.set(ws, sdk);
    return sdk;
  }

  /** The trusted approval route, called as the first-party page does: same Origin, the person's own session, JSON. */
  const approvalApi = async (ws: string, body: Record<string, unknown>) => {
    const response = await post("/api/approvals/workflow", body, { origin: http.origin, "sec-fetch-site": "same-origin", authorization: `Bearer e2e-session-${ws}` });
    return { status: response.status, headers: response.headers, body: await response.json() as any };
  };

  const docsOf = (i: number, n: number) => Array.from({ length: n }, (_, k) => doc(200_000 + i * 10 + k));
  async function plan(sdk: SdkSession, docs: string[], purpose: string) {
    const planned = await sdk.call("plan_knowledge_setup", { purpose, mode: "hosted", scope_handles: docs });
    expect(planned, JSON.stringify(planned)).toMatchObject({ state: "draft" });
    return { planId: planned.data.plan_id as string, planDigest: planned.data.plan_digest as string };
  }
  async function describe(ws: string, planId: string) {
    const out = await approvalApi(ws, { action: "describe", planId });
    return out;
  }
  async function approve(ws: string, planId: string, view: any, cap?: number) {
    return approvalApi(ws, { action: "approve", planId, costCapUnits: cap ?? view.quote.units, ttlSeconds: 900, csrf: view.csrf });
  }
  const requestCompile = (sdk: SdkSession, g: { planDigest: string; quoteId: string; receipt: string }, key: string) =>
    sdk.call("request_compile", { plan_digest: g.planDigest, quote_id: g.quoteId, approval_receipt_id: g.receipt, idempotency_key: key });

  /** plan -> trusted approval -> request_compile, all the way to a job (or the refusal). */
  async function createJob(ws: string, i: number, n: number) {
    await ensureWorker();
    const sdk = await clientFor(ws);
    const docs = docsOf(i, n);
    h.group.mockReturnValue(docs.map(ready));
    const planned = await plan(sdk, docs, `Support wiki purpose number ${i}`);
    const page = await describe(ws, planned.planId);
    expect(page.status, JSON.stringify(page.body)).toBe(200);
    const view = page.body.view;
    const approved = await approve(ws, planned.planId, view);
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    const granted = { planDigest: planned.planDigest, quoteId: approved.body.quoteId as string, receipt: approved.body.approvalReceiptId as string };
    const created = await requestCompile(sdk, granted, `idem-key-${String(i).padStart(6, "0")}`);
    return { sdk, ws, i, n, docs, planned, view, approved, granted, created, jobId: created.job_id as string | undefined, digest: MANIFEST(i) };
  }
  type Made = Awaited<ReturnType<typeof createJob>>;
  const turn = (job: Made) => runCompileJobTurn(mini.row(job.jobId!));
  const compileOk = (job: Made, docs = job.docs) => h.runCompile.mockImplementation(async () => compiled(docs, job.digest));
  const intentOf = async (jobId: string) => (await backend.admin.query<any>("select logical_key, units, settlement, held_code, fail_code, cancel_requested, candidate_digest, step, accepted_units, binding from public.foundation_job_intents where job_id = $1", [jobId])).rows[0] ?? null;
  const entriesOf = async (logicalKey: string): Promise<Record<string, number>> => Object.fromEntries((await backend.admin.query<{ kind: string; n: number }>("select kind, sum(units)::bigint as n from public.foundation_job_ledger_entries where logical_key = $1 group by kind", [logicalKey])).rows.map((r) => [r.kind, Number(r.n)]));
  const memberBump = (ws: string) => backend.admin.query("update public.foundation_workspace_members set role = case when role = 'admin' then 'member' else 'admin' end where workspace_key = $1 and user_id = $2", [ws, members.get(ws)!]);
  const currentEpoch = async (ws: string) => (await epochRow(backend.admin, ws))!.epoch;
  const reset = () => { if (process.env.V35_E2E_DEBUG && supabase.state.failures.length) process.stderr.write(`DB failures: ${JSON.stringify(supabase.state.failures.slice(-5))}
`); supabase.state.failures.length = 0; h.runCompile.mockReset(); h.authorize.mockReset().mockResolvedValue({ ok: true }); supabase.state.epochDown = false; supabase.state.ledgerDown = false; supabase.state.onEpochRead = undefined; sources.state = null; vi.stubEnv(FLAG, "enforce"); };
  let counter = 0;
  const next = () => (counter += 1);
  /** Every unit the ledger is expected to have charged so far, summed by the scenarios themselves (not read back from the ledger). */
  let expectedIncur = 0;

  /* ------------------------------------------------------------------------------------------------------------------------ the scenarios */

  it("connects over real HTTP: discovery, registration, consent, PKCE token, the official SDK's initialize and tools/list; the cron route registers the production ledger", async () => {
    reset();
    const sdk = await clientFor(WORKSPACES[0]!);
    const tools = await sdk.listTools();
    expect(tools).toEqual(expect.arrayContaining(["plan_knowledge_setup", "request_compile", "get_job_status", "request_cancel"]));
    expect(tools.some((t) => /approv/i.test(t)), `no tool can approve: ${tools.join(",")}`).toBe(false);
    expect(compileRunLedgerConfigured()).toBe(false);
    expect((await cronGet(new Request("https://x.test/api/internal/jobs/run"))).status).toBe(200); // the one-time start-up registration, as in production
    expect(compileRunLedgerConfigured()).toBe(true);
  });

  it("an approved job runs: the approval is bound to the WORKSPACE epoch, quote 10/doc, unit begin -> complete -> settle charges exactly the quote", async () => {
    reset();
    const ws = WORKSPACES[0]!;
    const job = await createJob(ws, next(), 2);
    const epoch = await currentEpoch(ws);
    const member = await memberRow(ws, owners.get(ws)!);
    expect(Number(member!.authorization_revision), "the member's revision is a different number space").not.toBe(epoch);
    expect(job.view.policyEpoch, "the page shows the workspace epoch").toBe(epoch);
    expect(job.view.quote.units).toBe(2 * UNITS_PER_DOCUMENT);
    expect(job.created, JSON.stringify(job.created)).toMatchObject({ state: "accepted", code: "COMPILE_ACCEPTED" });
    const intent = await intentOf(job.jobId!);
    expect(intent.binding.policyEpoch, "the stored approval is bound to the workspace epoch").toBe(epoch);
    expect(intent.accepted_units).toBe(20);
    compileOk(job);
    expect((await turn(job)).note).toBe("compiled");
    const after = await intentOf(job.jobId!);
    expect(after.held_code).toBeNull();
    expect(Object.values(after.units as Record<string, any>).map((u) => u.outcome)).toEqual(["accepted"]);
    expect(await entriesOf(after.logical_key)).toMatchObject({ reserve: 20, incur: 20 });
    expect(after.settlement).toMatchObject({ acceptedUnits: 20, incurredUnits: 20, releasedUnits: 0, overageUnits: 0 });
    const status = await job.sdk.call("get_job_status", { job_id: job.jobId });
    expect(status, JSON.stringify(status)).toMatchObject({ state: "ok", data: { charge: { settlement: "settled", incurred_units: 20, released_units: 0 } } });
    expectedIncur += 20;
  });

  it("the epoch moves between approval and the first unit (a member change, by the trigger): held POLICY_EPOCH_CHANGED, nothing compiled, nothing charged", async () => {
    reset();
    const ws = WORKSPACES[1]!;
    const job = await createJob(ws, next(), 2);
    expect(job.created).toMatchObject({ state: "accepted" });
    const before = await currentEpoch(ws);
    await memberBump(ws);
    expect(await currentEpoch(ws)).toBe(before + 1);
    compileOk(job);
    await turn(job);
    expect(h.runCompile).not.toHaveBeenCalled();
    const intent = await intentOf(job.jobId!);
    expect(intent.held_code).toBe("POLICY_EPOCH_CHANGED");
    expect(await entriesOf(intent.logical_key)).toMatchObject({ reserve: 20 });
    expect((await entriesOf(intent.logical_key)).incur ?? 0).toBe(0);
    expect(intent.settlement).toMatchObject({ incurredUnits: 0, releasedUnits: 20 });
    expect(mini.jobs.get(job.jobId!)!.state).toBe("failed");
  });

  it("the epoch moves between approval and request_compile (the bump function): refused POLICY_EPOCH_CHANGED over MCP, no job, no reservation", async () => {
    reset();
    const ws = WORKSPACES[2]!;
    const sdk = await clientFor(ws);
    const docs = docsOf(next(), 2); h.group.mockReturnValue(docs.map(ready));
    const planned = await plan(sdk, docs, "Epoch moves before the request");
    const page = await describe(ws, planned.planId);
    const approved = await approve(ws, planned.planId, page.body.view);
    expect(approved.status).toBe(200);
    const jobsBefore = mini.jobs.size;
    await bumpPolicyEpoch(backend.admin, ws, "e2e_policy_changed");
    const refused = await requestCompile(sdk, { planDigest: planned.planDigest, quoteId: approved.body.quoteId, receipt: approved.body.approvalReceiptId }, "idem-key-bump-001");
    expect(refused, JSON.stringify(refused)).toMatchObject({ state: "refused", code: "POLICY_EPOCH_CHANGED" });
    expect(mini.jobs.size).toBe(jobsBefore);
  });

  it("RACE: the epoch changes between the page render and the bind: the approval route answers 409 POLICY_EPOCH_CHANGED, nothing is stored; a fresh page binds the new epoch and the job runs", async () => {
    reset();
    const ws = WORKSPACES[0]!;
    const sdk = await clientFor(ws);
    const i = next(); const docs = docsOf(i, 2); h.group.mockReturnValue(docs.map(ready));
    const planned = await plan(sdk, docs, "Race between page and bind");
    const page = await describe(ws, planned.planId);
    expect(page.body.view.policyEpoch).toBe(await currentEpoch(ws));
    const approvalsBefore = Number((await backend.admin.query<{ n: number }>("select count(*)::int as n from public.foundation_job_approvals")).rows[0]!.n);
    const bumped = await bumpPolicyEpoch(backend.admin, ws, "e2e_race");
    const refused = await approve(ws, planned.planId, page.body.view);
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    expect(refused.body.code).toBe("POLICY_EPOCH_CHANGED");
    expect(Number((await backend.admin.query<{ n: number }>("select count(*)::int as n from public.foundation_job_approvals")).rows[0]!.n)).toBe(approvalsBefore);
    const fresh = await describe(ws, planned.planId);
    expect(fresh.body.view.policyEpoch).toBe(bumped);
    const approved = await approve(ws, planned.planId, fresh.body.view);
    expect(approved.status).toBe(200);
    const created = await requestCompile(sdk, { planDigest: planned.planDigest, quoteId: approved.body.quoteId, receipt: approved.body.approvalReceiptId }, `idem-key-${String(i).padStart(6, "0")}`);
    expect(created).toMatchObject({ state: "accepted" });
    const job = { sdk, ws, i, n: 2, docs, jobId: created.job_id as string, digest: MANIFEST(i) } as Made;
    compileOk(job);
    expect((await turn(job)).note).toBe("compiled");
    expect((await intentOf(job.jobId!)).binding.policyEpoch).toBe(bumped);
    expectedIncur += 20;
  });

  it("the epoch reader is down at approval time: the route refuses 503 AUTHORITY_UNAVAILABLE with Retry-After and no CSRF token or approval; it recovers", async () => {
    reset();
    const ws = WORKSPACES[1]!;
    const sdk = await clientFor(ws);
    const i = next(); const docs = docsOf(i, 1); h.group.mockReturnValue(docs.map(ready));
    const planned = await plan(sdk, docs, "Reader down at the page");
    const approvalsBefore = Number((await backend.admin.query<{ n: number }>("select count(*)::int as n from public.foundation_job_approvals")).rows[0]!.n);
    supabase.state.epochDown = true;
    const down = await describe(ws, planned.planId);
    expect(down.status).toBe(503);
    expect(down.body).toEqual({ code: "AUTHORITY_UNAVAILABLE" });
    expect(Number(down.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(down.body)).not.toContain("csrf");
    supabase.state.epochDown = false;
    const page = await describe(ws, planned.planId);
    expect(page.status).toBe(200);
    supabase.state.epochDown = true; // down again at the bind
    const bound = await approve(ws, planned.planId, page.body.view);
    expect(bound.status).toBe(503);
    expect(bound.body).toEqual({ code: "AUTHORITY_UNAVAILABLE" });
    expect(Number((await backend.admin.query<{ n: number }>("select count(*)::int as n from public.foundation_job_approvals")).rows[0]!.n)).toBe(approvalsBefore);
    supabase.state.epochDown = false;
    expect((await approve(ws, planned.planId, page.body.view)).status).toBe(200); // the SAME page works once the reader answers
  });

  it("the epoch reader is down at request_compile: unavailable and retryable over MCP, the approval is not spent, the retry makes the one job", async () => {
    reset();
    const ws = WORKSPACES[2]!;
    const sdk = await clientFor(ws);
    const i = next(); const docs = docsOf(i, 1); h.group.mockReturnValue(docs.map(ready));
    const planned = await plan(sdk, docs, "Reader down at the request");
    const approved = await approve(ws, planned.planId, (await describe(ws, planned.planId)).body.view);
    const granted = { planDigest: planned.planDigest, quoteId: approved.body.quoteId, receipt: approved.body.approvalReceiptId };
    const jobsBefore = mini.jobs.size;
    supabase.state.epochDown = true;
    const unavailable = await requestCompile(sdk, granted, "idem-key-down-001");
    expect(unavailable, JSON.stringify(unavailable)).toMatchObject({ state: "unavailable", code: "AUTHORITY_UNAVAILABLE", retryable: true });
    expect(mini.jobs.size).toBe(jobsBefore);
    supabase.state.epochDown = false;
    const created = await requestCompile(sdk, granted, "idem-key-down-001");
    expect(created).toMatchObject({ state: "accepted" });
    expect(mini.jobs.size).toBe(jobsBefore + 1);
    const job = { sdk, ws, i, n: 1, docs, jobId: created.job_id as string, digest: MANIFEST(i) } as Made;
    compileOk(job);
    expect((await turn(job)).note).toBe("compiled");
    expectedIncur += 10;
  });

  it("the epoch moves while the compile runs: the result is discarded and CHARGED IN FULL (R6), the job is held and settled", async () => {
    reset();
    const ws = WORKSPACES[0]!;
    const job = await createJob(ws, next(), 2);
    h.runCompile.mockImplementation(async () => { await bumpPolicyEpoch(backend.admin, ws, "e2e_during"); return compiled(job.docs, job.digest); });
    expect((await turn(job)).note).not.toBe("compiled");
    const intent = await intentOf(job.jobId!);
    expect(intent.held_code).toBe("POLICY_EPOCH_CHANGED");
    expect(await entriesOf(intent.logical_key)).toMatchObject({ reserve: 20, incur: 20 });
    expect(intent.settlement).toMatchObject({ incurredUnits: 20, releasedUnits: 0 });
    expect(Object.values(intent.units as Record<string, any>).map((u) => u.outcome)).toEqual(["discarded_revoked"]);
    expectedIncur += 20;
  });

  it("a failed compile is charged 0 (R6) and the reservation is released", async () => {
    reset();
    const ws = WORKSPACES[1]!;
    const job = await createJob(ws, next(), 2);
    h.runCompile.mockResolvedValue({ ok: false, status: 422, code: "COMPILE_REFUSED_FOR_TEST", payload: {} });
    expect((await turn(job)).note).toBe("failed");
    const intent = await intentOf(job.jobId!);
    expect((await entriesOf(intent.logical_key)).incur ?? 0).toBe(0);
    expect(intent.settlement).toMatchObject({ incurredUnits: 0, releasedUnits: 20 });
  });

  it("another workspace's epoch bump changes nothing; every epoch read of the worker, the approval and the creation names the job's own workspace (tenant scope)", async () => {
    reset();
    const ws = WORKSPACES[0]!;
    const other = WORKSPACES[1]!;
    supabase.state.epochKeys.length = 0;
    const job = await createJob(ws, next(), 1);
    h.runCompile.mockImplementation(async () => { await bumpPolicyEpoch(backend.admin, other, "e2e_other_tenant"); await memberBump(other); return compiled(job.docs, job.digest); });
    expect((await turn(job)).note).toBe("compiled");
    expect((await intentOf(job.jobId!)).held_code).toBeNull();
    expect(supabase.state.epochKeys.length).toBeGreaterThanOrEqual(5); // page, bind, creation x2, begin, complete, persist...
    expect([...new Set(supabase.state.epochKeys)]).toEqual([ws]);
    expectedIncur += 10;
  });

  it("the person cancels through the SDK before the worker runs: nothing is compiled, the whole reservation is released", async () => {
    reset();
    const ws = WORKSPACES[2]!;
    const job = await createJob(ws, next(), 2);
    const before = mini.row(job.jobId!);
    const cancelled = await job.sdk.call("request_cancel", { job_id: job.jobId, idempotency_key: `cancel-key-${String(job.i).padStart(6, "0")}` });
    expect(cancelled, JSON.stringify(cancelled)).toMatchObject({ state: "accepted", code: "CANCEL_ACCEPTED" });
    compileOk(job);
    await runCompileJobTurn(before);
    expect(h.runCompile).not.toHaveBeenCalled();
    const intent = await intentOf(job.jobId!);
    expect(intent.settlement).toMatchObject({ incurredUnits: 0, releasedUnits: 20 });
  });

  it("the person may not read the sources any more at request time: no job, no money", async () => {
    reset();
    const ws = WORKSPACES[0]!;
    const sdk = await clientFor(ws);
    const i = next(); const docs = docsOf(i, 1); h.group.mockReturnValue(docs.map(ready));
    const planned = await plan(sdk, docs, "Sources revoked before the request");
    const approved = await approve(ws, planned.planId, (await describe(ws, planned.planId)).body.view);
    const jobsBefore = mini.jobs.size;
    sources.state = "deny";
    const refused = await requestCompile(sdk, { planDigest: planned.planDigest, quoteId: approved.body.quoteId, receipt: approved.body.approvalReceiptId }, "idem-key-deny-001");
    expect(refused.state).not.toBe("accepted");
    expect(mini.jobs.size).toBe(jobsBefore);
    sources.state = null;
  });

  it(`runs ${LIFECYCLES} generated lifecycles of the MCP-created job over real HTTP, then V1..V10, the SQL audit and the money all agree`, async () => {
    await ensureWorker();
    const rand = prng(0x35_08e);
    const kinds = ["complete", "bump-before", "bump-during", "bump-other", "cancel", "refused", "reader-down-at-request", "partial"] as const;
    const seen = new Map<string, number>();
    for (let k = 0; k < LIFECYCLES; k += 1) {
      reset();
      const kind = kinds[k % kinds.length]!;
      const ws = WORKSPACES[Math.floor(rand() * WORKSPACES.length)]!;
      const n = kind === "partial" ? 2 + Math.floor(rand() * 2) : 1 + Math.floor(rand() * 3);
      seen.set(kind, (seen.get(kind) ?? 0) + 1);
      if (kind === "reader-down-at-request") {
        const sdk = await clientFor(ws);
        const i = next(); const docs = docsOf(i, n); h.group.mockReturnValue(docs.map(ready));
        const planned = await plan(sdk, docs, `Generated lifecycle ${k}`);
        const approved = await approve(ws, planned.planId, (await describe(ws, planned.planId)).body.view);
        const granted = { planDigest: planned.planDigest, quoteId: approved.body.quoteId, receipt: approved.body.approvalReceiptId };
        supabase.state.epochDown = true;
        expect(await requestCompile(sdk, granted, `idem-key-${String(i).padStart(6, "0")}`)).toMatchObject({ state: "unavailable", retryable: true });
        supabase.state.epochDown = false;
        const created = await requestCompile(sdk, granted, `idem-key-${String(i).padStart(6, "0")}`);
        expect(created).toMatchObject({ state: "accepted" });
        const job = { sdk, ws, i, n, docs, jobId: created.job_id as string, digest: MANIFEST(i) } as Made;
        compileOk(job);
        expect((await turn(job)).note).toBe("compiled");
        expectedIncur += n * UNITS_PER_DOCUMENT;
        continue;
      }
      const job = await createJob(ws, next(), n);
      expect(job.created, `${kind}: ${JSON.stringify(job.created)}`).toMatchObject({ state: "accepted" });
      if (kind === "complete") { compileOk(job); expect((await turn(job)).note).toBe("compiled"); expectedIncur += n * UNITS_PER_DOCUMENT; }
      else if (kind === "partial") { compileOk(job, job.docs.slice(0, -1)); expect((await turn(job)).note).toBe("compiled"); expectedIncur += (n - 1) * UNITS_PER_DOCUMENT; }
      else if (kind === "bump-before") { if (k % 2) await memberBump(ws); else await bumpPolicyEpoch(backend.admin, ws, "e2e_gen"); compileOk(job); await turn(job); expect(h.runCompile).not.toHaveBeenCalled(); expect((await intentOf(job.jobId!)).held_code).toBe("POLICY_EPOCH_CHANGED"); }
      else if (kind === "bump-during") { h.runCompile.mockImplementation(async () => { await bumpPolicyEpoch(backend.admin, ws, "e2e_gen_during"); return compiled(job.docs, job.digest); }); await turn(job); expect((await intentOf(job.jobId!)).held_code).toBe("POLICY_EPOCH_CHANGED"); expectedIncur += n * UNITS_PER_DOCUMENT; }
      else if (kind === "bump-other") { const other = WORKSPACES.find((w) => w !== ws)!; h.runCompile.mockImplementation(async () => { await bumpPolicyEpoch(backend.admin, other, "e2e_gen_other"); return compiled(job.docs, job.digest); }); expect((await turn(job)).note).toBe("compiled"); expectedIncur += n * UNITS_PER_DOCUMENT; }
      else if (kind === "cancel") { const before = mini.row(job.jobId!); expect(await job.sdk.call("request_cancel", { job_id: job.jobId, idempotency_key: `cancel-key-${String(job.i).padStart(6, "0")}` })).toMatchObject({ state: "accepted" }); compileOk(job); await runCompileJobTurn(before); expect(h.runCompile).not.toHaveBeenCalled(); }
      else if (kind === "refused") { h.runCompile.mockResolvedValue({ ok: false, status: 422, code: "COMPILE_REFUSED_FOR_TEST", payload: {} }); expect((await turn(job)).note).toBe("failed"); }
      const intent = await intentOf(job.jobId!);
      expect(intent.settlement, `${kind}: settled`).not.toBeNull();
      // delivered => accepted unit + candidate; every approval was bound to the epoch that was current when the person approved
      if (mini.jobs.get(job.jobId!)!.state === "ready") expect(intent.candidate_digest).not.toBeNull();
      expect(intent.binding.policyEpoch).toBeGreaterThanOrEqual(1);
    }
    for (const kind of kinds) expect(seen.get(kind) ?? 0, kind).toBeGreaterThanOrEqual(Math.floor(LIFECYCLES / kinds.length));

    // the ledger the whole run left behind
    const state = await sqlSnapshot(backend.admin);
    expect(checkLedgerInvariants(state)).toEqual([]); // V1..V10 of W35-08
    expect(await auditLedger(backend.admin)).toEqual([]); // the SQL audit
    let refusedBeforeMoney = 0;
    for (const intent of Object.values(state.intents)) {
      const own = state.entries.filter((e) => e.logicalKey === intent.logicalKey);
      if (own.length === 0) {
        // refused at creation (the epoch moved between approval and request): no reservation, no charge, a hold code says why
        expect(intent.heldCode ?? intent.failCode, "an intent that never reserved says why").toBeTruthy();
        refusedBeforeMoney += 1;
        continue;
      }
      expect(own.filter((e) => e.kind === "reserve"), "every intent that moved money reserved exactly once").toHaveLength(1);
      expect(intent.settlement, `intent ${intent.jobId} settled`).not.toBeNull();
    }
    expect(refusedBeforeMoney).toBeGreaterThanOrEqual(1);
    // money conserved: what the ledger charged = what this suite's own scenarios expected (the named scenarios above charged 20+20+20 and 0, see below)
    const incurred = state.entries.filter((e) => e.kind === "incur").reduce((s, e) => s + e.units, 0);
    expect(incurred, "money conserved: the ledger charged exactly what every scenario expected").toBe(expectedIncur);
    // no tool call ever carried a credential into the audit table or the logs
    const logs = [...log.mock.calls, ...errors.mock.calls].map((c) => String(c[0])).join("\n");
    for (const secret of [SIGNING_ROOT, FAKE_SERVICE_KEY]) expect(logs).not.toContain(secret);
    // the HTTP server saw only what the flow needs; the approval route answered every approval call (no 5xx other than the deliberate 503s)
    expect(http.seen.filter((s) => s.status >= 500 && s.path !== "/api/approvals/workflow")).toEqual([]);
  });
});
