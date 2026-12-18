import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import EvidenceInspector, { EvidenceCitation, type EvidenceInspectorRecord } from "@/components/workspace/evidence-inspector";
import WorldConflictCard, { type WorldConflictRecord } from "@/components/workspace/world-conflict-card";
import {
  createCitationActivation,
  isEvidenceBbox1000,
  reconcileWorldSelection,
  shouldDisplayConflictCard,
  type WorldSelection,
} from "@/lib/world-selection";

const noop = () => {};
const selection: WorldSelection = {
  worldVersionId: "world-v7",
  objectId: "claim-notice",
  evidenceId: "ev-agreement-8",
  page: 8,
};

const record: EvidenceInspectorRecord = {
  worldVersionId: "world-v7",
  object: {
    id: "claim-notice",
    label: "Notice period for renewal",
    type: "Claim",
    statement: "Written notice is required before renewal.",
  },
  connectedObjects: [
    { id: "doc-agreement", label: "Agreement.pdf", type: "Document" },
    { id: "entity-renewal", label: "Renewal", type: "Entity" },
  ],
  evidence: {
    id: "ev-agreement-8",
    filename: "Agreement.pdf",
    page: 8,
    pageCount: 14,
    excerpt: "Written notice must be provided at least 30 days before renewal.",
    locator: "Section 7.2 · Renewal notice",
    bbox1000: [120, 280, 840, 390],
    href: "/evidence/ev-agreement-8",
    pageImage: { src: "/agreement-page-8.webp", width: 960, height: 1280, alt: "Agreement.pdf page 8" },
  },
};

const conflict: WorldConflictRecord = {
  id: "conflict-notice",
  worldVersionId: "world-v7",
  subject: "Notice period for renewal",
  status: "unresolved",
  evidence: [
    { id: "ev-agreement-8", filename: "Agreement.pdf", page: 8, claim: "30 days" },
    { id: "ev-amendment-2", filename: "Amendment.pdf", page: 2, claim: "60 days" },
  ],
};

