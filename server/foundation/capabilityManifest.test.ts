import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  assertDistinctMimes,
  CAPABILITY_MANIFEST,
  CAPABILITY_MANIFEST_SCHEMA,
  type CapabilityManifest,
  DECLARED_INPUT_MANIFEST,
  type CapabilityManifestEntry,
  describeAcceptedFormats,
  deriveSourceFamilyChips,
  deriveUploadAccept,
  deriveUploadWhitelist,
  isAcceptedAtUpload,
  TEXT_INPUTS_LIVE,
  shippedEntries,
} from "../../shared/capabilityManifest";
import { NATIVE_TEXT_INPUTS_LIVE, nativeTextIntakeFormats, textSourceInputs } from "../../shared/nativeTextInputs";
import { qualifiedDocumentInputs, validateQualifiedDocumentInput } from "../../shared/qualifiedDocumentInputs";
import {
  capabilityStatuses,
  capabilityStatusesAcceptedAtUpload,
  failureClasses,
  locatorKinds,
  readerFeatures,
  representationKinds,
  sourceFamilies,
} from "../../shared/uskcEnums";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const schemaPath = join(root, "shared", "capabilityManifest.schema.json");

/**
 * The frozen artifact digest from the USKC P0 lane contract, 2026-09-06.
 *
 * The schema is not ours to improve. Every lane copies it verbatim and pins it by digest, so a
 * repository that quietly relaxed a rule -- allowing a VERIFIED tier without a receipt, say --
 * fails here rather than shipping a manifest the other repository would reject.
 *
 * Re-pinned once since: the native text route appends the locator kinds `text` and `delimited`
 * (docs/adr/ADR-native-text-source-anchors.md). The contract copy in the core repository needs the same.
 */
const FROZEN_SCHEMA_SHA256 = "2bb2ddca8d475d4fc314d278124d126e833f4c0e7b127da002836a75cf3305e6";

/*
  The frozen enumerations, transcribed from `contract/enums.v1.json` of the same contract.

  Written out rather than imported so that the assertion has two independent sides. Importing
  `shared/uskcEnums.ts` and comparing it to itself would pass no matter what it said.
*/
const FROZEN = {
  SourceFamily: [
    "document", "spreadsheet", "presentation", "image", "email", "structured_data", "web", "code",
    "cad_2d", "cad_3d", "bim", "audio", "video", "archive", "database", "api", "unknown",
  ],
  CapabilityStatus: [
    "VERIFIED_NATIVE", "VERIFIED_HYBRID", "BEST_EFFORT", "METADATA_ONLY", "REVIEW_REQUIRED", "UNSUPPORTED",
  ],
  CapabilityStatusAcceptedAtUpload: ["VERIFIED_NATIVE", "VERIFIED_HYBRID", "BEST_EFFORT", "METADATA_ONLY"],
  RepresentationKind: ["original", "native", "rendered", "ocr", "visual", "normalized", "canonical_ir"],
  ReaderFeature: [
    "native_text", "layout", "tables", "formula", "comments", "track_changes", "chart_data",
    "geometry", "assembly", "acl", "thread", "timestamp", "ast", "dependency_graph",
  ],
  LocatorKind: [
    "pdf", "image", "docx", "xlsx", "pptx", "email", "json", "xml", "code", "cad", "media", "database", "api", "text", "delimited",
  ],
  FailureClass: [
    "UNSUPPORTED_FORMAT", "ENCRYPTED_SOURCE", "CORRUPT_SOURCE", "MALWARE_QUARANTINED", "PARSER_TIMEOUT",
    "PARSER_OOM", "EMPTY_OUTPUT", "NATIVE_VISUAL_DISAGREEMENT", "LAYOUT_FAILURE", "TABLE_FAILURE",
    "FORMULA_FAILURE", "TEXT_OMISSION", "IDENTITY_UNRESOLVED", "EVIDENCE_BROKEN", "ACL_UNRESOLVED",
    "SOURCE_DELETED", "RECEIPT_MISMATCH", "PRESERVATION_FAILED", "EQUIVALENCE_FAILED", "PROVIDER_UNAVAILABLE",
  ],
};

