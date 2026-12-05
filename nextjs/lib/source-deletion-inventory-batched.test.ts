import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { runSourceDeletionInventoryAttestation } from "./source-deletion-inventory";
import {
  BATCH_RUN_BUDGET_MS,
  CHAIN_SEED,
  classifyScanFailure,
  batchedInventoryEnabled,
  extendInventoryChain,
  runBatchedInventory,
  type BatchedInventoryDependencies,
} from "./source-deletion-inventory-batched";
import {
  BATCHED_MAX_OBJECTS,
  INVENTORY_BATCH_MAX_BYTES,
  INVENTORY_BATCH_MAX_OBJECTS,
  listFoundationSourceInventoryPage,
  type InventoryCursor,
} from "./source-deletion-inventory-pages-r2";
import type {
  SourceDeletionInventoryBatch,
  SourceDeletionInventoryCandidate,
  SourceDeletionInventoryProgress,
  SourceDeletionInventoryRestart,
} from "./source-deletion-inventory-store";
import { runSourceDeletionSweep, runSourceDeletionSweepBurst } from "./source-deletion-sweeper";
import type { DeletionCandidate } from "./source-deletion-sweeper";
import { customerDeletionReceipt, deletionProgress, type CustomerSourceDeletionStatus } from "./customer-source-lifecycle";

const signer = {
  accountId: "account",
  bucket: "tavonel-saas-foundation-quarantine",
  accessKeyId: "access",
  secretAccessKey: "secret",
};
const deletionId = `sha256:${"a".repeat(64)}`;
const sourceId = `src-${"b".repeat(64)}`;
const documentId = "11111111-1111-4111-8111-111111111111";
const workspaceKey = "pilot-acme01";
const candidate: SourceDeletionInventoryCandidate = {
  deletionId, workspaceKey, sourceId, documentIds: [documentId], worldObjectKeys: [],
};
const sha = (seed: string) => `sha256:${createHash("sha256").update(seed).digest("hex")}`;

const q = (name: string) => `quarantine/${workspaceKey}/${documentId}/${name}`;
const im = (name: string) => `immutable/${workspaceKey}/${workspaceKey}/${documentId}/${name}`;
/** A split source: parts and sanitized parts, a parts manifest, OCR json, rasters. */
function splitSource(parts: number, rasters = 0) {
  const objects = new Map<string, number>();
  objects.set(q("source"), 40);
  objects.set(im("parts-manifest.json"), 10);
  objects.set(im("ocr.json"), 20);
  for (let i = 0; i < parts; i += 1) {
    const n = String(i).padStart(4, "0");
    objects.set(q(`parts/part-${n}.pdf`), 100 + i);
    objects.set(im(`parts/part-${n}.sanitized.pdf`), 90 + i);
  }
  for (let i = 0; i < rasters; i += 1) objects.set(im(`raster/page-${String(i).padStart(5, "0")}.png`), 5);
  return objects;
}

function fakeR2(objects: Map<string, number>, options: { failAfter?: number } = {}) {
  let calls = 0;
  return vi.fn(async (input: string | URL | Request) => {
    calls += 1;
    if (options.failAfter !== undefined && calls > options.failAfter) return new Response("boom", { status: 503 });
    const url = new URL(String(input));
    const prefix = url.searchParams.get("prefix") ?? "";
    const startAfter = url.searchParams.get("start-after");
    const max = Number(url.searchParams.get("max-keys"));
    const keys = [...objects.keys()].filter((key) => key.startsWith(prefix) && (startAfter === null || key > startAfter)).sort();
    const page = keys.slice(0, max);
    const xml = `<?xml version="1.0"?><ListBucketResult><IsTruncated>${keys.length > max}</IsTruncated>${
      page.map((key) => `<Contents><Key>${key}</Key><Size>${objects.get(key)}</Size></Contents>`).join("")}</ListBucketResult>`;
    return new Response(xml, { status: 200 });
  });
}

async function drain(fetcher: typeof fetch, extra: Partial<Parameters<typeof listFoundationSourceInventoryPage>[5]> = {}) {
  const pages: { objects: { key: string; sizeBytes: number }[]; cursor: InventoryCursor }[] = [];
  let cursor: InventoryCursor | null = null;
  for (let guard = 0; guard < 10_000; guard += 1) {
    const page = await listFoundationSourceInventoryPage(
      signer, workspaceKey, [documentId], [], cursor,
      { maxObjects: INVENTORY_BATCH_MAX_OBJECTS, maxBytes: INVENTORY_BATCH_MAX_BYTES, ...extra }, fetcher);
    if (!page.ok) throw new Error(page.code);
    if (page.objects.length > 0) pages.push({ objects: page.objects, cursor: page.nextCursor });
    if (page.done) return pages;
    cursor = page.nextCursor;
  }
  throw new Error("did not terminate");
}

describe("paged R2 inventory (WO-LI-3)", () => {
  it("pages a split source in bounded batches and reproduces the full listing exactly once", async () => {
    const source = splitSource(256);
    const fetcher = fakeR2(source) as unknown as typeof fetch;
    const pages = await drain(fetcher);
    const keys = pages.flatMap((page) => page.objects.map((object) => object.key));
    expect(pages.every((page) => page.objects.length <= INVENTORY_BATCH_MAX_OBJECTS)).toBe(true);
    expect(pages.length).toBeGreaterThan(256 * 2 / INVENTORY_BATCH_MAX_OBJECTS);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys.length).toBe(source.size);
    expect([...keys].sort()).toEqual([...source.keys()].sort());
    // The one-pass lister's 512-object / 1 GiB refusals are not what bounds this.
    expect(source.size).toBeGreaterThan(512);
  });

  it("closes a batch on bytes before it reaches the object count", async () => {
    const source = new Map<string, number>();
    for (let i = 0; i < 6; i += 1) source.set(q(`big-${i}`), 50 * 1024 * 1024);
    const pages = await drain(fakeR2(source) as unknown as typeof fetch);
    expect(pages.map((page) => page.objects.length)).toEqual([2, 2, 2]);
  });

  it("refuses a key outside the document's own prefixes instead of paging it", async () => {
    const foreign = `quarantine/pilot-other01/${documentId}/source`;
    const fetcher = vi.fn(async () => new Response(
      `<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>${foreign}</Key><Size>5</Size></Contents></ListBucketResult>`,
      { status: 200 })) as unknown as typeof fetch;
    await expect(listFoundationSourceInventoryPage(signer, workspaceKey, [documentId], [], null, undefined, fetcher))
      .resolves.toEqual({ ok: false, code: "SOURCE_INVENTORY_OBJECT_OUT_OF_SCOPE" });
  });

  it("refuses a cursor that does not belong to the scans it continues, and an oversized object", async () => {
    const fetcher = fakeR2(splitSource(2)) as unknown as typeof fetch;
    for (const cursor of [
      { scan: 99, after: null },
      { scan: -1, after: null },
      { scan: 0, after: "somewhere/else" },
    ]) {
      await expect(listFoundationSourceInventoryPage(signer, workspaceKey, [documentId], [], cursor, undefined, fetcher))
        .resolves.toEqual({ ok: false, code: "SOURCE_INVENTORY_CURSOR_INVALID" });
    }
    const huge = new Map([[q("huge"), 64 * 1024 * 1024 + 1]]);
    await expect(listFoundationSourceInventoryPage(
      signer, workspaceKey, [documentId], [], null, undefined, fakeR2(huge) as unknown as typeof fetch))
      .resolves.toEqual({ ok: false, code: "SOURCE_INVENTORY_OBJECT_TOO_LARGE" });
  });

  it("fails closed when R2 errors, and never reports a partial page as done", async () => {
    const page = await listFoundationSourceInventoryPage(
      signer, workspaceKey, [documentId], [], null, undefined, fakeR2(splitSource(4), { failAfter: 0 }) as unknown as typeof fetch);
    expect(page).toEqual({ ok: false, code: "SOURCE_INVENTORY_LIST_FAILED" });
  });
});

