import { PROCESSING_CEILING } from "../../../shared/intakeCeiling";
import { DOCUMENT_ID_PATTERN } from "../immutable-keys";
import { probePdf, type ByteSource, type PdfProbe } from "./pdf-probe";
import { planLargeIntake, probeUpperBound, type LargeIntakePlan, type PlanSource, type ProbeResult } from "./plan";
import { quoteLargeIntake, verifyLargeApproval, QUOTE_ORDERS, type Allowance, type ApprovalMode, type LargeIntakeQuote, type QuoteOrder } from "./quote";
import { advanceApproved, deriveRunId, planNeedsSplitter, runStatusView, transitionKey, type RunRecord, type RunStatusView } from "./run-state";
import type { RunStore, StoreFailure } from "./run-store";

/*
  WO-LI-1: the three operations behind /api/intake/*, with every outside thing injected so each refusal
  and each retry can be tested without a network: the object reader, the allowance, the price
  fingerprint, the splitter's availability, the clock and the store.

  Nothing here reserves credits or starts a read. A plan and a quote are advisory; an approval records
  what the customer agreed to inside the allowance and moves a row. Spending starts in a later phase,
  per batch, through the existing approval function.
*/

/** A plan call reads objects; this bounds how many and how much. Start values, uncalibrated. */
export const MAX_PLAN_SOURCES = 16;
export const MAX_PLAN_TOTAL_SCAN_BYTES = 160 * 1024 * 1024;
const MIN_USEFUL_SCAN_BYTES = 8 * 1024;

export type Principal = { workspaceKey: string; userId: string; workspaceRole: string; accessSource?: string };
export type Failure = { ok: false; code: string; status: number; detail?: Record<string, unknown> };
const fail = (code: string, status: number, detail?: Record<string, unknown>): Failure => ({ ok: false, code, status, ...(detail ? { detail } : {}) });

export type OpenSource = (workspaceKey: string, key: string, budgetBytes: number) =>
  Promise<{ ok: true; source: ByteSource } | { ok: false; code: "KEY_REFUSED" | "SOURCE_NOT_FOUND" | "SOURCE_READ_FAILED" }>;

export type Deps = {
  /** Test seam: the total bytes one plan call may scan. Defaults to MAX_PLAN_TOTAL_SCAN_BYTES. */
  scanBudgetBytes?: number;
  store: RunStore;
  openSource: OpenSource;
  readAllowance: (principal: Principal) => Promise<{ ok: true; creditsLeft: number; billingHold: boolean; upgradeUrl: string | null } | Failure>;
  pricingFingerprint: () => Promise<string>;
  splitterAvailable: () => boolean;
  now: () => number;
};

export type SourceRequest = { documentId: string; mime: string; claimedPages: number | null; displayName: string; area: "staging" | "quarantine" };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const cleanName = (value: unknown, fallback: string) => {
  const text = typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 200) : "";
  return text === "" ? fallback : text;
};

export function parseSources(body: unknown): { ok: true; sources: SourceRequest[] } | Failure {
  const list = isRecord(body) ? body.sources : null;
  if (!Array.isArray(list) || list.length < 1) return fail("LARGE_INTAKE_REQUEST_INVALID", 400, { reason: "sources_required" });
  if (list.length > MAX_PLAN_SOURCES) return fail("LARGE_INTAKE_TOO_MANY_SOURCES", 413, { maxSources: MAX_PLAN_SOURCES });
  const sources: SourceRequest[] = [];
  for (const [index, entry] of list.entries()) {
    if (!isRecord(entry)) return fail("LARGE_INTAKE_REQUEST_INVALID", 400, { index });
    const documentId = entry.documentId;
    if (typeof documentId !== "string" || !DOCUMENT_ID_PATTERN.test(documentId)) return fail("LARGE_INTAKE_REQUEST_INVALID", 400, { index, reason: "document_id" });
    if (typeof entry.mime !== "string" || entry.mime.length < 3 || entry.mime.length > 160) return fail("LARGE_INTAKE_REQUEST_INVALID", 400, { index, reason: "mime" });
    const claimed = entry.claimedPages ?? null;
    if (claimed !== null && !(Number.isSafeInteger(claimed) && (claimed as number) > 0 && (claimed as number) <= 10_000_000)) {
      return fail("LARGE_INTAKE_REQUEST_INVALID", 400, { index, reason: "claimed_pages" });
    }
    const area = entry.area ?? "staging";
    if (area !== "staging" && area !== "quarantine") return fail("LARGE_INTAKE_REQUEST_INVALID", 400, { index, reason: "area" });
    sources.push({ documentId, mime: entry.mime, claimedPages: claimed as number | null, area, displayName: cleanName(entry.displayName, `document ${documentId.slice(0, 8)}`) });
  }
  return { ok: true, sources };
}

