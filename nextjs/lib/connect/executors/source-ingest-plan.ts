import type { ExecContext, ExecOk, ExecResult, Failure, Prepared, ProposalActor, ProposalExecutor, ProposalRow } from "../../change-proposals";
import { approveIngestPlan, parseConsents, readIngestPlan, type Deps } from "../../ingest-plans";
import type { Approval, PlanConsents } from "../plan-quote";

/*
  WO-CN-06 — the `source_ingest_plan` proposal executor, written to the registry contract of lib/change-proposals.ts (ProposalExecutor).
  A proposal of this type asks a signed-in person to approve one ingest plan: the plan id, the digest of the quote they were shown, the
  routes they agree to and what they approve (everything the allowance covers, or a chosen subset). Confirming the proposal runs the same
  single-use approval as the web route (approveIngestPlan), with the proposal id as the idempotency key, so a repeated confirmation of one
  proposal answers with the first result and a second proposal for the same quote finds it consumed.

  It is NOT registered: the registry's action-type list, the table CHECKs on world_change_proposals (action type, binding kind, principal
  kind) and one deviation named below belong to the integration step (CN-INT), which the plan assigns one line in change-proposals.ts.
  Until then the person's approval is the web route (app/api/ingest-plans/[id]/approve), which is the same function.

  Deviations from the contract, for CN-INT (receipts/WO-CN-06/NOTES.md):
  - documentsOf returns [] because an ingest plan has no document yet: nothing has been uploaded. The registry treats [] as invalid and
    hides the row, so CN-INT must exempt this type there. The plan's own access check (workspace scope) replaces the document check.
  - bindingKind is the nearest existing kind ("source_inventory", no collection). A dedicated kind needs the CHECK pairing migration.
  - The proposer may be an agent or a person, but the Bridge itself has no principal kind: its plan reaches a proposal only through a tool.
  The preview carries counts and route names only: never an item id, a name or a digest of the manifest.
*/

export type SourceIngestPlanInput = Readonly<{ planId: string; quoteDigest: string; consents: PlanConsents; approve: Approval }>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256 = /^sha256:[a-f0-9]{64}$/;
const ITEM_ID = /^[A-Za-z0-9_-]{1,64}$/;
const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const failure = (code: string, status: number): Failure => ({ ok: false, code, status });
const KEYS = ["planId", "quoteDigest", "consents", "approve"].sort().join(",");

export function parseSourceIngestPlanInput(raw: unknown): SourceIngestPlanInput | null {
  if (!isRecord(raw) || Object.keys(raw).sort().join(",") !== KEYS) return null;
  const consents = parseConsents(raw.consents);
  const approve = raw.approve;
  if (typeof raw.planId !== "string" || !UUID.test(raw.planId) || typeof raw.quoteDigest !== "string" || !SHA256.test(raw.quoteDigest) || consents === null || !isRecord(approve)) return null;
  if (approve.mode === "all" && Object.keys(approve).join() === "mode") return { planId: raw.planId, quoteDigest: raw.quoteDigest, consents, approve: { mode: "all" } };
  if (approve.mode === "subset" && Object.keys(approve).sort().join() === "itemIds" + ",mode" && Array.isArray(approve.itemIds)
    && approve.itemIds.length >= 1 && approve.itemIds.length <= 128 && new Set(approve.itemIds).size === approve.itemIds.length
    && approve.itemIds.every((id) => typeof id === "string" && ITEM_ID.test(id))) {
    return { planId: raw.planId, quoteDigest: raw.quoteDigest, consents, approve: { mode: "subset", itemIds: approve.itemIds as string[] } };
  }
  return null;
}

async function openPlan(actor: Pick<ProposalActor, "workspaceKey">, planId: string) {
  const read = await readIngestPlan(actor.workspaceKey, planId, null);
  if (!read.ok) return read.status === 404 ? failure("PROPOSAL_TARGET_NOT_FOUND", 404) : failure(read.code, read.status);
  return read.plan;
}

/** `deps` is the test seam of approveIngestPlan (price, allowance, clock); production passes none. */
export const makeSourceIngestPlanExecutor = (deps?: Partial<Deps>): ProposalExecutor<SourceIngestPlanInput> => ({
  parse: parseSourceIngestPlanInput,
  documentsOf: () => [],
  previewOf: (input) => ({
    planId: input.planId,
    mode: input.approve.mode,
    subsetItems: input.approve.mode === "subset" ? input.approve.itemIds.length : null,
    routes: (["cloud_native", "cloud_ocr", "local_only_items"] as const).filter((k) => input.consents[k]),
    textVersion: input.consents.textVersion,
  }),
  bindingKind: "source_inventory",
  async prepare(actor, raw, evidenceIds): Promise<Prepared<SourceIngestPlanInput> | Failure> {
    const input = parseSourceIngestPlanInput(raw);
    if (!input || evidenceIds.length !== 0) return failure("PROPOSAL_REQUEST_INVALID", 400);
    const plan = await openPlan(actor, input.planId);
    if ("ok" in plan) return plan;
    // The digest the proposer names must be the one issued now: a proposal about a quote nobody was shown is not made.
    if (plan.state !== "proposed" || plan.expired || plan.issuedDigest !== input.quoteDigest) return failure("PROPOSAL_BASE_NOT_HEAD", 409);
    return { ok: true, input, collectionId: null, bindingDigest: plan.issuedDigest, evidenceIds: [] };
  },
  async currentBinding(actor, _row: ProposalRow, input) {
    const plan = await openPlan(actor, input.planId);
    if ("ok" in plan) return plan;
    return plan.issuedDigest === null ? failure("PROPOSAL_BASE_NOT_HEAD", 409) : { ok: true, digest: plan.issuedDigest };
  },
  async preconditions(actor, _row, input) {
    const plan = await openPlan(actor, input.planId);
    if ("ok" in plan) return plan;
    if (!plan.grant.live) return failure("GRANT_REVOKED", 409);
    return plan.state === "proposed" && !plan.expired ? null : failure("PROPOSAL_BASE_NOT_HEAD", 409);
  },
  async run({ actor, row, input }: ExecContext<SourceIngestPlanInput>): Promise<ExecResult> {
    const approved = await approveIngestPlan({
      workspaceKey: actor.workspaceKey, userId: actor.userId, authorizationRevision: actor.authorizationRevision,
      planId: input.planId, quoteDigest: input.quoteDigest, consents: input.consents, approve: input.approve, proposalId: row.proposal_id, deps,
    });
    if (!approved.ok) return failure(approved.code, approved.status);
    return {
      ok: true, planId: approved.planId, approvedFiles: approved.approvedFiles, approvedCredits: approved.approvedCredits,
      heldItems: approved.heldItemCount, routes: approved.consentRecords.map((r) => r.kind), replayed: approved.replayed,
    };
  },
  resultRef: (result: ExecOk) => ({ planId: result.planId, approvedFiles: result.approvedFiles, heldItems: result.heldItems, routes: result.routes }),
});

export const sourceIngestPlanExecutor = makeSourceIngestPlanExecutor();
