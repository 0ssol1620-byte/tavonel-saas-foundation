import { createHash } from "node:crypto";
import { intersectRights } from "./world-release";
import { validateWorldPackage } from "./world-package/validate";
import { WORLD_PACKAGE_PATH } from "./world-package/types";
import type { PackageEntry, ValidateOptions, WorldPackageLicence, WorldPackageManifestV1 } from "./world-package/types";

/*
  WO-CATL-2: the registry of free, first-party catalog listings. Read-only, no table, no price.

  A listing exists only when five independent things agree, and each refusal has its own code:
    1. the World Package v1 validator (`validateWorldPackage`, run HERE on the package bytes, never a caller's verdict) passes
       for a `catalog` package signed by a TAVONEL key, with the content check run;
    2. the package carries a licence block and rights rows, every row `cleared` (`intersectRights`, lib/world-release.ts);
    3. a clearance row (founder decision D-7, written by the lead in the ledger) names this listing and exactly the
       source rows, snapshot digests and media types the package declares;
    4. every licence axis is stated: the dataset is cleared, and code, model weights and hosted-API terms are
       explicitly "not_applicable" (CLAUDE.md: four separate licences, clearing one clears none of the others);
    5. nothing in it is a PDF, any other uncleared format, or a price.
  No clearance row means no listing. This module never writes a clearance and never assumes one.
*/

