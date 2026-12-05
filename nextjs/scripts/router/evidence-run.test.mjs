import { afterEach, describe, expect, it, vi } from "vitest";

import { buildPlan, estimatePdfPages, main, makeSyntheticPdf, parseArgs, stopDecision, syntheticDocument, validateBaseUrl } from "./evidence-run.mjs";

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

  it("a corpus PDF counts its own pages; unknown pages are refused unless the operator states a per-file cap", () => {
    const known = plan({ synthetic: 0, targetCompiles: 2, corpus: [{ name: "a.pdf", path: "a.pdf", pages: 2 }, { name: "b.pdf", path: "b.pdf", pages: 3 }] });
    expect(known).toMatchObject({ ok: true, pagesPlanned: 5 });
    const unknown = plan({ synthetic: 0, targetCompiles: 2, corpus: [{ name: "a.pdf", path: "a.pdf", pages: 2 }, { name: "b.pdf", path: "b.pdf", pages: null }] });
    expect(unknown).toEqual({ ok: false, code: "CORPUS_PAGES_UNKNOWN", file: "b.pdf" });
    const capped = plan({ synthetic: 0, targetCompiles: 2, corpusPageCap: 4, corpus: [{ name: "a.pdf", path: "a.pdf", pages: 2 }, { name: "b.pdf", path: "b.pdf", pages: null }] });
    expect(capped).toMatchObject({ ok: true, pagesPlanned: 6 });
  });

  it("the page budget binds corpus PDFs too, known or capped", () => {
    const files = Array.from({ length: 10 }, (_, i) => ({ name: `f${i}.pdf`, path: `f${i}.pdf`, pages: 5 }));
    expect(plan({ synthetic: 0, targetCompiles: 10, maxPagesTotal: 49, corpus: files })).toMatchObject({ ok: false, code: "PAGE_BUDGET_EXCEEDED", pagesPlanned: 50 });
    expect(plan({ synthetic: 0, targetCompiles: 10, maxPagesTotal: 50, corpus: files })).toMatchObject({ ok: true });
    expect(plan({ synthetic: 0, targetCompiles: 1, corpus: [{ name: "big.pdf", path: "big.pdf", pages: 6 }] })).toMatchObject({ ok: false, code: "DOCUMENT_ABOVE_PAGE_CEILING" });
    expect(plan({ synthetic: 0, targetCompiles: 1, corpusPageCap: 6, corpus: [{ name: "x.pdf", path: "x.pdf", pages: null }] })).toMatchObject({ ok: false, code: "DOCUMENT_ABOVE_PAGE_CEILING" });
  });

  it("reads a PDF's pages from its bytes, and refuses to guess when it cannot", () => {
    expect(estimatePdfPages(makeSyntheticPdf([["a"], ["b"], ["c"]]))).toBe(3);
    expect(estimatePdfPages(Buffer.from("not a pdf"))).toBeNull();
    expect(estimatePdfPages(Buffer.from("%PDF-1.5 /Type /ObjStm /Type /Page"))).toBeNull();
    expect(estimatePdfPages(Buffer.from("%PDF-1.4 /Encrypt 1 0 R /Type /Page"))).toBeNull();
    expect(estimatePdfPages(Buffer.from("%PDF-1.4 /Type /Pages /Count 3"))).toBeNull();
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

describe("the base URL: the Bearer key goes to tavonel.com or loopback and nowhere else", () => {
  it.each(["https://tavonel.com", "https://tavonel.com/", "http://127.0.0.1:3207", "http://localhost", "http://localhost:3000/"])("allows %s", (raw) => {
    expect(validateBaseUrl(raw)).toMatchObject({ ok: true });
  });

  it.each([
    "https://evil.example", "http://tavonel.com", "https://tavonel.com:8443", "https://tavonel.com:443", "https://user:pass@tavonel.com",
    "https://tavonel.com@evil.example", "https://tavonel.com.evil.example", "https://eviltavonel.com", "https://www.tavonel.com",
    "https://TAVONEL.COM", "https://tavonel.com/api", "https://tavonel.com?x=1", "https://tavonel.com#x", "http://evil.example",
    "http://127.0.0.1.evil.example", "http://localhost.evil.example", "http://127.0.0.1@evil.example", "http://user@127.0.0.1",
    "http://2130706433", "http://0x7f.0.0.1", "http://017700000001", "http://127.1", "http://0.0.0.0", "http://[::1]", "http://10.0.0.5",
    "http://192.168.1.1:3000", "https://127.0.0.1", "ftp://tavonel.com", "//tavonel.com", "tavonel.com", " https://tavonel.com",
    "https://tavonel.com\\@evil.example", "http://localhost:99999", "http://localhost:0", "", null, undefined,
  ])("refuses %j", (raw) => {
    expect(validateBaseUrl(raw)).toEqual({ ok: false, code: "BASE_URL_REFUSED" });
  });

  it("a refused base URL ends the run before any plan, request or output of the raw text or the key", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const out = [];
    const err = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => { out.push(String(chunk)); return true; });
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => { err.push(String(chunk)); return true; });
    for (const flags of [[], ["--execute"]]) {
      const code = await main(["--synthetic", "100", ...flags], { TAVONEL_BASE_URL: "https://user:SECRET-VALUE-XYZ@evil.example", TAVONEL_API_KEY: "SECRET-VALUE-XYZ",
        TAVONEL_CONNECTION_ID: "11111111-1111-4111-8111-111111111111" });
      expect(code).toBe(2);
    }
    expect(fetchMock).not.toHaveBeenCalled();
    expect(out.join("")).toBe("");
    expect(err.join("")).toContain("BASE_URL_REFUSED");
    expect(err.join("") + out.join("")).not.toMatch(/SECRET-VALUE-XYZ|evil\.example/);
  });

  it("the dry run prints the canonical origin only; redirects are never followed", async () => {
    const out = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => { out.push(String(chunk)); return true; });
    expect(await main(["--synthetic", "100"], { TAVONEL_BASE_URL: "http://localhost:3207/" })).toBe(0);
    expect(out.join("")).toContain('"baseUrl": "http://localhost:3207"');
    const source = (await import("node:fs")).readFileSync(new URL("./evidence-run.mjs", import.meta.url), "utf8");
    expect(source).toContain('redirect: "error"');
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