export const sourceKey = (workspaceKey: string, request: Pick<SourceRequest, "area" | "documentId">) =>
  `${request.area}/${workspaceKey}/${request.documentId}/source`;

type Planned = { ok: true; plan: LargeIntakePlan } | Failure;

async function planSources(principal: Principal, requests: readonly SourceRequest[], deps: Deps): Promise<Planned> {
  let remaining = deps.scanBudgetBytes ?? MAX_PLAN_TOTAL_SCAN_BYTES;
  const sources: PlanSource[] = [];
  for (const request of requests) {
    const opened = await deps.openSource(principal.workspaceKey, sourceKey(principal.workspaceKey, request), Math.max(remaining, 0));
    if (!opened.ok) {
      // Not found is the customer's (the object is not there); a failed read is ours and retryable.
      return opened.code === "SOURCE_READ_FAILED" ? fail("LARGE_INTAKE_SOURCE_READ_FAILED", 503)
        : fail(opened.code === "SOURCE_NOT_FOUND" ? "LARGE_INTAKE_SOURCE_NOT_FOUND" : "LARGE_INTAKE_REQUEST_INVALID", opened.code === "SOURCE_NOT_FOUND" ? 404 : 400, { documentId: request.documentId });
    }
    const bytes = opened.source.size;
    const base = { id: request.documentId, name: request.displayName, mime: request.mime, bytes, claimedPages: request.claimedPages };
    if (!/^application\/pdf\b/i.test(request.mime)) { sources.push({ ...base, probe: null }); continue; }
    const upperBound = probeUpperBound(bytes);
    let probe: PdfProbe;
    if (remaining < MIN_USEFUL_SCAN_BYTES) {
      // The whole call's budget is spent: this source is not counted, and says so, rather than being guessed at.
      probe = { status: "unknown", reason: "SCAN_BUDGET_EXHAUSTED", lowerBound: 0, upperBound, scannedBytes: 0 };
    } else {
      probe = await probePdf(opened.source, { upperBoundPages: upperBound, budget: { maxScanBytes: Math.max(remaining - 6_000, 1_024) } });
      remaining -= probe.scannedBytes;
    }
    if (probe.status === "read_failed") return fail("LARGE_INTAKE_SOURCE_READ_FAILED", 503);
    sources.push({ ...base, probe: probe as ProbeResult });
  }
  return { ok: true, plan: planLargeIntake(sources, { splitterAvailable: deps.splitterAvailable() }) };
}

export type PlanAndQuote = { plan: LargeIntakePlan; quote: LargeIntakeQuote };

async function planAndQuote(principal: Principal, body: unknown, deps: Deps): Promise<{ ok: true; value: PlanAndQuote } | Failure> {
  if (principal.accessSource === "trial") return fail("TRIAL_LARGE_INTAKE_NOT_INCLUDED", 402);
  const parsed = parseSources(body);
  if (!parsed.ok) return parsed;
  const order = isRecord(body) && body.order !== undefined ? body.order : "smaller_first";
  if (!QUOTE_ORDERS.includes(order as QuoteOrder)) return fail("LARGE_INTAKE_REQUEST_INVALID", 400, { reason: "order" });
  const envelope = isRecord(body) ? body.envelopeCredits ?? null : null;
  if (envelope !== null && !(Number.isSafeInteger(envelope) && (envelope as number) >= 0)) return fail("LARGE_INTAKE_REQUEST_INVALID", 400, { reason: "envelope" });

  const planned = await planSources(principal, parsed.sources, deps);
  if (!planned.ok) return planned;
  const allowance = await deps.readAllowance(principal);
  if (!allowance.ok) return allowance;
  const fingerprint = await deps.pricingFingerprint().catch(() => "");
  const full: Allowance = { creditsLeft: allowance.creditsLeft, envelopeCredits: envelope as number | null, billingHold: allowance.billingHold, upgradeUrl: allowance.upgradeUrl };
  const quoted = quoteLargeIntake({ plan: planned.plan, allowance: full, pricingFingerprint: fingerprint, order: order as QuoteOrder });
  if (!quoted.ok) return fail("LARGE_INTAKE_QUOTE_UNAVAILABLE", 503, { reason: quoted.reason });
  return { ok: true, value: { plan: planned.plan, quote: quoted.quote } };
}

