import { describe, expect, it } from "vitest";
import { PROCESSING_CEILING } from "../../../shared/intakeCeiling";
import { quoteCompilePages } from "../usage-pricing";
import { planLargeIntake, type PlanSource, type ProbeResult } from "./plan";
import {
  LARGE_QUOTE_TTL_MS, quoteLargeIntake, validAllowance, verifyLargeApproval,
  type Allowance, type ApprovalMode, type LargeIntakeQuote, type QuoteOrder,
} from "./quote";

const PDF = "application/pdf";
const MIB = 1024 * 1024;
const OVER = Math.round(PROCESSING_CEILING.maxSourcePages * 2.5); // three part-sized chunks: over the page ceiling at any stage
const FP = `sha256:${"f".repeat(64)}`;
const counted = (pages: number): ProbeResult => ({ status: "counted", pages, basis: "page_tree_walked", scannedBytes: 1 });
const src = (id: string, pages: number | "unknown", extra: Partial<PlanSource> = {}): PlanSource => ({
  id, name: id, mime: PDF, bytes: MIB, claimedPages: null,
  probe: pages === "unknown" ? { status: "unknown", reason: "COUNT_MISMATCH", lowerBound: 0, upperBound: 80, scannedBytes: 1 } : counted(pages),
  ...extra,
});
const maxCredits = (pages: number) => quoteCompilePages(pages)!.maximumUnits;
const allowance = (patch: Partial<Allowance> = {}): Allowance => ({ creditsLeft: 1_000_000, envelopeCredits: null, billingHold: false, upgradeUrl: "/pricing", ...patch });
const quote = (sources: PlanSource[], a: Allowance = allowance(), order?: QuoteOrder, splitter = false): LargeIntakeQuote => {
  const made = quoteLargeIntake({ plan: planLargeIntake(sources, { splitterAvailable: splitter }), allowance: a, pricingFingerprint: FP, ...(order ? { order } : {}) });
  if (!made.ok) throw new Error(made.reason);
  return made.quote;
};

describe("quoteLargeIntake: what is priced and at what", () => {
  it("prices counted pages from the shared quote functions", () => {
    const q = quote([src("a", 10)]);
    expect(q.items[0]).toMatchObject({ id: "a", pageBasis: "measured", reservedPages: 10, maximumCredits: maxCredits(10), state: "covered" });
    expect(q.items[0]!.reservedCredits).toBe(quoteCompilePages(10)!.standardUnits);
    expect(q.totals.maximumUsdCents).toBe(Math.round(quoteCompilePages(10)!.maximumUsd * 100));
  });

  it("gives a PDF nobody could count no price at all, and names it as waiting for the worker's count", () => {
    const q = quote([src("a", "unknown"), src("b", 10)]);
    expect(q.items.map((item) => item.id)).toEqual(["b"]);
    expect(q.refused).toEqual([{ id: "a", code: "NEEDS_WORKER_COUNT" }]);
    // Not from its size either: the same unknown file at any size has no item and adds nothing to the totals.
    for (const bytes of [1, 4 * MIB, 3000 * MIB]) {
      const big = quote([src("a", "unknown", { bytes })]);
      expect(big.items).toEqual([]);
      expect(big.totals).toMatchObject({ pages: 0, reservedCredits: 0, maximumCredits: 0, estimatedUsdCents: 0, maximumUsdCents: 0 });
      expect(big.refused).toEqual([{ id: "a", code: "NEEDS_WORKER_COUNT" }]);
    }
  });

  it("prices a source that needs the splitter at its counted pages, as measured", () => {
    const q = quote([src("a", OVER, { bytes: 3 * MIB })], allowance(), undefined, true);
    expect(q.items[0]).toMatchObject({ disposition: "needs_splitter", pageBasis: "measured", reservedPages: OVER, maximumCredits: maxCredits(OVER) });
  });

  it("leaves a refused source out of the items, and names it", () => {
    const q = quote([src("a", 10), src("b", OVER, { bytes: 3 * MIB })]);
    expect(q.items.map((item) => item.id)).toEqual(["a"]);
    expect(q.refused).toEqual([{ id: "b", code: "SPLIT_NOT_AVAILABLE" }]);
  });

  it("is deterministic, and its digest binds the plan, the allowance and the price", () => {
    const sources = [src("a", 10), src("b", 20)];
    expect(quote(sources).digest).toBe(quote(sources).digest);
    expect(quote(sources, allowance({ creditsLeft: 5 })).digest).not.toBe(quote(sources).digest);
    expect(quote([src("a", 11), src("b", 20)]).digest).not.toBe(quote(sources).digest);
    const other = quoteLargeIntake({ plan: planLargeIntake(sources, { splitterAvailable: false }), allowance: allowance(), pricingFingerprint: `sha256:${"e".repeat(64)}` });
    expect(other.ok && other.quote.digest).not.toBe(quote(sources).digest);
  });

  it("refuses unusable input rather than quote it", () => {
    const plan = planLargeIntake([src("a", 1)], { splitterAvailable: false });
    for (const bad of [allowance({ creditsLeft: -1 }), allowance({ creditsLeft: Number.NaN }), allowance({ envelopeCredits: 1.5 }), { ...allowance(), billingHold: "no" as unknown as boolean }]) {
      expect(quoteLargeIntake({ plan, allowance: bad, pricingFingerprint: FP })).toMatchObject({ ok: false, code: "INPUT_INVALID" });
      expect(validAllowance(bad)).toBe(false);
    }
    expect(quoteLargeIntake({ plan, allowance: allowance(), pricingFingerprint: "" })).toMatchObject({ ok: false, reason: "pricing_fingerprint_missing" });
    expect(quoteLargeIntake({ plan, allowance: allowance(), pricingFingerprint: FP, order: "random" as QuoteOrder })).toMatchObject({ ok: false, reason: "order_invalid" });
  });
});

