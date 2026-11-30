import { createPublicKey, verify as cryptoVerify } from "node:crypto";
import { evaluateClassification, type EvalDoc, type EvalOptions, type EvalPrediction, type EvalReport } from "./library-eval";
import {
  GOLD_MANIFEST_SCHEMA, GOLD_SET_REQUIREMENTS, canonicalJson, fingerprintOfPublicKey, goldSigningBytes, type GoldDocument, type GoldManifest,
} from "./library-eval-manifest";
import { TRUSTED_GOLD_KEYS, type TrustedGoldKey } from "./library-eval-trusted-keys";

/*
  W35-06: the verifier and judge behind the public gate (library-eval-gate.ts). They take NO registry: the only keys they can
  see are TRUSTED_GOLD_KEYS, which ships empty. There is no test hook, no environment switch and no registry parameter in this
  file; the tests of the logic replace the trusted-keys MODULE (vi.mock), which leaves nothing behind in shipped code.

  The manifest is read ONCE. It is canonicalised (every property read a single time), parsed back into a plain copy and frozen;
  signature, trust, structure and the judgement all use that one copy, so what was verified is what is judged.
*/

const DIGEST = /^sha256:[0-9a-f]{64}$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const nonEmpty = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
/** signedAt is the signer's own claim: it must be a full ISO-8601 time, not before this floor, and not later than the clock plus the skew. */
const ISO_TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)$/;
const EARLIEST_PLAUSIBLE = Date.parse("2020-01-01T00:00:00Z");
const CLOCK_SKEW_MS = 5 * 60_000;

type Verdict = { ok: boolean; reasons: string[] };

const deepFreeze = <T,>(value: T): T => {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as object)) deepFreeze(child);
  }
  return value;
};
/** One read of every property (canonicalJson), then a plain frozen copy. Throws on a circular or non-serialisable value. */
const snapshot = (manifest: unknown): GoldManifest => deepFreeze(JSON.parse(canonicalJson(manifest)) as GoldManifest);

/** Signature, key trust and structure of a manifest, read once. A manifest whose signature does not verify is judged on that alone. */
export function verifyManifest(manifest: unknown): Verdict {
  try {
    return verifySnapshot(snapshot(manifest));
  } catch {
    return { ok: false, reasons: ["manifest_unreadable"] };
  }
}

function verifySnapshot(manifest: GoldManifest): Verdict {
  const refuse = (...reasons: string[]): Verdict => ({ ok: false, reasons });
  const registry: readonly TrustedGoldKey[] = TRUSTED_GOLD_KEYS;
  try {
    if (!isObject(manifest) || manifest.schema !== GOLD_MANIFEST_SCHEMA) return refuse("manifest_schema_invalid");
    if (registry.length === 0) return refuse("trusted_key_registry_empty");

    const signature = manifest.signature as unknown;
    if (!isObject(signature) || typeof signature.algorithm !== "string" || typeof signature.keyId !== "string" || typeof signature.value !== "string") {
      return refuse("manifest_unsigned");
    }
    if (signature.algorithm !== "ed25519") return refuse("signature_algorithm_unsupported");
    if (manifest.signerKeyId !== signature.keyId) return refuse("manifest_signature_invalid");

    const entries = registry.filter((entry) => entry.keyId === signature.keyId);
    if (entries.length === 0) return refuse("signing_key_untrusted");
    if (entries.some((entry) => entry.status === "revoked")) return refuse("signing_key_revoked");
    if (entries.length !== 1 || entries[0]!.status !== "active") return refuse("signing_key_untrusted");
    const entry = entries[0]!;

    let publicKey;
    try {
      // A private-key PEM would also parse as a public key in node; only a public-key PEM is a registry entry.
      if (!/-----BEGIN PUBLIC KEY-----/.test(entry.publicKeyPem) || /PRIVATE/.test(entry.publicKeyPem)) return refuse("trusted_key_invalid");
      publicKey = createPublicKey(entry.publicKeyPem);
      if (publicKey.asymmetricKeyType !== "ed25519") return refuse("trusted_key_invalid");
    } catch {
      return refuse("trusted_key_invalid");
    }
    if (entry.fingerprintSha256 !== fingerprintOfPublicKey(publicKey)) return refuse("trusted_key_fingerprint_mismatch");

    let signatureOk = false;
    try {
      signatureOk = BASE64.test(signature.value) && cryptoVerify(null, goldSigningBytes(manifest), publicKey, Buffer.from(signature.value, "base64"));
    } catch (error) {
      if (error instanceof RangeError || error instanceof TypeError) throw error; // unreadable manifest, below
      signatureOk = false;
    }
    if (!signatureOk) return refuse("manifest_signature_invalid");

    const signedAt = typeof manifest.signedAt === "string" ? Date.parse(manifest.signedAt) : Number.NaN;
    const bound = (value: string | null) => (value === null ? null : Date.parse(value));
    const [from, until] = [bound(entry.notBefore), bound(entry.notAfter)];
    if (Number.isNaN(signedAt) || Number.isNaN(from) || Number.isNaN(until) || (from !== null && signedAt < from) || (until !== null && signedAt > until)) {
      return refuse("signing_key_outside_validity");
    }
    const revokedAt = entry.revokedAt === undefined || entry.revokedAt === null ? null : Date.parse(entry.revokedAt);
    if (revokedAt !== null && (Number.isNaN(revokedAt) || signedAt >= revokedAt)) return refuse("signing_key_revoked");
    if (!ISO_TIME.test(manifest.signedAt) || signedAt < EARLIEST_PLAUSIBLE) return refuse("signed_at_implausible");
    if (signedAt > Date.now() + CLOCK_SKEW_MS) return refuse("signed_at_in_future");
    return structure(manifest);
  } catch {
    return refuse("manifest_unreadable");
  }
}

