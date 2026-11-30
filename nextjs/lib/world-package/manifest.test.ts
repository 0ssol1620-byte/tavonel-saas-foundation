import { readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checkManifestRules, parseWorldPackageManifest, type ManifestFacts } from "./manifest";
import {
  COMPILER_MODES, GATE_STATUSES, LIFECYCLE_STATES, ORIGIN_KINDS, PACKAGE_KINDS, PERMITTED_USES, REDISTRIBUTION, RIGHTS_PUBLICATION,
  SUPPORTED_ONTOLOGY_VERSIONS, TRUST_LEVELS, UPDATE_POLICIES,
} from "./types";
import type { PackageKind, WorldPackageManifestV1 } from "./types";
import { CHUNKS_JSONL, canonicalJsonText, fixtureSha256, manifestTemplate } from "./fixtures/build";

const here = (name: string) => new URL(name, import.meta.url);
const schema = JSON.parse(readFileSync(here("./manifest.v1.schema.json"), "utf8")) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const template = (kind: PackageKind) => manifestTemplate(kind, fixtureSha256(CHUNKS_JSONL));
const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

const FACTS: Record<PackageKind, ManifestFacts> = {
  full: { signer: "tavonel", tavonelSigned: true, exportLifecycle: "candidate", readerVersion: "1.0.0", supportedOntologies: SUPPORTED_ONTOLOGY_VERSIONS, acceptKinds: PACKAGE_KINDS, now: new Date("2026-11-30T12:00:00.000Z") },
  catalog: { signer: "tavonel", tavonelSigned: true, exportLifecycle: "active", readerVersion: "1.0.0", supportedOntologies: SUPPORTED_ONTOLOGY_VERSIONS, acceptKinds: PACKAGE_KINDS, now: new Date("2026-11-30T12:00:00.000Z") },
  local: { signer: "local-device", tavonelSigned: false, exportLifecycle: "candidate", readerVersion: "1.0.0", supportedOntologies: SUPPORTED_ONTOLOGY_VERSIONS, acceptKinds: PACKAGE_KINDS, now: new Date("2026-11-30T12:00:00.000Z") },
};

const codes = (failures: ReadonlyArray<{ code: string }>) => failures.map((failure) => failure.code);
const rules = (manifest: WorldPackageManifestV1, facts: ManifestFacts) => codes(checkManifestRules(manifest, facts));
// The test mutates through `any` the way a hostile producer would; the parser has to refuse what the types would not allow.
const mutate = (kind: PackageKind, edit: (manifest: any) => void) => { const manifest = clone(template(kind)); edit(manifest); return manifest; }; // eslint-disable-line @typescript-eslint/no-explicit-any

describe("golden manifests", () => {
  for (const kind of PACKAGE_KINDS) {
    it(`${kind}: the committed example is exactly what the producer template writes, and it parses clean`, () => {
      const path = here(`./fixtures/world-package.${kind}.example.json`);
      const expected = canonicalJsonText(template(kind));
      if (process.env.WORLD_PACKAGE_UPDATE_GOLDEN === "1") writeFileSync(path, expected);
      // A Windows checkout with autocrlf turns the committed LF into CRLF; the content is what is golden.
      expect(readFileSync(path, "utf8").replaceAll("\r\n", "\n")).toBe(expected);
      const parsed = parseWorldPackageManifest(JSON.parse(expected));
      expect(parsed.failures).toEqual([]);
      expect(rules(parsed.manifest as WorldPackageManifestV1, FACTS[kind])).toEqual([]);
    });
  }
});