/**
 * The intake whitelist exactly as it was written by hand at 4c18e86.
 *
 * This is the upload-regression-zero assertion: the manifest may say anything it likes about
 * tiers and limitations, but the eleven MIME types the server accepts, and the extensions each
 * one admits, must come out of the derivation byte for byte.
 */
const WHITELIST_AT_4C18E86 = {
  "application/pdf": [".pdf"],
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": [".docx"],
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": [".xlsx"],
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": [".pptx"],
  "application/vnd.oasis.opendocument.text": [".odt"],
  "application/vnd.oasis.opendocument.spreadsheet": [".ods"],
  "application/vnd.oasis.opendocument.presentation": [".odp"],
  "image/jpeg": [".jpg", ".jpeg"],
  "image/png": [".png"],
  "image/tiff": [".tif", ".tiff"],
  "image/gif": [".gif"],
};

/** The file picker's `accept` attribute as it was written by hand at 4c18e86. */
const ACCEPT_AT_4C18E86 =
  ".pdf,.docx,.pptx,.xlsx,.odt,.ods,.odp,.jpg,.jpeg,.png,.tif,.tiff,.gif,.zip";

/*
  The three surfaces below are pinned literals, and TXT/CSV/HTML change all three the day
  `TEXT_INPUTS_LIVE` flips. Both states are written out rather than derived: a derived
  expectation would pass whatever the manifest said, which is the whole point of pinning them.
  D06 -- the rows exist in `DECLARED_INPUT_MANIFEST` today and reach these surfaces only after
  the CDR image that accepts them is released.
*/
const WHITELIST_WITH_TEXT_INPUTS = {
  ...WHITELIST_AT_4C18E86,
  "text/plain": [".txt"],
  "text/csv": [".csv"],
  "text/html": [".html", ".htm"],
};
const ACCEPT_WITH_TEXT_INPUTS = `${ACCEPT_AT_4C18E86},.txt,.csv,.html,.htm`;
const EXPECTED_WHITELIST = TEXT_INPUTS_LIVE ? WHITELIST_WITH_TEXT_INPUTS : WHITELIST_AT_4C18E86;
const EXPECTED_ACCEPT = TEXT_INPUTS_LIVE ? ACCEPT_WITH_TEXT_INPUTS : ACCEPT_AT_4C18E86;
const EXPECTED_SENTENCE = TEXT_INPUTS_LIVE
  ? "PDF, DOCX, XLSX, PPTX, ODT, ODS, ODP, JPG, PNG, TIF, GIF, TXT, CSV or HTML"
  : "PDF, DOCX, XLSX, PPTX, ODT, ODS, ODP, JPG, PNG, TIF or GIF";
const EXPECTED_CHIPS = TEXT_INPUTS_LIVE
  ? ["PDF / DOCX / ODT / TXT", "XLSX / ODS / CSV", "PPTX / ODP", "JPG / PNG / TIF / GIF", "ZIP", "HTML"]
  : ["PDF / DOCX / ODT", "XLSX / ODS", "PPTX / ODP", "JPG / PNG / TIF / GIF", "ZIP"];

// What the native text gate adds on top of the 4c18e86 contract.
const SHIPPED_WHITELIST = { ...EXPECTED_WHITELIST, "text/markdown": [".md"], "text/plain": [".txt"], "text/csv": [".csv"], "application/json": [".json"] };
const SHIPPED_ACCEPT = `${EXPECTED_ACCEPT},.md,.txt,.csv,.json`;
const SHIPPED_SENTENCE = "PDF, DOCX, XLSX, PPTX, ODT, ODS, ODP, JPG, PNG, TIF, GIF, MD, TXT, CSV or JSON";
const SHIPPED_CHIPS = ["PDF / DOCX / ODT / MD / TXT", "XLSX / ODS / CSV", "PPTX / ODP", "JPG / PNG / TIF / GIF", "ZIP", "JSON"];

type JsonObject = Record<string, unknown>;

const schema = JSON.parse(readFileSync(schemaPath, "utf8")) as JsonObject;

function at(node: unknown, ...path: string[]): unknown {
  return path.reduce<unknown>((value, key) => (value as JsonObject | undefined)?.[key], node);
}

function strings(node: unknown): string[] {
  return Array.isArray(node) ? (node as string[]) : [];
}