/** A deterministic clock: every reading is one millisecond later than the last. No real time. */
function fakeClock(start = Date.parse("2026-11-30T12:00:00Z")) {
  let t = start;
  const clock = () => (t += 1);
  return Object.assign(clock, { advance: (ms: number) => { t += ms; }, at: () => t });
}

/**
 * The database contract, in memory: generations, contiguous batches, replay, conflict, scope, the
 * restart backoff and exhaustion, then one seal. Rows of a superseded generation stay (evidence).
 */
function fakeStore(options: {
  failRecordAt?: number;
  ownKeys?: (key: string) => boolean;
} = {}) {
  const clock = fakeClock();
  const batches: SourceDeletionInventoryBatch[] = [];
  const state = {
    attested: false, finalizeCalls: 0, log: [] as string[],
    generation: 0, notBefore: null as number | null, restartCalls: [] as string[],
    restartArgs: [] as [number, string, boolean][],
  };
  const own = options.ownKeys ?? ((key: string) => key.startsWith(`quarantine/${workspaceKey}/${documentId}/`)
    || key.startsWith(`immutable/${workspaceKey}/${workspaceKey}/${documentId}/`));
  const current = () => batches.filter((batch) => batch.generation === state.generation);
  const progress = (): SourceDeletionInventoryProgress => {
    const rows = current();
    const last = rows.at(-1);
    return {
      generation: state.generation,
      notBefore: state.notBefore === null ? null : new Date(state.notBefore).toISOString(),
      exhausted: state.generation === 5,
      batchCount: rows.length,
      objectCount: rows.reduce((sum, batch) => sum + batch.objects.length, 0),
      totalBytes: rows.reduce((sum, batch) => sum + batch.objects.reduce((s, o) => s + o.sizeBytes, 0), 0),
      chainSha256: last?.chainSha256 ?? null,
      nextCursor: last?.nextCursor ?? null,
      attested: state.attested,
    };
  };
  const refuse = { ok: false as const, code: "SOURCE_INVENTORY_STORE_FAILED" };
  const deps = {
    readProgress: vi.fn(async () => ({ ok: true as const, progress: progress() })),
    recordBatch: vi.fn(async (batch: SourceDeletionInventoryBatch) => {
      if (options.failRecordAt === batch.batchIndex && batch.generation === 0) return refuse;
      if (batch.generation !== state.generation) return refuse; // GENERATION_STALE
      if (state.notBefore !== null && state.notBefore > clock()) return refuse; // RESCAN_BACKOFF
      const rows = current();
      const existing = rows[batch.batchIndex];
      if (existing) {
        return existing.chainSha256 === batch.chainSha256 && existing.listingSha256 === batch.listingSha256
          ? { ok: true as const, status: "replayed" as const }
          : refuse;
      }
      if (state.attested || batch.batchIndex !== rows.length) return refuse;
      if (batch.objects.some((object) => !own(object.key))) return refuse;
      const seen = new Set(rows.flatMap((b) => b.objects.map((o) => o.key)));
      if (batch.objects.some((object) => seen.has(object.key))) return refuse;
      if (batch.prevChainSha256 !== (rows.at(-1)?.chainSha256 ?? null)) return refuse;
      batches.push(batch);
      state.log.push(`batch:${state.generation}.${batch.batchIndex}`);
      return { ok: true as const, status: "recorded" as const };
    }),
    finalize: vi.fn(async (input: { generation: number; batchCount: number; objectCount: number; chainSha256: string }) => {
      state.finalizeCalls += 1;
      state.log.push("finalize");
      const p = progress();
      if (input.generation !== state.generation || input.batchCount !== p.batchCount
          || input.objectCount !== p.objectCount || input.chainSha256 !== p.chainSha256) {
        return refuse;
      }
      state.attested = true;
      return {
        ok: true as const,
        attestation: { status: "recorded" as const, manifestSha256: sha("manifest"), artifactCount: p.objectCount },
      };
    }),
    restart: vi.fn(async (_deletionId: string, expected: number, code: string, terminal = false): Promise<SourceDeletionInventoryRestart> => {
      state.restartCalls.push(code);
      state.restartArgs.push([expected, code, terminal]);
      if (state.attested) return { ok: false, code: "SOURCE_INVENTORY_STORE_FAILED" };
      if (terminal && expected === state.generation && state.generation < 5) {
        state.generation = 5;
        state.log.push(`terminal:${code}`);
        return { ok: true, status: "exhausted", generation: 5, notBefore: null };
      }
      if (expected < state.generation) {
        return state.generation === 5
          ? { ok: true, status: "exhausted", generation: 5, notBefore: null }
          : { ok: true, status: "replayed", generation: state.generation, notBefore: new Date(state.notBefore!).toISOString() };
      }
      if (state.generation === 4 || state.generation === 5) {
        state.generation = 5;
        state.log.push("exhausted");
        return { ok: true, status: "exhausted", generation: 5, notBefore: null };
      }
      state.generation += 1;
      state.notBefore = clock() + 10 * state.generation * 60_000;
      state.log.push(`restart:${state.generation}`);
      return { ok: true, status: "restarted", generation: state.generation, notBefore: new Date(state.notBefore).toISOString() };
    }),
  };
  return { batches, state, deps, clock, current };
}

const hashOk = vi.fn(async (_s: unknown, _w: string, object: { key: string; sizeBytes: number }) => ({
  ok: true as const, object: { ...object, sha256: sha(object.key) },
}));

function runnerDeps(
  source: Map<string, number>,
  store: ReturnType<typeof fakeStore>,
  extra: Partial<BatchedInventoryDependencies> = {},
  r2: { failAfter?: number } = {},
): BatchedInventoryDependencies {
  const fetcher = fakeR2(source, r2) as unknown as typeof fetch;
  return {
    list: (env, ws, docs, worlds, cursor, limits) =>
      listFoundationSourceInventoryPage(env, ws, docs, worlds, cursor, limits, fetcher),
    hash: hashOk as unknown as BatchedInventoryDependencies["hash"],
    now: store.clock,
    ...store.deps,
    ...extra,
  } as BatchedInventoryDependencies;
}

