import { describe, expect, it } from "vitest";
import {
  CATALOG_LISTINGS, CATALOG_REFUSALS, PUBLIC_CATALOG_LISTINGS, registerCatalogListing, toPublicListing,
  type CatalogCandidate, type CatalogClearance, type CatalogRefusalCode, type RegisterResult,
} from "./catalog-listings";
import { buildTestPackage, fixtureSha256, replaceEntry, textBytes, type BuildOptions } from "./world-package/fixtures/build";

const SOURCE = "source-example-0001";
const SUMMARY = "Free to read and search; redistribution as the publisher states.";
const passContent = () => ({ ok: true, errors: [] });
const seen = new Set<CatalogRefusalCode>();

function setup(build: BuildOptions = { kind: "catalog" }, over: { candidate?: Partial<CatalogCandidate>; clearance?: CatalogClearance | null; noContent?: boolean; taken?: { listingIds: Set<string>; releaseIds: Set<string> } } = {}) {
  const built = buildTestPackage(build);
  const row = built.manifest.rights[0];
  const candidate: CatalogCandidate = {
    listingId: "example-catalog-world",
    sourceManifestHash: fixtureSha256("source-manifest"),
    licenceSummary: SUMMARY,
    sources: [{ sourceRef: row?.sourceRef ?? SOURCE, mediaType: "application/json", uri: "https://example.test/catalog.json" }],
    licenceAxes: { dataset: "cleared", code: "not_applicable", modelWeights: "not_applicable", hostedApi: "not_applicable" },
    ...over.candidate,
  };
  const clearance: CatalogClearance | null = over.clearance === undefined
    ? { decision: "D-7", ledgerRow: "L-example", listingId: candidate.listingId, termsSha256: built.manifest.licence?.termsSha256 ?? "", licenceSummarySha256: fixtureSha256(SUMMARY), sources: [{ sourceRef: row?.sourceRef ?? SOURCE, snapshotSha256: row?.snapshotSha256 ?? "", mediaType: "application/json" }] }
    : over.clearance;
  const validate = over.noContent ? built.options : { ...built.options, contentValidator: passContent };
  return { built, candidate, clearance, run: (entries = built.entries): RegisterResult => registerCatalogListing({ candidate, entries, validate, clearance, taken: over.taken }) };
}

function refused(result: RegisterResult, code: CatalogRefusalCode) {
  expect(result.ok, JSON.stringify(result)).toBe(false);
  if (result.ok) return;
  seen.add(code);
  expect(result.refusals.map((refusal) => refusal.code)).toContain(code);
}

describe("a listing that passes", () => {
  it("registers from a verified, TAVONEL-signed catalog package, a clearance row and a candidate, with nothing refused", () => {
    const result = setup().run();
    expect(result).toMatchObject({ ok: true });
    if (!result.ok) return;
    expect(result.listing).toMatchObject({
      listingId: "example-catalog-world", publisher: "TAVONEL", releaseId: "example-release-1",
      entitlementTerms: { updatePolicy: "pinned", readOnly: true, redistribution: "internal", noTrainingUse: true },
      clearance: { decision: "D-7", ledgerRow: "L-example" },
    });
    expect(result.listing.rights).toEqual([expect.objectContaining({ sourceRef: SOURCE, mediaType: "application/json", publication: "cleared" })]);
    expect(result.listing.packageRef.manifestSha256).toMatch(/^sha256:[a-f0-9]{64}$/);
  });
});

