/*
  Evidence status: what a surface may say about a claim's verification and about its revision, as two
  separate attributes. Design source: the bundle5 excerpt of section 6.5 (Verification Table and Plan Ledger):
    - verification  verified | unresolved | not-evaluated
    - revision      unchanged | changed | unknown
    - scope?, reason?
  "A changed record can be verified at the same time", so the two never share a field, an attribute or a string,
  and neither is computed from the other. "Verified" is not a blanket guarantee of truth: it names what was
  checked (`scope`: a signature, a document's integrity, a source link), and the excerpt leaves the scope
  vocabulary open, so it stays a free string here.

  No frontend inference. The readers below take a whole backend-origin record (SignedProductDemo, the
  compile's own run) and read the field the backend recorded. The word "verified" is produced in exactly
  three places, all in this file: `verificationOfSignedExport` from the backend's own `verified === true`,
  `evidenceStatusOfExportSignature` from a signature verify call's boolean result, and
  `evidenceStatusOfCandidateValidation` from a candidate artifact whose compile validation passed with
  full-rebuild equivalence recorded as passed (equivalence not run, or not recorded at all, is not-evaluated:
  an absent field is not evidence). Nothing else in this repo writes that state:
  lib/v34/evidence-status.test.ts scans components/v34 and lib/v34 and fails if it does, and pins the
  three producers above. Pure and server-agnostic: it imports types only.

  Real records carry no verification field of their own (2026-12-13 backend contract check), so the
  mapping readers below read the adjacent contracts that do exist -- a signature verify call, a candidate
  artifact's validation, the active manifest digest -- and name what was checked in `scope`. A state a
  contract does not speak to stays not-evaluated/unknown; reasons are the backend's own strings.
*/
import type { ReviewableCollectionArtifact } from "@/lib/collection-download";
import type { SignedProductDemo } from "@/lib/signed-product-demo";
import type { ManifestActivationStatus } from "@/lib/world-store";

export const VERIFICATION_STATES = ["verified", "unresolved", "not-evaluated"] as const;
export const REVISION_STATES = ["unchanged", "changed", "unknown"] as const;
export type VerificationState = (typeof VERIFICATION_STATES)[number];
export type RevisionState = (typeof REVISION_STATES)[number];

/*
  Reader 1's scope vocabulary. A raw `signatureScope` is a wire string, never a display string: it is looked
  up here and only the meaning leaves this file. A scope with no row is unsupported (not-evaluated), and the
  meaning of a row is the code's own statement of what that scope signs -- nothing is guessed. Line numbers
  are at a68b607f. All eight strings the code can produce (the seven SignatureScope values plus the world
  package's local-device scope) have a stated meaning, so none is marked unsupported here.
*/
const SIGNATURE_SCOPE_MEANING: ReadonlyMap<string, string> = new Map([
  // lib/export-signing.ts:6, and lib/world-package/types.ts:43 ("the existing export scope"). Neutral on who
  // signed: docs/world-package-v1.md:73 makes it a TAVONEL signature only when verified against the published
  // trust store, which a bare boolean from verifyExportSignature does not say, so "TAVONEL" is not written here.
  ["tavonel.signed_export_manifest.v1", "export manifest signature"],
  // lib/export-signing.ts:7-9 ("compile receipts ... a compile receipt signature never verifies as an export manifest").
  ["tavonel.signed_compile_receipt.v1", "compile receipt signature"],
  // lib/export-signing.ts:10-11 ("answers are signed by the same key under a third scope").
  ["tavonel.signed_answer_receipt.v1", "answer receipt signature"],
  // lib/export-signing.ts:12-14 ("capability manifests and world releases are v2-only").
  ["tavonel.signed_capability_manifest.v1", "capability manifest signature"],
  // lib/export-signing.ts:12-13, :15 (same comment: "world releases").
  ["tavonel.signed_world_release.v1", "world release signature"],
  // lib/export-signing.ts:16-17 ("the receipt of an agent-originated proposal a person confirmed").
  ["tavonel.signed_action_receipt.v1", "action receipt signature"],
  // lib/export-signing.ts:18-19 ("/developer/channel.json, signed by a dedicated channel key").
  ["tavonel.signed_developer_channel.v1", "developer channel signature"],
  // lib/world-package/types.ts:43,45 ("`local-device.v1` is never [a TAVONEL signature]"); bridge/serve.py:86;
  // docs/world-package-v1.md:73 (proves the bytes are the bytes that key signed, nothing about who holds it).
  ["local-device.v1", "local device signature (not a TAVONEL signature)"],
]);
/** A result that names no scope is the default export-manifest check (verifyExportSignature's own default scope). */
const DEFAULT_SIGNATURE_SCOPE_MEANING = "export manifest signature";

export type EvidenceStatus = Readonly<{
  verification: VerificationState;
  revision: RevisionState;
  /** What was checked, when the state names a check. */
  scope?: string;
  reason?: string;
}>;

/** The backend's signature check on the export: `true` is verified, `false` is unresolved, a record without the flag was not evaluated. */
export function verificationOfSignedExport(signedExport: { readonly verified?: boolean } | undefined): VerificationState {
  if (signedExport === undefined || typeof signedExport.verified !== "boolean") return "not-evaluated";
  return signedExport.verified ? "verified" : "unresolved";
}

/** Whether a value the backend recorded differs between two revisions: the two strings, compared as the backend wrote them. A missing side is unknown, never unchanged. */
export function revisionOfChange(change: { readonly from?: string; readonly to?: string } | undefined): RevisionState {
  if (change === undefined || !change.from || !change.to) return "unknown";
  return change.from === change.to ? "unchanged" : "changed";
}

