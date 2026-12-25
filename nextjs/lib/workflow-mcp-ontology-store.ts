import type { SchemaChange, WorldSchema } from "./workflow-mcp-ontology";

/*
  Where ontology drafts are kept (migration 20261225010000_v37_workflow_ontology_drafts). Append-only:
  the service role may select and insert, nothing else, and the table has no state column -- there is no
  write that could mark a draft approved or live. A draft is visible to the person whose agent saved it.

  An insert that hits the (workspace, person, idempotency key) unique constraint answers with the row
  already there, so the caller can tell a replay from a reused key. Every method throws when the store
  cannot answer (the table not applied included): the tool then says unavailable, never "saved".
*/

export type OntologyDraft = {
  draftId: string;
  workspaceKey: string;
  userId: string;
  idempotencyKey: string;
  requestDigest: string;
  baseSchemaDigest: string;
  schemaDigest: string;
  summary: string;
  changes: SchemaChange[];
  schema: WorldSchema;
  replacesDraftId: string | null;
  createdAt: string;
};

export type OntologyDraftPort = {
  insert(draft: OntologyDraft): Promise<{ created: boolean; draft: OntologyDraft }>;
  read(workspaceKey: string, userId: string, draftId: string): Promise<OntologyDraft | null>;
  /** Newest first. */
  list(workspaceKey: string, userId: string, limit: number): Promise<OntologyDraft[]>;
};

const TABLE = "/rest/v1/v37_workflow_ontology_drafts";

export class OntologyDraftStoreError extends Error {
  constructor(readonly status: number | null) { super("WORKFLOW_ONTOLOGY_STORE_FAILED"); }
}

const rowOf = (draft: OntologyDraft) => ({
  draft_id: draft.draftId, workspace_key: draft.workspaceKey, user_id: draft.userId, idempotency_key: draft.idempotencyKey,
  request_digest: draft.requestDigest, base_schema_digest: draft.baseSchemaDigest, schema_digest: draft.schemaDigest,
  summary: draft.summary, changes: draft.changes, result_schema: draft.schema, replaces_draft_id: draft.replacesDraftId, created_at: draft.createdAt,
});

function draftOf(row: Record<string, unknown>): OntologyDraft {
  const schema = row.result_schema as WorldSchema | null;
  if (typeof row.draft_id !== "string" || typeof row.request_digest !== "string" || !Array.isArray(row.changes) || !Array.isArray(schema?.classes) || !Array.isArray(schema?.relations)) {
    throw new OntologyDraftStoreError(null);
  }
  return {
    draftId: row.draft_id, workspaceKey: String(row.workspace_key), userId: String(row.user_id), idempotencyKey: String(row.idempotency_key),
    requestDigest: row.request_digest, baseSchemaDigest: String(row.base_schema_digest), schemaDigest: String(row.schema_digest),
    summary: String(row.summary), changes: row.changes as SchemaChange[], schema, replacesDraftId: typeof row.replaces_draft_id === "string" ? row.replaces_draft_id : null,
    createdAt: String(row.created_at),
  };
}

/** `request` sends one HTTP request to the database's REST endpoint and returns the response, or null when it could not (supabaseAdminRequest). */
export function createSqlOntologyDraftPort(request: (path: string, init: RequestInit) => Promise<Response | null>): OntologyDraftPort {
  async function rows(path: string, init: RequestInit = {}): Promise<OntologyDraft[]> {
    const response = await request(path, init);
    if (!response) throw new OntologyDraftStoreError(null);
    // The database's message may quote a row: only the status leaves.
    if (!response.ok) throw new OntologyDraftStoreError(response.status);
    const body: unknown = await response.json().catch(() => null);
    if (!Array.isArray(body)) throw new OntologyDraftStoreError(response.status);
    return body.map((row) => draftOf(row as Record<string, unknown>));
  }
  const owned = (workspaceKey: string, userId: string, extra: Record<string, string>) =>
    `${TABLE}?${new URLSearchParams({ workspace_key: `eq.${workspaceKey}`, user_id: `eq.${userId}`, ...extra })}`;
  return {
    async insert(draft) {
      try {
        const [created] = await rows(TABLE, { method: "POST", headers: { Prefer: "return=representation" }, body: JSON.stringify(rowOf(draft)) });
        if (!created) throw new OntologyDraftStoreError(null);
        return { created: true, draft: created };
      } catch (error) {
        if (!(error instanceof OntologyDraftStoreError) || error.status !== 409) throw error;
        const [held] = await rows(owned(draft.workspaceKey, draft.userId, { idempotency_key: `eq.${draft.idempotencyKey}`, select: "*", limit: "1" }));
        if (!held) throw error;
        return { created: false, draft: held };
      }
    },
    async read(workspaceKey, userId, draftId) {
      return (await rows(owned(workspaceKey, userId, { draft_id: `eq.${draftId}`, select: "*", limit: "1" })))[0] ?? null;
    },
    async list(workspaceKey, userId, limit) {
      return rows(owned(workspaceKey, userId, { select: "*", order: "created_at.desc", limit: String(limit) }));
    },
  };
}

/** Same rules as the table, in one process: for tests of the tools. Not a production store. */
export function createMemoryOntologyDraftPort(): OntologyDraftPort & { rows: OntologyDraft[] } {
  const stored: OntologyDraft[] = [];
  const mine = (workspaceKey: string, userId: string) => stored.filter((draft) => draft.workspaceKey === workspaceKey && draft.userId === userId);
  return {
    rows: stored,
    async insert(draft) {
      const held = mine(draft.workspaceKey, draft.userId).find((row) => row.idempotencyKey === draft.idempotencyKey);
      if (held) return { created: false, draft: structuredClone(held) };
      stored.push(structuredClone(draft));
      return { created: true, draft: structuredClone(draft) };
    },
    async read(workspaceKey, userId, draftId) {
      const found = mine(workspaceKey, userId).find((draft) => draft.draftId === draftId);
      return found ? structuredClone(found) : null;
    },
    async list(workspaceKey, userId, limit) {
      return structuredClone(mine(workspaceKey, userId).reverse().slice(0, limit));
    },
  };
}
