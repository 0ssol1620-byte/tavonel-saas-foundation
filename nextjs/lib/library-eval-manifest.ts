import { createHmac, timingSafeEqual } from "node:crypto";

/*
  W35-06: the gold-set manifest, and the only thing the acceptance gate (judgeAcceptance) believes.

  A gold set is not a flag a caller passes in. It is a manifest object that names its documents (unique id AND
  distinct content digest), its labeller instructions (reference + digest), its rights clearance (reference),
  its strata (definition digest, minimum documents per stratum), its inter-annotator agreement, and its
  provenance, all under one HMAC seal made with a key the repository does not contain. Changing any field,
  provenance included, breaks the seal; a seal made with the repo-known synthetic key is refused outright.

  What this protects against, and what it does not: a relabelled synthetic corpus, duplicated ids or contents,
  tiny strata, a missing agreement figure and a hand-edited manifest are all refused here. Someone who holds
  the real key can still seal whatever they like: custody of that key (the owner's, supplied at judging time)
  is the authenticity root, not this file. Nothing in the repository holds that key.
*/

export const GOLD_MANIFEST_SCHEMA = "tavonel.gold_manifest.v1";

export const GOLD_SET_REQUIREMENTS = {
  documents: 500,
  macroF1AcceptedMin: 0.9,
  coverageMin: 0.85,
  criticalWrongMax: 0,
  minDocsPerStratum: 30,
  minAnnotators: 2,
  needs: [
    "500 distinct stratified human-labelled documents (gold labels by people, not by this classifier or any model), unique ids and distinct content digests",
    "rights-cleared sources (written permission to copy and label each document, with a clearance reference)",
    "labeller instructions (label definitions, multi-label and unknown rules, adjudication procedure) with a reference and a digest",
    "U31 strata definition (language and domain strata, a definition digest, at least 30 documents per stratum)",
    "inter-annotator agreement (metric, value, at least 2 annotators, number of double-labelled documents)",
    "a signed manifest binding all of the above, sealed with the owner's key",
  ],
} as const;

/** Public on purpose: the synthetic fixtures are sealed with it, and a manifest sealed with it can never be accepted. */
export const SYNTHETIC_SEAL_KEY = "tavonel-w35-06-synthetic-fixture-key-not-a-secret";

export type GoldDocument = Readonly<{ id: string; contentSha256: string; language: string; domain: string; gold: readonly string[] }>;
export type GoldManifestBody = Readonly<{
  schema: string;
  provenance: "human_gold" | "synthetic";
  labellerInstructions: Readonly<{ ref: string; sha256: string }>;
  rights: Readonly<{ cleared: boolean; referenceId: string }>;
  strata: Readonly<{ definitionSha256: string; minDocsPerStratum: number; language: readonly string[]; domain: readonly string[] }>;
  documents: readonly GoldDocument[];
  agreement: Readonly<{ metric: string; value: number; annotators: number; docsDoubleLabelled: number }> | null;
}>;
export type GoldManifest = GoldManifestBody & Readonly<{ seal: string }>;

const DIGEST = /^sha256:[0-9a-f]{64}$/;
const SEAL = /^hmac-sha256:[0-9a-f]{64}$/;

/** JSON with object keys sorted at every level: the same content always has the same bytes. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

const sealOf = (body: unknown, key: string) => `hmac-sha256:${createHmac("sha256", key).update(canonicalJson(body)).digest("hex")}`;

export function sealGoldManifest(body: GoldManifestBody, key: string): GoldManifest {
  return { ...body, seal: sealOf(body, key) };
}

const nonEmpty = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;

/**
 * Structural verification. Returns every reason the manifest cannot back an acceptance; `ok` only when there is none.
 * A manifest whose seal does not verify is judged on that alone: its content is not trusted enough to describe.
 */
