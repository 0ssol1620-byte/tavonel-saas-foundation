import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ClaimTrace } from "@/components/v34/bands/claim-trace";
import { ControlRevisionDiff } from "@/components/v34/bands/control-revision-diff";
import { EngineeringBody } from "@/components/v34/routes/engineering/engineering";
import { ResearchBody } from "@/components/v34/routes/research/research";
import { readClaimTrace, readControlRevision, revisionMark } from "./domain-proofs";
import { readPublicCorpus, type PublicCorpus } from "./public-corpus";
import { PUBLIC_WORLD_SOURCE, renderViolations, scanRender } from "./route-provenance";

/*
  S03: /research and /engineering no longer share the filing page (an Apple SEC filing) as their first proof.
  /engineering opens on a control revision diff, /research on a claim trace. Both are read from the public
  reference corpus, fail closed when a record is missing, and sit in a compiled-proof ProofSurface.
*/

const escape = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#x27;");
const corpus = readPublicCorpus();
const without = (id: string): PublicCorpus => ({ ...corpus, nodes: corpus.nodes.filter((n) => n.id !== id) });

describe("control revision diff", () => {
  const revision = readControlRevision(corpus);
  const html = renderToStaticMarkup(createElement(ControlRevisionDiff));

  it("reads the release, its dated source and the records it addresses from the corpus", () => {
    expect(revision.release.label).toBe(corpus.nodes.find((n) => n.id === "release")!.label);
    expect(revision.release.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(revision.controls.length).toBeGreaterThan(0);
    expect(revision.related.length).toBeGreaterThan(0);
    expect(revision.controls.map((r) => r.mark)).toContain("added");
    expect(revision.controls.map((r) => r.mark)).toContain("revised");
    expect(revision.related.map((r) => r.mark)).toContain("unchanged");
  });

  it("sorts a record by its own note", () => {
    expect(revisionMark({ note: "New control listed in Release 5.2.0.", status: "changed" })).toBe("added");
    expect(revisionMark({ note: "New control enhancement listed in Release 5.2.0.", status: "changed" })).toBe("added");
    expect(revisionMark({ note: "Revised enhancement in the release.", status: "changed" })).toBe("revised");
    expect(revisionMark({ note: "No changes to control baselines in this release.", status: "current" })).toBe("unchanged");
  });

  it("renders every row with a word as well as a glyph, and a source link that names the new tab", () => {
    for (const row of [...revision.controls, ...revision.related]) {
      expect(html).toContain(row.label);
      expect(html).toContain(row.note);
      expect(html).toContain(row.source.href);
    }
    expect(html).toMatch(/>Added</);
    expect(html).toMatch(/>Revised</);
    expect(html).toMatch(/>Unchanged</);
    expect(html).toContain("(opens in a new tab)");
  });

  it("is a compiled-proof surface on the public corpus digest, and says it is not evidence of implementation", () => {
    expect(html.match(/data-proof-surface/g)).toHaveLength(1);
    expect(html).toContain('data-asset-class="compiled-proof"');
    expect(html).toContain(`data-provenance-digest="${PUBLIC_WORLD_SOURCE.digest}"`);
    expect(html).toContain('data-verified="false"');
    expect(html).toMatch(/not evidence that any system implements it/);
    expect(renderViolations(scanRender(html))).toEqual([]);
    expect(html).not.toMatch(/undefined|NaN/);
  });

  it("fails closed when the corpus lacks the release record or a source entry", () => {
    expect(() => readControlRevision(without("release"))).toThrow(/no release record/);
    const noSource: PublicCorpus = { ...corpus, sources: Object.fromEntries(Object.entries(corpus.sources).filter(([k]) => k !== "nistpub")) };
    expect(() => readControlRevision(noSource)).toThrow(/no source entry for nistpub/);
  });
});

describe("claim trace", () => {
  const trace = readClaimTrace(corpus);
  const html = renderToStaticMarkup(createElement(ClaimTrace));

  it("traces each claim to the sources the corpus relates it to, across more than one source", () => {
    expect(trace.rows.length).toBeGreaterThanOrEqual(3);
    expect(trace.rows.find((r) => r.id === "hz")!.claim).toBe("TRAPPIST-1 e, TRAPPIST-1 f and TRAPPIST-1 g sit in the habitable zone record.");
    expect(trace.sourceCount).toBeGreaterThan(1);
    for (const row of trace.rows) {
      expect(row.sources.length).toBeGreaterThan(0);
      expect(html).toContain(escape(row.claim));
      expect(html).toContain(escape(row.limitation));
      for (const src of row.sources) expect(html).toContain(src.href);
    }
  });

  it("keeps the habitable-zone limit from the zone record itself, with its status as a word", () => {
    const zone = corpus.nodes.find((n) => n.id === "hz")!;
    const row = trace.rows.find((r) => r.id === "hz")!;
    expect(row.limitation).toBe(zone.note);
    expect(html).toContain("Uncertain");
  });

  it("does not join the second system to the first: it counts the relations between them", () => {
    const row = trace.rows.find((r) => r.id === "kepler186")!;
    expect(row.records.count).toBe(0);
    expect(html).toContain("No relation to the TRAPPIST-1 records");
  });

  it("is a compiled-proof surface on the public corpus digest", () => {
    expect(html.match(/data-proof-surface/g)).toHaveLength(1);
    expect(html).toContain('data-asset-class="compiled-proof"');
    expect(html).toContain(`data-provenance-digest="${PUBLIC_WORLD_SOURCE.digest}"`);
    expect(html).toContain('data-verified="false"');
    expect(renderViolations(scanRender(html))).toEqual([]);
    expect(html).not.toMatch(/undefined|NaN/);
  });

  it("fails closed when a record is missing", () => {
    expect(() => readClaimTrace(without("hz"))).toThrow(/no habitable zone record/);
    expect(() => readClaimTrace(without("kepler186"))).toThrow(/no Kepler-186f record/);
  });
});

describe("the two routes open on different proofs (S03)", () => {
  const research = renderToStaticMarkup(createElement(ResearchBody));
  const engineering = renderToStaticMarkup(createElement(EngineeringBody));

  it("neither opens on the filing page; each opens on its own domain card", () => {
    for (const html of [research, engineering]) {
      expect(html).not.toContain("data-evidence-band");
      expect(html).not.toMatch(/sec\.gov|aapl|apple/i);
    }
    expect(research).toContain("data-claim-trace");
    expect(research).not.toContain("data-control-revision");
    expect(engineering).toContain("data-control-revision");
    expect(engineering).not.toContain("data-claim-trace");
  });
});
