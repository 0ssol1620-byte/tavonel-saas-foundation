/*
  W36-11 — the compile plan `preflight_compile` answers with, and the digest `request_compile` binds.

  V36 §10 says a signed plan covers the principal, the snapshot, the source scope, the destination, the
  allowed provider and region, the policy epoch, the budget, the expiry and a nonce, and that approval is a
  step separate from the model. This module is the shape of that plan and the digest over it. It reads no
  store and starts nothing: a plan is a value, and the digest is what a later request points at so the
  server can tell "the plan I was shown" from "a plan like it".

  Nothing here is calibrated. A route on the card and a cost interval are configuration read by the caller
  (lib/v36/compile-routes.ts); this module only holds them to their shape, refuses a plan that would spend
  more than its cap, and says which workflow error a caller should get when the plan is no longer usable.

  The digest is over one canonical serialisation, not over "the object as it arrived": the field order is
  fixed here, document ids and routes are sorted, and no timestamp is re-read from a clock. Two servers that
  build the same plan therefore produce the same digest, which is what makes the binding check meaningful.
*/

import { createHash } from "node:crypto";

export const COMPILE_PLAN_SCHEMA = "tavonel.compile_plan.v1";

/** The longest a plan may wait for a person's approval. A longer one is refused, not silently shortened. */
export const COMPILE_PLAN_MAX_TTL_MS = 60 * 60 * 1_000;

/** The most documents one plan may cover: the enqueue path refuses more, and a plan that cannot be run is not a plan. */
export const COMPILE_PLAN_MAX_DOCUMENTS = 5_000;

const WORKSPACE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const COLLECTION = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const NONCE = /^[0-9a-f]{32}$/;
const CURRENCY = /^[A-Z]{3}$/;
const CONTROL = /[\u0000-\u001f\u007f]/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** An instant in exactly the form `toISOString` writes: anything else is refused rather than parsed loosely. */
export function isPlanInstant(value: unknown): value is string {
  if (typeof value !== "string" || CONTROL.test(value)) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}

export type CompileRoute = Readonly<{ routeId: string; provider: string; region: string }>;
export type CompileCostInterval = Readonly<{ currency: string; minUnits: number; maxUnits: number }>;
export type CompileBudgetCap = Readonly<{ currency: string; units: number }>;

export type CompilePlan = Readonly<{
  schemaVersion: typeof COMPILE_PLAN_SCHEMA;
  workspaceKey: string;
  collectionId: string;
  /** Sorted and de-duplicated, so the digest does not depend on the order a caller listed them in. */
  documentIds: readonly string[];
  /** The approved source scope this plan was cut for. Not a user id and not a workspace id. */
  scopeHandle: string;
  snapshotId: string;
  /** The policy epoch the eligibility and the price were read under. A later epoch makes the plan stale. */
  policyEpoch: string;
  routes: readonly CompileRoute[];
  costInterval: CompileCostInterval;
  budgetCap: CompileBudgetCap;
  expiresAt: string;
  nonce: string;
  createdAt: string;
}>;

export type CompilePlanInput = Readonly<{
  workspaceKey: string;
  collectionId: string;
  documentIds: readonly string[];
  scopeHandle: string;
  snapshotId: string;
  policyEpoch: string;
  routes: readonly CompileRoute[];
  costInterval: CompileCostInterval;
  budgetCap: CompileBudgetCap;
  expiresAt: string;
  nonce: string;
  createdAt: string;
}>;

export type CompilePlanRefusal = Readonly<{ ok: false; code: "PLAN_INVALID" }>;

const refuse = (): CompilePlanRefusal => ({ ok: false, code: "PLAN_INVALID" });

const routeOf = (value: unknown): CompileRoute | null => {
  if (!isRecord(value)) return null;
  const { routeId, provider, region } = value;
  if (Object.keys(value).some((key) => key !== "routeId" && key !== "provider" && key !== "region")) return null;
  if (typeof routeId !== "string" || !TOKEN.test(routeId)) return null;
  if (typeof provider !== "string" || !TOKEN.test(provider)) return null;
  if (typeof region !== "string" || !TOKEN.test(region)) return null;
  return { routeId, provider, region };
};

/**
 * A plan from its parts. Every field is checked, the document list and the route list are normalised, and the
 * expiry must be after the creation and within the TTL: a plan is a bounded promise, not an open one.
 */
