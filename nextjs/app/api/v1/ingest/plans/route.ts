import { NextResponse } from "next/server";
import { authorizeFoundationProduct } from "@/lib/billing-product-access";
import { authorizeBridgeRequest, requireBridgeAction } from "@/lib/bridge-auth";
import { connectPlansEnabled } from "@/lib/connect/connect-flags";
import { NO_STORE, connectIngestRefusal, connectNotFound, connectRefusal } from "@/lib/connect/connect-http";
import { readBoundedJson } from "@/lib/enterprise-http";
import { PLAN_BODY_MAX_BYTES, createIngestPlan, parseSubmittedPlan } from "@/lib/ingest-plans";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/*
  POST /api/v1/ingest/plans (WO-CN-06; design 4.3). The Bridge submits what it scanned and sorted: opaque item ids with type, size, a
  page claim and a route -- never a name, a path or content, and never what the person agreed to (a `consents` key is refused: only a
  person agrees). Idempotent by (grant, clientKey): the same key with the same plan answers with the same plan, with another plan it is
  409 IDEMPOTENCY_CONFLICT; a plan has at most 1,000 items and 128 for the cloud route. Needs a Bridge credential (tvnl_brg_) on a live
  grant with the plan flag on and the workspace in the cohort; a plan with cloud items needs a grant that may send files and an active
  product. Flag off or outside the cohort: 404.
*/
export async function POST(request: Request) {
  if (!connectPlansEnabled()) return connectNotFound();
  const auth = await authorizeBridgeRequest(request);
  if (!auth.ok) return connectRefusal(auth.code, auth.status);
  const refusal = requireBridgeAction(auth.principal, "list_metadata");
  if (refusal) return connectRefusal(refusal.code, refusal.status);
  const body = await readBoundedJson(request, PLAN_BODY_MAX_BYTES);
  if (!body.ok) return connectRefusal(body.code, body.status);
  const submitted = parseSubmittedPlan(body.value);
  if (submitted === null) return connectRefusal("INPUT_INVALID", 400);
  if (submitted.items.some((item) => item.route === "cloud_native" || item.route === "cloud_ocr")) {
    const product = await authorizeFoundationProduct(auth.principal.workspaceKey, auth.principal.userId, "observer");
    if (!product.ok) return connectRefusal(product.code, product.status);
  }
  const created = await createIngestPlan(auth.principal, submitted);
  if (!created.ok) return connectIngestRefusal(created);
  return NextResponse.json({ code: created.created ? "PLAN_CREATED" : "PLAN_EXISTS", planId: created.planId, state: created.state }, { status: created.created ? 201 : 200, headers: NO_STORE });
}