/** The manifest's own claims, once its signature is trusted. */
function structure(manifest: GoldManifest): Verdict {
  const reasons: string[] = [];
  if (manifest.provenance !== "human_gold") reasons.push("gold_not_human_labelled");
  if (!nonEmpty(manifest.labellerInstructions?.ref) || !DIGEST.test(manifest.labellerInstructions?.sha256 ?? "")) reasons.push("labeller_instructions_missing");
  if (manifest.rights?.cleared !== true || !nonEmpty(manifest.rights?.referenceId)) reasons.push("sources_not_rights_cleared");

  const documents: readonly GoldDocument[] = Array.isArray(manifest.documents) ? manifest.documents : [];
  const a = manifest.agreement;
  const agreementValid = !!a && nonEmpty(a.metric) && typeof a.value === "number" && Number.isFinite(a.value) && a.value >= -1 && a.value <= 1
    && Number.isInteger(a.annotators) && a.annotators >= GOLD_SET_REQUIREMENTS.minAnnotators
    && Number.isInteger(a.docsDoubleLabelled) && a.docsDoubleLabelled >= 1 && a.docsDoubleLabelled <= documents.length;
  if (!agreementValid) reasons.push("agreement_missing");
  else {
    if (a.value < GOLD_SET_REQUIREMENTS.agreementMin) reasons.push("agreement_below_floor");
    if (a.docsDoubleLabelled < Math.ceil(documents.length * GOLD_SET_REQUIREMENTS.doubleLabelledShareMin - 1e-9)) reasons.push("double_labelled_below_minimum");
  }

  const strata = manifest.strata;
  const languages = Array.isArray(strata?.language) ? strata.language : [];
  const domains = Array.isArray(strata?.domain) ? strata.domain : [];
  const strataDefined = DIGEST.test(strata?.definitionSha256 ?? "") && languages.length > 0 && domains.length > 0 && [...languages, ...domains].every(nonEmpty);
  if (!strataDefined) reasons.push("u31_strata_undefined");
  const minimum = strata?.minDocsPerStratum;
  if (strataDefined && !(Number.isInteger(minimum) && minimum >= GOLD_SET_REQUIREMENTS.minDocsPerStratum)) reasons.push("stratum_minimum_below_floor");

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

export type AcceptanceInput = Readonly<{
  docs: readonly EvalDoc[];
  preds: readonly EvalPrediction[];
  /** The signed gold-set manifest. Provenance, rights, instructions, strata, agreement and the documents' content digests come from here and nowhere else. */
  manifest: GoldManifest;
  options?: Pick<EvalOptions, "isCritical">;
}>;
export type AcceptanceResult = { verdict: "BLOCKED" | "FAIL" | "PASS"; reasons: string[]; report: EvalReport | null };

export function judgeManifest(input: AcceptanceInput): AcceptanceResult {
  const blocked = (...reasons: string[]): AcceptanceResult => ({ verdict: "BLOCKED", reasons, report: null });
  let manifest: GoldManifest;
  try {
    manifest = snapshot(input.manifest);
  } catch {
    return blocked("manifest_unreadable");
  }
  const checked = verifySnapshot(manifest);
  if (!checked.ok) return blocked(...checked.reasons);
  const manifestDocs = new Map(manifest.documents.map((d) => [d.id, d]));
  const sameDocs = input.docs.length === manifestDocs.size && new Set(input.docs.map((d) => d.id)).size === input.docs.length && input.docs.every((doc) => {
    const m = manifestDocs.get(doc.id);
    return m !== undefined && m.language === doc.language && m.domain === doc.domain && m.gold.length === doc.gold.length && m.gold.every((label, at) => label === doc.gold[at]);
  });
  if (!sameDocs) return blocked("eval_docs_differ_from_manifest");
  const report = evaluateClassification(input.docs, input.preds, { ...input.options, minStratumDocs: manifest.strata.minDocsPerStratum });
  if (report.duplicatePredictionIds.length > 0 || report.extraPredictionIds.length > 0) return { ...blocked("duplicate_or_extra_predictions"), report };
  // A prediction answers for the content it was produced from: no digest, or another digest, and it is not evidence about this gold document.
  const binding: string[] = [];
  if (input.preds.some((p) => typeof p.contentSha256 !== "string")) binding.push("prediction_content_unbound");
  if (input.preds.some((p) => typeof p.contentSha256 === "string" && p.contentSha256 !== manifestDocs.get(p.id)?.contentSha256)) binding.push("prediction_content_mismatch");
  if (binding.length > 0) return { ...blocked(...binding), report };
  const failed: string[] = [];
  if (report.accepted.macroF1 === null || report.accepted.macroF1 < GOLD_SET_REQUIREMENTS.macroF1AcceptedMin) failed.push("macro_f1_below_target");
  if (report.coverage === null || report.coverage < GOLD_SET_REQUIREMENTS.coverageMin) failed.push("coverage_below_target");
  if (report.criticalWrong.count > GOLD_SET_REQUIREMENTS.criticalWrongMax) failed.push("critical_wrong_type_present");
  return { verdict: failed.length === 0 ? "PASS" : "FAIL", reasons: failed, report };
}