export function createCompilePlan(input: unknown): { ok: true; plan: CompilePlan } | CompilePlanRefusal {
  if (!isRecord(input)) return refuse();
  // `schemaVersion` is accepted when reading a stored plan back; it is not a field a caller chooses.
  const keys = [
    "schemaVersion", "workspaceKey", "collectionId", "documentIds", "scopeHandle", "snapshotId", "policyEpoch",
    "routes", "costInterval", "budgetCap", "expiresAt", "nonce", "createdAt",
  ] as const;
  if (Object.keys(input).some((key) => !(keys as readonly string[]).includes(key))) return refuse();
  if (input.schemaVersion !== undefined && input.schemaVersion !== COMPILE_PLAN_SCHEMA) return refuse();

  const { workspaceKey, collectionId, scopeHandle, snapshotId, policyEpoch, expiresAt, nonce, createdAt } = input;
  if (typeof workspaceKey !== "string" || !WORKSPACE.test(workspaceKey)) return refuse();
  if (typeof collectionId !== "string" || !COLLECTION.test(collectionId)) return refuse();
  if (typeof scopeHandle !== "string" || !TOKEN.test(scopeHandle)) return refuse();
  if (typeof snapshotId !== "string" || !TOKEN.test(snapshotId)) return refuse();
  if (typeof policyEpoch !== "string" || !TOKEN.test(policyEpoch)) return refuse();
  if (typeof nonce !== "string" || !NONCE.test(nonce)) return refuse();
  if (!isPlanInstant(createdAt) || !isPlanInstant(expiresAt)) return refuse();
  const created = Date.parse(createdAt);
  const expires = Date.parse(expiresAt);
  if (expires <= created || expires - created > COMPILE_PLAN_MAX_TTL_MS) return refuse();

  const documents = input.documentIds;
  if (!Array.isArray(documents) || documents.length < 1 || documents.length > COMPILE_PLAN_MAX_DOCUMENTS) return refuse();
  if (!documents.every((id) => typeof id === "string" && UUID.test(id))) return refuse();
  const documentIds = [...new Set(documents as string[])].sort();

  const listed = input.routes;
  if (!Array.isArray(listed) || listed.length < 1 || listed.length > 16) return refuse();
  const routes = listed.map(routeOf);
  if (routes.some((route): route is null => route === null)) return refuse();
  const qualified = (routes as CompileRoute[]).sort((a, b) => a.routeId.localeCompare(b.routeId));
  if (new Set(qualified.map((route) => route.routeId)).size !== qualified.length) return refuse();

  const cost = input.costInterval;
  if (!isRecord(cost) || Object.keys(cost).some((key) => key !== "currency" && key !== "minUnits" && key !== "maxUnits")) return refuse();
  if (typeof cost.currency !== "string" || !CURRENCY.test(cost.currency)) return refuse();
  if (!Number.isSafeInteger(cost.minUnits) || (cost.minUnits as number) < 0) return refuse();
  if (!Number.isSafeInteger(cost.maxUnits) || (cost.maxUnits as number) < (cost.minUnits as number)) return refuse();

  const cap = input.budgetCap;
  if (!isRecord(cap) || Object.keys(cap).some((key) => key !== "currency" && key !== "units")) return refuse();
  if (typeof cap.currency !== "string" || !CURRENCY.test(cap.currency) || cap.currency !== cost.currency) return refuse();
  if (!Number.isSafeInteger(cap.units) || (cap.units as number) < 1) return refuse();

  return {
    ok: true,
    plan: {
      schemaVersion: COMPILE_PLAN_SCHEMA,
      workspaceKey,
      collectionId,
      documentIds,
      scopeHandle,
      snapshotId,
      policyEpoch,
      routes: qualified,
      costInterval: { currency: cost.currency, minUnits: cost.minUnits as number, maxUnits: cost.maxUnits as number },
      budgetCap: { currency: cap.currency, units: cap.units as number },
      expiresAt,
      nonce,
      createdAt,
    },
  };
}