/**
 * Check a manifest against the frozen schema.
 *
 * Not a general JSON Schema engine -- this repository has no validator dependency and a manifest
 * does not justify adding one. Every rule below is read out of the schema file (its required
 * lists, its enums, its patterns) so the schema stays the authority; only the two `allOf`
 * conditionals are spelled out, because they are two sentences and a generic implementation of
 * `if/then/else` would be more code than the thing it checks.
 */
function violations(manifest: CapabilityManifest): string[] {
  const found: string[] = [];
  const entryDef = at(schema, "$defs", "Entry");
  const sha256Pattern = new RegExp(String(at(schema, "$defs", "Sha256", "pattern")));

  for (const key of strings(at(schema, "required"))) {
    if (!(key in manifest)) found.push(`manifest is missing ${key}`);
  }
  if (manifest.schemaVersion !== at(schema, "properties", "schemaVersion", "const")) {
    found.push("schemaVersion is not the frozen constant");
  }
  if (manifest.defaultStatus !== at(schema, "properties", "defaultStatus", "const")) {
    found.push("defaultStatus is not the frozen constant");
  }
  if (manifest.generatedFrom.trim() === "" || manifest.generatedFrom.includes("hand-written")) {
    found.push("generatedFrom must name the code the entries were derived from");
  }

  const mimePattern = new RegExp(String(at(entryDef, "properties", "mime", "pattern")));
  const extensionPattern = new RegExp(String(at(entryDef, "properties", "extensions", "items", "pattern")));
  const readerPattern = new RegExp(String(at(entryDef, "properties", "readerPlan", "items", "pattern")));
  const families = strings(at(entryDef, "properties", "sourceFamily", "enum"));
  const statuses = strings(at(entryDef, "properties", "status", "enum"));
  const schemaLocatorKinds = strings(at(entryDef, "properties", "evidenceLocatorKinds", "items", "enum"));

  for (const entry of manifest.entries) {
    const where = entry.mime || "(entry with no mime)";
    for (const key of strings(at(entryDef, "required"))) {
      if (!(key in entry)) found.push(`${where} is missing ${key}`);
    }
    if (!families.includes(entry.sourceFamily)) found.push(`${where} has an unknown sourceFamily`);
    if (!statuses.includes(entry.status)) found.push(`${where} has an unknown status`);
    if (!mimePattern.test(entry.mime)) found.push(`${where} is not a media type`);
    if (entry.extensions.length === 0) found.push(`${where} declares no extension`);
    for (const extension of entry.extensions) {
      if (!extensionPattern.test(extension)) found.push(`${where} extension "${extension}" is not bare and lower-case`);
    }
    for (const provider of entry.readerPlan) {
      if (!readerPattern.test(provider)) found.push(`${where} reader "${provider}" carries no revision suffix`);
    }
    for (const kind of entry.evidenceLocatorKinds) {
      if (!schemaLocatorKinds.includes(kind)) found.push(`${where} has an unknown evidence locator kind`);
    }

    // allOf[0]: a verified tier requires both halves of its receipt.
    if (entry.status === "VERIFIED_NATIVE" || entry.status === "VERIFIED_HYBRID") {
      if (typeof entry.qualifiedAt !== "string" || entry.qualifiedAt === "") {
        found.push(`${where} claims ${entry.status} without a qualification date`);
      }
      if (typeof entry.qualificationReceipt !== "string" || !sha256Pattern.test(entry.qualificationReceipt)) {
        found.push(`${where} claims ${entry.status} without a qualification receipt digest`);
      }
    }

    // allOf[1]: refused sources read nothing; everything else reads something and can point at it.
    if (entry.status === "UNSUPPORTED") {
      if (entry.readerPlan.length > 0) found.push(`${where} is UNSUPPORTED and still names a reader`);
      if (entry.preserved.length > 0) found.push(`${where} is UNSUPPORTED and still preserves something`);
    } else {
      if (entry.readerPlan.length === 0) found.push(`${where} is accepted and names no reader`);
      if (entry.evidenceLocatorKinds.length === 0) found.push(`${where} is accepted and can locate no evidence`);
    }
  }
  return found;
}