describe("batched inventory runner (WO-LI-3)", () => {
  it("inventories a split source in many batches and seals once, only after every batch is durable", async () => {
    const source = splitSource(256, 40); // 3 + 512 + 40 = 555 objects, past the old 512 cap
    const store = fakeStore();
    const result = await runBatchedInventory(candidate, signer, runnerDeps(source, store, { budgetMs: Number.MAX_SAFE_INTEGER }));
    expect(result).toEqual({ ok: true, code: "ATTESTED", processed: 1, artifactCount: source.size, status: "recorded" });
    expect(store.batches.length).toBeGreaterThan(1);
    expect(store.state.finalizeCalls).toBe(1);
    // The seal is the last thing that happened; nothing was sealed while a batch was still missing.
    expect(store.state.log.at(-1)).toBe("finalize");
    expect(store.state.log.filter((entry) => entry === "finalize")).toHaveLength(1);
    const recorded = store.batches.flatMap((batch) => batch.objects.map((object) => object.key));
    expect(new Set(recorded).size).toBe(source.size);
    // The chain the database was handed is the chain of exactly this listing, in listing order.
    expect(store.batches[0]!.prevChainSha256).toBeNull();
    let expected = CHAIN_SEED;
    for (const key of recorded) expected = extendInventoryChain(expected, { key, sizeBytes: source.get(key)! });
    expect(store.batches.at(-1)!.chainSha256).toBe(expected);
  });

  it("resumes after a crash mid-source from the durable cursor, re-reading nothing already recorded", async () => {
    const source = splitSource(40);
    const store = fakeStore({ failRecordAt: 2 });
    const first = await runBatchedInventory(candidate, signer, runnerDeps(source, store, { budgetMs: Number.MAX_SAFE_INTEGER }));
    expect(first).toEqual({ ok: false, code: "SOURCE_INVENTORY_STORE_FAILED", processed: 0 });
    expect(store.batches).toHaveLength(2);
    expect(store.state.finalizeCalls).toBe(0);
    const hashedBefore = hashOk.mock.calls.length;

    // The store is healthy again; a fresh worker run (no memory of the first) continues.
    const healthy = fakeStore();
    healthy.batches.push(...store.batches);
    const second = await runBatchedInventory(candidate, signer, runnerDeps(source, healthy, { budgetMs: Number.MAX_SAFE_INTEGER }));
    expect(second).toMatchObject({ ok: true, code: "ATTESTED", artifactCount: source.size });
    const recorded = healthy.batches.flatMap((batch) => batch.objects.map((object) => object.key));
    expect(new Set(recorded).size).toBe(source.size);
    expect(recorded.length).toBe(source.size);
    // Only the objects after the durable cursor were hashed in the second run.
    const hashedAfter = hashOk.mock.calls.length - hashedBefore;
    expect(hashedAfter).toBe(source.size - store.batches.reduce((sum, batch) => sum + batch.objects.length, 0));
  });

  it("stops starting batches at the budget, reports progress, and a later run finishes", async () => {
    const source = splitSource(40);
    const store = fakeStore();
    let clock = 0;
    const deps = runnerDeps(source, store, { now: () => (clock += BATCH_RUN_BUDGET_MS), budgetMs: BATCH_RUN_BUDGET_MS });
    const first = await runBatchedInventory(candidate, signer, deps);
    expect(first).toMatchObject({ ok: true, code: "BATCH_PROGRESS", processed: 0 });
    expect(store.batches.length).toBeGreaterThanOrEqual(1);
    expect(store.state.finalizeCalls).toBe(0);
    let result = first as Awaited<ReturnType<typeof runBatchedInventory>>;
    for (let run = 0; run < 50 && result.ok && result.code === "BATCH_PROGRESS"; run += 1) {
      result = await runBatchedInventory(candidate, signer, deps);
    }
    expect(result).toMatchObject({ ok: true, code: "ATTESTED", artifactCount: source.size });
  });

  it("treats duplicate delivery of a recorded batch as a replay, never a second copy", async () => {
    const source = splitSource(10);
    const store = fakeStore();
    await runBatchedInventory(candidate, signer, runnerDeps(source, store, { budgetMs: 0 }));
    const first = store.batches[0]!;
    await expect(store.deps.recordBatch(first)).resolves.toEqual({ ok: true, status: "replayed" });
    await expect(store.deps.recordBatch({ ...first, chainSha256: sha("different") }))
      .resolves.toMatchObject({ ok: false });
    expect(store.batches).toHaveLength(1);
  });

  it("refuses another tenant's object, from R2 or from the store, and seals nothing", async () => {
    const source = splitSource(4);
    const fromR2 = fakeStore();
    const poisonedList: BatchedInventoryDependencies["list"] = async () =>
      ({ ok: false, code: "SOURCE_INVENTORY_OBJECT_OUT_OF_SCOPE" });
    await expect(runBatchedInventory(candidate, signer, runnerDeps(source, fromR2, { list: poisonedList })))
      .resolves.toEqual({ ok: false, code: "SOURCE_INVENTORY_OBJECT_OUT_OF_SCOPE", processed: 0 });
    expect(fromR2.deps.recordBatch).not.toHaveBeenCalled();

    // Even if a listing smuggled one in, the store's own scope check refuses the batch.
    const foreign = `quarantine/pilot-other01/${documentId}/source`;
    const smuggling: BatchedInventoryDependencies["list"] = async () => ({
      ok: true, objects: [{ key: foreign, sizeBytes: 1 }], nextCursor: { scan: 0, after: foreign }, done: false,
    });
    const refusing = fakeStore();
    const result = await runBatchedInventory(candidate, signer, runnerDeps(source, refusing, { list: smuggling }));
    expect(result).toEqual({ ok: false, code: "SOURCE_INVENTORY_STORE_FAILED", processed: 0 });
    expect(refusing.batches).toHaveLength(0);
    expect(refusing.state.finalizeCalls).toBe(0);
  });

  it("refuses to seal when the listing changed after the batches were recorded", async () => {
    const source = splitSource(10);
    const store = fakeStore();
    const base = runnerDeps(source, store, { budgetMs: Number.MAX_SAFE_INTEGER });
    let verifying = false;
    const list: BatchedInventoryDependencies["list"] = async (env, ws, docs, worlds, cursor, limits) => {
      if (limits && limits.maxObjects > INVENTORY_BATCH_MAX_OBJECTS) {
        if (!verifying) {
          verifying = true;
          source.set(q("late-writer"), 1); // a CDR/OCR writer racing the scan
        }
      }
      return base.list(env, ws, docs, worlds, cursor, limits);
    };
    const result = await runBatchedInventory(candidate, signer, { ...base, list });
    expect(result).toEqual({ ok: false, code: "SOURCE_INVENTORY_CHANGED_DURING_SCAN", processed: 0 });
    expect(store.state.finalizeCalls).toBe(0);
    expect(store.state.attested).toBe(false);
  });

  it("survives an R2 error on one batch: nothing sealed, the next run completes", async () => {
    const source = splitSource(30);
    const store = fakeStore();
    const flaky = runnerDeps(source, store, { budgetMs: Number.MAX_SAFE_INTEGER }, { failAfter: 3 });
    const first = await runBatchedInventory(candidate, signer, flaky);
    expect(first).toEqual({ ok: false, code: "SOURCE_INVENTORY_LIST_FAILED", processed: 0 });
    expect(store.state.finalizeCalls).toBe(0);
    const second = await runBatchedInventory(candidate, signer, runnerDeps(source, store, { budgetMs: Number.MAX_SAFE_INTEGER }));
    expect(second).toMatchObject({ ok: true, code: "ATTESTED", artifactCount: source.size });
  });

  it("refuses an empty listing, an already attested deletion, a count the store disagrees on, and the object cap", async () => {
    const empty = fakeStore();
    await expect(runBatchedInventory(candidate, signer, runnerDeps(new Map(), empty)))
      .resolves.toEqual({ ok: false, code: "SOURCE_INVENTORY_EMPTY_LISTING", processed: 0 });
    expect(empty.state.finalizeCalls).toBe(0);

    const attested = fakeStore();
    attested.state.attested = true;
    await expect(runBatchedInventory(candidate, signer, runnerDeps(splitSource(2), attested)))
      .resolves.toEqual({ ok: false, code: "SOURCE_INVENTORY_ALREADY_ATTESTED", processed: 0 });

    const mismatch = fakeStore();
    mismatch.deps.finalize.mockResolvedValueOnce({
      ok: true as const, attestation: { status: "recorded" as const, manifestSha256: sha("m"), artifactCount: 1 },
    });
    await expect(runBatchedInventory(candidate, signer, runnerDeps(splitSource(2), mismatch)))
      .resolves.toEqual({ ok: false, code: "SOURCE_INVENTORY_ATTESTATION_COUNT_MISMATCH", processed: 0 });

    // The cap is named, not removed: past BATCHED_MAX_OBJECTS the run refuses instead of sealing.
    const capped = fakeStore();
    let n = 0;
    const endless: BatchedInventoryDependencies["list"] = async () => {
      const objects = Array.from({ length: 32 }, () => ({ key: q(`o-${(n += 1)}`), sizeBytes: 1 }));
      return { ok: true, objects, nextCursor: { scan: 0, after: objects.at(-1)!.key }, done: false };
    };
    const result = await runBatchedInventory(candidate, signer, runnerDeps(new Map(), capped, { list: endless, budgetMs: Number.MAX_SAFE_INTEGER }));
    expect(result).toEqual({ ok: false, code: "SOURCE_INVENTORY_OBJECT_LIMIT", processed: 0 });
    expect(capped.batches.reduce((sum, batch) => sum + batch.objects.length, 0)).toBeLessThanOrEqual(BATCHED_MAX_OBJECTS);
    expect(capped.state.finalizeCalls).toBe(0);
  });

  it("never spins on a page that is neither final nor makes progress", async () => {
    const stalled: BatchedInventoryDependencies["list"] = async () =>
      ({ ok: true, objects: [], nextCursor: { scan: 0, after: null }, done: false });
    await expect(runBatchedInventory(candidate, signer, runnerDeps(new Map(), fakeStore(), { list: stalled })))
      .resolves.toEqual({ ok: false, code: "SOURCE_INVENTORY_CURSOR_STALLED", processed: 0 });
  });
});

