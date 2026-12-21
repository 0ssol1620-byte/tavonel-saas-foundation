import { createHash, randomBytes } from "node:crypto";
import { APPROVAL_MAX_TTL_MS, approvalTokenHash, bindApproval, issueApproval, type ApprovalBinding } from "./compile-job-approval";
import { storeApproval, type LedgerPort } from "./compile-job-v35";
import { sealClaims, unsealClaims } from "./sealed-claims";
import { canonicalJson, workflowMcpCohortRefusal, workflowSourcesEnabled, type WorkflowScope } from "./workflow-mcp";
import { ROOT_GRANT_DEFAULT_TTL_SECONDS, ROOT_KINDS, rootGrantRef, sealRootGrant, type RootKind } from "./workflow-mcp-root-grant";
import { auditOutcome, auditRequired, type AuditSink } from "./workflow-mcp-audit";
import { RECEIPT_PREFIX, receiptOfToken, tokenOfReceipt, type ApprovedBinding } from "./workflow-mcp-compile";
import { approvalRevocationRef } from "./workflow-mcp-durable";
import { openPlan, type PlanClaims } from "./workflow-mcp-store";
import type { RateLimiter } from "./workflow-mcp-ratelimit";
import { WORKFLOW_RATE_CLASSES, bucketOf } from "./workflow-mcp-ratelimit";
import type { TombstoneKind } from "./compile-job-ledger-sql";
import type { SourceCatalog, SourceMeta } from "./workflow-mcp-sources";
import type { PolicyEpochReader } from "./workspace-policy-epoch";

/*
  W35-03b (R6): the TRUSTED approval of an effectful workflow step. It happens only here, on a first-party page the signed-in person
  looks at (app/approvals/workflow), never through a tool: the MCP server holds no function that can create or widen an approval, its
  tool schemas are closed and name no approval field, and a model-supplied actor, cost, scope or approval is refused by name.

  What the person sees and decides, all from the server's own records (the sealed plan the model received, never the model's words):
  the exact purpose, the mode, the number of sources and their ids, the quote (units, id, digest), the cost cap they choose (never
  below the quote), how long the approval lasts, and the WORKSPACE policy epoch it is bound to (W35-08e: the W35-08d reader's number, the same one
  the compile worker compares at every unit; read once for the page and once for the approval, never the member's authorization_revision). Approve spends nothing; it only writes one
  approval row. The row is one use, bound to plan + quote + scope + cap + destination + epoch + person + expiry (W35-08 bindApproval /
  issueApproval / verifyApprovalUse), and the receipt id is shown once and stored only as a hash.

  Defences, each with a test: session of an owner or admin (not a member, not a free evaluation, inside the cohort); the person is the
  one who made the plan; a CSRF token sealed to (person, workspace, plan, epoch, expiry) on every state change; no GET; the route
  checks Origin, content type and Sec-Fetch-Site; the answer is no-store and frame-ancestors 'none' applies; the audit row is written
  BEFORE the approval exists and the approval is refused when it cannot be.
*/

export type ApprovalSession = { userId: string; workspaceKey: string; role: string; authorizationRevision: number; accessSource?: string };
export type ApprovalFailure = { ok: false; status: number; code: string; retryAfterSeconds?: number };
/** How long a person is told to wait when the workspace epoch cannot be read (503 AUTHORITY_UNAVAILABLE is retryable). */
export const AUTHORITY_RETRY_AFTER_SECONDS = 5;

/** Units a source costs in a quote. A workflow-local quoting rule (estimate_compile is not_supported); the commerce mapping is W35-17's. */
export const WORKFLOW_UNITS_PER_DOCUMENT = 10;
/** The most the person may allow: a fixed multiple of the quote, so a typo cannot approve an open-ended spend. */
export const COST_CAP_MAX_MULTIPLE = 5;
export const APPROVAL_TTL_OPTIONS_SECONDS = [300, 900, 3600] as const;
export const CSRF_TTL_SECONDS = 600;
/** How long a person may let an agent scan a source root (W35-55). */
export const ROOT_GRANT_TTL_OPTIONS_SECONDS = [900, ROOT_GRANT_DEFAULT_TTL_SECONDS, 14_400] as const;
const CSRF_PURPOSE = "workflow-approval-csrf";
const CSRF_PREFIX = "wfcsrf_";

