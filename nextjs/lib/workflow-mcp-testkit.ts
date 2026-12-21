/* eslint-disable @typescript-eslint/no-explicit-any -- test code reads untyped JSON-RPC bodies */
import { createHash, randomBytes } from "node:crypto";
import type { WorkflowJobPort } from "./workflow-mcp-jobs";
import { createApprovalMinter, createMemoryWorkflowStores } from "./workflow-mcp-store";
import type { WorkflowMcpDeps } from "./workflow-mcp-tools";
import type { WorkflowPrincipal, WorkflowScope } from "./workflow-mcp";
import { WORKFLOW_SCOPES } from "./workflow-mcp";
import type { PolicyEpochReader } from "./workspace-policy-epoch";

/*
  W35-03 test doubles. Nothing here is imported by production code.

  `fakeTrustedApprovalUi` stands in for the trusted approval UI that W35-03 does not build (and must not
  fake): it is the only place in this module graph that calls the minter, exactly as the real UI route
  would. The MCP server's own dependency object carries the consumer side of the store alone.
*/

export const KEY = createHash("sha256").update("w35-03-test-key").digest();
export const ORIGIN = "https://tavonel.test";
export const WS = "pilot-alpha";
export const USER = "59d42924-a3cc-4a09-b92d-9c86b58901a1";
export const OTHER_USER = "6a0e7c1d-2b4f-4f53-8a8e-1d3f5b7c9e02";
export const DOC_A = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
export const DOC_B = "1b2c3d4e-5f6a-4b7c-9d8e-0f1a2b3c4d5e";
export const JOB_ID = `cjob-${"a".repeat(32)}`;
/**
 * The WORKSPACE policy epoch the tests start at. It is deliberately NOT the principal's authorizationRevision (7): the two are different
 * number spaces (W35-08e), and a test that binds or compares the wrong one must be able to tell.
 */
export const WORKSPACE_EPOCH = 41;

/** A scripted policy-epoch reader: per-workspace numbers, an outage switch, a call log and a hook that runs at the START of the Nth read (to race a bump). */
export function makeEpochSource(initial: Record<string, number>) {
  const state = {
    values: { ...initial } as Record<string, number | null>, down: false, calls: [] as string[],
    onRead: undefined as undefined | ((n: number, workspaceKey: string) => void | Promise<void>),
  };
  const reader: PolicyEpochReader = async (workspaceKey) => {
    state.calls.push(workspaceKey);
    await state.onRead?.(state.calls.length, workspaceKey);
    if (state.down) return null;
    return state.values[workspaceKey] ?? null;
  };
  return {
    reader, state,
    set: (workspaceKey: string, epoch: number | null) => { state.values[workspaceKey] = epoch; },
    bump: (workspaceKey: string) => { state.values[workspaceKey] = (state.values[workspaceKey] ?? 0) + 1; return state.values[workspaceKey]!; },
    outage: (down = true) => { state.down = down; },
    readsOf: (workspaceKey: string) => state.calls.filter((key) => key === workspaceKey).length,
  };
}

export const principal = (over: Partial<WorkflowPrincipal> = {}): WorkflowPrincipal => ({
  workspaceKey: WS, userId: USER, authorizationRevision: 7, role: "owner",
  scopes: [...WORKFLOW_SCOPES] as WorkflowScope[], tokenId: "tok-1", ...over,
});

export type FakeJob = {
  jobId: string; workspaceKey: string; createdByUserId: string | null; state: string;
  documentsTotal: number; documentsReady: number; blocked: Array<{ kind: "input" | "security"; reason: string }>;
  errorCode: string | null; updatedAt: string;
};