/** A writer racing the scan: adds an object at the start of a verification pass, `times` times. */
function racingWriter(source: Map<string, number>, base: BatchedInventoryDependencies, times: number) {
  let mutations = 0;
  const calls = { list: 0 };
  const list: BatchedInventoryDependencies["list"] = async (env, ws, docs, worlds, cursor, limits) => {
    calls.list += 1;
    const verifying = limits !== undefined && limits.maxObjects > INVENTORY_BATCH_MAX_OBJECTS;
    if (verifying && cursor === null && mutations < times) {
      mutations += 1;
      source.set(q(`late-writer-${mutations}`), 1);
    }
    return base.list(env, ws, docs, worlds, cursor, limits);
  };
  return { deps: { ...base, list }, calls };
}

describe("a refused seal restarts the scan instead of wedging (WO-LI-3)", () => {
  const FULL = Number.MAX_SAFE_INTEGER;

  it("recovers: the listing changes once, a new generation starts after its backoff and seals the full set", async () => {
    const source = splitSource(12);
    const store = fakeStore();
    const base = runnerDeps(source, store, { budgetMs: FULL });
    const { deps, calls } = racingWriter(source, base, 1);

    const first = await runBatchedInventory(candidate, signer, deps);
    expect(first).toEqual({ ok: false, code: "SOURCE_INVENTORY_CHANGED_DURING_SCAN", processed: 0 });
    expect(store.state.restartCalls).toEqual(["SOURCE_INVENTORY_CHANGED_DURING_SCAN"]);
    expect(store.state.generation).toBe(1);
    expect(store.state.finalizeCalls).toBe(0);
    const evidence = store.batches.length;
    expect(evidence).toBeGreaterThan(0);

    // Inside the backoff nothing is listed, hashed, recorded or sealed.
    const listed = calls.list;
    const hashed = hashOk.mock.calls.length;
    expect(await runBatchedInventory(candidate, signer, deps))
      .toEqual({ ok: false, code: "SOURCE_INVENTORY_RESCAN_BACKOFF", processed: 0 });
    expect(calls.list).toBe(listed);
    expect(hashOk.mock.calls.length).toBe(hashed);

    store.clock.advance(11 * 60_000);
    const third = await runBatchedInventory(candidate, signer, deps);
    expect(third).toEqual({ ok: true, code: "ATTESTED", processed: 1, artifactCount: source.size, status: "recorded" });
    // The sealed set is the full, stable listing (the late writer's object included), from generation 1.
    expect(store.current().flatMap((batch) => batch.objects.map((object) => object.key)).sort())
      .toEqual([...source.keys()].sort());
    expect(store.batches.some((batch) => batch.generation === 0)).toBe(true); // old rows are kept
    expect(store.deps.finalize).toHaveBeenCalledWith(expect.objectContaining({ generation: 1, objectCount: source.size }));
    expect(store.state.finalizeCalls).toBe(1);
  });

  it("fails closed after four restarts: an exhausted state, no further work, a partial set is never sealed", async () => {
    const source = splitSource(6);
    const store = fakeStore();
    const base = runnerDeps(source, store, { budgetMs: FULL });
    const { deps, calls } = racingWriter(source, base, 1000);

    const codes: string[] = [];
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const result = await runBatchedInventory(candidate, signer, deps);
      expect(result.ok).toBe(false);
      codes.push((result as { code: string }).code);
      store.clock.advance(41 * 60_000); // past the longest backoff
    }
    expect(codes).toEqual([
      "SOURCE_INVENTORY_CHANGED_DURING_SCAN", "SOURCE_INVENTORY_CHANGED_DURING_SCAN",
      "SOURCE_INVENTORY_CHANGED_DURING_SCAN", "SOURCE_INVENTORY_CHANGED_DURING_SCAN",
      "SOURCE_INVENTORY_RESCAN_EXHAUSTED",
    ]);
    expect(store.state.generation).toBe(5);
    expect(store.state.log).toContain("exhausted");

    // Exhausted is durable: later rotations do no R2 work and still never seal or purge anything.
    const listed = calls.list;
    expect(await runBatchedInventory(candidate, signer, deps))
      .toEqual({ ok: false, code: "SOURCE_INVENTORY_RESCAN_EXHAUSTED", processed: 0 });
    expect(calls.list).toBe(listed);
    expect(store.state.finalizeCalls).toBe(0);
    expect(store.state.attested).toBe(false);
    expect(store.state.log.filter((entry) => entry.startsWith("restart:"))).toHaveLength(4);
  });

  it("does not restart on a store or R2 failure: only a refused seal restarts", async () => {
    const source = splitSource(40);
    const store = fakeStore({ failRecordAt: 1 });
    const result = await runBatchedInventory(candidate, signer, runnerDeps(source, store, { budgetMs: FULL }));
    expect(result).toMatchObject({ ok: false, code: "SOURCE_INVENTORY_STORE_FAILED" });
    expect(store.state.restartCalls).toEqual([]);
    expect(store.state.generation).toBe(0);
  });

  it("a restart that the store refuses is reported, not swallowed", async () => {
    const source = splitSource(4);
    const store = fakeStore();
    const base = runnerDeps(source, store, { budgetMs: FULL });
    const { deps } = racingWriter(source, base, 1);
    const result = await runBatchedInventory(candidate, signer, {
      ...deps, restart: async () => ({ ok: false, code: "SOURCE_INVENTORY_STORE_FAILED" }),
    });
    expect(result).toEqual({ ok: false, code: "SOURCE_INVENTORY_STORE_FAILED", processed: 0 });
    expect(store.state.finalizeCalls).toBe(0);
  });
});

/**
 * Every way the runner can refuse after it has read the progress, and what each must do. One row per
 * exit: the code the runner returns, and whether it ends the scan now (terminal), starts a new
 * generation (restart) or just retries next rotation (transient).
 */
