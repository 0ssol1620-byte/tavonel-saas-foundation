import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const measure = vi.hoisted(() => vi.fn());
vi.mock("./v2-corpus-reduce-runtime", () => ({ measureCorpusDocuments: measure }));

import { enqueueCorpusCompile } from "./compile-job-store";
import { planCorpusBatches } from "./corpus-batching";
import { planCorpusReduce, type CorpusDocument } from "./v2-corpus-reduce";
import { resolveCorpusParts } from "./v2-corpus-reduce-parts";
import { createCorpusReducePorts } from "./v2-corpus-reduce-ports";

const WORKSPACE = "pilot-abc";
const USER = "11111111-1111-4111-8111-111111111111";
const actor = { createdByUserId: USER, authorizationRevision: 1, connectorViewerEnabled: false };
const docs = Array.from({ length: 20 }, (_, i) => `aaaaaaaa-0000-4000-8000-${String(i).padStart(12, "0")}`);
// 480 regions each: five fill the 2,400 a shard may hold, so twenty are four shards, not a part of 12 and one of 8.
const figures = (ids: readonly string[]): CorpusDocument[] => ids.map((documentId) =>
  ({ documentId, documentSha256: "a".repeat(64), regionCount: 480, inputBytes: 1_000 }));

/** The enqueue RPC and the job table, one row per idempotency key and per corpus slot. */
function database() {
  const rows = new Map<string, Record<string, unknown>>();
  vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/foundation_compile_jobs")) {
      const corpus = url.searchParams.get("corpus_id");
      return new Response(JSON.stringify([...rows.values()]
        .filter((row) => `eq.${String(row.corpus_id)}` === corpus)
        .sort((a, b) => Number(a.batch_index) - Number(b.batch_index))));
    }
    if (url.pathname.endsWith("/v2_corpus_reduce_plans")) {
      if (url.searchParams.get("offset") !== "0") return new Response("[]");
      return new Response(JSON.stringify([{ corpus_id: state.plan!.corpusId, version: 1, status: "planned", updated_at: "",
        digest: state.plan!.root.digest, shard_count: state.plan!.shards.length, plan: state.plan }]));
    }
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    const key = body.p_idempotency_key as string;
    const found = rows.get(key);
    const taken = [...rows.values()].some((row) => body.p_corpus_id !== null
      && row.corpus_id === body.p_corpus_id && row.batch_index === body.p_batch_index);
    if (!found && taken) return new Response("{}", { status: 409 });
    const row = found ?? {
      job_id: body.p_job_id, workspace_key: WORKSPACE, state: "preflight", compilation_mode: "document_batch",
      idempotency_key: key, document_ids: body.p_document_ids, documents_total: (body.p_document_ids as string[]).length,
      documents_ready: 0, corpus_id: body.p_corpus_id, batch_index: body.p_batch_index, batch_count: body.p_batch_count,
    };
    rows.set(key, row);
    return new Response(JSON.stringify([{ ...row, created: !found }]));
  });
  const state: { rows: typeof rows; plan?: ReturnType<typeof planCorpusReduce> } = { rows };
  return state;
}

const partsOfRows = (db: ReturnType<typeof database>) => [...db.rows.values()].map((row) => row.document_ids as string[]);

async function submit() {
  const partition = await resolveCorpusParts(WORKSPACE, docs);
  if (!partition.ok) return partition;
  return enqueueCorpusCompile({ workspaceKey: WORKSPACE, ...actor, documentIds: docs,
    ...(partition.value ? { parts: partition.value } : {}) });
}