/** A well-formed entry to mutate in the failure-path tests. */
function entry(overrides: Partial<CapabilityManifestEntry> = {}): CapabilityManifestEntry {
  return {
    sourceFamily: "document",
    mime: "application/pdf",
    extensions: ["pdf"],
    status: "BEST_EFFORT",
    readerPlan: ["cdr_sanitizer_v1"],
    preserved: ["page"],
    visual: [],
    knownLimitations: [],
    evidenceLocatorKinds: ["pdf"],
    qualifiedAt: null,
    qualificationReceipt: null,
    ...overrides,
  };
}

function manifestOf(...entries: CapabilityManifestEntry[]): CapabilityManifest {
  return {
    schemaVersion: CAPABILITY_MANIFEST_SCHEMA,
    generatedFrom: "a test fixture",
    defaultStatus: "UNSUPPORTED",
    entries,
  };
}

describe("frozen contract artifacts", () => {
  it("carries the capability manifest schema verbatim", () => {
    const digest = createHash("sha256").update(readFileSync(schemaPath)).digest("hex");
    expect(digest, "shared/capabilityManifest.schema.json is not the frozen artifact").toBe(FROZEN_SCHEMA_SHA256);
  });

  it("transliterates every frozen enumeration value for value", () => {
    expect([...sourceFamilies]).toEqual(FROZEN.SourceFamily);
    expect([...capabilityStatuses]).toEqual(FROZEN.CapabilityStatus);
    expect([...capabilityStatusesAcceptedAtUpload]).toEqual(FROZEN.CapabilityStatusAcceptedAtUpload);
    expect([...representationKinds]).toEqual(FROZEN.RepresentationKind);
    expect([...readerFeatures]).toEqual(FROZEN.ReaderFeature);
    expect([...locatorKinds]).toEqual(FROZEN.LocatorKind);
    expect([...failureClasses]).toEqual(FROZEN.FailureClass);
  });

  it("agrees with the schema about which statuses exist", () => {
    expect(strings(at(schema, "$defs", "Entry", "properties", "status", "enum"))).toEqual([...capabilityStatuses]);
    expect(strings(at(schema, "$defs", "Entry", "properties", "sourceFamily", "enum"))).toEqual([...sourceFamilies]);
  });
});

describe("the capability manifest", () => {
  it("validates against the frozen schema", () => {
    expect(violations(CAPABILITY_MANIFEST)).toEqual([]);
    // The withheld rows are held to the same schema as the shipped ones, or the gate flip is a
    // schema break discovered at release time.
    expect(violations(DECLARED_INPUT_MANIFEST)).toEqual([]);
  });

  it("claims no verified tier, because no qualification receipt exists", () => {
    for (const item of DECLARED_INPUT_MANIFEST.entries) {
      expect(item.qualificationReceipt, `${item.mime} carries a receipt`).toBeNull();
      expect(item.qualifiedAt, `${item.mime} carries a qualification date`).toBeNull();
      expect(["VERIFIED_NATIVE", "VERIFIED_HYBRID"]).not.toContain(item.status);
    }
  });

  it("names a live reader and an evidence locator for every accepted format", () => {
    for (const item of DECLARED_INPUT_MANIFEST.entries.filter((candidate) => isAcceptedAtUpload(candidate.status))) {
      expect(item.readerPlan).toEqual(["cdr_sanitizer_v1", "foundation_ocr_gpu_v1"]);
      expect(item.preserved).toEqual(["page", "paragraph_text", "bbox1000"]);
      expect(item.evidenceLocatorKinds).toEqual(["pdf"]);
      // Nothing on this deployment compares a native read against a render.
      expect(item.visual).toEqual([]);
    }
  });

  it("says that every non-PDF source is converted before it is read", () => {
    for (const item of DECLARED_INPUT_MANIFEST.entries) {
      if (item.mime === "application/pdf" || item.status === "UNSUPPORTED") continue;
      expect(item.knownLimitations, `${item.mime} hides the CDR conversion`)
        .toContain("converted_to_pdf_before_reading");
    }
  });

  it("lists the archive rather than dropping it, and never compiles it", () => {
    const archive = CAPABILITY_MANIFEST.entries.find((item) => item.sourceFamily === "archive");
    expect(archive?.mime).toBe("application/zip");
    expect(archive?.status).toBe("UNSUPPORTED");
    expect(archive?.preserved).toEqual([]);
    expect(archive?.knownLimitations).toContain("the_archive_itself_is_never_compiled");
    // It is offered by the picker and refused by the server; both halves must stay true.
    expect(deriveUploadAccept(CAPABILITY_MANIFEST)).toContain(".zip");
    expect(Object.keys(deriveUploadWhitelist(CAPABILITY_MANIFEST))).not.toContain("application/zip");
    expect(validateQualifiedDocumentInput({ originalFilename: "a.zip", declaredMimeType: "application/zip" }))
      .toEqual({ valid: false, code: "UNQUALIFIED_MIME" });
  });
});

