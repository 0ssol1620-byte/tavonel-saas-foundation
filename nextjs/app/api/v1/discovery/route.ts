import { NextResponse } from "next/server";
import { DISCOVERY_SCHEMA_VERSION, buildDiscoverySummary } from "@/lib/discovery-summary";
import type { DocumentListPartial, PipelineDocument } from "@/lib/pipeline";
import { GET as listDocuments } from "../../documents/route";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

/*
  GET /v1/discovery -- counts about the sources the caller can already list (lib/discovery-summary.ts).

  The listing is the source list route itself, called in this process: documents:read, the observer plan, the member source
  scope, tombstones and connector access are exactly its own, and a refusal is passed through as it answers it. No row of
  that listing leaves this handler.
*/
export async function GET(request: Request) {
  const response = await listDocuments(request);
  if (!response.ok) return response;
  const body = await response.json() as { workspaceId: string; documents: PipelineDocument[]; partial?: DocumentListPartial };
  const summary = await buildDiscoverySummary(body.workspaceId, body.documents, body.partial);
  return NextResponse.json(
    { code: "OK", schema_version: DISCOVERY_SCHEMA_VERSION, ...summary },
    { headers: { "Cache-Control": "no-store" } },
  );
}
