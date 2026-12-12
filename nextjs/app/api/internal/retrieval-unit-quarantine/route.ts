import { NextResponse } from "next/server";
import {
  clearRetrievalUnitQuarantine,
  quarantineRetrievalUnit,
} from "@/lib/retrieval-store";
import { authorizeSyntheticCanary } from "@/lib/r2-synthetic-canary";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const HEADERS = { "Cache-Control": "no-store" };

function authorized(request: Request): boolean {
  const configured = [process.env.FOUNDATION_WORKER_SECRET, process.env.CRON_SECRET]
    .map((value) => value?.trim() ?? "")
    .filter((value) => value.length >= 32);
  return configured.some((secret) =>
    authorizeSyntheticCanary(request.headers.get("authorization"), secret),
  );
}

/*
  POST /api/internal/retrieval-unit-quarantine -- the operator lever for BACKLOG #23
  option B. Body: { action: "quarantine" | "clear", workspaceKey, unitId, reason,
  actor? }.

  Quarantining a unit excludes it from lexical/dense candidate generation (inside the
  search RPCs) and from structure seeding, document admission, and final hydration (in
  retrieval-store.ts), so search_world and ask_world stop surfacing it on every surface.
  Nothing is deleted or edited: the unit row, its evidence, and the audit event stay, and
  "clear" restores the unit exactly as it was. Both actions are idempotent.

  Shared-secret bearer only, same posture as /api/internal/remote-mcp/revoke-all: closed
  when no secret is configured, POST only so a cron GET can never fire it, and no
  customer principal can reach it. The database records the audit event in the same
  transaction as the state change (migration 20261212140000); the log line here carries
  no reason text and no unit content.
*/
export async function POST(request: Request) {
  if (!authorized(request)) {
    return NextResponse.json(
      { code: "RETRIEVAL_UNIT_QUARANTINE_NOT_AUTHORIZED" },
      { status: 401, headers: HEADERS },
    );
  }

  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  const action = body?.action;
  const workspaceKey = body?.workspaceKey;
  const unitId = body?.unitId;
  const reason = body?.reason;
  const actor =
    typeof body?.actor === "string" && body.actor.trim().length > 0
      ? body.actor
      : "operator:internal-route";
  if (
    (action !== "quarantine" && action !== "clear") ||
    typeof workspaceKey !== "string" ||
    typeof unitId !== "string" ||
    typeof reason !== "string"
  ) {
    return NextResponse.json(
      { code: "RETRIEVAL_UNIT_QUARANTINE_REQUEST_INVALID" },
      { status: 400, headers: HEADERS },
    );
  }

  const input = { workspaceKey, unitId, reason, actor };
  const result =
    action === "quarantine"
      ? await quarantineRetrievalUnit(input)
      : await clearRetrievalUnitQuarantine(input);
  if (!result.ok) {
    const status = result.code === "RETRIEVAL_SCOPE_INVALID" ? 400 : 503;
    return NextResponse.json({ code: result.code }, { status, headers: HEADERS });
  }

  console.info(
    JSON.stringify({
      event:
        action === "quarantine"
          ? "retrieval_unit_quarantined"
          : "retrieval_unit_quarantine_cleared",
      workspaceKey,
      unitId,
      actor,
      quarantineId: result.value.quarantineId,
    }),
  );
  return NextResponse.json(
    {
      code: action === "quarantine" ? "QUARANTINED" : "CLEARED",
      quarantineId: result.value.quarantineId,
      ...("alreadyActive" in result.value
        ? { alreadyActive: result.value.alreadyActive }
        : { alreadyCleared: result.value.alreadyCleared }),
    },
    { headers: HEADERS },
  );
}