/** The sample run's status: both attributes read from its own record, the scope naming the one check behind "verified". */
export function evidenceStatusOfDemo(demo: Pick<SignedProductDemo, "signedExport" | "change">): EvidenceStatus {
  const verification = verificationOfSignedExport(demo.signedExport);
  return {
    verification,
    revision: revisionOfChange(demo.change),
    scope: "signature of the signed export manifest",
    ...(verification === "verified" ? {} : { reason: "the export signature check did not pass or was not recorded" }),
  };
}

/**
 * Reader 1: a signature verify call's result on a real export manifest. Real records have no `verified`
 * field, so the only honest input is the boolean the surface got back from actually running the check
 * (verifyExportSignature / verifyExportSignatureWithTrustStore). No call, no state: undefined is
 * not-evaluated. Revision is not this contract's to say, so it stays unknown; digest comparison is
 * `revisionOfManifestDigest` and composing the two is the caller's job. The displayed scope is the meaning
 * the table above gives the signature's scope, never the raw string; a scope with no row is not-evaluated
 * whatever the boolean says, so a result can never be verified under a scope this reader cannot name.
 */
export function evidenceStatusOfExportSignature(
  result: { readonly verified: boolean; readonly signatureScope?: string } | undefined,
): EvidenceStatus {
  const raw = result?.signatureScope;
  const scope = raw === undefined ? DEFAULT_SIGNATURE_SCOPE_MEANING : SIGNATURE_SCOPE_MEANING.get(raw);
  if (scope === undefined) {
    return { verification: "not-evaluated", revision: "unknown", scope: "signature", reason: "unsupported signature scope" };
  }
  if (result === undefined || typeof result.verified !== "boolean") {
    return { verification: "not-evaluated", revision: "unknown", scope, reason: "signature check was not run" };
  }
  return result.verified
    ? { verification: "verified", revision: "unknown", scope }
    : { verification: "unresolved", revision: "unknown", scope, reason: "signature check did not pass" };
}

/**
 * Reader 2: a candidate artifact's compile validation. `verified` here names exactly one check -- the
 * compile validation passed and full-rebuild equivalence was recorded as passed -- so the scope says
 * "compile validation" and nothing wider. Equivalence that failed, or a record held for review, is
 * unresolved with the backend's own reasons. Equivalence not run, or not recorded (an absent field cannot
 * be told from a dropped one or a pre-equivalence record), is not-evaluated, never upgraded, and its scope
 * says which. Revision stays unknown: a candidate record has no from/to.
 */
export function evidenceStatusOfCandidateValidation(
  artifact: Pick<ReviewableCollectionArtifact, "validation" | "reviewReasons" | "coreExecution"> | undefined,
): EvidenceStatus {
  const scope = "compile validation";
  if (artifact === undefined || artifact.validation === undefined || artifact.coreExecution === undefined) {
    return { verification: "not-evaluated", revision: "unknown", scope, reason: "no candidate artifact record" };
  }
  const reasons = [...(artifact.validation.reviewReasons ?? []), ...(artifact.reviewReasons ?? [])].filter(
    (reason, index, all) => typeof reason === "string" && reason !== "" && all.indexOf(reason) === index,
  );
  const held = artifact.validation.status === "review_required" || artifact.coreExecution.status === "review_required";
  if (held) {
    return {
      verification: "unresolved",
      revision: "unknown",
      scope,
      reason: reasons.length > 0 ? reasons.join("; ") : "review required",
    };
  }
  const equivalence = artifact.validation.fullRebuildEquivalence;
  if (equivalence === "failed") {
    return {
      verification: "unresolved",
      revision: "unknown",
      scope,
      reason: ["full rebuild equivalence failed", ...reasons].join("; "),
    };
  }
  if (artifact.validation.status === "passed" && equivalence === "passed") {
    return { verification: "verified", revision: "unknown", scope };
  }
  if (artifact.validation.status === "passed" && equivalence === "not_run") {
    return {
      verification: "not-evaluated",
      revision: "unknown",
      scope: "compile validation (equivalence not run)",
      reason: "full rebuild equivalence was not run",
    };
  }
  if (artifact.validation.status === "passed" && equivalence === undefined) {
    return {
      verification: "not-evaluated",
      revision: "unknown",
      scope: "compile validation (equivalence not recorded)",
      reason: "full rebuild equivalence was not recorded",
    };
  }
  return { verification: "not-evaluated", revision: "unknown", scope, reason: "compile validation state was not recorded" };
}

/**
 * Reader 3: whether the manifest digest a caller holds is still the workspace's active one. Digest
 * comparison is the whole of it: a missing side, or a digest the workspace does not know, is unknown --
 * never unchanged, and `lifecycleStatus: "superseded"` alone never manufactures changed. This reader
 * produces revision only; verification comes from reader 1 or 2 and keeps that reader's scope.
 */
export function revisionOfManifestDigest(
  heldDigest: string | undefined,
  status: Pick<ManifestActivationStatus, "activeManifestDigest" | "knownToWorkspace" | "lifecycleStatus"> | undefined,
): RevisionState {
  if (!heldDigest || status === undefined || status.knownToWorkspace !== true || !status.activeManifestDigest) {
    return "unknown";
  }
  return heldDigest === status.activeManifestDigest ? "unchanged" : "changed";
}
