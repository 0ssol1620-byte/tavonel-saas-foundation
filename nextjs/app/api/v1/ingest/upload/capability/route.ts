import { handleBridgeUpload } from "@/lib/ingest-upload";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/*
  POST /api/v1/ingest/upload/capability (WO-CN-07). A Bridge asks for the one-use upload URL of one item the person approved. Needs a
  tvnl_brg_ credential on a live grant that may send files, both Connect flags on and the workspace in the cohort (else 404). Metadata only:
  plan id, item id and the size the Bridge just measured. Refused: an item the approval does not list, a route the person did not agree to, a
  file whose size is not the planned one, a price that moved, anything past the envelope the approval charged. The upload routes under
  /uploads are not touched.
*/
export function POST(request: Request) {
  return handleBridgeUpload(request, "capability");
}
