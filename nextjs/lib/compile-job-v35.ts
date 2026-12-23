import { CORPUS_MAX_DOCUMENTS } from "./compile-limits";
import { type LedgerViolation, checkLedgerInvariants } from "./compile-job-v35-invariants";
import { canonical, sha256 } from "./native-world-reduction-contract";
import {
  APPROVAL_SCHEMA, CANONICAL_DOCUMENT_ID, type ApprovalBinding, type ApprovalRecord, type ApprovalRefusal, approvalTokenHash, bindingDigest, scopeDigestOf, verifyApprovalUse,
} from "./compile-job-approval";
import {
  V35_COMPLETE, V35_TERMINAL, type V35State, projectV35State, storeTargetFor,
} from "./compile-job-v35-state";
import {
  type CompileJob, type CompileJobResult, advanceCompileJob, enqueueCompileJob, readCompileJob,
} from "./compile-job-store";

/*
  W35-08: job authority on top of the existing durable compile store. This is the interface the workflow
  MCP lane (W35-03) calls: createJobFromApprovedPlan, readJobStatus, cancelJob. Nothing here is a second
  queue. The job row, its states and its idempotent enqueue stay in `compile-job-store`; this module adds
  what the store has no column for -- the consumed approval, the one accepted-unit charge, per-unit
  spend against a cap, revalidation around async work, and settlement -- as a ledger behind `LedgerPort`.

  Atomicity. Every ledger change is one `transact` (all or nothing). A crash can therefore only fall
  BETWEEN steps, and each step is idempotent on the logical key, so a replay resumes where the first
  attempt stopped: approval consumed -> authority re-read -> accepted units reserved -> job enqueued ->
  bound to the job -> queued. The store's own enqueue key makes "enqueue happened, reply lost" land on
  the same row.

  The job never moves an active pointer: there is no pointer port here, no activation call, and a
  finished job reports `activation: "not_activated"`. Activation is the release path's separate CAS.
*/

export const JOB_OPERATION = "create_job_from_approved_plan" as const;
/** How many client keys of purely REJECTED requests one principal may leave pinned; older ones are evicted first. */
export const MAX_REJECTED_PINS_PER_PRINCIPAL = 256;
const CLIENT_KEY = /^[A-Za-z0-9_-]{16,128}$/;
/** Exactly the shape the database constraint on candidate_manifest_digest accepts. */
/** A unit id is a short plain token: never a name that lives on Object.prototype, never lookalike or control characters. */
const UNIT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const PROTOTYPE_NAMES = new Set([...Object.getOwnPropertyNames(Object.prototype), "prototype"]);
const validUnitId = (id: unknown): id is string => typeof id === "string" && UNIT_ID.test(id) && !PROTOTYPE_NAMES.has(id);
const unitReply = (unit: UnitRecord): { accepted: boolean; code: string } =>
  ({ accepted: unit.outcome === "accepted", code: unit.code ?? (unit.outcome === "accepted" ? "OK" : unit.outcome.toUpperCase()) });
const unitOf = (intent: Intent, id: string): UnitRecord | undefined => (Object.hasOwn(intent.units, id) ? intent.units[id] : undefined);
const CANDIDATE_DIGEST = /^sha256:[a-f0-9]{64}$/;

// ---- ports ------------------------------------------------------------------------------------------------------

export type JobStorePort = {
  enqueue: (input: Parameters<typeof enqueueCompileJob>[0]) => ReturnType<typeof enqueueCompileJob>;
  read: (workspaceKey: string, jobId: string) => Promise<CompileJobResult<CompileJob>>;
  advance: (input: Parameters<typeof advanceCompileJob>[0]) => ReturnType<typeof advanceCompileJob>;
};
/** The deployed store. Tests and W35-03's tests inject a fake with the same three functions. */
export const defaultJobStorePort: JobStorePort = { enqueue: enqueueCompileJob, read: readCompileJob, advance: advanceCompileJob };

export type AuthorityPhase = "before_source_read" | "before_core" | "after_core" | "before_persist";
export type AuthorityPort = {
  /** Current policy epoch of the workspace; null when it cannot be read (the caller retries, never guesses). */
  policyEpoch(workspaceKey: string): Promise<number | null>;
  /** Source permission + grant check. `jobId` is null before the job exists. */
  sourceAccess(ctx: { phase: AuthorityPhase; jobId: string | null; workspaceKey: string; actor: string; documentIds: readonly string[] }): Promise<"allow" | "deny" | "unavailable">;
};

export type LedgerEntry = { seq: number; logicalKey: string; kind: "reserve" | "incur" | "reservation_release" | "overage_incurred"; units: number; ref: string };
/** `code` is the reply the winning completion gave; every later completion of the unit repeats it verbatim. */
type UnitRecord = { maxUnits: number; actualUnits: number | null; code?: string; outcome: "open" | "accepted" | "discarded_revoked" | "discarded_cancelled" | "discarded_held" | "overrun" };
/** `atSeq`: how long the ledger was when the job settled. Nothing that adds exposure may carry a later sequence number. */
export type Settlement = { acceptedUnits: number; incurredUnits: number; releasedUnits: number; overageUnits: number; atSeq?: number };
export type Intent = {
  logicalKey: string; principal: string; requestDigest: string; approvalTokenHash: string; binding: ApprovalBinding;
  workspaceKey: string; documentIds: string[]; acceptedUnits: number; capUnits: number;
  authorizationRevision: number; connectorViewerEnabled: boolean;
  step: "begun" | "reserved" | "enqueued" | "awaiting" | "queued" | "stopped";
  jobId: string | null; heldCode: string | null; failCode: string | null; cancelRequested: boolean;
  candidateDigest: string | null; units: Record<string, UnitRecord>; settlement: Settlement | null;
};
export type LedgerState = {
  /** scoped client key -> the digest it was first seen with and who owns it (insertion order = age). */
  approvals: Record<string, ApprovalRecord>; clientKeys: Record<string, { digest: string; principal: string }>;
  intents: Record<string, Intent>; jobOwner: Record<string, string>; entries: LedgerEntry[];
};
/** The durable boundary. A SQL implementation is one serializable transaction per call (see evidence). */
export type LedgerPort = { transact<T>(fn: (state: LedgerState) => T): Promise<T> };

