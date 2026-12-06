/*
  WO-CN-08 — sample data behind the same ConnectUiPort the server routes will implement. It exists so a browser test and a
  reviewer can see every state of the This-computer, envelope, plan and consent screens before CN-05/CN-06 merge. Every screen
  that receives it says "Sample" (ui-port `mode: "fixture"`); it is chosen only by connectUiFixtureEnabled(), which is false on a
  production deployment. It is not a mock of a price: the figures are round, made-up sample numbers and are labelled as such.

  The refusals mirror what the server must do (stale digest, missing agreement, revoked grant, used or expired device code), so
  the screens' failure paths are exercised against realistic answers, not only the happy path.
*/

import type { IngestPlan, RouteSummary, Sha256Digest, SourceGrant } from "./contracts";
import type { PlanQuote } from "./plan-quote";
import type {
  ConnectUiPort,
  DeviceRequest,
  EnvelopeValues,
  PlanDetail,
  PlanDetailItem,
  PortResult,
  ThisComputer,
} from "./ui-port";

export const FIXTURE_SCENARIOS = ["ready", "short", "stale", "revoked", "none"] as const;
export type FixtureScenario = (typeof FIXTURE_SCENARIOS)[number];

/** Anything outside the list is `ready`; a query value is never trusted further than this. */
export function parseFixtureScenario(value: unknown): FixtureScenario {
  const first = Array.isArray(value) ? value[0] : value;
  return (FIXTURE_SCENARIOS as readonly unknown[]).includes(first) ? (first as FixtureScenario) : "ready";
}

export const FIXTURE_DEVICE_CODES = { ok: "ABCD-EFGH", used: "USED-0001", expired: "OLD0-0001" } as const;

const DAY = 86_400_000;
const hex = (seed: string): Sha256Digest => `sha256:${seed.repeat(64).slice(0, 64)}`;

function zeroRoute(kind: "cloud_native" | "cloud_ocr") {
  return {
    kind, items: 0, bytes: 0, pages: { measured: 0, declared: 0, unknown: 0 }, credits: { reserved: 0, max: 0 },
    usd: { estimate: 0, max: 0 }, consent: { kind, required: true },
  } as const;
}

function routeSummary(): RouteSummary {
  return {
    cloud_native: { ...zeroRoute("cloud_native"), items: 6, bytes: 48_000_000, pages: { measured: 90, declared: 30, unknown: 0 }, credits: { reserved: 120, max: 150 }, usd: { estimate: 12, max: 15 } },
    cloud_ocr: { ...zeroRoute("cloud_ocr"), items: 2, bytes: 21_000_000, pages: { measured: 0, declared: 0, unknown: 2 }, credits: { reserved: 80, max: 140 }, usd: { estimate: 8, max: 14 } },
    local_native: { kind: "local_native", items: 3, bytes: 4_000_000, credits: 0, usd: 0, consent: { kind: "local_only_items", required: true } },
    skipped: { kind: "skipped", items: 1, byReason: { encrypted: 1 }, consent: null },
    needs_decision: 0,
  };
}

function sampleQuote(opts: { short: boolean; consented: boolean; expiresInMs: number; digestSeed: string; now: Date }): PlanQuote {
  const { short, consented, now } = opts;
  const cloud = (route: "cloud_native" | "cloud_ocr", items: number, bytes: number, credits: { estimate: number; max: number }, unknown: number) => ({
    route, items, bytes, pages: { measured: route === "cloud_native" ? 90 : 0, declared: route === "cloud_native" ? 30 : 0, unknown },
    ceilingItems: unknown, credits, usdCents: { estimate: credits.estimate * 10, max: credits.max * 10 }, consentGiven: consented,
  });
  const missing = consented ? [] : (["cloud_native", "cloud_ocr"] as const);
  const coveredItems = short ? 5 : 8;
  return {
    schema: "tavonel.connect.plan_quote.v1",
    quotedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + opts.expiresInMs).toISOString(),
    pricingFingerprint: "sample-pricing",
    order: "smaller_first",
    allowance: { revision: "sample-1", asOf: now.toISOString(), pagesLeft: short ? 90 : 400, filesLeft: null, envelopeCreditsLeft: 600, upgradeUrl: short ? "/billing" : null },
    routes: {
      cloud_native: cloud("cloud_native", 6, 48_000_000, { estimate: 120, max: 150 }, 0),
      cloud_ocr: cloud("cloud_ocr", 2, 21_000_000, { estimate: 80, max: 140 }, 2),
      local_native: { items: 3, bytes: 4_000_000, credits: 0, usdCents: 0 },
      skipped: { items: 1, byReason: { encrypted: 1 } },
      needsDecision: 0,
    },
    totals: { cloudItems: 8, pages: 122, credits: { estimate: 200, max: 290 }, usdCents: { estimate: 2000, max: 2900 } },
    fit: {
      coveredNow: { items: coveredItems, pages: short ? 70 : 122, credits: short ? 120 : 200, usdCents: short ? 1200 : 2000, itemIds: ["i1", "i2", "i3", "i4", "i5", "i6", "i7", "i8"].slice(0, coveredItems) },
      needsMore: short ? { items: 3, pages: 52, credits: 80, usdCents: 800, itemIds: ["i6", "i7", "i8"] } : { items: 0, pages: 0, credits: 0, usdCents: 0, itemIds: [] },
      limitedBy: short ? "pages" : null,
      withinAllowance: !short,
      withinEnvelope: true,
      allowanceCreditsLeft: short ? 90 : 400,
    },
    options: short
      ? [
          { kind: "approve_subset", items: 5, pages: 70, credits: 120 },
          { kind: "top_up", available: false, reason: "not_available_yet" },
          { kind: "upgrade", url: "/billing" },
          { kind: "skip", heldItems: 3 },
        ]
      : [],
    refused: [],
    consent: { required: ["cloud_native", "cloud_ocr"], missing: [...missing] },
    summary: [],
    digest: hex(opts.digestSeed),
  };
}

