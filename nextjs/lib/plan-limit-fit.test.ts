import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { COMPILE_MAX_DOCUMENTS, CORPUS_MAX_DOCUMENTS } from "./compile-limits";
import { corpusFit, LIMIT_STATE_GLYPH, LIMIT_STATE_LABEL, normalizeCount, type LimitState } from "./plan-limit-fit";
import { COMPILE_PARTS_NOTE, recommendationText } from "../components/pricing-page-client";
import { BILLING_OFFERS } from "./billing-catalog";
import { PROCESSING_CEILING } from "../../shared/intakeCeiling";

/*
  THE VALIDATOR FOR GAP #5.

  The comparator's whole claim is that no figure in it was typed: the three ceilings come from
  the modules that enforce them, and the plan totals beside them come from the catalog. So this
  file recomputes each boundary from the constant rather than from a number written here, which
  is what makes it fail when a ceiling moves and the calculator does not.

  It also holds the two rules the surface must not break -- the checkmark belongs to one state,
  and a comparison on this page names no competitor and quotes no price that is not ours.
*/

const client = readFileSync(
  fileURLToPath(new URL("../components/pricing-page-client.tsx", import.meta.url)),
  "utf8",
);
const row = (fit: ReturnType<typeof corpusFit>, id: string) => {
  const found = fit.rows.find((entry) => entry.id === id);
  expect(found, `no row is keyed ${id}`).toBeTruthy();
  return found!;
};

describe("the corpus fit comparator", () => {
  it("reads the page ceiling from the module that enforces it, on both sides of it", () => {
    const at = corpusFit(1, PROCESSING_CEILING.maxSourcePages);
    const over = corpusFit(1, PROCESSING_CEILING.maxSourcePages + 1);
    expect(row(at, "pages-per-source").state).toBe("within");
    expect(row(over, "pages-per-source").state).toBe("refused");
    expect(row(at, "pages-per-source").ceiling).toContain(String(PROCESSING_CEILING.maxSourcePages));
  });

  it("splits a run at the compile part size and refuses it at the corpus ceiling", () => {
    expect(row(corpusFit(COMPILE_MAX_DOCUMENTS, 1), "sources-per-run").state).toBe("within");
    expect(row(corpusFit(COMPILE_MAX_DOCUMENTS + 1, 1), "sources-per-run").state).toBe("split");
    expect(row(corpusFit(CORPUS_MAX_DOCUMENTS, 1), "sources-per-run").state).toBe("split");
    expect(row(corpusFit(CORPUS_MAX_DOCUMENTS + 1, 1), "sources-per-run").state).toBe("refused");
    expect(corpusFit(COMPILE_MAX_DOCUMENTS * 3, 1).parts).toBe(3);
    expect(corpusFit(COMPILE_MAX_DOCUMENTS * 3 + 1, 1).parts).toBe(4);
  });

  /* Volume past every plan is arranged, never refused. A month that costs more is not a month that failed. */
  it("never refuses a corpus for its monthly volume", () => {
    for (const sources of [1, 40, CORPUS_MAX_DOCUMENTS]) {
      expect(row(corpusFit(sources, PROCESSING_CEILING.maxSourcePages), "pages-in-the-month").state)
        .not.toBe("refused");
    }
  });

  it("states the actual product, past the quoted range too", () => {
    expect(corpusFit(25, 20).pages).toBe(500);
    expect(corpusFit(128, 200).pages).toBe(25_600);
    expect(corpusFit(500, 900).pages).toBe(450_000);
    expect(row(corpusFit(128, 200), "pages-in-the-month").value).toBe("25,600");
    expect(row(corpusFit(500, 900), "sources-per-run").value).toBe("500");
  });

  /* A spinner hands a component an empty string, a float and a NaN; none of those is a corpus. */
  it("clamps what a number control can actually produce", () => {
    expect(corpusFit(Number.NaN, Number.NaN).pages).toBe(1);
    expect(corpusFit(0, 0).sources).toBe(1);
    expect(corpusFit(3.7, 9.9).pages).toBe(27);
  });

  it("opens on the plan's included pages, so the calculator starts on a covered corpus", () => {
    const opening = client.match(/useState<string>\("(\d+)"\)[\s\S]{0,200}?useState<string>\("(\d+)"\)/);
    expect(opening, "the two controls no longer open on a literal pair").toBeTruthy();
    expect(Number(opening![1]) * Number(opening![2]))
      .toBe(BILLING_OFFERS.personal.includedPages);
  });
});

