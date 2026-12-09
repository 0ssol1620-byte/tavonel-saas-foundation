import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { OntologyQuestionCard } from "@/components/v36/ontology-question-card";
import { PREVIEW_FAILURE_COPY, previewFailureFor, reviewActivationRows } from "@/lib/v36/world-gaps";

describe("ontology question card", () => {
  it("with no World open is an inert CODE preview whose accept/defer controls are disabled and carry no handler", () => {
    const html = renderToStaticMarkup(createElement(OntologyQuestionCard));
    expect(html).toContain("Code");
    // W36-11: the card calls /api/v1/ontology/questions once a World is open; with none it is the preview it was.
    expect(html).toContain("Open a compiled World");
    expect(html).toMatch(/<button[^>]*disabled[^>]*>Accept<\/button>/);
    expect(html).toMatch(/<button[^>]*disabled[^>]*>Defer<\/button>/);
    expect(html).not.toMatch(/<button(?![^>]*disabled)/);
  });
});

describe("review and activation are separate", () => {
  it("recording a review never reads as activation", () => {
    const [review, activation] = reviewActivationRows({ closed: false, candidateActive: false, activeRevision: 3 });
    expect(review.value).toMatch(/waiting for your review/i);
    expect(activation.value).toMatch(/not activated/i);
    expect(activation.value).toContain("revision 3");
  });
  it("a held candidate has no activation to offer", () => {
    const [review, activation] = reviewActivationRows({ closed: true, candidateActive: false, activeRevision: null });
    expect(review.value).toMatch(/on hold/i);
    expect(activation.value).toMatch(/not available/i);
  });
  it("says active only when this candidate is the active one", () => {
    expect(reviewActivationRows({ closed: true, candidateActive: true, activeRevision: 2 })[1].value).toBe("Active as revision 2.");
  });
});

describe("evidence preview failure reasons", () => {
  it("names a distinct reason for each way the page cannot be drawn", () => {
    expect(previewFailureFor({ signedIn: false })).toBe("signed_out");
    expect(previewFailureFor({ signedIn: true, threw: true })).toBe("request_failed");
    expect(previewFailureFor({ signedIn: true, status: 404, contentType: "application/json" })).toBe("source_refused");
    expect(previewFailureFor({ signedIn: true, status: 200, contentType: "text/html" })).toBe("not_a_pdf");
    expect(previewFailureFor({ signedIn: true, status: 200, contentType: null })).toBe("not_a_pdf");
    expect(new Set(Object.values(PREVIEW_FAILURE_COPY)).size).toBe(4);
  });
});
