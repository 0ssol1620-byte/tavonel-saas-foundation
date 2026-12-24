import { describe, expect, it } from "vitest";
import {
  chooseObjectEvidence,
  defaultRegionId,
  isFrontMatterExcerpt,
  regionSupportsObject,
  resolveEvidenceOwner,
} from "./explore-entry-proof";
import { applySelectionToUrl, objectIdFromQuery } from "./explore-selection";
import type { VisualEvidence, VisualNode } from "./visual-world-model";

const filler = " The filing describes the source material, its segments and the context around them in detail.".repeat(2);
const region = (id: string, page: number, excerpt: string): VisualEvidence => ({
  id, sourceId: "filing-1", filename: "filing.pdf", href: "/filing.pdf", page, pageCount: 80,
  bbox1000: [100, 100, 900, 300], excerpt, sourceVersionId: "v1", digest: "sha256:" + "a".repeat(64), authority: "official",
});
const node = (id: string, kind: VisualNode["kind"], label: string, evidenceRefs: string[], degree = 1): VisualNode => ({
  id, kind, label, state: "current", evidenceRefs, evidenceCount: evidenceRefs.length, degree,
});

// E01 -- the graph preview (page 3-4) and "Open source evidence" must name the same page.
describe("E01: preview page equals the opened page", () => {
  const cover = region("r-cover", 1, "Cover page of the annual filing. " + filler);
  const p3 = region("r-p3", 3, "Revenue grew across Services and Products during the year. " + filler);
  const p4 = region("r-p4", 4, "Gross margin for Services improved again. " + filler);
  const evidence = [cover, p3, p4];
  const field = node("field-services", "Entity", "Services", [cover.id, p3.id, p4.id]);

  it("opens page 3, never the source PDF's page 1, even though the compiler listed the cover first", () => {
    expect(field.evidenceRefs[0]).toBe("r-cover");
    const chosen = chooseObjectEvidence(field, evidence);
    expect(chosen.region?.id).toBe("r-p3");
    expect(chosen.region?.page).toBe(3);
    expect(defaultRegionId(field, evidence)).toBe("r-p3");
  });

  it("is the same region the World spotlight previews", () => {
    // WorldAct and the stage both call chooseObjectEvidence(node, model.evidence).
    expect(defaultRegionId(field, evidence)).toBe(chooseObjectEvidence(field, evidence).region?.id);
  });

  it("falls back to the compiler's first ref only when the model shipped no region for it", () => {
    expect(defaultRegionId(field, [])).toBe("r-cover");
    expect(defaultRegionId(node("n", "Entity", "X", []), evidence)).toBeNull();
  });
});

// E02 -- only a passage that states the object is direct evidence.
describe("E02: Services is not directly supported by AGM / table-of-contents text", () => {
  const toc = region("r-toc", 3, "Table of Contents Services Governance Directors Compensation Audit Matters. " + filler);
  const agm = region("r-agm", 4, "Notice of Annual Meeting of Shareholders to be held on March 1; Services of the Board. " + filler);
  const real = region("r-real", 12, "Services net sales include advertising, AppleCare, cloud, digital content and payment services. " + filler);
  const services = node("field-services", "Entity", "Services", [toc.id, agm.id, real.id]);

  it("recognises AGM and table-of-contents front matter", () => {
    expect(isFrontMatterExcerpt(toc.excerpt)).toBe(true);
    expect(isFrontMatterExcerpt(agm.excerpt)).toBe(true);
    expect(isFrontMatterExcerpt(real.excerpt)).toBe(false);
  });

  it("never marks front matter as supporting, even when it contains the label", () => {
    expect(regionSupportsObject(services, toc)).toBe(false);
    expect(regionSupportsObject(services, agm)).toBe(false);
    expect(regionSupportsObject(services, real)).toBe(true);
  });

  it("picks the passage that names the object and marks it direct", () => {
    const chosen = chooseObjectEvidence(services, [toc, agm, real]);
    expect(chosen).toEqual({ region: real, support: "direct" });
  });

  it("labels the link document-level when no passage names the object", () => {
    const chosen = chooseObjectEvidence(services, [toc, agm]);
    expect(chosen.support).toBe("document");
    expect(regionSupportsObject(services, chosen.region!)).toBe(false);
  });

  it("matches whole words only, case-insensitively", () => {
    expect(regionSupportsObject(services, { excerpt: "Cross-Services revenue rose." })).toBe(true);
    expect(regionSupportsObject(services, { excerpt: "Microservices rose." })).toBe(false);
    expect(regionSupportsObject(services, { excerpt: "services rose." })).toBe(true);
  });

  it("treats Document and Evidence nodes as their own regions (direct)", () => {
    expect(regionSupportsObject(node("d", "Document", "10-K · filed 2025", []), toc)).toBe(true);
    expect(regionSupportsObject(node("s", "Evidence", "filing.pdf", []), toc)).toBe(true);
  });
});