export const emptyLedgerState = (): LedgerState => ({ approvals: {}, clientKeys: {}, intents: {}, jobOwner: {}, entries: [] });

/** Thrown by the in-memory ledger for a transaction whose result would break a money invariant; nothing is committed. */
export class LedgerInvariantError extends Error {
  constructor(readonly violations: LedgerViolation[]) { super(`LEDGER_INVARIANT_VIOLATED: ${violations.map((v) => `${v.invariant} ${v.detail}`).join("; ")}`); }
}

/**
 * In-memory ledger: copy, run, commit only on success, so a throw inside `fn` leaves nothing behind.
 * It audits itself: a transaction whose result breaks a money invariant (compile-job-v35-invariants) is not
 * committed and throws. `enforce: false` is for a test that builds a deliberately corrupt state.
 */
export function createMemoryLedger(initial: LedgerState = emptyLedgerState(), options: { enforce?: boolean } = {}): LedgerPort & { snapshot(): LedgerState; audit(): LedgerViolation[] } {
  const enforce = options.enforce ?? true;
  let state = initial;
  return {
    async transact(fn) {
      const draft = structuredClone(state);
      const result = fn(draft);
      if (enforce) { const violations = checkLedgerInvariants(draft); if (violations.length > 0) throw new LedgerInvariantError(violations); }
      state = draft;
      return result;
    },
    snapshot: () => structuredClone(state),
    audit: () => checkLedgerInvariants(state),
  };
}

// ---- envelope ---------------------------------------------------------------------------------------------------

export type JobEnvelope = {
  state: V35State | "UNKNOWN";
  code: string;
  safe_message: string;
  retryable: boolean;
  job_id: string | null;
  current_policy_epoch: number | null;
  activation: "not_activated";
  charge: { accepted_units: number; incurred_units: number; cap_units: number; released_units: number | null; overage_units: number | null; settlement: "pending" | "settled" | "none" | "unreconciled" };
  candidate_digest: string | null;
};

const MESSAGES: Record<string, string> = {
  OK: "Done.",
  APPROVAL_BINDING_MISMATCH: "This approval was for something different. Approve the changed request again.",
  APPROVAL_EXPIRED: "The approval expired. Approve again.",
  APPROVAL_ALREADY_CONSUMED: "This approval was already used for a different request.",
  APPROVAL_ACTOR_MISMATCH: "This approval belongs to another person.",
  APPROVAL_UNKNOWN: "No such approval.",
  POLICY_EPOCH_CHANGED: "Permissions changed since you approved. Review and approve again.",
  IDEMPOTENCY_CONFLICT: "This request key was already used for a different request.",
  COST_CAP_EXCEEDED: "The cost limit you approved would be exceeded, so work stopped. Nothing beyond it was spent.",
  COMPILE_SOURCE_AUTHORITY_REVOKED: "Access to a source was removed, so work stopped at a safe point.",
  AUTHORITY_UNAVAILABLE: "Permissions could not be checked right now. Try again.",
  REQUEST_INVALID: "The request is not valid.",
  JOB_NOT_FOUND: "No such job.",
  JOB_ALREADY_SETTLED: "The job already finished and cannot be cancelled.",
  ACCEPTED_UNITS_NOT_APPROVED: "The amount to accept does not match what you approved.",
  NO_ACCEPTED_WORK: "No work was accepted, so there is no result to keep.",
  LEDGER_UNRECONCILED: "The job finished outside the cost ledger, so its cost could not be reconciled and nothing was released.",
  UNIT_ID_INVALID: "That unit id is not allowed.",
};
const safe = (code: string) => MESSAGES[code] ?? "The job stopped. See its status for the code.";

// ---- controller -------------------------------------------------------------------------------------------------

export type CreateJobRequest = {
  /** The authenticated principal, supplied by the server. */
  principal: string;
  clientKey: string;
  approvalToken: string;
  presented: ApprovalBinding;
  documentIds: readonly string[];
  /** Units the stored plan quoted; read from the plan record by the caller, never from a model. */
  acceptedUnits: number;
  authorizationRevision: number;
  connectorViewerEnabled: boolean;
};

type Begin =
  | { ok: true; logicalKey: string }
  | { ok: false; code: ApprovalRefusal | "IDEMPOTENCY_CONFLICT" | "REQUEST_INVALID" };

const sum = (values: Iterable<number>) => { let total = 0; for (const value of values) total += value; return total; };
const openUnits = (intent: Intent) => Object.values(intent.units).filter((unit) => unit.outcome === "open");
const reservedUnits = (state: LedgerState, key: string) => sum(state.entries.filter((e) => e.logicalKey === key && e.kind === "reserve").map((e) => e.units));
const isUnits = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 1;

/**
 * Why this job may take on no more exposure (a new unit, a reserve), or null while it may. Always evaluated INSIDE the
 * transaction that would add the exposure, on the row as that transaction sees it: a check made before an async wait
 * says nothing about the job after it. A hold's own code is returned as is; a stopped job is JOB_NOT_RUNNING; a job
 * that is settled and otherwise unflagged (the store completed it) is JOB_SETTLED.
 */
function closedReason(row: Intent): string | null {
  if (row.heldCode) return row.heldCode;
  if (row.cancelRequested || row.failCode || row.candidateDigest !== null) return "JOB_NOT_RUNNING";
  if (row.settlement) return "JOB_SETTLED";
  return null;
}

function push(state: LedgerState, logicalKey: string, kind: LedgerEntry["kind"], units: number, ref: string) {
  if (state.entries.some((e) => e.logicalKey === logicalKey && e.kind === kind && e.ref === ref)) return;
  state.entries.push({ seq: state.entries.length + 1, logicalKey, kind, units, ref });
}

