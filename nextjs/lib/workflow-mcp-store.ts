import { createHash, randomBytes } from "node:crypto";
import { sealClaims, unsealClaims } from "./sealed-claims";
import { requestDigest } from "./workflow-mcp";
import type { PolicyEpochReader } from "./workspace-policy-epoch";

/*
  W35-03 state ports: plans, approvals and idempotency.

  PLANS are stateless: a plan id is the plan's claims sealed (AES-GCM, purpose "workflow-plan"), so the
  trusted approval screen can open it and the model cannot forge or widen one.

  APPROVALS are minted ONLY by the trusted workspace approval path, through `createApprovalMinter`.
  The MCP server is given `ApprovalConsumer` (reserve / commit / release) and nothing that can put a
  record: a model cannot create, widen or extend an approval through any tool. An approval is one use
  and bound to plan digest, quote, scope, cost cap, policy epoch, principal and expiry. The raw receipt
  id is shown to the person once and is never stored (only its sha256).

  IDEMPOTENCY: keyed by principal + operation + the client's key; the stored request digest decides
  replay (same digest) or conflict (different digest).

  The in-memory implementation below is for tests and a single process. A durable adapter (a
  consume-once table) is a W35-08 / integration-owner request recorded in the W35-03 receipt;
  until one is wired, lib/workflow-mcp-runtime.ts fails closed.
*/

export const PLAN_PURPOSE = "workflow-plan";
export const PLAN_PREFIX = "wfplan_";
export const APPROVAL_PREFIX = "wfapr_";
/** An idempotency record still in progress after this long belongs to a request that died: the same key may start again. */
export const RESERVATION_HOLD_MS = 120_000;
export const MAX_COST_CAP_UNITS = 1_000_000_000;
export const MAX_APPROVAL_TTL_SECONDS = 86_400;

export type PlanClaims = {
  v: 1;
  /** workspace key */ w: string;
  /** user id (the planner) */ u: string;
  /** sorted, de-duplicated document ids: the scope */ d: string[];
  /** mode */ m: string;
  /** digest of the purpose text */ pp: string;
  /** the purpose text itself (<= 500 chars), so the trusted approval screen can show the person what they are approving */ pt?: string;
  /** plan digest: workspace + scope + mode + purpose, not the planner and not the time */ pd: string;
  /** expiry, epoch seconds */ exp: number;
  /** nonce */ j: string;
};

export function planClaims(input: { workspaceKey: string; userId: string; documentIds: readonly string[]; mode: string; purpose: string; now: number; ttlSeconds: number }): PlanClaims {
  const d = [...new Set(input.documentIds)].sort();
  const pp = requestDigest(input.purpose);
  return {
    v: 1, w: input.workspaceKey, u: input.userId, d, m: input.mode, pp, pt: input.purpose,
    pd: requestDigest({ v: 1, w: input.workspaceKey, d, m: input.mode, pp }),
    exp: Math.floor(input.now / 1000) + input.ttlSeconds,
    j: randomBytes(12).toString("base64url"),
  };
}

export type OpenedPlan = { ok: true; claims: PlanClaims } | { ok: false; code: "PLAN_INVALID" | "PLAN_EXPIRED" };
export function openPlan(planId: string, key: Buffer, now: number): OpenedPlan {
  const raw = planId.startsWith(PLAN_PREFIX) ? planId.slice(PLAN_PREFIX.length) : planId;
  const c = unsealClaims(PLAN_PURPOSE, raw, key);
  if (!c || c.v !== 1 || typeof c.w !== "string" || typeof c.u !== "string" || typeof c.m !== "string" || typeof c.pp !== "string"
    || typeof c.pd !== "string" || typeof c.exp !== "number" || typeof c.j !== "string" || !Array.isArray(c.d) || c.d.length === 0
    || !c.d.every((id) => typeof id === "string")) return { ok: false, code: "PLAN_INVALID" };
  if (c.exp * 1000 <= now) return { ok: false, code: "PLAN_EXPIRED" };
  return { ok: true, claims: c as unknown as PlanClaims };
}
export const sealPlan = (claims: PlanClaims, key: Buffer): string => `${PLAN_PREFIX}${sealClaims(PLAN_PURPOSE, claims, key)}`;

/* ----------------------------------------------------------------- approvals */