describe("refusals, one code each", () => {
  it("refuses an id that is not a slug, and a repeated listing or release", () => {
    refused(setup(undefined, { candidate: { listingId: "Bad_ID" } }).run(), "LISTING_ID_INVALID");
    refused(setup(undefined, { taken: { listingIds: new Set(["example-catalog-world"]), releaseIds: new Set() } }).run(), "DUPLICATE_LISTING");
    refused(setup(undefined, { taken: { listingIds: new Set(), releaseIds: new Set(["example-release-1"]) } }).run(), "DUPLICATE_LISTING");
  });

  it("refuses any price-like key, in the candidate or in the package's extensions", () => {
    refused(setup(undefined, { candidate: { price: "free" } as Partial<CatalogCandidate> }).run(), "PRICE_FIELD_PRESENT");
    refused(setup({ kind: "catalog", mutateManifest: (m) => { m.extensions = { "x-price": 1 }; } }).run(), "PRICE_FIELD_PRESENT");
  });

  it("refuses a source manifest hash that is not a sha256 digest", () => {
    refused(setup(undefined, { candidate: { sourceManifestHash: "abc" } }).run(), "SOURCE_MANIFEST_HASH_INVALID");
  });

  it("no clearance row is a refusal, never an assumption", () => {
    refused(setup(undefined, { clearance: null }).run(), "CLEARANCE_MISSING");
  });

  it("refuses a clearance that is for another listing, another snapshot, another format, or a different number of sources", () => {
    const base = setup();
    const row = base.clearance!.sources[0]!;
    for (const clearance of [
      { ...base.clearance!, listingId: "another-listing" },
      { ...base.clearance!, decision: "D-8" as unknown as "D-7" },
      { ...base.clearance!, ledgerRow: "" },
      { ...base.clearance!, sources: [{ ...row, snapshotSha256: fixtureSha256("a later snapshot") }] },
      { ...base.clearance!, sources: [{ ...row, mediaType: "text/csv" }] },
      { ...base.clearance!, sources: [row, { ...row, sourceRef: "source-extra" }] },
      { ...base.clearance!, sources: [] },
    ]) refused(setup(undefined, { clearance }).run(), "CLEARANCE_MISMATCH");
  });

  it("refuses a package the validator does not pass: a flipped byte, a signature by another key", () => {
    const tampered = setup();
    const entries = replaceEntry(tampered.built.entries, "rag/chunks.jsonl", textBytes("{\"evidenceId\":\"x\"}\n"));
    refused(tampered.run(entries), "PACKAGE_NOT_VERIFIED");
    refused(setup({ kind: "catalog", signWith: "other" }).run(), "PACKAGE_NOT_VERIFIED");
  });

  it("refuses a package that is not a TAVONEL-signed catalog package, and one whose content was not checked", () => {
    const local = setup({ kind: "local" }).run();
    refused(local, "PACKAGE_NOT_CATALOG");
    refused(local, "PACKAGE_NOT_TAVONEL_SIGNED");
    refused(setup(undefined, { noContent: true }).run(), "PACKAGE_CONTENT_UNCHECKED");
  });

  it("refuses a package with no licence block or no rights rows", () => {
    refused(setup({ kind: "full" }).run(), "LICENCE_MISSING");
    refused(setup({ kind: "full" }).run(), "RIGHTS_ROW_MISSING");
  });

  it("refuses a rights row that is private (not cleared)", () => {
    refused(setup({ kind: "full", mutateManifest: (m) => { m.rights = [{ sourceRef: SOURCE, rightsClass: "c", snapshotSha256: fixtureSha256("r"), publication: "private" }]; } }).run(), "RIGHTS_NOT_CLEARED");
  });

  it("refuses sources that do not match the package's rights rows one to one", () => {
    const extra = { sourceRef: "source-extra", mediaType: "application/json", uri: "https://example.test/x.json" };
    const first = setup().candidate.sources[0]!;
    refused(setup(undefined, { candidate: { sources: [first, extra] } }).run(), "SOURCE_COVERAGE_MISMATCH");
    refused(setup(undefined, { candidate: { sources: [] } }).run(), "SOURCE_COVERAGE_MISMATCH");
    refused(setup(undefined, { candidate: { sources: [first, first] } }).run(), "SOURCE_COVERAGE_MISMATCH");
  });

  it("refuses the PDF however it is named, and any other format", () => {
    const source = { sourceRef: SOURCE, mediaType: "application/json", uri: "https://example.test/catalog.json" };
    refused(setup(undefined, { candidate: { sources: [{ ...source, mediaType: "application/pdf" }] } }).run(), "PDF_NOT_CLEARED");
    refused(setup(undefined, { candidate: { sources: [{ ...source, uri: "https://example.test/NIST.SP.800-53r5.PDF?download=1" }] } }).run(), "PDF_NOT_CLEARED");
    refused(setup(undefined, { candidate: { sources: [{ ...source, sourceRef: SOURCE, mediaType: "text/csv" }] } }).run(), "SOURCE_FORMAT_NOT_CLEARED");
  });

  it("refuses a package that carries a PDF or any non-JSON source file, however it is named (the 5.2.0 PDF is not cleared)", () => {
    const withFile = (path: string, text: string) => setup({ kind: "catalog", mutateFiles: (files) => { files.set(path, text); } }).run();
    const pdf = "%PDF-1.7\n1 0 obj\n<<>>\nendobj\n";
    refused(withFile("source/nist-sp-800-53r5.2.0.pdf", pdf), "PDF_NOT_CLEARED");
    refused(withFile("source/UPPER.PDF", pdf), "PDF_NOT_CLEARED");
    refused(withFile("source/renamed.json", pdf), "PDF_NOT_CLEARED");
    refused(withFile("obsidian/notes.pdf", pdf), "PDF_NOT_CLEARED");
    refused(withFile("source/table.csv", "a,b\n1,2\n"), "SOURCE_FORMAT_NOT_CLEARED");
    refused(withFile("source/page.html", "<p>x</p>"), "SOURCE_FORMAT_NOT_CLEARED");
  });

  it("refuses a licence summary that is not a short, price-free sentence", () => {
    for (const bad of [undefined, null, 7, "", "   ", " leading space.", "x".repeat(241), "Free, then $9/month", "Free trial for 14 days", "Pro subscription included.", "Read it per user per month.", "Line one\nline two", "<b>Free</b>"]) {
      refused(setup(undefined, { candidate: { licenceSummary: bad as unknown as string } }).run(), "LICENCE_SUMMARY_INVALID");
    }
    // 240 characters is inside the bound: the only thing left to refuse is that the clearance row does not name this text.
    const atBound = setup(undefined, { candidate: { licenceSummary: "x".repeat(240) } }).run();
    expect(atBound.ok === false && atBound.refusals.map((r) => r.code)).not.toContain("LICENCE_SUMMARY_INVALID");
  });

  it("binds the summary to the clearance row: a different text, or a row that does not name it, is refused", () => {
    refused(setup(undefined, { candidate: { licenceSummary: "Free to read, search and ask." } }).run(), "LICENCE_SUMMARY_UNBOUND");
    const base = setup().clearance!;
    const { licenceSummarySha256: _dropped, ...withoutDigest } = base;
    refused(setup(undefined, { clearance: withoutDigest as unknown as CatalogClearance }).run(), "LICENCE_SUMMARY_UNBOUND");
    refused(setup(undefined, { clearance: { ...base, termsSha256: fixtureSha256("other terms") } }).run(), "CLEARANCE_MISMATCH");
    const ok = setup().run();
    expect(ok).toMatchObject({ ok: true });
    if (ok.ok) expect(ok.listing.licenceSummarySha256).toBe(fixtureSha256(SUMMARY));
  });

  it("refuses duplicate sourceRef rows in the package, even when the clearance row pads the count", () => {
    const dup = setup({ kind: "catalog", mutateManifest: (m) => { m.rights = [m.rights[0], m.rights[0]]; } });
    const row = dup.clearance!.sources[0]!;
    const padded = setup({ kind: "catalog", mutateManifest: (m) => { m.rights = [m.rights[0], m.rights[0]]; } }, { clearance: { ...dup.clearance!, sources: [row, { ...row, sourceRef: "source-unlisted-b" }] } });
    refused(padded.run(), "SOURCE_COVERAGE_MISMATCH");
  });

  it("names SOURCE_COVERAGE_MISMATCH for a swapped sourceRef with the same count", () => {
    const first = setup().candidate.sources[0]!;
    refused(setup(undefined, { candidate: { sources: [{ ...first, sourceRef: "source-swapped" }] } }).run(), "SOURCE_COVERAGE_MISMATCH");
  });

  it("refuses tier, subscription and trial keys, and copies only the four licence axes", () => {
    for (const key of ["tier", "subscription", "freeTrial", "billing"]) refused(setup(undefined, { candidate: { [key]: "pro" } as Partial<CatalogCandidate> }).run(), "PRICE_FIELD_PRESENT");
    const base = setup().candidate.licenceAxes;
    const result = setup(undefined, { candidate: { licenceAxes: { ...base, note: "x" } as typeof base } }).run();
    expect(result.ok).toBe(true);
    if (result.ok) expect(Object.keys(result.listing.licenceAxes).sort()).toEqual(["code", "dataset", "hostedApi", "modelWeights"]);
  });

  it("refuses an update policy that is not pinned", () => {
    refused(setup({ kind: "catalog", mutateManifest: (m) => { m.mounting.updatePolicy = "follow"; } }).run(), "UPDATE_POLICY_NOT_PINNED");
  });

  it("refuses a listing that leaves a licence axis unstated, or claims one that nothing cleared", () => {
    const base = setup().candidate.licenceAxes;
    const { hostedApi: _hostedApi, ...withoutHostedApi } = base;
    refused(setup(undefined, { candidate: { licenceAxes: withoutHostedApi as typeof base } }).run(), "LICENCE_AXIS_MISSING");
    refused(setup(undefined, { candidate: { licenceAxes: { ...base, dataset: "not_cleared" } } }).run(), "LICENCE_AXIS_NOT_CLEARED");
    refused(setup(undefined, { candidate: { licenceAxes: { ...base, modelWeights: "not_cleared" } } }).run(), "LICENCE_AXIS_NOT_CLEARED");
    refused(setup(undefined, { candidate: { licenceAxes: { ...base, code: "cleared" } as unknown as typeof base } }).run(), "LICENCE_AXIS_NOT_CLEARED");
  });

  it("every refusal code is reached by a case above (a code nothing can produce is dead)", () => {
    expect([...seen].sort()).toEqual([...CATALOG_REFUSALS].sort());
  });
});

