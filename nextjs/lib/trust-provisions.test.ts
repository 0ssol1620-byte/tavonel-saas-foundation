import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import SampleWorldFrame, { SAMPLE_FRAME_LABEL } from "../components/sample-world-frame";
import TrustProvisions from "../components/trust-provisions";
import {
  TRUST_PROVISIONS,
  TRUST_PROVISION_STATES,
  TRUST_PROVISION_STATE_LABEL,
  TRUST_PROVISION_STATE_TOKEN,
  trustProvisionCounts,
  trustProvisionsByState,
} from "../content/trust/provisions";
import { signedProductDemo } from "./signed-product-demo";
import { readTavonelSheets } from "./tavonel-sheets";

/*
  Gaps #6 and #15 of the 2026-09-22 competitor visual audit.

  Three surfaces, one content module, and the two claims the table is forbidden to make. The
  audit's instruction is exact about the second: no badge and no logo for a certification that is
  not held. That is not a copy rule -- a reviewer skimming a trust page reads the shapes before
  the words, and a row of assurance-looking marks is a claim whether or not any sentence makes
  it. So the check is structural: the rendered table may contain no image of any kind.

  The first claim is subtler. A table of provisions is useful only if the absences are in it, and
  the way a page loses them is not by deleting a row -- it is by moving one to "Roadmap" because
  "Not provided" reads badly next to a price. `roadmap` is therefore allowed exactly where the
  site already publishes a named intention, and the assurance row in particular is pinned.
*/

const root = resolve(import.meta.dirname, "..");
const read = (path: string) => readFileSync(resolve(root, path), "utf8");
const provisionsModule = read("content/trust/provisions.ts");

/** The rendered text, with class names and data attributes out of the way. */
const text = (html: string) => html.replace(/<[^>]*>/g, " ");

const html = renderToStaticMarkup(createElement(TrustProvisions, {}));

