import { NextResponse } from "next/server";
import { admitCompile } from "@/lib/compile-admission";
import { enqueueCompileJob } from "@/lib/compile-job-store";
import { googleDriveViewerLinkEnabled } from "@/lib/connector-oauth";
import { requireFoundationSession } from "@/lib/developer-auth";
import { recordServerFunnel } from "@/lib/funnel-events";
import { remoteMcpProposeEnabled, remoteMcpSealingKey, remoteMcpWorkspaceRef, requestOrigin } from "@/lib/remote-mcp";
import {
  buildSourceProposal,
  readProposalToken,
  verifyProposalToken,
  type SourceRow,
} from "@/lib/world-proposal-sources";
import { GET as listDocuments } from "../../documents/route";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

/*
  POST /api/approvals/proposal -- the server half of /workspace/approvals/proposal, and the only way a propose_worlds
  proposal starts anything. No MCP tool reaches it.

    - POST only, same origin, application/json, body <= 16 KB
    - a signed-in browser session: a TAVONEL key or MCP token is no session and is refused (requireFoundationSession)
    - an owner or admin of the workspace, not a free evaluation, and the same person the token was issued to
    - the proposal is rebuilt from the source list this person reads now, then the token's HMAC, expiry, workspace,
      person, membership revision, items and the checked consent list must all agree
    - every World passes the compile admission of POST /api/compile-jobs before the first one is queued
    - used once: a compile job is unique per (workspace, document set) in the database, so approving again queues
      nothing and answers PROPOSAL_ALREADY_USED with the jobs that exist. If queueing stopped partway, approving again
      queues only what is missing.

  Actions: describe (writes nothing) | approve. 404 while TAVONEL_REMOTE_MCP_PROPOSE is not exactly "true".
*/

const HEADERS = {
  "Cache-Control": "no-store",
  "Content-Security-Policy": "frame-ancestors 'none'",
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};
const MAX_BODY = 16_384;
const reply = (status: number, body: Record<string, unknown>) => NextResponse.json(body, { status, headers: HEADERS });
const refuse = (code: string, status: number) => reply(status, { code });

const VERIFICATION_STATUS: Record<string, number> = {
  SECRET_UNAVAILABLE: 503, PROPOSAL_INVALID: 400, PROPOSAL_EXPIRED: 410, WORKSPACE_MISMATCH: 403, USER_MISMATCH: 403,
};

