import { handleAuthorizationServerMetadata, methodGuard } from "@/lib/workflow-mcp-issuer";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/* W35-03b: RFC 8414 metadata of the workflow MCP's own issuer (<origin>/api/mcp-workflow), at the path-inserted well-known URL. GET only, public. Flag off: a bare 404 for every method; flag on: 405 for the others. */
export const GET = handleAuthorizationServerMetadata;
const refused = methodGuard("GET");
export const HEAD = refused;
export const POST = refused;
export const PUT = refused;
export const PATCH = refused;
export const DELETE = refused;
export { refused as OPTIONS };
