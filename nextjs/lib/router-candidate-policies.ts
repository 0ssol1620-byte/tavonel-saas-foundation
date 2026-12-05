/*
  Candidate routing policies for the page-router SHADOW (ADR-012 section 5, WO-RTR-FND-2). Pure.

  A policy maps PRE-READ features (known before any reader runs, and the same for every reader) to the route it
  WOULD choose. Nothing here executes a reader or a model: the choice is recorded beside the incumbent and read by
  nobody, so the shadow keeps zero authority. This is not a second-reader stage (register entry
  tech_ibm_sequential_inference stays DESIGN_AROUND): no policy runs a model and compares its output with another's.

  Never an input: page class, conflicts, reasons or any other output of the incumbent reader (post-read), and no scalar
  quality score. No threshold appears here; a policy with a threshold would be uncalibrated and is not added until a
  same-condition receipt names its corpus. INTERNAL ONLY: never a public DTO, route or client bundle.
*/

export const ABSTAIN = "abstain";

/** A feature absent from the object was not measured. Never filled with a guess. */
export type PreReadFeatures = {
  /** From the sanitized object's own name (sanitized.pdf). The upload's declared type is not on the listing. */
  media_type?: "application/pdf";
  /** present | absent, from a text-layer census. Not read on the compile path today (another object per document). */
  text_layer?: "present" | "absent";
  /** ISO-639 hint, only if a prior stage recorded one. Not read today. */
  language_hint?: string;
};

export type CandidateChoices = Record<string, string>;

type Policy = { id: string; choose: (features: PreReadFeatures) => string };

/** ids and their routes are the evidence table's route vocabulary plus ABSTAIN. */
export const CANDIDATE_POLICIES: readonly Policy[] = Object.freeze([
  // The page-level rule the OCR worker already applies, lifted to document level: needs the text-layer census.
  { id: "pre_text_layer_gate_v1", choose: (f) => (f.media_type !== "application/pdf" || f.text_layer === undefined ? ABSTAIN
    : f.text_layer === "present" ? "native_text" : "rapidocr_raster") },
  // The always-raster alternative: what skipping the native shortcut would do.
  { id: "pre_raster_all_v1", choose: (f) => (f.media_type === "application/pdf" ? "rapidocr_raster" : ABSTAIN) },
]);

/** The features one document is known to have before it is read; null when none is measured. */
export function preReadFeatures(source: { sanitizedKey: string | null }): PreReadFeatures | null {
  const features: PreReadFeatures = {};
  if (source.sanitizedKey !== null && /\/sanitized\.pdf$/.test(source.sanitizedKey)) features.media_type = "application/pdf";
  return Object.keys(features).length === 0 ? null : features;
}

/** Every policy's choice for one document. Pure; a policy that cannot decide on what is known says ABSTAIN. */
export function candidateChoices(features: PreReadFeatures | null): CandidateChoices {
  return Object.fromEntries(CANDIDATE_POLICIES.map((policy) => [policy.id, policy.choose(features ?? {})]));
}
