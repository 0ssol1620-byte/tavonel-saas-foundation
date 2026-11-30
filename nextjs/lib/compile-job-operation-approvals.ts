import { type ApprovalRecord, type ApprovalRefusal, OPERATION_APPROVAL_SCHEMA, type OperationBinding, bindingDigest, verifyApprovalUse } from "./compile-job-approval";

/*
  W35-08b: the port for approvals of NON-money operations (the world transfer of W35-15). It is NOT a ledger and holds no money:
  no quote, no cap, no reserve, no entry in foundation_job_*. The compile path (`createJobFromApprovedPlan`) and this port can
  never use each other's approvals: the schema id differs (tavonel.v35.job_approval.v1 vs tavonel.v35.operation_approval.v1),
  the tables differ, and each side refuses the other's schema (the compile verifier, the CHECKs of both tables).

  Contract (the same in memory and in SQL; the differential test runs both):
    issue    store an issued approval. Refused: another schema (APPROVAL_BINDING_MISMATCH), a malformed record or a binding that
             carries a money field (APPROVAL_INPUT_INVALID), a token or approval id that already exists (APPROVAL_EXISTS).
    get      the stored record, or undefined.
    consume  verify like W35-08's `verifyApprovalUse` (same order and codes) with the operation schema, then the one-approval-per-
             consumer rule, then consume atomically. ok:true replay:false for exactly ONE consumer of an approval; the same
             consumer asking again gets ok:true replay:true; any other consumer gets APPROVAL_ALREADY_CONSUMED; a consumer that
             already holds a DIFFERENT approval gets CONSUMER_HAS_APPROVAL (review D14: one approval per transfer).
  `consumerKey` is the opaque key of the consumer (the transfer's approval logical key). Which operations exist is a CHECK of the table.
*/

export const OPERATION_KINDS = ["world_transfer"] as const;
export type OperationKind = (typeof OPERATION_KINDS)[number];
/** What a non-money consumer binds: the shared one-use fields plus its kind. No money field is allowed (the port refuses `quotedUnits` and `costCapUnits`). */
export type OperationApprovalBinding = OperationBinding & Readonly<{ kind: OperationKind }>;
export type OperationApprovalRecord = ApprovalRecord<OperationApprovalBinding>;

export type OperationApprovalRefusal = ApprovalRefusal | "APPROVAL_EXISTS" | "CONSUMER_HAS_APPROVAL";
export type IssueResult = { ok: true } | { ok: false; code: OperationApprovalRefusal };
export type ConsumeRequest = {
  tokenHash: string;
  /** The consumer's opaque key; the approval is consumed BY it. */
  consumerKey: string;
  /** The binding the caller presents (must equal the stored one). */
  presented: OperationApprovalBinding;
  nowMs: number;
  currentPolicyEpoch: number;
  principal: string;
};
export type ConsumeResult = { ok: true; replay: boolean } | { ok: false; code: OperationApprovalRefusal };

export interface TransferApprovalPort {
  issue(record: OperationApprovalRecord): Promise<IssueResult>;
  get(tokenHash: string): Promise<OperationApprovalRecord | undefined>;
  consume(request: ConsumeRequest): Promise<ConsumeResult>;
}

const HASH = /^[a-f0-9]{64}$/;
const APPROVAL_ID = /^apid_[a-f0-9]{1,64}$/;
const DIGEST = /^sha256:[a-f0-9]{64}$/;
const isName = (value: unknown): value is string => typeof value === "string" && value.length >= 1 && value.length <= 200;
const isPositiveInteger = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 1;

