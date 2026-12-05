import { NextResponse } from "next/server";
import { authorizationServerMetadata, remoteMcpCorsHeaders, remoteMcpEnabled, requestOrigin } from "@/lib/remote-mcp";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/* RFC 8414 authorization server metadata for the remote MCP (G11, contract stage). */
export function GET(request: Request) {
  if (!remoteMcpEnabled()) return new NextResponse(null, { status: 404 });
  return NextResponse.json(authorizationServerMetadata(requestOrigin(request)), { headers: { "Cache-Control": "no-store", ...remoteMcpCorsHeaders("metadata") } });
}

/* CORS preflight (TAVONEL_REMOTE_MCP_CORS): the headers are empty while the flag is off, and the answer is what the framework gave before. */
export function OPTIONS() {
  if (!remoteMcpEnabled()) return new NextResponse(null, { status: 404 });
  return new NextResponse(null, { status: 204, headers: { Allow: "GET, OPTIONS", ...remoteMcpCorsHeaders("metadata") } });
}
