import { NextResponse } from "next/server";
import { connectBridgeEnabled, connectCohortRefusal } from "@/lib/connect/connect-flags";
import { NO_STORE, connectNotFound, connectRefusal, connectStoreRefusal } from "@/lib/connect/connect-http";
import { requireConnectionManager, requireFoundationSession } from "@/lib/developer-auth";
import { readBoundedJson } from "@/lib/enterprise-http";
import { SOURCE_GRANT_STATUS, decideDeviceLogin, type EnvelopeInput } from "@/lib/source-grants";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX_BODY_BYTES = 4_096;
const ENVELOPE_KEYS = [
  "actions", "roots", "excludeProfiles", "maxFiles", "maxTotalBytes", "maxCredits", "maxCreditsPerPlan", "validUntil",
  "routePolicy", "shareWithAgent", "autoApprovePlans", "consentTextVersion", "shareConsent",
] as const;

/*
  POST /api/v1/ingest/device/approve (WO-CN-05; design 4.1). The person, signed in, allows or declines the computer that shows
  them a code: `{ userCode, decision: "allow" | "deny", ...envelope }`. A session only (a Bridge or agent credential is not a JWT:
  AUTH_REQUIRED), an owner or administrator of the workspace, outside the cohort or with the flag off a 404.
  The envelope -- actions, files, bytes, credits, per-plan credits, end date, route policy, what the assistant may see, whether plans
  inside it approve themselves -- is the person's choice and is enforced by the server on every later call, not by the Bridge.
  A free evaluation can allow a computer to scan and build on itself only: asking to send files is 402 TRIAL_LOCAL_ONLY.
  The consent text version the person saw must be the current one; the record is kept with the grant.
*/
export async function POST(request: Request) {
  if (!connectBridgeEnabled()) return connectNotFound();
  const auth = await requireFoundationSession(request, "observer");
  if (!auth.ok) return NextResponse.json({ code: auth.code }, { status: auth.status, headers: NO_STORE });
  if (auth.principal.kind !== "session" || connectCohortRefusal(auth.principal.workspaceKey) !== null) return connectNotFound();
  const roleRefusal = requireConnectionManager(auth.principal);
  if (roleRefusal) return connectRefusal(roleRefusal.code, roleRefusal.status);
  const body = await readBoundedJson(request, MAX_BODY_BYTES);
  if (!body.ok) return connectRefusal(body.code, body.status);
  const value = body.value;
  if (value === null || typeof value !== "object" || Array.isArray(value)) return connectRefusal("INPUT_INVALID", 400);
  const record = value as Record<string, unknown>;
  const allowed = new Set<string>(["userCode", "decision", ...ENVELOPE_KEYS]);
  if (Object.keys(record).some((key) => !allowed.has(key))) return connectRefusal("INPUT_INVALID", 400);
  const envelope = Object.fromEntries(ENVELOPE_KEYS.map((key) => [key, record[key]])) as EnvelopeInput;
  const decided = await decideDeviceLogin({
    workspaceKey: auth.principal.workspaceKey, userId: auth.principal.userId, authorizationRevision: auth.principal.authorizationRevision,
    trial: auth.principal.accessSource === "trial", userCode: record.userCode, decision: record.decision, envelope,
  });
  if (!decided.ok) return connectStoreRefusal(decided.code, SOURCE_GRANT_STATUS[decided.code]);
  if (decided.status === "denied") return NextResponse.json({ code: "DEVICE_LOGIN_DENIED_BY_PERSON" }, { headers: NO_STORE });
  return NextResponse.json({ code: "DEVICE_LOGIN_ALLOWED", grantId: decided.grantId, validUntil: decided.validUntil }, { status: 201, headers: NO_STORE });
}