export type Quote = { id: string; digest: string; units: number; perDocument: number };
export function quoteFor(planDigest: string, documentCount: number): Quote {
  const units = documentCount * WORKFLOW_UNITS_PER_DOCUMENT;
  const digest = `sha256:${createHash("sha256").update(canonicalJson({ v: 1, planDigest, units, perDocument: WORKFLOW_UNITS_PER_DOCUMENT })).digest("hex")}`;
  return { id: `wfq_${digest.slice(7, 31)}`, digest, units, perDocument: WORKFLOW_UNITS_PER_DOCUMENT };
}

export type ApprovalView = {
  planDigest: string; mode: string; purpose: string; sourceCount: number; documentIds: string[]; planExpiresAt: string;
  quote: Quote; costCap: { min: number; max: number; suggested: number }; ttlSecondsOptions: readonly number[]; policyEpoch: number;
  workspaceKey: string; csrf: string;
  scopes: readonly WorkflowScope[];
  /** What the person can recognise: one entry per bound source, in the plan's order, from the server's own records (never from the request). */
  sources: SourceMeta[];
  sourceSummary: { count: number; totalBytes: number; uploads: number; connectors: number };
  /** "sha256:" + 12 hex of the quote digest, for a screen that shows the digest short. The full digest stays in `quote`. */
  quoteDigestShort: string;
};

export type ApprovalDeps = {
  key: Buffer;
  now: () => number;
  ledger: LedgerPort;
  tombstones: { revoke(kind: TombstoneKind, refHash: string, reason: string, workspaceKey?: string | null): Promise<boolean> };
  audit: AuditSink | null;
  /** The record of what each source is. undefined or null: the screen cannot be shown (no blind approval). */
  sources?: SourceCatalog | null;
  limiter?: RateLimiter | null;
  env?: Readonly<Record<string, string | undefined>>;
  /**
   * W35-08e (R1): the WORKSPACE policy epoch, the one number the compile worker compares an approval with at every unit (W35-08d reader).
   * Read ONCE per page and ONCE per approval. null (any failure) refuses with AUTHORITY_UNAVAILABLE: no page, no CSRF token, no approval.
   * The member's authorization_revision is never an epoch here; it only proves the member is still who the session says (CSRF `r`).
   */
  policyEpoch: PolicyEpochReader;
};

const fail = (status: number, code: string, extra: Partial<ApprovalFailure> = {}): ApprovalFailure => ({ ok: false, status, code, ...extra });

