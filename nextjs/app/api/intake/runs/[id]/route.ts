import { defaultRouteDeps } from "@/lib/large-intake/default-deps";
import { handleGetRun, handleRunAction } from "@/lib/large-intake/handlers";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Context = { params: Promise<{ id: string }> };

/** WO-LI-1. 404 unless TAVONEL_LARGE_INTAKE_PLAN_ENABLED is "true". */
export async function GET(request: Request, context: Context) {
  return handleGetRun(request, (await context.params).id, defaultRouteDeps());
}

export async function POST(request: Request, context: Context) {
  return handleRunAction(request, (await context.params).id, defaultRouteDeps());
}
