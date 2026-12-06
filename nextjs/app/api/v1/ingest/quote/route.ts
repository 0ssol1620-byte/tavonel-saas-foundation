import { NextResponse } from "next/server";
import { authorizeFoundationProduct } from "@/lib/billing-product-access";
import { authorizeBridgeRequest } from "@/lib/bridge-auth";
import { connectPlansEnabled } from "@/lib/connect/connect-flags";
import { NO_STORE, connectIngestRefusal, connectNotFound, connectRefusal } from "@/lib/connect/connect-http";
import { readBoundedJson } from "@/lib/enterprise-http";
import { issueIngestQuote } from "@/lib/ingest-plans";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/*
  POST /api/v1/ingest/quote (WO-CN-06). `{ planId, order? }` -- the Bridge asks what its plan would cost. The server prices it with the
  same function the web quote uses, against the workspace's allowance and this grant's limits, with every route treated as not yet agreed
  to (the figures, and which routes still need the person's yes). It issues and keeps the quote; it reserves nothing and charges
  nothing. Approval is the person's, in a signed-in session. A re-quote replaces the issued record.
*/
export async function POST(request: Request) {
  if (!connectPlansEnabled()) return connectNotFound();
  const auth = await authorizeBridgeRequest(request);
  if (!auth.ok) return connectRefusal(auth.code, auth.status);
  const body = await readBoundedJson(request, 1_024);
  if (!body.ok) return connectRefusal(body.code, body.status);
  const value = body.value as Record<string, unknown> | null;
  if (value === null || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some((k) => k !== "planId" && k !== "order")
    || typeof value.planId !== "string" || (value.order !== undefined && value.order !== "smaller_first" && value.order !== "folder_order")) return connectRefusal("INPUT_INVALID", 400);
  const product = await authorizeFoundationProduct(auth.principal.workspaceKey, auth.principal.userId, "observer");
  if (!product.ok) return connectRefusal(product.code, product.status);
  const issued = await issueIngestQuote({
    workspaceKey: auth.principal.workspaceKey, planId: value.planId, grantId: auth.principal.grantId, userId: auth.principal.userId,
    consents: null, order: value.order as "smaller_first" | "folder_order" | undefined,
  });
  if (!issued.ok) return issued.status === 404 ? connectNotFound() : connectIngestRefusal(issued);
  return NextResponse.json({ code: "QUOTE_ISSUED", planId: value.planId, state: issued.state, quote: issued.quote }, { headers: NO_STORE });
}
