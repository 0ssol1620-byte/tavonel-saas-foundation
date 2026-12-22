import { createHash, randomBytes } from "node:crypto";
import { CORPUS_MAX_DOCUMENTS } from "./compile-limits";
import { canonical, sha256 } from "./native-world-reduction-contract";

/*
  W35-08: what a human approval of a compile job binds, and the rules for using it once.

  The approval binds exactly: plan digest, quoted units, cost cap, destination, source scope, policy epoch,
  actor and expiry. Changing any one of them is a different binding and needs a new approval. It is consumed once;
  the same request retried (same logical key) is a replay of that one consumption, not a second use.

  Trust boundary. The binding is built from three server-held inputs: the stored plan, the authenticated
  session (actor, epoch, clock), and the decision the person made in the trusted approval UI (the cap).
  Whatever a model or client put in the tool call is `modelInput`; it is accepted so that the caller can
  hand the raw object over, and it is never read. An actor or a cost in it changes nothing.

  The token is returned once at issue and only its hash is stored; nothing here logs or returns it again.
*/

export const APPROVAL_SCHEMA = "tavonel.v35.job_approval.v1" as const;
/**
 * The schema id a NON-money consumer (the world transfer, W35-15) binds its approvals with. The compile path never accepts it and a
 * non-money consumer never accepts APPROVAL_SCHEMA: `verifyApprovalUse` judges the schema first, before anything else about the approval.
 */
export const OPERATION_APPROVAL_SCHEMA = "tavonel.v35.operation_approval.v1" as const;
export const APPROVAL_MAX_TTL_MS = 60 * 60 * 1000;
const DIGEST = /^sha256:[a-f0-9]{64}$/;
// The shapes the store's own enqueue accepts; an approval for anything else would be burnt on a refusal.
const USER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const CANONICAL_DOCUMENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export type ApprovalBinding = Readonly<{
  schema: typeof APPROVAL_SCHEMA;
  planDigest: string;
  /** Integer credits the stored plan quoted; the only amount a job may be accepted for. */
  quotedUnits: number;
  /** Integer credits the person allows this job to spend at most. */
  costCapUnits: number;
  destination: string;
  workspaceKey: string;
  /** sha256 over workspace + sorted document ids. */
  scopeDigest: string;
  policyEpoch: number;
  actor: string;
  expiresAtMs: number;
}>;

export type ApprovalRefusal =
  | "APPROVAL_INPUT_INVALID" | "PLAN_NOT_APPROVABLE" | "APPROVAL_NOT_GRANTED" | "COST_CAP_BELOW_QUOTE"
  | "APPROVAL_UNKNOWN" | "APPROVAL_EXPIRED" | "APPROVAL_BINDING_MISMATCH" | "APPROVAL_ACTOR_MISMATCH"
  | "POLICY_EPOCH_CHANGED" | "APPROVAL_ALREADY_CONSUMED";

export function scopeDigestOf(workspaceKey: string, documentIds: readonly string[]): string {
  return sha256(canonical({ workspaceKey, documentIds: [...new Set(documentIds)].sort() }));
}

/** What every consumer's binding must carry for the shared one-use rules (schema, actor, epoch, expiry); a consumer adds its own fields. */
export type OperationBinding = Readonly<{ schema: string; workspaceKey: string; policyEpoch: number; actor: string; expiresAtMs: number }>;

export const bindingDigest = <B extends Readonly<{ schema: string }>>(binding: B): string => sha256(canonical(binding));

const isUnits = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 1;

/** The stored plan the approval is for. Read from the server's own record, never from the call. */
export type TrustedPlan = Readonly<{
  planDigest: string;
  quotedUnits: number;
  destination: string;
  workspaceKey: string;
  documentIds: readonly string[];
  /** Must be AWAITING_APPROVAL: preflight finished and nothing was approved yet. */
  state: string;
}>;
export type TrustedSession = Readonly<{ actorUserId: string; policyEpoch: number; nowMs: number }>;
/** What the person chose in the trusted UI. */
export type HumanDecision = Readonly<{ granted: boolean; costCapUnits: number; ttlMs: number }>;

