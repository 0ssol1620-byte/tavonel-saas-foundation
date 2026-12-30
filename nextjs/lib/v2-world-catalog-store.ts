/*
  Supabase/PostgREST repository for the v2 World catalog and World sets (migration 20261229010000).

  Every function refuses with V2_STORE_DISABLED, before any I/O, unless TAVONEL_WORLD_ROUTER is exactly `true`.
  No route or job runner calls it yet.

  Workspace isolation is enforced here; which Worlds a member may see is the CALLER's, so `searchWorldCatalog` makes
  the caller say it. Catalog text is derived from documents: a route serving it also owes the derived customer-data
  gate (`derived-data-admission.ts`). Deletion sweeps these tables (20261229080000).
*/

import { COLLECTION_ID_PATTERN } from "./immutable-keys";
import {
  change,
  fail,
  insert,
  selectAll,
  UUID_PATTERN,
  v2Transport,
  validWorkspace,
  type V2Request,
  type V2Result,
  type V2StoreOptions,
} from "./v2-postgrest";
import { findWorlds, worldRouterEnabled, type FindWorldsRequest, type WorldCatalogEntry, type WorldMatch } from "./v2-world-router";

export type WorldSet = { worldSetId: string; name: string; description: string; createdAt: string };

type CatalogRow = {
  workspace_key: string;
  collection_id: string;
  title: string;
  issuer_summary: string;
  period_summary: string;
  doc_count: number;
  updated_at: string;
};
type SetRow = { world_set_id: string; name: string; description: string; created_at: string };
type MemberRow = { collection_id: string };

const CATALOG_COLUMNS = "workspace_key,collection_id,title,issuer_summary,period_summary,doc_count,updated_at";

function open(workspaceKey: string, options: V2StoreOptions): V2Result<V2Request> {
  if (!worldRouterEnabled((options.env ?? process.env) as NodeJS.ProcessEnv)) return fail("V2_STORE_DISABLED");
  if (!validWorkspace(workspaceKey)) return fail("V2_STORE_INPUT_INVALID");
  return v2Transport(options);
}

const toEntry = (row: CatalogRow): WorldCatalogEntry => ({
  workspaceKey: row.workspace_key,
  collectionId: row.collection_id,
  title: row.title,
  issuerSummary: row.issuer_summary,
  periodSummary: row.period_summary,
  docCount: row.doc_count,
  updatedAt: row.updated_at,
});
const toSet = (row: SetRow): WorldSet => ({
  worldSetId: row.world_set_id, name: row.name, description: row.description, createdAt: row.created_at,
});

export async function upsertWorldCatalogEntry(
  workspaceKey: string,
  entry: Omit<WorldCatalogEntry, "workspaceKey">,
  options: V2StoreOptions = {},
): Promise<V2Result<WorldCatalogEntry>> {
  const request = open(workspaceKey, options);
  if (!request.ok) return request;
  if (
    !COLLECTION_ID_PATTERN.test(entry.collectionId)
    || entry.title.length < 1 || entry.title.length > 300
    || entry.issuerSummary.length > 1000 || entry.periodSummary.length > 500
    || !Number.isInteger(entry.docCount) || entry.docCount < 0
    || Number.isNaN(Date.parse(entry.updatedAt))
  ) return fail("V2_STORE_INPUT_INVALID");
  const written = await insert<CatalogRow>(request.value, "world_catalog", {
    workspace_key: workspaceKey,
    collection_id: entry.collectionId,
    title: entry.title,
    issuer_summary: entry.issuerSummary,
    period_summary: entry.periodSummary,
    doc_count: entry.docCount,
    updated_at: entry.updatedAt,
  }, { conflict: "workspace_key,collection_id", onDuplicate: "merge" });
  if (!written.ok) return written;
  return written.value[0] ? { ok: true, value: toEntry(written.value[0]) } : fail("V2_STORE_FAILED");
}