const items = (showNames: boolean): readonly PlanDetailItem[] =>
  [
    ["i1", "file-001.pdf", "Handbook 2026.pdf", 9_000_000, "cloud_native", null],
    ["i2", "file-002.docx", "Onboarding notes.docx", 2_000_000, "cloud_native", null],
    ["i3", "file-003.pdf", "Scanned lease.pdf", 11_000_000, "cloud_ocr", null],
    ["i4", "file-004.txt", "Meeting log.txt", 300_000, "local_native", null],
    ["i5", "file-005.pdf", "Locked report.pdf", 4_000_000, "skipped", "encrypted"],
  ].map(([itemId, quoteName, name, bytes, route, skipReason]) => ({
    itemId: itemId as string, quoteName: quoteName as string, displayName: showNames ? (name as string) : null,
    bytes: bytes as number, route: route as PlanDetailItem["route"], skipReason: skipReason as PlanDetailItem["skipReason"],
  }));

export function createFixturePort(scenario: FixtureScenario = "ready", clock: () => Date = () => new Date()): ConnectUiPort {
  const t0 = clock();
  const iso = (offsetMs: number) => new Date(t0.getTime() + offsetMs).toISOString();
  let revision = 1;
  let grant: SourceGrant = {
    grantId: "sample-grant-1", workspaceKey: "sample-workspace", userId: "sample-user", deviceLabel: "Desk Laptop (sample)",
    principalKind: "local_bridge", actions: ["list_metadata", "read_content_local", "upload_for_processing"], where: ["root-1", "root-2"],
    excludeProfiles: [], maxFiles: 5000, maxTotalBytes: 50_000_000_000, maxCredits: 1000, maxCreditsPerPlan: 500,
    validUntil: iso(30 * DAY), routePolicy: "cloud_allowed", shareWithAgent: "aggregates", autoApprovePlans: false,
    authorizationRevision: revision, createdAt: iso(-3 * DAY), revokedAt: scenario === "revoked" ? iso(-DAY) : null,
  };
  let state: IngestPlan["state"] = "proposed";
  let consented = false;
  let seed = 1;
  let quote = sampleQuote({ short: scenario === "short", consented, expiresInMs: scenario === "stale" ? -60_000 : 15 * 60_000, digestSeed: "a", now: t0 });

  const plan = (): IngestPlan => ({
    planId: "sample-plan-1", grantId: grant.grantId, state, pausedBecause: null, manifestDigest: hex("b"), policyFingerprint: "sample-policy",
    pricingFingerprint: quote.pricingFingerprint, counts: { items: 12, bytes: 73_000_000 }, routeSummary: routeSummary(), createdAt: iso(-3_600_000),
  });
  const computer = (): ThisComputer => ({
    grant,
    bridge: { version: "sample", lastSeenAt: grant.revokedAt ? null : iso(-120_000) },
    roots: [{ rootId: "root-1", alias: "Documents" }, { rootId: "root-2", alias: "Contracts" }],
    used: { files: 120, bytes: 640_000_000, credits: 210 },
  });
  const detail = (): PlanDetail => ({ plan: plan(), quote, items: items(grant.shareWithAgent !== "aggregates"), itemsTotal: 12 });
  const ok = <T,>(value: T): PortResult<T> => ({ ok: true, value });
  const live = (): PortResult<never> | null => (grant.revokedAt ? { ok: false, code: "GRANT_REVOKED" } : null);

  return {
    mode: "fixture",
    async thisComputers() { return ok(scenario === "none" ? [] : [computer()]); },
    async updateEnvelope(grantId, values: EnvelopeValues) {
      if (grantId !== grant.grantId) return { ok: false, code: "NOT_FOUND" };
      const gone = live(); if (gone) return gone;
      if (values.maxCreditsPerPlan > values.maxCredits || Date.parse(values.validUntil) <= clock().getTime()) return { ok: false, code: "INPUT_INVALID" };
      grant = { ...grant, ...values, authorizationRevision: ++revision };
      return ok(computer());
    },
    async updateGrantSettings(grantId, settings) {
      if (grantId !== grant.grantId) return { ok: false, code: "NOT_FOUND" };
      const gone = live(); if (gone) return gone;
      grant = { ...grant, ...settings, authorizationRevision: ++revision };
      return ok(computer());
    },
    async disconnect(grantId) {
      if (grantId !== grant.grantId) return { ok: false, code: "NOT_FOUND" };
      grant = { ...grant, revokedAt: clock().toISOString(), authorizationRevision: ++revision };
      return ok(computer());
    },
    async listPlans(grantId) {
      if (grantId !== grant.grantId) return { ok: false, code: "NOT_FOUND" };
      return ok([plan()]);
    },
    async getPlan(planId) { return planId === "sample-plan-1" ? ok(detail()) : { ok: false, code: "PLAN_NOT_FOUND" }; },
    async requote(planId, consents) {
      if (planId !== "sample-plan-1") return { ok: false, code: "PLAN_NOT_FOUND" };
      const gone = live(); if (gone) return gone;
      consented = Boolean(consents?.cloud_native && consents.cloud_ocr) || consented;
      quote = sampleQuote({ short: scenario === "short", consented, expiresInMs: 15 * 60_000, digestSeed: String.fromCharCode(97 + ++seed % 6), now: clock() });
      return ok(detail());
    },
    async approvePlan(request) {
      const gone = live(); if (gone) return gone;
      if (request.planId !== "sample-plan-1") return { ok: false, code: "PLAN_NOT_FOUND" };
      if (Date.parse(quote.expiresAt) <= clock().getTime()) return { ok: false, code: "QUOTE_STALE" };
      if (request.quoteDigest !== quote.digest) return { ok: false, code: "PROPOSAL_PREVIEW_CHANGED" };
      if (quote.consent.missing.length > 0 || !request.consents.cloud_native || !request.consents.cloud_ocr || !request.consents.local_only_items) return { ok: false, code: "CONSENT_ROUTE_MISSING" };
      if (request.approve.mode === "all" && !quote.fit.withinAllowance) return { ok: false, code: "NEEDS_ALLOWANCE" };
      state = "approved";
      return ok(detail());
    },
    async lookupDevice(userCode) {
      const code = userCode.trim().toUpperCase();
      if (code === FIXTURE_DEVICE_CODES.used) return { ok: false, code: "DEVICE_CODE_USED" };
      if (code === FIXTURE_DEVICE_CODES.expired) return { ok: false, code: "DEVICE_CODE_EXPIRED" };
      if (code !== FIXTURE_DEVICE_CODES.ok) return { ok: false, code: "NOT_FOUND" };
      const request: DeviceRequest = {
        userCode: code, deviceLabel: "Desk Laptop", requestedAt: iso(-60_000), expiresAt: iso(9 * 60_000),
        suggested: { maxFiles: 5000, maxTotalBytes: 50_000_000_000, maxCredits: 1000, maxCreditsPerPlan: 500, validUntil: iso(30 * DAY) },
      };
      return ok(request);
    },
    async decideDevice(userCode, decision) {
      if (userCode.trim().toUpperCase() !== FIXTURE_DEVICE_CODES.ok) return { ok: false, code: "NOT_FOUND" };
      if (decision.decision === "deny") return { ok: false, code: "DEVICE_LOGIN_DENIED" };
      if (decision.envelope.maxCreditsPerPlan > decision.envelope.maxCredits) return { ok: false, code: "INPUT_INVALID" };
      // The server's rule (parseEnvelope): a level wider than counts needs the person's separate yes.
      if (decision.shareWithAgent !== "aggregates" && decision.shareConsent !== true) return { ok: false, code: "INPUT_INVALID" };
      return ok({ grantId: grant.grantId });
    },
  };
}
