import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/*
  The mark the compile ledger gates on, at the REAL store: the creation from an approved plan sends its own idempotency key,
  and a row read back carries `approvedPlan` exactly when its key is that one.
*/

const h = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("./supabase-admin", () => ({ readSupabaseAdminConfig: () => ({ url: "https://db.test", serviceRoleKey: "k" }), supabaseAdminRequest: h.request }));
vi.mock("./compile-job-authority", () => ({ compileJobAuthorityEnabled: () => false }));

const { compileApprovedPlanIdempotencyKey, compileIdempotencyKey, enqueueCompileJob, readCompileJob } = await import("./compile-job-store");

const workspaceKey = "pilot-969dc192daa24119";
const jobId = "cjob-00000000000000000000000000000001";
const documentIds = ["22222222-2222-4222-8222-222222222222", "11111111-1111-4111-8111-111111111111"];
const enqueue = { workspaceKey, createdByUserId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", authorizationRevision: 1, connectorViewerEnabled: false, documentIds };

let sentKey: unknown;
beforeEach(() => {
  sentKey = undefined;
  h.request.mockReset().mockImplementation(async (_config: unknown, path: string, init?: RequestInit) => {
    if (path.includes("/rpc/")) {
      sentKey = (JSON.parse(String(init!.body)) as { p_idempotency_key: string }).p_idempotency_key;
      return Response.json([{ job_id: jobId, state: "preflight", created: true }]);
    }
    return Response.json([]);
  });
});
afterEach(() => h.request.mockReset());

describe("the approved-plan mark", () => {
  it("is its own namespace: never the key a web UI compile of the same documents uses", async () => {
    await enqueueCompileJob({ ...enqueue, approvedPlan: true });
    expect(sentKey).toBe(compileApprovedPlanIdempotencyKey(workspaceKey, documentIds));
    await enqueueCompileJob(enqueue);
    expect(sentKey).toBe(compileIdempotencyKey(workspaceKey, documentIds));
    expect(compileApprovedPlanIdempotencyKey(workspaceKey, documentIds)).not.toBe(compileIdempotencyKey(workspaceKey, documentIds));
  });

  it("is never combined with a re-run or a corpus part", async () => {
    for (const extra of [{ rerunOfJobId: jobId }, { corpus: { corpusId: `corpus-${"a".repeat(32)}`, batchIndex: 0, batchCount: 1 } }]) {
      expect(await enqueueCompileJob({ ...enqueue, approvedPlan: true, ...extra })).toEqual({ ok: false, code: "COMPILE_JOB_SCOPE_INVALID" });
    }
    expect(h.request).not.toHaveBeenCalled();
  });

  it("is read back from the row's own key", async () => {
    const row = { job_id: jobId, workspace_key: workspaceKey, document_ids: documentIds, state: "preflight" };
    const read = async (idempotency_key: string) => {
      h.request.mockResolvedValueOnce(Response.json([{ ...row, idempotency_key }]));
      const found = await readCompileJob(workspaceKey, jobId);
      if (!found.ok) throw new Error(found.code);
      return found.value.approvedPlan;
    };
    expect(await read(compileApprovedPlanIdempotencyKey(workspaceKey, documentIds))).toBe(true);
    expect(await read(compileIdempotencyKey(workspaceKey, documentIds))).toBeUndefined();
  });
});