/** POST /api/intake/plan: a dry run. Persists nothing. */
export const dryRun = planAndQuote;

/** POST /api/intake/runs: the same plan and quote, persisted as a run. A retry with the same clientRequestId reaches the same run. */
export async function createRun(principal: Principal, body: unknown, deps: Deps): Promise<{ ok: true; created: boolean; view: RunStatusView } | Failure> {
  const requestId = isRecord(body) ? body.clientRequestId : null;
  if (typeof requestId !== "string" || !/^[A-Za-z0-9_-]{8,80}$/.test(requestId)) return fail("LARGE_INTAKE_REQUEST_INVALID", 400, { reason: "client_request_id" });
  const made = await planAndQuote(principal, body, deps);
  if (!made.ok) return made;
  const runId = deriveRunId(principal.workspaceKey, principal.userId, requestId);
  const stored = await deps.store.create({ workspaceKey: principal.workspaceKey, userId: principal.userId, runId, plan: made.value.plan, quote: made.value.quote });
  if (!stored.ok) return stored satisfies StoreFailure;
  return { ok: true, created: stored.value.created, view: runStatusView(stored.value.run) };
}

const canSee = (principal: Principal, run: RunRecord) =>
  run.workspaceKey === principal.workspaceKey && (run.userId === principal.userId || principal.workspaceRole === "owner" || principal.workspaceRole === "admin");

/** GET /api/intake/runs/{id}: the owner's view. Another workspace's run, or another member's, is simply not found. */
export async function getRun(principal: Principal, runId: string, deps: Deps): Promise<{ ok: true; view: RunStatusView } | Failure> {
  const read = await deps.store.read(principal.workspaceKey, runId);
  if (!read.ok) return read;
  if (!read.value || !canSee(principal, read.value)) return fail("RUN_NOT_FOUND", 404);
  return { ok: true, view: runStatusView(read.value) };
}

export type RunAction =
  | { action: "approve"; quoteDigest: string; approve: ApprovalMode }
  | { action: "cancel" }
  | { action: "retry"; requestId: string | null };

export function parseAction(body: unknown): RunAction | null {
  if (!isRecord(body)) return null;
  if (body.action === "cancel") return { action: "cancel" };
  if (body.action === "retry") {
    // An optional token makes a repeated delivery of one retry request the same retry; without it, one retry per failure.
    if (body.requestId === undefined) return { action: "retry", requestId: null };
    return typeof body.requestId === "string" && /^[A-Za-z0-9_-]{8,80}$/.test(body.requestId) ? { action: "retry", requestId: body.requestId } : null;
  }
  if (body.action !== "approve" || typeof body.quoteDigest !== "string") return null;
  if (body.mode === "all") return { action: "approve", quoteDigest: body.quoteDigest, approve: { mode: "all" } };
  if (body.mode === "subset" && Array.isArray(body.itemIds) && body.itemIds.every((id) => typeof id === "string")) {
    return { action: "approve", quoteDigest: body.quoteDigest, approve: { mode: "subset", itemIds: body.itemIds as string[] } };
  }
  return null;
}

const sameSet = (a: readonly string[], b: readonly string[]) => a.length === b.length && [...a].sort().every((id, index) => id === [...b].sort()[index]);

/** After an approval or a retry: what the run does next. Nothing starts here; a run with nothing to split waits for the runner (WO-LI-6). */
async function advance(principal: Principal, run: RunRecord, discriminator: string, deps: Deps): Promise<RunRecord | StoreFailure> {
  if (run.state !== "approved") return run; // a replay of a step that already moved on
  const next = advanceApproved(planNeedsSplitter(run), deps.splitterAvailable());
  if (next.to === "running") return run;
  if (next.to === "splitting") return run; // the splitter itself arrives in WO-LI-2; see SPLITTER_IMPLEMENTED
  const moved = await deps.store.transition({
    workspaceKey: principal.workspaceKey, runId: run.runId, key: transitionKey(run.runId, next.to, discriminator), to: next.to, code: next.code,
  });
  return moved.ok ? moved.value.run : moved;
}

