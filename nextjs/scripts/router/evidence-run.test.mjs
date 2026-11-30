import { afterEach, describe, expect, it, vi } from "vitest";

import { buildPlan, main, makeSyntheticPdf, parseArgs, stopDecision, syntheticDocument } from "./evidence-run.mjs";

/*
  WO-RTR-FND-2: the pure parts of the evidence runner and its dry-run default. The live path (--execute: the source agent,
  polling, compiling) is NOT tested here and was never run.
*/

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const LIMITS = { targetCompiles: 100, maxPagesTotal: 400, stopAfterFailures: 5, maxMinutes: 120 };
const FRESH = (over = {}) => ({ compiled: 0, pagesSpent: 0, consecutiveFailures: 0, refusalStatus: null, startedAtMs: 0, ...over });

describe("synthetic documents", () => {
  it("is a well-formed PDF whose xref offsets point at their objects, with a text layer", () => {
    const text = makeSyntheticPdf([["hello (world)"], ["second page"]]).toString("latin1");
    expect(text.startsWith("%PDF-1.4\n")).toBe(true);
    expect(text.trimEnd().endsWith("%%EOF")).toBe(true);
    const xref = Number(/startxref\n(\d+)\n/.exec(text)[1]);
    expect(text.slice(xref, xref + 4)).toBe("xref");
    const entries = [...text.slice(xref).matchAll(/^(\d{10}) 00000 n $/gm)].map((m) => Number(m[1]));
    expect(entries.length).toBeGreaterThanOrEqual(5);
    entries.forEach((offset, i) => expect(text.slice(offset).startsWith(`${i + 1} 0 obj\n`)).toBe(true));
    expect(text).toContain("(hello \\(world\\)) Tj");
    expect(text).toContain("/Count 2");
  });

  it("is deterministic, unique per index, and one to three pages", () => {
    expect(syntheticDocument(7).bytes.equals(syntheticDocument(7).bytes)).toBe(true);
    expect(new Set(Array.from({ length: 100 }, (_, i) => syntheticDocument(i).bytes.toString("latin1"))).size).toBe(100);
    expect(new Set(Array.from({ length: 9 }, (_, i) => syntheticDocument(i).pages))).toEqual(new Set([1, 2, 3]));
  });
});

describe("the plan", () => {
  const plan = (over = {}) => buildPlan({ synthetic: 100, corpus: [], targetCompiles: 100, maxPagesTotal: 400, maxPagesPerDoc: 5, ...over });

  it("100 synthetic documents fit the default budget, one compile each", () => {
    const result = plan();
    expect(result).toMatchObject({ ok: true, pagesPlanned: 199 });
    expect(result.documents).toHaveLength(100);
  });

  it("refuses above the page budget, below the target, and out-of-range numbers", () => {
    expect(plan({ maxPagesTotal: 150 })).toMatchObject({ ok: false, code: "PAGE_BUDGET_EXCEEDED" });
    expect(plan({ synthetic: 10 })).toMatchObject({ ok: false, code: "NOT_ENOUGH_DOCUMENTS", have: 10, need: 100 });
    expect(plan({ targetCompiles: 0 })).toMatchObject({ ok: false, code: "TARGET_OUT_OF_RANGE" });
    expect(plan({ targetCompiles: 301, synthetic: 301 })).toMatchObject({ ok: false, code: "TARGET_OUT_OF_RANGE" });
    expect(plan({ maxPagesPerDoc: 81 })).toMatchObject({ ok: false, code: "PAGES_PER_DOC_OUT_OF_RANGE" });
    expect(plan({ maxPagesPerDoc: 2 })).toMatchObject({ ok: false, code: "DOCUMENT_ABOVE_PAGE_CEILING" });
  });

  it("a corpus file counts as the per-document ceiling, since its pages are unknown", () => {
    const result = plan({ synthetic: 0, targetCompiles: 2, corpus: [{ name: "a.pdf", path: "a.pdf" }, { name: "b.pdf", path: "b.pdf" }] });
    expect(result).toMatchObject({ ok: true, pagesPlanned: 10 });
  });
});

describe("the stop rule", () => {
  it.each([
    [FRESH(), null],
    [FRESH({ compiled: 100 }), "TARGET_REACHED"],
    [FRESH({ pagesSpent: 400 }), "PAGE_BUDGET_SPENT"],
    [FRESH({ consecutiveFailures: 5 }), "CONSECUTIVE_FAILURES"],
    [FRESH({ consecutiveFailures: 4 }), null],
    [FRESH({ refusalStatus: 429 }), "REFUSED_429"],
    [FRESH({ refusalStatus: 402 }), "REFUSED_402"],
  ])("%j -> %s", (state, expected) => {
    expect(stopDecision(state, LIMITS, 1000)).toBe(expected);
  });

  it("stops at the wall-clock cap", () => {
    expect(stopDecision(FRESH(), LIMITS, 120 * 60_000)).toBe("WALL_CLOCK_CAP");
    expect(stopDecision(FRESH(), LIMITS, 120 * 60_000 - 1)).toBeNull();
  });
});

describe("dry run is the default", () => {
  it("prints the plan, makes no network call, and never prints a secret value", async () => {
    const fetchMock = vi.fn(async () => { throw new Error("no network in a dry run"); });
    vi.stubGlobal("fetch", fetchMock);
    const chunks = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => { chunks.push(String(chunk)); return true; });
    const code = await main(["--synthetic", "100"], { TAVONEL_API_KEY: "SECRET-VALUE-XYZ", TAVONEL_CONNECTION_ID: "11111111-1111-4111-8111-111111111111" });
    const output = chunks.join("");
    expect(code).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(output).toContain("DRY RUN: nothing was uploaded or compiled");
    expect(output).toContain('"mode": "DRY_RUN"');
    expect(output).toContain('"TAVONEL_API_KEY": true');
    expect(output).not.toContain("SECRET-VALUE-XYZ");
  });

  it("a plan that breaks a bound refuses with a code and exit 2, still without a network call", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const err = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => { err.push(String(chunk)); return true; });
    expect(await main(["--synthetic", "100", "--max-pages-total", "10"], {})).toBe(2);
    expect(err.join("")).toContain("PAGE_BUDGET_EXCEEDED");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("execute is opt-in and the defaults are bounded", () => {
    expect(parseArgs([], {}).execute).toBe(false);
    expect(parseArgs(["--execute"], {}).execute).toBe(true);
    expect(parseArgs([], {})).toMatchObject({ maxPagesTotal: 400, maxPagesPerDoc: 5, stopAfterFailures: 5, maxMinutes: 120, credits: 0 });
  });
});