export async function listWorldCatalog(
  workspaceKey: string,
  options: V2StoreOptions = {},
): Promise<V2Result<WorldCatalogEntry[]>> {
  const request = open(workspaceKey, options);
  if (!request.ok) return request;
  const rows = await selectAll<CatalogRow>(request.value, "world_catalog", {
    workspace_key: `eq.${workspaceKey}`, select: CATALOG_COLUMNS, order: "collection_id.asc",
  });
  return rows.ok ? { ok: true, value: rows.value.map(toEntry) } : rows;
}

/** `findWorlds` over the rows the caller may read. `"all"` is for an owner or admin; an empty list finds nothing. */
export async function searchWorldCatalog(
  workspaceKey: string,
  visible: "all" | readonly string[],
  query: FindWorldsRequest = {},
  options: V2StoreOptions = {},
): Promise<V2Result<WorldMatch[]>> {
  const catalog = await listWorldCatalog(workspaceKey, options);
  if (!catalog.ok) return catalog;
  const allowed = visible === "all" ? null : new Set(visible);
  const rows = allowed ? catalog.value.filter((row) => allowed.has(row.collectionId)) : catalog.value;
  return { ok: true, value: findWorlds(rows, query) };
}

/** Removes the catalog row only: memberships are the set's, and a member with no row is simply not listed. */
export async function deleteWorldCatalogEntry(
  workspaceKey: string,
  collectionId: string,
  options: V2StoreOptions = {},
): Promise<V2Result<{ removed: boolean }>> {
  const request = open(workspaceKey, options);
  if (!request.ok) return request;
  if (!COLLECTION_ID_PATTERN.test(collectionId)) return fail("V2_STORE_INPUT_INVALID");
  const removed = await change<CatalogRow>(request.value, "DELETE", "world_catalog", {
    workspace_key: `eq.${workspaceKey}`, collection_id: `eq.${collectionId}`,
  });
  return removed.ok ? { ok: true, value: { removed: removed.value.length > 0 } } : removed;
}

/** `worldSetId` lets a derived set (corpus_reduce) be addressed again; an id already in use is V2_STORE_CONFLICT. */
export async function createWorldSet(
  workspaceKey: string,
  input: { name: string; description?: string; worldSetId?: string },
  options: V2StoreOptions = {},
): Promise<V2Result<WorldSet>> {
  const request = open(workspaceKey, options);
  if (!request.ok) return request;
  const name = input.name.trim();
  const description = input.description?.trim() ?? "";
  if (name.length < 1 || name.length > 200 || description.length > 2000) return fail("V2_STORE_INPUT_INVALID");
  const { worldSetId } = input;
  if (worldSetId !== undefined && !UUID_PATTERN.test(worldSetId)) return fail("V2_STORE_INPUT_INVALID");
  const written = await insert<SetRow>(request.value, "world_sets", {
    workspace_key: workspaceKey, name, description, ...(worldSetId === undefined ? {} : { world_set_id: worldSetId }),
  });
  if (!written.ok) return written;
  return written.value[0] ? { ok: true, value: toSet(written.value[0]) } : fail("V2_STORE_FAILED");
}

export async function listWorldSets(workspaceKey: string, options: V2StoreOptions = {}): Promise<V2Result<WorldSet[]>> {
  const request = open(workspaceKey, options);
  if (!request.ok) return request;
  const rows = await selectAll<SetRow>(request.value, "world_sets", {
    workspace_key: `eq.${workspaceKey}`, select: "world_set_id,name,description,created_at", order: "created_at.asc,world_set_id.asc",
  });
  return rows.ok ? { ok: true, value: rows.value.map(toSet) } : rows;
}

function openMember(workspaceKey: string, worldSetId: string, collectionId: string | null, options: V2StoreOptions) {
  const request = open(workspaceKey, options);
  if (!request.ok) return request;
  if (!UUID_PATTERN.test(worldSetId) || (collectionId !== null && !COLLECTION_ID_PATTERN.test(collectionId))) {
    return fail("V2_STORE_INPUT_INVALID");
  }
  return request;
}

