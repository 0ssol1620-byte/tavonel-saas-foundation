import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import SourceSupersededBanner, { askSupersession, readSupersession } from "@/components/workspace/source-superseded-banner";
import type { SupersessionNotice } from "./source-replacement";

const OLD = `collection-${"a".repeat(32)}`;
const NEW = `collection-${"b".repeat(32)}`;
const DIGEST = `sha256:${"c".repeat(64)}`;
const superseded: SupersessionNotice = {
  supersededBy: { collectionId: NEW, manifestDigest: DIGEST },
  freshnessWarning: { code: "SOURCE_SUPERSEDED", message: "Old." },
};
const uploaded: SupersessionNotice = { freshnessWarning: { code: "NEWER_SOURCE_VERSION_UPLOADED", message: "Newer." } };
const draw = (notice: SupersessionNotice | null, surface: "world" | "ask" = "world", locale: "en" | "ko" = "en") =>
  renderToStaticMarkup(createElement(SourceSupersededBanner, { notice, surface, locale }));

describe("source superseded banner", () => {
  it("names the replacement and links to the newer World on the same screen", () => {
    for (const surface of ["world", "ask"] as const) {
      const html = draw(superseded, surface);
      expect(html).toContain('role="alert"');
      expect(html).toContain("older version of a file");
      expect(html).toContain(`href="/workspace/${surface}?collection=${NEW}&amp;manifest=${encodeURIComponent(DIGEST)}"`);
      expect(html).toContain("b".repeat(12));
    }
  });

  it("points at Sources when no newer World can be opened", () => {
    const html = draw(uploaded);
    expect(html).toContain("newer version of a source file has been uploaded");
    expect(html).toContain('href="/workspace/sources"');
    expect(html).not.toContain("collection=");
  });

  it("speaks Korean on a Korean page", () => {
    expect(draw(superseded, "ask", "ko")).toContain("최신 World 열기");
  });

  it("draws nothing for a current World", () => {
    expect(draw(null)).toBe("");
    expect(readSupersession({ code: "OK", model: {} })).toBeNull();
    expect(readSupersession(null)).toBeNull();
    expect(readSupersession({ freshnessWarning: { code: "SOMETHING_ELSE" } })).toBeNull();
  });

  it("drops a successor it cannot link to", () => {
    const read = readSupersession({ ...superseded, supersededBy: { collectionId: "x&y", manifestDigest: DIGEST } });
    expect(read).not.toHaveProperty("supersededBy");
    expect(draw(read)).toContain('href="/workspace/sources"');
  });

  it("on Ask, uses the answer first and the World read only for the active revision", () => {
    const read = { collectionId: OLD, manifestDigest: DIGEST, notice: uploaded };
    const active = { collectionId: OLD, manifestDigest: DIGEST };
    expect(askSupersession(null, read, active)).toBe(uploaded);
    expect(askSupersession({ status: "grounded", ...superseded }, read, active)).toEqual(superseded);
    expect(askSupersession({ status: "grounded" }, read, active)).toBeNull();
    expect(askSupersession(null, read, { collectionId: OLD, manifestDigest: `sha256:${"d".repeat(64)}` })).toBeNull();
    expect(askSupersession(null, read, { collectionId: NEW, manifestDigest: DIGEST })).toBeNull();
    expect(askSupersession(superseded, read, { collectionId: OLD, manifestDigest: undefined })).toBeNull();
  });

  it("is mounted on both screens of the workspace page", () => {
    const page = readFileSync(new URL("../app/workspace/page.tsx", import.meta.url), "utf8");
    expect(page).toContain('<SourceSupersededBanner surface="world"');
    expect(page).toContain('<SourceSupersededBanner surface="ask"');
    expect(page).toContain("notice: readSupersession(body)");
  });
});
