import { readFileSync } from "node:fs";
import type { ReactElement } from "react";
import { describe, expect, it, vi } from "vitest";
import ExplorePage from "../../app/explore/page";
import ExploreStage from "../../components/explore/explore-stage";
import { stableId } from "../collection-compiler";
import { regionSupportsObject, resolveEvidenceOwner } from "../explore-entry-proof";
import { evidenceIdFromQuery } from "../explore-story";
import {
  exploreSampleDocuments,
  exploreSampleSources,
  exploreSampleWorld,
} from "../explore-sample";
import w4Inputs from "../explore-sample.w4.inputs.json";
import {
  boundVisualWorld,
  layoutVisualWorld,
  toVisualWorldModel,
  type VisualEvidence,
  type VisualWorldModel,
} from "../visual-world-model";
import { readPublicCorpus } from "./public-corpus";
import {
  EXPLORE_BRIDGE,
  EXPLORE_BRIDGE_REGION_IDS,
  exploreEvidenceHref,
  exploreHrefForRecord,
  type ExploreBridgeRow,
} from "./world-explore-bridge";

// The /explore page is read for the model it hands the stage, never rendered as the client stage.
vi.mock("@/components/explore/explore-stage", () => ({ default: () => null }));

/*
  The bridge is a declared table, and this file is what makes a declared table safe: every run
  re-proves each row against the sample compiled from the committed filings, and re-derives which
  corpus records ought to have a row at all. A row that drifts, or a new Claim nobody decided about,
  fails here rather than shipping a link that opens an "unavailable" screen.
*/
const corpus = readPublicCorpus();
const full = toVisualWorldModel(exploreSampleWorld, exploreSampleDocuments);

/** `/data/<cik>/<18-digit accession>/...` -> the accession without hyphens, or null. */
const accessionOf = (url: string) => /\/data\/\d+\/(\d{18})\//.exec(url)?.[1] ?? null;
const exploreAccessions = new Set(exploreSampleSources.map((source) => source.accession.replaceAll("-", "")));

const figuresOf = (note: string) => note.match(/\$\d[\d,]*(?:\.\d+)?\s(?:billion|million)/g) ?? [];

/**
 * Every claim a bridge row makes, checked against the compiled sample. Throws on the first one that
 * does not hold. Pure over its arguments so the failure paths below can hand it a corrupted copy.
 */
function verifyBridgeRow(row: ExploreBridgeRow, evidence: readonly VisualEvidence[], note: string): void {
  const matches = evidence.filter((item) => item.id === row.regionId);
  if (matches.length !== 1) throw new Error(`region_not_unique:${row.recordId}:${matches.length}`);
  const region = matches[0];
  if (region.sourceId !== row.documentId) throw new Error(`source_mismatch:${row.recordId}`);
  if (region.page !== row.page) throw new Error(`page_mismatch:${row.recordId}`);
  if (JSON.stringify(region.bbox1000) !== JSON.stringify(row.bbox1000)) throw new Error(`bbox_mismatch:${row.recordId}`);
  const figures = figuresOf(note);
  if (figures.length === 0) throw new Error(`no_figure_in_record_note:${row.recordId}`);
  for (const figure of figures) {
    if (!region.excerpt.includes(figure)) throw new Error(`figure_missing_from_region:${row.recordId}:${figure}`);
  }
  // (document, page, box) names exactly one compiled region: the row cannot be satisfied by a neighbour.
  const sameBox = evidence.filter(
    (item) => item.sourceId === row.documentId && item.page === row.page && JSON.stringify(item.bbox1000) === JSON.stringify(row.bbox1000),
  );
  if (sameBox.length !== 1) throw new Error(`box_not_unique:${row.recordId}:${sameBox.length}`);
  // The region id is the compiler's own id for the compiler input's region, not a hand-typed string.
  const input = (w4Inputs as Array<{ documentId: string; versionKey: string; regions: Array<{ regionId: string }> }>)
    .find((item) => item.documentId === row.documentId);
  if (!input?.regions.some((item) => item.regionId === row.inputRegionId)) throw new Error(`input_region_missing:${row.recordId}`);
  const [evidencePart, chunkPart] = row.regionId.split(":");
  if (evidencePart !== stableId("evidence", row.documentId, input.versionKey)) throw new Error(`evidence_id_mismatch:${row.recordId}`);
  if (chunkPart !== stableId("chunk", row.documentId, input.versionKey, row.inputRegionId)) throw new Error(`chunk_id_mismatch:${row.recordId}`);
}

