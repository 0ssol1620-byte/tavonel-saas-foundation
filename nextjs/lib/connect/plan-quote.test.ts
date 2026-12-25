import { beforeAll, describe, expect, it } from "vitest";
import { BILLING_OFFERS } from "../billing-catalog";
import { TRIAL_ALLOWANCE } from "../site-navigation";
import { intakePricingFingerprint, quoteIntakeManifest } from "../usage-pricing";
import { PROCESSING_CEILING } from "../../../shared/intakeCeiling";
import { CONNECT_CONSENT_TEXT_VERSION } from "./consent";
import { ACCEPTED_CONSENT_TEXT_VERSIONS } from "./consent-versions";
import {
  PLAN_MAX_ITEM_BYTES,
  PLAN_MAX_ITEMS,
  PLAN_QUOTE_CLOCK_SKEW_MS,
  UPGRADE_PATHS,
  consumeIssuedRecord,
  PLAN_QUOTE_TTL_MS,
  issuedRecord,
  quotePlan,
  verifyPlanApproval,
  type AllowanceSnapshot,
  type BridgePlan,
  type PlanItem,
  type PlanQuote,
  type QuoteInput,
} from "./plan-quote";

const PDF = "application/pdf";
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const PNG = "image/png";
const now = new Date("2026-11-30T00:00:00.000Z");

let fingerprint = "";
beforeAll(async () => { fingerprint = await intakePricingFingerprint(); });

const item = (id: string, over: Partial<PlanItem> = {}): PlanItem => ({
  itemId: id, mime: PDF, bytes: 50_000, claimedPages: 10, claimedBasis: "pdf_page_tree", route: "cloud_native", folderOrder: Number(id.replace(/\D/g, "")) || 0, ...over,
});
const consents = { textVersion: CONNECT_CONSENT_TEXT_VERSION, cloud_native: true, cloud_ocr: true, local_only_items: true };
const planOf = (items: PlanItem[], over: Partial<BridgePlan> = {}): BridgePlan => ({ items, consents, localEngineInstalled: true, ...over });
const allowanceOf = (over: Partial<AllowanceSnapshot> = {}): AllowanceSnapshot => ({
  revision: "rev-1", asOf: now.toISOString(), pagesLeft: 500, filesLeft: null, envelopeCreditsLeft: null, upgradeUrl: "/billing", ...over,
});
const input = (plan: BridgePlan, allowance = allowanceOf(), over: Partial<QuoteInput> = {}): QuoteInput => ({ plan, allowance, pricingFingerprint: fingerprint, now, ...over });
const must = async (i: QuoteInput) => {
  const r = await quotePlan(i);
  if (!r.ok) throw new Error(`quote refused: ${r.code}/${r.reason}`);
  return r.quote;
};
const approval = (plan: BridgePlan, quote: PlanQuote, over: Partial<Parameters<typeof verifyPlanApproval>[0]> = {}) =>
  verifyPlanApproval({ plan, quote, issued: issuedRecord(quote), currentAllowance: quote.allowance, currentPricingFingerprint: fingerprint, now, approve: { mode: "all" }, ...over });