beforeEach(() => {
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://example.supabase.co");
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "x".repeat(64));
  vi.stubEnv("TAVONEL_CORPUS_REDUCE", "true");
  measure.mockReset().mockImplementation(async (_candidate, ids: string[]) => ({ ok: true, value: figures(ids) }));
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("corpus_reduce aligned parts", () => {
  it("compiles a twenty-document corpus of four shards once: the parts are the shards", async () => {
    const db = database();
    const submitted = await submit();
    if (!submitted.ok) throw new Error(submitted.code);
    expect(partsOfRows(db).map((ids) => ids.length)).toEqual([5, 5, 5, 5]);

    // Plan as sync does, with each document's part, then ask the queue for every shard.
    const rows = [...db.rows.values()];
    const documents = figures(docs).map((document) => ({ ...document,
      compilePart: String(rows.find((row) => (row.document_ids as string[]).includes(document.documentId))!.batch_index) }));
    db.plan = planCorpusReduce({ workspaceKey: WORKSPACE, corpusId: submitted.value.corpusId, documents });
    expect(db.plan.shards).toHaveLength(4);
    const ports = createCorpusReducePorts({ workspaceKey: WORKSPACE, corpusId: submitted.value.corpusId, actor });
    expect((await ports.load()).ok).toBe(true);
    const taken: string[] = [];
    for (const shard of db.plan.shards) {
      const job = await ports.enqueue({ documentIds: shard.documents.map((d) => d.documentId), buildKey: shard.buildKey });
      if (!job.ok) throw new Error(job.code);
      taken.push(job.value.jobId);
    }
    expect(db.rows.size).toBe(4);
    expect(taken.sort()).toEqual(submitted.value.parts.map((part) => part.jobId).sort());
  });

  it("keeps the fixed parts, and measures nothing, with the flag off", async () => {
    vi.stubEnv("TAVONEL_CORPUS_REDUCE", "");
    const db = database();
    await submit();
    expect(partsOfRows(db).map((ids) => ids.length)).toEqual([12, 8]);
    expect(measure).not.toHaveBeenCalled();
  });

  it("submits the fixed parts when a document cannot be measured", async () => {
    measure.mockResolvedValue({ ok: false, code: "V2_STORE_FAILED" });
    const db = database();
    await submit();
    expect(partsOfRows(db).map((ids) => ids.length)).toEqual([12, 8]);
  });

  it.each([
    ["aligned", true],
    ["fixed", false],
  ])("answers a resubmission with the same %s jobs, whatever can be measured by then", async (_name, measurable) => {
    if (!measurable) measure.mockResolvedValue({ ok: false, code: "V2_STORE_FAILED" });
    const db = database();
    const first = await submit();
    measure.mockReset().mockImplementation(async (_candidate, ids: string[]) =>
      measurable ? { ok: false, code: "V2_STORE_FAILED" } : { ok: true, value: figures(ids) });
    const size = db.rows.size;
    const second = await submit();
    if (!first.ok || !second.ok) throw new Error("refused");
    expect(db.rows.size).toBe(size);
    expect(second.value.parts.map((part) => part.jobId)).toEqual(first.value.parts.map((part) => part.jobId));
    expect(measure).not.toHaveBeenCalled();
  });

  it("resumes a partly enqueued corpus only with the partition it started in", async () => {
    const db = database();
    await submit();
    for (const [key, row] of [...db.rows]) if (row.batch_index !== 0) db.rows.delete(key);

    measure.mockResolvedValue({ ok: false, code: "V2_STORE_FAILED" });
    expect(await submit()).toEqual({ ok: false, code: "COMPILE_JOB_STORE_READ_FAILED" });
    expect(db.rows.size).toBe(1);

    measure.mockImplementation(async (_candidate, ids: string[]) => ({ ok: true, value: figures(ids) }));
    await submit();
    expect(partsOfRows(db).map((ids) => ids.length)).toEqual([5, 5, 5, 5]);
  });

  it("resumes a corpus that started in the fixed parts in the fixed parts", async () => {
    measure.mockResolvedValue({ ok: false, code: "V2_STORE_FAILED" });
    const db = database();
    await submit();
    for (const [key, row] of [...db.rows]) if (row.batch_index !== 0) db.rows.delete(key);
    measure.mockImplementation(async (_candidate, ids: string[]) => ({ ok: true, value: figures(ids) }));
    await submit();
    expect(partsOfRows(db)).toEqual(planCorpusBatches(docs).map((batch) => batch.documentIds));
  });

  it("enqueues nothing while the existing parts cannot be read", async () => {
    const rpc = vi.fn(async () => new Response("{}", { status: 500 }));
    vi.stubGlobal("fetch", rpc);
    expect(await submit()).toEqual({ ok: false, code: "COMPILE_JOB_STORE_READ_FAILED" });
    expect(rpc).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["misses a document", [docs.slice(0, 12), docs.slice(12, 19)]],
    ["repeats a document", [docs.slice(0, 12), [...docs.slice(12), docs[0]!]]],
    ["has a part over one compile", [docs.slice(0, 13), docs.slice(13)]],
    ["has an empty part", [docs.slice(0, 12), docs.slice(12), []]],
  ])("refuses a partition that %s", async (_name, parts) => {
    const db = database();
    expect(await enqueueCorpusCompile({ workspaceKey: WORKSPACE, ...actor, documentIds: docs, parts }))
      .toEqual({ ok: false, code: "COMPILE_JOB_SCOPE_INVALID" });
    expect(db.rows.size).toBe(0);
  });
});