export type ApprovalRecord = {
  idHash: string;
  workspaceKey: string;
  userId: string;
  planDigest: string;
  quoteId: string;
  scopeDigest: string;
  documentIds: string[];
  costCapUnits: number;
  policyEpoch: number;
  expiresAt: number;
  state: "available" | "reserved" | "consumed";
  reservedAt: number | null;
  /** The idempotency scope that spent it: only that scope is handed the recorded job back. */
  reservedBy: string | null;
  jobId: string | null;
};
export type ApprovalExpectation = {
  workspaceKey: string; userId: string; planDigest: string; quoteId: string; policyEpoch: number; now: number;
  /** The caller's idempotency scope (principal + operation + client key), so a retry of the SAME request can be handed the first outcome. */
  scope?: string;
};
export type ApprovalRefusal = "APPROVAL_INVALID" | "APPROVAL_EXPIRED" | "APPROVAL_CONSUMED" | "APPROVAL_BINDING_MISMATCH" | "POLICY_EPOCH_CHANGED";
export type ReserveResult = { ok: true; record: ApprovalRecord } | { ok: false; code: ApprovalRefusal; jobId?: string };

/**
 * What the MCP server may do with an approval: spend it, once.
 *
 * ADAPTER CONTRACT (the real adapter is W35-08's interface; this file only fixes what the handler relies on):
 *  - reserve spends the approval atomically and for good. Nothing frees it by time: a request that died after the job
 *    was enqueued must not leave an approval that can enqueue a second one.
 *  - commit records the job id against the spend. It may fail; the caller still returns the job it created.
 *  - release gives the approval back ONLY when the job was definitively not created, and never after a job id is recorded.
 *  - a repeated reserve by the SAME scope after commit answers APPROVAL_CONSUMED with that job id (the first outcome).
 * A real adapter must make "spend the approval" and "create the job" one unit (one transaction, or consume-then-enqueue
 * with the outcome recorded) so that no failure sequence yields two jobs from one approval.
 */
export type ApprovalConsumer = {
  reserve(receiptId: string, expected: ApprovalExpectation): Promise<ReserveResult>;
  commit(receiptId: string, jobId: string): Promise<void>;
  release(receiptId: string): Promise<void>;
};
/** What only the trusted approval path may additionally do. */
export type ApprovalStore = ApprovalConsumer & { put(record: ApprovalRecord): Promise<void> };

export type IdempotencyBegin = { kind: "new" } | { kind: "replay"; result: unknown } | { kind: "conflict" } | { kind: "in_progress" };
export type IdempotencyStore = {
  /** `owner` (the person) is given for stores that pin per person (the durable one); the in-memory one ignores it. */
  begin(scopeKey: string, requestDigest: string, now: number, owner?: string): Promise<IdempotencyBegin>;
  complete(scopeKey: string, result: unknown): Promise<void>;
  abandon(scopeKey: string): Promise<void>;
};

const hashId = (id: string) => createHash("sha256").update(id).digest("hex");

// ponytail: unbounded Map and no eviction; fine for tests and one short-lived process. The durable adapter owns TTL and size.
export function createMemoryWorkflowStores() {
  const approvals = new Map<string, ApprovalRecord>();
  const idempotency = new Map<string, { digest: string; state: "in_progress" | "done"; at: number; result?: unknown }>();

  const approvalStore: ApprovalStore & { dump(): ApprovalRecord[] } = {
    async put(record) { approvals.set(record.idHash, { ...record }); },
    async reserve(receiptId, expected) {
      const record = approvals.get(hashId(receiptId));
      if (!record || record.workspaceKey !== expected.workspaceKey || record.userId !== expected.userId) return { ok: false, code: "APPROVAL_INVALID" };
      if (record.state !== "available") {
        const scope = expected.scope ?? "";
        return record.reservedBy === scope && record.jobId ? { ok: false, code: "APPROVAL_CONSUMED", jobId: record.jobId } : { ok: false, code: "APPROVAL_CONSUMED" };
      }
      if (expected.now >= record.expiresAt) return { ok: false, code: "APPROVAL_EXPIRED" };
      if (record.planDigest !== expected.planDigest || record.quoteId !== expected.quoteId) return { ok: false, code: "APPROVAL_BINDING_MISMATCH" };
      if (record.policyEpoch !== expected.policyEpoch) return { ok: false, code: "POLICY_EPOCH_CHANGED" };
      record.state = "reserved";
      record.reservedAt = expected.now;
      record.reservedBy = expected.scope ?? "";
      return { ok: true, record: { ...record, documentIds: [...record.documentIds] } };
    },
    async commit(receiptId, jobId) {
      const record = approvals.get(hashId(receiptId));
      if (record) { record.state = "consumed"; record.jobId = jobId; }
    },
    async release(receiptId) {
      const record = approvals.get(hashId(receiptId));
      if (record && record.state === "reserved" && record.jobId === null) { record.state = "available"; record.reservedAt = null; record.reservedBy = null; }
    },
    dump: () => [...approvals.values()].map((record) => ({ ...record })),
  };

  const idempotencyStore: IdempotencyStore = {
    async begin(scopeKey, digest, now) {
      const found = idempotency.get(scopeKey);
      if (!found) { idempotency.set(scopeKey, { digest, state: "in_progress", at: now }); return { kind: "new" }; }
      if (found.digest !== digest) return { kind: "conflict" };
      if (found.state === "done") return { kind: "replay", result: found.result };
      if (now - found.at >= RESERVATION_HOLD_MS) { found.at = now; return { kind: "new" }; }
      return { kind: "in_progress" };
    },
    async complete(scopeKey, result) {
      const found = idempotency.get(scopeKey);
      if (found) { found.state = "done"; found.result = result; }
    },
    async abandon(scopeKey) {
      const found = idempotency.get(scopeKey);
      if (found && found.state === "in_progress") idempotency.delete(scopeKey);
    },
  };
  return { approvals: approvalStore, idempotency: idempotencyStore };
}

