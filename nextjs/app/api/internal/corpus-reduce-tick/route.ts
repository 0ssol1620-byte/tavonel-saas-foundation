import { NextResponse } from "next/server";
import { CORPUS_ID_PATTERN } from "@/lib/corpus-batching";
import { isInternalWorkerAuthorized } from "@/lib/internal-worker-auth";
import { corpusReduceEnabled } from "@/lib/v2-corpus-reduce";
import type { CorpusCandidate } from "@/lib/v2-corpus-reduce-job";
import { validWorkspace } from "@/lib/v2-postgrest";
import { runCorpusReduceTick } from "@/lib/v2-corpus-reduce-runtime";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

const HEADERS = { "Cache-Control": "no-store" };
/** No new corpus or turn starts after this; the rest of maxDuration is for the one already running. */
const TICK_BUDGET_MS = 35_000;

const answer = (body: object, status: number) => NextResponse.json(body, { status, headers: HEADERS });

/*
  The corpus_reduce cron. Cross-tenant by design like the jobs worker, so it takes the same two infrastructure secrets
  and is closed when neither is set. With TAVONEL_CORPUS_REDUCE unset -- production -- it is a 404 and reads nothing.

  A plain tick also plans a few corpora that have no plan yet or a settled one that changed (runCorpusReduceTick).
  ?mode=sync also re-reads each corpus's documents and re-plans what changed. A POST body {workspaceKey, corpusId}
  with mode=sync takes that one corpus, without waiting for a tick to reach it.
*/
async function run(request: Request) {
  if (!corpusReduceEnabled()) return answer({ code: "CORPUS_REDUCE_DISABLED" }, 404);
  if (!isInternalWorkerAuthorized(request)) return answer({ code: "CORPUS_REDUCE_NOT_AUTHORIZED" }, 401);

  const mode = new URL(request.url).searchParams.get("mode") ?? "build";
  if (mode !== "build" && mode !== "sync") return answer({ code: "CORPUS_REDUCE_MODE_INVALID" }, 400);

  let only: CorpusCandidate | undefined;
  // An empty POST is a plain tick, whether or not the server hands it a body stream.
  const text = request.method === "POST" ? (await request.text()).trim() : "";
  if (text) {
    let body: { workspaceKey?: unknown; corpusId?: unknown } | null = null;
    try {
      if (text.length <= 1_024) body = JSON.parse(text) as typeof body;
    } catch {
      // Refused below with the rest of the malformed bodies.
    }
    const { workspaceKey, corpusId } = body ?? { workspaceKey: null, corpusId: null };
    if (mode !== "sync" || typeof workspaceKey !== "string" || !validWorkspace(workspaceKey)
      || typeof corpusId !== "string" || !CORPUS_ID_PATTERN.test(corpusId)) {
      return answer({ code: "CORPUS_REDUCE_BODY_INVALID" }, 400);
    }
    only = { workspaceKey, corpusId };
  }

  const result = await runCorpusReduceTick({ mode, only, deadline: Date.now() + TICK_BUDGET_MS });
  return answer(result, result.outcome === "store_error" ? 503 : 200);
}

export const GET = run;
export const POST = run;
