import { handleBridgeUpload } from "@/lib/ingest-upload";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/*
  POST /api/v1/ingest/upload/confirm (WO-CN-07). A Bridge says an approved item arrived and gives the digest it computed over what it sent.
  The same gate as the capability, then the stored object is checked against the plan (size, type, signature) before the admission is
  confirmed. A stored object that is not what was approved is ITEM_CHANGED and is not confirmed.
*/
export function POST(request: Request) {
  return handleBridgeUpload(request, "confirm");
}
