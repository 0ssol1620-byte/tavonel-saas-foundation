/*
  Which corpora a plain cron tick should plan without being asked (TAVONEL_CORPUS_REDUCE):
    enroll  a corpus compile that has no v2_corpus_reduce_plans row yet;
    resync  a `ready`, `failed`, `review_blocked` or `invalidated` row, whose documents or tombstones may have changed since.

  Every read is a single page with a limit (DISCOVERY_PAGE rows, twice that for the plan lookup), never a walk of a table. Nothing is stored to remember where
  the last tick stopped: corpus ids are hashes, so a page starting at a pivot derived from the clock reaches every
  corpus over successive ticks. Which of a page's rows are taken moves with the clock too, so a corpus that is always
  refused cannot hold the allowance for ever.
*/
import { createHash } from "node:crypto";
import { CORPUS_ID_PATTERN } from "./corpus-batching";
import { corpusReduceEnabled } from "./v2-corpus-reduce";
import type { CorpusCandidate, CorpusPlanStatus } from "./v2-corpus-reduce-job";
import { fail, v2Transport, validWorkspace, type V2Request, type V2Result, type V2StoreOptions } from "./v2-postgrest";

export const DISCOVERY_PAGE = 25;
export const MAX_ENROLLMENTS_PER_TICK = 2;
export const MAX_RESYNCS_PER_TICK = 2;

export type AutoSyncCandidate = CorpusCandidate & { reason: "enroll" | "resync" };

type Row = { workspace_key: string; corpus_id: string };

const digest = (value: string): string => createHash("sha256").update(value).digest("hex");
const key = (row: Row): string => `${row.workspace_key}/${row.corpus_id}`;
const usable = (row: Row): boolean => validWorkspace(row.workspace_key) && CORPUS_ID_PATTERN.test(row.corpus_id);

async function page(request: V2Request, table: string, filters: Record<string, string>): Promise<V2Result<Row[]>> {
  const query = new URLSearchParams({ select: "workspace_key,corpus_id", limit: String(DISCOVERY_PAGE), ...filters });
  try {
    const response = await request(`/rest/v1/${table}?${query}`, { signal: AbortSignal.timeout(5_000) });
    if (!response.ok) return fail("V2_STORE_FAILED");
    const rows: unknown = await response.json();
    return Array.isArray(rows) ? { ok: true, value: (rows as Row[]).slice(0, Number(query.get("limit"))) } : fail("V2_STORE_FAILED");
  } catch {
    return fail("V2_STORE_FAILED");
  }
}

/** One page from the pivot on, topped up from the start of the id space when the pivot is near its end. */
async function pivotPage(
  request: V2Request,
  table: string,
  filters: Record<string, string>,
  seed: string,
): Promise<V2Result<Row[]>> {
  const ordered = { ...filters, order: "corpus_id.asc,workspace_key.asc" };
  const after = await page(request, table, { ...ordered, corpus_id: `gte.corpus-${digest(seed).slice(0, 32)}` });
  if (!after.ok || after.value.length >= DISCOVERY_PAGE) return after;
  const before = await page(request, table, ordered);
  if (!before.ok) return before;
  const rows = new Map([...after.value, ...before.value].map((row) => [key(row), row]));
  return { ok: true, value: [...rows.values()].slice(0, DISCOVERY_PAGE) };
}

const shuffled = (rows: Row[], seed: string): Row[] =>
  [...rows].sort((a, b) => digest(`${seed}\n${key(a)}`).localeCompare(digest(`${seed}\n${key(b)}`)));

/**
 * At most MAX_ENROLLMENTS_PER_TICK corpora without a plan: one of the newest compiles, so a fresh upload is planned
 * soon, and one from the rotating page, so an older one is not left behind.
 */
async function enrollments(request: V2Request, seed: string): Promise<V2Result<Row[]>> {
  // Part 0 exists for every corpus compile, so this is one row per corpus.
  const parts = { batch_index: "eq.0" };
  const newest = await page(request, "foundation_compile_jobs",
    { ...parts, corpus_id: "not.is.null", order: "created_at.desc,job_id.asc" });
  if (!newest.ok) return newest;
  const rotating = await pivotPage(request, "foundation_compile_jobs", parts, seed);
  if (!rotating.ok) return rotating;

  const found = [...newest.value, ...rotating.value].filter(usable);
  if (found.length === 0) return { ok: true, value: [] };
  // By primary key, so at most as many rows as ids asked for (the id hashes its workspace).
  const planned = await page(request, "v2_corpus_reduce_plans", {
    corpus_id: `in.(${[...new Set(found.map((row) => row.corpus_id))].join(",")})`,
    limit: String(found.length),
  });
  if (!planned.ok) return planned;
  const known = new Set(planned.value.map(key));
  const missing = (rows: Row[]) => shuffled(rows.filter((row) => usable(row) && !known.has(key(row))), seed);

  const picked = new Map<string, Row>();
  const [fresh, older] = [missing(newest.value), missing(rotating.value)];
  for (let i = 0; i < DISCOVERY_PAGE && picked.size < MAX_ENROLLMENTS_PER_TICK; i += 1) {
    for (const row of [fresh[i], older[i]]) {
      if (row && picked.size < MAX_ENROLLMENTS_PER_TICK) picked.set(key(row), row);
    }
  }
  return { ok: true, value: [...picked.values()] };
}

/** At most MAX_RESYNCS_PER_TICK settled rows, an `invalidated` one (a deletion emptied it) before the others. */
async function resyncs(request: V2Request, seed: string): Promise<V2Result<Row[]>> {
  const take = async (statuses: readonly CorpusPlanStatus[]) => {
    const rows = await pivotPage(request, "v2_corpus_reduce_plans", { status: `in.(${statuses.join(",")})` }, seed);
    return rows.ok ? { ok: true as const, value: shuffled(rows.value.filter(usable), seed) } : rows;
  };
  const invalidated = await take(["invalidated"]);
  if (!invalidated.ok) return invalidated;
  const settled = await take(["ready", "failed", "review_blocked"]);
  if (!settled.ok) return settled;
  const first = invalidated.value.slice(0, 1);
  return { ok: true, value: [...first, ...settled.value, ...invalidated.value.slice(1)].slice(0, MAX_RESYNCS_PER_TICK) };
}

/**
 * The corpora of one tick, enrollments and resyncs taking turns so a short budget does not always drop the same kind.
 * A failed read refuses the whole answer. Across workspaces on purpose, like listCorpusReduceCandidates.
 */
export async function listCorpusAutoSyncCandidates(
  options: V2StoreOptions & { now?: number } = {},
): Promise<V2Result<AutoSyncCandidate[]>> {
  if (!corpusReduceEnabled((options.env ?? process.env) as NodeJS.ProcessEnv)) return fail("V2_STORE_DISABLED");
  const request = v2Transport(options);
  if (!request.ok) return request;
  const seed = String(Math.floor((options.now ?? Date.now()) / 60_000));
  const enroll = await enrollments(request.value, seed);
  if (!enroll.ok) return enroll;
  const resync = await resyncs(request.value, seed);
  if (!resync.ok) return resync;

  const candidates: AutoSyncCandidate[] = [];
  for (let i = 0; i < Math.max(enroll.value.length, resync.value.length); i += 1) {
    for (const [row, reason] of [[enroll.value[i], "enroll"], [resync.value[i], "resync"]] as const) {
      if (row) candidates.push({ workspaceKey: row.workspace_key, corpusId: row.corpus_id, reason });
    }
  }
  return { ok: true, value: candidates };
}
