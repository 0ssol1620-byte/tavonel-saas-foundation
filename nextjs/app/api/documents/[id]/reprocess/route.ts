import { NextResponse } from "next/server";
import { authorizeFoundationRequest, revalidateFoundationAuthorization, type FoundationPrincipal } from "@/lib/developer-auth";
import { appendServiceAuditEvent } from "@/lib/enterprise-store";
import { readBoundedJson } from "@/lib/enterprise-http";
import {
  planSourceReprocess,
  REPROCESS_ACTIONS,
  sourceReprocessEnabled,
  startSourceReprocess,
  type ReprocessAction,
  type Who,
} from "@/lib/source-reprocess";
import { realReprocessDeps } from "@/lib/source-reprocess-deps";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 30;

const HEADERS = { "Cache-Control": "no-store" };
const SOURCE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const fail = (code: string, status: number) => NextResponse.json({ code }, { status, headers: HEADERS });
/** Off is a route that is not there: the same empty 404 a path that never existed answers, before any credential is read. */
const off = () => new NextResponse(null, { status: 404, headers: HEADERS });

/*
  A person re-runs the compile of one of their sources, or recovers one whose compile failed (W-E2E-11).
  Behind TAVONEL_SOURCE_REPROCESS_ENABLED, exactly "true", default off.

  GET is the plan: what the person would be approving, nothing started. POST is the act. Both are the signed-in person's
  own: a session credential in the Authorization header (there is no ambient cookie, so nothing a cross-site request can ride:
  security/route-classification.json), a JSON body, and for POST an explicit `approve: true`. An API key or an agent token
  is refused; an agent has no way to reach this route with a credential it holds. The decisions, and the one enqueue the
  Compile button also makes, are in lib/source-reprocess.ts.
*/
async function person(request: Request) {
  const auth = await authorizeFoundationRequest(request, "collections:compile", "observer");
  if (!auth.ok) return { ok: false as const, refused: fail(auth.code, auth.status) };
  if (auth.principal.kind !== "session") return { ok: false as const, refused: fail("SOURCE_REPROCESS_SESSION_REQUIRED", 403) };
  return { ok: true as const, principal: auth.principal };
}

const whoOf = (principal: FoundationPrincipal): Who => ({
  workspaceKey: principal.workspaceKey, userId: principal.userId, authorizationRevision: principal.authorizationRevision,
  trial: principal.accessSource === "trial",
});

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  if (!sourceReprocessEnabled()) return off();
  const { id } = await context.params;
  if (!SOURCE_ID.test(id)) return fail("SOURCE_REPROCESS_INPUT_INVALID", 400);
  const who = await person(request);
  if (!who.ok) return who.refused;
  const planned = await planSourceReprocess(realReprocessDeps(async () => ({ ok: true })), whoOf(who.principal), id);
  if (!planned.ok) return fail(planned.code, planned.status);
  return NextResponse.json({ code: "OK", plan: planned.plan }, { headers: HEADERS });
}

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  if (!sourceReprocessEnabled()) return off();
  const { id } = await context.params;
  if (!SOURCE_ID.test(id)) return fail("SOURCE_REPROCESS_INPUT_INVALID", 400);
  const who = await person(request);
  if (!who.ok) return who.refused;
  if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) return fail("SOURCE_REPROCESS_INPUT_INVALID", 415);
  const parsed = await readBoundedJson(request, 1_024);
  if (!parsed.ok) return fail("SOURCE_REPROCESS_INPUT_INVALID", parsed.status);
  const body = parsed.value;
  if (!body || typeof body !== "object" || Array.isArray(body)) return fail("SOURCE_REPROCESS_INPUT_INVALID", 400);
  const fields = body as Record<string, unknown>;
  const action = REPROCESS_ACTIONS.find((candidate) => candidate === fields.action) as ReprocessAction | undefined;
  if (!action || Object.keys(fields).some((key) => key !== "action" && key !== "approve")) return fail("SOURCE_REPROCESS_INPUT_INVALID", 400);
  // The approval is the person's, stated in this request. No default, no "yes" implied by pressing the button on an earlier page.
  if (fields.approve !== true) return fail("SOURCE_REPROCESS_APPROVAL_REQUIRED", 400);

  const principal = who.principal;
  const done = await startSourceReprocess(
    realReprocessDeps(async () => {
      const current = await revalidateFoundationAuthorization(request, principal, "collections:compile", "observer");
      return current.ok ? { ok: true } : { ok: false, code: current.code, status: current.status };
    }),
    whoOf(principal), id, action,
  );
  if (!done.ok) return fail(done.code, done.status);

  const { started } = done;
  // The job row is the durable record (who, when, which sources). The audit event is added to it, and a store that cannot take it does not undo a job
  // that exists: the answer says so rather than failing a retry that would replay the same job.
  const audited = await appendServiceAuditEvent({
    workspaceKey: principal.workspaceKey, action: "source.reprocess_requested", targetType: "document",
    targetId: `${started.documentId}:${started.jobId}`, outcome: "succeeded",
    details: { requestedByUserId: principal.userId, action: started.action, jobId: started.jobId, sources: started.sources },
  });
  return NextResponse.json({
    code: started.created ? "SOURCE_REPROCESS_STARTED" : "SOURCE_REPROCESS_ALREADY_STARTED",
    documentId: started.documentId, action: started.action, jobId: started.jobId, state: started.state, sources: started.sources,
    auditRecorded: audited.ok,
  }, { status: started.created ? 202 : 200, headers: { ...HEADERS, Location: `/api/compile-jobs/${started.jobId}` } });
}
