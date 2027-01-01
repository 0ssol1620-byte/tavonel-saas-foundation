import { DOCUMENT_ID_PATTERN } from "./immutable-keys";
import { readSupabaseAdminConfig, supabaseAdminRequest } from "./supabase-admin";

/*
  Direct-upload succession (foundation_source_replacements).

  The uploader says a new document replaces an older one. Both keep their own ids and their own
  Worlds; what this adds is the ability to say, on the old World, that a newer version of one of
  its sources exists. Nothing here changes what a World answers.
*/

export type SourceReplacement = { documentId: string; replacesDocumentId: string; logicalSourceId: string; createdAt: string };

export type SupersessionNotice = {
  /** Present only when another active World already holds the newer version. */
  supersededBy?: { collectionId: string; manifestDigest: string };
  freshnessWarning?: { code: "SOURCE_SUPERSEDED" | "NEWER_SOURCE_VERSION_UPLOADED"; message: string };
};

export type WorldSources = { collectionId: string; manifestDigest: string; documentIds: readonly string[] };

const MESSAGES = {
  SOURCE_SUPERSEDED: "This World was compiled from an older version of at least one source. A newer active World holds the replacement; ask that one for current facts.",
  NEWER_SOURCE_VERSION_UPLOADED: "A newer version of at least one source of this World has been uploaded. These answers describe the older version.",
} as const;

export const logicalSourceIdOf = (rows: readonly SourceReplacement[], documentId: string) =>
  rows.find((row) => row.documentId === documentId)?.logicalSourceId ?? documentId;

/**
 * The later versions of any source in `documentIds` that the set itself does not already hold.
 * "Later" is the order the replacements were recorded in; the original has no row and precedes all.
 * A set holding the newest version of a source is current for it, whatever older ones it also holds.
 */
export function newerVersions(rows: readonly SourceReplacement[], documentIds: readonly string[]): string[] {
  const byDocument = new Map(rows.map((row) => [row.documentId, row]));
  const held = new Map<string, string>();
  for (const documentId of documentIds) {
    const row = byDocument.get(documentId);
    const source = row?.logicalSourceId ?? documentId;
    const at = row?.createdAt ?? "";
    if (at >= (held.get(source) ?? "")) held.set(source, at);
  }
  return rows.filter((row) => {
    const at = held.get(row.logicalSourceId);
    return at !== undefined && row.createdAt > at;
  }).map((row) => row.documentId);
}

/** Pure: what to say about one World, given the other active Worlds. Empty when it is current. */
export function supersessionOf(
  rows: readonly SourceReplacement[], world: WorldSources, activeWorlds: readonly WorldSources[],
): SupersessionNotice {
  const newer = new Set(newerVersions(rows, world.documentIds));
  if (newer.size === 0) return {};
  // The World holding the most recently recorded of the newer versions.
  const latestFirst = rows.filter((row) => newer.has(row.documentId)).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  for (const row of latestFirst) {
    const successor = activeWorlds.find((other) => other.collectionId !== world.collectionId && other.documentIds.includes(row.documentId));
    if (successor) {
      return {
        supersededBy: { collectionId: successor.collectionId, manifestDigest: successor.manifestDigest },
        freshnessWarning: { code: "SOURCE_SUPERSEDED", message: MESSAGES.SOURCE_SUPERSEDED },
      };
    }
  }
  return { freshnessWarning: { code: "NEWER_SOURCE_VERSION_UPLOADED", message: MESSAGES.NEWER_SOURCE_VERSION_UPLOADED } };
}

const COLUMNS = "document_id,replaces_document_id,logical_source_id,created_at";

/*
  Fails open to "no replacements": the warning is additive, and a database without the table (the
  migration not applied yet) or a failed read must leave list and ask exactly as they were.
  ponytail: newest 1000 rows per workspace; filter by logical source if a workspace outgrows that.
*/
export async function readSourceReplacements(workspaceKey: string): Promise<SourceReplacement[]> {
  const config = readSupabaseAdminConfig();
  if (!config) return [];
  try {
    const response = await supabaseAdminRequest(config, `/rest/v1/foundation_source_replacements?${new URLSearchParams({
      select: COLUMNS, workspace_key: `eq.${workspaceKey}`, order: "created_at.desc", limit: "1000",
    })}`, { signal: AbortSignal.timeout(5_000) });
    if (!response.ok) return [];
    const rows: unknown = await response.json();
    if (!Array.isArray(rows)) return [];
    return rows.flatMap((row: Record<string, unknown>) => {
      const { document_id: documentId, replaces_document_id: replacesDocumentId, logical_source_id: logicalSourceId, created_at: createdAt } = row ?? {};
      return typeof documentId === "string" && typeof replacesDocumentId === "string"
        && typeof logicalSourceId === "string" && typeof createdAt === "string"
        ? [{ documentId, replacesDocumentId, logicalSourceId, createdAt }] : [];
    });
  } catch { return []; }
}

export type ReplacementOutcome =
  | { recorded: true; replacesDocumentId: string; logicalSourceId: string }
  | { recorded: false; code: "REPLACEMENT_TARGET_INVALID" | "REPLACEMENT_TARGET_NOT_FOUND" | "REPLACEMENT_NOT_RECORDED" };