describe("citation to graph to source selection", () => {
  it("creates one version-bound payload for graph focus and the exact source bbox", () => {
    const activation = createCitationActivation({
      worldVersionId: "world-v7",
      objectId: "claim-notice",
      evidenceId: "ev-agreement-8",
      page: 8,
      bbox1000: [120, 280, 840, 390],
    });

    expect(activation).toEqual({
      selection,
      graph: { objectId: "claim-notice", evidenceId: "ev-agreement-8", mode: "reveal-evidence-path" },
      source: { evidenceId: "ev-agreement-8", page: 8, bbox1000: [120, 280, 840, 390] },
    });
  });

  it("keeps malformed citations inert and never manufactures a bbox", () => {
    expect(isEvidenceBbox1000([10, 20, 10, 80])).toBe(false);
    expect(isEvidenceBbox1000([-5, 20, 100, 80])).toBe(false);
    expect(isEvidenceBbox1000([10, 20, 1001, 80])).toBe(false);
    expect(createCitationActivation({
      worldVersionId: "world-v7",
      evidenceId: "ev-agreement-8",
      page: 0,
      bbox1000: [10, 20, 10, 80],
    })).toBeNull();
    expect(createCitationActivation({
      worldVersionId: "   ",
      evidenceId: "ev-agreement-8",
      page: 8,
    })).toBeNull();
    expect(createCitationActivation({
      worldVersionId: "world-v7",
      objectId: "   ",
      evidenceId: "ev-agreement-8",
      page: 8,
    })).toBeNull();

    const inertCitation = renderToStaticMarkup(createElement(EvidenceCitation, {
      target: { worldVersionId: "world-v7", evidenceId: "ev-agreement-8", page: 0 },
      label: "Invalid",
      activeSelection: selection,
      onActivate: noop,
    }));
    expect(inertCitation).toContain("disabled");
    expect(inertCitation).toContain('aria-pressed="false"');
  });

  it("clears stale selections when the active World version changes", () => {
    expect(reconcileWorldSelection(selection, "world-v7")).toEqual(selection);
    expect(reconcileWorldSelection(selection, "world-v8")).toBeNull();
    expect(reconcileWorldSelection(selection, "   ")).toBeNull();
    expect(reconcileWorldSelection(null, "world-v7")).toBeNull();
  });

  it("renders the active citation and its linked graph and source controls", () => {
    const citation = renderToStaticMarkup(createElement(EvidenceCitation, {
      target: { worldVersionId: "world-v7", objectId: "claim-notice", evidenceId: "ev-agreement-8", page: 8 },
      label: "Agreement.pdf · p.8",
      activeSelection: selection,
      onActivate: noop,
    }));
    const inspector = renderToStaticMarkup(createElement(EvidenceInspector, {
      state: { status: "ready", selection, record },
      onShowOnGraph: noop,
      onOpenSource: noop,
    }));

    expect(citation).toContain('aria-pressed="true"');
    expect(inspector).toContain("Notice period for renewal");
    expect(inspector).toContain("Agreement.pdf");
    expect(inspector).toContain("Page 8 of 14");
    expect(inspector).toContain('data-evidence-bbox="120,280,840,390"');
    expect(inspector).toContain("Show on graph");
    expect(inspector).toContain("Open source");
  });

  it("renders page-level citations without fabricating a bbox or page image, and accepts objectId-free citations", () => {
    const pageOnlyRecord: EvidenceInspectorRecord = {
      ...record,
      object: { ...record.object, onCanvas: false },
      evidence: {
        id: record.evidence.id,
        filename: record.evidence.filename,
        page: record.evidence.page,
        excerpt: record.evidence.excerpt,
        href: record.evidence.href,
        bbox1000: null,
      },
    };
    const evidenceOnlySelection: WorldSelection = {
      worldVersionId: "world-v7",
      evidenceId: "ev-agreement-8",
      page: 8,
    };

    const html = renderToStaticMarkup(createElement(EvidenceInspector, {
      state: { status: "ready", selection: evidenceOnlySelection, record: pageOnlyRecord },
      onShowOnGraph: noop,
      onOpenSource: noop,
    }));

    expect(html).toContain('data-state="ready"');
    expect(html).toContain("page-level citation; no source region recorded");
    expect(html).toContain("Outside current zoom level. Show on graph locates its cluster.");
    expect(html).not.toContain("data-evidence-bbox=");
    expect(html).not.toContain("<img");
  });

  it("renders idle, loading, and unavailable states honestly without leaking source excerpts", () => {
    const idle = renderToStaticMarkup(createElement(EvidenceInspector, {
      state: { status: "idle" },
      onShowOnGraph: noop,
      onOpenSource: noop,
    }));
    const loading = renderToStaticMarkup(createElement(EvidenceInspector, {
      state: { status: "loading", selection },
      onShowOnGraph: noop,
      onOpenSource: noop,
    }));
    const unavailable = renderToStaticMarkup(createElement(EvidenceInspector, {
      state: { status: "unavailable", selection },
      onShowOnGraph: noop,
      onOpenSource: noop,
    }));

    expect(idle).toContain('data-state="idle"');
    expect(idle).toContain("No evidence selected");
    expect(loading).toContain('data-state="loading"');
    expect(loading).toContain("Loading source page");
    expect(unavailable).toContain('data-state="unavailable"');
    expect(unavailable).toContain("Source evidence is unavailable");
    expect(unavailable).not.toContain(record.evidence.excerpt);
  });

  it("does not expose a stale or access-restricted source excerpt", () => {
    const staleVersion = renderToStaticMarkup(createElement(EvidenceInspector, {
      state: { status: "ready", selection: { ...selection, worldVersionId: "world-v8" }, record },
      onShowOnGraph: noop,
      onOpenSource: noop,
    }));
    const staleObject = renderToStaticMarkup(createElement(EvidenceInspector, {
      state: { status: "ready", selection: { ...selection, objectId: "claim-other" }, record },
      onShowOnGraph: noop,
      onOpenSource: noop,
    }));
    const forbidden = renderToStaticMarkup(createElement(EvidenceInspector, {
      state: { status: "forbidden", selection },
      onShowOnGraph: noop,
      onOpenSource: noop,
    }));

    expect(staleVersion).toContain('data-state="stale"');
    expect(staleVersion).toContain("selection is no longer current");
    expect(staleVersion).not.toContain(record.evidence.excerpt);
    expect(staleObject).toContain('data-state="stale"');
    expect(staleObject).not.toContain(record.evidence.excerpt);
    expect(forbidden).toContain("Source access is restricted");
    expect(forbidden).not.toContain(record.evidence.excerpt);
  });
});

