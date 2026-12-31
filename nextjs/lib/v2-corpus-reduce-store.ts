/*
  Supabase/PostgREST repository for stored corpus_reduce plans (migration 20261230020000).

  Every function refuses with V2_STORE_DISABLED, before any I/O, unless TAVONEL_CORPUS_REDUCE is exactly `true`.
  No route or job runner calls it yet.

  A save names the version it was planned from, so two deltas of one corpus cannot overwrite each other: the loser
  gets V2_STORE_CONFLICT, loads again and re-applies its delta (applying a delta twice changes nothing).
*/

import { change, fail, insert, selectAll, v2Transport, validWorkspace, type V2Request, type V2Result, type V2StoreOptions } from "./v2-postgrest";
import { corpusReduceEnabled, type CorpusPlan } from "./v2-corpus-reduce";

export type CorpusPlanWriteStatus = "planned" | "building" | "review_blocked" | "ready" | "failed";

export type StoredCorpusPlan = {
  corpusId: string;
  version: number;
  updatedAt: string;
} & (
  | { status: CorpusPlanWriteStatus; plan: CorpusPlan }
  /* A source deletion emptied it: plan again from the live documents and save over `version`. */
  | { status: "invalidated"; plan: null }
);

type PlanRow = {
  corpus_id: string;
  version: number;
  plan: CorpusPlan | null;
  digest: string | null;
  shard_count: number;
  status: CorpusPlanWriteStatus | "invalidated";
  updated_at: string;
};

const TABLE = "v2_corpus_reduce_plans";
const WRITE_STATUSES: readonly string[] = ["planned", "building", "review_blocked", "ready", "failed"];
const validCorpusId = (value: string): boolean => value.length >= 1 && value.length <= 200;

function open(workspaceKey: string, corpusId: string, options: V2StoreOptions): V2Result<V2Request> {
  if (!corpusReduceEnabled((options.env ?? process.env) as NodeJS.ProcessEnv)) return fail("V2_STORE_DISABLED");
  if (!validWorkspace(workspaceKey) || !validCorpusId(corpusId)) return fail("V2_STORE_INPUT_INVALID");
  return v2Transport(options);
}

/** `null` when the corpus has never been saved. */
export async function loadCorpusReducePlan(
  workspaceKey: string,
  corpusId: string,
  options: V2StoreOptions = {},
): Promise<V2Result<StoredCorpusPlan | null>> {
  const request = open(workspaceKey, corpusId, options);
  if (!request.ok) return request;
  const rows = await selectAll<PlanRow>(request.value, TABLE, {
    workspace_key: `eq.${workspaceKey}`,
    corpus_id: `eq.${corpusId}`,
    select: "corpus_id,version,plan,digest,shard_count,status,updated_at",
    order: "corpus_id.asc",
  });
  if (!rows.ok) return rows;
  const row = rows.value[0];
  if (!row) return { ok: true, value: null };
  const base = { corpusId: row.corpus_id, version: row.version, updatedAt: row.updated_at };
  if (row.status === "invalidated") return { ok: true, value: { ...base, status: row.status, plan: null } };
  const { plan } = row;
  // A payload that disagrees with its own row is not a plan to build on.
  if (
    plan?.schemaVersion !== 1 || plan.workspaceKey !== workspaceKey || plan.corpusId !== corpusId
    || plan.root?.digest !== row.digest || plan.shards?.length !== row.shard_count
  ) return fail("V2_STORE_FAILED");
  return { ok: true, value: { ...base, status: row.status, plan } };
}

/**
 * Writes `plan` if the stored version is still `expectedVersion` (0: no row yet). Returns the new version.
 * The corpus is the plan's own `corpusId`, and the plan must be this workspace's.
 */
export async function saveCorpusReducePlan(
  workspaceKey: string,
  input: { plan: CorpusPlan; status: CorpusPlanWriteStatus; expectedVersion: number },
  options: V2StoreOptions = {},
): Promise<V2Result<{ version: number }>> {
  const { plan, status, expectedVersion } = input;
  const request = open(workspaceKey, plan.corpusId, options);
  if (!request.ok) return request;
  if (
    plan.schemaVersion !== 1 || plan.workspaceKey !== workspaceKey || !WRITE_STATUSES.includes(status)
    || !Number.isSafeInteger(expectedVersion) || expectedVersion < 0
  ) return fail("V2_STORE_INPUT_INVALID");

  const version = expectedVersion + 1;
  const row = {
    plan,
    digest: plan.root.digest,
    shard_count: plan.shards.length,
    status,
    version,
    updated_at: new Date().toISOString(),
  };
  const written = expectedVersion === 0
    ? await insert<PlanRow>(request.value, TABLE, { workspace_key: workspaceKey, corpus_id: plan.corpusId, ...row },
      { conflict: "workspace_key,corpus_id", onDuplicate: "ignore" })
    : await change<PlanRow>(request.value, "PATCH", TABLE, {
      workspace_key: `eq.${workspaceKey}`,
      corpus_id: `eq.${plan.corpusId}`,
      version: `eq.${expectedVersion}`,
      select: "version",
    }, row);
  if (!written.ok) return written;
  return written.value.length > 0 ? { ok: true, value: { version } } : fail("V2_STORE_CONFLICT");
}