describe("what the comparator may not say", () => {
  /* #89's rule, restated for this table: a near-tick is a tick to everyone who reads quickly. */
  it("gives the checkmark to one state and names the state, not the glyph", () => {
    const states: LimitState[] = ["within", "split", "refused", "over", "invalid"];
    const ticked = states.filter((state) => LIMIT_STATE_GLYPH[state] === "✓");
    expect(ticked).toEqual(["within"]);
    for (const state of states) {
      expect(LIMIT_STATE_LABEL[state].length).toBeGreaterThan(8);
      expect(Object.values(LIMIT_STATE_GLYPH)).not.toContain(LIMIT_STATE_LABEL[state]);
    }
    /* The glyph is decoration over the label; a screen reader is given the label. */
    expect(client).toContain('<span aria-hidden="true">{LIMIT_STATE_GLYPH[row.state]}</span>');
    expect(client).toContain("<small>{LIMIT_STATE_LABEL[row.state]}</small>");
  });

  it("compares our plans against our ceilings and nobody else's price", () => {
    const prose = client.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\{\s*\/\*[\s\S]*?\*\/\s*\}/g, " ");
    for (const competitor of ["Reducto", "LlamaParse", "LlamaIndex", "Unstructured", "Mistral", "Ragie", "Glean", "Contextual AI"]) {
      expect(prose, `the pricing page names ${competitor}`).not.toContain(competitor);
    }
    /*
      The page holds no literal money figure at all: the free plan's zero is `PRICE_BOOK_EXTRA.free.priceUsd`
      (catalog v2) and every other figure is computed from the catalog or `METER_RATES_USD`, so a typed
      price -- ours or anybody's -- fails here.
    */
    expect(prose.match(/\$\d[\d,.]*/g) ?? []).toEqual([]);
    /* The comparator itself quotes no money at all: it reports ceilings, and ceilings are free. */
    for (const entry of corpusFit(40, 200).rows) {
      expect(`${entry.label}${entry.value}${entry.ceiling}`).not.toContain("$");
    }
  });

  it("claims no accuracy and no throughput anywhere in the comparator", () => {
    const fit = corpusFit(25, 20);
    const words = [...fit.rows.flatMap((entry) => [entry.label, entry.value, entry.ceiling]),
      ...Object.values(LIMIT_STATE_LABEL)].join(" ").toLowerCase();
    for (const barred of ["accuracy", "accurate", "per minute", "per second", "throughput", "at scale", "unlimited"]) {
      expect(words, `the comparator says ${barred}`).not.toContain(barred);
    }
  });
});

describe("the estimator's one recommendation", () => {
  it("names the cheapest plan that covers the pages, and none where nothing does", () => {
    expect(recommendationText(corpusFit(25, 20))).toContain("Your files fit Personal — $29");
    expect(recommendationText(corpusFit(25, 40))).toContain("would need Team");
    expect(recommendationText(corpusFit(CORPUS_MAX_DOCUMENTS + 1, 1))).toContain("over a compile limit");
    expect(recommendationText(corpusFit(100, 200))).toContain("arranged with us");
  });

  it("prices a stated total over files times the longest file", () => {
    expect(recommendationText(corpusFit(26, 20))).toContain("26 files × 20 pages, as if every file were your longest");
    expect(recommendationText(corpusFit(26, 20, 45))).toBe("Your files fit Personal — $29/month (45 of 500 included pages).");
    expect(corpusFit(26, 20, 45)).toMatchObject({ pages: 45, pagesPerSource: 20, totalGiven: true });
    /* A zero total is not silently replaced by the estimate: no plan is named for it. */
    expect(recommendationText(corpusFit(26, 20, 0))).toContain("Total pages must be");
  });
});

const answer = (...input: Parameters<typeof corpusFit>) => recommendationText(corpusFit(...input));
const month = (...input: Parameters<typeof corpusFit>) => row(corpusFit(...input), "pages-in-the-month");
const MAX_PAGES = PROCESSING_CEILING.maxSourcePages;