describe("JSON Schema and the hand-written shape check agree", () => {
  it("same required fields, same properties, same vocabularies", () => {
    const example = template("full") as unknown as Record<string, unknown>;
    expect([...schema.required].sort()).toEqual(Object.keys(example).sort());
    expect(Object.keys(schema.properties).sort()).toEqual([...Object.keys(example), "extensions"].sort());
    const enumOf = (node: any) => [...node.enum]; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(enumOf(schema.properties.kind)).toEqual([...PACKAGE_KINDS]);
    expect(enumOf(schema.properties.compiler.properties.mode)).toEqual([...COMPILER_MODES]);
    expect(enumOf(schema.properties.provenance.properties.origin)).toEqual([...ORIGIN_KINDS]);
    expect(enumOf(schema.properties.trust.properties.level)).toEqual([...TRUST_LEVELS]);
    expect(enumOf(schema.properties.trust.properties.gates.items.properties.status)).toEqual([...GATE_STATUSES]);
    expect(enumOf(schema.properties.lifecycle.properties.state)).toEqual([...LIFECYCLE_STATES]);
    const licence = schema.properties.licence.anyOf[1];
    expect(enumOf(licence.properties.permittedUse.items)).toEqual([...PERMITTED_USES]);
    expect(enumOf(licence.properties.redistribution)).toEqual([...REDISTRIBUTION]);
    expect(enumOf(schema.properties.rights.items.properties.publication)).toEqual([...RIGHTS_PUBLICATION]);
    expect(enumOf(schema.properties.mounting.properties.updatePolicy)).toEqual([...UPDATE_POLICIES]);
  });

  it("every object in the schema refuses unknown fields, except the extensions bag", () => {
    const open: string[] = [];
    const walk = (node: any, path: string) => { // eslint-disable-line @typescript-eslint/no-explicit-any
      if (!node || typeof node !== "object") return;
      if (node.type === "object" && node.properties && node.additionalProperties !== false) open.push(path);
      for (const [key, value] of Object.entries(node)) walk(value, `${path}.${key}`);
    };
    walk(schema, "$");
    expect(open).toEqual([]);
    expect(schema.properties.extensions.propertyNames.pattern).toBe("^x-[a-z0-9.-]{1,60}$");
  });

  it("the const fields are the same constants", () => {
    expect(schema.properties.schema.const).toBe("tavonel.world-package.v1");
    expect(schema.properties.mounting.properties.readOnly.const).toBe(true);
    expect(schema.properties.trust.properties.gates.items.properties.calibrated.const).toBe(false);
  });
});

describe("shape refusals", () => {
  const refuses = (kind: PackageKind, edit: (manifest: any) => void, code: string) => { // eslint-disable-line @typescript-eslint/no-explicit-any
    const result = parseWorldPackageManifest(mutate(kind, edit));
    expect(result.manifest).toBeNull();
    expect(codes(result.failures)).toContain(code);
  };

  it("refuses what is not an object, and a schema it does not know", () => {
    expect(codes(parseWorldPackageManifest(null).failures)).toEqual(["FIELD_INVALID"]);
    expect(codes(parseWorldPackageManifest([]).failures)).toEqual(["FIELD_INVALID"]);
    refuses("full", (m) => { m.schema = "tavonel.world-package.v2"; }, "SCHEMA_UNSUPPORTED");
  });

  it("unknown field policy: refused anywhere, allowed only as x- extensions under 16 KiB", () => {
    refuses("full", (m) => { m.surprise = true; }, "UNKNOWN_FIELD");
    refuses("full", (m) => { m.trust.verifiedBy = "me"; }, "UNKNOWN_FIELD");
    refuses("catalog", (m) => { m.licence.warranty = "none"; }, "UNKNOWN_FIELD");
    refuses("full", (m) => { m.provenance.tools = [{ name: "a", version: "1", extra: 1 }]; }, "UNKNOWN_FIELD");
    refuses("full", (m) => { m.extensions = { "no-prefix": 1 }; }, "EXTENSIONS_INVALID");
    refuses("full", (m) => { m.extensions = { "x-big": "a".repeat(20_000) }; }, "EXTENSIONS_INVALID");
    refuses("full", (m) => { m.extensions = []; }, "EXTENSIONS_INVALID");
    expect(parseWorldPackageManifest(mutate("full", (m) => { m.extensions = { "x-acme.note": { any: ["json"] } }; })).failures).toEqual([]);
  });

  it("requires every field and checks its form", () => {
    for (const field of Object.keys(template("full"))) {
      if (field === "schema") continue;
      refuses("full", (m) => { delete m[field]; }, "FIELD_MISSING");
    }
    refuses("full", (m) => { m.kind = "premium"; }, "FIELD_INVALID");
    refuses("full", (m) => { m.worldId = "A"; }, "FIELD_INVALID");
    refuses("full", (m) => { m.title = "bad‮title"; }, "FIELD_INVALID");
    refuses("full", (m) => { m.language = []; }, "FIELD_INVALID");
    refuses("full", (m) => { m.createdAt = "2026-11-29"; }, "FIELD_INVALID");
    refuses("full", (m) => { m.createdAt = "2026-02-31T00:00:00.000Z"; }, "FIELD_INVALID");
    refuses("full", (m) => { m.collectionId = "collection-123"; }, "FIELD_INVALID");
    refuses("full", (m) => { m.manifestDigest = "sha256:ABC"; }, "FIELD_INVALID");
    refuses("full", (m) => { m.ontology.model = "other"; }, "FIELD_INVALID");
    refuses("full", (m) => { m.compatibility.minReader = "1.0"; }, "FIELD_INVALID");
    refuses("full", (m) => { m.compiler.ocr = "ocr-anything"; }, "FIELD_INVALID");
    refuses("full", (m) => { m.trust.verified = "yes"; }, "FIELD_INVALID");
    refuses("full", (m) => { m.limits.entries = 0; }, "FIELD_INVALID");
    refuses("full", (m) => { m.evidenceIndex.path = "../chunks.jsonl"; }, "FIELD_INVALID");
    refuses("catalog", (m) => { m.licence.termsUrl = "http://example.test/terms"; }, "FIELD_INVALID");
    refuses("catalog", (m) => { m.licence.permittedUse = ["read", "resell"]; }, "FIELD_INVALID");
    refuses("catalog", (m) => { m.licence.permittedUse = []; }, "FIELD_INVALID");
    // A licence block with no pinned terms is not a licence, whether the digest is null or absent.
    refuses("catalog", (m) => { m.licence.termsSha256 = null; }, "FIELD_INVALID");
    refuses("catalog", (m) => { m.licence.termsUrl = null; m.licence.termsSha256 = null; }, "FIELD_INVALID");
    refuses("catalog", (m) => { delete m.licence.termsSha256; }, "FIELD_MISSING");
  });

  it("a gate cannot claim to be calibrated, and a mount cannot be writable", () => {
    refuses("full", (m) => { m.trust.gates[0].calibrated = true; }, "FIELD_INVALID");
    refuses("full", (m) => { m.mounting.readOnly = false; }, "FIELD_INVALID");
  });
});