const noteOf = (recordId: string) => corpus.nodes.find((node) => node.id === recordId)?.note ?? "";

describe("the bridge covers exactly the corpus claims the sample can open", () => {
  it("has one row for every Claim whose cited filing is in the /explore sample, and no other row", () => {
    const openable = corpus.nodes
      .filter((node) => node.kind === "Claim")
      .filter((node) => {
        const url = corpus.sources[node.source]?.[2] ?? "";
        const accession = accessionOf(url);
        return accession !== null && exploreAccessions.has(accession);
      })
      .map((node) => node.id)
      .sort();
    expect(openable).toEqual(["income", "sales"]);
    expect(EXPLORE_BRIDGE.map((row) => row.recordId).sort()).toEqual(openable);
    expect(new Set(EXPLORE_BRIDGE.map((row) => row.recordId)).size, "one row per record").toBe(EXPLORE_BRIDGE.length);
  });

  it("does not bridge the 2026 10-K, its FY2026 change, or any claim whose filing is not in the sample", () => {
    // sec26 (accession ...26000026) is not one of the five filings the sample compiled.
    expect(exploreAccessions.has("000032019326000026")).toBe(false);
    for (const id of ["sec26", "fy26"]) {
      expect(corpus.nodes.some((node) => node.id === id), id).toBe(true);
      expect(exploreHrefForRecord(id), id).toBeNull();
    }
  });
});

describe("every bridge row is re-proved against the compiled sample", () => {
  it("points sales and income at the proxy p45 region that states both figures", () => {
    expect(EXPLORE_BRIDGE_REGION_IDS).toEqual([
      "evidence-5a70ec70f7b1a1726a25ed51a5dc716a:chunk-082ce02b8918c504dfd9be4da32e5dad",
    ]);
    for (const row of EXPLORE_BRIDGE) {
      expect(() => verifyBridgeRow(row, full.evidence, noteOf(row.recordId)), row.recordId).not.toThrow();
      // The read model's own copy of the region, under its own field name.
      const raw = exploreSampleWorld.evidence.filter((item) => item.id === row.regionId);
      expect(raw, row.recordId).toHaveLength(1);
      expect(raw[0].bbox, row.recordId).toEqual([...row.bbox1000]);
      expect(raw[0].page).toBe(row.page);
      expect(raw[0].sourceId).toBe(row.documentId);
    }
    expect(figuresOf(noteOf("sales"))).toEqual(["$416.2 billion"]);
    expect(figuresOf(noteOf("income"))).toEqual(["$133.1 billion"]);
  });

  it("fails when a row is corrupted", () => {
    const row = EXPLORE_BRIDGE[0];
    const note = noteOf(row.recordId);
    expect(() => verifyBridgeRow({ ...row, page: row.page + 1 }, full.evidence, note)).toThrow(/page_mismatch/);
    expect(() => verifyBridgeRow({ ...row, bbox1000: [0, 0, 1000, 1000] }, full.evidence, note)).toThrow(/bbox_mismatch/);
    expect(() => verifyBridgeRow({ ...row, documentId: "apple-form-10-k" }, full.evidence, note)).toThrow(/source_mismatch/);
    expect(() => verifyBridgeRow({ ...row, regionId: `${row.regionId}x` }, full.evidence, note)).toThrow(/region_not_unique/);
    expect(() => verifyBridgeRow({ ...row, inputRegionId: "apple-2026-proxy-def14a-p45-r999" }, full.evidence, note)).toThrow(/input_region_missing/);
    // A figure the region does not state, and a record that states no figure at all.
    expect(() => verifyBridgeRow(row, full.evidence, "FY2025 net sales of $1.0 billion.")).toThrow(/figure_missing_from_region/);
    expect(() => verifyBridgeRow(row, full.evidence, "SEC filing")).toThrow(/no_figure_in_record_note/);
  });
});