describe("the Provided / Roadmap / Not provided table", () => {
  it("renders every row from the one content module, in its three states", () => {
    expect(TRUST_PROVISIONS.length).toBeGreaterThan(0);
    for (const row of TRUST_PROVISIONS) {
      expect(html, `${row.id} is not rendered`).toContain(`data-provision-id="${row.id}"`);
      expect(text(html)).toContain(row.subject);
    }
    const counts = trustProvisionCounts();
    for (const state of TRUST_PROVISION_STATES) {
      expect(counts[state], `no row is in the "${state}" state`).toBeGreaterThan(0);
    }
    expect(counts.provided + counts.roadmap + counts.not_provided).toBe(TRUST_PROVISIONS.length);
  });

  it("prints each state as a word, not only as a colour", () => {
    // A chip carrying only a hue is unreadable in monochrome, on a screenshot, and to anyone
    // who does not already know the legend -- which on a procurement page is everyone.
    for (const state of TRUST_PROVISION_STATES) {
      expect(text(html)).toContain(TRUST_PROVISION_STATE_LABEL[state]);
      expect(html).toContain(`data-token="${TRUST_PROVISION_STATE_TOKEN[state]}"`);
    }
    expect(new Set(Object.values(TRUST_PROVISION_STATE_LABEL)).size).toBe(TRUST_PROVISION_STATES.length);
  });

  /*
    The rule the audit states in one line: no badge, no logo for anything not held.

    Checked as "no image at all" rather than as a list of certification names, because the list
    is the part that goes stale. A trust table that needs a picture to make its point is a trust
    table making a point it cannot support in words.
  */
  it("carries no badge, logo or image of any kind", () => {
    for (const marker of ["<img", "<svg", "background-image", "<picture", "url("]) {
      expect(html, `the provisions table renders ${marker}`).not.toContain(marker);
    }
  });

  /*
    2026-09-30. The current processing agreement is the addendum an owner accepts. The 2026-09-23
    draft is cited only under a label that says it is an archived template, and the one row about
    a signed DPA says none exists until both parties execute one.
  */
  it("cites the accepted addendum as current and the old draft only as an archived template", () => {
    const addendum = TRUST_PROVISIONS.find((row) => row.id === "processing_addendum");
    expect(addendum?.state).toBe("provided");
    expect(addendum?.source.href).toBe("/policy/TAVONEL_PROCESSING_ADDENDUM_2026-09-30.md");
    for (const row of TRUST_PROVISIONS.filter((candidate) => candidate.source.href.includes("TAVONEL_DPA_v2"))) {
      expect(row.source.label, `${row.id} cites the old draft without saying it is archived`).toContain("archived");
    }
    const signed = TRUST_PROVISIONS.find((row) => row.id === "dpa")!;
    expect(signed.line).toContain("No signed bilateral agreement exists until both parties execute one");
    expect(provisionsModule).not.toContain("the draft agreement");
    const deletion = TRUST_PROVISIONS.find((row) => row.id === "deletion")!;
    expect(deletion.line).toContain("not a guaranteed completion deadline");
  });

  it("states the assurance report as absent", () => {
    const assurance = TRUST_PROVISIONS.find((row) => row.id === "third_party_assurance");
    expect(assurance?.state).toBe("not_provided");
    /*
      The one sentence a buyer asks for first, and the one a page is most tempted to soften.

      The 2026-09-22 copy cleanup dropped the "stated plainly, because a buyer will ask" preamble
      and collapsed three negatives into one. All four facts it carried are still asserted here,
      individually: the three absent reports, the audit right being a right to inspect rather than
      a report that exists, and -- since the release-contract change of 2026-11-27, when the
      external penetration test was not scheduled -- the automated checks that do run, with no
      promise of a future test.
    */
    expect(assurance?.line).toContain("No SOC 2 report");
    expect(assurance?.line).toContain("ISO 27001 certificate");
    expect(assurance?.line).toContain("independent penetration-test report");
    expect(assurance?.line).toContain("Our automated checks include CodeQL static analysis, database tenant-isolation tests and a malware-scanner check against a pinned ClamAV image.");
    expect(assurance?.line).not.toMatch(/\bplanned\b|after the first paying customer/);
    expect(assurance?.line).toContain("audit right is a real right to inspect controls");
  });

  /*
    /trust, /security and /enterprise share these rows, so a vendor real name here reaches marketing
    surfaces. The row names the OCR provider by role; /subprocessors keeps the vendor name and the
    inline /v1/ocr + Zero Data Retention statement this row summarizes. Since 2026-12-21 the worker
    never calls /v1/files (PR #555), so no page may still describe a /v1/files upload or delete.
  */
  it("keeps the OCR vendor unnamed in the shared residency row", () => {
    const row = TRUST_PROVISIONS.find((candidate) => candidate.id === "data_residency")!;
    expect(row.line).not.toMatch(/\bMistral(?:\s+OCR|\s+AI)?\b|미스트랄/i);
    expect(row.line).toContain("external OCR API");
    expect(row.line).toContain("Zero Data Retention is active for our account");
    expect(row.line).toContain("inside the OCR request itself instead of being uploaded as a file first");
    expect(row.line).not.toContain("/v1/files");
    expect(row.line).not.toMatch(/excluded from/);
    expect(row.state).toBe("not_provided");
    expect(row.source.href).toBe("/subprocessors");
    const inline = "Zero Data Retention is active on TAVONEL&apos;s Mistral account. The worker sends the sanitized PDF inside the OCR request itself, as a Base64 document to Mistral&apos;s /v1/ocr endpoint, and never uploads it to Mistral&apos;s /v1/files endpoint";
    for (const page of ["app/subprocessors/page.tsx", "app/privacy/page.tsx"]) {
      const copy = read(page);
      expect(copy, page).toContain(inline);
      expect(copy, page).not.toContain("calls Mistral&apos;s delete API");
      expect(copy, page).not.toContain("does not carry ZDR assurance");
    }
  });

  it("keeps the recovery objectives and the residency guarantee out of the provided column", () => {
    for (const id of ["recovery_objectives", "data_residency", "uptime_sla", "retention_period", "customer_managed_keys", "roles_sso_seats", "self_hosting"]) {
      const row = TRUST_PROVISIONS.find((candidate) => candidate.id === id);
      expect(row, `${id} is no longer in the table`).toBeDefined();
      expect(row!.state, `${id} moved out of "not provided"`).toBe("not_provided");
    }
    // The signed agreement is the one thing genuinely in progress, and the only roadmap row.
    expect(TRUST_PROVISIONS.filter((row) => row.state === "roadmap").map((row) => row.id)).toEqual(["dpa"]);
  });

  it("points every row at the page that maintains its wording", () => {
    for (const row of TRUST_PROVISIONS) {
      expect(row.source.href, `${row.id} has no source link`).toMatch(/^\/[\w./#-]*$/);
      expect(html).toContain(`>${row.source.label}</a>`);
    }
    // Ids are the test's handle on a row and the page's `data-provision-id`; a duplicate would
    // silently make one of the two rows unaddressable.
    expect(new Set(TRUST_PROVISIONS.map((row) => row.id)).size).toBe(TRUST_PROVISIONS.length);
  });

  it("groups the absences after what is in place", () => {
    const order = trustProvisionsByState().map(([state]) => state);
    expect(order).toEqual(["provided", "roadmap", "not_provided"]);
    const rendered = [...html.matchAll(/data-state-group="(\w+)"/g)].map((match) => match[1]);
    expect(rendered).toEqual(["provided", "roadmap", "not_provided"]);
  });

  /*
    The same rule `lib/public-copy-purge.test.ts` holds over the shared disclosure module, for
    the same reason: this is customer copy that lives outside `components/`, so the walk that
    checks /trust, /security and /enterprise cannot see it.
  */
  it("keeps defensive phrasing out of the content module", () => {
    const source = provisionsModule
      .replace(/\/\*[\s\S]*?\*\//g, " ")
      .replace(/^[ \t]*\/\/.*$/gm, " ")
      .toLowerCase();
    for (const phrase of ["no certification", "not a certification", "coming soon", "when qualified", "not supported"]) {
      expect(source, `the provisions carry "${phrase}"`).not.toContain(phrase);
    }
  });
});

describe("the three surfaces render the same rows", () => {
  it.each([
    ["trust", "app/trust/page.tsx"],
  ])("/%s renders the shared table rather than its own copy of it", (_route, file) => {
    const page = read(file);
    expect(page).toContain(`from "@/components/trust-provisions"`);
    expect(page).toContain("<TrustProvisions");
  });

  // V34: /security and /enterprise render the same rows through one route-local layout that reads the one module.
  it.each([
    ["security", "components/v34/routes/security/security.tsx", `from "./provisions"`],
    ["enterprise", "components/v34/routes/enterprise/enterprise.tsx", `from "../security/provisions"`],
  ])("/%s renders the shared rows through the V34 provisions layout", (_route, file, from) => {
    const page = read(file);
    expect(page).toContain(from);
    expect(page).toContain("<Provisions />");
    expect(read("components/v34/routes/security/provisions.tsx")).toContain(`from "@/content/trust/provisions"`);
  });

  it("keeps the wording in one module, so a row cannot say two things", () => {
    // If a page ever types a provision's sentence out, the two go out of step the first time
    // one of them is edited. The module is the only file that contains them.
    const assurance = TRUST_PROVISIONS.find((row) => row.id === "third_party_assurance")!;
    for (const file of ["app/trust/page.tsx", "app/security/page.tsx", "app/enterprise/page.tsx",
      "components/v34/routes/security/security.tsx", "components/v34/routes/security/security-content.ts",
      "components/v34/routes/security/provisions.tsx",
      "components/v34/routes/enterprise/enterprise.tsx", "components/v34/routes/enterprise/enterprise-content.ts"]) {
      expect(read(file)).not.toContain(assurance.line);
    }
  });
});

/*
  Gap #15's other half: the sample is shown, and its label cannot be cropped off it.

  /enterprise carried the words "PUBLIC SAMPLE · SYNTHETIC DATA" above four cards describing a
  demonstration that was not on the page. What replaces it is the real compiled answer from
  `lib/signed-product-demo.ts` -- so the assertions here are that the rendered numbers are that
  module's, not a copy, and that the label sits inside the frame rather than above it.
*/
describe("the public sample frame on /enterprise", () => {
  const frame = renderToStaticMarkup(createElement(SampleWorldFrame, { demo: signedProductDemo }));

  it("renders the real answer, citation and activated revision", () => {
    const citation = signedProductDemo.answer.citation;
    expect(text(frame)).toContain(citation.excerpt);
    expect(frame).toContain(citation.evidenceId);
    expect(text(frame)).toContain(`page ${citation.pageNumber1}`);
    expect(text(frame)).toContain(signedProductDemo.answer.question);
  });

  it("keeps the synthetic-data label inside the frame", () => {
    expect(frame).toContain(SAMPLE_FRAME_LABEL);
    expect(SAMPLE_FRAME_LABEL).toContain("SYNTHETIC DATA");
    /*
      The label is inside `.sample-frame-art`, which is the bordered element. A caption above the
      border is what a crop, a screenshot or a slide paste loses first, and a synthetic sample
      travelling without its label is the failure this whole frame exists to prevent.
    */
    const art = frame.slice(frame.indexOf(`class="sample-frame-art"`));
    const label = art.indexOf(SAMPLE_FRAME_LABEL);
    expect(label).toBeGreaterThan(-1);
    expect(label).toBeLessThan(art.indexOf("sample-frame-grid"));
  });

  it("draws one evidence region and never a table grid", () => {
    // The capability manifest says `no_table_or_formula_extraction`, so nothing here may render
    // a cell structure -- §7.2 of the audit, and M01's failure in visual form.
    expect(frame).not.toContain("<table");
    expect(frame).not.toContain("<td");
    expect([...frame.matchAll(/sample-frame-region/g)]).toHaveLength(1);
  });

  it("draws the region at the coordinates the citation carries", () => {
    const bbox = signedProductDemo.answer.citation.bbox1000;
    expect(bbox, "the sample citation lost its region").not.toBeNull();
    // Never invent a bbox to satisfy a layout: the rectangle is the compile request's own
    // thousandths, converted to percent, or it is not drawn at all.
    expect(frame).toContain(`left:${bbox![0] / 10}%`);
    expect(frame).toContain(`top:${bbox![1] / 10}%`);
  });

  it("shows a repository fixture, never customer material", () => {
    const cited = signedProductDemo.fixture.sources.find(
      (source) => source.documentId === signedProductDemo.answer.citation.sourceId,
    );
    expect(cited?.href).toMatch(/^\/explore-sample\/fp-200-/);
    // V34: /enterprise renders the route's SampleFrame over the same fixture (held to the frame facts in routes-enterprise).
    expect(read("components/v34/routes/enterprise/enterprise.tsx")).toContain("<SampleFrame demo={signedProductDemo}");
  });
});

/*
  The 360px frame rule.

  A wide table on a phone has two failure modes and only one of them is visible in a screenshot:
  it pushes the whole page sideways, or it is clipped and the reader never learns there were
  three columns. `.table-scroll` is the wrapper that fixes both, and `display: block` on the
  table itself is the fix that breaks it -- a table laid out as a block stops being announced as
  rows and columns at all. So the geometry is asserted as three separate facts about the CSS and
  the markup rather than by measuring a rendered width, which needs a browser and a build.
*/
describe("the new tables sit in a horizontal-scroll frame at 360px", () => {
  const css = readTavonelSheets();

  it("wraps the provisions table in the scroll frame, not the table itself", () => {
    const wrapper = html.indexOf(`class="table-scroll"`);
    expect(wrapper).toBeGreaterThan(-1);
    expect(wrapper).toBeLessThan(html.indexOf("<table"));
    expect(html).toContain("docs-table trust-provisions");
  });

  it("labels every cell, which is what makes a row stack instead of scroll", () => {
    // `.docs-table:has(td[data-label])` stacks below 620px. A cell without `data-label` becomes
    // an unlabelled value in a list, which is the same as not publishing the column.
    const cells = [...html.matchAll(/<(?:td|th)\b([^>]*)>/g)].map((match) => match[1]);
    const body = cells.filter((attributes) => !attributes.includes('scope="col"'));
    expect(body.length).toBeGreaterThan(0);
    for (const attributes of body) {
      expect(attributes, `a provisions cell has no data-label: ${attributes}`).toContain("data-label=");
    }
  });

  it("keeps the scroll on the wrapper and the table semantics on the table", () => {
    expect(css).toMatch(/\.table-scroll\s*\{[^}]*overflow-x:\s*auto/);
    expect(css).toMatch(/\.docs-table\s*\{[^}]*max-width:\s*100%/);
    /* 2026-12-08: the phone-stacking block is one block across the whole cascade, and the base sheet
       now carries several surfaces' rules around it, so the window spans the block, not 400 characters. */
    expect(css).toMatch(/@media \(max-width: 620px\)[\s\S]{0,4000}\.docs-table:has\(td\[data-label\]\) \{ display: block; \}/);
  });

  it("stacks the sample frame's two columns rather than scrolling them", () => {
    // 148px of page proxy beside a column of prose is two unreadable columns at 360px.
    expect(css).toMatch(/@media \(max-width: 620px\)[\s\S]{0,4000}\.sample-frame-grid \{ grid-template-columns: minmax\(0, 1fr\)/);
  });
});

/* S55 mobile audit: the "Pricing" source link measured 37x44 at 390/412px. An inline anchor ignores
   min-width, so the rule must make it inline-block and floor it at 44px. */
describe("the provision source link keeps a 44px-wide touch target on a phone", () => {
  it("is inline-block with min-width: 44px", () => {
    const css = readFileSync(resolve(root, "app/tavonel-trust.css"), "utf8");
    const rule = /\.provision-source\s*\{([^}]*)\}/.exec(css);
    expect(rule).not.toBeNull();
    expect(rule![1]).toMatch(/display:\s*inline-block/);
    expect(rule![1]).toMatch(/min-width:\s*44px/);
  });
});