describe("the derivations that replaced the hard-coded lists", () => {
  it("reproduces the intake whitelist exactly as it was written at 4c18e86", () => {
    expect(deriveUploadWhitelist(CAPABILITY_MANIFEST)).toEqual(SHIPPED_WHITELIST);
    expect(qualifiedDocumentInputs).toEqual(SHIPPED_WHITELIST);
    expect(deriveUploadWhitelist(DECLARED_INPUT_MANIFEST)).toEqual(WHITELIST_WITH_TEXT_INPUTS);
  });

  it("offers the same set of extensions in the file picker as the hand-written attribute did", () => {
    // The order changed with the manifest's ordering; `accept` is an unordered hint, so the set
    // is the contract and the string is not.
    expect([...deriveUploadAccept(CAPABILITY_MANIFEST)].sort()).toEqual(SHIPPED_ACCEPT.split(",").sort());
  });

  it("names the accepted formats in the rejection sentence", () => {
    expect(describeAcceptedFormats(CAPABILITY_MANIFEST)).toBe(SHIPPED_SENTENCE);
    expect(describeAcceptedFormats(DECLARED_INPUT_MANIFEST))
      .toBe("PDF, DOCX, XLSX, PPTX, ODT, ODS, ODP, JPG, PNG, TIF, GIF, TXT, CSV or HTML");
  });

  it("groups the landing page chips by source family, primary extension only", () => {
    expect(deriveSourceFamilyChips(CAPABILITY_MANIFEST)).toEqual(SHIPPED_CHIPS);
  });

  it("still accepts and refuses exactly what the intake contract accepted and refused", () => {
    expect(validateQualifiedDocumentInput({ originalFilename: "manual.pdf", declaredMimeType: "application/pdf; charset=binary" }))
      .toEqual({ valid: true, normalizedMimeType: "application/pdf", originalFilename: "manual.pdf" });
    expect(validateQualifiedDocumentInput({ originalFilename: "manual.docx", declaredMimeType: "application/pdf" }))
      .toEqual({ valid: false, code: "FILENAME_MIME_MISMATCH" });
    expect(validateQualifiedDocumentInput({ originalFilename: "drawing.dwg", declaredMimeType: "image/vnd.dwg" }))
      .toEqual({ valid: false, code: "UNQUALIFIED_MIME" });
    expect(validateQualifiedDocumentInput({ originalFilename: "../escape.pdf", declaredMimeType: "application/pdf" }))
      .toEqual({ valid: false, code: "INVALID_FILENAME" });
  });

  /*
    A prototype key is an unknown MIME, not an exception.

    The whitelist is a plain object, so `"constructor" in qualifiedDocumentInputs` was true and
    the next line called `.some` on `Object`'s constructor -- a TypeError that reached the
    intake route with no catch above it and answered a refusable upload with a 500. The contract
    says an unknown MIME is UNSUPPORTED, never a crash and never a silent pass-through, and the
    crash was the half that was wrong. `Object.hasOwn` restores the refusal.

    HWP is here for the same reason from the other direction: it is not in the manifest, so the
    upload route refuses it, which is what /sources says about it.
  */
  it.each(["constructor", "__proto__", "prototype", "toString", "hasOwnProperty", "valueOf", "application/x-hwp"])(
    "refuses %s as an unknown MIME instead of throwing",
    (declaredMimeType) => {
      expect(validateQualifiedDocumentInput({ originalFilename: "payload.pdf", declaredMimeType }))
        .toEqual({ valid: false, code: "UNQUALIFIED_MIME" });
    },
  );
});

