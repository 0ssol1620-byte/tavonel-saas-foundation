import { createHash } from "node:crypto";
import { COMPILE_MAX_DOCUMENTS } from "./compile-limits";
import { DOCUMENT_ID_PATTERN } from "./immutable-keys";
import { canonicalJson, digestOf } from "./large-intake/digest";
import {
  MAX_CLUSTERS,
  MIN_CLUSTERS,
  PROPOSAL_ID_TTL_MS,
  buildWorldProposal,
  proposalSealItems,
  sealProposalId,
  verifyProposalId,
  type ProposalVerification,
  type WorldProposal,
} from "./world-proposal";

/*
  A World proposal over sources this workspace already holds, shared by the MCP tool propose_worlds (which issues it) and
  POST /api/approvals/proposal (which a signed-in person uses to act on it).

  The caller names the Worlds and which sources go in each. Every figure comes from the source listing the server reads
  itself, so the token carries only the grouping, and both sides rebuild the same proposal from it. A source that changed,
  left or stopped being compilable since then makes the token stop verifying.

  The token is `<proposal_id>~<grouping>`. proposal_id (lib/world-proposal.ts) is an HMAC over the workspace, person,
  membership revision, cost cap, consent list and every item, one of which is the digest of the grouping. Nothing is
  stored. A token is not single use by itself: the compile job's unique (workspace, document set) key is what stops a
  second approval from starting anything.
*/

export type SourceGroup = { label: string; documentIds: string[] };

/** The fields of a source row this reads. Both GET /api/documents and the MCP's filtered copy of it carry them. */
export type SourceRow = { documentId: string; processingState?: unknown; sanitizedSize?: unknown; hasOcrJson?: unknown };

const LABEL_MAX = 80;
// What lib/world-proposal.ts would strip from a label. Refused rather than rewritten, so a label and its World stay one to one.
const LABEL_REFUSED = /[\p{C}\p{Zl}\p{Zp}"“”]|[^\S ]|\s{2}|^\s|\s$/u;
const byCode = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** The grouping in one canonical order, or null: 2 to 6 distinct labels, each with 1 to 12 sources, no source twice. */
export function parseSourceGroups(raw: unknown): SourceGroup[] | null {
  if (!Array.isArray(raw) || raw.length < MIN_CLUSTERS || raw.length > MAX_CLUSTERS) return null;
  const groups: SourceGroup[] = [];
  const labels = new Set<string>();
  const seen = new Set<string>();
  for (const entry of raw as unknown[]) {
    if (!entry || typeof entry !== "object" || Object.keys(entry).some((key) => key !== "label" && key !== "document_ids")) return null;
    const { label, document_ids: ids } = entry as { label?: unknown; document_ids?: unknown };
    if (typeof label !== "string" || label.length === 0 || label.length > LABEL_MAX || LABEL_REFUSED.test(label)) return null;
    const normalized = label.normalize("NFC");
    if (labels.has(normalized)) return null;
    labels.add(normalized);
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > COMPILE_MAX_DOCUMENTS) return null;
    for (const id of ids as unknown[]) {
      if (typeof id !== "string" || !DOCUMENT_ID_PATTERN.test(id) || seen.has(id.toLowerCase())) return null;
      seen.add(id.toLowerCase());
    }
    groups.push({ label: normalized, documentIds: [...(ids as string[])].sort(byCode) });
  }
  return groups.sort((a, b) => byCode(a.label, b.label));
}

export type SourceProposal = {
  proposal: WorldProposal;
  groups: SourceGroup[];
  evidence: { documents: number; withOcrOutput: number; withoutOcrOutput: number };
};

/**
 * `SOURCE_NOT_ELIGIBLE`: a named source is not in the caller's listing, or is not one a compile can take -- held for
 * review, refused, still being prepared, or native text (no sanitized PDF). The two are not told apart.
 */