export function bindApproval(input: {
  plan: TrustedPlan; session: TrustedSession; decision: HumanDecision;
  /** Accepted and ignored on purpose: a model-supplied actor or cost has no say. */
  modelInput?: unknown;
}): { ok: true; binding: ApprovalBinding; digest: string } | { ok: false; code: ApprovalRefusal } {
  const { plan, session, decision } = input;
  if (plan.state !== "AWAITING_APPROVAL") return { ok: false, code: "PLAN_NOT_APPROVABLE" };
  if (!DIGEST.test(plan.planDigest) || !isUnits(plan.quotedUnits) || !plan.destination || !plan.documentIds.length
    // The real limit of one job (the store refuses more after the approval would be burnt): fail closed above it.
    || new Set(plan.documentIds).size > CORPUS_MAX_DOCUMENTS
    || !plan.documentIds.every((id) => CANONICAL_DOCUMENT_ID.test(id)) || !USER_ID.test(session.actorUserId)
    || !isUnits(session.policyEpoch) || !session.actorUserId || !Number.isSafeInteger(session.nowMs)
    || !isUnits(decision.costCapUnits) || !Number.isSafeInteger(decision.ttlMs) || decision.ttlMs < 1
    || decision.ttlMs > APPROVAL_MAX_TTL_MS) return { ok: false, code: "APPROVAL_INPUT_INVALID" };
  if (decision.granted !== true) return { ok: false, code: "APPROVAL_NOT_GRANTED" };
  if (decision.costCapUnits < plan.quotedUnits) return { ok: false, code: "COST_CAP_BELOW_QUOTE" };
  const binding: ApprovalBinding = {
    schema: APPROVAL_SCHEMA, planDigest: plan.planDigest, quotedUnits: plan.quotedUnits, costCapUnits: decision.costCapUnits,
    destination: plan.destination, workspaceKey: plan.workspaceKey,
    scopeDigest: scopeDigestOf(plan.workspaceKey, plan.documentIds),
    policyEpoch: session.policyEpoch, actor: session.actorUserId, expiresAtMs: session.nowMs + decision.ttlMs,
  };
  return { ok: true, binding, digest: bindingDigest(binding) };
}

export type ApprovalRecord<B extends OperationBinding = ApprovalBinding> = {
  approvalId: string;
  tokenHash: string;
  binding: B;
  bindingDigest: string;
  state: "issued" | "consumed";
  /** The logical key of the one request that consumed it. */
  consumedBy: string | null;
};

export const approvalTokenHash = (token: string): string => createHash("sha256").update(`tavonel-approval-token/1\n${token}`).digest("hex");

export function issueApproval<B extends OperationBinding = ApprovalBinding>(binding: B, random: (size: number) => Buffer = randomBytes): { record: ApprovalRecord<B>; token: string } {
  const token = `apv_${random(24).toString("base64url")}`;
  return {
    token,
    record: { approvalId: `apid_${random(12).toString("hex")}`, tokenHash: approvalTokenHash(token), binding, bindingDigest: bindingDigest(binding), state: "issued", consumedBy: null },
  };
}

/**
 * May this presented binding use this approval now? Pure. Consumption is a separate, atomic write by
 * the caller; `replayOf` is the logical key that already consumed it, so its own retry still passes.
 *
 * `schema` is the one kind of approval this consumer accepts (the compile path: the default). An approval whose stored binding,
 * or whose presented binding, carries any other schema is APPROVAL_BINDING_MISMATCH, judged before the actor, the expiry, the
 * epoch and the consumed-by key, so neither kind can use, or replay, the other's.
 */
export function verifyApprovalUse<B extends OperationBinding = ApprovalBinding>(
  record: ApprovalRecord<B> | undefined,
  presented: B,
  context: { principal: string; nowMs: number; currentPolicyEpoch: number; logicalKey: string },
  schema: string = APPROVAL_SCHEMA,
): { ok: true; replay: boolean } | { ok: false; code: ApprovalRefusal; changed?: string[] } {
  if (!record) return { ok: false, code: "APPROVAL_UNKNOWN" };
  if (record.binding.schema !== schema) return { ok: false, code: "APPROVAL_BINDING_MISMATCH", changed: ["schema"] };
  const fields = new Set([...Object.keys(record.binding), ...Object.keys(presented)]);
  // By VALUE for an object or an array (W35-08e): a consumer's extra field may be a list (the Workflow MCP's documentIds) and each ledger transaction
  // holds its own copy of the stored record, so `!==` never matched. A changed, added or removed element or field still differs, and the digest is checked below.
  const same = (a: unknown, b: unknown) => a === b || (typeof a === "object" && a !== null && typeof b === "object" && b !== null && Array.isArray(a) === Array.isArray(b) && canonical(a) === canonical(b));
  const changed = [...fields].filter((field) => !same((presented as Record<string, unknown>)[field], (record.binding as Record<string, unknown>)[field]));
  if (changed.length > 0 || bindingDigest(presented) !== record.bindingDigest) {
    return { ok: false, code: "APPROVAL_BINDING_MISMATCH", changed };
  }
  if (record.binding.actor !== context.principal) return { ok: false, code: "APPROVAL_ACTOR_MISMATCH" };
  if (record.state === "consumed") {
    return record.consumedBy === context.logicalKey ? { ok: true, replay: true } : { ok: false, code: "APPROVAL_ALREADY_CONSUMED" };
  }
  // A clock that is not a finite number cannot show the approval is still valid: fail closed as expired.
  if (typeof context.nowMs !== "number" || !Number.isFinite(context.nowMs) || context.nowMs >= record.binding.expiresAtMs) return { ok: false, code: "APPROVAL_EXPIRED" };
  if (context.currentPolicyEpoch !== record.binding.policyEpoch) return { ok: false, code: "POLICY_EPOCH_CHANGED" };
  return { ok: true, replay: false };
}