describe("every refusal exit is decided by one function (WO-LI-3)", () => {
  const FULL = Number.MAX_SAFE_INTEGER;
  type Setup = (source: Map<string, number>, store: ReturnType<typeof fakeStore>) => Partial<BatchedInventoryDependencies>;
  const listFails = (code: string, when: "scan" | "verify"): Setup => (source, store) => {
    const base = runnerDeps(source, store, { budgetMs: FULL });
    return {
      list: async (env, ws, docs, worlds, cursor, limits) =>
        (limits !== undefined && limits.maxObjects > INVENTORY_BATCH_MAX_OBJECTS) === (when === "verify")
          ? { ok: false, code }
          : base.list(env, ws, docs, worlds, cursor, limits),
    };
  };
  const hashFails = (code: string): Setup => () => ({
    hash: (async () => ({ ok: false, code })) as unknown as BatchedInventoryDependencies["hash"],
  });
  const verifyPages = (shape: "stalled" | "endless"): Setup => (source, store) => {
    const base = runnerDeps(source, store, { budgetMs: FULL });
    let page = 0;
    return {
      list: async (env, ws, docs, worlds, cursor, limits) => {
        if (!(limits !== undefined && limits.maxObjects > INVENTORY_BATCH_MAX_OBJECTS)) {
          return base.list(env, ws, docs, worlds, cursor, limits);
        }
        if (shape === "stalled") return { ok: true, objects: [], nextCursor: { scan: 0, after: null }, done: false };
        const objects = Array.from({ length: 999 }, (_, i) => ({ key: q(`v-${page}-${i}`), sizeBytes: 1 }));
        page += 1;
        return { ok: true, objects, nextCursor: { scan: 0, after: objects.at(-1)!.key }, done: false };
      },
    };
  };
  const mainList = (page: (n: number) => { objects: { key: string; sizeBytes: number }[]; done?: boolean }): Setup => () => {
    let n = 0;
    return {
      list: async () => {
        const p = page(n);
        n += 1;
        return { ok: true, objects: p.objects, nextCursor: { scan: 0, after: p.objects.at(-1)?.key ?? null }, done: p.done ?? false };
      },
    };
  };
  const SIZE = 64 * 1024 * 1024;
  type Row = [name: string, setup: Setup, code: string, kind: "terminal" | "restart" | "transient", opts?: { failRecordAt?: number; empty?: boolean }];
  const rows: Row[] = [
    ["scan: R2 list fails", listFails("SOURCE_INVENTORY_LIST_FAILED", "scan"), "SOURCE_INVENTORY_LIST_FAILED", "transient"],
    ["scan: hash read fails", hashFails("SOURCE_INVENTORY_READ_FAILED"), "SOURCE_INVENTORY_READ_FAILED", "transient"],
    ["scan: store refuses a batch", () => ({}), "SOURCE_INVENTORY_STORE_FAILED", "transient", { failRecordAt: 0 }],
    ["scan: empty listing", () => ({}), "SOURCE_INVENTORY_EMPTY_LISTING", "transient", { empty: true }],
    ["verify: R2 list fails", listFails("SOURCE_INVENTORY_LIST_FAILED", "verify"), "SOURCE_INVENTORY_LIST_FAILED", "transient"],
    ["scan: an object changed between list and hash", hashFails("SOURCE_INVENTORY_LIST_CHANGED"), "SOURCE_INVENTORY_LIST_CHANGED", "restart"],
    ["scan: the stored cursor is refused", listFails("SOURCE_INVENTORY_CURSOR_INVALID", "scan"), "SOURCE_INVENTORY_CURSOR_INVALID", "restart"],
    ["verify: the listing differs from the recorded chain", (source, store) =>
      ({ list: racingWriter(source, runnerDeps(source, store, { budgetMs: FULL }), 1).deps.list }),
    "SOURCE_INVENTORY_CHANGED_DURING_SCAN", "restart"],
    ["scan: an object over 64 MiB", listFails("SOURCE_INVENTORY_OBJECT_TOO_LARGE", "scan"), "SOURCE_INVENTORY_OBJECT_TOO_LARGE", "terminal"],
    ["scan: an object over 64 MiB at hash", hashFails("SOURCE_INVENTORY_OBJECT_TOO_LARGE"), "SOURCE_INVENTORY_OBJECT_TOO_LARGE", "terminal"],
    ["scan: a key outside the scope", listFails("SOURCE_INVENTORY_OBJECT_OUT_OF_SCOPE", "scan"), "SOURCE_INVENTORY_OBJECT_OUT_OF_SCOPE", "terminal"],
    ["scan: a key outside the scope at hash", hashFails("SOURCE_INVENTORY_OBJECT_OUT_OF_SCOPE"), "SOURCE_INVENTORY_OBJECT_OUT_OF_SCOPE", "terminal"],
    ["scan: scope invalid", listFails("SOURCE_INVENTORY_SCOPE_INVALID", "scan"), "SOURCE_INVENTORY_SCOPE_INVALID", "terminal"],
    ["scan: too many World keys", listFails("SOURCE_INVENTORY_WORLD_LIMIT", "scan"), "SOURCE_INVENTORY_WORLD_LIMIT", "terminal"],
    ["scan: the lister calls the listing invalid", listFails("SOURCE_INVENTORY_LIST_INVALID", "scan"), "SOURCE_INVENTORY_LIST_INVALID", "terminal"],
    ["scan: page limit invalid", listFails("SOURCE_INVENTORY_PAGE_LIMIT_INVALID", "scan"), "SOURCE_INVENTORY_PAGE_LIMIT_INVALID", "terminal"],
    ["scan: a page that cannot advance", mainList(() => ({ objects: [] })), "SOURCE_INVENTORY_CURSOR_STALLED", "terminal"],
    ["scan: over the object bound", mainList((n) => ({ objects: Array.from({ length: 32 }, (_, i) => ({ key: q(`o-${n}-${i}`), sizeBytes: 1 })) })),
      "SOURCE_INVENTORY_OBJECT_LIMIT", "terminal"],
    ["scan: over the byte bound", mainList((n) => ({ objects: Array.from({ length: 32 }, (_, i) => ({ key: q(`b-${n}-${i}`), sizeBytes: SIZE })) })),
      "SOURCE_INVENTORY_TOTAL_TOO_LARGE", "terminal"],
    ["verify: over the object bound", verifyPages("endless"), "SOURCE_INVENTORY_OBJECT_LIMIT", "terminal"],
    ["verify: a page that cannot advance", verifyPages("stalled"), "SOURCE_INVENTORY_CURSOR_STALLED", "terminal"],
    ["verify: an object over 64 MiB", listFails("SOURCE_INVENTORY_OBJECT_TOO_LARGE", "verify"), "SOURCE_INVENTORY_OBJECT_TOO_LARGE", "terminal"],
    ["verify: a key outside the scope", listFails("SOURCE_INVENTORY_OBJECT_OUT_OF_SCOPE", "verify"), "SOURCE_INVENTORY_OBJECT_OUT_OF_SCOPE", "terminal"],
  ];

  it.each(rows)("%s", async (_name, setup, code, kind, opts) => {
    const source = opts?.empty ? new Map<string, number>() : splitSource(6);
    const store = fakeStore({ failRecordAt: opts?.failRecordAt });
    const deps = { ...runnerDeps(source, store, { budgetMs: FULL }), ...setup(source, store) };
    const result = await runBatchedInventory(candidate, signer, deps);
    expect(result).toEqual({ ok: false, code, processed: 0 });
    // Whatever the cause, nothing was sealed and nothing became purgeable.
    expect(store.state.finalizeCalls).toBe(0);
    expect(store.state.attested).toBe(false);
    if (kind === "transient") {
      expect(store.state.restartArgs).toEqual([]);
      expect(store.state.generation).toBe(0);
    } else if (kind === "restart") {
      expect(store.state.restartArgs).toEqual([[0, code, false]]);
      expect(store.state.generation).toBe(1);
    } else {
      // Ends the scan now with the cause stored; the next rotation does no R2 work and stays refused.
      expect(store.state.restartArgs).toEqual([[0, code, true]]);
      expect(store.state.generation).toBe(5);
      const listed = vi.fn();
      const again = await runBatchedInventory(candidate, signer, { ...deps, list: async (...args) => { listed(); return deps.list(...args); } });
      expect(again).toEqual({ ok: false, code: "SOURCE_INVENTORY_RESCAN_EXHAUSTED", processed: 0 });
      expect(listed).not.toHaveBeenCalled();
    }
  });

  it("a finalize the store refuses, or counts it disagrees on, is retried, not restarted", async () => {
    for (const [override, code] of [
      [{ finalize: async () => ({ ok: false as const, code: "SOURCE_INVENTORY_STORE_FAILED" }) }, "SOURCE_INVENTORY_STORE_FAILED"],
      [{ finalize: async () => ({ ok: true as const, attestation: { status: "recorded" as const, manifestSha256: sha("m"), artifactCount: 1 } }) },
        "SOURCE_INVENTORY_ATTESTATION_COUNT_MISMATCH"],
    ] as const) {
      const store = fakeStore();
      const result = await runBatchedInventory(candidate, signer,
        { ...runnerDeps(splitSource(4), store, { budgetMs: FULL }), ...override } as BatchedInventoryDependencies);
      expect(result).toEqual({ ok: false, code, processed: 0 });
      expect(store.state.restartArgs).toEqual([]);
    }
  });

  it("a restart or terminal call the store refuses is reported, never swallowed", async () => {
    const store = fakeStore();
    const deps = {
      ...runnerDeps(splitSource(3), store, { budgetMs: FULL }),
      ...listFails("SOURCE_INVENTORY_OBJECT_TOO_LARGE", "scan")(splitSource(3), store),
      restart: async () => ({ ok: false as const, code: "SOURCE_INVENTORY_STORE_FAILED" }),
    } as BatchedInventoryDependencies;
    expect(await runBatchedInventory(candidate, signer, deps))
      .toEqual({ ok: false, code: "SOURCE_INVENTORY_STORE_FAILED", processed: 0 });
  });

  it("classifies every code the lister and the hasher can return, none by accident", () => {
    const expected: Record<string, "terminal" | "restart" | "transient"> = {
      BUCKET_NOT_FOUNDATION: "transient",
      SOURCE_INVENTORY_WORLD_LIMIT: "terminal",
      SOURCE_INVENTORY_SCOPE_INVALID: "terminal",
      SOURCE_INVENTORY_PAGE_LIMIT_INVALID: "terminal",
      SOURCE_INVENTORY_CURSOR_INVALID: "restart",
      SOURCE_INVENTORY_LIST_FAILED: "transient",
      SOURCE_INVENTORY_LIST_INVALID: "terminal",
      SOURCE_INVENTORY_OBJECT_TOO_LARGE: "terminal",
      SOURCE_INVENTORY_OBJECT_OUT_OF_SCOPE: "terminal",
      SOURCE_INVENTORY_OBJECT_LIMIT: "terminal",
      SOURCE_INVENTORY_TOTAL_TOO_LARGE: "terminal",
      SOURCE_INVENTORY_CURSOR_MISSING: "transient",
      SOURCE_INVENTORY_LIST_CHANGED: "restart",
      SOURCE_INVENTORY_READ_FAILED: "transient",
    };
    const emitted = new Set<string>();
    for (const file of ["source-deletion-inventory-pages-r2.ts", "source-deletion-inventory-r2.ts"]) {
      const text = readFileSync(`lib/${file}`, "utf8");
      for (const match of text.matchAll(/code: "([A-Z_]+)"/g)) emitted.add(match[1]!);
    }
    for (const code of emitted) expect(expected, `unclassified code ${code}`).toHaveProperty(code);
    for (const [code, kind] of Object.entries(expected)) expect(classifyScanFailure(code), code).toBe(kind);
  });
});