describe("rules across fields", () => {
  const rejects = (kind: PackageKind, edit: (manifest: any) => void, code: string, facts: Partial<ManifestFacts> = {}) => { // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(rules(mutate(kind, edit), { ...FACTS[kind], ...facts })).toContain(code);
  };

  it("refuses a kind the caller did not accept", () => {
    rejects("full", () => {}, "KIND_NOT_ACCEPTED", { acceptKinds: ["local"] });
  });

  it("kind, origin, builder and trust tell one story", () => {
    rejects("local", (m) => { m.provenance.origin = "tavonel-compiled"; }, "KIND_ORIGIN_MISMATCH");
    rejects("local", (m) => { m.compiler.mode = "core-v2"; }, "KIND_ORIGIN_MISMATCH");
    rejects("full", (m) => { m.provenance.origin = "local-compiled"; }, "KIND_ORIGIN_MISMATCH");
    rejects("full", (m) => { m.trust.level = "LOCAL_UNVERIFIED"; m.trust.verified = false; m.trust.gates = []; }, "KIND_ORIGIN_MISMATCH");
    rejects("full", (m) => { m.compiler.mode = "local-v0"; m.compiler.ocr = "none"; }, "TRUST_COMPILER_MISMATCH");
    rejects("full", (m) => { m.provenance.origin = "contributed"; }, "TRUST_COMPILER_MISMATCH");
    rejects("full", (m) => { m.trust.level = "CONTRIBUTED_REVIEWED"; }, "TRUST_COMPILER_MISMATCH");
    rejects("local", (m) => { m.compiler.ocr = "cloud-gpu"; }, "TRUST_COMPILER_MISMATCH");
  });

  it("a reviewed contribution is TAVONEL-signed, built by local-v0, and still not TAVONEL_COMPILED", () => {
    const reviewed = mutate("full", (m) => {
      m.provenance.origin = "contributed"; m.compiler.mode = "local-v0"; m.compiler.ocr = "none"; m.trust.level = "CONTRIBUTED_REVIEWED";
    });
    expect(rules(reviewed, FACTS.full)).toEqual([]);
    expect(rules(reviewed, { ...FACTS.full, tavonelSigned: false, signer: "local-device" })).toContain("TRUST_NOT_BACKED_BY_SIGNATURE");
  });

  it("status rules: a LOCAL_UNVERIFIED package never claims active, verified, a passed gate, or a TAVONEL signer", () => {
    rejects("local", (m) => { m.lifecycle.state = "active"; }, "STATUS_LIE");
    rejects("local", (m) => { m.trust.verified = true; }, "STATUS_LIE");
    rejects("local", (m) => { m.trust.gates = [{ name: "schema-valid", status: "passed", calibrated: false }]; }, "STATUS_LIE");
    rejects("local", (m) => { m.trust.gates = [{ name: "schema-valid", status: "failed", calibrated: false }]; }, "STATUS_LIE");
    rejects("local", () => {}, "TRUST_SIGNER_MISMATCH", { signer: "tavonel", tavonelSigned: true });
    expect(rules(mutate("local", (m) => { m.trust.gates = [{ name: "schema-valid", status: "not_run", calibrated: false }]; }), FACTS.local)).toEqual([]);
  });

  it("a trust label above LOCAL_UNVERIFIED needs a verified TAVONEL signature behind it", () => {
    rejects("full", () => {}, "TRUST_NOT_BACKED_BY_SIGNATURE", { signer: "local-device", tavonelSigned: false });
    rejects("full", () => {}, "TRUST_NOT_BACKED_BY_SIGNATURE", { signer: "none", tavonelSigned: false });
  });

  it("lifecycle may not outrun the signed envelope", () => {
    rejects("catalog", () => {}, "LIFECYCLE_CONFLICT", { exportLifecycle: "candidate" });
    rejects("full", (m) => { m.lifecycle.state = "active"; }, "LIFECYCLE_CONFLICT", { exportLifecycle: "candidate" });
    rejects("full", () => {}, "LIFECYCLE_CONFLICT", { exportLifecycle: "active" });
    expect(rules(mutate("full", () => {}), { ...FACTS.full, exportLifecycle: "review_required" })).toEqual([]);
    expect(rules(mutate("catalog", (m) => { m.lifecycle.state = "withdrawn"; }), { ...FACTS.catalog, exportLifecycle: "active" })).toEqual([]);
  });

  it("a catalog World carries licence, rights, a release binding, and nothing private", () => {
    rejects("catalog", (m) => { m.licence = null; }, "LICENCE_MISSING");
    rejects("catalog", (m) => { m.rights = []; }, "RIGHTS_MISSING");
    rejects("catalog", (m) => { m.rights[0].publication = "private"; }, "RIGHTS_PRIVATE_IN_CATALOG");
    rejects("catalog", (m) => { m.releaseId = null; }, "RELEASE_BINDING_MISSING");
    rejects("catalog", (m) => { m.snapshotHash = null; }, "RELEASE_BINDING_MISSING");
    rejects("full", (m) => { m.releaseId = "example-release-1"; }, "FIELD_INVALID");
  });

  it("licence contradictions are refused", () => {
    rejects("catalog", (m) => { m.licence.permittedUse = ["read", "training"]; }, "LICENCE_INCONSISTENT");
    rejects("catalog", (m) => { m.licence.permittedUse = ["read", "benchmark"]; }, "LICENCE_INCONSISTENT");
    rejects("catalog", (m) => { m.licence.permittedUse = ["read", "read"]; }, "LICENCE_INCONSISTENT");
    // Training allowed is a legal statement, not a contradiction, when the flag does not forbid it.
    expect(rules(mutate("catalog", (m) => { m.licence.noTrainingUse = false; m.licence.permittedUse = ["read", "training"]; }), FACTS.catalog)).toEqual([]);
  });

  it("mounting: only a catalog World mounts, and export needs a licence that allows it", () => {
    rejects("full", (m) => { m.mounting.mountable = true; }, "MOUNTING_INCONSISTENT");
    rejects("catalog", (m) => { m.licence.redistribution = "none"; m.mounting.exportable = true; }, "MOUNTING_INCONSISTENT");
    rejects("full", (m) => { m.mounting.exportable = true; }, "MOUNTING_INCONSISTENT");
    expect(rules(mutate("catalog", (m) => { m.licence.redistribution = "as-stated"; m.mounting.exportable = true; }), FACTS.catalog)).toEqual([]);
  });

  it("a clock or reader version that is not a real value fails closed instead of comparing false", () => {
    rejects("full", () => {}, "FIELD_INVALID", { now: new Date(Number.NaN) });
    rejects("full", () => {}, "COMPATIBILITY_UNSUPPORTED", { readerVersion: "not-a-version" });
    rejects("full", (m) => { m.compatibility.maxReaderMajor = 1; }, "COMPATIBILITY_UNSUPPORTED", { readerVersion: "x.y.z" });
  });

  it("ontology, compatibility, limits and dates", () => {
    rejects("full", (m) => { m.ontology.version = "contracts-pack@2.0.0"; }, "ONTOLOGY_UNSUPPORTED");
    rejects("full", (m) => { m.compatibility.minReader = "2.0.0"; }, "COMPATIBILITY_UNSUPPORTED");
    rejects("full", (m) => { m.compatibility.minReader = "1.1.0"; }, "COMPATIBILITY_UNSUPPORTED");
    rejects("full", (m) => { m.compatibility.maxReaderMajor = 1; }, "COMPATIBILITY_UNSUPPORTED", { readerVersion: "2.0.0" });
    rejects("full", (m) => { m.limits.entries = 5000; }, "LIMITS_EXCEEDED");
    rejects("full", (m) => { m.limits.uncompressedBytes = 300 * 1024 * 1024; }, "LIMITS_EXCEEDED");
    rejects("full", (m) => { m.asOf = "2026-12-01T00:00:00.000Z"; }, "FIELD_INVALID");
    rejects("full", (m) => { m.createdAt = "2026-12-30T00:00:00.000Z"; }, "FIELD_INVALID");
  });
});
