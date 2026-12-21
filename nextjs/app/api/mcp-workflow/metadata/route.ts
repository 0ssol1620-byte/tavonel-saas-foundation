import { NextResponse } from "next/server";
import { requestOrigin } from "@/lib/remote-mcp";
import { workflowMcpEnabled } from "@/lib/workflow-mcp";
import { methodGuard } from "@/lib/workflow-mcp-issuer";
import { workflowResourceMetadata } from "@/lib/workflow-mcp-oauth";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/*
  RFC 9728 protected-resource metadata of the Workflow Control MCP. Public, like the read-only MCP's. The 401 challenge of
  /api/mcp-workflow names this URL in `resource_metadata` (RFC 9728 section 5.1 allows any URL); W35-03b also serves the same
  document at the path-suffixed well-known form (/.well-known/oauth-protected-resource/api/mcp-workflow, R3).
*/
export function GET(request: Request) {
  if (!workflowMcpEnabled()) return new NextResponse(null, { status: 404 });
  return NextResponse.json(workflowResourceMetadata(requestOrigin(request)), { headers: { "Cache-Control": "no-store" } });
}

/* Every other method: 404 with the flag off (as a route that does not exist), 405 with it on. OPTIONS too (D2): never an affirmative preflight answer. */
const refused = methodGuard("GET");
export const HEAD = refused;
export const POST = refused;
export const PUT = refused;
export const PATCH = refused;
export const DELETE = refused;
export { refused as OPTIONS };
