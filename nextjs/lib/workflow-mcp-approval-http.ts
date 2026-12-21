import { NextResponse } from "next/server";
import { requestOrigin } from "./remote-mcp";
import { workflowMcpEnabled } from "./workflow-mcp";
import type { ApprovalFailure, ApprovalSession } from "./workflow-mcp-approval";
import { getWorkflowMcpRuntime } from "./workflow-mcp-runtime";

/*
  W35-03b: POST /api/approvals/workflow -- the server half of the trusted approval screen (/approvals/workflow). The ONLY place an
  approval is created. It is reachable by nothing a model controls: the workflow MCP's tools take no approval input, and this route
  takes only a first-party browser request:

    - POST only (a GET shows nothing and approves nothing; a link cannot approve)
    - Origin must be this origin (a missing Origin is refused: the screen's own fetch always sends one), and Sec-Fetch-Site, when the
      browser sends it, must be same-origin
    - application/json only, body <= 8 KB, no cookie is read: the session is the Supabase bearer the page holds (not ambient, so
      a cross-site form cannot ride it), AND every state-changing action needs the sealed CSRF token the describe step returned,
      bound to the person, workspace, membership revision, plan and the WORKSPACE policy epoch the page was rendered at (W35-08e: a bump between the
      page and the approval is a 409 POLICY_EPOCH_CHANGED; an epoch that cannot be read is a retryable 503 AUTHORITY_UNAVAILABLE and nothing is issued)
    - an authenticated owner/admin of a workspace in the cohort on a paid plan (the service's gate)
    - no-store, frame-ancestors none, no referrer; nothing secret is written to a log or a URL: the receipt is in the response body only

  Actions: session | describe | approve | deny | revoke | grant_root (W35-55: allow an agent to scan a source root; only while TAVONEL_WORKFLOW_MCP_SOURCES_ENABLED is "true"). Anything a request carries beyond the named fields is ignored; in particular
  there is no field that can name another person, workspace, scope, cost or epoch: those come from the verified session and the
  server's own sealed plan.
*/

const HEADERS = {
  "Cache-Control": "no-store",
  "Content-Security-Policy": "frame-ancestors 'none'",
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};
const notFound = () => new NextResponse(null, { status: 404 });
const reply = (status: number, body: unknown, extra: Record<string, string> = {}) => NextResponse.json(body, { status, headers: { ...HEADERS, ...extra } });
const refuse = (failure: ApprovalFailure) => reply(failure.status, { code: failure.code }, failure.retryAfterSeconds ? { "Retry-After": String(Math.max(1, failure.retryAfterSeconds)) } : {});

export const approvalMethodGuard = () => (workflowMcpEnabled() ? new NextResponse(null, { status: 405, headers: { Allow: "POST", ...HEADERS } }) : notFound());

export async function handleApproval(request: Request): Promise<Response> {
  if (!workflowMcpEnabled()) return notFound();
  try {
    const origin = requestOrigin(request);
    if (request.headers.get("origin") !== origin) return reply(403, { code: "APPROVAL_ORIGIN_REFUSED" });
    const site = request.headers.get("sec-fetch-site");
    if (site !== null && site !== "same-origin") return reply(403, { code: "APPROVAL_ORIGIN_REFUSED" });
    if ((request.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase() !== "application/json") return reply(415, { code: "APPROVAL_CONTENT_TYPE_REFUSED" });
    const declared = Number(request.headers.get("content-length") ?? "0");
    if (Number.isFinite(declared) && declared > 8_192) return reply(413, { code: "REQUEST_TOO_LARGE" });
    const text = await request.text();
    if (text.length > 8_192) return reply(413, { code: "REQUEST_TOO_LARGE" });
    let body: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(text);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return reply(400, { code: "INVALID_JSON" });
      body = parsed as Record<string, unknown>;
    } catch {
      return reply(400, { code: "INVALID_JSON" });
    }

    const state = getWorkflowMcpRuntime();
    if ("unavailable" in state || !state.approvals) {
      try { console.error(JSON.stringify({ event: "workflow_mcp_unavailable", reason: "unavailable" in state ? state.unavailable : "WORKFLOW_APPROVALS_NOT_CONFIGURED" })); } catch { /* telemetry never breaks an answer */ }
      return reply(503, { code: "WORKFLOW_APPROVALS_UNAVAILABLE" });
    }
    const auth = await state.auth.session(request);
    if (!auth.ok) return reply(auth.status, { code: auth.code });
    const session: ApprovalSession = {
      userId: auth.principal.userId, workspaceKey: auth.principal.workspaceKey, role: auth.principal.workspaceRole,
      authorizationRevision: auth.principal.authorizationRevision, accessSource: auth.principal.accessSource,
    };
    const service = state.approvals;

    switch (body.action) {
      case "session": {
        const out = await service.session(session);
        return out.ok ? reply(200, { code: "OK", csrf: out.csrf }) : refuse(out);
      }
      case "describe": {
        const out = await service.describe(session, body.planId);
        return out.ok ? reply(200, { code: "OK", view: out.view }) : refuse(out);
      }
      case "approve": {
        // Only the named fields are read. `modelInput` is deliberately not passed: nothing from the request body can reach the binding.
        const out = await service.approve(session, { planId: body.planId, costCapUnits: body.costCapUnits, ttlSeconds: body.ttlSeconds, csrf: body.csrf });
        return out.ok
          ? reply(200, { code: "APPROVAL_ISSUED", approvalReceiptId: out.approvalReceiptId, quoteId: out.quoteId, quoteDigest: out.quoteDigest, planDigest: out.planDigest, expiresAt: out.expiresAt, costCapUnits: out.costCapUnits })
          : refuse(out);
      }
      case "grant_root": {
        const out = await service.grantRoot(session, { kind: body.kind, ttlSeconds: body.ttlSeconds, csrf: body.csrf });
        return out.ok ? reply(200, { code: "ROOT_GRANTED", rootGrantId: out.rootGrantId, kind: out.kind, expiresAt: out.expiresAt, policyEpoch: out.policyEpoch }) : refuse(out);
      }
      case "deny": {
        const out = await service.deny(session, { planId: body.planId, csrf: body.csrf });
        return out.ok ? reply(200, { code: "APPROVAL_DENIED" }) : refuse(out);
      }
      case "revoke": {
        const out = await service.revoke(session, { receiptId: body.receiptId, csrf: body.csrf });
        return out.ok ? reply(200, { code: out.alreadyUsed ? "APPROVAL_ALREADY_USED" : "APPROVAL_REVOKED" }) : refuse(out);
      }
      default:
        return reply(400, { code: "APPROVAL_ACTION_INVALID" });
    }
  } catch {
    return reply(503, { code: "WORKFLOW_APPROVALS_UNAVAILABLE" });
  }
}
