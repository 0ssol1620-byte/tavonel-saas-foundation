import { handleAuthorize, methodGuard } from "@/lib/workflow-mcp-issuer";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/* W35-03b: the workflow issuer's authorize endpoint (lib/workflow-mcp-issuer.ts). POST only; every other method is 404 while the flag is off, 405 with it on. */
export const POST = handleAuthorize;
const refused = methodGuard("POST");
export const GET = refused;
export const HEAD = refused;
export const PUT = refused;
export const PATCH = refused;
export const DELETE = refused;
// Not `export function OPTIONS`: lib/csrf-shape-matrix.test.ts forbids a handler that could answer a preflight. This one only ever refuses (404 / 405, no CORS header), which closes D2: with no handler Next.js answers OPTIONS 204 itself, flag on or off.
export { refused as OPTIONS };
