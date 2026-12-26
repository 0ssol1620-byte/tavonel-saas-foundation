import { randomUUID } from "node:crypto";
import { envelope, requestDigest, type WorkflowEnvelope, type WorkflowPrincipal } from "./workflow-mcp";
import {
  BUILT_IN_WORLD_SCHEMA, PROTECTED_CLASSES, PROTECTED_RELATIONS, evaluateSchemaChanges, schemaDigest, type SchemaChange,
} from "./workflow-mcp-ontology";
import { OntologyDraftStoreError, type OntologyDraft, type OntologyDraftPort } from "./workflow-mcp-ontology-store";

/*
  The four ontology tools over an authenticated principal. The workspace and the person come from the
  token, never from an argument. No tool approves, applies or activates a draft: saving one is the only
  write, and every answer about a draft says it is waiting for a person and changes nothing.
*/

export const ONTOLOGY_DRAFTS_PER_DAY = 50;
const LIST_LIMIT = 20;

export type OntologyRun = { drafts: OntologyDraftPort; now: () => number };

const REVIEW = { review_status: "awaiting_human_review", live: false, effect: "Nothing is changed. No compile reads saved drafts, and this server cannot approve or apply one." } as const;

/*
  401/403/404 from the database means the table or its grant is not there (migration 20261225010000 not applied) or the
  service key is wrong: retrying cannot help, so the caller is told so. Only the status is logged, never the response body.
*/
function storeFailure(epoch: number, error: unknown): WorkflowEnvelope {
  const status = error instanceof OntologyDraftStoreError ? error.status : null;
  const notProvisioned = status === 401 || status === 403 || status === 404;
  const code = notProvisioned ? "ONTOLOGY_STORE_NOT_PROVISIONED" : "ONTOLOGY_STORE_UNAVAILABLE";
  try {
    console.error(JSON.stringify({
      event: "workflow_mcp_ontology_store_failed", code, status,
      ...(notProvisioned ? { check: "apply supabase/migrations/20261225010000_v37_workflow_ontology_drafts.sql; check the service role key" } : {}),
    }));
  } catch { /* telemetry never breaks an answer */ }
  return envelope(epoch, { state: "unavailable", code, retryable: !notProvisioned });
}

export function getOntologySchema(principal: WorkflowPrincipal): WorkflowEnvelope {
  return envelope(principal.authorizationRevision, {
    state: "ok", code: "OK",
    data: {
      source: "built_in",
      schema: BUILT_IN_WORLD_SCHEMA,
      schema_digest: schemaDigest(BUILT_IN_WORLD_SCHEMA),
      protected: { classes: PROTECTED_CLASSES, relations: PROTECTED_RELATIONS },
      note: "This is the built-in vocabulary, not a reading of one compiled World.",
    },
  });
}

export function validateOntologyDraft(principal: WorkflowPrincipal, input: Record<string, unknown>): WorkflowEnvelope {
  const result = evaluateSchemaChanges(input.changes as SchemaChange[]);
  return envelope(principal.authorizationRevision, {
    state: "ok", code: result.valid ? "ONTOLOGY_DRAFT_VALID" : "ONTOLOGY_DRAFT_INVALID",
    data: { valid: result.valid, problems: result.problems, review: result.review, ...(result.valid ? { resulting_schema: result.schema } : {}), saved: false },
  });
}

export async function proposeOntologyChange(run: OntologyRun, principal: WorkflowPrincipal, input: Record<string, unknown>): Promise<WorkflowEnvelope> {
  const epoch = principal.authorizationRevision;
  if (input.base_schema_digest !== schemaDigest(BUILT_IN_WORLD_SCHEMA)) return envelope(epoch, { state: "conflict", code: "ONTOLOGY_SCHEMA_CHANGED" });
  const result = evaluateSchemaChanges(input.changes as SchemaChange[]);
  if (!result.valid) return envelope(epoch, { state: "refused", code: "ONTOLOGY_DRAFT_INVALID", data: { problems: result.problems, saved: false } });

  const { idempotency_key: key, ...request } = input as { idempotency_key: string } & Record<string, unknown>;
  const digest = requestDigest(request);
  const replaces = typeof input.replaces_draft_id === "string" ? input.replaces_draft_id : null;
  const now = run.now();
  try {
    if (replaces !== null && !(await run.drafts.read(principal.workspaceKey, principal.userId, replaces))) {
      return envelope(epoch, { state: "refused", code: "ONTOLOGY_DRAFT_NOT_FOUND" });
    }
    // ponytail: read then insert, so concurrent saves can pass the cap by a few; the per-token and per-workspace rate limits bound it.
    const recent = (await run.drafts.list(principal.workspaceKey, principal.userId, ONTOLOGY_DRAFTS_PER_DAY))
      .filter((draft) => Date.parse(draft.createdAt) > now - 86_400_000);
    // A retry of an already saved request is a replay, not one more draft.
    if (recent.length >= ONTOLOGY_DRAFTS_PER_DAY && !recent.some((draft) => draft.idempotencyKey === key)) {
      return envelope(epoch, { state: "refused", code: "ONTOLOGY_DRAFT_LIMIT", retryable: true });
    }
    const { created, draft } = await run.drafts.insert({
      draftId: randomUUID(), workspaceKey: principal.workspaceKey, userId: principal.userId, idempotencyKey: key,
      requestDigest: digest, baseSchemaDigest: input.base_schema_digest as string, schemaDigest: schemaDigest(result.schema),
      summary: input.summary as string, changes: result.changes, schema: result.schema, replacesDraftId: replaces, createdAt: new Date(now).toISOString(),
    });
    if (draft.requestDigest !== digest) return envelope(epoch, { state: "conflict", code: "IDEMPOTENCY_KEY_REUSED" });
    return envelope(epoch, {
      state: "draft", code: "ONTOLOGY_DRAFT_SAVED",
      data: { draft_id: draft.draftId, review: result.review, resulting_schema: draft.schema, replayed: !created, ...REVIEW },
    });
  } catch (error) {
    return storeFailure(epoch, error);
  }
}

const headline = (draft: OntologyDraft) => ({ draft_id: draft.draftId, summary: draft.summary, created_at: draft.createdAt, change_count: draft.changes.length, replaces_draft_id: draft.replacesDraftId });

export async function getOntologyDraft(run: OntologyRun, principal: WorkflowPrincipal, input: Record<string, unknown>): Promise<WorkflowEnvelope> {
  const epoch = principal.authorizationRevision;
  try {
    if (typeof input.draft_id !== "string") {
      const drafts = await run.drafts.list(principal.workspaceKey, principal.userId, LIST_LIMIT);
      return envelope(epoch, { state: "ok", code: "OK", data: { drafts: drafts.map(headline), ...REVIEW } });
    }
    const draft = await run.drafts.read(principal.workspaceKey, principal.userId, input.draft_id);
    if (!draft) return envelope(epoch, { state: "refused", code: "ONTOLOGY_DRAFT_NOT_FOUND" });
    // The sentences are derived again from the stored changes; a draft made against another base says so instead.
    const current = draft.baseSchemaDigest === schemaDigest(BUILT_IN_WORLD_SCHEMA);
    return envelope(epoch, {
      state: "ok", code: "OK",
      data: {
        ...headline(draft), changes: draft.changes, resulting_schema: draft.schema, base_is_current: current,
        ...(current ? { review: evaluateSchemaChanges(draft.changes).review } : {}), ...REVIEW,
      },
    });
  } catch (error) {
    return storeFailure(epoch, error);
  }
}