/*
  The failure paths. Every rule the schema states is a rule something can break, and a validator
  that has only ever seen a valid document is a validator nobody has tested.
*/
describe("a manifest that breaks the contract is refused", () => {
  it("refuses a verified tier with no receipt and no date", () => {
    expect(violations(manifestOf(entry({ status: "VERIFIED_NATIVE" })))).toEqual([
      "application/pdf claims VERIFIED_NATIVE without a qualification date",
      "application/pdf claims VERIFIED_NATIVE without a qualification receipt digest",
    ]);
  });

  it("refuses a verified tier whose receipt is not a sha256", () => {
    const broken = entry({ status: "VERIFIED_HYBRID", qualifiedAt: "2026-09-06", qualificationReceipt: "trust me" });
    expect(violations(manifestOf(broken))).toEqual([
      "application/pdf claims VERIFIED_HYBRID without a qualification receipt digest",
    ]);
  });

  it("refuses an unsupported format that still names a reader or preserves something", () => {
    const broken = entry({ status: "UNSUPPORTED", readerPlan: ["cdr_sanitizer_v1"], preserved: ["page"] });
    expect(violations(manifestOf(broken))).toEqual([
      "application/pdf is UNSUPPORTED and still names a reader",
      "application/pdf is UNSUPPORTED and still preserves something",
    ]);
  });

  it("refuses an accepted format with no reader and no way to locate evidence", () => {
    const broken = entry({ readerPlan: [], evidenceLocatorKinds: [] });
    expect(violations(manifestOf(broken))).toEqual([
      "application/pdf is accepted and names no reader",
      "application/pdf is accepted and can locate no evidence",
    ]);
  });

  it("refuses invented vocabulary and malformed identifiers", () => {
    const broken = entry({
      sourceFamily: "hologram" as CapabilityManifestEntry["sourceFamily"],
      status: "MOSTLY_FINE" as CapabilityManifestEntry["status"],
      mime: "pdf",
      extensions: [".pdf"],
      readerPlan: ["cdr_sanitizer"],
      evidenceLocatorKinds: ["spreadsheet" as CapabilityManifestEntry["evidenceLocatorKinds"][number]],
    });
    expect(violations(manifestOf(broken))).toEqual([
      "pdf has an unknown sourceFamily",
      "pdf has an unknown status",
      "pdf is not a media type",
      'pdf extension ".pdf" is not bare and lower-case',
      'pdf reader "cdr_sanitizer" carries no revision suffix',
      "pdf has an unknown evidence locator kind",
    ]);
  });

  it("refuses a manifest that will not say where its entries came from", () => {
    const broken = { ...manifestOf(entry()), generatedFrom: "hand-written" };
    expect(violations(broken)).toContain("generatedFrom must name the code the entries were derived from");
  });

  /*
    Two rows for one MIME used to be a silent overwrite, not an error.

    `Object.fromEntries` keeps the last pair, so the page, the docs table and the file picker
    printed both rows while the server accepted one -- a user offered `.tif` by the picker got
    FILENAME_MIME_MISMATCH from the route. Worse in the second case below: a BEST_EFFORT row
    appended after an UNSUPPORTED one for the same MIME silently overrode a documented refusal.
  */
  it("refuses two rows for one MIME instead of keeping the last", () => {
    const duplicated = manifestOf(
      entry({ mime: "image/tiff", sourceFamily: "image", extensions: ["tif"] }),
      entry({ mime: "image/tiff", sourceFamily: "image", extensions: ["tiff"] }),
    );
    expect(() => assertDistinctMimes(duplicated)).toThrow(/image\/tiff more than once/);
    expect(() => deriveUploadWhitelist(duplicated)).toThrow(/image\/tiff more than once/);
  });

  it("refuses an accepted row that would override a refused row for the same MIME", () => {
    const overridden = manifestOf(
      entry({ mime: "application/x-hwp", extensions: ["hwp"], status: "UNSUPPORTED", readerPlan: [], preserved: [], evidenceLocatorKinds: [] }),
      entry({ mime: "application/x-hwp", extensions: ["hwp"], status: "BEST_EFFORT" }),
    );
    expect(() => deriveUploadWhitelist(overridden)).toThrow(/application\/x-hwp more than once/);
  });

  it("ships a manifest whose MIME types are already distinct", () => {
    expect(() => assertDistinctMimes(CAPABILITY_MANIFEST)).not.toThrow();
    expect(() => assertDistinctMimes(DECLARED_INPUT_MANIFEST)).not.toThrow();
  });
});

