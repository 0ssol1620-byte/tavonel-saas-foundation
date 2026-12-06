import { defaultRouteDeps } from "@/lib/large-intake/default-deps";
import { handleCreateRun } from "@/lib/large-intake/handlers";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** WO-LI-1. 404 unless TAVONEL_LARGE_INTAKE_PLAN_ENABLED is "true". */
export const POST = (request: Request) => handleCreateRun(request, defaultRouteDeps());
