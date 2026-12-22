import { NextResponse } from "next/server";
import { requestOrigin } from "@/lib/remote-mcp";
import { workflowMcpEnabled } from "@/lib/workflow-mcp";
import { workflowResourceMetadata } from "@/lib/workflow-mcp-oauth";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/*
  RFC 9728 protected-resource metadata of the Workflow Control MCP. Public, like the read-only MCP's. The
  401 challenge of /api/mcp-workflow names this URL in `resource_metadata`, which RFC 9728 section 5.1
  allows to be any URL. The path-suffixed well-known form
  (/.well-known/oauth-protected-resource/api/mcp-workflow) lives outside this work order's write scope: it
  is request R3 in the W35-03 receipt.
*/
export function GET(request: Request) {
  if (!workflowMcpEnabled()) return new NextResponse(null, { status: 404 });
  return NextResponse.json(workflowResourceMetadata(requestOrigin(request)), { headers: { "Cache-Control": "no-store" } });
}

/* Every other method: 404 with the flag off (as a route that does not exist), 405 with it on. No preflight answer. */
const notAllowed = () => (workflowMcpEnabled() ? new NextResponse(null, { status: 405, headers: { Allow: "GET", "Cache-Control": "no-store" } }) : new NextResponse(null, { status: 404 }));
export const HEAD = notAllowed;
export const POST = notAllowed;
export const PUT = notAllowed;
export const PATCH = notAllowed;
export const DELETE = notAllowed;