/*
  The list is derived or it is not the list.

  Five hard-coded copies were replaced and a sixth survived four lines under the `accept`
  attribute -- `PDF · DOCX · PPTX · XLSX · ODF · JPG / PNG / TIFF · ZIP` in the workspace drop
  zone, which said "ODF" (a label no MIME row uses) and omitted GIF, which the upload route
  accepts. /sources tells a visitor the surfaces "cannot disagree, because they are the same
  list", so a seventh copy has to fail a test rather than a reader's trust.

  The scan is deliberately crude: two format names joined by a separator. It fires on a restated
  list and not on a single format named in prose, which is what a page is still allowed to do.
*/
describe("no surface restates the format list", () => {
  const derivedSurfaces = [
    "nextjs/app/workspace/page.tsx",
    "nextjs/components/pipeline-board.tsx",
    // Landing V2 (2026-09-19) retired home-page-client.tsx; these two are the surfaces that now
    // print the accepted formats, both through describeAcceptedFormats(CAPABILITY_MANIFEST).
    "nextjs/components/landing-v2/hero-statement.tsx",
    "nextjs/components/landing-v2/scenes/sources.tsx",
    "nextjs/lib/docs-content.ts",
    "nextjs/app/sources/page.tsx",
    "nextjs/components/source-capability-table.tsx",
  ];
  const names = [
    // Declared, not shipped: the scan has to keep working the day the text rows go live.
    ...new Set(DECLARED_INPUT_MANIFEST.entries.flatMap((item) => item.extensions).map((ext) => ext.toUpperCase())),
    "ODF", // the label the drop-zone hint invented; no MIME row uses it.
  ];
  const restated = new RegExp(`\\b(${names.join("|")})\\b\\s*[·/,]\\s*\\b(${names.join("|")})\\b`);

  it.each(derivedSurfaces)("%s names no format list of its own", (relativePath) => {
    const source = readFileSync(join(root, relativePath), "utf8");
    expect(restated.exec(source)?.[0] ?? null, `${relativePath} restates the format list`).toBeNull();
  });
});

describe("the native text rows", () => {
  it("are shipped, and with the gate off the manifest is the PDF route alone", () => {
    expect(NATIVE_TEXT_INPUTS_LIVE).toBe(true);
    expect(CAPABILITY_MANIFEST.entries).toEqual(shippedEntries(true));
    for (const item of shippedEntries(false)) expect(item.readerPlan).not.toContain("cdr_text_sanitizer_v1");
    expect(shippedEntries(false).map((item) => item.mime)).not.toContain("text/markdown");
  });

  it("with the gate on, add one schema-valid row per intake format and replace no PDF-route format", () => {
    const live = { ...CAPABILITY_MANIFEST, entries: shippedEntries(true) };
    expect(() => assertDistinctMimes(live)).not.toThrow();
    expect(violations(live)).toEqual([]);
    const native = live.entries.filter((item) => item.readerPlan.includes("cdr_text_sanitizer_v1"));
    expect(native.map((item) => [item.mime, item.extensions[0], item.evidenceLocatorKinds[0]])).toEqual([
      ["text/markdown", "md", "text"], ["text/plain", "txt", "text"],
      ["text/csv", "csv", "delimited"], ["application/json", "json", "json"],
    ]);
    // Each row's MIME and extension are ones intake binds, and every intake format has a row.
    for (const item of native) {
      const source = textSourceInputs[item.extensions[0] as (typeof nativeTextIntakeFormats)[number]];
      expect(source.mimeTypes as readonly string[]).toContain(item.mime);
    }
    expect(native.map((item) => item.extensions[0])).toEqual([...nativeTextIntakeFormats]);
    expect(live.entries.filter((item) => !native.includes(item))).toEqual(shippedEntries(false));
  });
});