export function createApprovalService(deps: ApprovalDeps) {
  const { key, now, ledger } = deps;

  /** `a` is the WORKSPACE epoch the page was rendered at (0 on the session token, which binds no approval); `r` is the member's revision (liveness only). */
  const csrfToken = (session: ApprovalSession, subject: string, epoch: number): string => `${CSRF_PREFIX}${sealClaims(CSRF_PURPOSE, {
    v: 2, u: session.userId, w: session.workspaceKey, r: session.authorizationRevision, a: epoch, s: subject, j: randomBytes(9).toString("base64url"),
    exp: Math.floor(now() / 1000) + CSRF_TTL_SECONDS,
  }, key)}`;
  /** Sealed by us, for this person, workspace, membership revision and subject, not expired. Returns its claims (the epoch is the caller's to compare). */
  function csrfClaims(session: ApprovalSession, subject: string, token: unknown): Record<string, unknown> | null {
    if (typeof token !== "string" || !token.startsWith(CSRF_PREFIX)) return null;
    const c = unsealClaims(CSRF_PURPOSE, token.slice(CSRF_PREFIX.length), key);
    return c && c.v === 2 && c.u === session.userId && c.w === session.workspaceKey && c.r === session.authorizationRevision && c.s === subject
      && typeof c.exp === "number" && c.exp * 1000 > now() ? c : null;
  }
  /** The workspace epoch, read ONCE by the caller. null (reader failed, no row, malformed) is a refusal the caller returns as is. */
  async function readEpoch(session: ApprovalSession): Promise<number | ApprovalFailure> {
    let epoch: number | null = null;
    try { epoch = await deps.policyEpoch(session.workspaceKey); } catch { epoch = null; }
    return typeof epoch === "number" && Number.isSafeInteger(epoch) && epoch >= 1 ? epoch : fail(503, "AUTHORITY_UNAVAILABLE", { retryAfterSeconds: AUTHORITY_RETRY_AFTER_SECONDS });
  }

  /** Who may approve: a signed-in owner or admin of a workspace in the cohort, on a paid plan. */
  function gate(session: ApprovalSession): ApprovalFailure | null {
    if (session.role !== "owner" && session.role !== "admin") return fail(403, "WORKFLOW_MCP_MEMBER_UNAVAILABLE");
    if (session.accessSource === "trial") return fail(402, "TRIAL_FEATURE_NOT_INCLUDED");
    if (workflowMcpCohortRefusal(session.workspaceKey, deps.env ?? process.env) !== null) return fail(404, "NOT_FOUND");
    return null;
  }

  async function limited(session: ApprovalSession): Promise<ApprovalFailure | null> {
    if (!deps.limiter) return null;
    try {
      const { limit, windowSeconds } = WORKFLOW_RATE_CLASSES.approval;
      const verdict = await deps.limiter.consume(bucketOf(["approval", session.workspaceKey, session.userId]), limit, windowSeconds);
      return verdict.allowed ? null : fail(429, "RATE_LIMITED", { retryAfterSeconds: verdict.retryAfterSeconds });
    } catch {
      return fail(503, "WORKFLOW_RATE_LIMIT_UNAVAILABLE");
    }
  }

  /** The plan the person is being asked about: the server's sealed record, the person's own, not expired. */
  function planFor(session: ApprovalSession, planId: unknown): { ok: true; claims: PlanClaims; purpose: string } | ApprovalFailure {
    if (typeof planId !== "string" || planId.length > 4096) return fail(400, "PLAN_INVALID");
    const opened = openPlan(planId, key, now());
    if (!opened.ok) return fail(opened.code === "PLAN_EXPIRED" ? 410 : 400, opened.code);
    const { claims } = opened;
    // Another person's plan, or another workspace's, reads exactly like an invalid one: nothing says it exists.
    if (claims.w !== session.workspaceKey || claims.u !== session.userId || typeof claims.pt !== "string") return fail(400, "PLAN_INVALID");
    return { ok: true, claims, purpose: claims.pt };
  }

  return {
    quoteFor,

    /** Show the plan, the quote and the cap the person may choose. Writes nothing (and is a POST like every other action: a GET approves nothing and shows nothing). */
    async describe(session: ApprovalSession, planId: unknown): Promise<{ ok: true; view: ApprovalView } | ApprovalFailure> {
      const blocked = gate(session) ?? await limited(session);
      if (blocked) return blocked;
      const plan = planFor(session, planId);
      if (!plan.ok) return plan;
      const { claims } = plan;
      // ONE read: the number shown, the number the CSRF token carries and (in approve) the number bound are this value.
      const epoch = await readEpoch(session);
      if (typeof epoch !== "number") return epoch;
      const quote = quoteFor(claims.pd, claims.d.length);
      // The sources come from the sealed plan's own ids and the person's own workspace: nothing else in the request can name one.
      const described = deps.sources ? await deps.sources.describe(session.workspaceKey, claims.d) : null;
      if (!described || !described.ok || described.sources.length !== claims.d.length || described.sources.some((s, i) => s.id !== claims.d[i])) return fail(503, "SOURCE_DETAILS_UNAVAILABLE");
      return {
        ok: true,
        view: {
          sources: described.sources,
          sourceSummary: {
            count: described.sources.length, totalBytes: described.sources.reduce((sum, s) => sum + s.bytes, 0),
            uploads: described.sources.filter((s) => s.origin === "upload").length, connectors: described.sources.filter((s) => s.origin === "connector").length,
          },
          quoteDigestShort: quote.digest.slice(0, 19),
          planDigest: claims.pd, mode: claims.m, purpose: plan.purpose, sourceCount: claims.d.length, documentIds: [...claims.d],
          planExpiresAt: new Date(claims.exp * 1000).toISOString(), quote,
          costCap: { min: quote.units, max: quote.units * COST_CAP_MAX_MULTIPLE, suggested: quote.units },
          ttlSecondsOptions: APPROVAL_TTL_OPTIONS_SECONDS, policyEpoch: epoch, workspaceKey: session.workspaceKey,
          csrf: csrfToken(session, claims.pd, epoch), scopes: ["compile:request"],
        },
      };
    },

    /** A token for the actions that name no plan (revoke). */
    async session(session: ApprovalSession): Promise<{ ok: true; csrf: string } | ApprovalFailure> {
      const blocked = gate(session) ?? await limited(session);
      return blocked ?? { ok: true, csrf: csrfToken(session, "session", 0) };
    },

    /**
     * Approve: one approval row, one receipt. `modelInput` is accepted so a caller can hand over whatever arrived with the request, and
     * is never read: nothing a model or client puts there changes the actor, the scope, the cost or the epoch.
     */
    async approve(session: ApprovalSession, input: { planId: unknown; costCapUnits: unknown; ttlSeconds: unknown; csrf: unknown; modelInput?: unknown }):
      Promise<{ ok: true; approvalReceiptId: string; quoteId: string; quoteDigest: string; planDigest: string; expiresAt: string; costCapUnits: number } | ApprovalFailure> {
      const blocked = gate(session) ?? await limited(session);
      if (blocked) return blocked;
      const plan = planFor(session, input.planId);
      if (!plan.ok) return plan;
      const { claims } = plan;
      // ONE read per approval. The token must have been issued at exactly this epoch (page = bind), and this same value is what gets bound.
      const epoch = await readEpoch(session);
      if (typeof epoch !== "number") return epoch;
      const issued = csrfClaims(session, claims.pd, input.csrf);
      if (!issued) return fail(403, "CSRF_INVALID");
      if (issued.a !== epoch) return fail(409, "POLICY_EPOCH_CHANGED");
      const ttl = input.ttlSeconds;
      if (typeof ttl !== "number" || !APPROVAL_TTL_OPTIONS_SECONDS.includes(ttl as never)) return fail(400, "APPROVAL_TTL_INVALID");
      const quote = quoteFor(claims.pd, claims.d.length);
      const cap = input.costCapUnits;
      if (typeof cap !== "number" || !Number.isSafeInteger(cap) || cap < quote.units) return fail(400, "COST_CAP_BELOW_QUOTE");
      if (cap > quote.units * COST_CAP_MAX_MULTIPLE) return fail(400, "COST_CAP_ABOVE_LIMIT");
      const nowMs = now();
      const bound = bindApproval({
        plan: { planDigest: claims.pd, quotedUnits: quote.units, destination: `workflow-compile:${claims.pd.slice(7, 23)}`, workspaceKey: session.workspaceKey, documentIds: claims.d, state: "AWAITING_APPROVAL" },
        session: { actorUserId: session.userId, policyEpoch: epoch, nowMs },
        decision: { granted: true, costCapUnits: cap, ttlMs: Math.min(ttl * 1000, APPROVAL_MAX_TTL_MS) },
        modelInput: input.modelInput,
      });
      if (!bound.ok) return fail(400, bound.code);
      const extended: ApprovedBinding = { ...bound.binding, documentIds: [...claims.d], quoteId: quote.id, purposeDigest: claims.pp } as ApprovalBinding as ApprovedBinding;
      const { record, token } = issueApproval(extended);
      // The security record first: no approval exists that the audit does not know about.
      const audited = await auditRequired(deps.audit, { event: "approval_issued", phase: "attempt", workspaceKey: session.workspaceKey, actor: session.userId, code: "OK", ref: record.tokenHash.slice(0, 32) });
      if (!audited) return fail(503, "WORKFLOW_AUDIT_UNAVAILABLE");
      try {
        await storeApproval(ledger, record);
      } catch {
        return fail(503, "WORKFLOW_STATE_STORE_UNAVAILABLE");
      }
      await auditOutcome(deps.audit, { event: "approval_issued", workspaceKey: session.workspaceKey, actor: session.userId, state: "accepted", code: "OK", ref: record.tokenHash.slice(0, 32) });
      return { ok: true, approvalReceiptId: receiptOfToken(token), quoteId: quote.id, quoteDigest: quote.digest, planDigest: claims.pd, expiresAt: new Date(extended.expiresAtMs).toISOString(), costCapUnits: cap };
    },

    /**
     * W35-55: allow an agent to scan a source root. The receipt (a sealed root grant) is returned once, in the response body, and is never stored:
     * it is bound to this person, this workspace and the workspace's policy epoch now, and expires. It lets scan_sources LIST the sources this
     * person may read; it names no path and opens no content. Only the `library` root exists.
     */
    async grantRoot(session: ApprovalSession, input: { kind: unknown; ttlSeconds: unknown; csrf: unknown }):
      Promise<{ ok: true; rootGrantId: string; kind: RootKind; expiresAt: string; policyEpoch: number } | ApprovalFailure> {
      // The tools these roots serve are off unless their own flag is on: the screen does not exist then.
      if (!workflowSourcesEnabled(deps.env ?? process.env)) return fail(404, "NOT_FOUND");
      const blocked = gate(session) ?? await limited(session);
      if (blocked) return blocked;
      if (!csrfClaims(session, "session", input.csrf)) return fail(403, "CSRF_INVALID");
      if (typeof input.kind !== "string" || !(ROOT_KINDS as readonly string[]).includes(input.kind)) return fail(400, "ROOT_KIND_INVALID");
      const ttl = input.ttlSeconds;
      if (typeof ttl !== "number" || !ROOT_GRANT_TTL_OPTIONS_SECONDS.includes(ttl as never)) return fail(400, "ROOT_TTL_INVALID");
      const epoch = await readEpoch(session);
      if (typeof epoch !== "number") return epoch;
      const sealed = sealRootGrant({ key, now: now(), workspaceKey: session.workspaceKey, userId: session.userId, kind: input.kind as RootKind, epoch, ttlSeconds: ttl });
      const ref = rootGrantRef(sealed.id);
      // The record first: no grant leaves that the audit does not know about.
      if (!await auditRequired(deps.audit, { event: "source_root_granted", phase: "attempt", workspaceKey: session.workspaceKey, actor: session.userId, code: "OK", ref })) return fail(503, "WORKFLOW_AUDIT_UNAVAILABLE");
      await auditOutcome(deps.audit, { event: "source_root_granted", workspaceKey: session.workspaceKey, actor: session.userId, state: "accepted", code: "OK", ref });
      return { ok: true, rootGrantId: sealed.id, kind: input.kind as RootKind, expiresAt: new Date(sealed.expiresAt).toISOString(), policyEpoch: epoch };
    },

    /** Deny: nothing is stored but the audit row. */
    async deny(session: ApprovalSession, input: { planId: unknown; csrf: unknown }): Promise<{ ok: true } | ApprovalFailure> {
      const blocked = gate(session) ?? await limited(session);
      if (blocked) return blocked;
      const plan = planFor(session, input.planId);
      if (!plan.ok) return plan;
      // A denial binds nothing: it needs a token this person was given for this plan, not a current epoch (and it works while the reader is down).
      if (!csrfClaims(session, plan.claims.pd, input.csrf)) return fail(403, "CSRF_INVALID");
      if (!await auditRequired(deps.audit, { event: "approval_denied", workspaceKey: session.workspaceKey, actor: session.userId, state: "refused", code: "APPROVAL_DENIED", ref: createHash("sha256").update(plan.claims.pd).digest("hex").slice(0, 32) })) {
        return fail(503, "WORKFLOW_AUDIT_UNAVAILABLE");
      }
      return { ok: true };
    },

    /** Revoke an approval that has not been used: an append-only mark the request path checks first. A used approval cannot be revoked here (cancel the job). */
    async revoke(session: ApprovalSession, input: { receiptId: unknown; csrf: unknown }): Promise<{ ok: true; alreadyUsed: boolean } | ApprovalFailure> {
      const blocked = gate(session) ?? await limited(session);
      if (blocked) return blocked;
      // Taking an approval back must always work: it needs no epoch, so a reader that is down never traps a person's approval.
      if (!csrfClaims(session, "session", input.csrf)) return fail(403, "CSRF_INVALID");
      const receipt = input.receiptId;
      if (typeof receipt !== "string" || !new RegExp(`^${RECEIPT_PREFIX}[A-Za-z0-9_-]{32,64}$`).test(receipt)) return fail(400, "APPROVAL_INVALID");
      const hash = approvalTokenHash(tokenOfReceipt(receipt));
      // Only the person who gave the approval may take it back; another person's receipt reads as unknown.
      const record = await ledger.transact((s) => s.approvals[hash]);
      if (!record || record.binding.workspaceKey !== session.workspaceKey || record.binding.actor !== session.userId) return fail(400, "APPROVAL_INVALID");
      if (!await auditRequired(deps.audit, { event: "approval_revoked", phase: "attempt", workspaceKey: session.workspaceKey, actor: session.userId, code: "APPROVAL_REVOKED", ref: hash.slice(0, 32) })) {
        return fail(503, "WORKFLOW_AUDIT_UNAVAILABLE");
      }
      try {
        await deps.tombstones.revoke("approval_token", approvalRevocationRef(hash), "REVOKED_BY_PERSON", session.workspaceKey);
      } catch {
        return fail(503, "WORKFLOW_STATE_STORE_UNAVAILABLE");
      }
      return { ok: true, alreadyUsed: record.state === "consumed" };
    },
  };
}
export type ApprovalService = ReturnType<typeof createApprovalService>;