/** The rules every port applies before it stores anything (the database re-checks them: its own function and CHECKs). */
export function validateIssue(record: OperationApprovalRecord): IssueResult {
  const b = record?.binding as Record<string, unknown> | undefined;
  if (!record || typeof record !== "object" || !b || typeof b !== "object" || Array.isArray(b)) return { ok: false, code: "APPROVAL_INPUT_INVALID" };
  if (b.schema !== OPERATION_APPROVAL_SCHEMA) return { ok: false, code: "APPROVAL_BINDING_MISMATCH" };
  const bad = !HASH.test(String(record.tokenHash)) || !APPROVAL_ID.test(String(record.approvalId)) || !DIGEST.test(String(record.bindingDigest))
    || record.state !== "issued" || record.consumedBy !== null || b.kind !== "world_transfer" || !isName(b.workspaceKey) || !isName(b.actor)
    || "quotedUnits" in b || "costCapUnits" in b || !isPositiveInteger(b.expiresAtMs) || !isPositiveInteger(b.policyEpoch)
    // a digest that is not the digest of the binding could never be presented: refuse it at the door
    || bindingDigest(record.binding) !== record.bindingDigest;
  return bad ? { ok: false, code: "APPROVAL_INPUT_INVALID" } : { ok: true };
}

const validConsumer = (request: ConsumeRequest) => typeof request.consumerKey === "string" && request.consumerKey.length >= 1 && request.consumerKey.length <= 300
  && typeof request.principal === "string" && !!request.presented && typeof request.presented === "object";

/** The reference implementation: what the SQL port must equal. Synchronous inside, so each call is atomic. */
export function createMemoryTransferApprovals(): TransferApprovalPort & { all(): OperationApprovalRecord[] } {
  const records = new Map<string, OperationApprovalRecord>();
  return {
    all: () => [...records.values()].map((r) => structuredClone(r)),
    async issue(record) {
      const checked = validateIssue(record);
      if (!checked.ok) return checked;
      if (records.has(record.tokenHash) || [...records.values()].some((r) => r.approvalId === record.approvalId)) return { ok: false, code: "APPROVAL_EXISTS" };
      records.set(record.tokenHash, structuredClone(record));
      return { ok: true };
    },
    async get(tokenHash) {
      const record = records.get(tokenHash);
      return record ? structuredClone(record) : undefined;
    },
    async consume(request) {
      if (!validConsumer(request)) return { ok: false, code: "APPROVAL_INPUT_INVALID" };
      const record = records.get(request.tokenHash);
      const verdict = verifyApprovalUse(record, request.presented, { principal: request.principal, nowMs: request.nowMs, currentPolicyEpoch: request.currentPolicyEpoch, logicalKey: request.consumerKey }, OPERATION_APPROVAL_SCHEMA);
      if (!verdict.ok) return { ok: false, code: verdict.code };
      if (verdict.replay) return { ok: true, replay: true };
      if ([...records.values()].some((r) => r.consumedBy === request.consumerKey && r.tokenHash !== request.tokenHash)) return { ok: false, code: "CONSUMER_HAS_APPROVAL" };
      records.set(request.tokenHash, { ...record!, state: "consumed", consumedBy: request.consumerKey });
      return { ok: true, replay: false };
    },
  };
}

/** The three service_role RPCs the SQL port needs (supabase-js `rpc` in production, NOT built here; PGlite and psql in the tests). */
export type OperationApprovalRpc = {
  issue(arg: { record: OperationApprovalRecord }): Promise<unknown>;
  get(arg: { tokenHash: string }): Promise<unknown>;
  consume(arg: { tokenHash: string; consumerKey: string; presented: unknown; presentedDigest: string; principal: string; nowMs: number; policyEpoch: number }): Promise<unknown>;
};

export function createSqlTransferApprovals(rpc: OperationApprovalRpc): TransferApprovalPort {
  return {
    async issue(record) {
      const checked = validateIssue(record); // the same door as the memory port; the function and the CHECKs re-check
      if (!checked.ok) return checked;
      return (await rpc.issue({ record })) as IssueResult;
    },
    async get(tokenHash) {
      const row = (await rpc.get({ tokenHash })) as OperationApprovalRecord | null;
      return row ?? undefined;
    },
    async consume(request) {
      if (!validConsumer(request)) return { ok: false, code: "APPROVAL_INPUT_INVALID" };
      return (await rpc.consume({
        tokenHash: request.tokenHash, consumerKey: request.consumerKey, presented: request.presented, presentedDigest: bindingDigest(request.presented),
        principal: request.principal, nowMs: request.nowMs, policyEpoch: request.currentPolicyEpoch,
      })) as ConsumeResult;
    },
  };
}
