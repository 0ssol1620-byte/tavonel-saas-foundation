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
  compile's own run) and read the field the backend recorded. The word "verified" is produced in exactly one
  place, `verificationOfSignedExport`, from the backend's own `verified === true`. Nothing else in this repo
  writes that state: lib/v34/evidence-status.test.ts scans components/v34 and lib/v34 and fails if it does.
  Pure and server-agnostic: it imports a type only.
*/
import type { SignedProductDemo } from "@/lib/signed-product-demo";

export const VERIFICATION_STATES = ["verified", "unresolved", "not-evaluated"] as const;
export const REVISION_STATES = ["unchanged", "changed", "unknown"] as const;
export type VerificationState = (typeof VERIFICATION_STATES)[number];
export type RevisionState = (typeof REVISION_STATES)[number];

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