describe("worker wiring: small sources are untouched (WO-LI-3)", () => {
  const smallObjects = [{ key: q("source"), sizeBytes: 5 }];
  const smallDeps = () => ({
    signer,
    readCandidate: vi.fn(async () => ({ ok: true as const, candidate })),
    list: vi.fn(async () => ({ ok: true as const, objects: smallObjects })),
    hash: vi.fn(async (_s: unknown, _w: string, object: { key: string; sizeBytes: number }) => ({
      ok: true as const, object: { ...object, sha256: sha(object.key) },
    })),
    attest: vi.fn(async () => ({
      ok: true as const,
      attestation: { status: "recorded" as const, manifestSha256: sha("m"), artifactCount: 1 },
    })),
    recordFailure: vi.fn(async () => ({ ok: true as const })),
  });

  it("is off unless the flag is exactly 1", () => {
    expect(batchedInventoryEnabled({})).toBe(false);
    expect(batchedInventoryEnabled({ TAVONEL_SOURCE_DELETION_BATCHED: "true" })).toBe(false);
    expect(batchedInventoryEnabled({ TAVONEL_SOURCE_DELETION_BATCHED: "1" })).toBe(true);
  });

  it("flag off: a size refusal still fails closed as before and no batched dependency is touched", async () => {
    const deps = smallDeps();
    deps.list.mockResolvedValue({ ok: false, code: "SOURCE_INVENTORY_OBJECT_LIMIT" } as never);
    const batched = { list: vi.fn(), readProgress: vi.fn(), recordBatch: vi.fn(), finalize: vi.fn() };
    await expect(runSourceDeletionInventoryAttestation({ ...deps, batchedEnabled: false, batched }))
      .resolves.toEqual({ ok: false, code: "SOURCE_INVENTORY_OBJECT_LIMIT", processed: 0, deletionId, failureRecorded: true });
    for (const fn of Object.values(batched)) expect(fn).not.toHaveBeenCalled();
  });

  it("flag on: a source that fits one attestation takes the unchanged single path", async () => {
    const deps = smallDeps();
    const batched = {
      list: vi.fn(), recordBatch: vi.fn(), finalize: vi.fn(),
      readProgress: vi.fn(async () => ({ ok: true as const, progress: {
        generation: 0, notBefore: null, exhausted: false,
        batchCount: 0, objectCount: 0, totalBytes: 0, chainSha256: null, nextCursor: null, attested: false } })),
    };
    await expect(runSourceDeletionInventoryAttestation({ ...deps, batchedEnabled: true, batched }))
      .resolves.toEqual({ ok: true, code: "ATTESTED", processed: 1, artifactCount: 1, status: "recorded" });
    expect(deps.list).toHaveBeenCalledTimes(2);
    expect(deps.attest).toHaveBeenCalledOnce();
    expect(batched.list).not.toHaveBeenCalled();
    expect(batched.recordBatch).not.toHaveBeenCalled();
    expect(batched.finalize).not.toHaveBeenCalled();
  });

  it("flag on: a source the single attestation refuses for size is taken over by the batches", async () => {
    const source = splitSource(30);
    const store = fakeStore();
    const deps = smallDeps();
    deps.list.mockResolvedValue({ ok: false, code: "SOURCE_INVENTORY_OBJECT_LIMIT" } as never);
    const run = await runSourceDeletionInventoryAttestation({
      ...deps, batchedEnabled: true,
      batched: runnerDeps(source, store, { budgetMs: Number.MAX_SAFE_INTEGER }),
    });
    expect(run).toEqual({ ok: true, code: "ATTESTED", processed: 1, artifactCount: source.size, status: "recorded" });
    expect(deps.attest).not.toHaveBeenCalled();
    expect(deps.recordFailure).not.toHaveBeenCalled();
  });

  it("flag on: batches already durable continue in batches without re-trying the single attestation", async () => {
    const source = splitSource(30);
    const store = fakeStore();
    await runBatchedInventory(candidate, signer, runnerDeps(source, store, { budgetMs: 0 }));
    expect(store.batches).toHaveLength(1);
    const deps = smallDeps();
    const run = await runSourceDeletionInventoryAttestation({
      ...deps, batchedEnabled: true,
      batched: runnerDeps(source, store, { budgetMs: Number.MAX_SAFE_INTEGER }),
    });
    expect(run).toMatchObject({ ok: true, code: "ATTESTED", artifactCount: source.size });
    expect(deps.list).not.toHaveBeenCalled();
  });

  it("records a batched failure against the tombstone, and the durable batches stay", async () => {
    const source = splitSource(30);
    const store = fakeStore({ failRecordAt: 1 });
    const deps = smallDeps();
    deps.list.mockResolvedValue({ ok: false, code: "SOURCE_INVENTORY_TOTAL_TOO_LARGE" } as never);
    const run = await runSourceDeletionInventoryAttestation({
      ...deps, batchedEnabled: true,
      batched: runnerDeps(source, store, { budgetMs: Number.MAX_SAFE_INTEGER }),
    });
    expect(run).toEqual({ ok: false, code: "SOURCE_INVENTORY_STORE_FAILED", processed: 0, deletionId, failureRecorded: true });
    expect(deps.recordFailure).toHaveBeenCalledWith(deletionId, "SOURCE_INVENTORY_STORE_FAILED");
    expect(store.batches).toHaveLength(1);
  });
});