describe("quoteLargeIntake: never past the allowance", () => {
  const three = [src("a", 5), src("b", 10), src("c", 20)];

  it("covers in order while the maximum credits fit, holds the rest, and offers real ways forward", () => {
    const left = maxCredits(5) + maxCredits(10) + 1;
    const q = quote(three, allowance({ creditsLeft: left }));
    expect(q.fit).toMatchObject({ coveredIds: ["a", "b"], heldIds: ["c"], limitedBy: "allowance", coveredMaximumCredits: maxCredits(5) + maxCredits(10), heldMaximumCredits: maxCredits(20) });
    expect(q.options).toEqual([
      { kind: "approve_subset", items: 2, pages: 15, maximumCredits: maxCredits(5) + maxCredits(10) },
      { kind: "top_up", available: false, reason: "not_available_yet" },
      { kind: "upgrade", url: "/pricing" },
      { kind: "skip", heldItems: 1 },
    ]);
  });

  it("offers no upgrade link it was not given, and never offers top-up as available", () => {
    const q = quote(three, allowance({ creditsLeft: 0, upgradeUrl: null }));
    expect(q.options.some((option) => option.kind === "upgrade")).toBe(false);
    expect(q.options.find((option) => option.kind === "top_up")).toMatchObject({ available: false });
    expect(q.fit.coveredIds).toEqual([]);
  });

  it("stops at the customer's own envelope and says it is theirs", () => {
    const q = quote(three, allowance({ envelopeCredits: maxCredits(5) }));
    expect(q.fit).toMatchObject({ coveredIds: ["a"], limitedBy: "envelope" });
    expect(q.options.map((option) => option.kind)).toEqual(["approve_subset", "raise_limits", "skip"]);
  });

  it("holds everything under a billing hold", () => {
    expect(quote(three, allowance({ billingHold: true })).fit).toMatchObject({ coveredIds: [], limitedBy: "billing_hold" });
  });

  it("orders smaller first by default and as listed on request, and cuts at the first miss either way", () => {
    const sources = [src("big", 20), src("small", 5)];
    const left = maxCredits(5) + maxCredits(20) - 1;
    expect(quote(sources, allowance({ creditsLeft: left })).fit.coveredIds).toEqual(["small"]);
    expect(quote(sources, allowance({ creditsLeft: left }), "listed").fit.coveredIds).toEqual(["big"]);
  });

  it("never covers more than the credits left, for any allowance", () => {
    const sources = [src("a", 3), src("b", 7), src("c", 11), src("d", "unknown"), src("e", 40)];
    const total = quote(sources).totals.maximumCredits;
    for (let creditsLeft = 0; creditsLeft <= total + 10; creditsLeft += 13) {
      for (const order of ["smaller_first", "listed"] as const) {
        const q = quote(sources, allowance({ creditsLeft }), order);
        expect(q.fit.coveredMaximumCredits, `${order}/${creditsLeft}`).toBeLessThanOrEqual(creditsLeft);
        // "d" is not priced (it waits for a worker count), so it is in neither list.
        expect(new Set([...q.fit.coveredIds, ...q.fit.heldIds]).size).toBe(sources.length - 1);
      }
    }
  });
});

