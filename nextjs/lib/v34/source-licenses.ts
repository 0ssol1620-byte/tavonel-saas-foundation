/*
  Per-source licence and attribution for everything the marketing routes draw from, and the
  allowlist a source raster must be on to render.

  Two kinds of row, told apart by `use`:
    "raster"    a committed image rendered from the source (public/explore-sample/pages). Its licence
                MUST be on LICENSE_ALLOWLIST; lib/v34/source-licenses.test.ts walks the real
                pages.manifest.json and fails the build (prebuild runs the whole suite) when a raster's
                source has no row or its row is not allowlisted.
    "reference" a source the public corpus names but nothing rasterises. It still needs a licence and
                an attribution; "unreviewed" is an honest value there and is not allowlisted, so the
                day someone rasterises it the build stops until a person reviews the terms.

  `kind` carries the public-source / customer distinction. NIST, NASA and Apple documents are public
  data sources and say so; a "customer" row has no place on the marketing manifest and the test
  rejects one. Licence ids are the terms the publisher states, recorded for attribution: this file is
  not legal advice and does not turn a source into something TAVONEL certifies.

  No imports beyond a type, so a Node type-stripping run can load it.
*/
import type { AssetClass } from "./route-provenance";

export type SourceKind = "public-source" | "synthetic-fixture" | "customer";

export type SourceLicense = {
  /** The corpus source id, or the committed file name for a raster's source. */
  readonly id: string;
  readonly kind: SourceKind;
  readonly use: "raster" | "reference";
  /** The class a visual made from this source carries. */
  readonly assetClass: AssetClass;
  readonly license: string;
  readonly attribution: string;
  /** Rasters under public/v34 or public/evidence (lib/v34/visual-assets.ts) made from this source, as repo-relative paths. */
  readonly rasters?: readonly string[];
};

/** Licences a source raster may carry. "unreviewed" is deliberately absent. */
export const LICENSE_ALLOWLIST: readonly string[] = Object.freeze(["sec-edgar-public-filing", "repository-original"]);

const pub = (id: string, license: string, attribution: string, use: SourceLicense["use"] = "reference"): SourceLicense =>
  ({ id, kind: "public-source", use, assetClass: "source-evidence", license, attribution });

const SEC = "sec-edgar-public-filing";
const GOV = "us-gov-public-domain";
const NASA = "nasa-content-guidelines";
const apple = (file: string, what: string) => pub(file, SEC, `Apple Inc. ${what}, a public SEC filing; page renders are reproduced as a public data source.`, "raster");

