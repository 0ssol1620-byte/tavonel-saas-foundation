import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import DemoPage, { metadata } from "./page";

describe("/demo public route contract", () => {
  it("publishes a self-canonical, indexable product demo", () => {
    expect(metadata.alternates?.canonical).toBe("/demo");
    expect(metadata.robots).not.toMatchObject({ index: false });
  });

  it("renders the complete synthetic source-to-signed-export path without JavaScript", () => {
    const html = renderToStaticMarkup(<DemoPage />);
    expect(html).toContain("PUBLIC SAMPLE · SYNTHETIC DATA");
    for (const label of ["Source", "Change", "Compile and review", "Activation", "Answer and evidence", "Signed export"]) {
      expect(html).toContain(label);
    }
    expect(html).toContain("candidatePromotion=false");
    expect(html).toContain("Ed25519 signature verified");
    expect(html).toContain("Open the source page");
    expect(html).toContain("Download the offline verifier");
  });

  it("links every step from the rail, marks the review gate and draws the cited page", () => {
    const html = renderToStaticMarkup(<DemoPage />);
    const ids = [...html.matchAll(/href="#(step-[a-z]+)"/g)].map((match) => match[1]);
    expect(ids).toHaveLength(6);
    for (const id of ids) expect(html).toContain(`id="${id}"`);
    expect(html).toContain("Person approves");
    expect(html).toContain("Evidence region on page 1");
  });
});