describe("the retained /explore model ships every bridge region", () => {
  const rendered = ExplorePage() as ReactElement<{ children: unknown[] }>;
  const stage = (rendered.props.children as Array<ReactElement | null>).find(
    (child): child is ReactElement<{ model: VisualWorldModel }> => child?.type === ExploreStage,
  );
  const shipped = stage?.props.model;

  it("keeps the region, a Claim owner that holds it, and its page-mates, which the initial selection alone does not", () => {
    expect(stage, "the page renders the stage").toBeDefined();
    const shippedIds = new Set(shipped!.evidence.map((item) => item.id));
    // Without retention the region is not in the browser's model; that is what makes the page's keep load-bearing.
    const baseline = boundVisualWorld(full, layoutVisualWorld(full).placements.map((placement) => placement.id));
    for (const id of EXPLORE_BRIDGE_REGION_IDS) {
      expect(baseline.evidence.some((item) => item.id === id), "baseline already holds it").toBe(false);
      expect(shippedIds.has(id)).toBe(true);
      const owner = shipped!.nodes.find((node) => node.kind === "Claim" && node.evidenceRefs.includes(id))
        ?? shipped!.nodes.find((node) => node.evidenceRefs.includes(id));
      expect(owner?.evidenceRefs).toContain(id);
      const region = full.evidence.find((item) => item.id === id)!;
      expect(shipped!.evidence.find((item) => item.id === id)).toEqual(region);
      for (const mate of full.evidence.filter((item) => item.sourceId === region.sourceId && item.page === region.page)) {
        expect(shippedIds.has(mate.id), mate.id).toBe(true);
      }
    }
    for (const row of EXPLORE_BRIDGE) expect(() => verifyBridgeRow(row, shipped!.evidence, noteOf(row.recordId)), row.recordId).not.toThrow();
  });

  it("opens the $416.2B passage under an object it really states, never the stopword Entity For", () => {
    for (const id of EXPLORE_BRIDGE_REGION_IDS) {
      const region = shipped!.evidence.find((item) => item.id === id)!;
      const owner = resolveEvidenceOwner(shipped!.nodes, region);
      expect(owner).toBeDefined();
      expect(owner!.label.toLowerCase()).not.toBe("for");
      expect(owner!.kind === "Document" || regionSupportsObject(owner!, region)).toBe(true);
    }
  });

  it("opens through the stage's own resolver for the bridge href, and for nothing a reader can tamper it into", () => {
    for (const row of EXPLORE_BRIDGE) {
      const href = exploreHrefForRecord(row.recordId)!;
      const url = new URL(href, "https://tavonel.com");
      expect(url.pathname).toBe("/explore");
      expect(url.searchParams.get("act")).toBe("evidence");
      expect([...url.searchParams.keys()].sort()).toEqual(["act", "evidence"]);
      expect(url.searchParams.get("evidence")).toBe(row.regionId);
      expect(evidenceIdFromQuery(url.searchParams.get("evidence") ?? undefined, shipped!.evidence)).toBe(row.regionId);
    }
    const id = EXPLORE_BRIDGE[0].regionId;
    const tampered: Array<string | string[] | undefined> = [
      `${id}x`,
      id.replace(":", "-"),
      id.toUpperCase(),
      encodeURIComponent(id), // double-encoded: the query was decoded once already
      `${id}&act=world`,
      EXPLORE_BRIDGE[0].inputRegionId, // the human-readable alias is not the id the stage accepts
      "",
      undefined,
      [`${id}x`, id], // an array reads its first value only
      new URLSearchParams(`evidence=nope&evidence=${id}`).get("evidence") ?? undefined, // duplicate key: first wins
    ];
    for (const value of tampered) expect(evidenceIdFromQuery(value, shipped!.evidence), JSON.stringify(value)).toBeNull();
    expect(evidenceIdFromQuery([id, `${id}x`], shipped!.evidence)).toBe(id);
  });

  it("is fail-closed: a region that is asked for and not found ships nothing, and the page throws on it", () => {
    const ghost = "evidence-00000000000000000000000000000000:chunk-00000000000000000000000000000000";
    const kept = boundVisualWorld(full, layoutVisualWorld(full).placements.map((placement) => placement.id), [ghost]);
    expect(kept.evidence.some((item) => item.id === ghost)).toBe(false);
    expect(kept.nodes.some((node) => node.evidenceRefs.includes(ghost))).toBe(false);
    const page = readFileSync(new URL("../../app/explore/page.tsx", import.meta.url), "utf8");
    expect(page).toContain("...EXPLORE_BRIDGE_REGION_IDS]");
    expect(page).toContain("for (const id of EXPLORE_BRIDGE_REGION_IDS) {");
    expect(page).toContain("throw new Error(`explore_bridge_target_unretained:${id}`)");
  });
});

