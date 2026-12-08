/*
  W36-11 — where the eligible compile routes and their price come from.

  `preflight_compile` has to name eligible routes, a cost interval and a policy epoch or it has nothing to
  answer. None of those exist in this repository as measured facts, so this module reads a route card the
  deployment sets (TAVONEL_COMPILE_ROUTE_CARD, a JSON array) and refuses to invent one:

    * unset, empty or malformed -> no qualified route, and preflight answers ROUTE_UNAVAILABLE;
    * a card entry that names a route, a provider, a region, a currency and a per-document unit price is
      accepted as configuration, not as a benchmark result;
    * the cost interval is the cheapest and the dearest qualified route times the number of documents.

  The units are the card's units. Nothing here claims they are dollars, tokens or seconds, and nothing here
  claims a route was benchmarked: the card is an operator's statement of what may run, and the audit of that
  statement is its own work order.
*/

import { createHash } from "node:crypto";

export const COMPILE_ROUTE_CARD_ENV = "TAVONEL_COMPILE_ROUTE_CARD";
export const POLICY_EPOCH_ENV = "TAVONEL_POLICY_EPOCH";
/** The policy epoch when the deployment names none. A token, not a date: an epoch changes when policy does. */
export const DEFAULT_POLICY_EPOCH = "p0";

const TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const CURRENCY = /^[A-Z]{3}$/;
const CONTROL = /[\u0000-\u001f\u007f]/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export type QualifiedRoute = Readonly<{
  routeId: string;
  provider: string;
  region: string;
  /** Integer units one document costs on this route, in the card's currency. */
  unitsPerDocument: number;
}>;

const routeOf = (value: unknown): QualifiedRoute | null => {
  if (!isRecord(value)) return null;
  const keys = ["routeId", "provider", "region", "currency", "unitsPerDocument"];
  if (Object.keys(value).some((key) => !keys.includes(key))) return null;
  const { routeId, provider, region, unitsPerDocument } = value;
  if (typeof routeId !== "string" || !TOKEN.test(routeId)) return null;
  if (typeof provider !== "string" || !TOKEN.test(provider)) return null;
  if (typeof region !== "string" || !TOKEN.test(region)) return null;
  if (typeof value.currency !== "string" || !CURRENCY.test(value.currency)) return null;
  if (!Number.isSafeInteger(unitsPerDocument) || (unitsPerDocument as number) < 0) return null;
  return { routeId, provider, region, unitsPerDocument: unitsPerDocument as number };
};

export type RouteCard =
  | { ok: true; routes: readonly QualifiedRoute[]; currency: string | null }
  | { ok: false; code: "ROUTE_CARD_INVALID" };

/**
 * The card, as configuration. Every entry must be well formed and one currency must govern the card: a cost
 * interval that adds dollars to won is not an estimate. A bare `[]` is a valid card with no qualified route.
 */
export function readRouteCard(env: Readonly<Record<string, string | undefined>> = process.env): RouteCard {
  const raw = env[COMPILE_ROUTE_CARD_ENV]?.trim() ?? "";
  if (raw === "") return { ok: true, routes: [], currency: null };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, code: "ROUTE_CARD_INVALID" };
  }
  if (!Array.isArray(parsed) || parsed.length > 16) return { ok: false, code: "ROUTE_CARD_INVALID" };
  const routes: QualifiedRoute[] = [];
  let currency: string | null = null;
  for (const entry of parsed) {
    const route = routeOf(entry);
    if (route === null) return { ok: false, code: "ROUTE_CARD_INVALID" };
    const entryCurrency = (entry as Record<string, unknown>).currency as string;
    if (currency !== null && currency !== entryCurrency) return { ok: false, code: "ROUTE_CARD_INVALID" };
    currency = entryCurrency;
    routes.push(route);
  }
  if (new Set(routes.map((route) => route.routeId)).size !== routes.length) return { ok: false, code: "ROUTE_CARD_INVALID" };
  return { ok: true, routes, currency };
}

/** The epoch the eligibility and the price were read under. A token; a malformed one is the default, not another epoch. */
export function readPolicyEpoch(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const value = env[POLICY_EPOCH_ENV]?.trim() ?? "";
  return TOKEN.test(value) && !CONTROL.test(value) ? value : DEFAULT_POLICY_EPOCH;
}

export type RouteEstimate = Readonly<{
  routes: readonly QualifiedRoute[];
  costInterval: Readonly<{ currency: string; minUnits: number; maxUnits: number }>;
}>;

/**
 * The cost interval for a document count over the qualified routes, or null when no route qualifies or the
 * card has no currency. Cheapest and dearest are per route, then multiplied by the document count: a plan
 * that covers n documents pays for n, not for one.
 */
export function estimateRoutes(card: RouteCard, documentCount: number): RouteEstimate | null {
  if (!card.ok || card.currency === null || card.routes.length === 0) return null;
  if (!Number.isSafeInteger(documentCount) || documentCount < 1 || documentCount > 5_000) return null;
  const perDocument = card.routes.map((route) => route.unitsPerDocument);
  const min = Math.min(...perDocument) * documentCount;
  const max = Math.max(...perDocument) * documentCount;
  if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max)) return null;
  return {
    routes: [...card.routes].sort((a, b) => a.routeId.localeCompare(b.routeId)),
    costInterval: { currency: card.currency, minUnits: min, maxUnits: max },
  };
}

/** The approved source scope, as one token: the workspace, the collection and the exact document set. */
export function scopeHandleFor(workspaceKey: string, collectionId: string, documentIds: readonly string[]): string {
  const digest = createHash("sha256")
    .update(JSON.stringify([workspaceKey, collectionId, [...documentIds].sort()]), "utf8")
    .digest("hex");
  return `scope-${digest.slice(0, 32)}`;
}

/** A snapshot of the scope a plan was cut for: the same documents at another authorization epoch are another snapshot. */
export function scopeSnapshotId(workspaceKey: string, collectionId: string, documentIds: readonly string[], authorizationRevision: number): string {
  const digest = createHash("sha256")
    .update(JSON.stringify([workspaceKey, collectionId, [...documentIds].sort(), authorizationRevision]), "utf8")
    .digest("hex");
  return `snap-${digest.slice(0, 32)}`;
}