describe("the public listing", () => {
  const result = setup().run();
  const listing = result.ok ? result.listing : null;

  it("is its own shape: exact keys, none of the internal ones", () => {
    expect(listing).not.toBeNull();
    const dto = toPublicListing(listing!);
    expect(Object.keys(dto).sort()).toEqual(["entitlementTerms", "licence", "licenceSummary", "listingId", "publisher", "releaseId", "rights", "snapshotHash", "title"]);
    expect(Object.keys(dto.licence).sort()).toEqual(["attribution", "licenceId", "permittedUse", "redistribution", "termsSha256", "termsUrl"]);
    expect(Object.keys(dto.entitlementTerms).sort()).toEqual(["exportable", "mountable", "updatePolicy"]);
    expect(Object.keys(dto.rights[0]!).sort()).toEqual(["rightsClass", "snapshotSha256", "sourceRef"]);
    const text = JSON.stringify(dto);
    for (const internal of ["clearance", "ledgerRow", "packageRef", "manifestSha256", "sourceManifestHash", "licenceAxes", "worldId", "mediaType", "readOnly"]) expect(text).not.toContain(internal);
  });

  it("carries no price anywhere, internal row or public", () => {
    const keys = (value: unknown): string[] => (Array.isArray(value) ? value.flatMap(keys)
      : value && typeof value === "object" ? Object.entries(value).flatMap(([k, v]) => [k, ...keys(v)]) : []);
    for (const key of [...keys(listing), ...keys(toPublicListing(listing!))]) expect(key).not.toMatch(/price|amount|currency|fee|cost|offer|plan|sku|checkout/i);
  });
});

describe("the registry as shipped", () => {
  it("is empty: no D-7 clearance row and no compiled catalog package exist, so nothing may be listed", () => {
    expect(CATALOG_LISTINGS).toEqual([]);
    expect(PUBLIC_CATALOG_LISTINGS).toEqual([]);
  });
});
