import { createHash } from "node:crypto";
import { getFoundationBillingAccount } from "./billing-store";
import type { BridgePrincipal } from "./bridge-auth";
import { CONNECT_CONSENT_TEXT_VERSION } from "./connect/consent";
import { isAcceptedConsentTextVersion } from "./connect/consent-versions";
import type { ConsentRecord, PartialApprovalOrder, RouteKind, SkipReason } from "./connect/contracts";
import { ROUTE_KINDS, SKIP_REASONS } from "./connect/contracts";
import {
  PLAN_MAX_ITEM_BYTES, issuedRecord, quotePlan, verifyPlanApproval,
  type AllowanceSnapshot, type Approval, type BridgePlan, type PlanConsents, type PlanItem, type PlanQuote,
} from "./connect/plan-quote";
import { readSupabaseAdminConfig, supabaseAdminRequest } from "./supabase-admin";
import { STANDARD_UNITS_PER_PAGE, intakePricingFingerprint, type PageEstimateBasis } from "./usage-pricing";

/*
  WO-CN-06 — the ingest plan store, the quote it issues, and the single-use approval (design 4.3, 6.2, 6.3; threat T-7, T-11, T-12, T-24).
  Server half of migration 20261201000100.

  What is stored: opaque item ids with type, size, a page claim and a route. No file name, no path, no content: there is nowhere to put one.
  What the Bridge may say: the plan. It never says what the person agreed to -- `consents` in a submitted plan is refused -- because
  agreement is the person's act in a signed-in session and is recorded on the approval, per route, with the text version it was given.

  The sequence: the Bridge creates a plan (draft) and asks for a quote (consents all false: the figures, and what still needs agreement).
  The person, in the web workspace, asks for a quote with the routes they agree to; the server issues it and keeps the issued record (the
  digest and its own clock; lib/connect/plan-quote.ts issuedRecord). The person approves what they were shown: the server rebuilds the quote
  from the stored plan and compares it byte for byte (verifyPlanApproval), re-checks price and allowance, and spends the approval ONCE
  inside the database transaction that raises the grant's envelope counters (consume_foundation_ingest_quote). A price or allowance that
  moved since the quote is QUOTE_STALE; a quote that was replaced is PROPOSAL_PREVIEW_CHANGED; a second confirmation is refused.

  Every export never throws and answers `{ ok: false, code, status }`. Nothing here decides who may call it.
*/

/** A plan holds at most this many items, and at most PLAN_CLOUD_ITEMS_MAX that go to the cloud route (threat T-11, T-27). Start values, uncalibrated. */
export const PLAN_ITEMS_MAX = 1000;
export const PLAN_CLOUD_ITEMS_MAX = 128;
export const PLAN_BODY_MAX_BYTES = 524_288;
/** Plans waiting for a decision, per person. Start value, uncalibrated. */
export const PLAN_OPEN_LIMIT = 20;
export const PLAN_LIST_LIMIT = 100;

export type IngestFailure = { ok: false; code: string; status: number; reason?: string };
const fail = (code: string, status: number, reason?: string): IngestFailure => ({ ok: false, code, status, ...(reason ? { reason } : {}) });
const UNAVAILABLE = fail("UNAVAILABLE", 503);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WORKSPACE_KEY = /^pilot-[A-Za-z0-9]{1,16}$/;
const SHA256 = /^sha256:[a-f0-9]{64}$/;
const ITEM_ID = /^[A-Za-z0-9_-]{1,64}$/;
const CLIENT_KEY = /^[A-Za-z0-9._:-]{8,128}$/;
const MIME = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/i;
const BASES: readonly PageEstimateBasis[] = ["pdf_page_tree", "image", "pptx_slides", "docx_declared"];
const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const isCount = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const sameKeys = (v: Record<string, unknown>, allowed: readonly string[], required: readonly string[]) =>
  Object.keys(v).every((k) => allowed.includes(k)) && required.every((k) => k in v);

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (isRecord(value)) {
    const entries = Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : 1));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}