describe("contradictory and edge inputs (audit P0-01, P2-01..03, P1-05)", () => {
  it.each([
    [1, MAX_PAGES + 1, 45],
    [1, MAX_PAGES + 1, undefined],
    [1, MAX_PAGES + 1, MAX_PAGES + 1],
    [26, MAX_PAGES + 1, 500],
  ])("never names a plan past the per-source ceiling (%s files, longest %s, total %s)", (files, longest, total) => {
    const fit = corpusFit(files, longest, total);
    expect(fit.pagesPerSource).toBe(longest);
    expect(row(fit, "pages-per-source").state).toBe("refused");
    expect(recommendationText(fit)).toContain(`at most ${MAX_PAGES} pages`);
    expect(recommendationText(fit)).not.toContain("$");
  });

  it.each([
    [26, 20, 10],
    [26, 20, 44],
    [26, 20, 521],
    [1, 20, 19],
    [1, 20, 21],
    [2, 1, 201],
    [26, 20, -5],
    [26, 20, 45.5],
    [26, 20, Number.NaN],
    [0, 0, undefined],
    [-1, 20, undefined],
    [26, Number.NaN, undefined],
    [1.5, 20, undefined],
  ])("names no plan and no month figure for %s files, longest %s, total %s", (files, longest, total) => {
    const fit = corpusFit(files, longest, total);
    expect(fit.problem).not.toBeNull();
    expect(recommendationText(fit)).not.toContain("$");
    expect(row(fit, "pages-in-the-month")).toMatchObject({ state: "invalid", value: "—" });
  });

  it("accepts both ends of the possible total and never overwrites the longest file", () => {
    for (const total of [45, 520]) {
      const fit = corpusFit(26, 20, total);
      expect(fit.problem).toBeNull();
      expect(row(fit, "pages-per-source").value).toBe("20");
    }
    expect(answer(26, 20, 521)).toContain("can total 45 to 520 pages, not 521");
    expect(answer(1, 20, 45)).toContain("1 file with a longest file of 20 pages can total 20 pages, not 45");
  });

  it("shows a blank or zero field as unmeasured rather than as 1", () => {
    const fit = corpusFit(0, Number.NaN);
    expect(row(fit, "pages-per-source")).toMatchObject({ state: "invalid", value: "—" });
    expect(row(fit, "sources-per-run")).toMatchObject({ state: "invalid", value: "—" });
  });

  it("writes into a left field the number that is computed", () => {
    for (const raw of ["", "0", "-3", "abc"]) {
      expect(normalizeCount(raw, "1")).toBe("1");
      expect(normalizeCount(raw, "")).toBe("");
    }
    expect(normalizeCount("3.7", "1")).toBe("3");
    expect(normalizeCount("0.5", "1")).toBe("1");
    expect(normalizeCount("2000000", "1")).toBe("1000000");
    expect(normalizeCount("45", "")).toBe("45");
  });

  it("moves the month tile with the plans' included pages", () => {
    const { personal, team, business } = BILLING_OFFERS;
    expect(month(1, 1).ceiling).toContain(`Within ${personal.label}'s`);
    expect(month(26, 20).ceiling).toContain(`Within ${team.label}'s`);
    expect(month(100, 200)).toMatchObject({ state: "over" });
    expect(month(100, 200).ceiling).toContain(`Past ${business.label}'s`);
    expect(month(1, MAX_PAGES + 1).ceiling).not.toContain("Within");
  });

  it("explains the step from the entry plan when only the worst case is known", () => {
    const said = answer(26, 20);
    expect(said).toContain("Worst case: 520 pages");
    expect(said).toContain(`${BILLING_OFFERS.personal.label} — $${BILLING_OFFERS.personal.priceUsd}/month includes 500 pages`);
  });

  it("warns about complex pages only where their maximum passes the plan", () => {
    expect(answer(25, 20)).toContain("up to 750 PCU");
    expect(answer(25, 20, 334)).toContain("up to 501 PCU");
    expect(answer(25, 20, 333)).not.toContain("PCU");
  });

  it("counts one of a thing in the singular", () => {
    expect(answer(1, 1)).toContain("1 file × 1 page)");
    expect(answer(26, 1)).toContain("26 files × 1 page)");
  });

  it("says under the answer that parts are separate Worlds", () => {
    expect(COMPILE_PARTS_NOTE).toBe(
      `Up to ${COMPILE_MAX_DOCUMENTS} files per compile · larger selections compile as separate Worlds that are not merged.`,
    );
    expect(client).toContain("{COMPILE_PARTS_NOTE}</span>");
  });
});