/** The listing id contract the entitlement lane (CN-17) assumes: an opaque lowercase slug. */
export const CATALOG_LISTING_ID = /^[a-z][a-z0-9-]{2,62}$/;
export const CATALOG_PUBLISHER = "TAVONEL" as const;
/*
  Only the OSCAL JSON is cleared (receipts/WO-CATL-1/RIGHTS.md): the PDF there is the 2020 Rev. 5 file, not 5.2.0.
  ponytail: one media type, added by a new clearance row plus this list, never by a flag.
*/
export const CLEARED_MEDIA_TYPES = ["application/json"] as const;
const SHA256 = /^sha256:[a-f0-9]{64}$/;
const PRICE_KEY = /price|pricing|amount|currency|\bfee\b|cost|cents|usd|offer|plan|sku|checkout|payout|tier|subscri|trial|billing/i;
/*
  licenceSummary is public copy. A closed character set (letters, digits, plain punctuation: no $, /, <, newline) and a price-word
  scan, and the text is pinned by a digest in the D-7 clearance row, so the lead cannot write it freely.
*/
export const LICENCE_SUMMARY_MAX = 240;
const SUMMARY_CHARS = /^[\p{L}\p{N}][\p{L}\p{N} .,;:'()\-–]*$/u;
const PRICE_WORDS = /\b(?:usd|eur|gbp|krw|dollars?|euros?|won|price[sd]?|pricing|fees?|costs?|cents?|paid|pay|payments?|purchase[sd]?|discounts?|billing|checkout|subscriptions?|subscribe[sd]?|trials?|tiers?|plans?|credits?|monthly|yearly|annual(?:ly)?|month|year|per\s+(?:seat|user|call|page))\b/i;
const validSummary = (value: unknown): value is string =>
  typeof value === "string" && value.length <= LICENCE_SUMMARY_MAX && value === value.trim() && SUMMARY_CHARS.test(value) && !PRICE_WORDS.test(value);

export const CATALOG_REFUSALS = [
  "LISTING_ID_INVALID", "DUPLICATE_LISTING", "PRICE_FIELD_PRESENT", "SOURCE_MANIFEST_HASH_INVALID",
  "CLEARANCE_MISSING", "CLEARANCE_MISMATCH",
  "PACKAGE_NOT_VERIFIED", "PACKAGE_NOT_CATALOG", "PACKAGE_NOT_TAVONEL_SIGNED", "PACKAGE_CONTENT_UNCHECKED",
  "LICENCE_MISSING", "LICENCE_AXIS_MISSING", "LICENCE_AXIS_NOT_CLEARED",
  "RIGHTS_ROW_MISSING", "RIGHTS_NOT_CLEARED", "SOURCE_COVERAGE_MISMATCH",
  "PDF_NOT_CLEARED", "SOURCE_FORMAT_NOT_CLEARED", "UPDATE_POLICY_NOT_PINNED",
  "LICENCE_SUMMARY_INVALID", "LICENCE_SUMMARY_UNBOUND",
] as const;
export type CatalogRefusalCode = (typeof CATALOG_REFUSALS)[number];
export type CatalogRefusal = { code: CatalogRefusalCode; detail?: string };

export type LicenceAxes = {
  dataset: "cleared" | "not_cleared";
  code: "not_applicable" | "not_cleared";
  modelWeights: "not_applicable" | "not_cleared";
  hostedApi: "not_applicable" | "not_cleared";
};
const AXES = ["dataset", "code", "modelWeights", "hostedApi"] as const;

/** What the lead supplies per listing. Everything the package already says (release, snapshot, licence, rights) is read from the package. */
export type CatalogCandidate = {
  listingId: string;
  sourceManifestHash: string;
  licenceSummary: string;
  sources: Array<{ sourceRef: string; mediaType: string; uri: string }>;
  licenceAxes: LicenceAxes;
};

/** The ledger row of founder decision D-7, copied by the lead. It lists exactly what was cleared. */
export type CatalogClearance = {
  decision: "D-7";
  ledgerRow: string;
  listingId: string;
  /** The package licence's `termsSha256`: the digest of the cleared licence text. */
  termsSha256: string;
  /** sha256 of the exact `licenceSummary` the page will show. */
  licenceSummarySha256: string;
  sources: Array<{ sourceRef: string; snapshotSha256: string; mediaType: string }>;
};

export type RightsRow = { sourceRef: string; rightsClass: string; snapshotSha256: string; mediaType: string; publication: "cleared" };

/** Internal registry row. Never sent to a page: see `toPublicListing`. */
export type CatalogListing = {
  listingId: string;
  title: string;
  publisher: typeof CATALOG_PUBLISHER;
  worldId: string;
  releaseId: string;
  snapshotHash: string;
  sourceManifestHash: string;
  licenceSummary: string;
  licenceSummarySha256: string;
  licence: WorldPackageLicence;
  entitlementTerms: { permittedUse: string[]; redistribution: string; noTrainingUse: boolean; updatePolicy: "pinned"; exportable: boolean; mountable: boolean; readOnly: true };
  rights: RightsRow[];
  licenceAxes: LicenceAxes;
  clearance: { decision: "D-7"; ledgerRow: string };
  packageRef: { manifestSha256: string; collectionId: string; manifestDigest: string };
};

/** The one type a page may import. A separate shape, not the registry row with a filter. */
export type PublicCatalogListing = {
  listingId: string;
  title: string;
  publisher: typeof CATALOG_PUBLISHER;
  releaseId: string;
  snapshotHash: string;
  licenceSummary: string;
  licence: { licenceId: string; termsUrl: string | null; termsSha256: string; permittedUse: string[]; redistribution: string; attribution: string | null };
  entitlementTerms: { updatePolicy: "pinned"; exportable: boolean; mountable: boolean };
  rights: Array<{ sourceRef: string; rightsClass: string; snapshotSha256: string }>;
};

export type RegisterInput = {
  candidate: CatalogCandidate;
  entries: readonly PackageEntry[];
  validate: ValidateOptions;
  clearance: CatalogClearance | null;
  /** Listing and release ids already registered. */
  taken?: { listingIds: ReadonlySet<string>; releaseIds: ReadonlySet<string> };
};
export type RegisterResult = { ok: true; listing: CatalogListing } | { ok: false; refusals: CatalogRefusal[] };

const sha256 = (bytes: Uint8Array) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function priceKeys(value: unknown, path = "", out: string[] = []): string[] {
  if (Array.isArray(value)) value.forEach((item, index) => priceKeys(item, `${path}[${index}]`, out));
  else if (isObject(value)) {
    for (const [key, inner] of Object.entries(value)) {
      if (PRICE_KEY.test(key)) out.push(`${path}.${key}`);
      priceKeys(inner, `${path}.${key}`, out);
    }
  }
  return out;
}

/** A PDF by name, or by its magic number anywhere in the first KiB (the PDF header may follow a few bytes of junk). */
const looksPdf = (entry: PackageEntry) => /\.pdf$/i.test(entry.path) || Buffer.from(entry.bytes.subarray(0, 1024)).includes("%PDF-");

const isPdf = (source: { sourceRef: string; mediaType: string; uri: string }) =>
  /pdf/i.test(source.mediaType) || /\.pdf(?:$|[?#])/i.test(source.uri) || /\.pdf$/i.test(source.sourceRef);

export function registerCatalogListing(input: RegisterInput): RegisterResult {
  const { candidate, entries, validate, clearance, taken } = input;
  const refusals: CatalogRefusal[] = [];
  const refuse = (code: CatalogRefusalCode, detail?: string) => { refusals.push(detail === undefined ? { code } : { code, detail }); };

  // Shape of what the lead supplied.
  if (typeof candidate.listingId !== "string" || !CATALOG_LISTING_ID.test(candidate.listingId)) refuse("LISTING_ID_INVALID");
  else if (taken?.listingIds.has(candidate.listingId)) refuse("DUPLICATE_LISTING", "listingId");
  if (typeof candidate.sourceManifestHash !== "string" || !SHA256.test(candidate.sourceManifestHash)) refuse("SOURCE_MANIFEST_HASH_INVALID");
  const priced = priceKeys(candidate);
  if (priced.length > 0) refuse("PRICE_FIELD_PRESENT", priced.join(","));

  // 1. The package, validated here.
  const result = validateWorldPackage(entries, validate);
  if (!result.ok) refuse("PACKAGE_NOT_VERIFIED", result.errors.map((error) => error.code).join(","));
  const manifestEntry = entries.find((entry) => entry.path === WORLD_PACKAGE_PATH);
  let manifest: WorldPackageManifestV1 | null = null;
  if (result.ok && manifestEntry) {
    try { manifest = JSON.parse(new TextDecoder().decode(manifestEntry.bytes)) as WorldPackageManifestV1; } catch { refuse("PACKAGE_NOT_VERIFIED", "world-package.json unreadable"); }
  }
  if (result.ok) {
    if (result.summary.kind !== "catalog") refuse("PACKAGE_NOT_CATALOG", String(result.summary.kind));
    if (!result.summary.tavonelSigned) refuse("PACKAGE_NOT_TAVONEL_SIGNED", result.summary.signer);
    if (!result.summary.contentChecked) refuse("PACKAGE_CONTENT_UNCHECKED");
  }
  if (!manifest) return { ok: false, refusals };

  // The signed package itself: the lead's `sources[]` is a claim, the files are the fact. No PDF anywhere; `source/` holds JSON only.
  for (const entry of entries) {
    if (looksPdf(entry)) refuse("PDF_NOT_CLEARED", entry.path);
    else if (entry.path.startsWith("source/") && !/\.json$/i.test(entry.path)) refuse("SOURCE_FORMAT_NOT_CLEARED", entry.path);
  }

  priceKeys(manifest.extensions ?? {}).forEach((key) => refuse("PRICE_FIELD_PRESENT", `extensions${key}`));
  if (taken?.releaseIds.has(manifest.releaseId ?? "")) refuse("DUPLICATE_LISTING", "releaseId");

  // 2. Licence block, update policy, rights rows.
  const licence = manifest.licence;
  if (!licence) refuse("LICENCE_MISSING");
  if (manifest.mounting.updatePolicy !== "pinned") refuse("UPDATE_POLICY_NOT_PINNED", manifest.mounting.updatePolicy);
  if (manifest.rights.length === 0) refuse("RIGHTS_ROW_MISSING", "package");
  const verdict = intersectRights(manifest.rights.map((row) => ({
    sourceId: row.sourceRef,
    rights: { basis: row.rightsClass, jurisdiction: "Not assessed", attribution: licence?.attribution ?? "", publication: row.publication === "cleared" ? "cleared" as const : "not_cleared" as const },
  })));
  if (!verdict.ok) refuse("RIGHTS_NOT_CLEARED", verdict.refused.map((entry) => `${entry.reason}:${entry.count}`).join(","));

  // 3. What each rights row covers: every package row has exactly one source, and no source is unlisted.
  const sources = Array.isArray(candidate.sources) ? candidate.sources : [];
  const refs = new Set(manifest.rights.map((row) => row.sourceRef));
  if (refs.size !== manifest.rights.length || sources.length !== refs.size || sources.some((source) => !refs.has(source.sourceRef)) || new Set(sources.map((source) => source.sourceRef)).size !== sources.length) {
    refuse("SOURCE_COVERAGE_MISMATCH");
  }
  for (const source of sources) {
    if (isPdf(source)) refuse("PDF_NOT_CLEARED", source.sourceRef);
    else if (!(CLEARED_MEDIA_TYPES as readonly string[]).includes(source.mediaType)) refuse("SOURCE_FORMAT_NOT_CLEARED", `${source.sourceRef}:${source.mediaType}`);
  }

  // 4. Licence axes: stated, dataset cleared, nothing else claimed.
  const axes = isObject(candidate.licenceAxes) ? candidate.licenceAxes : ({} as Partial<LicenceAxes>);
  for (const axis of AXES) if (axes[axis] === undefined) refuse("LICENCE_AXIS_MISSING", axis);
  if (axes.dataset !== undefined && axes.dataset !== "cleared") refuse("LICENCE_AXIS_NOT_CLEARED", "dataset");
  for (const axis of ["code", "modelWeights", "hostedApi"] as const) {
    if (axes[axis] !== undefined && axes[axis] !== "not_applicable") refuse("LICENCE_AXIS_NOT_CLEARED", axis);
  }

  // 5. The public summary, then the clearance row (D-7) that must name it.
  const summaryOk = validSummary(candidate.licenceSummary);
  if (!summaryOk) refuse("LICENCE_SUMMARY_INVALID");
  const summarySha = summaryOk ? sha256(Buffer.from(candidate.licenceSummary)) : "";
  if (!clearance) refuse("CLEARANCE_MISSING");
  else {
    if (summaryOk && clearance.licenceSummarySha256 !== summarySha) refuse("LICENCE_SUMMARY_UNBOUND");
    const cleared = new Map(clearance.sources.map((source) => [source.sourceRef, source]));
    const same = clearance.decision === "D-7" && clearance.listingId === candidate.listingId && typeof clearance.ledgerRow === "string" && clearance.ledgerRow.length > 0
      && licence !== null && licence !== undefined && clearance.termsSha256 === licence.termsSha256
      && cleared.size === clearance.sources.length && cleared.size === manifest.rights.length
      && manifest.rights.every((row) => {
        const entry = cleared.get(row.sourceRef);
        const declared = sources.find((source) => source.sourceRef === row.sourceRef);
        return entry !== undefined && entry.snapshotSha256 === row.snapshotSha256 && declared !== undefined && entry.mediaType === declared.mediaType
          && (CLEARED_MEDIA_TYPES as readonly string[]).includes(entry.mediaType);
      });
    if (!same) refuse("CLEARANCE_MISMATCH");
  }

  if (refusals.length > 0 || !licence || !clearance) return { ok: false, refusals };
  const mediaOf = new Map(sources.map((source) => [source.sourceRef, source.mediaType]));
  return {
    ok: true,
    listing: {
      listingId: candidate.listingId,
      title: manifest.title,
      publisher: CATALOG_PUBLISHER,
      worldId: manifest.worldId,
      releaseId: manifest.releaseId as string,
      snapshotHash: manifest.snapshotHash as string,
      sourceManifestHash: candidate.sourceManifestHash,
      licenceSummary: candidate.licenceSummary,
      licenceSummarySha256: summarySha,
      licence,
      entitlementTerms: {
        permittedUse: [...licence.permittedUse], redistribution: licence.redistribution, noTrainingUse: licence.noTrainingUse,
        updatePolicy: "pinned", exportable: manifest.mounting.exportable, mountable: manifest.mounting.mountable, readOnly: true,
      },
      rights: manifest.rights.map((row) => ({
        sourceRef: row.sourceRef, rightsClass: row.rightsClass, snapshotSha256: row.snapshotSha256,
        mediaType: mediaOf.get(row.sourceRef) as string, publication: "cleared" as const,
      })),
      licenceAxes: Object.fromEntries(AXES.map((axis) => [axis, axes[axis]])) as LicenceAxes,
      clearance: { decision: clearance.decision, ledgerRow: clearance.ledgerRow },
      packageRef: { manifestSha256: sha256(manifestEntry?.bytes ?? new Uint8Array()), collectionId: manifest.collectionId, manifestDigest: manifest.manifestDigest },
    },
  };
}

export function toPublicListing(listing: CatalogListing): PublicCatalogListing {
  return {
    listingId: listing.listingId,
    title: listing.title,
    publisher: listing.publisher,
    releaseId: listing.releaseId,
    snapshotHash: listing.snapshotHash,
    licenceSummary: listing.licenceSummary,
    licence: {
      licenceId: listing.licence.licenceId, termsUrl: listing.licence.termsUrl, termsSha256: listing.licence.termsSha256,
      permittedUse: [...listing.licence.permittedUse], redistribution: listing.licence.redistribution, attribution: listing.licence.attribution,
    },
    entitlementTerms: { updatePolicy: listing.entitlementTerms.updatePolicy, exportable: listing.entitlementTerms.exportable, mountable: listing.entitlementTerms.mountable },
    rights: listing.rights.map((row) => ({ sourceRef: row.sourceRef, rightsClass: row.rightsClass, snapshotSha256: row.snapshotSha256 })),
  };
}

/*
  The registry. EMPTY on purpose: no D-7 clearance row exists in the ledger, and no compiled, signed NIST SP 800-53 r5.2.0
  catalog package exists in the repository, so there is nothing that may be listed. A listing is added here only by a
  commit that carries the package it was registered from (its receipt: receipts/WO-CATL-2/catalog-data-receipt.json).
*/
export const CATALOG_LISTINGS: readonly CatalogListing[] = Object.freeze([]);
export const PUBLIC_CATALOG_LISTINGS: readonly PublicCatalogListing[] = Object.freeze(CATALOG_LISTINGS.map(toPublicListing));
