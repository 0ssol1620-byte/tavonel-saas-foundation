import { approvalMethodGuard, handleApproval } from "@/lib/workflow-mcp-approval-http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/*
  W35-03b: the trusted approval API (lib/workflow-mcp-approval-http.ts). POST only, same-origin, first-party. The workflow MCP has no
  route or tool that reaches it. Flag off: a bare 404 for every method; flag on: 405 for the others. No preflight is answered.
*/
export const POST = handleApproval;
const refused = approvalMethodGuard;
export const GET = refused;
export const HEAD = refused;
export const PUT = refused;
export const PATCH = refused;
export const DELETE = refused;
export { refused as OPTIONS };