/** Reconcile incurred against accepted once there is no work in flight. Releases unspent reservation; never a refund. */
function settle(state: LedgerState, key: string): Settlement | null {
  const intent = state.intents[key]!;
  if (intent.settlement) return intent.settlement;
  if (openUnits(intent).length > 0) return null;
  const acceptedUnits = reservedUnits(state, key);
  const incurredUnits = sum(Object.values(intent.units).map((unit) => unit.actualUnits ?? 0));
  const releasedUnits = Math.max(0, acceptedUnits - incurredUnits);
  const overageUnits = Math.max(0, incurredUnits - acceptedUnits);
  if (releasedUnits > 0) push(state, key, "reservation_release", releasedUnits, `settle:${key}`);
  if (overageUnits > 0) push(state, key, "overage_incurred", overageUnits, `settle:${key}`);
  intent.settlement = { acceptedUnits, incurredUnits, releasedUnits, overageUnits, atSeq: state.entries.length };
  return intent.settlement;
}

/** Register an approval minted by the trusted approval UI (token hash only). Idempotent. */
export async function storeApproval(ledger: LedgerPort, record: ApprovalRecord): Promise<void> {
  await ledger.transact((s) => { s.approvals[record.tokenHash] ??= record; });
}

const clientScopedKey = (request: Pick<CreateJobRequest, "principal" | "clientKey">) => sha256(`${request.principal}\n${JOB_OPERATION}\n${request.clientKey}`);
const logicalKeyOf = (principal: string, requestDigest: string) => sha256(`${principal}\n${JOB_OPERATION}\n${requestDigest}`);

/**
 * Bind (principal, operation, client key) to a request digest on first sight; false when it is already bound to
 * another. A pin that never became a job (every request refused) is the only kind that is ever evicted, oldest
 * first and per principal, so a refused-request flood cannot grow the ledger or push out a live job's keys.
 * ponytail: eviction scans every pin; an index per principal is the upgrade for the SQL port.
 */
function pinClientKey(s: LedgerState, request: CreateJobRequest, requestDigest: string): boolean {
  const key = clientScopedKey(request);
  const existing = s.clientKeys[key];
  if (existing !== undefined) return existing.digest === requestDigest;
  s.clientKeys[key] = { digest: requestDigest, principal: request.principal };
  const rejectedOnly = Object.entries(s.clientKeys)
    .filter(([, pin]) => pin.principal === request.principal && !s.intents[logicalKeyOf(pin.principal, pin.digest)]);
  for (const [stale] of rejectedOnly.slice(0, Math.max(0, rejectedOnly.length - MAX_REJECTED_PINS_PER_PRINCIPAL))) delete s.clientKeys[stale];
  return true;
}