export function buildSourceProposal(
  rows: readonly SourceRow[],
  groups: SourceGroup[],
): { ok: true; value: SourceProposal } | { ok: false; code: "SOURCE_NOT_ELIGIBLE" | "PROPOSAL_UNAVAILABLE" } {
  const eligible = new Map(rows.flatMap((row) =>
    (row.processingState === "ocr_ready" || row.processingState === "sanitized") && typeof row.sanitizedSize === "number"
      ? [[row.documentId, { bytes: row.sanitizedSize, ocr: row.hasOcrJson === true }] as const]
      : []));
  const ids = groups.flatMap((group) => group.documentIds);
  if (ids.some((id) => !eligible.has(id))) return { ok: false, code: "SOURCE_NOT_ELIGIBLE" };
  const built = buildWorldProposal({
    groups: groups.map((group) => ({
      label: group.label,
      types: [{
        extension: "pdf",
        fileCount: group.documentIds.length,
        totalBytes: group.documentIds.reduce((sum, id) => sum + eligible.get(id)!.bytes, 0),
      }],
    })),
  });
  if (!built.ok) return { ok: false, code: "PROPOSAL_UNAVAILABLE" };
  const withOcrOutput = ids.filter((id) => eligible.get(id)!.ocr).length;
  return {
    ok: true,
    value: { proposal: built.proposal, groups, evidence: { documents: ids.length, withOcrOutput, withoutOcrOutput: ids.length - withOcrOutput } },
  };
}

/* ---------------------------------------------------------------- the token */

export type ProposalCaller = { workspaceKey: string; userId: string; authorizationRevision: number };

const TOKEN = /^(wpp1\.[A-Za-z0-9_-]{1,2048}\.[A-Za-z0-9_-]{43})~([A-Za-z0-9_-]{1,6144})$/;
/** A label of its own, so this secret cannot be confused with the sealing key it is derived from. */
const secretOf = (key: Buffer) => createHash("sha256").update("tavonel-world-proposal-approval-v1\0").update(key).digest("base64url");
const itemsOf = (value: SourceProposal) => [...proposalSealItems(value.proposal), `sources@${digestOf(value.groups)}`];

export function issueProposalToken(value: SourceProposal, caller: ProposalCaller, key: Buffer, now = Date.now()) {
  const proposalId = sealProposalId({
    workspaceKey: caller.workspaceKey,
    userId: caller.userId,
    policyEpoch: caller.authorizationRevision,
    budgetCapCredits: value.proposal.costRange.highCredits,
    items: itemsOf(value),
    consent: value.proposal.consentChecklist.map((item) => item.id),
  }, secretOf(key), now);
  const grouping = value.groups.map((group) => ({ label: group.label, document_ids: group.documentIds }));
  return {
    proposalId,
    token: `${proposalId}~${Buffer.from(canonicalJson(grouping)).toString("base64url")}`,
    expiresAt: new Date(now + PROPOSAL_ID_TTL_MS).toISOString(),
  };
}

/** The two halves, not yet verified: nothing here may be acted on until `verifyProposalToken` says so. */
export function readProposalToken(token: unknown): { proposalId: string; groups: SourceGroup[] } | null {
  const match = typeof token === "string" ? TOKEN.exec(token) : null;
  if (!match) return null;
  try {
    const groups = parseSourceGroups(JSON.parse(Buffer.from(match[2]!, "base64url").toString("utf8")));
    return groups ? { proposalId: match[1]!, groups } : null;
  } catch {
    return null;
  }
}

/** `value` is rebuilt from what the server reads now; `consent` is what the person checked. */
export function verifyProposalToken(
  proposalId: string,
  value: SourceProposal,
  caller: ProposalCaller,
  consent: readonly string[],
  key: Buffer,
  now = Date.now(),
): ProposalVerification {
  return verifyProposalId(proposalId, {
    workspaceKey: caller.workspaceKey,
    userId: caller.userId,
    policyEpoch: caller.authorizationRevision,
    items: itemsOf(value),
    consent,
  }, secretOf(key), now);
}
