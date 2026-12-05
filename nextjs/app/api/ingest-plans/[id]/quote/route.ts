import { NextResponse } from "next/server";
import { connectCohortRefusal, connectPlansEnabled } from "@/lib/connect/connect-flags";
import { NO_STORE, connectIngestRefusal, connectNotFound, connectRefusal } from "@/lib/connect/connect-http";
import { requireConnectionManager, requireFoundationSession } from "@/lib/developer-auth";
import { readBoundedJson } from "@/lib/enterprise-http";
import { issueIngestQuote, parseConsents } from "@/lib/ingest-plans";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/*
  POST /api/ingest-plans/{id}/quote (WO-CN-06) -- the person asks for the quote they will approve, with the routes they agree to:
  `{ consents: { textVersion, cloud_native, cloud_ocr, local_only_items }, order? }`. The text version must be the current one; a route
  not agreed to leaves its files out of the quote. The server issues and keeps the quote; it reserves nothing and charges nothing.
  A session; an owner or administrator; flag off or outside the cohort is a 404.
*/
export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  if (!connectPlansEnabled()) return connectNotFound();
  const auth = await requireFoundationSession(request, "observer");
  if (!auth.ok) return NextResponse.json({ code: auth.code }, { status: auth.status, headers: NO_STORE });
  if (auth.principal.kind !== "session" || connectCohortRefusal(auth.principal.workspaceKey) !== null) return connectNotFound();
  const role = requireConnectionManager(auth.principal);
  if (role) return connectRefusal(role.code, role.status);
  const body = await readBoundedJson(request, 2_048);
  if (!body.ok) return connectRefusal(body.code, body.status);
  const value = body.value as Record<string, unknown> | null;
  if (value === null || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some((k) => k !== "consents" && k !== "order")
    || (value.order !== undefined && value.order !== "smaller_first" && value.order !== "folder_order")) return connectRefusal("INPUT_INVALID", 400);
  const consents = parseConsents(value.consents);
  if (consents === null) return connectRefusal("INPUT_INVALID", 400);
  const { id } = await context.params;
  const issued = await issueIngestQuote({
    workspaceKey: auth.principal.workspaceKey, planId: id, grantId: null, userId: auth.principal.userId, consents,
    order: value.order as "smaller_first" | "folder_order" | undefined,
  });
  if (!issued.ok) return issued.status === 404 ? connectNotFound() : connectIngestRefusal(issued);
  return NextResponse.json({ code: "QUOTE_ISSUED", planId: id, state: issued.state, quote: issued.quote }, { headers: NO_STORE });
}