describe("verifyLargeApproval", () => {
  const sources = [src("a", 5), src("b", 10), src("c", 20)];
  const left = maxCredits(5) + maxCredits(10);
  const q = quote(sources, allowance({ creditsLeft: left }));
  const ISSUED = 1_000_000;
  const verify = (patch: Partial<Parameters<typeof verifyLargeApproval>[0]> = {}, approve: ApprovalMode = { mode: "subset", itemIds: ["a", "b"] }) =>
    verifyLargeApproval({
      quote: q, issuedAtMs: ISSUED, nowMs: ISSUED + 1000, presentedDigest: q.digest, currentPricingFingerprint: FP, current: allowance({ creditsLeft: left }), approve, ...patch,
    });

  it("approves the covered subset at the quote's own credits", () => {
    expect(verify()).toMatchObject({ ok: true, approvedIds: ["a", "b"], heldIds: ["c"], approvedMaximumCredits: left });
    expect(verify({}, { mode: "subset", itemIds: ["a"] })).toMatchObject({ ok: true, approvedIds: ["a"], heldIds: ["b", "c"] });
  });

  it("approves everything when everything fits", () => {
    const whole = quote(sources);
    expect(verifyLargeApproval({ quote: whole, issuedAtMs: ISSUED, nowMs: ISSUED, presentedDigest: whole.digest, currentPricingFingerprint: FP, current: allowance(), approve: { mode: "all" } }))
      .toMatchObject({ ok: true, approvedIds: ["a", "b", "c"], heldIds: [] });
  });

  it("refuses 'all' while anything is held, and never approves a held item by name", () => {
    expect(verify({}, { mode: "all" })).toMatchObject({ ok: false, code: "NEEDS_ALLOWANCE" });
    expect(verify({}, { mode: "subset", itemIds: ["a", "c"] })).toMatchObject({ ok: false, code: "NEEDS_ALLOWANCE", reason: "item_exceeds_allowance" });
    const enveloped = quote(sources, allowance({ envelopeCredits: maxCredits(5) }));
    expect(verifyLargeApproval({ quote: enveloped, issuedAtMs: ISSUED, nowMs: ISSUED, presentedDigest: enveloped.digest, currentPricingFingerprint: FP, current: allowance(), approve: { mode: "subset", itemIds: ["b"] } }))
      .toMatchObject({ ok: false, code: "ENVELOPE_EXCEEDED" });
  });

  it("refuses 'all' while the plan has a refused item", () => {
    const withRefused = quote([src("a", 5), src("b", OVER, { bytes: 3 * MIB })]);
    expect(verifyLargeApproval({ quote: withRefused, issuedAtMs: ISSUED, nowMs: ISSUED, presentedDigest: withRefused.digest, currentPricingFingerprint: FP, current: allowance(), approve: { mode: "all" } }))
      .toMatchObject({ ok: false, code: "PLAN_HAS_REFUSED_ITEM" });
    expect(verifyLargeApproval({ quote: withRefused, issuedAtMs: ISSUED, nowMs: ISSUED, presentedDigest: withRefused.digest, currentPricingFingerprint: FP, current: allowance(), approve: { mode: "subset", itemIds: ["b"] } }))
      .toMatchObject({ ok: false, code: "ITEM_REFUSED" });
  });

  it("counts expiry from the server's issue time, and refuses a quote from the future", () => {
    expect(verify({ nowMs: ISSUED + LARGE_QUOTE_TTL_MS - 1 })).toMatchObject({ ok: true });
    expect(verify({ nowMs: ISSUED + LARGE_QUOTE_TTL_MS })).toMatchObject({ ok: false, code: "QUOTE_STALE", reason: "expired" });
    expect(verify({ nowMs: ISSUED - 1 })).toMatchObject({ ok: false, code: "QUOTE_STALE", reason: "issued_in_future" });
  });

  it("refuses a different digest, a changed price, a billing hold and an allowance that shrank", () => {
    expect(verify({ presentedDigest: `sha256:${"0".repeat(64)}` })).toMatchObject({ ok: false, code: "QUOTE_DIGEST_MISMATCH" });
    expect(verify({ currentPricingFingerprint: `sha256:${"1".repeat(64)}` })).toMatchObject({ ok: false, code: "QUOTE_STALE", reason: "pricing_changed" });
    expect(verify({ current: allowance({ billingHold: true }) })).toMatchObject({ ok: false, code: "BILLING_HOLD" });
    expect(verify({ current: allowance({ creditsLeft: left - 1 }) })).toMatchObject({ ok: false, code: "NEEDS_ALLOWANCE", reason: "allowance_shrank" });
  });

  it("refuses an empty, a repeated and an unknown selection, and unusable verifier input", () => {
    expect(verify({}, { mode: "subset", itemIds: [] })).toMatchObject({ ok: false, code: "INPUT_INVALID" });
    expect(verify({}, { mode: "subset", itemIds: ["a", "a"] })).toMatchObject({ ok: false, code: "INPUT_INVALID" });
    expect(verify({}, { mode: "subset", itemIds: ["zzz"] })).toMatchObject({ ok: false, code: "ITEM_NOT_IN_QUOTE" });
    expect(verify({ nowMs: Number.NaN })).toMatchObject({ ok: false, code: "INPUT_INVALID" });
    expect(verify({ current: allowance({ creditsLeft: -1 }) })).toMatchObject({ ok: false, code: "INPUT_INVALID" });
  });
});

