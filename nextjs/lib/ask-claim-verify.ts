import { createHash } from "node:crypto";
import { splitClaimSentences } from "./claim-sentences";

/*
  J10 core: claim-level support triage for the model-written Ask `reader.answer`.

  Pure: no model, no network, no env, no clock. ask-claim-shadow.ts runs it for the Ask route. The excerpt `answer` is quoted
  evidence and is not an input here.

  One receipt per claim, always. A claim that cannot be judged is ESCALATE, never ACCEPT and never
  omitted. Receipts carry hashes and numbers, not claim or evidence text. ESCALATE and UNSUPPORTED are
  review labels only: nothing here changes what is served.
*/

export const CLAIM_RECEIPT_SCHEMA = "tavonel.ask_claim_receipt.v1" as const;
export const MAX_MODEL_CLAIMS = 12;
/** UNCALIBRATED. "yes" means unsupported: flag above p=0.5, accept below p=0.05, review between. */
export const CLAIM_LOSS = Object.freeze({ falseYes: 2, falseNo: 20, escalate: 1 });

export type ClaimState =
  | "VERBATIM" | "NUMBER_NOT_IN_EVIDENCE" | "NO_EVIDENCE" | "PENDING_MODEL"
  | "SCORED" | "NO_ANSWER" | "NOT_EVALUATED_CAP";
export type ClaimRoute = "ACCEPT" | "UNSUPPORTED" | "ESCALATE";
export type ClaimReceipt = Readonly<{
  schema: typeof CLAIM_RECEIPT_SCHEMA;
  index: number;
  claimSha256: string;
  state: ClaimState;
  route: ClaimRoute;
  pUnsupported: number | null;
}>;

// NFC and case kept: this is what VERBATIM compares, and "10²" is not "102", "mW" is not "MW".
const normal = (text: string) => text.normalize("NFC").replace(/\[E\d+\]/g, " ").replace(/\s+/g, " ").trim();
const sentences = (text: string) => splitClaimSentences(text).filter((s) => normal(s) !== "");
// NFKC is safe here: a number found or missing only decides which review label a non-verbatim claim gets.
const numbers = (text: string) => (normal(text).normalize("NFKC").match(/\d+(?:,\d{3})*(?:\.\d+)?/g) ?? []).map((n) => n.replace(/,/g, ""));

/** A new line in an answer starts a new claim (bullets). */
export function claimsOf(answer: string): string[] {
  return answer.split(/\r?\n/).flatMap(sentences);
}

/** Deterministic stage. `evidence` is the text of the units the reader cited. */
export function planClaims(answer: string, evidence: readonly string[]): ClaimReceipt[] {
  // Whole-sentence equality only: a substring can drop a leading "It is false that". For the same
  // reason a hard wrap in evidence is not a boundary: whitespace is collapsed before splitting.
  const quoted = new Set(evidence.flatMap((unit) => sentences(normal(unit))).map(normal));
  const known = new Set(evidence.flatMap(numbers));
  let pending = 0;
  return claimsOf(answer).map((claim, index) => {
    let state: ClaimState;
    if (evidence.length === 0) state = "NO_EVIDENCE";
    else if (quoted.has(normal(claim))) state = "VERBATIM";
    else if (numbers(claim).some((n) => !known.has(n))) state = "NUMBER_NOT_IN_EVIDENCE";
    else state = pending++ < MAX_MODEL_CLAIMS ? "PENDING_MODEL" : "NOT_EVALUATED_CAP";
    return {
      schema: CLAIM_RECEIPT_SCHEMA,
      index,
      claimSha256: createHash("sha256").update(claim).digest("hex"),
      state,
      route: state === "VERBATIM" ? "ACCEPT" : "ESCALATE",
      pUnsupported: null,
    };
  });
}

/** G4, same rule and tie order as jev_decision_gateway.expected_loss_decision. */
function routeOf(p: number): ClaimRoute {
  const yes = (1 - p) * CLAIM_LOSS.falseYes;
  const no = p * CLAIM_LOSS.falseNo;
  if (CLAIM_LOSS.escalate <= Math.min(yes, no)) return "ESCALATE";
  return yes <= no ? "UNSUPPORTED" : "ACCEPT";
}

/** Model stage: P(unsupported) by claim index. A missing or malformed value stays ESCALATE. */
export function scoreClaims(receipts: readonly ClaimReceipt[], pUnsupported: ReadonlyMap<number, unknown>): ClaimReceipt[] {
  return receipts.map((receipt) => {
    if (receipt.state !== "PENDING_MODEL") return receipt;
    const p = pUnsupported.get(receipt.index);
    if (typeof p !== "number" || !Number.isFinite(p) || p < 0 || p > 1) return { ...receipt, state: "NO_ANSWER" };
    return { ...receipt, state: "SCORED", route: routeOf(p), pUnsupported: p };
  });
}

/** Counters only, safe to log. */
export function summarizeClaims(receipts: readonly ClaimReceipt[]) {
  const count = (route: ClaimRoute) => receipts.filter((r) => r.route === route).length;
  return {
    claims: receipts.length,
    accept: count("ACCEPT"),
    unsupported: count("UNSUPPORTED"),
    escalate: count("ESCALATE"),
    scored: receipts.filter((r) => r.state === "SCORED").length,
  };
}