/** Its members go with it (cascade). Removing a set that is not there is not an error. */
export async function deleteWorldSet(
  workspaceKey: string,
  worldSetId: string,
  options: V2StoreOptions = {},
): Promise<V2Result<{ removed: boolean }>> {
  const request = openMember(workspaceKey, worldSetId, null, options);
  if (!request.ok) return request;
  const removed = await change<SetRow>(request.value, "DELETE", "world_sets", {
    workspace_key: `eq.${workspaceKey}`, world_set_id: `eq.${worldSetId}`,
  });
  return removed.ok ? { ok: true, value: { removed: removed.value.length > 0 } } : removed;
}

/** Idempotent. A set of another workspace (or none) is V2_STORE_CONFLICT, from the composite foreign key. */
export async function addWorldSetMember(
  workspaceKey: string,
  worldSetId: string,
  collectionId: string,
  options: V2StoreOptions = {},
): Promise<V2Result<{ added: boolean }>> {
  const request = openMember(workspaceKey, worldSetId, collectionId, options);
  if (!request.ok) return request;
  const written = await insert<MemberRow>(request.value, "world_set_members", {
    workspace_key: workspaceKey, world_set_id: worldSetId, collection_id: collectionId,
  }, { conflict: "workspace_key,world_set_id,collection_id", onDuplicate: "ignore" });
  return written.ok ? { ok: true, value: { added: written.value.length > 0 } } : written;
}

export async function removeWorldSetMember(
  workspaceKey: string,
  worldSetId: string,
  collectionId: string,
  options: V2StoreOptions = {},
): Promise<V2Result<{ removed: boolean }>> {
  const request = openMember(workspaceKey, worldSetId, collectionId, options);
  if (!request.ok) return request;
  const removed = await change<MemberRow>(request.value, "DELETE", "world_set_members", {
    workspace_key: `eq.${workspaceKey}`, world_set_id: `eq.${worldSetId}`, collection_id: `eq.${collectionId}`,
  });
  return removed.ok ? { ok: true, value: { removed: removed.value.length > 0 } } : removed;
}

/** Member collection ids, including any with no catalog row; the caller still authorizes each one. */
export async function listWorldSetMembers(
  workspaceKey: string,
  worldSetId: string,
  options: V2StoreOptions = {},
): Promise<V2Result<string[]>> {
  const request = openMember(workspaceKey, worldSetId, null, options);
  if (!request.ok) return request;
  const rows = await selectAll<MemberRow>(request.value, "world_set_members", {
    workspace_key: `eq.${workspaceKey}`, world_set_id: `eq.${worldSetId}`, select: "collection_id", order: "collection_id.asc",
  });
  return rows.ok ? { ok: true, value: rows.value.map((row) => row.collection_id) } : rows;
}

/**
 * Makes the set's members exactly `collectionIds`. Adds before it removes, so the set is never emptied on the way.
 * Not atomic: after a failure, running it again finishes the job.
 */
export async function syncWorldSetMembers(
  workspaceKey: string,
  worldSetId: string,
  collectionIds: readonly string[],
  options: V2StoreOptions = {},
): Promise<V2Result<{ added: string[]; removed: string[] }>> {
  const request = openMember(workspaceKey, worldSetId, null, options);
  if (!request.ok) return request;
  const wanted = new Set(collectionIds);
  // Every id is checked before the first write.
  if (![...wanted].every((id) => COLLECTION_ID_PATTERN.test(id))) return fail("V2_STORE_INPUT_INVALID");
  const current = await listWorldSetMembers(workspaceKey, worldSetId, options);
  if (!current.ok) return current;
  const have = new Set(current.value);
  const added = [...wanted].filter((id) => !have.has(id));
  const removed = current.value.filter((id) => !wanted.has(id));
  for (const collectionId of added) {
    const written = await addWorldSetMember(workspaceKey, worldSetId, collectionId, options);
    if (!written.ok) return written;
  }
  for (const collectionId of removed) {
    const gone = await removeWorldSetMember(workspaceKey, worldSetId, collectionId, options);
    if (!gone.ok) return gone;
  }
  return { ok: true, value: { added, removed } };
}