export async function actOnRun(principal: Principal, runId: string, action: RunAction, deps: Deps): Promise<{ ok: true; view: RunStatusView; replayed: boolean } | Failure> {
  const read = await deps.store.read(principal.workspaceKey, runId);
  if (!read.ok) return read;
  const run = read.value;
  if (!run || !canSee(principal, run)) return fail("RUN_NOT_FOUND", 404);

  if (action.action === "cancel") {
    const moved = await deps.store.transition({ workspaceKey: run.workspaceKey, runId, key: transitionKey(runId, "cancelled", "cancel"), to: "cancelled" });
    return moved.ok ? { ok: true, view: runStatusView(moved.value.run), replayed: moved.value.replayed } : moved;
  }

  if (action.action === "retry") {
    const view = runStatusView(run);
    if (!view.canRetry) return fail("RUN_TRANSITION_REFUSED", 409);
    // The discriminator is the caller's token, or else the version the failure was recorded at.
    const discriminator = action.requestId ? `retry:${action.requestId}` : `retry-${run.version}`;
    const moved = await deps.store.transition({ workspaceKey: run.workspaceKey, runId, key: transitionKey(runId, "approved", discriminator), to: "approved" });
    if (!moved.ok) return moved;
    const next = await advance(principal, moved.value.run, `advance-${moved.value.run.version}`, deps);
    if ("ok" in next) return next;
    return { ok: true, view: runStatusView(next), replayed: moved.value.replayed };
  }

  // approve
  const key = transitionKey(runId, "approved", run.quoteDigest);
  const selection = action.approve.mode === "all" ? run.quote.fit.coveredIds : action.approve.itemIds;
  if (run.state !== "quoted") {
    // A retried approval after the first one landed: the stored approval answers it, provided it is the same request.
    if (run.approvedItemIds === null || action.quoteDigest !== run.quoteDigest || !sameSet(selection, run.approvedItemIds)) return fail("RUN_TRANSITION_REFUSED", 409);
    const replay = await deps.store.approve({
      workspaceKey: run.workspaceKey, runId, key, quoteDigest: run.quoteDigest, priceFingerprint: run.priceFingerprint,
      itemIds: run.approvedItemIds, maximumCredits: run.approvedMaximumCredits ?? 0, creditsLeft: run.approvedMaximumCredits ?? 0,
    });
    if (!replay.ok) return replay;
    // A crash between the approval and its next step is repaired here: the step is keyed by version, so it runs once.
    const resumed = replay.value.run.state === "approved" ? await advance(principal, replay.value.run, `advance-${replay.value.run.version}`, deps) : replay.value.run;
    if ("ok" in resumed) return resumed;
    return { ok: true, view: runStatusView(resumed), replayed: replay.value.replayed };
  }

  const allowance = await deps.readAllowance(principal);
  if (!allowance.ok) return allowance;
  const fingerprint = await deps.pricingFingerprint().catch(() => "");
  const current: Allowance = { creditsLeft: allowance.creditsLeft, envelopeCredits: run.quote.allowance.envelopeCredits, billingHold: allowance.billingHold, upgradeUrl: allowance.upgradeUrl };
  const verdict = verifyLargeApproval({
    quote: run.quote, issuedAtMs: run.quoteIssuedAtMs, nowMs: deps.now(), presentedDigest: action.quoteDigest,
    currentPricingFingerprint: fingerprint, current, approve: action.approve,
  });
  if (!verdict.ok) return fail(verdict.code, verdict.code === "NEEDS_ALLOWANCE" ? 402 : verdict.code === "BILLING_HOLD" ? 402 : verdict.code === "INPUT_INVALID" ? 400 : 409, { reason: verdict.reason });
  const approved = await deps.store.approve({
    workspaceKey: run.workspaceKey, runId, key, quoteDigest: run.quoteDigest, priceFingerprint: fingerprint,
    itemIds: verdict.approvedIds, maximumCredits: verdict.approvedMaximumCredits, creditsLeft: allowance.creditsLeft,
  });
  if (!approved.ok) return approved;
  const next = await advance(principal, approved.value.run, `advance-${approved.value.run.version}`, deps);
  if ("ok" in next) return next;
  return { ok: true, view: runStatusView(next), replayed: approved.value.replayed };
}

/** The ceilings a plan quotes against, for a response that wants to say which limit a refusal named. */
export const PLAN_LIMITS = {
  maxSources: MAX_PLAN_SOURCES,
  processingCeiling: { maxSourceBytes: PROCESSING_CEILING.maxSourceBytes, maxSourcePages: PROCESSING_CEILING.maxSourcePages },
} as const;