/** The canonical bytes the digest is over: fixed field order, sorted lists, no digest field inside. */
export function canonicalCompilePlan(plan: CompilePlan): string {
  return JSON.stringify({
    schemaVersion: COMPILE_PLAN_SCHEMA,
    workspaceKey: plan.workspaceKey,
    collectionId: plan.collectionId,
    documentIds: [...plan.documentIds].sort(),
    scopeHandle: plan.scopeHandle,
    snapshotId: plan.snapshotId,
    policyEpoch: plan.policyEpoch,
    routes: [...plan.routes].sort((a, b) => a.routeId.localeCompare(b.routeId))
      .map((route) => ({ routeId: route.routeId, provider: route.provider, region: route.region })),
    costInterval: { currency: plan.costInterval.currency, minUnits: plan.costInterval.minUnits, maxUnits: plan.costInterval.maxUnits },
    budgetCap: { currency: plan.budgetCap.currency, units: plan.budgetCap.units },
    expiresAt: plan.expiresAt,
    nonce: plan.nonce,
    createdAt: plan.createdAt,
  });
}

const sha256 = (text: string) => `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}` as const;

/** What a caller points at later. Same plan, same digest; any different byte inside it, a different digest. */
export function compilePlanDigest(plan: CompilePlan): string {
  return sha256(canonicalCompilePlan(plan));
}

/**
 * A hash of the scope the plan was cut for: workspace, collection, the sorted document set, the approved
 * scope handle and the snapshot. It is an identifier for the scope, not a signature; the signature is the
 * approval receipt (lib/v36/compile-plan-receipt.ts).
 */
export function compileScopeHash(plan: CompilePlan): string {
  return sha256(JSON.stringify([plan.workspaceKey, plan.collectionId, [...plan.documentIds].sort(), plan.scopeHandle, plan.snapshotId]));
}

export type CompilePreflight = Readonly<{
  plan_digest: string;
  scope_hash: string;
  snapshot_id: string;
  policy_epoch: string;
  eligible_routes: readonly CompileRoute[];
  cost_interval: CompileCostInterval;
  budget_cap: CompileBudgetCap;
  expires_at: string;
}>;

/**
 * The `preflight_compile` answer. It names what the plan would cover and what it could cost, and it carries
 * no document list: a caller that was not given the scope does not learn it from a preflight.
 */
export function compilePreflight(plan: CompilePlan, digest = compilePlanDigest(plan)): CompilePreflight {
  return {
    plan_digest: digest,
    scope_hash: compileScopeHash(plan),
    snapshot_id: plan.snapshotId,
    policy_epoch: plan.policyEpoch,
    eligible_routes: plan.routes.map((route) => ({ ...route })),
    cost_interval: { ...plan.costInterval },
    budget_cap: { ...plan.budgetCap },
    expires_at: plan.expiresAt,
  };
}

/** The same document set, as sets: a plan for five documents is not a plan for four of them. */
export function planCovers(plan: CompilePlan, documentIds: readonly string[]): boolean {
  if (documentIds.some((id) => !UUID.test(id))) return false;
  const planned = new Set(plan.documentIds);
  const asked = new Set(documentIds);
  if (planned.size !== asked.size) return false;
  for (const id of asked) if (!planned.has(id)) return false;
  return true;
}

/**
 * Why a plan may not be used now, as one of the workflow error codes, or null when it may.
 *
 * The order is the one a caller should be told: a plan that is not the plan (digest), then one cut for
 * another workspace (a conflict, said without naming the other workspace), then one that expired, then one
 * that cannot afford its cheapest eligible route, then one with no eligible route left.
 */
export function compilePlanRefusal(
  plan: CompilePlan,
  expected: Readonly<{ digest: string; workspaceKey: string; now: Date }>,
): "STALE_PLAN" | "CONFLICT" | "BUDGET_EXCEEDED" | "ROUTE_UNAVAILABLE" | null {
  if (compilePlanDigest(plan) !== expected.digest) return "STALE_PLAN";
  if (plan.workspaceKey !== expected.workspaceKey) return "CONFLICT";
  if (Date.parse(plan.expiresAt) <= expected.now.getTime()) return "STALE_PLAN";
  if (plan.routes.length === 0) return "ROUTE_UNAVAILABLE";
  if (plan.costInterval.minUnits > plan.budgetCap.units) return "BUDGET_EXCEEDED";
  return null;
}

/** A policy epoch that moved after the plan was cut makes it stale, whoever changed the policy. */
export function policyEpochRefusal(plan: CompilePlan, currentEpoch: string): "STALE_PLAN" | null {
  return plan.policyEpoch === currentEpoch ? null : "STALE_PLAN";
}
