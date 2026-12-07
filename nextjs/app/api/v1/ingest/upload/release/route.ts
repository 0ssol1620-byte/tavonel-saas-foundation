import { handleBridgeUpload } from "@/lib/ingest-upload";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/*
  POST /api/v1/ingest/upload/release (WO-CN-07). Gives back the hold of an approved item whose transfer failed. It never removes a stored
  object: a stored one is UPLOAD_ALREADY_STORED, and no Bridge route deletes a document.
*/
export function POST(request: Request) {
  return handleBridgeUpload(request, "release");
}