/** Records the link. The caller has already confirmed `documentId` for this workspace. Never throws. */
export async function recordSourceReplacement(input: {
  workspaceKey: string; documentId: string; replacesDocumentId: unknown; userId: string;
}): Promise<ReplacementOutcome> {
  const { workspaceKey, documentId, replacesDocumentId, userId } = input;
  if (typeof replacesDocumentId !== "string" || !DOCUMENT_ID_PATTERN.test(replacesDocumentId) || replacesDocumentId === documentId) {
    return { recorded: false, code: "REPLACEMENT_TARGET_INVALID" };
  }
  const notRecorded = { recorded: false, code: "REPLACEMENT_NOT_RECORDED" } as const;
  const config = readSupabaseAdminConfig();
  if (!config) return notRecorded;
  try {
    // The target must be an upload of this workspace: another tenant's id names nothing here.
    const target = await supabaseAdminRequest(config, `/rest/v1/foundation_intake_admissions?${new URLSearchParams({
      select: "document_id", workspace_key: `eq.${workspaceKey}`, document_id: `eq.${replacesDocumentId}`, limit: "1",
    })}`, { signal: AbortSignal.timeout(5_000) });
    if (!target.ok) return notRecorded;
    const found: unknown = await target.json();
    if (!Array.isArray(found) || found.length === 0) return { recorded: false, code: "REPLACEMENT_TARGET_NOT_FOUND" };
    const rows = await readSourceReplacements(workspaceKey);
    const logicalSourceId = logicalSourceIdOf(rows, replacesDocumentId);
    // A chain that would come back to itself is refused.
    if (logicalSourceId === documentId) return { recorded: false, code: "REPLACEMENT_TARGET_INVALID" };
    // A repeated confirmation keeps the first statement; the row is never updated.
    const written = await supabaseAdminRequest(config, "/rest/v1/foundation_source_replacements?on_conflict=workspace_key,document_id", {
      method: "POST",
      headers: { Prefer: "resolution=ignore-duplicates,return=minimal" },
      body: JSON.stringify({
        workspace_key: workspaceKey, document_id: documentId, replaces_document_id: replacesDocumentId,
        logical_source_id: logicalSourceId, recorded_by: userId,
      }),
      signal: AbortSignal.timeout(5_000),
    });
    return written.ok ? { recorded: true, replacesDocumentId, logicalSourceId } : notRecorded;
  } catch { return notRecorded; }
}

/** The two notice fields off an API body that may carry them, for a surface that rebuilds its own result. */
export function supersessionFieldsOf(body: unknown): SupersessionNotice {
  const { supersededBy, freshnessWarning } = (body ?? {}) as SupersessionNotice;
  return { ...(supersededBy ? { supersededBy } : {}), ...(freshnessWarning ? { freshnessWarning } : {}) };
}

/** The notice as a sentence, for a tool result whose text is not the JSON body. Null when there is nothing to say. */
export function supersessionText(body: unknown): string | null {
  const { supersededBy, freshnessWarning } = supersessionFieldsOf(body);
  if (!freshnessWarning) return null;
  return `Freshness warning (${freshnessWarning.code}): ${freshnessWarning.message}`
    + (supersededBy ? ` Newer World: ${supersededBy.collectionId} (${supersededBy.manifestDigest}).` : "");
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CONNECTOR_TABLES = ["connector_document_bindings", "foundation_connection_source_versions"] as const;
const IDS_PER_READ = 150;

/*
  Which of these documents a connector brought in (cloud OAuth or a connected folder). Their ids look
  like upload ids, but their versions come from the connector's own sync, so nobody is offered a
  hand upload over them. Fails open to "none": this only hides a button.
*/
export async function readConnectorDocumentIds(workspaceKey: string, documentIds: readonly string[]): Promise<string[]> {
  const config = readSupabaseAdminConfig();
  const ids = documentIds.filter((id) => UUID.test(id));
  if (!config || ids.length === 0) return [];
  const chunks = Array.from({ length: Math.ceil(ids.length / IDS_PER_READ) },
    (_, index) => ids.slice(index * IDS_PER_READ, (index + 1) * IDS_PER_READ));
  const found = await Promise.all(CONNECTOR_TABLES.flatMap((table) => chunks.map(async (chunk): Promise<string[]> => {
    try {
      const response = await supabaseAdminRequest(config, `/rest/v1/${table}?${new URLSearchParams({
        select: "document_id", workspace_key: `eq.${workspaceKey}`, document_id: `in.(${chunk.join(",")})`,
      })}`, { signal: AbortSignal.timeout(5_000) });
      const rows: unknown = response.ok ? await response.json() : null;
      return Array.isArray(rows) ? rows.flatMap((row: { document_id?: unknown }) => typeof row?.document_id === "string" ? [row.document_id] : []) : [];
    } catch { return []; }
  })));
  const managed = new Set(found.flat().map((id) => id.toLowerCase()));
  return ids.filter((id) => managed.has(id.toLowerCase()));
}