const sha256 = (text: string) => `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;
const isCloud = (route: PlanItem["route"]) => route === "cloud_native" || route === "cloud_ocr";

// ---- the plan a Bridge submits ---------------------------------------------------------------------------------------------

export type SubmittedPlan = {
  clientKey: string;
  items: PlanItem[];
  localEngineInstalled: boolean;
  order: PartialApprovalOrder;
};

const ITEM_KEYS = ["itemId", "mime", "bytes", "claimedPages", "claimedBasis", "route", "skipReason", "folderOrder"] as const;

/** The plan a Bridge submitted, checked key by key; null for anything else. A submitted `consents` key is refused: only a person agrees. */
export function parseSubmittedPlan(raw: unknown): SubmittedPlan | null {
  if (!isRecord(raw) || !sameKeys(raw, ["clientKey", "items", "localEngineInstalled", "order"], ["clientKey", "items", "localEngineInstalled"])) return null;
  const { clientKey, items, localEngineInstalled } = raw;
  const order = raw.order === undefined ? "smaller_first" : raw.order;
  if (typeof clientKey !== "string" || !CLIENT_KEY.test(clientKey) || typeof localEngineInstalled !== "boolean"
    || (order !== "smaller_first" && order !== "folder_order")
    || !Array.isArray(items) || items.length < 1 || items.length > PLAN_ITEMS_MAX) return null;
  const seen = new Set<string>();
  const out: PlanItem[] = [];
  for (const entry of items) {
    if (!isRecord(entry) || !sameKeys(entry, ITEM_KEYS, ["itemId", "mime", "bytes", "claimedPages", "claimedBasis", "route", "folderOrder"])) return null;
    const { itemId, mime, bytes, claimedPages, claimedBasis, route, folderOrder } = entry;
    const skipReason = entry.skipReason ?? null;
    if (typeof itemId !== "string" || !ITEM_ID.test(itemId) || seen.has(itemId)
      || typeof mime !== "string" || mime.length > 255 || !MIME.test(mime)
      || !isCount(bytes) || bytes > PLAN_MAX_ITEM_BYTES
      || (claimedPages !== null && (!isCount(claimedPages) || claimedPages > 10_000))
      || (claimedBasis !== null && !BASES.includes(claimedBasis as PageEstimateBasis))
      || (claimedPages === null) !== (claimedBasis === null)
      || (route !== "needs_decision" && !(ROUTE_KINDS as readonly unknown[]).includes(route))
      || (skipReason !== null && !(SKIP_REASONS as readonly unknown[]).includes(skipReason))
      || !isCount(folderOrder) || folderOrder > 1_000_000) return null;
    seen.add(itemId);
    out.push({
      itemId, mime, bytes, claimedPages: claimedPages as number | null, claimedBasis: claimedBasis as PageEstimateBasis | null,
      route: route as RouteKind | "needs_decision", skipReason: skipReason as SkipReason | null, folderOrder,
    });
  }
  if (out.filter((i) => isCloud(i.route)).length > PLAN_CLOUD_ITEMS_MAX) return null;
  return { clientKey, items: out, localEngineInstalled, order };
}

/** The digest of what the plan says, independent of the order items arrived in. */
export const manifestDigestOf = (items: readonly PlanItem[], localEngineInstalled: boolean): string =>
  sha256(canonical({ items: [...items].sort((a, b) => (a.itemId < b.itemId ? -1 : 1)), localEngineInstalled }));

// ---- the store ---------------------------------------------------------------------------------------------------------------

type RpcAnswer = { ok: true; body: unknown } | { ok: false; message: string };
async function rpc(name: string, args: Record<string, unknown>): Promise<RpcAnswer | null> {
  const config = readSupabaseAdminConfig();
  if (!config) return null;
  try {
    const response = await supabaseAdminRequest(config, `/rest/v1/rpc/${name}`, { method: "POST", body: JSON.stringify(args) });
    const text = await response.text();
    const body: unknown = text === "" ? null : JSON.parse(text);
    if (!response.ok) return { ok: false, message: isRecord(body) && typeof body.message === "string" ? body.message : "" };
    return { ok: true, body };
  } catch {
    return { ok: false, message: "" };
  }
}

/** The RPC refusals every call may meet, as the codes a person or a Bridge reads. */
function refusalOf(message: string): IngestFailure {
  const has = (token: string) => message.includes(token);
  if (has("source_grant_not_live")) return fail("GRANT_REVOKED", 409, "grant_not_live");
  if (has("source_grant_not_cloud")) return fail("ROUTE_POLICY_LOCAL_ONLY", 403);
  if (has("ingest_plan_not_found")) return fail("NOT_FOUND", 404);
  if (has("ingest_plan_not_open")) return fail("QUOTE_STALE", 409, "plan_not_open");
  if (has("ingest_quote_consumed")) return fail("QUOTE_STALE", 409, "already_consumed");
  if (has("ingest_quote_stale")) return fail("PROPOSAL_PREVIEW_CHANGED", 409, "digest_replaced");
  if (has("envelope_exceeded")) return fail("ENVELOPE_EXCEEDED", 409);
  if (has("ingest_plan_limit")) return fail("PLAN_LIMIT_REACHED", 409);
  if (has("ingest_plan_idempotency_conflict")) return fail("IDEMPOTENCY_CONFLICT", 409);
  if (has("api_key_authorization_changed")) return fail("AUTHORIZATION_CHANGED_RETRY", 403);
  return UNAVAILABLE;
}

export type GrantLimits = {
  live: boolean;
  routePolicy: string;
  actions: readonly string[];
  maxFiles: number;
  usedFiles: number;
  maxCredits: number;
  maxCreditsPerPlan: number;
  usedCredits: number;
  shareWithAgent: string;
};

/** A plan row as the store answers it. Internal: never sent to a client as it is. */
export type StoredPlan = {
  planId: string;
  grantId: string;
  state: string;
  expired: boolean;
  plan: { items: PlanItem[]; localEngineInstalled: boolean };
  manifestDigest: string;
  itemCount: number;
  cloudItemCount: number;
  order: PartialApprovalOrder;
  consents: PlanConsents | null;
  issuedDigest: string | null;
  issuedAtMs: number | null;
  pricingFingerprint: string | null;
  quote: PlanQuote | null;
  approval: Record<string, unknown> | null;
  approvedFiles: number;
  approvedBytes: number;
  approvedCredits: number;
  createdAt: string;
  expiresAt: string;
  approvedAt: string | null;
  grant: GrantLimits;
};

function parseStored(value: unknown): StoredPlan | null {
  if (!isRecord(value) || typeof value.planId !== "string" || !UUID.test(value.planId) || typeof value.grantId !== "string" || !UUID.test(value.grantId)
    || typeof value.state !== "string" || typeof value.expired !== "boolean" || !isRecord(value.plan) || !Array.isArray(value.plan.items)
    || typeof value.plan.localEngineInstalled !== "boolean" || typeof value.manifestDigest !== "string" || !SHA256.test(value.manifestDigest)
    || !isCount(value.itemCount) || !isCount(value.cloudItemCount) || (value.order !== "smaller_first" && value.order !== "folder_order")
    || !isCount(value.approvedFiles) || !isCount(value.approvedBytes) || !isCount(value.approvedCredits)
    || typeof value.createdAt !== "string" || typeof value.expiresAt !== "string" || !isRecord(value.grant)) return null;
  const g = value.grant;
  if (typeof g.live !== "boolean" || typeof g.routePolicy !== "string" || !Array.isArray(g.actions) || !isCount(g.maxFiles) || !isCount(g.usedFiles)
    || !isCount(g.maxCredits) || !isCount(g.maxCreditsPerPlan) || !isCount(g.usedCredits) || typeof g.shareWithAgent !== "string") return null;
  const consents = value.consents === null || value.consents === undefined ? null : isRecord(value.consents) ? (value.consents as unknown as PlanConsents) : undefined;
  const quote = value.quote === null || value.quote === undefined ? null : isRecord(value.quote) ? (value.quote as unknown as PlanQuote) : undefined;
  const issuedDigest = value.issuedDigest === null || value.issuedDigest === undefined ? null : typeof value.issuedDigest === "string" && SHA256.test(value.issuedDigest) ? value.issuedDigest : undefined;
  const issuedAtMs = value.issuedAtMs === null || value.issuedAtMs === undefined ? null : isCount(value.issuedAtMs) ? value.issuedAtMs : undefined;
  const approval = value.approval === null || value.approval === undefined ? null : isRecord(value.approval) ? value.approval : undefined;
  if (consents === undefined || quote === undefined || issuedDigest === undefined || issuedAtMs === undefined || approval === undefined) return null;
  return {
    planId: value.planId, grantId: value.grantId, state: value.state, expired: value.expired,
    plan: { items: value.plan.items as PlanItem[], localEngineInstalled: value.plan.localEngineInstalled },
    manifestDigest: value.manifestDigest, itemCount: value.itemCount, cloudItemCount: value.cloudItemCount, order: value.order,
    consents, issuedDigest, issuedAtMs, pricingFingerprint: typeof value.pricingFingerprint === "string" ? value.pricingFingerprint : null, quote, approval,
    approvedFiles: value.approvedFiles, approvedBytes: value.approvedBytes, approvedCredits: value.approvedCredits,
    createdAt: value.createdAt, expiresAt: value.expiresAt, approvedAt: typeof value.approvedAt === "string" ? value.approvedAt : null,
    grant: {
      live: g.live, routePolicy: g.routePolicy, actions: g.actions as string[], maxFiles: g.maxFiles, usedFiles: g.usedFiles, maxCredits: g.maxCredits,
      maxCreditsPerPlan: g.maxCreditsPerPlan, usedCredits: g.usedCredits, shareWithAgent: g.shareWithAgent,
    },
  };
}

/** One plan, scoped to the workspace and, for a Bridge, to its grant. Anything else, an absent or malformed id included, is the same NOT_FOUND. */
export async function readIngestPlan(workspaceKey: string, planId: string, grantId: string | null): Promise<{ ok: true; plan: StoredPlan } | IngestFailure> {
  if (!WORKSPACE_KEY.test(String(workspaceKey)) || typeof planId !== "string" || !UUID.test(planId) || (grantId !== null && !UUID.test(grantId))) return fail("NOT_FOUND", 404);
  const answer = await rpc("read_foundation_ingest_plan", { p_workspace_key: workspaceKey, p_plan_id: planId, p_grant_id: grantId });
  if (answer === null || !answer.ok) return UNAVAILABLE;
  if (answer.body === null) return fail("NOT_FOUND", 404);
  const plan = parseStored(answer.body);
  return plan ? { ok: true, plan } : UNAVAILABLE;
}

export type PlanSummary = {
  planId: string; grantId: string; deviceLabel: string; state: string; expired: boolean; itemCount: number; cloudItemCount: number;
  quoted: boolean; createdAt: string; expiresAt: string; approvedAt: string | null;
};
export async function listIngestPlans(workspaceKey: string): Promise<{ ok: true; plans: PlanSummary[]; truncated: boolean } | IngestFailure> {
  if (!WORKSPACE_KEY.test(String(workspaceKey))) return fail("NOT_FOUND", 404);
  const answer = await rpc("list_foundation_ingest_plans", { p_workspace_key: workspaceKey, p_limit: PLAN_LIST_LIMIT + 1 });
  if (answer === null || !answer.ok || !Array.isArray(answer.body)) return UNAVAILABLE;
  const plans: PlanSummary[] = [];
  for (const row of answer.body) {
    if (!isRecord(row) || typeof row.planId !== "string" || typeof row.grantId !== "string" || typeof row.deviceLabel !== "string" || typeof row.state !== "string"
      || typeof row.expired !== "boolean" || !isCount(row.itemCount) || !isCount(row.cloudItemCount) || typeof row.quoted !== "boolean"
      || typeof row.createdAt !== "string" || typeof row.expiresAt !== "string") return UNAVAILABLE;
    plans.push({
      planId: row.planId, grantId: row.grantId, deviceLabel: row.deviceLabel, state: row.state, expired: row.expired, itemCount: row.itemCount,
      cloudItemCount: row.cloudItemCount, quoted: row.quoted, createdAt: row.createdAt, expiresAt: row.expiresAt,
      approvedAt: typeof row.approvedAt === "string" ? row.approvedAt : null,
    });
  }
  return { ok: true, plans: plans.slice(0, PLAN_LIST_LIMIT), truncated: plans.length > PLAN_LIST_LIMIT };
}

/** Creates the plan, idempotently by (grant, client key). Only a grant that may send files can hold a plan that has items to send. */
export async function createIngestPlan(principal: BridgePrincipal, submitted: SubmittedPlan): Promise<{ ok: true; planId: string; state: string; created: boolean } | IngestFailure> {
  const cloud = submitted.items.filter((i) => isCloud(i.route)).length;
  if (cloud > 0 && (principal.routePolicy !== "cloud_allowed" || !principal.actions.includes("upload_for_processing"))) return fail("ROUTE_POLICY_LOCAL_ONLY", 403);
  const answer = await rpc("create_foundation_ingest_plan", {
    p_workspace_key: principal.workspaceKey,
    p_grant_id: principal.grantId,
    p_client_key: submitted.clientKey,
    p_plan: { items: submitted.items, localEngineInstalled: submitted.localEngineInstalled },
    p_manifest_digest: manifestDigestOf(submitted.items, submitted.localEngineInstalled),
    p_item_count: submitted.items.length,
    p_cloud_item_count: cloud,
    p_order: submitted.order,
    p_open_limit: PLAN_OPEN_LIMIT,
  });
  if (answer === null) return UNAVAILABLE;
  if (!answer.ok) return refusalOf(answer.message);
  const body = answer.body;
  if (!isRecord(body) || typeof body.planId !== "string" || !UUID.test(body.planId) || typeof body.state !== "string" || typeof body.created !== "boolean") return UNAVAILABLE;
  return { ok: true, planId: body.planId, state: body.state, created: body.created };
}

// ---- allowance and price: what the quote is made against ---------------------------------------------------------------------

export type Deps = {
  now: () => Date;
  pricingFingerprint: () => Promise<string>;
  /** pages left in this workspace's allowance, and a revision that changes whenever it does. */
  allowance: (workspaceKey: string, userId: string) => Promise<{ ok: true; pagesLeft: number; revision: string } | IngestFailure>;
};

/*
  The default reader derives pages from the workspace's credit balance (lib/billing-store.ts): one credit is one processing unit and a
  page is STANDARD_UNITS_PER_PAGE units (lib/usage-pricing.ts), MINUS what plans already approved have promised and nothing has reserved yet
  (foundation_ingest_plan_commitments), so the allowance shown and used for a new quote can never be overstated by an earlier approval.
  It does NOT read a plan's included-page meter, which has no reader in this codebase yet; a billing hold or an inactive subscription reads
  as zero, and a commitment count that cannot be read stops the quote (UNAVAILABLE) rather than guessing zero.
  Caveat, kept as a number: the page is priced at the STANDARD 4 units, and a complex page costs up to MAX_UNITS_PER_PAGE (6), up to 1.5x as
  much. A quote that fits "pages left" by this arithmetic can therefore still need up to 1.5x the credits for those pages; that is
  caught where it spends: the approval charges the envelope the quote's MAXIMUM credits and the meter refuses a reservation the balance
  cannot cover (CN-07 pauses with NEEDS_ALLOWANCE). It is a display bound, not a reservation.
  The approval re-reads it and a change since the quote is QUOTE_STALE. A reviewer decides whether this is the allowance (NOTES).
*/
export function allowanceFrom(
  account: { creditBalance: number; subscriptionStatus: unknown; billingHold: boolean; planCode?: unknown; accessPlan?: unknown },
  committedCredits: number,
): { pagesLeft: number; revision: string } {
  const blocked = account.billingHold || account.subscriptionStatus === "inactive";
  const spendable = Math.max(0, account.creditBalance - Math.max(0, committedCredits));
  const pagesLeft = blocked ? 0 : Math.floor(spendable / STANDARD_UNITS_PER_PAGE);
  const revision = sha256(canonical({ balance: account.creditBalance, committed: committedCredits, status: account.subscriptionStatus, hold: account.billingHold, plan: account.planCode ?? account.accessPlan })).slice(7, 31);
  return { pagesLeft, revision };
}

async function defaultAllowance(workspaceKey: string, userId: string) {
  const billing = await getFoundationBillingAccount(workspaceKey, userId);
  if (!billing.ok) return UNAVAILABLE;
  const answered = await rpc("foundation_ingest_plan_commitments", { p_workspace_key: workspaceKey });
  if (!answered || !answered.ok || !isRecord(answered.body) || !isCount(answered.body.credits)) return UNAVAILABLE;
  return { ok: true as const, ...allowanceFrom(billing.account, answered.body.credits) };
}

export const DEFAULT_DEPS: Deps = { now: () => new Date(), pricingFingerprint: () => intakePricingFingerprint(), allowance: defaultAllowance };

function snapshotOf(stored: StoredPlan, allowance: { pagesLeft: number; revision: string }, now: Date): AllowanceSnapshot {
  const g = stored.grant;
  // The person's own limit: what is left of the grant's credits, never more than one plan may use; and the grant's files left.
  const envelopeCreditsLeft = Math.max(0, Math.min(g.maxCredits - g.usedCredits, g.maxCreditsPerPlan));
  const filesLeft = Math.max(0, g.maxFiles - g.usedFiles);
  return {
    revision: `${allowance.revision}:${envelopeCreditsLeft}:${filesLeft}`, asOf: now.toISOString(), pagesLeft: allowance.pagesLeft, filesLeft,
    envelopeCreditsLeft, upgradeUrl: "/billing",
  };
}

const NO_CONSENT = (): PlanConsents => ({ textVersion: CONNECT_CONSENT_TEXT_VERSION, cloud_native: false, cloud_ocr: false, local_only_items: false });
const planOf = (stored: StoredPlan, consents: PlanConsents): BridgePlan => ({ items: stored.plan.items, consents, localEngineInstalled: stored.plan.localEngineInstalled });
const sameConsents = (a: PlanConsents, b: PlanConsents) => canonical(a) === canonical(b);

/** A person's agreement per route, exactly the three route kinds and the version of the text they were shown. Null for anything else. */
export function parseConsents(raw: unknown): PlanConsents | null {
  if (!isRecord(raw) || !sameKeys(raw, ["textVersion", "cloud_native", "cloud_ocr", "local_only_items"], ["textVersion", "cloud_native", "cloud_ocr", "local_only_items"])) return null;
  if (!isAcceptedConsentTextVersion(raw.textVersion) || typeof raw.cloud_native !== "boolean" || typeof raw.cloud_ocr !== "boolean" || typeof raw.local_only_items !== "boolean") return null;
  return { textVersion: raw.textVersion, cloud_native: raw.cloud_native, cloud_ocr: raw.cloud_ocr, local_only_items: raw.local_only_items };
}

function quoteFailure(code: string, reason: string): IngestFailure {
  return fail(code, code === "INPUT_INVALID" ? 400 : 409, reason);
}

/**
 * Issues a quote for an open plan and keeps the issued record. `consents` null = the Bridge asking (every route not agreed: the figures
 * and what still needs a yes); a person passes what they agreed to. A re-quote replaces the earlier issued record.
 */
export async function issueIngestQuote(input: {
  workspaceKey: string;
  planId: string;
  grantId: string | null;
  userId: string;
  consents: PlanConsents | null;
  order?: PartialApprovalOrder;
  deps?: Partial<Deps>;
}): Promise<{ ok: true; quote: PlanQuote; state: string } | IngestFailure> {
  const deps = { ...DEFAULT_DEPS, ...input.deps };
  const read = await readIngestPlan(input.workspaceKey, input.planId, input.grantId);
  if (!read.ok) return read;
  const stored = read.plan;
  if (!stored.grant.live) return fail("GRANT_REVOKED", 409, "grant_not_live");
  if (stored.expired || (stored.state !== "draft" && stored.state !== "proposed")) return fail("QUOTE_STALE", 409, "plan_not_open");
  const now = deps.now();
  const allowance = await deps.allowance(input.workspaceKey, input.userId);
  if (!allowance.ok) return allowance;
  let fingerprint: string;
  try { fingerprint = await deps.pricingFingerprint(); } catch { return UNAVAILABLE; }
  const consents = input.consents ?? NO_CONSENT();
  const order = input.order ?? stored.order;
  const quoted = await quotePlan({ plan: planOf(stored, consents), allowance: snapshotOf(stored, allowance, now), pricingFingerprint: fingerprint, now, order });
  if (!quoted.ok) return quoteFailure(quoted.code, quoted.reason);
  const record = issuedRecord(quoted.quote);
  const answer = await rpc("store_foundation_ingest_quote", {
    p_workspace_key: input.workspaceKey, p_plan_id: input.planId, p_consents: consents, p_order: order, p_issued_digest: record.digest,
    p_issued_at_ms: record.issuedAtMs, p_pricing_fingerprint: fingerprint, p_quote: quoted.quote,
  });
  if (answer === null) return UNAVAILABLE;
  if (!answer.ok) return refusalOf(answer.message);
  return { ok: true, quote: quoted.quote, state: "proposed" };
}

export type ApprovedPlan = {
  ok: true;
  planId: string;
  approvedItemIds: readonly string[];
  heldItemCount: number;
  approvedFiles: number;
  approvedBytes: number;
  approvedCredits: number;
  consentRecords: readonly ConsentRecord[];
  replayed: boolean;
};

/**
 * The approval. The person approves the quote they were shown: the digest and the consents they present must be the issued ones, the
 * price and the allowance must still be what the quote used, and the issued record is consumed once, in the transaction that raises the
 * grant's counters. `proposalId` (set by the proposal executor) makes a repeat of the same proposal answer with the first result.
 */
export async function approveIngestPlan(input: {
  workspaceKey: string;
  userId: string;
  authorizationRevision: number;
  planId: string;
  quoteDigest: string;
  consents: PlanConsents;
  approve: Approval;
  proposalId?: string;
  deps?: Partial<Deps>;
}): Promise<ApprovedPlan | IngestFailure> {
  const deps = { ...DEFAULT_DEPS, ...input.deps };
  if (typeof input.quoteDigest !== "string" || !SHA256.test(input.quoteDigest)) return fail("INPUT_INVALID", 400, "digest_invalid");
  const read = await readIngestPlan(input.workspaceKey, input.planId, null);
  if (!read.ok) return read;
  const stored = read.plan;
  // A repeat of the same proposal is the same answer, never a second spend (the registry's idempotency by proposal id).
  if (input.proposalId && stored.approval?.proposalId === input.proposalId && typeof stored.approval.textVersion === "string") {
    return replayOf(stored);
  }
  if (!stored.grant.live) return fail("GRANT_REVOKED", 409, "grant_not_live");
  if (stored.state === "approved" || stored.state === "transferring" || stored.state === "paused" || stored.state === "complete") return fail("QUOTE_STALE", 409, "already_consumed");
  if (stored.state !== "proposed" || stored.expired || stored.quote === null || stored.consents === null || stored.issuedDigest === null || stored.issuedAtMs === null) {
    return fail("QUOTE_STALE", 409, "plan_not_open");
  }
  // What the person is approving is what they were shown: the issued digest, with the routes they agreed to.
  if (stored.issuedDigest !== input.quoteDigest || !sameConsents(stored.consents, input.consents)) return fail("PROPOSAL_PREVIEW_CHANGED", 409, "digest_mismatch");
  const now = deps.now();
  const allowance = await deps.allowance(input.workspaceKey, input.userId);
  if (!allowance.ok) return allowance;
  let fingerprint: string;
  try { fingerprint = await deps.pricingFingerprint(); } catch { return UNAVAILABLE; }
  const currentAllowance = snapshotOf(stored, allowance, now);
  const plan = planOf(stored, stored.consents);
  const verified = await verifyPlanApproval({
    plan, quote: stored.quote, issued: { digest: stored.issuedDigest as `sha256:${string}`, issuedAtMs: stored.issuedAtMs },
    currentAllowance: { ...currentAllowance, asOf: stored.quote.allowance.asOf, upgradeUrl: stored.quote.allowance.upgradeUrl },
    currentPricingFingerprint: fingerprint, now, approve: input.approve,
  });
  if (!verified.ok) return fail(verified.code, verified.code === "INPUT_INVALID" ? 400 : 409, verified.reason);

  const approvedIds = new Set(verified.approvedItemIds);
  const approvedItems = stored.plan.items.filter((item) => approvedIds.has(item.itemId) && isCloud(item.route));
  if (approvedItems.length < 1) return fail("INPUT_INVALID", 400, "nothing_to_approve");
  // The envelope is charged the most these files can cost: the same quote function over exactly the approved items.
  const priced = await quotePlan({ plan: { ...plan, items: approvedItems }, allowance: currentAllowance, pricingFingerprint: fingerprint, now, order: stored.order });
  if (!priced.ok) return quoteFailure(priced.code, priced.reason);
  const files = approvedItems.length;
  const bytes = approvedItems.reduce((sum, item) => sum + item.bytes, 0);
  const credits = priced.quote.totals.credits.max;
  const recordedAt = now.toISOString();
  const byRoute = (route: "cloud_native" | "cloud_ocr") => approvedItems.filter((i) => i.route === route).length;
  const consentRecords: ConsentRecord[] = (["cloud_native", "cloud_ocr"] as const)
    .filter((route) => byRoute(route) > 0)
    .map((route) => ({ kind: route, textVersion: stored.consents!.textVersion, grantId: stored.grantId, planId: stored.planId, itemCount: byRoute(route), shareLevel: null, trainingAndBenchmarkUse: null, recordedAt, recordedBy: "signed_in_person" as const }));
  if (stored.consents.local_only_items && stored.plan.items.some((i) => i.route === "local_native")) {
    consentRecords.push({ kind: "local_only_items", textVersion: stored.consents.textVersion, grantId: stored.grantId, planId: stored.planId,
      itemCount: stored.plan.items.filter((i) => i.route === "local_native").length, shareLevel: null, trainingAndBenchmarkUse: null, recordedAt, recordedBy: "signed_in_person" as const });
  }
  const heldItemCount = stored.plan.items.filter((i) => isCloud(i.route) && !approvedIds.has(i.itemId)).length;
  const approval = {
    textVersion: stored.consents.textVersion, consents: stored.consents, mode: input.approve.mode, approvedItemIds: [...approvedIds].filter((id) => approvedItems.some((i) => i.itemId === id)),
    heldItemCount, routes: { cloud_native: byRoute("cloud_native"), cloud_ocr: byRoute("cloud_ocr") }, consentRecords,
    ...(input.proposalId ? { proposalId: input.proposalId } : {}),
  };
  const answer = await rpc("consume_foundation_ingest_quote", {
    p_workspace_key: input.workspaceKey, p_plan_id: input.planId, p_expected_digest: stored.issuedDigest, p_actor_user_id: input.userId,
    p_authorization_revision: input.authorizationRevision, p_approval: approval, p_files: files, p_bytes: bytes, p_credits: credits,
  });
  if (answer === null) return UNAVAILABLE;
  if (!answer.ok) return refusalOf(answer.message);
  const body = answer.body;
  if (!isRecord(body) || body.state !== "approved") return UNAVAILABLE;
  return { ok: true, planId: input.planId, approvedItemIds: approval.approvedItemIds, heldItemCount, approvedFiles: files, approvedBytes: bytes, approvedCredits: credits, consentRecords, replayed: false };
}

function replayOf(stored: StoredPlan): ApprovedPlan {
  const a = stored.approval ?? {};
  return {
    ok: true, planId: stored.planId, approvedItemIds: Array.isArray(a.approvedItemIds) ? (a.approvedItemIds as string[]) : [],
    heldItemCount: isCount(a.heldItemCount) ? a.heldItemCount : 0, approvedFiles: stored.approvedFiles, approvedBytes: stored.approvedBytes,
    approvedCredits: stored.approvedCredits, consentRecords: Array.isArray(a.consentRecords) ? (a.consentRecords as ConsentRecord[]) : [], replayed: true,
  };
}

// ---- views: what leaves the server -------------------------------------------------------------------------------------------

/** What a Bridge or a person is told of a plan. Counts, states and the quote; never the plan's items, never a digest of the manifest or a consumption key. */
export type PlanStatusView = {
  planId: string;
  state: string;
  expired: boolean;
  itemCount: number;
  cloudItemCount: number;
  order: PartialApprovalOrder;
  quote: PlanQuote | null;
  consents: PlanConsents | null;
  /** Present once approved: the opaque ids the Bridge may send, and how many cloud items stay held. */
  approved: { itemIds: readonly string[]; heldItemCount: number; approvedAt: string | null } | null;
  createdAt: string;
  expiresAt: string;
};

export function viewOfPlan(stored: StoredPlan): PlanStatusView {
  const a = stored.approval;
  const approved = a !== null && Array.isArray(a.approvedItemIds)
    ? { itemIds: a.approvedItemIds as string[], heldItemCount: isCount(a.heldItemCount) ? a.heldItemCount : 0, approvedAt: stored.approvedAt } : null;
  return {
    planId: stored.planId, state: stored.state, expired: stored.expired, itemCount: stored.itemCount, cloudItemCount: stored.cloudItemCount,
    order: stored.order, quote: stored.quote, consents: stored.consents, approved, createdAt: stored.createdAt, expiresAt: stored.expiresAt,
  };
}

// ---- ending plans with their grant ---------------------------------------------------------------------------------------------

/** Withdraws the plans of one grant that never reached an approval. Bookkeeping: the revoke is what stops the computer. */
export async function withdrawIngestPlansOfGrant(workspaceKey: string, grantId: string): Promise<{ ok: true; withdrawn: number } | IngestFailure> {
  if (!WORKSPACE_KEY.test(String(workspaceKey)) || !UUID.test(String(grantId))) return fail("NOT_FOUND", 404);
  const answer = await rpc("withdraw_foundation_ingest_plans_of_grant", { p_workspace_key: workspaceKey, p_grant_id: grantId });
  if (answer === null || !answer.ok || !isRecord(answer.body) || !isCount(answer.body.withdrawn)) return UNAVAILABLE;
  return { ok: true, withdrawn: answer.body.withdrawn };
}

export async function withdrawAllIngestPlans(): Promise<{ ok: true; withdrawn: number } | IngestFailure> {
  const answer = await rpc("withdraw_all_foundation_ingest_plans", {});
  if (answer === null || !answer.ok || !isRecord(answer.body) || !isCount(answer.body.withdrawn)) return UNAVAILABLE;
  return { ok: true, withdrawn: answer.body.withdrawn };
}