export function verifyGoldManifest(manifest: GoldManifest, key: string): { ok: boolean; reasons: string[] } {
  const refuse = (...reasons: string[]) => ({ ok: false, reasons });
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest) || manifest.schema !== GOLD_MANIFEST_SCHEMA) return refuse("manifest_schema_invalid");
  if (!nonEmpty(key)) return refuse("manifest_key_missing");
  if (key === SYNTHETIC_SEAL_KEY) return refuse("synthetic_seal_key");
  const { seal, ...body } = manifest;
  const expected = sealOf(body, key);
  if (typeof seal !== "string" || !SEAL.test(seal) || !timingSafeEqual(Buffer.from(seal), Buffer.from(expected))) return refuse("manifest_digest_invalid");

  const reasons: string[] = [];
  if (body.provenance !== "human_gold") reasons.push("gold_not_human_labelled");
  if (!nonEmpty(body.labellerInstructions?.ref) || !DIGEST.test(body.labellerInstructions?.sha256 ?? "")) reasons.push("labeller_instructions_missing");
  if (body.rights?.cleared !== true || !nonEmpty(body.rights?.referenceId)) reasons.push("sources_not_rights_cleared");
  const a = body.agreement;
  if (!a || !nonEmpty(a.metric) || typeof a.value !== "number" || !Number.isFinite(a.value) || a.value < -1 || a.value > 1
    || !Number.isInteger(a.annotators) || a.annotators < GOLD_SET_REQUIREMENTS.minAnnotators
    || !Number.isInteger(a.docsDoubleLabelled) || a.docsDoubleLabelled < 1 || a.docsDoubleLabelled > (Array.isArray(body.documents) ? body.documents.length : 0)) {
    reasons.push("agreement_missing");
  }

  const strata = body.strata;
  const languages = Array.isArray(strata?.language) ? strata.language : [];
  const domains = Array.isArray(strata?.domain) ? strata.domain : [];
  const strataDefined = DIGEST.test(strata?.definitionSha256 ?? "") && languages.length > 0 && domains.length > 0
    && [...languages, ...domains].every(nonEmpty);
  if (!strataDefined) reasons.push("u31_strata_undefined");
  const minimum = strata?.minDocsPerStratum;
  if (strataDefined && !(Number.isInteger(minimum) && minimum >= GOLD_SET_REQUIREMENTS.minDocsPerStratum)) reasons.push("stratum_minimum_below_floor");

  const documents: readonly GoldDocument[] = Array.isArray(body.documents) ? body.documents : [];
  const wellFormed = documents.every((d) => d && nonEmpty(d.id) && DIGEST.test(d.contentSha256 ?? "") && nonEmpty(d.language) && nonEmpty(d.domain)
    && Array.isArray(d.gold) && d.gold.length > 0 && d.gold.every(nonEmpty));
  if (!wellFormed) reasons.push("manifest_document_invalid");
  else {
    const ids = new Set(documents.map((d) => d.id));
    const contents = new Set(documents.map((d) => d.contentSha256));
    if (ids.size !== documents.length) reasons.push("gold_ids_not_unique");
    if (contents.size !== documents.length) reasons.push("gold_content_not_distinct");
    if (Math.min(ids.size, contents.size) < GOLD_SET_REQUIREMENTS.documents) reasons.push("gold_set_below_500_distinct_documents");
    if (strataDefined) {
      if (documents.some((d) => !languages.includes(d.language) || !domains.includes(d.domain))) reasons.push("document_outside_strata");
      const floor = Number.isInteger(minimum) ? minimum : GOLD_SET_REQUIREMENTS.minDocsPerStratum;
      for (const [dimension, names] of [["language", languages], ["domain", domains]] as const) {
        for (const name of names) {
          if (documents.filter((d) => d[dimension] === name).length < floor) reasons.push(`stratum_below_minimum:${dimension}:${name}`);
        }
      }
    }
  }
  return { ok: reasons.length === 0, reasons };
}