describe("rotation and restart wiring (WO-LI-3)", () => {
  const deps = (store: ReturnType<typeof fakeStore>, source: Map<string, number>, budgetMs: number) => ({
    signer,
    readCandidate: vi.fn(async () => ({ ok: true as const, candidate })),
    list: vi.fn(async () => ({ ok: true as const, objects: [] })),
    hash: hashOk as never,
    attest: vi.fn(),
    recordFailure: vi.fn(async () => ({ ok: true as const })),
    batchedEnabled: true,
    batched: runnerDeps(source, store, { budgetMs }),
  });

  it("a run that stops at its budget leaves first place, so one large source cannot starve the others", async () => {
    const source = splitSource(40);
    const store = fakeStore();
    const d = deps(store, source, 0);
    d.list.mockResolvedValue({ ok: false, code: "SOURCE_INVENTORY_OBJECT_LIMIT" } as never);
    const run = await runSourceDeletionInventoryAttestation(d);
    expect(run).toMatchObject({ ok: true, code: "BATCH_PROGRESS", processed: 0 });
    expect(d.recordFailure).toHaveBeenCalledWith(deletionId, "SOURCE_INVENTORY_BATCH_PROGRESS_ROTATED");
  });

  it("a deletion that was restarted continues in batches even though nothing is recorded yet", async () => {
    const source = splitSource(10);
    const store = fakeStore();
    const base = runnerDeps(source, store, { budgetMs: Number.MAX_SAFE_INTEGER });
    const { deps: raced } = racingWriter(source, base, 1);
    await runBatchedInventory(candidate, signer, raced); // restarts to generation 1
    store.clock.advance(11 * 60_000);
    const d = deps(store, source, Number.MAX_SAFE_INTEGER);
    const run = await runSourceDeletionInventoryAttestation(d);
    expect(run).toMatchObject({ ok: true, code: "ATTESTED" });
    expect(d.list).not.toHaveBeenCalled(); // the single attestation was not retried
  });

  it("an exhausted deletion is reported every rotation but appends no failure row, and is never sealed", async () => {
    const source = splitSource(4);
    const store = fakeStore();
    store.state.generation = 5;
    const d = deps(store, source, Number.MAX_SAFE_INTEGER);
    for (let rotation = 0; rotation < 5; rotation += 1) {
      const run = await runSourceDeletionInventoryAttestation(d);
      expect(run).toEqual({ ok: false, code: "SOURCE_INVENTORY_RESCAN_EXHAUSTED", processed: 0, deletionId, failureRecorded: false });
    }
    // State change or nothing: an unchanged terminal state writes no row, does no R2 work, seals nothing.
    expect(d.recordFailure).not.toHaveBeenCalled();
    expect(store.deps.recordBatch).not.toHaveBeenCalled();
    expect(store.state.restartCalls).toEqual([]);
    expect(store.state.finalizeCalls).toBe(0);
  });

  it("a structural refusal appends exactly one failure row (the state change); later rotations append none", async () => {
    const store = fakeStore();
    const d = deps(store, new Map(), Number.MAX_SAFE_INTEGER);
    d.list.mockResolvedValue({ ok: false, code: "SOURCE_INVENTORY_OBJECT_LIMIT" } as never);
    d.batched = runnerDeps(new Map(), store, { budgetMs: Number.MAX_SAFE_INTEGER, list: bigListing(() => BATCHED_MAX_OBJECTS + 1) });
    const codes: string[] = [];
    for (let rotation = 0; rotation < 5; rotation += 1) {
      const run = await runSourceDeletionInventoryAttestation(d);
      expect(run.ok).toBe(false);
      codes.push((run as { code: string }).code);
    }
    expect(codes).toEqual([
      "SOURCE_INVENTORY_OBJECT_LIMIT",
      ...Array<string>(4).fill("SOURCE_INVENTORY_RESCAN_EXHAUSTED"),
    ]);
    expect(d.recordFailure).toHaveBeenCalledOnce();
    expect(d.recordFailure).toHaveBeenCalledWith(deletionId, "SOURCE_INVENTORY_OBJECT_LIMIT");
    expect(store.state.restartArgs).toEqual([[0, "SOURCE_INVENTORY_OBJECT_LIMIT", true]]);
  });
});

/**
 * A listing of `count` objects without R2: pages of the requested size, keys that sort as they
 * count, the cursor the real lister would hand back. Deterministic, so it is also the "second
 * listing" the verify pass reads.
 */
function bigListing(count: () => number): BatchedInventoryDependencies["list"] {
  const key = (index: number) => q(`o-${String(index).padStart(6, "0")}`);
  return async (_env, _workspace, _documents, _worlds, cursor, limits) => {
    const total = count();
    const start = cursor?.after ? Number(cursor.after.slice(-6)) + 1 : 0;
    const end = Math.min(total, start + (limits?.maxObjects ?? INVENTORY_BATCH_MAX_OBJECTS));
    const objects = Array.from({ length: end - start }, (_, i) => ({ key: key(start + i), sizeBytes: 1 }));
    return { ok: true, objects, nextCursor: { scan: 0, after: objects.at(-1)?.key ?? cursor?.after ?? null }, done: end >= total };
  };
}

describe("a source at the object cap (WO-LI-3)", () => {
  const FULL = Number.MAX_SAFE_INTEGER;
  const hashed = () => {
    const hash = vi.fn(async (_s: unknown, _w: string, object: { key: string; sizeBytes: number }) => ({
      ok: true as const, object: { ...object, sha256: sha(object.key) },
    }));
    return hash as unknown as BatchedInventoryDependencies["hash"] & typeof hash;
  };

  it("exactly 20,000 objects is sealed in one run: the bound is strict, not off by one", async () => {
    const store = fakeStore();
    const hash = hashed();
    const result = await runBatchedInventory(candidate, signer,
      runnerDeps(new Map(), store, { budgetMs: FULL, list: bigListing(() => BATCHED_MAX_OBJECTS), hash, now: store.clock }));
    expect(result).toEqual({ ok: true, code: "ATTESTED", processed: 1, artifactCount: BATCHED_MAX_OBJECTS, status: "recorded" });
    expect(store.batches.reduce((sum, batch) => sum + batch.objects.length, 0)).toBe(BATCHED_MAX_OBJECTS);
    expect(hash).toHaveBeenCalledTimes(BATCHED_MAX_OBJECTS);
    expect(store.state.finalizeCalls).toBe(1);
    expect(store.state.restartArgs).toEqual([]);
    expect(store.state.generation).toBe(0);
  });

  it("exactly 20,000 objects is sealed across budgeted runs on the injected clock", async () => {
    const store = fakeStore();
    let tick = 0;
    const deps = runnerDeps(new Map(), store, { list: bigListing(() => BATCHED_MAX_OBJECTS), now: () => (tick += 1_000), budgetMs: BATCH_RUN_BUDGET_MS });
    let result = await runBatchedInventory(candidate, signer, deps);
    let runs = 1;
    while (result.ok && result.code === "BATCH_PROGRESS" && runs < 200) {
      result = await runBatchedInventory(candidate, signer, deps);
      runs += 1;
    }
    expect(runs).toBeGreaterThan(1);
    expect(result).toMatchObject({ ok: true, code: "ATTESTED", artifactCount: BATCHED_MAX_OBJECTS });
    expect(store.state.generation).toBe(0);
  });

  it("20,001 objects is a terminal needs_operator refusal on the first run: no rescans, nothing sealed", async () => {
    const store = fakeStore();
    const list = bigListing(() => BATCHED_MAX_OBJECTS + 1);
    const result = await runBatchedInventory(candidate, signer,
      runnerDeps(new Map(), store, { budgetMs: FULL, list, now: store.clock }));
    expect(result).toEqual({ ok: false, code: "SOURCE_INVENTORY_OBJECT_LIMIT", processed: 0 });
    expect(store.state.restartArgs).toEqual([[0, "SOURCE_INVENTORY_OBJECT_LIMIT", true]]);
    expect(store.state.generation).toBe(5); // the exhausted marker, not a backoff generation
    expect(store.state.finalizeCalls).toBe(0);
    expect(store.state.attested).toBe(false);
    // The 20,001st object was never recorded: the page that crosses the cap is refused whole.
    expect(store.batches.reduce((sum, batch) => sum + batch.objects.length, 0)).toBeLessThanOrEqual(BATCHED_MAX_OBJECTS);
    // And it stays refused without more work.
    const listed = vi.fn(list);
    expect(await runBatchedInventory(candidate, signer,
      runnerDeps(new Map(), store, { budgetMs: FULL, list: listed, now: store.clock })))
      .toEqual({ ok: false, code: "SOURCE_INVENTORY_RESCAN_EXHAUSTED", processed: 0 });
    expect(listed).not.toHaveBeenCalled();
  });

  it("a source that grows from 20,000 to 20,001 while it is being verified is terminal at once, not 'listing changing'", async () => {
    const store = fakeStore();
    let total = BATCHED_MAX_OBJECTS;
    const list = bigListing(() => total);
    const growing: BatchedInventoryDependencies["list"] = async (env, ws, docs, worlds, cursor, limits) => {
      if (limits !== undefined && limits.maxObjects > INVENTORY_BATCH_MAX_OBJECTS) total = BATCHED_MAX_OBJECTS + 1;
      return list(env, ws, docs, worlds, cursor, limits);
    };
    const result = await runBatchedInventory(candidate, signer,
      runnerDeps(new Map(), store, { budgetMs: FULL, list: growing, now: store.clock }));
    expect(result).toEqual({ ok: false, code: "SOURCE_INVENTORY_OBJECT_LIMIT", processed: 0 });
    expect(store.state.restartArgs).toEqual([[0, "SOURCE_INVENTORY_OBJECT_LIMIT", true]]);
    expect(store.state.finalizeCalls).toBe(0);
  });

  it("a seal the client gave up on (the 15 s abort) leaves every batch durable; the next run seals without re-hashing", async () => {
    const store = fakeStore();
    const hash = hashed();
    const list = bigListing(() => BATCHED_MAX_OBJECTS);
    // What the client reports when the finalize RPC is aborted: the store failed, nothing is known.
    const aborted = { ok: false as const, code: "SOURCE_INVENTORY_STORE_FAILED" };
    const first = await runBatchedInventory(candidate, signer, {
      ...runnerDeps(new Map(), store, { budgetMs: FULL, list, hash, now: store.clock }),
      finalize: vi.fn(async () => aborted),
    });
    expect(first).toEqual({ ok: false, code: "SOURCE_INVENTORY_STORE_FAILED", processed: 0 });
    // Transient: no restart, no new generation, no exhausted marker, not attested -- not wedged.
    expect(store.state.restartArgs).toEqual([]);
    expect(store.state.generation).toBe(0);
    expect(store.state.attested).toBe(false);
    expect(hash).toHaveBeenCalledTimes(BATCHED_MAX_OBJECTS);

    // The next rotation: nothing re-recorded or re-hashed; the listing is re-verified and sealed.
    const second = await runBatchedInventory(candidate, signer,
      runnerDeps(new Map(), store, { budgetMs: FULL, list, hash, now: store.clock }));
    expect(second).toMatchObject({ ok: true, code: "ATTESTED", artifactCount: BATCHED_MAX_OBJECTS });
    expect(hash).toHaveBeenCalledTimes(BATCHED_MAX_OBJECTS);
    expect(store.batches).toHaveLength(Math.ceil(BATCHED_MAX_OBJECTS / INVENTORY_BATCH_MAX_OBJECTS));

    // If the database did commit the seal behind the abort, a later finalize is a replay, and the
    // worker never even gets that far: the candidate list excludes an attested deletion.
    const third = await runBatchedInventory(candidate, signer,
      runnerDeps(new Map(), store, { budgetMs: FULL, list, hash, now: store.clock }));
    expect(third).toEqual({ ok: false, code: "SOURCE_INVENTORY_ALREADY_ATTESTED", processed: 0 });
  });
});