/* --------------------------------------------------------------------- mint */

export type MintInput = {
  principal: { workspaceKey: string; userId: string; authorizationRevision: number };
  planId: string;
  quoteId: string;
  costCapUnits: number;
  ttlSeconds: number;
};
export type MintResult =
  | { ok: true; approval_receipt_id: string; expires_at: number }
  | { ok: false; code: "PLAN_INVALID" | "PLAN_EXPIRED" | "COST_CAP_INVALID" | "TTL_INVALID" | "QUOTE_INVALID" | "AUTHORITY_UNAVAILABLE" };

/**
 * The trusted approval path's only way to create an approval. Whoever calls this has already shown the
 * person the plan, the scope and the cost cap and received their decision; this function re-opens the
 * sealed plan so the record is bound to what the server drafted, not to what a caller says.
 * ponytail: the trusted UI route that calls this is not built in W35-03 (no fake approval UI); until it
 * exists nothing can mint, and request_compile can only refuse.
 */
export function createApprovalMinter(deps: { store: Pick<ApprovalStore, "put">; key: Buffer; now: () => number; policyEpoch: PolicyEpochReader }) {
  return async (input: MintInput): Promise<MintResult> => {
    const now = deps.now();
    const plan = openPlan(input.planId, deps.key, now);
    if (!plan.ok) return plan;
    const { claims } = plan;
    if (claims.w !== input.principal.workspaceKey || claims.u !== input.principal.userId) return { ok: false, code: "PLAN_INVALID" };
    if (typeof input.quoteId !== "string" || !/^[A-Za-z0-9._:-]{4,64}$/.test(input.quoteId)) return { ok: false, code: "QUOTE_INVALID" };
    if (!Number.isInteger(input.costCapUnits) || input.costCapUnits < 0 || input.costCapUnits > MAX_COST_CAP_UNITS) return { ok: false, code: "COST_CAP_INVALID" };
    if (!Number.isInteger(input.ttlSeconds) || input.ttlSeconds < 1 || input.ttlSeconds > MAX_APPROVAL_TTL_SECONDS) return { ok: false, code: "TTL_INVALID" };
    // W35-08e (R1): the approval is bound to the WORKSPACE epoch, read now. null: nothing is minted. The member's revision binds nothing.
    let epoch: number | null = null;
    try { epoch = await deps.policyEpoch(claims.w); } catch { epoch = null; }
    if (epoch === null) return { ok: false, code: "AUTHORITY_UNAVAILABLE" };
    const id = `${APPROVAL_PREFIX}${randomBytes(24).toString("base64url")}`;
    const expiresAt = now + input.ttlSeconds * 1000;
    await deps.store.put({
      idHash: hashId(id), workspaceKey: claims.w, userId: claims.u, planDigest: claims.pd, quoteId: input.quoteId,
      scopeDigest: requestDigest(claims.d), documentIds: [...claims.d], costCapUnits: input.costCapUnits,
      policyEpoch: epoch, expiresAt, state: "available", reservedAt: null, reservedBy: null, jobId: null,
    });
    return { ok: true, approval_receipt_id: id, expires_at: expiresAt };
  };
}