export async function POST(request: Request) {
  if (!remoteMcpProposeEnabled()) return new NextResponse(null, { status: 404 });

  const origin = requestOrigin(request);
  if (request.headers.get("origin") !== origin) return refuse("APPROVAL_ORIGIN_REFUSED", 403);
  const site = request.headers.get("sec-fetch-site");
  if (site !== null && site !== "same-origin") return refuse("APPROVAL_ORIGIN_REFUSED", 403);
  if ((request.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase() !== "application/json") return refuse("APPROVAL_CONTENT_TYPE_REFUSED", 415);
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > MAX_BODY) return refuse("REQUEST_TOO_LARGE", 413);

  const auth = await requireFoundationSession(request, "observer");
  if (!auth.ok) return refuse(auth.code, auth.status);
  const principal = auth.principal;
  if (principal.workspaceRole !== "owner" && principal.workspaceRole !== "admin") return refuse("ACCESS_DENIED", 403);
  // A proposal is two or more Worlds and an evaluation includes one.
  if (principal.accessSource === "trial") return refuse("TRIAL_FEATURE_NOT_INCLUDED", 402);

  const text = await request.text();
  if (text.length > MAX_BODY) return refuse("REQUEST_TOO_LARGE", 413);
  let body: { action?: unknown; token?: unknown; consent?: unknown };
  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return refuse("INVALID_JSON", 400);
    body = parsed as typeof body;
  } catch {
    return refuse("INVALID_JSON", 400);
  }
  if (body.action !== "describe" && body.action !== "approve") return refuse("APPROVAL_ACTION_INVALID", 400);
  const read = readProposalToken(body.token);
  if (!read) return refuse("PROPOSAL_INVALID", 400);
  const key = remoteMcpSealingKey();
  if (!key) return refuse("SECRET_UNAVAILABLE", 503);

  // The source list route itself, with this person's own credential and workspace selection.
  const headers = new Headers();
  for (const name of ["authorization", "cookie"]) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  const listed = await listDocuments(new Request(`${origin}/api/documents`, { headers }));
  if (!listed.ok) return listed;
  const listing = await listed.json() as { workspaceId?: unknown; documents: SourceRow[] };
  if (listing.workspaceId !== principal.workspaceKey) return refuse("AUTHORIZATION_CHANGED_RETRY", 403);
  const built = buildSourceProposal(listing.documents, read.groups);
  // A source left, changed state or is not this workspace's: what was proposed is not what is here.
  if (!built.ok) return refuse("PROPOSAL_STALE", 409);

  const { proposal, groups } = built.value;
  const consent = body.action === "describe"
    ? proposal.consentChecklist.map((item) => item.id)
    : Array.isArray(body.consent) ? body.consent.filter((item): item is string => typeof item === "string") : [];
  const verified = verifyProposalToken(read.proposalId, built.value, principal, consent, key);
  if (!verified.ok) return refuse(verified.code, VERIFICATION_STATUS[verified.code] ?? 409);

  if (body.action === "describe") {
    return reply(200, {
      code: "OK",
      expiresAt: new Date(verified.expiresAtMs).toISOString(),
      workspaceKey: principal.workspaceKey,
      proposal,
      groups,
      evidence: built.value.evidence,
    });
  }

  // Every World is admitted before any is queued, so a refusal leaves nothing half started.
  for (const group of groups) {
    const admission = await admitCompile({
      workspaceKey: principal.workspaceKey, userId: principal.userId, documentIds: group.documentIds, trial: false,
    });
    if (!admission.ok) return reply(admission.status, { code: admission.code, world: group.label, message: admission.message });
  }

  const jobs: Array<{ world: string; jobId: string; state: string; created: boolean; documentsTotal: number }> = [];
  let failure: string | null = null;
  for (const group of groups) {
    const enqueued = await enqueueCompileJob({
      workspaceKey: principal.workspaceKey,
      createdByUserId: principal.userId,
      authorizationRevision: principal.authorizationRevision,
      connectorViewerEnabled: googleDriveViewerLinkEnabled(),
      documentIds: group.documentIds,
    });
    if (!enqueued.ok) { failure = enqueued.code; break; }
    jobs.push({ world: group.label, ...enqueued.value, documentsTotal: group.documentIds.length });
  }

  const created = jobs.filter((job) => job.created).length;
  if (created > 0) {
    recordServerFunnel("compile_started", {
      mode: "durable",
      plan: principal.accessSource ?? "unknown",
      sources: String(jobs.filter((job) => job.created).reduce((sum, job) => sum + job.documentsTotal, 0)),
    });
  }
  try {
    console.info(JSON.stringify({
      event: "world_proposal_approved", workspaceRef: remoteMcpWorkspaceRef(principal.workspaceKey),
      worlds: groups.length, jobsCreated: created, jobsExisting: jobs.length - created, failure,
    }));
  } catch { /* an audit line never breaks an answer */ }

  if (failure) {
    const status = failure === "COMPILE_JOB_WORKSPACE_LIMIT_REACHED" ? 429 : failure === "COMPILE_JOB_SLOT_CONFLICT" ? 409 : failure === "COMPILE_JOB_SCOPE_INVALID" ? 400 : 503;
    return reply(status, { code: failure, jobs });
  }
  if (created === 0) return reply(409, { code: "PROPOSAL_ALREADY_USED", jobs });
  return reply(202, { code: "PROPOSAL_APPROVED", jobs });
}
