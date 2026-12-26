import type { ReactNode } from "react";
import {
  isSha256Hex,
  provenanceLine,
  SYNTHETIC_LABEL,
  type EvidenceLocator,
  type ProofSource,
  type Verification,
} from "@/lib/v34/route-provenance";
import { BRAND_ASSET_ALLOWLIST, type BrandAssetId } from "@/lib/v34/source-licenses";
import s from "./proof-surface.module.css";

/*
  The one frame a marketing visual is drawn in. PR-4 is the contract; routes move onto it in PR-5..PR-9
  (scripts/check-proof-surface.mjs holds the line until then).

  Server component: the provenance line is computed from the public corpus on disk
  (lib/v34/route-provenance.ts), which reads files, so a client component must not import this.

  The contract, as types where a type can hold it:
    - `source` (world + digest + origin) is required for every class. Leave the digest out and tsc fails.
    - synthetic-sample always renders the in-frame label; it cannot carry `verification`.
    - source-evidence needs source, page and coordinates; compiled-proof needs its digest (the one in `source`).
    - brand-asset takes only an id on BRAND_ASSET_ALLOWLIST (type and runtime).
    - `verification` is absent by default and the only thing that sets data-verified. A digest or a Claim
      is not verified, and the verified colour is applied only when `verification` is present.
*/

type Base = {
  source: ProofSource;
  caption: string;
  children: ReactNode;
  /** "external": the caller prints the locator and provenance rows itself (proof-stage's "Inspect source"). */
  provenance?: "external";
  /** The locator and provenance lines at 13px, where a route asks the reader to read them. */
  readableLines?: boolean;
};
type Unverifiable = { verification?: never };

export type ProofSurfaceProps = Base & (
  | { assetClass: "compiled-proof"; verification?: Verification }
  | { assetClass: "source-evidence"; evidence: EvidenceLocator; verification?: Verification }
  | { assetClass: "recorded-demo"; recordingId: string; verification?: Verification }
  | ({ assetClass: "synthetic-sample" } & Unverifiable)
  | ({ assetClass: "brand-asset"; asset: BrandAssetId } & Unverifiable)
  | ({ assetClass: "decorative" } & Unverifiable)
);

function assertContract(p: ProofSurfaceProps): void {
  if (!isSha256Hex(p.source.digest)) throw new Error("proof_surface_digest_invalid");
  if (p.verification && !isSha256Hex(p.verification.artifactDigest)) throw new Error("proof_surface_verification_artifact_invalid");
  if (p.assetClass === "brand-asset" && !BRAND_ASSET_ALLOWLIST.includes(p.asset)) throw new Error(`proof_surface_brand_asset_not_allowlisted:${p.asset}`);
  if (p.assetClass === "source-evidence") {
    const { page, bbox1000: [x0, y0, x1, y1] } = p.evidence;
    const inPage = [x0, y0, x1, y1].every((n) => Number.isFinite(n) && n >= 0 && n <= 1000);
    if (p.evidence.coordinateSpace !== "bbox1000" || !p.evidence.source || !Number.isInteger(page) || page < 1 || !inPage || x0 >= x1 || y0 >= y1) throw new Error("proof_surface_evidence_locator_invalid");
  }
}

export function ProofSurface(props: ProofSurfaceProps) {
  assertContract(props);
  const { source, caption, children, assetClass } = props;
  const verified = props.verification !== undefined;
  const synthetic = assetClass === "synthetic-sample";
  const lineClass = props.readableLines ? `${s.line} ${s.readable}` : s.line;
  const locator = props.assetClass === "source-evidence"
    ? `${props.evidence.source} · page ${props.evidence.page} · region ${props.evidence.bbox1000.join(", ")}`
    : null;
  return (
    <figure
      className={s.surface}
      data-proof-surface=""
      data-asset-class={assetClass}
      data-provenance-digest={source.digest}
      data-origin={source.origin}
      data-verified={verified ? "true" : "false"}
      data-recording-id={props.assetClass === "recorded-demo" ? props.recordingId : undefined}
      aria-hidden={assetClass === "decorative" ? true : undefined}
    >
      <div className={verified ? `${s.frame} ${s.verified}` : s.frame} data-synthetic={synthetic ? "true" : undefined}>
        {synthetic ? <b className={s.synthetic}>{SYNTHETIC_LABEL}</b> : null}
        {children}
      </div>
      <figcaption className={s.caption} data-proof-caption="">
        <span>{caption}</span>
        {props.provenance ? null : (
          <>
            {locator ? <span className={lineClass}>{locator}</span> : null}
            <span className={lineClass} data-provenance-line="">{provenanceLine(source)}</span>
          </>
        )}
      </figcaption>
    </figure>
  );
}