describe("golden quotes", () => {
  it("Free trial (3 files, 50 pages): the first three files are covered, the rest need more", async () => {
    expect(TRIAL_ALLOWANCE).toMatchObject({ files: 50, pages: 50 });
    const plan = planOf(Array.from({ length: 5 }, (_, i) => item(`f${i}`, { claimedPages: 10 })));
    const q = await must(input(plan, allowanceOf({ pagesLeft: TRIAL_ALLOWANCE.pages, filesLeft: TRIAL_ALLOWANCE.files })));
    expect(q.fit.coveredNow).toMatchObject({ items: 3, pages: 30 });
    expect(q.fit.needsMore).toMatchObject({ items: 2, pages: 20, credits: 80 });
    expect(q.fit.limitedBy).toBe("files");
    expect(q.fit.withinAllowance).toBe(false);
  });

  it("Free trial: the page edge cuts before the file edge when pages run out first", async () => {
    const plan = planOf([item("a1", { claimedPages: 20 }), item("a2", { claimedPages: 20 }), item("a3", { claimedPages: 20 })]);
    const q = await must(input(plan, allowanceOf({ pagesLeft: 50, filesLeft: 3 })));
    expect(q.fit.coveredNow).toMatchObject({ items: 2, pages: 40 });
    expect(q.fit.limitedBy).toBe("pages");
  });

  it("Personal (500 pages): unknown pages are quoted at the ceiling and the 7th such file is the first that does not fit", async () => {
    expect(BILLING_OFFERS.personal.includedPages).toBe(500);
    // The ceiling is the active stage's, so the file count that first overflows 500 pages is derived from it.
    const ceiling = PROCESSING_CEILING.maxSourcePages;
    const files = Math.floor(BILLING_OFFERS.personal.includedPages / ceiling) + 1;
    const plan = planOf(Array.from({ length: files }, (_, i) => item(`x${i}`, { mime: XLSX, claimedPages: null, claimedBasis: null })));
    const q = await must(input(plan, allowanceOf({ pagesLeft: BILLING_OFFERS.personal.includedPages })));
    expect(q.routes.cloud_native).toMatchObject({ items: files, ceilingItems: files, pages: { measured: 0, declared: 0, unknown: files * ceiling } });
    expect(q.routes.cloud_native.credits).toEqual({ estimate: files * ceiling * 4, max: files * ceiling * 6 });
    expect(q.fit.coveredNow).toMatchObject({ items: files - 1, pages: (files - 1) * ceiling });
    expect(q.fit.needsMore).toMatchObject({ items: 1, pages: ceiling, credits: ceiling * 4 });
    expect(q.fit.allowanceCreditsLeft).toBe(2_000);
    expect(q.summary.join(" ")).toContain(`${ceiling}-page ceiling`);
  });

  it("a plan inside the allowance has nothing in needs-more and offers no partial options", async () => {
    const q = await must(input(planOf([item("a1"), item("a2")])));
    expect(q.fit).toMatchObject({ withinAllowance: true, limitedBy: null, needsMore: { items: 0, pages: 0 } });
    expect(q.options).toEqual([]);
  });
});

describe("per-route pages, credits and USD from the existing quote functions", () => {
  it("quotes OCR items with pages, credits and USD per route", async () => {
    const plan = planOf([
      item("s1", { route: "cloud_ocr", claimedPages: 10 }),
      item("s2", { route: "cloud_ocr", mime: PNG, claimedPages: null, claimedBasis: null, bytes: 9_000 }),
      item("n1", { mime: DOCX, claimedPages: 12, claimedBasis: "docx_declared" }),
    ]);
    const q = await must(input(plan));
    expect(q.routes.cloud_ocr).toMatchObject({ items: 2, pages: { measured: 11, declared: 0, unknown: 0 }, credits: { estimate: 44, max: 66 }, usdCents: { estimate: 44, max: 66 } });
    expect(q.routes.cloud_native).toMatchObject({ items: 1, pages: { declared: 12 }, credits: { estimate: 48, max: 72 }, usdCents: { estimate: 48, max: 72 } });
    expect(q.totals).toMatchObject({ cloudItems: 3, pages: 23, credits: { estimate: 92, max: 138 }, usdCents: { estimate: 92, max: 138 } });
    expect(q.summary.join("\n")).toContain("quoted at $0.44 (up to $0.66)");
  });

  it("matches what quoteIntakeManifest returns for the same files (no second price list)", async () => {
    const items = [item("a1", { claimedPages: 7 }), item("a2", { mime: XLSX, claimedPages: null, claimedBasis: null }), item("a3", { mime: PNG, route: "cloud_ocr", claimedPages: null, claimedBasis: null })];
    const q = await must(input(planOf(items)));
    const direct = quoteIntakeManifest(items.map((i) => ({ bytes: i.bytes, mimeType: i.mime, claimedPages: i.claimedPages, claimedBasis: i.claimedBasis })));
    expect(direct.ok).toBe(true);
    if (!direct.ok) return;
    expect(q.totals.pages).toBe(direct.quote.maximumPages);
    expect(q.totals.credits).toEqual({ estimate: direct.quote.reservedCredits, max: direct.quote.maximumCredits });
    expect(q.totals.usdCents.max).toBe(Math.round(direct.quote.maximumUsd * 100));
  });

  it("sums whole cents without float drift", async () => {
    const plan = planOf(Array.from({ length: 33 }, (_, i) => item(`i${i}`, { mime: PNG, route: "cloud_ocr", claimedPages: null, claimedBasis: null })));
    const q = await must(input(plan));
    expect(q.routes.cloud_ocr.credits).toEqual({ estimate: 132, max: 198 });
    expect(q.routes.cloud_ocr.usdCents).toEqual({ estimate: 132, max: 198 });
    expect(Number.isInteger(q.totals.usdCents.estimate)).toBe(true);
    expect(q.summary.join(" ")).toContain("$1.32 (up to $1.98)");
  });

  it("md, txt and csv: the cloud route is not available yet, the local one is offered, and nothing is priced", async () => {
    const plan = planOf([
      item("m1", { mime: "text/markdown", route: "local_native", claimedPages: null, claimedBasis: null }),
      item("m2", { mime: "text/csv", route: "cloud_native", claimedPages: null, claimedBasis: null }),
    ]);
    const q = await must(input(plan));
    expect(q.routes.local_native).toMatchObject({ items: 1, credits: 0, usdCents: 0 });
    expect(q.refused).toEqual([{ itemId: "m2", code: "ROUTE_NOT_AVAILABLE" }]);
    expect(q.totals.cloudItems).toBe(0);
    expect(q.summary.join(" ")).toContain("Cloud route not available yet for this type.");
    expect(q.summary.join(" ")).toContain("use no pages or credits");
  });

  it("keeps skipped items by reason and items that still need a route out of the price", async () => {
    const plan = planOf([item("a1"), item("k1", { route: "skipped", skipReason: "encrypted" }), item("k2", { route: "skipped", skipReason: "encrypted" }), item("d1", { route: "needs_decision" })]);
    const q = await must(input(plan));
    expect(q.routes.skipped).toEqual({ items: 2, byReason: { encrypted: 2 } });
    expect(q.routes.needsDecision).toBe(1);
    expect(q.totals.cloudItems).toBe(1);
  });
});

