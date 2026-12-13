import { handleJevGateDispatch } from "@/lib/jev-gate-dispatch-handler";
import { createSupabaseJevGateStore } from "@/lib/jev-gate-control-plane";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 30;

export async function POST(request: Request) {
  return handleJevGateDispatch(request, {
    env: process.env,
    store: createSupabaseJevGateStore(),
  });
}
