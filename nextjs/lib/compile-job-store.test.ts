import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enqueueCorpusCompile, readCorpusParts } from "./compile-job-store";
import { CORPUS_MAX_DOCUMENTS } from "./compile-limits";

/*
  TAVONEL_CORPUS_REDUCE does not change what a corpus submission enqueues. The part jobs are the only record of which
  documents a corpus holds (v2-corpus-reduce-runtime readCorpusDocuments, the corpus status route), so the flag avoids
  the second compile on the corpus_reduce side instead (v2-corpus-reduce-ports).
*/

const WORKSPACE = "pilot-abc";
const USER = "11111111-1111-4111-8111-111111111111";
const docs = (n: number) => Array.from({ length: n }, (_, i) => `aaaaaaaa-0000-4000-8000-${String(i).padStart(12, "0")}`);
const submit = (count: number) => enqueueCorpusCompile({
  workspaceKey: WORKSPACE, createdByUserId: USER, authorizationRevision: 1, connectorViewerEnabled: false,
  documentIds: docs(count),
});

/** The enqueue RPC, one row per idempotency key. `bodies` is every call, without the random job id. */
function database() {
  const rows = new Map<string, Record<string, unknown>>();
  const bodies: Record<string, unknown>[] = [];
  const reads: URL[] = [];
  vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/foundation_compile_jobs")) {
      reads.push(url);
      return new Response("[]");
    }
    const { p_job_id: jobId, ...body } = JSON.parse(String(init?.body)) as Record<string, unknown>;
    bodies.push(body);
    const key = body.p_idempotency_key as string;
    const found = rows.get(key);
    const row = found ?? { job_id: jobId, state: "preflight", idempotency_key: key,
      corpus_id: body.p_corpus_id, batch_index: body.p_batch_index };
    rows.set(key, row);
    return new Response(JSON.stringify([{ ...row, created: !found }]));
  });
  return { rows, bodies, reads };
}

beforeEach(() => {
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://example.supabase.co");
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "x".repeat(64));
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("a corpus submission and TAVONEL_CORPUS_REDUCE", () => {
  it("enqueues the same part jobs, with the same identities, on and off", async () => {
    const run = async (flag: string) => {
      vi.stubEnv("TAVONEL_CORPUS_REDUCE", flag);
      const db = database();
      const result = await submit(30);
      if (!result.ok) throw new Error(result.code);
      return { bodies: db.bodies, corpusId: result.value.corpusId, batchCount: result.value.batchCount };
    };
    const off = await run("");
    expect(off.batchCount).toBe(3);
    expect(off.bodies).toHaveLength(3);
    expect(await run("true")).toEqual(off);
  });

  it.each(["", "true"])("creates nothing on a resubmission (flag %j)", async (flag) => {
    vi.stubEnv("TAVONEL_CORPUS_REDUCE", flag);
    const db = database();
    const [first, second] = [await submit(30), await submit(30)];
    if (!first.ok || !second.ok) throw new Error("refused");
    expect(db.rows.size).toBe(3);
    expect(second.value.parts.map((part) => part.jobId)).toEqual(first.value.parts.map((part) => part.jobId));
    expect(second.value.parts.some((part) => part.created)).toBe(false);
  });

  it("reads as many parts as a corpus can have", async () => {
    const db = database();
    await readCorpusParts(WORKSPACE, `corpus-${"a".repeat(32)}`);
    expect(db.reads[0]!.searchParams.get("limit")).toBe(String(CORPUS_MAX_DOCUMENTS));
  });
});