export const SOURCE_LICENSES: readonly SourceLicense[] = Object.freeze([
  // Rasters: the committed source PDFs the public proof pages are rendered from.
  apple("apple-2025-form-10-k.pdf", "2025 Form 10-K"),
  apple("apple-2026-proxy-def14a-reference.pdf", "2026 Proxy Statement"),
  apple("apple-2026-q1-10-q-reference.pdf", "fiscal 2026 Q1 Form 10-Q"),
  apple("apple-2026-q2-10-q-reference.pdf", "fiscal 2026 Q2 Form 10-Q"),
  apple("apple-2026-q3-10-q-reference.pdf", "fiscal 2026 Q3 Form 10-Q"),
  // The synthetic fixture behind components/sample-world-frame.tsx: ours, and labelled synthetic.
  ...["fp-200-change-notice-CN-2026-03.pdf", "fp-200-maintenance-manual-revB.pdf", "fp-200-maintenance-manual-revC.pdf", "fp-200-service-log-2026.pdf"].map((id): SourceLicense =>
    ({ id, kind: "synthetic-fixture", use: "reference", assetClass: "synthetic-sample", license: "repository-original", attribution: "Written for this repository about a fictional appliance; no customer material." })),
  // The three persona samples (lib/v34/persona-samples.ts): ours, invented, and labelled synthetic on every page.
  { id: "northvale-q3-2026-10q-excerpt", kind: "synthetic-fixture", use: "raster", assetClass: "synthetic-sample", license: "repository-original", attribution: "Written for this repository: a fictional listed company's quarterly filing excerpt; invented company, people and figures, labelled synthetic on every page. No customer material.", rasters: ["public/evidence/northvale-q3-2026-10q-excerpt-p001-7525229122.webp", "public/evidence/northvale-q3-2026-10q-excerpt-p001-operating-income-1b02d131d0.webp", "public/evidence/northvale-q3-2026-10q-excerpt-p002-032dfa83ab.webp", "public/evidence/northvale-q3-2026-10q-excerpt-p002-credit-facility-b90f684e21.webp", "public/evidence/northvale-q3-2026-10q-excerpt-p002-customer-concentration-25303aca42.webp", "public/evidence/northvale-q3-2026-10q-excerpt-p002-revenue-growth-b551678fb5.webp"] },
  { id: "harbor-lane-suite-4b-lease-abstract", kind: "synthetic-fixture", use: "raster", assetClass: "synthetic-sample", license: "repository-original", attribution: "Written for this repository: a fictional office lease abstract; invented company, people and figures, labelled synthetic on every page. No customer material.", rasters: ["public/evidence/harbor-lane-suite-4b-lease-abstract-p001-102c4b6da0.webp", "public/evidence/harbor-lane-suite-4b-lease-abstract-p001-base-rent-11a5b4ed3e.webp", "public/evidence/harbor-lane-suite-4b-lease-abstract-p001-deposit-cfc904cc28.webp", "public/evidence/harbor-lane-suite-4b-lease-abstract-p002-4a97fe9487.webp", "public/evidence/harbor-lane-suite-4b-lease-abstract-p002-early-termination-121bfb05b3.webp", "public/evidence/harbor-lane-suite-4b-lease-abstract-p002-renewal-a5a7aef71a.webp"] },
  { id: "moreno-household-notes-2026-q4", kind: "synthetic-fixture", use: "raster", assetClass: "synthetic-sample", license: "repository-original", attribution: "Written for this repository: fictional household notes; invented company, people and figures, labelled synthetic on every page. No customer material.", rasters: ["public/evidence/moreno-household-notes-2026-q4-p001-d68e924ac0.webp", "public/evidence/moreno-household-notes-2026-q4-p001-deposit-due-29fd9b6427.webp", "public/evidence/moreno-household-notes-2026-q4-p001-water-heater-b9b4eec8c3.webp", "public/evidence/moreno-household-notes-2026-q4-p002-143f2711ff.webp", "public/evidence/moreno-household-notes-2026-q4-p002-insurance-b72db6a9a7.webp", "public/evidence/moreno-household-notes-2026-q4-p002-passport-e85544b06c.webp"] },
  // The 31 sources of the public reference corpus (lib/v34/public-corpus.ts), by corpus id.
  pub("nist", GOV, "NIST, SP 800-53 Rev. 5 release announcement (csrc.nist.gov)."),
  pub("nistpub", GOV, "NIST, SP 800-53 publication revision notes (csrc.nist.gov)."),
  pub("nista", GOV, "NIST, SP 800-53A assessment procedures (csrc.nist.gov)."),
  pub("nistb", GOV, "NIST, SP 800-53B control baselines (csrc.nist.gov)."),
  pub("oscal-high", GOV, "NIST OSCAL content, HIGH baseline profile (github.com/usnistgov/oscal-content)."),
  pub("oscal-low", GOV, "NIST OSCAL content, LOW baseline profile (github.com/usnistgov/oscal-content)."),
  pub("oscal-moderate", GOV, "NIST OSCAL content, MODERATE baseline profile (github.com/usnistgov/oscal-content)."),
  pub("oscal-privacy", GOV, "NIST OSCAL content, PRIVACY baseline profile (github.com/usnistgov/oscal-content)."),
  pub("nasa", NASA, "NASA, TRAPPIST-1 system overview (science.nasa.gov)."),
  pub("webb", NASA, "NASA, Webb and TRAPPIST-1 science explainer (science.nasa.gov)."),
  pub("kepler", NASA, "NASA, Kepler/K2 mission history (science.nasa.gov)."),
  pub("artemis", NASA, "NASA, Artemis mission references (nasa.gov)."),
  pub("pds", NASA, "NASA Planetary Data System archive (pds.nasa.gov)."),
  pub("sec25", SEC, "Apple Inc. 2025 Form 10-K, SEC EDGAR."),
  pub("sec26", SEC, "Apple Inc. 2026 Form 10-K, SEC EDGAR."),
  pub("secproxy", SEC, "Apple Inc. 2026 Proxy Statement, SEC EDGAR."),
  pub("edgar", SEC, "SEC EDGAR company filings and disclosures (sec.gov)."),
  pub("bea", GOV, "U.S. Bureau of Economic Analysis data (bea.gov)."),
  pub("bls", GOV, "U.S. Bureau of Labor Statistics data (bls.gov)."),
  pub("fhfa", GOV, "Federal Housing Finance Agency House Price Index (fhfa.gov)."),
  pub("census", GOV, "U.S. Census Bureau housing data (census.gov)."),
  pub("eia", GOV, "U.S. Energy Information Administration open data (eia.gov)."),
  pub("usda", GOV, "USDA National Agricultural Statistics Service (nass.usda.gov)."),
  pub("usgs", GOV, "USGS National Minerals Information Center (usgs.gov)."),
  pub("noaa", GOV, "NOAA National Centers for Environmental Information (ncei.noaa.gov)."),
  pub("rfc", "ietf-trust-legal-provisions", "RFC Editor, Internet standards (rfc-editor.org), under the IETF Trust Legal Provisions."),
  pub("euai", "eur-lex-reuse", "Regulation (EU) 2024/1689, EUR-Lex (eur-lex.europa.eu)."),
  pub("bitcoin", "mit", "Bitcoin Core source repository (github.com/bitcoin/bitcoin); the code licence is not a licence for exchange data."),
  pub("literature", "public-domain-us-verify-local", "Jane Austen, Pride and Prejudice, Project Gutenberg eBook 1342; public domain in the US, verify local rights."),
  pub("gutenberg", "public-domain-us-verify-local", "Project Gutenberg book catalog (gutenberg.org); verify the work and jurisdiction."),
  pub("ethereum", "unreviewed", "Ethereum developer documentation (ethereum.org); terms not yet reviewed, so nothing from it may be rasterised."),
]);

/** Brand assets that may render as a `brand-asset` surface. Logos, icons and films not named here do not render. */
export const BRAND_ASSET_ALLOWLIST = Object.freeze(["/brand/blueprint-v34.svg", "/brand/blueprint-v34-192.png", "/brand/blueprint-v34-512.png", "/icon.svg"] as const);
export type BrandAssetId = (typeof BRAND_ASSET_ALLOWLIST)[number];

/** What is wrong with a manifest: a row with no licence or attribution, a customer row, or a raster whose licence is off the allowlist. */
export function licenseProblems(rows: readonly SourceLicense[], allowlist: readonly string[] = LICENSE_ALLOWLIST): string[] {
  const problems: string[] = [];
  for (const r of rows) {
    if (!r.license.trim()) problems.push(`${r.id}: no license`);
    if (!r.attribution.trim()) problems.push(`${r.id}: no attribution`);
    if (r.kind === "customer") problems.push(`${r.id}: a customer source does not belong on the marketing manifest`);
    if (r.use === "raster" && !allowlist.includes(r.license)) problems.push(`${r.id}: raster license "${r.license}" is not allowlisted`);
  }
  return problems;
}