// E03 -- a copied evidence URL restores the exact object and page.
describe("E03: reloading ?object=&evidence= keeps the object and region", () => {
  const r1 = region("r-1", 3, "Services text. " + filler);
  const r2 = region("r-2", 7, "More Services text. " + filler);
  const sourceNode = node("src", "Evidence", "filing.pdf", [r1.id, r2.id], 1482);
  const entity = node("ent", "Entity", "Services", [r1.id, r2.id], 5);
  const claim = node("clm", "Claim", "Services grew", [r2.id], 2);
  // The source node comes first in model order -- the old ownerOf returned it for any region.
  const nodes = [sourceNode, entity, claim];

  const restore = (href: string) => {
    const query = new URL(href).searchParams;
    const asked = query.get("evidence")!;
    const objectParam = objectIdFromQuery(query.get("object"), nodes);
    const owner = resolveEvidenceOwner(nodes, { id: asked!, excerpt: "" }, objectParam);
    return { objectId: owner?.id, evidenceId: asked, degree: owner?.degree };
  };

  it("restores ENTITY (5 relations), not SOURCE (1,482 relations)", () => {
    const url = new URL("https://tavonel.test/explore?act=evidence");
    applySelectionToUrl(url, { objectId: entity.id, evidenceId: r1.id });
    expect(restore(url.href)).toEqual({ objectId: "ent", evidenceId: "r-1", degree: 5 });
  });

  it("restores the exact page the link named after stepping to another region", () => {
    const url = new URL("https://tavonel.test/explore?act=evidence");
    applySelectionToUrl(url, { objectId: entity.id, evidenceId: r1.id });
    applySelectionToUrl(url, { evidenceId: r2.id });
    const restored = restore(url.href);
    expect(restored.objectId).toBe("ent");
    expect([r1, r2].find((item) => item.id === restored.evidenceId)?.page).toBe(7);
  });

  it("keeps the source object when the source object was the one opened", () => {
    const url = new URL("https://tavonel.test/explore?act=evidence");
    applySelectionToUrl(url, { objectId: sourceNode.id, evidenceId: r2.id });
    expect(restore(url.href).objectId).toBe("src");
  });

  it("falls back to a Claim holder, then any holder, when no object is named or it does not hold the region", () => {
    expect(resolveEvidenceOwner(nodes, { id: "r-2", excerpt: "" }, null)?.id).toBe("clm");
    expect(resolveEvidenceOwner(nodes, { id: "r-1", excerpt: "" }, null)?.id).toBe("src");
    expect(resolveEvidenceOwner(nodes, { id: "r-1", excerpt: "" }, "clm")?.id).toBe("src");
    expect(resolveEvidenceOwner(nodes, { id: "r-missing", excerpt: "" }, "ent")).toBeUndefined();
  });

  it("ignores an invented object id", () => {
    expect(resolveEvidenceOwner(nodes, { id: "r-1", excerpt: "" }, objectIdFromQuery("nope", nodes))?.id).toBe("src");
  });
});

// The live $416.2B link opened under ENTITY "For" (237 regions): the passage begins "For 2025, ...".
describe("a function-word label is not a mention", () => {
  const sales = region("r-416", 45, "For 2025, we reported net sales of $416.2 billion and operating income of $133.1 billion.");
  const forEntity = node("for", "Entity", "For", [sales.id]);
  const filing = node("proxy", "Document", "DEF 14A", [sales.id]);

  it("never says the passage states For, and opens under the filing instead", () => {
    expect(regionSupportsObject(forEntity, sales)).toBe(false);
    expect(resolveEvidenceOwner([forEntity, filing], sales)?.id).toBe("proxy");
  });

  it("still restores it when a link names that object", () => {
    expect(resolveEvidenceOwner([forEntity, filing], sales, "for")?.id).toBe("for");
  });

  it("only rejects the whole label, not a name that contains such a word", () => {
    expect(regionSupportsObject(node("n", "Entity", "Bank of America", []), { excerpt: "Bank of America rose." })).toBe(true);
  });
});

describe("a cited region opens under an object the passage supports", () => {
  const cited = region("r-9", 4, "Operating expenses: research and development 10,887 8,268 and the rest of the table.");
  const finance = node("finance", "Topic", "Finance", ["r-9"]);
  const research = node("research", "Topic", "Research", ["r-9"]);
  const filing = node("filing", "Document", "10-Q", ["r-9"]);

  it("passes over a topic the passage never names, however early it sits in the model", () => {
    expect(resolveEvidenceOwner([finance, filing, research], cited)?.id).toBe("research");
    expect(resolveEvidenceOwner([finance, filing], cited)?.id).toBe("filing");
  });

  it("keeps the object a link names, and still opens something when no holder supports it", () => {
    expect(resolveEvidenceOwner([finance, research], cited, "finance")?.id).toBe("finance");
    expect(resolveEvidenceOwner([finance], cited)?.id).toBe("finance");
  });
});
