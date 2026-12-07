import { handleBridgeUpload } from "@/lib/ingest-upload";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/*
  POST /api/v1/ingest/sync (WO-CN-07). The check a Bridge makes before it sends anything after a pause, a restart or a reconnect: is this
  computer still allowed, what is left of its limit, and is the plan it holds still the one the person approved at the price they saw.
  Read-only; reserves and charges nothing. A revoked or expired grant is refused with the credential, before anything is read.
*/
export function POST(request: Request) {
  return handleBridgeUpload(request, "sync");
}