describe("partial approval order", () => {
  const items = [item("a1", { claimedPages: 30, folderOrder: 0 }), item("a2", { claimedPages: 5, folderOrder: 1 }), item("a3", { claimedPages: 20, folderOrder: 2 })];
  it("smaller_first covers the smaller documents first", async () => {
    const q = await must(input(planOf(items), allowanceOf({ pagesLeft: 30 }), { order: "smaller_first" }));
    expect(q.fit.coveredNow.itemIds).toEqual(["a2", "a3"]);
    expect(q.fit.needsMore.itemIds).toEqual(["a1"]);
  });
  it("folder_order keeps the person's order and cuts at the first file that does not fit", async () => {
    const q = await must(input(planOf(items), allowanceOf({ pagesLeft: 30 }), { order: "folder_order" }));
    expect(q.fit.coveredNow.itemIds).toEqual(["a1"]);
    expect(q.fit.needsMore.itemIds).toEqual(["a2", "a3"]);
  });
  it("offers approve-subset, a top-up that is not available, the upgrade link and skip; never an overage", async () => {
    const q = await must(input(planOf(items), allowanceOf({ pagesLeft: 30 })));
    expect(q.options.map((o) => o.kind)).toEqual(["approve_subset", "top_up", "upgrade", "skip"]);
    expect(q.options.find((o) => o.kind === "top_up")).toMatchObject({ available: false });
    expect(q.options.find((o) => o.kind === "upgrade")).toEqual({ kind: "upgrade", url: "/billing" });
  });
  it("offers no upgrade where the person's own limit is the edge", async () => {
    const q = await must(input(planOf(items), allowanceOf({ envelopeCreditsLeft: 200 })));
    expect(q.fit.limitedBy).toBe("envelope");
    expect(q.options.map((o) => o.kind)).toEqual(["approve_subset", "raise_limits", "skip"]);
  });
});

