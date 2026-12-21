import { handleProtectedResourceMetadata, methodGuard } from "@/lib/workflow-mcp-issuer";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/* W35-03b: RFC 9728 protected resource metadata of the workflow MCP at its path-suffixed well-known URL (R3). The catch-all next to it answers only the read-only MCP and the agent MCP. GET only, public. Flag off: a bare 404 for every method; flag on: 405 for the others. */
export const GET = handleProtectedResourceMetadata;
const refused = methodGuard("GET");
export const HEAD = refused;
export const POST = refused;
export const PUT = refused;
export const PATCH = refused;
export const DELETE = refused;
export { refused as OPTIONS };