describe("persistent contradiction review card", () => {
  it("gates display on active version, unresolved status, accessible evidence, and deduplication", () => {
    const accessible = new Set(["ev-agreement-8", "ev-amendment-2"]);
    expect(shouldDisplayConflictCard(conflict, {
      activeWorldVersionId: "world-v7",
      accessibleEvidenceIds: accessible,
      seenConflictIds: new Set(),
    })).toBe(true);
    expect(shouldDisplayConflictCard(conflict, {
      activeWorldVersionId: "world-v8",
      accessibleEvidenceIds: accessible,
    })).toBe(false);
    expect(shouldDisplayConflictCard(conflict, {
      activeWorldVersionId: "world-v7",
      accessibleEvidenceIds: new Set(["ev-agreement-8"]),
    })).toBe(false);
    expect(shouldDisplayConflictCard(conflict, {
      activeWorldVersionId: "world-v7",
      accessibleEvidenceIds: accessible,
      seenConflictIds: new Set(["conflict-notice"]),
    })).toBe(false);
    expect(shouldDisplayConflictCard({ ...conflict, status: "resolved" }, {
      activeWorldVersionId: "world-v7",
      accessibleEvidenceIds: accessible,
    })).toBe(false);
  });

  it("stages evidence without promising a server decision when the capability is absent", () => {
    const html = renderToStaticMarkup(createElement(WorldConflictCard, {
      conflict,
      selectedEvidenceId: "ev-amendment-2",
      animate: true,
      decision: { mode: "review-only" },
      onSelectEvidence: noop,
      onReviewLater: noop,
      onContinueReview: noop,
    }));

    expect(html).toContain('data-animate="true"');
    expect(html).toContain('data-decision-mode="review-only"');
    expect(html).toContain("30 days");
    expect(html).toContain("60 days");
    expect(html).toContain("This card does not change the World or delete either source.");
    expect(html).toContain("Continue to review");
    expect(html).not.toContain("Confirm decision");
  });

  it("shows confirmation only for a real decision capability and records only external success", () => {
    const unselected = renderToStaticMarkup(createElement(WorldConflictCard, {
      conflict,
      selectedEvidenceId: null,
      animate: false,
      decision: { mode: "record", status: "idle" },
      onSelectEvidence: noop,
      onReviewLater: noop,
      onContinueReview: noop,
      onConfirmDecision: noop,
    }));
    const pending = renderToStaticMarkup(createElement(WorldConflictCard, {
      conflict,
      selectedEvidenceId: "ev-amendment-2",
      decision: { mode: "record", status: "idle" },
      onSelectEvidence: noop,
      onReviewLater: noop,
      onContinueReview: noop,
      onConfirmDecision: noop,
    }));
    const recording = renderToStaticMarkup(createElement(WorldConflictCard, {
      conflict,
      selectedEvidenceId: "ev-amendment-2",
      decision: { mode: "record", status: "recording" },
      onSelectEvidence: noop,
      onReviewLater: noop,
      onContinueReview: noop,
      onConfirmDecision: noop,
    }));
    const failed = renderToStaticMarkup(createElement(WorldConflictCard, {
      conflict,
      selectedEvidenceId: "ev-amendment-2",
      decision: { mode: "record", status: "error", errorMessage: "Server busy." },
      onSelectEvidence: noop,
      onReviewLater: noop,
      onContinueReview: noop,
      onConfirmDecision: noop,
    }));
    const recorded = renderToStaticMarkup(createElement(WorldConflictCard, {
      conflict,
      selectedEvidenceId: "ev-amendment-2",
      decision: { mode: "record", status: "recorded" },
      onSelectEvidence: noop,
      onReviewLater: noop,
      onContinueReview: noop,
      onConfirmDecision: noop,
    }));

    expect(unselected).toContain('data-animate="false"');
    expect(unselected).toContain("Continue to review");
    expect(unselected).not.toContain("Confirm decision");
    expect(pending).toContain("Confirm decision");
    expect(pending).not.toContain("Decision recorded");
    expect(recording).toContain("Recording decision");
    expect(failed).toContain('role="alert"');
    expect(failed).toContain("Server busy.");
    expect(failed).toContain("Confirm decision");
    expect(recorded).toContain("Decision recorded");
    expect(recorded).toContain("Continue to review");
    expect(recorded).not.toContain("Confirm decision");
  });
});