describe("exploreHrefForRecord and exploreEvidenceHref", () => {
  it("links sales and income, and returns null for every other one of the corpus's records", () => {
    expect(corpus.nodes).toHaveLength(567);
    const linked = corpus.nodes.filter((node) => exploreHrefForRecord(node.id) !== null).map((node) => node.id).sort();
    expect(linked).toEqual(["income", "sales"]);
    expect(corpus.nodes.filter((node) => exploreHrefForRecord(node.id) === null)).toHaveLength(565);
    expect(exploreHrefForRecord("sales")).toBe(exploreHrefForRecord("income"));
  });

  it("returns null for an id it does not know, however it is spelled", () => {
    for (const id of ["sec26", "fy26", "sec25", "apple", "secproxy", "SALES", "Sales", " sales", "sales ", "", "constructor", "__proto__", "toString", "hasOwnProperty", "not-a-record"]) {
      expect(exploreHrefForRecord(id), JSON.stringify(id)).toBeNull();
    }
  });

  it("builds the same URL shape the landing page links, and round-trips the id", () => {
    for (const regionId of EXPLORE_BRIDGE_REGION_IDS) {
      const href = exploreEvidenceHref(regionId);
      expect(href).toBe(`/explore?act=evidence&evidence=${encodeURIComponent(regionId)}`);
      expect(new URL(href, "https://tavonel.com").searchParams.get("evidence")).toBe(regionId);
    }
    // A hostile id stays inside one parameter value; it cannot add a parameter or end the query.
    const hostile = exploreEvidenceHref("x&checkout=team#frag");
    expect([...new URL(hostile, "https://tavonel.com").searchParams.keys()]).toEqual(["act", "evidence"]);
    expect(hostile).not.toContain("#");
  });

  it("is data and three functions: no filesystem, no crypto, no compiler import", () => {
    const whole = readFileSync(new URL("./world-explore-bridge.ts", import.meta.url), "utf8");
    const source = whole.slice(whole.indexOf("*/") + 2); // the code, not the header that names what it avoids
    expect(source).not.toMatch(/^import /m);
    expect(source).not.toMatch(/node:|require\(|from "@\/lib\/(collection-compiler|explore-sample)/);
    // Nothing in the table is a figure: the amounts are read off the corpus by this test.
    expect(source).not.toMatch(/\$\d|billion|million/i);
  });
});
