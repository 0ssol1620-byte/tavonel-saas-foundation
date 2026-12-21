import { createHash, type KeyObject } from "node:crypto";

/*
  W35-06: what a gold-set manifest IS. Types, requirements, canonical bytes and a key fingerprint: nothing here signs,
  holds a key, or decides anything. Verification lives in library-eval-gate-core.ts and trusts only PUBLIC keys listed in
  library-eval-trusted-keys.ts, a registry that ships EMPTY.

  Until the owner registers a labeller public key there, every acceptance is BLOCKED by construction: no manifest the
  repository can build, and none anybody can sign without a registered private key, can pass. Signing keys are never in
  the repository and never arguments to anything here; the tests generate throwaway keypairs at run time.
*/

export const GOLD_MANIFEST_SCHEMA = "tavonel.gold_manifest.v1";

export const GOLD_SET_REQUIREMENTS = {
  documents: 500,
  macroF1AcceptedMin: 0.9,
  coverageMin: 0.85,
  criticalWrongMax: 0,
  minDocsPerStratum: 30,
  minAnnotators: 2,
  /** Lower bound on the inter-annotator agreement value (an UNCALIBRATED default: roughly the usual "tentatively acceptable" alpha); the owner may raise it. */
  agreementMin: 0.67,
  /** Share of the documents that must have been labelled by at least two annotators. */
  doubleLabelledShareMin: 0.1,
  needs: [
    "500 distinct stratified human-labelled documents (gold labels by people, not by this classifier or any model), unique ids and distinct content digests",
    "rights-cleared sources (written permission to copy and label each document, with a clearance reference)",
    "labeller instructions (label definitions, multi-label and unknown rules, adjudication procedure) with a reference and a digest",
    "U31 strata definition (language and domain strata, a definition digest, at least 30 documents per stratum)",
    "inter-annotator agreement (metric, value of at least 0.67, at least 2 annotators, at least 10% of the documents double-labelled)",
    "a signed manifest binding all of the above, signed with the labeller's Ed25519 private key; its public key registered (with fingerprint) in library-eval-trusted-keys.ts by the owner",
  ],
} as const;

export type GoldDocument = Readonly<{ id: string; contentSha256: string; language: string; domain: string; gold: readonly string[] }>;
export type GoldManifestBody = Readonly<{
  schema: string;
  provenance: "human_gold" | "synthetic";
  /** The registered key that signed this manifest; part of the signed bytes. */
  signerKeyId: string;
  /** ISO time of signing; part of the signed bytes; must fall inside the key's validity window. */
  signedAt: string;
  labellerInstructions: Readonly<{ ref: string; sha256: string }>;
  rights: Readonly<{ cleared: boolean; referenceId: string }>;
  strata: Readonly<{ definitionSha256: string; minDocsPerStratum: number; language: readonly string[]; domain: readonly string[] }>;
  /** contentSha256 is the sha256 of the exact text that gets classified (library-methods sha256 form). */
  documents: readonly GoldDocument[];
  agreement: Readonly<{ metric: string; value: number; annotators: number; docsDoubleLabelled: number }> | null;
}>;
export type GoldSignature = Readonly<{ algorithm: string; keyId: string; value: string }>;
export type GoldManifest = GoldManifestBody & Readonly<{ signature: GoldSignature | null }>;

/** JSON with object keys sorted at every level: the same content always has the same bytes. A cyclic value throws at once. */
export function canonicalJson(value: unknown, ancestors: object[] = []): string {
  if (value && typeof value === "object") {
    if (ancestors.includes(value)) throw new TypeError("canonicalJson: circular structure");
    const next = [...ancestors, value];
    if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item, next)).join(",")}]`;
    const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v, next)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** The exact bytes a labeller signs: the canonical JSON of the manifest without its `signature` field. */
export function goldSigningBytes(manifest: GoldManifestBody | GoldManifest): Buffer {
  const { signature: _signature, ...body } = manifest as GoldManifest;
  return Buffer.from(canonicalJson(body), "utf8");
}

/** sha256 (hex) of the SubjectPublicKeyInfo DER of a public key: what the registry pins next to the PEM. */
export function fingerprintOfPublicKey(key: KeyObject): string {
  return createHash("sha256").update(key.export({ type: "spki", format: "der" })).digest("hex");
}