describe("sweep burst (WO-LI-3)", () => {
  const claim = (n: number): DeletionCandidate => ({
    deletionId, workspaceKey, sourceId, objectKey: q(`part-${n}`), objectSha256: sha(`part-${n}`),
    legalHoldState: "inactive", claimId: "11111111-1111-4111-8111-111111111111",
    claimExpiresAt: new Date(Date.now() + 120_000).toISOString(),
  });
  function harness(total: number, failAt?: number) {
    let next = 0;
    const purged: string[] = [];
    const store = {
      claim: vi.fn(async () => (next < total
        ? { ok: true as const, candidates: [claim(next++)] }
        : { ok: true as const, candidates: [] })),
      beginDelete: vi.fn(async () => ({ ok: true as const })),
      finalize: vi.fn(async (c: DeletionCandidate) => {
        purged.push(c.objectKey);
        return { ok: true as const, receipt: { receiptId: sha(`r-${c.objectKey}`), status: "recorded" as const } };
      }),
      recordFailure: vi.fn(async () => ({ ok: true as const })),
    };
    const present = new Set<string>();
    for (let i = 0; i < total; i += 1) present.add(q(`part-${i}`));
    return {
      purged, store, present,
      input: {
        limit: 1 as const,
        store,
        inspectObject: vi.fn(async (c: DeletionCandidate) => ({ ok: true as const, exists: present.has(c.objectKey) })),
        deleteObject: vi.fn(async (c: DeletionCandidate) => {
          if (failAt !== undefined && c.objectKey === q(`part-${failAt}`)) return { ok: false as const, code: "SOURCE_DELETE_FAILED" };
          present.delete(c.objectKey);
          return { ok: true as const, alreadyAbsent: false };
        }),
      },
    };
  }

  it("one run purges every object it can claim, each with its own receipt, and stops on empty", async () => {
    const h = harness(25);
    const result = await runSourceDeletionSweepBurst(h.input);
    expect(result.ok).toBe(true);
    expect(result.receipts).toHaveLength(25);
    expect(new Set(h.purged).size).toBe(25);
    // Every object still goes through verify-absence before its receipt: 2 inspections each.
    expect(h.input.inspectObject).toHaveBeenCalledTimes(25 * 2);
  });

  it("stops at the first failure and keeps the receipts earned so far (the single sweep's rule)", async () => {
    const h = harness(10, 4);
    const result = await runSourceDeletionSweepBurst(h.input);
    expect(result).toMatchObject({ ok: false, code: "SOURCE_DELETE_FAILED" });
    expect(result.receipts).toHaveLength(4);
    expect(h.store.recordFailure).toHaveBeenCalledOnce();
    expect(h.present.has(q("part-5"))).toBe(true);
  });

  it("stops at the budget, and the next run resumes from what is left", async () => {
    const h = harness(10);
    let clock = 0;
    const first = await runSourceDeletionSweepBurst(h.input, { budgetMs: 2, now: () => clock++ });
    expect(first.ok).toBe(true);
    expect(first.receipts.length).toBeGreaterThan(0);
    expect(first.receipts.length).toBeLessThan(10);
    const second = await runSourceDeletionSweepBurst(h.input);
    expect(first.receipts.length + second.receipts.length).toBe(10);
  });

  it("the plain sweep is still exactly one object per run", async () => {
    const h = harness(5);
    const result = await runSourceDeletionSweep(h.input);
    expect(result.receipts).toHaveLength(1);
  });
});

describe("deletion receipt over a large source (WO-LI-3)", () => {
  const total = 600;
  function status(purged: number, attested = true): CustomerSourceDeletionStatus {
    return {
      deletionId, workspaceKey, documentId, reason: "customer_requested",
      requestedAt: "2026-11-30T00:00:00Z", eligibleAt: "2026-11-30T00:15:00Z",
      requestManifestSha256: sha("plan"), tombstoneReceiptId: sha("tomb"),
      inventoryManifestSha256: attested ? sha("inv") : null,
      artifactCount: attested ? total : null,
      attestedAt: attested ? "2026-11-30T01:00:00Z" : null,
      objects: attested ? Array.from({ length: total }, (_, i) => ({
        objectKey: q(`k-${String(i).padStart(4, "0")}`), objectSha256: sha(`k-${i}`),
        purgedAt: i < purged ? "2026-11-30T02:00:00Z" : null,
        receiptId: i < purged ? sha(`r-${i}`) : null,
        objectAlreadyAbsent: i < purged ? false : null,
      })) : [],
    };
  }

  it("is 'purging' with N of M until the last object has its receipt, then one receipt lists them all", () => {
    expect(deletionProgress(status(0, false))).toBeNull();
    for (const purged of [0, 1, 599]) {
      expect(customerDeletionReceipt(status(purged)).state).toBe("purging");
      expect(deletionProgress(status(purged))).toEqual({ purged, total });
    }
    const done = customerDeletionReceipt(status(total));
    expect(done.state).toBe("source_objects_purged");
    expect(done.payload.artifactCount).toBe(total);
    expect(done.payload.objects).toHaveLength(total);
    expect(done.payload.objects.every((object) => object.receiptId !== null && /^sha256:/.test(object.objectSha256))).toBe(true);
    expect(deletionProgress(status(total))).toEqual({ purged: total, total });
  });

  it("is not purged when the receipts cover fewer objects than were attested", () => {
    const partial = status(total);
    partial.objects = partial.objects.slice(0, total - 1);
    expect(customerDeletionReceipt(partial).state).toBe("purging");
  });
});