export function createJobAuthority(deps: { ledger: LedgerPort; store: JobStorePort; authority: AuthorityPort; now?: () => number }) {
  const { ledger, store, authority } = deps;
  const now = deps.now ?? Date.now;

  async function view(key: string, code = "OK", retryable = false): Promise<JobEnvelope> {
    const intent = await ledger.transact((s) => s.intents[key]);
    const epoch = intent ? await authority.policyEpoch(intent.workspaceKey) : null;
    if (!intent) return envelopeOf(null, "UNKNOWN", "JOB_NOT_FOUND", false, epoch);
    let stored: CompileJob | null = null;
    if (intent.jobId) {
      const read = await store.read(intent.workspaceKey, intent.jobId);
      if (!read.ok) return envelopeOf(intent, "UNKNOWN", read.code, true, epoch);
      stored = read.value;
    }
    // A stored terminal/complete job is settled here, on whoever reads it first: the worker settles
    // jobs without knowing this ledger, and settlement is idempotent.
    const fromStore = stored ? projectV35State(stored) : null;
    const done = fromStore !== null && (V35_COMPLETE.includes(fromStore) || V35_TERMINAL.includes(fromStore));
    // A store-completed job the ledger never accepted a unit for ran outside it (legacy worker): nothing is known
    // about its cost, so it is neither shown as a verified candidate nor settled as a full release.
    const legacyDone = fromStore !== null && V35_COMPLETE.includes(fromStore) && intent.candidateDigest === null
      && !Object.values(intent.units).some((unit) => unit.outcome === "accepted");
    if (legacyDone) return envelopeOf(intent, "UNKNOWN", "LEDGER_UNRECONCILED", false, epoch, stored, true);
    const settled = done || intent.heldCode || intent.failCode || intent.cancelRequested
      ? await ledger.transact((s) => settle(s, key)) : intent.settlement;
    const fresh = settled === intent.settlement ? intent : { ...intent, settlement: settled };
    let state: V35State;
    if (fromStore && (V35_COMPLETE.includes(fromStore) || fromStore === "CANCELLED")) state = fromStore;
    else if (intent.failCode) state = "FAILED";
    else if (intent.heldCode) state = "HELD";
    else if (intent.cancelRequested) state = "CANCELLED";
    else state = fromStore ?? "QUEUED";
    const outcomeCode = intent.heldCode ?? intent.failCode ?? (stored?.state === "failed" ? stored.errorCode : null);
    const finalCode = code !== "OK" ? code : outcomeCode ?? "OK";
    return envelopeOf(fresh, state, finalCode, retryable, epoch, stored);
  }

  function envelopeOf(intent: Intent | null, state: JobEnvelope["state"], code: string, retryable: boolean, epoch: number | null, stored?: CompileJob | null, unreconciled = false): JobEnvelope {
    const incurred = intent ? sum(Object.values(intent.units).map((unit) => unit.actualUnits ?? 0)) : 0;
    const settlementState = !intent ? "none" : unreconciled ? "unreconciled" : intent.settlement ? "settled" : intent.step === "begun" ? "none" : "pending";
    return {
      state, code, safe_message: safe(code), retryable, job_id: intent?.jobId ?? null, current_policy_epoch: epoch,
      activation: "not_activated",
      charge: {
        accepted_units: intent?.settlement?.acceptedUnits ?? 0, incurred_units: incurred, cap_units: intent?.capUnits ?? 0,
        released_units: intent?.settlement?.releasedUnits ?? null, overage_units: intent?.settlement?.overageUnits ?? null, settlement: settlementState,
      },
      candidate_digest: !unreconciled && stored && V35_COMPLETE.includes(projectV35State(stored)) ? intent?.candidateDigest ?? null : null,
    };
  }

  const refuse = (code: string, epoch: number | null = null, retryable = false): JobEnvelope => envelopeOf(null, "UNKNOWN", code, retryable, epoch);

  /** Write a hold once (first code wins), then mirror it into the store as `failed` + code. */
  async function hold(key: string, code: string): Promise<void> {
    const intent = await ledger.transact((s) => {
      const row = s.intents[key]!;
      // A job that already finished or settled keeps its outcome: a late revoke is not a hold on a delivered candidate.
      if (!row.heldCode && !row.failCode && !row.cancelRequested && !row.settlement && row.candidateDigest === null) row.heldCode = code;
      return row;
    });
    if (intent.jobId && intent.heldCode === code) {
      const target = storeTargetFor("HELD", code);
      await store.advance({ workspaceKey: intent.workspaceKey, jobId: intent.jobId, state: target.state, errorCode: target.errorCode });
    }
    await ledger.transact((s) => settle(s, key));
  }

  /**
   * The store is the truth about whether a job is still running: the existing cancel route and the legacy
   * worker write it directly and know nothing of this ledger. Learn their outcome before trusting the ledger.
   */
  async function reconcile(key: string): Promise<{ ok: true; intent: Intent; stored: CompileJob | null } | { ok: false; code: string }> {
    let intent = await ledger.transact((s) => s.intents[key]!);
    if (!intent.jobId) return { ok: true, intent, stored: null };
    const read = await store.read(intent.workspaceKey, intent.jobId);
    if (!read.ok) return { ok: false, code: read.code };
    const seen = projectV35State(read.value);
    if (seen === "CANCELLED" || V35_TERMINAL.includes(seen)) {
      intent = await ledger.transact((s) => {
        const row = s.intents[key]!;
        if (!row.heldCode && !row.failCode && !row.cancelRequested) {
          if (seen === "CANCELLED") row.cancelRequested = true;
          else if (seen === "HELD") row.heldCode = read.value.errorCode ?? "HELD_UNSPECIFIED";
          else row.failCode = read.value.errorCode ?? "JOB_FAILED";
        }
        return row;
      });
    }
    return { ok: true, intent, stored: read.value };
  }

  async function drive(key: string): Promise<JobEnvelope> {
    for (let guard = 0; guard < 8; guard += 1) {
      const intent = await ledger.transact((s) => s.intents[key]!);
      if (intent.heldCode || intent.failCode || intent.cancelRequested) return view(key);
      if (intent.step === "queued") return view(key);
      if (intent.step === "begun") {
        const epoch = await authority.policyEpoch(intent.workspaceKey);
        const access = epoch === null ? "unavailable" : await authority.sourceAccess({ phase: "before_source_read", jobId: null,
          workspaceKey: intent.workspaceKey, actor: intent.binding.actor, documentIds: intent.documentIds });
        if (epoch === null || access === "unavailable") return view(key, "AUTHORITY_UNAVAILABLE", true);
        if (epoch !== intent.binding.policyEpoch) { await hold(key, "POLICY_EPOCH_CHANGED"); return view(key); }
        if (access === "deny") { await hold(key, "COMPILE_SOURCE_AUTHORITY_REVOKED"); return view(key); }
        await ledger.transact((s) => {
          const row = s.intents[key]!;
          if (row.step !== "begun" || closedReason(row)) return;
          if (row.acceptedUnits > row.capUnits) { row.heldCode = "COST_CAP_EXCEEDED"; return; }
          push(s, key, "reserve", row.acceptedUnits, `accept:${key}`);
          row.step = "reserved";
        });
        const held = await ledger.transact((s) => s.intents[key]!.heldCode);
        if (held) { await ledger.transact((s) => settle(s, key)); return view(key); }
      } else if (intent.step === "reserved") {
        const queued = await store.enqueue({ workspaceKey: intent.workspaceKey, createdByUserId: intent.binding.actor,
          authorizationRevision: intent.authorizationRevision, connectorViewerEnabled: intent.connectorViewerEnabled, documentIds: intent.documentIds,
          approvedPlan: true });
        if (!queued.ok) {
          const transient = queued.code === "COMPILE_JOB_STORE_NOT_CONFIGURED" || queued.code === "COMPILE_JOB_STORE_WRITE_FAILED"
            || queued.code === "COMPILE_JOB_STORE_READ_FAILED" || queued.code === "COMPILE_JOB_WORKSPACE_LIMIT_REACHED";
          if (transient) return view(key, queued.code, true);
          await ledger.transact((s) => { s.intents[key]!.failCode = queued.code; settle(s, key); });
          return view(key);
        }
        // The store's key is the document set, so a different approval over the same sources lands on a
        // row somebody else already owns. Charging it twice for one job is the failure; refuse instead.
        await ledger.transact((s) => {
          const row = s.intents[key]!;
          const owner = s.jobOwner[queued.value.jobId];
          // A row that existed before this call and has already left its first state is somebody else's running job (a legacy
          // enqueue over the same documents): binding it would report a job that runs outside the ledger as this one.
          const foreign = owner ? owner !== key : !queued.value.created && queued.value.state !== "preflight";
          if (foreign) { row.failCode = "COMPILE_JOB_DUPLICATE_SCOPE"; settle(s, key); return; }
          s.jobOwner[queued.value.jobId] = key;
          row.jobId = queued.value.jobId;
          row.step = "enqueued";
        });
      } else if (intent.step === "enqueued" || intent.step === "awaiting") {
        const next = intent.step === "enqueued" ? "awaiting_confirmation" : "uploading";
        const moved = await store.advance({ workspaceKey: intent.workspaceKey, jobId: intent.jobId!, state: next });
        if (!moved.ok) return view(key, moved.code, true);
        await ledger.transact((s) => { s.intents[key]!.step = intent.step === "enqueued" ? "awaiting" : "queued"; });
      } else return view(key);
    }
    return view(key, "REQUEST_INVALID");
  }

  /** The approval is consumed and the logical job written in one transaction, or nothing is. */
  function begin(s: LedgerState, request: CreateJobRequest, requestDigest: string, nowMs: number, epoch: number): Begin {
    const clientScoped = clientScopedKey(request);
    const priorDigest = s.clientKeys[clientScoped]?.digest;
    if (priorDigest !== undefined && priorDigest !== requestDigest) return { ok: false, code: "IDEMPOTENCY_CONFLICT" };
    const logicalKey = sha256(`${request.principal}\n${JOB_OPERATION}\n${requestDigest}`);
    if (s.intents[logicalKey]) { s.clientKeys[clientScoped] = { digest: requestDigest, principal: request.principal }; return { ok: true, logicalKey }; }
    const tokenHash = approvalTokenHash(request.approvalToken);
    const record = s.approvals[tokenHash];
    const use = verifyApprovalUse(record, request.presented, { principal: request.principal, nowMs, currentPolicyEpoch: epoch, logicalKey });
    if (!use.ok) return { ok: false, code: use.code };
    record!.state = "consumed";
    record!.consumedBy = logicalKey;
    s.clientKeys[clientScoped] = { digest: requestDigest, principal: request.principal };
    s.intents[logicalKey] = {
      logicalKey, principal: request.principal, requestDigest, approvalTokenHash: tokenHash, binding: request.presented,
      workspaceKey: request.presented.workspaceKey, documentIds: [...new Set(request.documentIds)].sort(),
      acceptedUnits: request.acceptedUnits, capUnits: request.presented.costCapUnits,
      authorizationRevision: request.authorizationRevision, connectorViewerEnabled: request.connectorViewerEnabled,
      step: "begun", jobId: null, heldCode: null, failCode: null, cancelRequested: false, candidateDigest: null, units: {}, settlement: null,
    };
    return { ok: true, logicalKey };
  }

  async function ownedJob(principal: string, jobId: string): Promise<{ key: string; intent: Intent } | null> {
    return ledger.transact((s) => {
      const key = s.jobOwner[jobId];
      const intent = key ? s.intents[key] : undefined;
      return key && intent && intent.principal === principal ? { key, intent } : null;
    });
  }

  return {
    /**
     * Create the one logical job for an approved plan. Retries with the same request return the same job;
     * the same client key with different content is a conflict; any binding change needs a new approval.
     */
    async createJobFromApprovedPlan(request: CreateJobRequest): Promise<JobEnvelope> {
      const p = request.presented;
      if (!request.principal || !CLIENT_KEY.test(request.clientKey) || typeof request.approvalToken !== "string" || !p || typeof p !== "object"
        || !isUnits(request.acceptedUnits) || !isUnits(request.authorizationRevision) || !Array.isArray(request.documentIds)
        || request.documentIds.length < 1 || new Set(request.documentIds).size > CORPUS_MAX_DOCUMENTS) return refuse("REQUEST_INVALID");
      // Only a compile approval is consumed here: a binding of any other schema (a world transfer's, say) is refused before
      // anything is pinned, consumed or reserved.
      if (p.schema !== APPROVAL_SCHEMA) return refuse("APPROVAL_BINDING_MISMATCH");
      // What is accepted must be exactly what was quoted and approved, and inside the approved cap.
      if (request.documentIds.some((id) => typeof id !== "string" || !CANONICAL_DOCUMENT_ID.test(id))) return refuse("REQUEST_INVALID");
      if (request.acceptedUnits !== p.quotedUnits || !(p.quotedUnits <= p.costCapUnits)) return refuse("ACCEPTED_UNITS_NOT_APPROVED");
      // The documents a job runs over must be exactly the scope the person approved.
      if (p.scopeDigest !== scopeDigestOf(p.workspaceKey, request.documentIds)) return refuse("APPROVAL_BINDING_MISMATCH");
      const requestDigest = sha256(canonical({ operation: JOB_OPERATION, binding: bindingDigest(p), documentIds: [...new Set(request.documentIds)].sort(),
        acceptedUnits: request.acceptedUnits, authorizationRevision: request.authorizationRevision, connectorViewerEnabled: request.connectorViewerEnabled }));
      // From here on this client key means THIS request, even if the attempt is refused: a refusal must not
      // free the key for different content.
      const pinned = await ledger.transact((s) => pinClientKey(s, request, requestDigest));
      if (!pinned) return refuse("IDEMPOTENCY_CONFLICT");
      const epoch = await authority.policyEpoch(p.workspaceKey);
      if (epoch === null) return refuse("AUTHORITY_UNAVAILABLE", null, true);
      const nowMs = now();
      const begun = await ledger.transact((s) => begin(s, request, requestDigest, nowMs, epoch));
      if (!begun.ok) return refuse(begun.code, epoch);
      return drive(begun.logicalKey);
    },

    async readJobStatus(input: { principal: string; jobId: string }): Promise<JobEnvelope> {
      const owned = await ownedJob(input.principal, input.jobId);
      return owned ? view(owned.key) : refuse("JOB_NOT_FOUND");
    },

    /** Stop future work now; reconcile incurred against accepted once nothing is in flight. Never a refund. */
    async cancelJob(input: { principal: string; jobId: string }): Promise<JobEnvelope> {
      const owned = await ownedJob(input.principal, input.jobId);
      if (!owned) return refuse("JOB_NOT_FOUND");
      const read = await store.read(owned.intent.workspaceKey, input.jobId);
      if (!read.ok) return refuse(read.code, null, true);
      const current = projectV35State(read.value);
      if (current !== "CANCELLED" && (V35_TERMINAL.includes(current) || current === "VERIFIED_CANDIDATE")) return view(owned.key, "JOB_ALREADY_SETTLED");
      await ledger.transact((s) => { s.intents[owned.key]!.cancelRequested = true; });
      const target = storeTargetFor("CANCELLED");
      const moved = await store.advance({ workspaceKey: owned.intent.workspaceKey, jobId: input.jobId, state: target.state });
      if (!moved.ok) return view(owned.key, moved.code, true);
      return view(owned.key);
    },

    /**
     * Worker side, before one unit of billable work. Revalidates epoch and source access, then the cap, and
     * refuses to start anything that could exceed min(accepted, cap). A refusal is a hold: no future work.
     */
    async beginUnit(input: { jobId: string; unitId: string; maxUnits: number }): Promise<{ proceed: boolean; code: string }> {
      const key = await ledger.transact((s) => s.jobOwner[input.jobId]);
      if (!key || !isUnits(input.maxUnits)) return { proceed: false, code: "REQUEST_INVALID" };
      if (!validUnitId(input.unitId)) return { proceed: false, code: "UNIT_ID_INVALID" };
      const known = await reconcile(key);
      if (!known.ok) return { proceed: false, code: known.code };
      const { intent, stored } = known;
      if (intent.heldCode) return { proceed: false, code: intent.heldCode };
      if (intent.cancelRequested || intent.failCode || intent.step !== "queued") return { proceed: false, code: "JOB_NOT_RUNNING" };
      // A replay must ask for exactly what the first call asked for; a larger ask is a new request, not a replay.
      const prior = unitOf(intent, input.unitId);
      if (prior && prior.maxUnits !== input.maxUnits) return { proceed: false, code: "UNIT_MAX_MISMATCH" };
      if (prior && prior.outcome !== "open") return { proceed: false, code: "UNIT_ALREADY_CLOSED" };
      const state = projectV35State(stored!);
      if (state !== "QUEUED" && state !== "RUNNING") return { proceed: false, code: "JOB_NOT_RUNNING" };
      // Revalidated on every answer, replay included: a yes from before the revoke is not a yes now.
      const epoch = await authority.policyEpoch(intent.workspaceKey);
      const access = epoch === null ? "unavailable" : await authority.sourceAccess({ phase: "before_core", jobId: input.jobId,
        workspaceKey: intent.workspaceKey, actor: intent.binding.actor, documentIds: intent.documentIds });
      if (epoch === null || access === "unavailable") return { proceed: false, code: "AUTHORITY_UNAVAILABLE" };
      if (epoch !== intent.binding.policyEpoch) { await hold(key, "POLICY_EPOCH_CHANGED"); return { proceed: false, code: "POLICY_EPOCH_CHANGED" }; }
      if (access === "deny") { await hold(key, "COMPILE_SOURCE_AUTHORITY_REVOKED"); return { proceed: false, code: "COMPILE_SOURCE_AUTHORITY_REVOKED" }; }
      /*
        Compare-and-set on the job, in the SAME transaction that opens the unit. Everything above was read before
        two awaits (the store, the permission check); a cancel, a hold, a legacy failure, a finished candidate or
        a settlement may have landed since. Opening a unit is the only way exposure grows, so it is refused here,
        with no state change, unless the job is still running.
      */
      const decision = await ledger.transact((s): { code: string; capped?: boolean } => {
        const row = s.intents[key]!;
        const closed = closedReason(row);
        if (closed) return { code: closed };
        // Racing first begins: the first one's max is the record, a different max is a mismatch, not a second yes.
        const recorded = unitOf(row, input.unitId);
        if (recorded) return { code: recorded.maxUnits !== input.maxUnits ? "UNIT_MAX_MISMATCH" : recorded.outcome !== "open" ? "UNIT_ALREADY_CLOSED" : "OK" };
        const committed = sum(Object.values(row.units).map((unit) => unit.actualUnits ?? unit.maxUnits));
        if (committed + input.maxUnits > Math.min(row.acceptedUnits, row.capUnits)) { row.heldCode = "COST_CAP_EXCEEDED"; return { code: "COST_CAP_EXCEEDED", capped: true }; }
        row.units[input.unitId] = { maxUnits: input.maxUnits, actualUnits: null, outcome: "open" };
        return { code: "OK" };
      });
      if (decision.capped) { await hold(key, decision.code); return { proceed: false, code: decision.code }; }
      if (decision.code !== "OK") return { proceed: false, code: decision.code };
      if (state === "QUEUED") await store.advance({ workspaceKey: intent.workspaceKey, jobId: input.jobId, state: "structuring" });
      return { proceed: true, code: "OK" };
    },

    /**
     * Worker side, after the async work. The cost is recorded as it was incurred -- never trimmed to fit --
     * but the result is accepted only if authority still holds AFTER the work and the job was not stopped.
     */
    async completeUnit(input: { jobId: string; unitId: string; actualUnits: number }): Promise<{ accepted: boolean; code: string }> {
      const key = await ledger.transact((s) => s.jobOwner[input.jobId]);
      if (!key || !Number.isSafeInteger(input.actualUnits) || input.actualUnits < 0) return { accepted: false, code: "REQUEST_INVALID" };
      if (!validUnitId(input.unitId)) return { accepted: false, code: "UNIT_ID_INVALID" };
      const known = await reconcile(key);
      if (!known.ok) return { accepted: false, code: known.code }; // nothing recorded; the caller retries the same unit
      const intent = known.intent;
      const unit = unitOf(intent, input.unitId);
      if (!unit) return { accepted: false, code: "UNIT_UNKNOWN" };
      if (unit.outcome !== "open") return unitReply(unit);
      const epoch = await authority.policyEpoch(intent.workspaceKey);
      const access = epoch === null ? "unavailable" : await authority.sourceAccess({ phase: "after_core", jobId: input.jobId,
        workspaceKey: intent.workspaceKey, actor: intent.binding.actor, documentIds: intent.documentIds });
      const revoked = epoch === null || access !== "allow" || epoch !== intent.binding.policyEpoch;
      // Learn what the store says now (legacy cancel/fail), so the transaction below sees it in the ledger.
      await reconcile(key);
      const asObserved: UnitRecord["outcome"] = revoked ? "discarded_revoked" : input.actualUnits > unit.maxUnits ? "overrun" : "accepted";
      /*
        The completion is a compare-and-set INSIDE one transaction: it succeeds for the first caller only. The
        outcome is decided here, against the row as the transaction sees it, so a cancel or hold that landed while
        this unit was in flight is honoured, and two racing completions cannot both write: the loser reads the
        winner's record and repeats its reply. Only the winner holds the job or settles; a loser's own observation
        (say, a revoke only it saw) is dropped, and the next begin / completeJob revalidates anyway.
      */
      const recorded = await ledger.transact((s) => {
        const row = s.intents[key]!;
        const current = unitOf(row, input.unitId);
        if (!current || current.outcome !== "open") return { won: false as const, unit: current ?? unit };
        // An open unit on a settled job can only be a leftover of an older build: it is not charged here, nothing changes.
        if (row.settlement) return { won: false as const, unit: current, code: "JOB_SETTLED" };
        const outcome: UnitRecord["outcome"] = row.cancelRequested ? "discarded_cancelled" : row.heldCode || row.failCode ? "discarded_held" : asObserved;
        // A unit that did work costs units. Accepting one at zero would let the next honest completion be answered "already closed" and the job finish free.
        if (outcome === "accepted" && input.actualUnits === 0) return { won: false as const, unit: current, code: "ZERO_UNITS_NOT_ACCEPTABLE" };
        const code = outcome === "accepted" ? "OK" : outcome === "discarded_cancelled" ? "JOB_CANCELLED" : outcome === "discarded_held" ? (row.heldCode ?? row.failCode ?? "JOB_NOT_RUNNING")
          : outcome === "overrun" ? "COST_CAP_EXCEEDED" : "COMPILE_SOURCE_AUTHORITY_REVOKED";
        row.units[input.unitId] = { maxUnits: current.maxUnits, actualUnits: input.actualUnits, outcome, code };
        push(s, key, "incur", input.actualUnits, `unit:${input.unitId}`);
        return { won: true as const, unit: row.units[input.unitId]! };
      });
      if (!recorded.won) return recorded.code ? { accepted: false, code: recorded.code } : unitReply(recorded.unit);
      if (recorded.unit.outcome === "discarded_revoked") await hold(key, epoch !== null && epoch !== intent.binding.policyEpoch ? "POLICY_EPOCH_CHANGED" : "COMPILE_SOURCE_AUTHORITY_REVOKED");
      else if (recorded.unit.outcome === "overrun") await hold(key, "COST_CAP_EXCEEDED");
      // Settlement waits for the job to stop: while it runs, every accepted unit is still part of the plan.
      await ledger.transact((s) => { const row = s.intents[key]!; if (row.heldCode || row.cancelRequested || row.failCode) settle(s, key); });
      return unitReply(recorded.unit);
    },

    /**
     * Worker side: the compile produced a candidate. Revalidates once more before anything is persisted,
     * records the candidate and settles. The result is a candidate only; no pointer is read or written.
     */
    async completeJob(input: { jobId: string; candidateDigest: string; reviewRequired: boolean }): Promise<JobEnvelope> {
      return finishJob(input, true);
    },

    /**
     * For a worker that keeps writing the store itself (the legacy compile worker): the same checks and the same
     * compare-and-set as completeJob, but the store is not touched and the job settles here. The worker calls it
     * BEFORE it moves the job to its finished state, so a revoke seen now stops the finish.
     */
    async recordCandidate(input: { jobId: string; candidateDigest: string }): Promise<{ ok: boolean; code: string }> {
      const result = await finishJob({ ...input, reviewRequired: false }, false);
      return { ok: result.code === "OK", code: result.code };
    },

    /**
     * Housekeeping for money nobody will ever settle: a reservation whose creation died before the job existed, a stopped job
     * nobody read the status of, a unit left open on a job the store already ended. Idempotent, audit-logged, and it never
     * touches a running job. `keys` lets a ledger that cannot enumerate (the SQL port) be fed the keys to look at.
     */
    async sweepOrphans(input: { nowMs?: number; graceMs?: number; keys?: readonly string[]; limit?: number } = {}): Promise<SweepResult> {
      const at = input.nowMs ?? now();
      const grace = input.graceMs ?? SWEEP_GRACE_MS;
      const limit = Math.min(Math.max(1, Math.trunc(input.limit ?? 100) || 1), 500);
      let keys: string[];
      if (input.keys) keys = [...input.keys];
      else {
        try { keys = await ledger.transact((s) => Object.values(s.intents).filter((intent) => !intent.settlement).map((intent) => intent.logicalKey)); }
        catch { return { ok: false, code: "SWEEP_ENUMERATION_UNSUPPORTED", actions: [], skipped: 0 }; }
      }
      const actions: SweepAction[] = [];
      let skipped = 0;
      for (const key of keys.slice(0, limit)) {
        try {
          const done = await sweepOne(key, at, grace);
          if (done === "skipped") skipped += 1;
          else if (done) {
            actions.push(done);
            console.log(JSON.stringify({ event: "compile_ledger_sweep", action: done.action, jobId: done.jobId, logicalKey: key.slice(0, 12), units: done.units }));
          }
        } catch { skipped += 1; }
      }
      return { ok: true, code: "OK", actions, skipped };
    },

    /** What a worker needs to know before it runs a job: is the job the ledger's, and where is it. Learns the store's outcome first. */
    async jobPhase(jobId: string): Promise<{ phase: "unknown" | "open" | "candidate" | "stopped" | "unavailable"; candidateDigest: string | null }> {
      const key = typeof jobId === "string" ? await ledger.transact((s) => { const owner: unknown = s.jobOwner[jobId]; return typeof owner === "string" ? owner : undefined; }) : undefined;
      if (!key) return { phase: "unknown", candidateDigest: null };
      const known = await reconcile(key);
      if (!known.ok) return { phase: "unavailable", candidateDigest: null };
      const { intent } = known;
      if (intent.candidateDigest !== null) return { phase: "candidate", candidateDigest: intent.candidateDigest };
      if (intent.heldCode || intent.failCode || intent.cancelRequested || intent.settlement) {
        // Nobody reads the status of a job the worker stopped: settle it here, once nothing is in flight (idempotent).
        await ledger.transact((s) => settle(s, key));
        return { phase: "stopped", candidateDigest: null };
      }
      return { phase: "open", candidateDigest: null };
    },
  };

  async function sweepOne(key: string, at: number, grace: number): Promise<SweepAction | "skipped" | null> {
    const intent = await ledger.transact((s) => s.intents[key]);
    if (!intent || intent.settlement) return null;
    const abandoned = at > intent.binding.expiresAtMs + grace;
    if (!intent.jobId) {
      // Never became a job. Whoever would have retried had the whole approval window plus the grace to do it.
      if (!abandoned) return null;
      const released = await ledger.transact((s) => {
        const row = s.intents[key]!;
        if (row.jobId || row.settlement || row.candidateDigest !== null || openUnits(row).length > 0) return null;
        if (!row.heldCode && !row.failCode && !row.cancelRequested) row.failCode = "RESERVATION_ORPHANED";
        const settled = settle(s, key);
        return settled ? settled.releasedUnits : null;
      });
      return released === null ? null : { key, jobId: null, action: "released_orphan_reservation", units: released };
    }
    const known = await reconcile(key);
    if (!known.ok) return "skipped";
    const row = known.intent;
    if (!(row.heldCode || row.failCode || row.cancelRequested || row.candidateDigest !== null)) return null; // still running: not ours to touch
    if (openUnits(row).length === 0) {
      const units = await ledger.transact((s) => { const settled = settle(s, key); return settled ? settled.releasedUnits : null; });
      return units === null ? null : { key, jobId: intent.jobId, action: "settled_stopped_job", units };
    }
    // An open unit on a job that already ended: a completion may still be on its way until the grace has passed.
    if (!abandoned) return null;
    const closed = await ledger.transact((s) => {
      const target = s.intents[key]!;
      if (target.settlement || !(target.heldCode || target.failCode || target.cancelRequested)) return null;
      for (const [id, unit] of Object.entries(target.units)) {
        if (unit.outcome !== "open") continue;
        const outcome: UnitRecord["outcome"] = target.cancelRequested ? "discarded_cancelled" : "discarded_held";
        target.units[id] = { maxUnits: unit.maxUnits, actualUnits: 0, outcome, code: target.cancelRequested ? "JOB_CANCELLED" : (target.heldCode ?? target.failCode ?? "JOB_NOT_RUNNING") };
        push(s, key, "incur", 0, `unit:${id}`);
      }
      return true;
    });
    // Settled in a transaction of its own, as completeUnit does: the SQL ledger refuses an incur entry written in the transaction that settles.
    if (closed) await ledger.transact((s) => settle(s, key));
    return closed ? { key, jobId: intent.jobId, action: "closed_leftover_unit", units: 0 } : null;
  }

  async function finishJob(input: { jobId: string; candidateDigest: string; reviewRequired: boolean }, writeStore: boolean): Promise<JobEnvelope> {
    {
      const key = await ledger.transact((s) => s.jobOwner[input.jobId]);
      if (!key || typeof input.candidateDigest !== "string" || !CANDIDATE_DIGEST.test(input.candidateDigest)) return refuse("REQUEST_INVALID");
      const known = await reconcile(key);
      if (!known.ok) return refuse(known.code, null, true);
      const intent = known.intent;
      if (intent.candidateDigest !== null && intent.candidateDigest !== input.candidateDigest) return view(key, "CANDIDATE_DIGEST_CONFLICT");
      if (intent.candidateDigest === null) {
        if (intent.heldCode || intent.cancelRequested || intent.failCode || openUnits(intent).length > 0) return view(key, openUnits(intent).length > 0 ? "UNITS_OPEN" : "JOB_NOT_RUNNING", openUnits(intent).length > 0);
        // A candidate needs work that was accepted. Zero units would "complete" and release the whole reservation.
        if (!Object.values(intent.units).some((unit) => unit.outcome === "accepted")) return view(key, "NO_ACCEPTED_WORK");
        const epoch = await authority.policyEpoch(intent.workspaceKey);
        const access = epoch === null ? "unavailable" : await authority.sourceAccess({ phase: "before_persist", jobId: input.jobId,
          workspaceKey: intent.workspaceKey, actor: intent.binding.actor, documentIds: intent.documentIds });
        if (epoch === null || access === "unavailable") return view(key, "AUTHORITY_UNAVAILABLE", true);
        if (epoch !== intent.binding.policyEpoch || access === "deny") {
          await hold(key, epoch !== intent.binding.policyEpoch ? "POLICY_EPOCH_CHANGED" : "COMPILE_SOURCE_AUTHORITY_REVOKED");
          return view(key);
        }
      }
      // The store takes the digest first; only then does the ledger record it. Every advance is idempotent,
      // so a replay after a crash anywhere in here finishes the job.
      if (writeStore) {
        const building = await store.advance({ workspaceKey: intent.workspaceKey, jobId: input.jobId, state: "building_world", candidateManifestDigest: input.candidateDigest });
        if (!building.ok) return view(key, building.code, true);
      }
      // The checks above were made before two awaits; the candidate is recorded only if they still hold in this transaction.
      const recorded = await ledger.transact((s): string => {
        const row = s.intents[key]!;
        let verdict = "OK";
        if (row.candidateDigest !== null) verdict = row.candidateDigest === input.candidateDigest ? "OK" : "CANDIDATE_DIGEST_CONFLICT";
        else if (row.heldCode || row.cancelRequested || row.failCode) verdict = "JOB_NOT_RUNNING";
        else if (openUnits(row).length > 0) verdict = "UNITS_OPEN";
        else row.candidateDigest = input.candidateDigest;
        // Nobody else will tell the ledger this job finished when the caller writes the store itself: settle here.
        if (verdict === "OK" && !writeStore) settle(s, key);
        return verdict;
      });
      if (recorded !== "OK") return view(key, recorded, recorded === "UNITS_OPEN");
      if (writeStore) {
        const finished = await store.advance({ workspaceKey: intent.workspaceKey, jobId: input.jobId, state: input.reviewRequired ? "review_required" : "ready", candidateManifestDigest: input.candidateDigest });
        if (!finished.ok) return view(key, finished.code, true);
      }
      return view(key);
    }
  }
}

export type JobAuthority = ReturnType<typeof createJobAuthority>;

/** W35-08c: how long after an approval expired an unfinished creation or a stopped job's open unit counts as abandoned. */
export const SWEEP_GRACE_MS = 30 * 60_000;
export type SweepAction = { key: string; jobId: string | null; action: "released_orphan_reservation" | "settled_stopped_job" | "closed_leftover_unit"; units: number };
export type SweepResult = { ok: boolean; code: string; actions: SweepAction[]; skipped: number };