describe("verifyLargeApproval: a plan with a PDF that has not been counted exactly cannot be approved", () => {
  const withUnknown = quote([src("a", 5), src("u", "unknown")]);
  const ISSUED = 1_000_000;
  const verify = (approve: ApprovalMode) => verifyLargeApproval({
    quote: withUnknown, issuedAtMs: ISSUED, nowMs: ISSUED + 1000, presentedDigest: withUnknown.digest, currentPricingFingerprint: FP, current: allowance(), approve,
  });

  it("refuses 'all', and refuses the counted files by name too: there is no exact quote for the plan yet", () => {
    expect(verify({ mode: "all" })).toMatchObject({ ok: false, code: "PLAN_HAS_UNCOUNTED_ITEM" });
    expect(verify({ mode: "subset", itemIds: ["a"] })).toMatchObject({ ok: false, code: "PLAN_HAS_UNCOUNTED_ITEM" });
    expect(verify({ mode: "subset", itemIds: ["u"] })).toMatchObject({ ok: false, code: "PLAN_HAS_UNCOUNTED_ITEM" });
  });

  it("is not the same refusal as a refused file, and the quote it came from has the file listed once", () => {
    expect(withUnknown.refused).toEqual([{ id: "u", code: "NEEDS_WORKER_COUNT" }]);
    const refusedToo = quote([src("a", 5), src("big", OVER, { bytes: 3 * MIB })]);
    expect(verifyLargeApproval({ quote: refusedToo, issuedAtMs: ISSUED, nowMs: ISSUED, presentedDigest: refusedToo.digest, currentPricingFingerprint: FP, current: allowance(), approve: { mode: "all" } }))
      .toMatchObject({ ok: false, code: "PLAN_HAS_REFUSED_ITEM" });
  });

  it("is judged after the quote's own freshness and digest, so an old or forged quote is still reported as that", () => {
    expect(verifyLargeApproval({ quote: withUnknown, issuedAtMs: ISSUED, nowMs: ISSUED + LARGE_QUOTE_TTL_MS, presentedDigest: withUnknown.digest, currentPricingFingerprint: FP, current: allowance(), approve: { mode: "all" } }))
      .toMatchObject({ ok: false, code: "QUOTE_STALE" });
  });
});
