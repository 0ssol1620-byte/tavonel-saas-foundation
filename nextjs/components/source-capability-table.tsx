"use client";

import { useState } from "react";
import { trackFunnel } from "@/lib/funnel-events";
import {
  CAPABILITY_TIER_LABEL,
  CAPABILITY_TIER_TOKEN,
  type PublicCapabilityRow,
} from "../../shared/capabilityManifest";
import { capabilityStatuses, type CapabilityStatus, type SourceFamily } from "../../shared/uskcEnums";

/*
  The support matrix, printed from the manifest's public projection.

  Six tiers, four colours. `tavonel.css` has exactly four status tokens and this page does not
  get a fifth: a new hue would have to mean something, and the thing it would mean is already
  said by the tier name printed inside the chip. The rule the four encode is what the deployment
  owes the reader, not how good the format is --

    --verified    a qualification receipt exists                 VERIFIED_NATIVE, VERIFIED_HYBRID
    --unresolved  it reads, and no one has qualified how well    BEST_EFFORT, METADATA_ONLY
    --changed     a person has to decide before it proceeds      REVIEW_REQUIRED
    --reused      inert; nothing is compiled                     UNSUPPORTED

  BA-060 / BA-062 / BA-064 changed three things about how it prints.

  It takes `PublicCapabilityRow[]`, not the manifest. The internal fields -- the reader plan's
  component ids and revisions, the per-format receipt state, the default status -- were crossing
  to the client in the RSC payload of a page that rendered none of them, and the projection also
  resolves every label on the server, so what a visitor downloads carries no manifest identifier
  at all. This component prints strings and picks one of four colours; it holds no vocabulary.

  Each row shows one status. Two badges per row printed the tier enum and then a claim-state word
  for the same fact, which on the archive row said "not read" twice in two vocabularies.

  And the limitations shared by every accepted format are hoisted into one sentence above the
  table, so a row carries only what is true of *it*. That column used to print the same six
  negations twelve times, which on a phone was the greater part of an 8,101px page.
*/
const TIER_MEANING: Record<CapabilityStatus, string> = {
  VERIFIED_NATIVE: "Read by a native reader for the format, with a qualification receipt behind it.",
  VERIFIED_HYBRID: "Read natively and cross-checked against a render or OCR pass, with a qualification receipt behind it.",
  BEST_EFFORT: "Extracted by a general-purpose path. Useful, and not a guarantee that every structure in the source survived.",
  METADATA_ONLY: "Handled at the type, metadata or container level only. No content is read.",
  REVIEW_REQUIRED: "Encrypted, damaged or proprietary in a way that needs a person before anything is compiled.",
  UNSUPPORTED: "Refused. Nothing about the source is compiled.",
};

function Written({ values }: { values: readonly string[] }) {
  if (values.length === 0) return <span className="src-none">nothing beyond the shared read</span>;
  return (
    <ul className="src-tokens">
      {values.map((value) => <li key={value}>{value}</li>)}
    </ul>
  );
}

function Row({ row }: { row: PublicCapabilityRow }) {
  return (
    <tr>
      <th scope="row" data-label="Source">
        <b>{row.extensions.map((extension) => `.${extension}`).join(" ")}</b>
        <i>{row.mime}</i>
      </th>
      <td data-label="Support tier">
        <span className="src-tier" data-token={row.tierToken}>{row.tier}</span>
      </td>
      <td data-label="What is preserved"><Written values={row.preserved} /></td>
      <td data-label="Specific to this format"><Written values={row.specific} /></td>
    </tr>
  );
}

/*
  Most common first, and a way to get to one family without reading past the others (§14.3).

  The manifest's own order is the order the formats were added to the intake whitelist, which is
  a fact about this repository's history and not about what a visitor came to look up. A buyer
  asking "can it read my files" is holding a PDF or a scan far more often than an ODS, so the
  families are ordered by how often they are the reason someone opened this page, and the
  ordering is stated here rather than by reordering the manifest -- that file is the server's
  whitelist and its order has no business being a presentation decision.

  A family absent from the manifest simply never renders a button; the list is derived, so
  adding a format to the manifest adds its family here without a second edit.
*/
const FAMILY_ORDER: readonly SourceFamily[] = ["document", "image", "spreadsheet", "presentation", "structured_data", "archive"];

const FAMILY_LABEL: Partial<Record<SourceFamily, string>> = {
  document: "Documents and PDFs",
  image: "Scans and images",
  spreadsheet: "Spreadsheets",
  presentation: "Presentations",
  structured_data: "Structured data",
  archive: "Archives",
};