describe("limits and invalid input", () => {
  it("nothing fits when no pages are left", async () => {
    const q = await must(input(planOf([item("a1")]), allowanceOf({ pagesLeft: 0 })));
    expect(q.fit.coveredNow.items).toBe(0);
    expect(q.fit.needsMore.items).toBe(1);
    expect(q.options.map((o) => o.kind)).not.toContain("approve_subset");
  });
  it("a file over the processing ceiling is refused for itself, not for the plan", async () => {
    const q = await must(input(planOf([item("a1"), item("big", { claimedPages: PROCESSING_CEILING.maxSourcePages + 1 })])));
    expect(q.refused).toEqual([{ itemId: "big", code: "SOURCE_EXCEEDS_PROCESSING_CEILING" }]);
    expect(q.totals.cloudItems).toBe(1);
  });
  it("an empty file on a cloud route is refused for itself", async () => {
    const q = await must(input(planOf([item("a1"), item("z", { bytes: 0 })])));
    expect(q.refused).toEqual([{ itemId: "z", code: "INPUT_INVALID" }]);
  });
  it("refuses a plan with no items, a duplicate id, or a damaged allowance", async () => {
    expect(await quotePlan(input(planOf([])))).toMatchObject({ ok: false, code: "INPUT_INVALID", reason: "plan_empty" });
    expect(await quotePlan(input(planOf([item("a1"), item("a1")])))).toMatchObject({ ok: false, reason: "item_invalid" });
    expect(await quotePlan(input(planOf([item("a1")]), allowanceOf({ pagesLeft: -1 })))).toMatchObject({ ok: false, reason: "allowance_pages_invalid" });
    expect(await quotePlan(input(planOf([item("a1")]), allowanceOf({ pagesLeft: 1.5 })))).toMatchObject({ ok: false, reason: "allowance_pages_invalid" });
    expect(await quotePlan(input(planOf([item("a1")]), allowanceOf({ revision: "" })))).toMatchObject({ ok: false, reason: "snapshot_incomplete" });
    expect(await quotePlan(input(planOf([item("a1")]), allowanceOf(), { now: new Date("nope") }))).toMatchObject({ ok: false, reason: "snapshot_incomplete" });
  });
  it("gives the same digest for the same input and a different one when anything bound changes", async () => {
    const plan = planOf([item("a1")]);
    const a = await must(input(plan));
    const b = await must(input(plan));
    expect(a.digest).toBe(b.digest);
    expect(a.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect((await must(input(plan, allowanceOf({ revision: "rev-2" })))).digest).not.toBe(a.digest);
    expect((await must(input(planOf([item("a1", { bytes: 51_000 })])))).digest).not.toBe(a.digest);
    expect((await must(input(planOf([item("a1")], { consents: { ...consents, cloud_ocr: false } })))).digest).not.toBe(a.digest);
  });
});

describe("what the quote says", () => {
  it("never frames the cloud route as a downgrade and names no plan, price book or price", async () => {
    const plan = planOf([
      item("a1"), item("s1", { route: "cloud_ocr", mime: PNG, claimedPages: null, claimedBasis: null }),
      item("m1", { mime: "text/csv", route: "local_native", claimedPages: null, claimedBasis: null }),
      item("k1", { route: "skipped", skipReason: "needs_text_recognition_on_this_computer" }), item("d1", { route: "needs_decision" }),
    ]);
    const q = await must(input(plan, allowanceOf({ pagesLeft: 5 })));
    const text = q.summary.join("\n");
    expect(text).not.toMatch(/downgrad|lesser|worse|cheaper|degrad|fallback|only a|unsupported|free plan|personal|developer|team|business|PB-20|\$29|\$49/i);
    expect(text).not.toMatch(/a1|s1|m1|k1|d1/);
    expect(text).toContain("Nothing is sent for them unless you choose");
  });
});

describe("approval is refused unless the quote is the one that was shown", () => {
  it("accepts a fresh, unchanged quote that fits", async () => {
    const plan = planOf([item("a1"), item("a2")]);
    const q = await must(input(plan));
    expect(await approval(plan, q)).toEqual({ ok: true, approvedItemIds: ["a1", "a2"], heldItemIds: [] });
  });
  it("refuses an expired quote", async () => {
    const plan = planOf([item("a1")]);
    const q = await must(input(plan));
    expect(await approval(plan, q, { now: new Date(now.getTime() + PLAN_QUOTE_TTL_MS) })).toMatchObject({ ok: false, code: "QUOTE_STALE", reason: "expired" });
    expect(await approval(plan, q, { now: new Date(now.getTime() + PLAN_QUOTE_TTL_MS - 1) })).toMatchObject({ ok: true });
  });
  it("refuses a changed pricing fingerprint", async () => {
    const plan = planOf([item("a1")]);
    expect(await approval(plan, await must(input(plan)), { currentPricingFingerprint: "sha256:other" })).toMatchObject({ ok: false, code: "QUOTE_STALE", reason: "pricing_changed" });
  });
  it("refuses when the allowance changed since the quote", async () => {
    const plan = planOf([item("a1")]);
    const q = await must(input(plan));
    for (const changed of [{ revision: "rev-2" }, { pagesLeft: 499 }, { filesLeft: 2 }, { envelopeCreditsLeft: 100 }]) {
      expect(await approval(plan, q, { currentAllowance: { ...q.allowance, ...changed } })).toMatchObject({ ok: false, code: "QUOTE_STALE", reason: "allowance_changed" });
    }
  });
  it("refuses a plan or quote that no longer matches its digest", async () => {
    const plan = planOf([item("a1"), item("a2")]);
    const q = await must(input(plan));
    expect(await approval(planOf([item("a1"), item("a2", { bytes: 60_000 })]), q)).toMatchObject({ ok: false, code: "PROPOSAL_PREVIEW_CHANGED", reason: "digest_mismatch" });
    expect(await approval(planOf([item("a1"), item("a2")], { consents: { ...consents, local_only_items: false } }), q)).toMatchObject({ code: "PROPOSAL_PREVIEW_CHANGED" });
    const tampered = { ...q, fit: { ...q.fit, coveredNow: { ...q.fit.coveredNow, pages: 1 } } };
    expect(await approval(plan, tampered)).toMatchObject({ code: "PROPOSAL_PREVIEW_CHANGED" });
    expect(await approval(plan, { ...q, digest: ("sha256:" + "0".repeat(64)) as PlanQuote["digest"] }, { issued: issuedRecord(q) })).toMatchObject({ code: "PROPOSAL_PREVIEW_CHANGED" });
  });
  it("refuses an item on a route the manifest does not open for its type", async () => {
    const plan = planOf([item("a1"), item("m2", { mime: "text/csv", claimedPages: null, claimedBasis: null })]);
    const q = await must(input(plan));
    expect(await approval(plan, q, { approve: { mode: "all" } })).toMatchObject({ ok: false, code: "ROUTE_NOT_AVAILABLE" });
    expect(await approval(plan, q, { approve: { mode: "subset", itemIds: ["m2"] } })).toMatchObject({ ok: false, code: "ROUTE_NOT_AVAILABLE" });
    expect(await approval(plan, q, { approve: { mode: "subset", itemIds: ["a1"] } })).toMatchObject({ ok: true, approvedItemIds: ["a1"] });
  });
  it("refuses an item on a route the person has not agreed to", async () => {
    const plan = planOf([item("a1"), item("s1", { route: "cloud_ocr", mime: PNG, claimedPages: null, claimedBasis: null })], { consents: { ...consents, cloud_ocr: false } });
    const q = await must(input(plan));
    expect(q.consent).toEqual({ required: ["cloud_native", "cloud_ocr"], missing: ["cloud_ocr"] });
    expect(await approval(plan, q, { approve: { mode: "all" } })).toMatchObject({ ok: false, code: "CONSENT_ROUTE_MISSING" });
    expect(await approval(plan, q, { approve: { mode: "subset", itemIds: ["s1"] } })).toMatchObject({ code: "CONSENT_ROUTE_MISSING" });
  });
  it("never approves past the allowance: the whole plan or a held item is refused, the covered part goes through", async () => {
    const plan = planOf([item("a1", { claimedPages: 30 }), item("a2", { claimedPages: 30 })]);
    const q = await must(input(plan, allowanceOf({ pagesLeft: 40 })));
    expect(await approval(plan, q, { approve: { mode: "all" } })).toMatchObject({ ok: false, code: "NEEDS_ALLOWANCE" });
    expect(await approval(plan, q, { approve: { mode: "subset", itemIds: ["a1", "a2"] } })).toMatchObject({ ok: false, code: "NEEDS_ALLOWANCE" });
    expect(await approval(plan, q, { approve: { mode: "subset", itemIds: ["a1"] } })).toEqual({ ok: true, approvedItemIds: ["a1"], heldItemIds: ["a2"] });
  });
  it("names the person's own limit when that is the edge", async () => {
    const plan = planOf([item("a1", { claimedPages: 30 }), item("a2", { claimedPages: 30 })]);
    const q = await must(input(plan, allowanceOf({ envelopeCreditsLeft: 200 })));
    expect(await approval(plan, q, { approve: { mode: "all" } })).toMatchObject({ ok: false, code: "ENVELOPE_EXCEEDED" });
  });
  it("refuses an empty selection and an id that is not in the plan", async () => {
    const plan = planOf([item("a1")]);
    const q = await must(input(plan));
    expect(await approval(plan, q, { approve: { mode: "subset", itemIds: [] } })).toMatchObject({ code: "INPUT_INVALID", reason: "empty_selection" });
    expect(await approval(plan, q, { approve: { mode: "subset", itemIds: ["nope"] } })).toMatchObject({ code: "INPUT_INVALID", reason: "unknown_item" });
  });
  it("keeps the unchosen covered files held, in the order they were quoted", async () => {
    const plan = planOf([item("a1"), item("a2"), item("a3")]);
    const q = await must(input(plan));
    expect(await approval(plan, q, { approve: { mode: "subset", itemIds: ["a2"] } })).toEqual({ ok: true, approvedItemIds: ["a2"], heldItemIds: ["a1", "a3"] });
  });
});

describe("approval trusts the server record and its own clock, never the quote's timestamps", () => {
  const plan = planOf([item("a1"), item("a2")]);
  const at = (ms: number) => new Date(now.getTime() + ms);

  it("refuses a self-consistent quote built with a far-future clock, however long ago the real one was issued", async () => {
    const real = await must(input(plan));
    const forged = await must(input(plan, allowanceOf(), { now: new Date("2099-01-01T00:00:00.000Z") }));
    expect(forged.expiresAt > real.expiresAt).toBe(true);
    // Three hours on: the forged quote's own expiry is decades away, but the server's record decides.
    const r = await approval(plan, forged, { issued: issuedRecord(real), now: at(3 * 60 * 60 * 1000) });
    expect(r).toMatchObject({ ok: false, code: "QUOTE_STALE", reason: "expired" });
    expect(await approval(plan, forged, { issued: issuedRecord(real) })).toMatchObject({ ok: false, code: "PROPOSAL_PREVIEW_CHANGED", reason: "digest_mismatch" });
  });

  it("a quote whose own record says it was issued in the far future is not yet valid", async () => {
    const forged = await must(input(plan, allowanceOf(), { now: new Date("2099-01-01T00:00:00.000Z") }));
    expect(await approval(plan, forged)).toMatchObject({ ok: false, code: "QUOTE_STALE", reason: "issued_in_future" });
  });

  it("a quote issued in the past is expired by the constant, whatever expiresAt in its body says", async () => {
    const old = await must(input(plan, allowanceOf(), { now: at(-24 * 60 * 60 * 1000) }));
    expect(await approval(plan, old)).toMatchObject({ ok: false, code: "QUOTE_STALE", reason: "expired" });
    const edited = { ...old, expiresAt: "2099-01-01T00:00:00.000Z", quotedAt: now.toISOString() };
    expect(await approval(plan, edited, { issued: issuedRecord(old) })).toMatchObject({ ok: false, code: "QUOTE_STALE", reason: "expired" });
    // The same edit inside the window: the body no longer rebuilds to the issued digest.
    const fresh = await must(input(plan));
    expect(await approval(plan, { ...fresh, expiresAt: "2099-01-01T00:00:00.000Z" })).toMatchObject({ code: "PROPOSAL_PREVIEW_CHANGED", reason: "digest_mismatch" });
    expect(await approval(plan, { ...fresh, quotedAt: at(-1000).toISOString() })).toMatchObject({ code: "PROPOSAL_PREVIEW_CHANGED", reason: "digest_mismatch" });
  });

  it("refuses a quote an attacker rebuilt self-consistently (own digest, own allowance) when it is not the issued digest", async () => {
    const real = await must(input(plan, allowanceOf({ pagesLeft: 5 })));
    const forged = await must(input(plan, allowanceOf({ pagesLeft: 5_000 })));
    expect(forged.fit.withinAllowance).toBe(true);
    expect(real.fit.withinAllowance).toBe(false);
    const r = await approval(plan, forged, { issued: issuedRecord(real), currentAllowance: forged.allowance });
    expect(r).toMatchObject({ ok: false, code: "PROPOSAL_PREVIEW_CHANGED", reason: "digest_mismatch" });
    // An attacker who also edits the digest field to the issued one still fails: the body rebuilds to a different digest.
    expect(await approval(plan, { ...forged, digest: real.digest }, { issued: issuedRecord(real), currentAllowance: forged.allowance })).toMatchObject({ reason: "digest_mismatch" });
  });

  it("refuses a record that is not a digest, and a clock that is not a time", async () => {
    const q = await must(input(plan));
    expect(await approval(plan, q, { issued: { digest: "sha256:00" as PlanQuote["digest"], issuedAtMs: now.getTime() } })).toMatchObject({ code: "INPUT_INVALID" });
    expect(await approval(plan, q, { now: new Date("nope") })).toMatchObject({ code: "INPUT_INVALID" });
  });

  it("expiry boundary to the millisecond: valid at issue + TTL - 1, expired at issue + TTL", async () => {
    const q = await must(input(plan));
    expect(await approval(plan, q, { now: at(PLAN_QUOTE_TTL_MS - 1) })).toMatchObject({ ok: true });
    expect(await approval(plan, q, { now: at(PLAN_QUOTE_TTL_MS) })).toMatchObject({ ok: false, reason: "expired" });
  });

  it("clock skew: a verifier clock up to the skew behind the issuer is accepted, one millisecond more is refused", async () => {
    const q = await must(input(plan));
    expect(await approval(plan, q, { now: at(-PLAN_QUOTE_CLOCK_SKEW_MS) })).toMatchObject({ ok: true });
    expect(await approval(plan, q, { now: at(-PLAN_QUOTE_CLOCK_SKEW_MS - 1) })).toMatchObject({ ok: false, code: "QUOTE_STALE", reason: "issued_in_future" });
  });

  it("reads the approval from the rebuilt quote: a doctored coveredNow list cannot widen what is approved", async () => {
    const tight = planOf([item("a1", { claimedPages: 30 }), item("a2", { claimedPages: 30 })]);
    const q = await must(input(tight, allowanceOf({ pagesLeft: 40 })));
    const doctored = { ...q, fit: { ...q.fit, coveredNow: { ...q.fit.coveredNow, itemIds: ["a1", "a2"] } } };
    expect(await approval(tight, doctored, { issued: issuedRecord(q), approve: { mode: "subset", itemIds: ["a1", "a2"] } })).toMatchObject({ ok: false, code: "PROPOSAL_PREVIEW_CHANGED" });
  });

  it("refuses an order or route value outside the contract", async () => {
    expect(await quotePlan(input(plan, allowanceOf(), { order: "largest_first" as never }))).toMatchObject({ ok: false, reason: "order_invalid" });
    expect(await quotePlan(input(planOf([item("a1", { route: "cloud_magic" as never })])))).toMatchObject({ ok: false, reason: "item_invalid" });
  });
});

describe("local-file sizes are not believed (D2)", () => {
  const bad = (bytes: unknown) => quotePlan(input(planOf([item("a1"), item("b1", { bytes: bytes as number })])));
  it("refuses the plan for a negative, NaN, infinite, fractional, string or beyond-safe-integer size, and for an absurd one", async () => {
    for (const bytes of [-1, Number.NaN, Infinity, -Infinity, 1.5, "100", null, Number.MAX_SAFE_INTEGER + 1, 2 ** 60, PLAN_MAX_ITEM_BYTES + 1]) {
      expect(await bad(bytes), String(bytes)).toMatchObject({ ok: false, code: "INPUT_INVALID", reason: "item_bytes_invalid" });
    }
  });
  it("accepts the largest local size and keeps a sum of such files a safe integer", async () => {
    const r = await quotePlan(input(planOf([item("a1", { mime: "text/csv", route: "local_native", bytes: PLAN_MAX_ITEM_BYTES, claimedPages: null, claimedBasis: null })])));
    expect(r.ok && r.quote.routes.local_native.bytes).toBe(PLAN_MAX_ITEM_BYTES);
    expect(Number.isSafeInteger(PLAN_MAX_ITEMS * PLAN_MAX_ITEM_BYTES)).toBe(true);
  });
  it("refuses a plan with too many items", async () => {
    const items = Array.from({ length: PLAN_MAX_ITEMS + 1 }, (_, i) => item(`i${i}`, { route: "skipped", skipReason: "duplicate" }));
    expect(await quotePlan(input(planOf(items)))).toMatchObject({ ok: false, reason: "plan_too_large" });
  });
  it("a cloud file over the processing ceiling is refused for itself, and a bad page claim or mime refuses the plan", async () => {
    const q = await must(input(planOf([item("a1"), item("big", { bytes: PROCESSING_CEILING.maxSourceBytes + 1 })])));
    expect(q.refused).toEqual([{ itemId: "big", code: "SOURCE_EXCEEDS_PROCESSING_CEILING" }]);
    expect(await quotePlan(input(planOf([item("a1", { claimedPages: -3 })])))).toMatchObject({ ok: false, reason: "item_pages_invalid" });
    expect(await quotePlan(input(planOf([item("a1", { claimedPages: 2.5 })])))).toMatchObject({ ok: false, reason: "item_pages_invalid" });
    expect(await quotePlan(input(planOf([item("a1", { mime: "" })])))).toMatchObject({ ok: false, reason: "item_invalid" });
    expect(await quotePlan(input(planOf([item("a1", { mime: 5 as never })])))).toMatchObject({ ok: false, reason: "item_invalid" });
  });
});

describe("the upgrade link is a fixed TAVONEL path (D3)", () => {
  const overflow = planOf([item("a1", { claimedPages: 30 }), item("a2", { claimedPages: 30 })]);
  it("emits the allowlisted path", async () => {
    const q = await must(input(overflow, allowanceOf({ pagesLeft: 40, upgradeUrl: UPGRADE_PATHS[0] })));
    expect(q.options.find((o) => o.kind === "upgrade")).toEqual({ kind: "upgrade", url: "/billing" });
  });
  it("refuses any caller-supplied URL: other origins, schemes, protocol-relative, queries, lookalikes", async () => {
    const urls = ["https://evil.example/billing", "http://tavonel.example/billing", "//evil.example/billing", "javascript:alert(1)", "data:text/html,x", "/billing?next=https://evil.example", "/billing/", "/Billing", "/billing#x", " /billing", "/pricing", "", "/%5Cevil.example"];
    for (const url of urls) {
      expect(await quotePlan(input(overflow, allowanceOf({ upgradeUrl: url }))), url).toMatchObject({ ok: false, code: "INPUT_INVALID", reason: "upgrade_url_not_allowed" });
    }
  });
  it("no link when none is given", async () => {
    const q = await must(input(overflow, allowanceOf({ pagesLeft: 40, upgradeUrl: null })));
    expect(q.options.map((o) => o.kind)).toEqual(["approve_subset", "top_up", "skip"]);
  });
});

describe("consents are checked against the consent contract (D4)", () => {
  const withConsents = (c: unknown) => quotePlan(input({ ...planOf([item("a1")]), consents: c as never }));
  it("refuses an unknown key, a missing key, and a kind that is not a route kind", async () => {
    expect(await withConsents({ ...consents, cloud_everything: true })).toMatchObject({ ok: false, reason: "consents_keys" });
    expect(await withConsents({ ...consents, share_with_agent: true })).toMatchObject({ ok: false, reason: "consents_keys" });
    const { cloud_ocr: _omit, ...missing } = consents;
    expect(await withConsents(missing)).toMatchObject({ ok: false, reason: "consents_keys" });
  });
  it("refuses anything that is not a strict boolean", async () => {
    for (const v of ["true", 1, "yes", null, undefined, {}, [true]]) {
      expect(await withConsents({ ...consents, cloud_native: v }), String(v)).toMatchObject({ ok: false, reason: "consents_not_boolean" });
    }
    for (const c of [null, undefined, "all", 7, [true]]) expect(await withConsents(c)).toMatchObject({ ok: false, reason: "consents_invalid" });
  });
  it("refuses consent recorded against a different version of the text", async () => {
    for (const textVersion of ["connect-consent-v1", "", undefined, 3]) {
      expect(await withConsents({ ...consents, textVersion }), String(textVersion)).toMatchObject({ ok: false, code: "CONSENT_ROUTE_MISSING", reason: "consent_text_version" });
    }
  });
  it("accepts the current version and its listed locale suffix, and refuses an unlisted one (review r2 S1)", async () => {
    for (const textVersion of ACCEPTED_CONSENT_TEXT_VERSIONS) expect(await withConsents({ ...consents, textVersion }), textVersion).toMatchObject({ ok: true });
    for (const textVersion of [`${CONNECT_CONSENT_TEXT_VERSION}.xx-1`, `${CONNECT_CONSENT_TEXT_VERSION}.`, `${CONNECT_CONSENT_TEXT_VERSION}.KO-1`]) {
      expect(await withConsents({ ...consents, textVersion }), textVersion).toMatchObject({ ok: false, reason: "consent_text_version" });
    }
  });
  it("a route that is used needs true: false leaves its files out, local included", async () => {
    const plan = planOf([item("a1"), item("m1", { mime: "text/csv", route: "local_native", claimedPages: null, claimedBasis: null })], { consents: { ...consents, cloud_native: false, local_only_items: false } });
    const q = await must(input(plan));
    expect(q.refused).toEqual([{ itemId: "a1", code: "CONSENT_ROUTE_MISSING" }, { itemId: "m1", code: "CONSENT_ROUTE_MISSING" }]);
    expect(q.routes.local_native.items).toBe(0);
    expect(q.totals.cloudItems).toBe(0);
  });
  it("binds the consent text version into the digest: the same plan under another version is a different plan", async () => {
    const a = await must(input(planOf([item("a1")])));
    const withOld = { ...planOf([item("a1")]), consents: { ...consents, textVersion: "older" } };
    // The old version is refused at quote time, so it can never produce a digest; a verifier given such a plan refuses too.
    expect(await quotePlan(input(withOld))).toMatchObject({ ok: false, reason: "consent_text_version" });
    expect(await verifyPlanApproval({ plan: withOld, quote: a, issued: issuedRecord(a), currentAllowance: a.allowance, currentPricingFingerprint: fingerprint, now, approve: { mode: "all" } })).toMatchObject({ ok: false });
  });
});

describe("single use is the integrator's job, and the contract is pinned (consumeIssuedRecord)", () => {
  it("consumes a record once and refuses it the second time, without mutating the set it was given", async () => {
    const q = await must(input(planOf([item("a1")])));
    const issued = issuedRecord(q);
    const empty: ReadonlySet<string> = new Set();
    const first = consumeIssuedRecord(empty, issued);
    expect(first).toMatchObject({ ok: true });
    expect(empty.size).toBe(0);
    if (!first.ok) return;
    expect(first.consumed.has(issued.digest)).toBe(true);
    expect(consumeIssuedRecord(first.consumed, issued)).toMatchObject({ ok: false, code: "QUOTE_STALE", reason: "already_consumed" });
    const other = await must(input(planOf([item("a1"), item("a2")])));
    expect(consumeIssuedRecord(first.consumed, issuedRecord(other))).toMatchObject({ ok: true });
  });
});