export function fakeJobPort(over: Partial<WorkflowJobPort> = {}) {
  const jobs = new Map<string, FakeJob>();
  const calls = { checkSources: [] as unknown[], enqueue: [] as unknown[], read: [] as unknown[], events: [] as unknown[], cancel: [] as unknown[] };
  const port: WorkflowJobPort = {
    async checkSources(p, ids) { calls.checkSources.push({ p, ids }); return { ok: true }; },
    async enqueue(p, ids) {
      calls.enqueue.push({ p, ids });
      const jobId = `cjob-${randomBytes(16).toString("hex")}`;
      jobs.set(jobId, { jobId, workspaceKey: p.workspaceKey, createdByUserId: p.userId, state: "preflight", documentsTotal: ids.length, documentsReady: 0, blocked: [], errorCode: null, updatedAt: "2026-11-30T00:00:00.000Z" });
      return { ok: true, jobId, state: "preflight", created: true };
    },
    async read(p, jobId) {
      calls.read.push({ p, jobId });
      const job = jobs.get(jobId);
      return job && job.workspaceKey === p.workspaceKey ? { ok: true, job } : { ok: false, code: "COMPILE_JOB_NOT_FOUND", retryable: false };
    },
    async events(p, jobId, after) {
      calls.events.push({ p, jobId, after });
      const job = jobs.get(jobId);
      if (!job || job.workspaceKey !== p.workspaceKey) return { ok: false, code: "COMPILE_JOB_NOT_FOUND", retryable: false };
      const all = [{ sequence: 1, state: "preflight", documentsReady: 0, occurredAt: "2026-11-30T00:00:00.000Z" }, { sequence: 2, state: job.state, documentsReady: job.documentsReady, occurredAt: job.updatedAt }];
      return { ok: true, events: all.filter((event) => event.sequence > after) };
    },
    async cancel(p, jobId) {
      calls.cancel.push({ p, jobId });
      const job = jobs.get(jobId);
      if (!job || job.workspaceKey !== p.workspaceKey) return { ok: false, code: "COMPILE_JOB_NOT_FOUND", retryable: false };
      if (["ready", "failed"].includes(job.state)) return { ok: false, code: "COMPILE_JOB_ALREADY_SETTLED", retryable: false };
      job.state = "cancelled";
      return { ok: true, state: "cancelled", cancelled: true };
    },
    ...over,
  };
  return { port, jobs, calls };
}

export function makeDeps(over: Partial<WorkflowMcpDeps> = {}, jobOver: Partial<WorkflowJobPort> = {}) {
  const stores = createMemoryWorkflowStores();
  const epochs = makeEpochSource({ [WS]: WORKSPACE_EPOCH });
  const workspaceEpoch = epochs.reader;
  const fake = fakeJobPort(jobOver);
  let clock = Date.parse("2026-11-30T00:00:00.000Z");
  const deps: WorkflowMcpDeps = {
    key: KEY, now: () => clock, jobs: fake.port,
    approvals: { reserve: stores.approvals.reserve, commit: stores.approvals.commit, release: stores.approvals.release },
    idempotency: stores.idempotency, policyEpoch: workspaceEpoch,
    ...over,
  };
  /** The trusted approval UI test double. The MCP server never receives this. */
  const fakeTrustedApprovalUi = createApprovalMinter({ store: stores.approvals, key: KEY, now: () => clock, policyEpoch: workspaceEpoch });
  return { deps, fake, stores, epochs, fakeTrustedApprovalUi, advance: (ms: number) => { clock += ms; }, now: () => clock };
}

export const call = (name: string, args: unknown, id = 1) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
export const structured = (outcome: { body: unknown }) =>
  ((outcome.body as { result?: { structuredContent?: Record<string, unknown> } }).result?.structuredContent ?? {}) as Record<string, any>;

/**
 * Injects a runtime for the route handlers (honoured only when NODE_ENV is not "production": workflow-mcp-runtime.ts).
 * It lives here, not in the runtime module, so production code has no export that replaces the durable state (D10).
 */
export function setWorkflowMcpRuntimeForTests(runtime: unknown): void {
  (globalThis as Record<symbol, unknown>)[Symbol.for("tavonel.workflow-mcp.test-runtime")] = runtime;
}