function familyRank(family: SourceFamily) {
  const at = FAMILY_ORDER.indexOf(family);
  return at === -1 ? FAMILY_ORDER.length : at;
}

export default function SourceCapabilityTable({ rows: all }: { rows: readonly PublicCapabilityRow[] }) {
  const [family, setFamily] = useState<SourceFamily | "all">("all");
  const ordered = [...all].sort((a, b) => familyRank(a.sourceFamily) - familyRank(b.sourceFamily));
  const families = FAMILY_ORDER.filter((name) => ordered.some((entry) => entry.sourceFamily === name));
  const rows = family === "all" ? ordered : ordered.filter((entry) => entry.sourceFamily === family);

  const choose = (next: SourceFamily | "all") => {
    setFamily(next);
    // The family name is one of the frozen enum values, not anything the visitor typed.
    trackFunnel("source_category_viewed", { family: next });
  };

  return (
    <>
      {/*
        The quick navigator is a filter, not a set of anchors.

        Anchors down a twelve-row table move the viewport and leave the reader to work out
        which rows belong to the heading they landed on. Filtering answers the question the
        page is actually asked -- "is my kind of file in here" -- and leaves the row count
        visible so a reader can see that filtering removed something rather than that the page
        broke. It is sticky because on a phone the table is taller than the screen and the
        control that narrows it must not scroll away above it.
      */}
      <div className="src-filter" role="group" aria-label="Filter by source type">
        <button type="button" data-on={family === "all" ? 1 : 0} onClick={() => choose("all")} aria-pressed={family === "all"}>
          All formats <i>{ordered.length}</i>
        </button>
        {families.map((name) => (
          <button
            key={name}
            type="button"
            data-on={family === name ? 1 : 0}
            aria-pressed={family === name}
            onClick={() => choose(name)}
          >
            {FAMILY_LABEL[name] ?? name}{" "}
            <i>{ordered.filter((entry) => entry.sourceFamily === name).length}</i>
          </button>
        ))}
      </div>

      <div className="src-scroll">
        <table className="src-matrix">
          {/*
            BA-057. The caption used to print `shared/qualifiedDocumentInputs.ts@4c18e86` and a
            second source path, on a primary-navigation page. The provenance a reader needs is
            that the table is not a second list -- not which file and which commit it is.
          */}
          <caption>This table is generated from the same list the upload route enforces.</caption>
          <thead>
            <tr>
              <th scope="col">Source</th>
              <th scope="col">Support tier</th>
              <th scope="col">What is preserved</th>
              <th scope="col">Specific to this format</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => <Row key={row.mime} row={row} />)}
          </tbody>
        </table>
      </div>

      {/*
        The tier legend is a technical detail, so it starts closed (§14.3).

        Six definitions of six frozen status words is the right thing to have on the page and
        the wrong thing to put between a reader and the table: it was two screens of vocabulary
        immediately below the rows the vocabulary describes. The chip in each row still prints
        the tier name, so nothing is hidden -- what folds is the paragraph explaining it, for
        the reader who wants it.
      */}
      {/*
        G2-036. Six tiers are defined and two are occupied.

        The two "Verified" tiers are the ones a buyer is actually reading for, and they described
        capability no format in this deployment has -- with nothing on the page saying so, so the
        legend read as a menu rather than as a scale. The page already explains how a tier is
        earned ("a native reader exists and a qualification run produces a receipt"); what it did
        not say is that nothing has earned one yet.

        Occupancy is counted from the rows being rendered rather than declared, so a format that
        reaches a tier removes its own notice.
      */}
      <details className="status-fold">
        <summary>What each support tier means</summary>
        <dl className="src-legend">
          {capabilityStatuses.map((status) => {
            const held = all.filter((entry) => entry.tier === CAPABILITY_TIER_LABEL[status]).length;
            return (
              <div key={status}>
                <dt>
                  <span className="src-tier" data-token={CAPABILITY_TIER_TOKEN[status]}>
                    {CAPABILITY_TIER_LABEL[status]}
                  </span>
                </dt>
                <dd>
                  {TIER_MEANING[status]}{" "}
                  {held === 0
                    ? <b>No format has reached this tier yet.</b>
                    : <i>{held === 1 ? "One format" : `${held} formats`} here today.</i>}
                </dd>
              </div>
            );
          })}
        </dl>
      </details>
    </>
  );
}
