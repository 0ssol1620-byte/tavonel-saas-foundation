import { shortHandle } from "./document-names";
import { WORKSPACE_ID_PATTERN } from "./immutable-keys";

/*
  W35-03b review D2: what the trusted approval screen may tell a person about the sources they are approving.

  The server keeps no file names (they live only in the uploader's browser, lib/document-names.ts). It does keep, per document, where it
  came from (a direct upload, or a connector and which), its declared type, its size and when it was added: the two intake tables the
  compile gate already reads (foundation_intake_admissions, connector_document_bindings). This module reads exactly those, for exactly the
  ids of the sealed plan in exactly the person's workspace, and returns a value that is safe to print: every field is re-validated here, a
  type that is not a media type becomes application/octet-stream, a provider outside the known three becomes null, a size that is not a
  plausible integer refuses the whole answer. A source with no row, a row of another workspace, a truncated page or a database that does
  not answer is a failure: the screen is not shown rather than shown with a hole in it.
*/

export type SourceMeta = {
  id: string;
  /** A short label derived from the id ("Source 0A1B2C"): stable, never a file name. */
  handle: string;
  origin: "upload" | "connector";
  provider: "google_drive" | "dropbox" | "microsoft_graph" | null;
  mimeType: string;
  bytes: number;
  addedAt: string | null;
};
export type SourceCatalog = { describe(workspaceKey: string, documentIds: readonly string[]): Promise<{ ok: true; sources: SourceMeta[] } | { ok: false; code: "SOURCE_DETAILS_UNAVAILABLE" }> };
/**
 * W35-55 (scan_sources): the same two intake tables, listed in document id order after a cursor. `more` says a source sorts after the page.
 * Every row is validated as in `describe`; a row of another workspace, a malformed size or an answer that cannot be trusted fails the page.
 * The list is of what the WORKSPACE holds: which of it a given person may read is decided by the caller (workflow-mcp-sources-tools.ts).
 */
export type SourceLister = { list(workspaceKey: string, afterDocumentId: string | null, limit: number): Promise<{ ok: true; sources: SourceMeta[]; more: boolean } | { ok: false; code: "SOURCE_DETAILS_UNAVAILABLE" }> };
type Request = (path: string, init?: RequestInit) => Promise<Response | null>;

const UNAVAILABLE = { ok: false, code: "SOURCE_DETAILS_UNAVAILABLE" } as const;
const DOCUMENT_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MEDIA_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,60}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,100}$/;
const PROVIDERS = ["google_drive", "dropbox", "microsoft_graph"] as const;
const MAX_BYTES = 2 ** 40;
const MAX_DOCUMENTS = 2_000;
const BATCH = 100;

const mimeOf = (value: unknown): string => (typeof value === "string" && MEDIA_TYPE.test(value.trim().toLowerCase()) ? value.trim().toLowerCase() : "application/octet-stream");
const dateOf = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
};

export function createSourceCatalog(request: Request): SourceCatalog & SourceLister {
  /** The rows of one table for these ids, validated, or null when the answer cannot be trusted. */
  async function rows(table: "foundation_intake_admissions" | "connector_document_bindings", workspaceKey: string, ids: readonly string[]): Promise<Map<string, Record<string, unknown>> | null> {
    const found = new Map<string, Record<string, unknown>>();
    for (let start = 0; start < ids.length; start += BATCH) {
      const batch = ids.slice(start, start + BATCH);
      const requested = new Set(batch);
      const select = table === "foundation_intake_admissions" ? "document_id,workspace_key,declared_mime_type,requested_bytes,confirmed_at" : "document_id,workspace_key,provider,mime_type,byte_length,recorded_at";
      const path = `/rest/v1/${table}?select=${select}&workspace_key=eq.${encodeURIComponent(workspaceKey)}&document_id=in.(${batch.join(",")})&limit=${batch.length}`
        + (table === "foundation_intake_admissions" ? "&confirmed_at=not.is.null" : "");
      const response = await request(path, { headers: { Prefer: "count=exact" } });
      if (!response || !response.ok) return null;
      const body: unknown = await response.json().catch(() => null);
      if (!Array.isArray(body) || body.length > batch.length) return null;
      // A server-side row cap would drop rows silently; the exact count shows it.
      const total = /\/(\d+)$/.exec(response.headers.get("content-range") ?? "")?.[1];
      if (total === undefined || Number(total) !== body.length) return null;
      for (const row of body) {
        if (!row || typeof row !== "object") return null;
        const { document_id: id, workspace_key: ws } = row as Record<string, unknown>;
        if (ws !== workspaceKey || typeof id !== "string" || !requested.has(id) || found.has(id)) return null;
        found.set(id, row as Record<string, unknown>);
      }
    }
    return found;
  }

  const sizeOf = (value: unknown): number | null => (typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_BYTES ? value : null);

  /** The first `limit` rows of one table with a document id after `after`, in id order, validated; null when the answer cannot be trusted. */
  async function page(table: "foundation_intake_admissions" | "connector_document_bindings", workspaceKey: string, after: string | null, limit: number): Promise<Record<string, unknown>[] | null> {
    const select = table === "foundation_intake_admissions" ? "document_id,workspace_key,declared_mime_type,requested_bytes,confirmed_at" : "document_id,workspace_key,provider,mime_type,byte_length,recorded_at";
    const path = `/rest/v1/${table}?select=${select}&workspace_key=eq.${encodeURIComponent(workspaceKey)}${after ? `&document_id=gt.${after}` : ""}`
      + `&order=document_id.asc&limit=${limit}` + (table === "foundation_intake_admissions" ? "&confirmed_at=not.is.null" : "");
    const response = await request(path);
    if (!response || !response.ok) return null;
    const body: unknown = await response.json().catch(() => null);
    if (!Array.isArray(body) || body.length > limit) return null;
    let previous = after ?? "";
    for (const row of body) {
      if (!row || typeof row !== "object") return null;
      const { document_id: id, workspace_key: ws } = row as Record<string, unknown>;
      if (ws !== workspaceKey || typeof id !== "string" || !DOCUMENT_UUID.test(id) || id <= previous) return null;
      previous = id;
    }
    return body as Record<string, unknown>[];
  }

  return {
    async list(workspaceKey, afterDocumentId, limit) {
      if (typeof workspaceKey !== "string" || !WORKSPACE_ID_PATTERN.test(workspaceKey) || !Number.isInteger(limit) || limit < 1 || limit > BATCH
        || (afterDocumentId !== null && (typeof afterDocumentId !== "string" || !DOCUMENT_UUID.test(afterDocumentId)))) return UNAVAILABLE;
      try {
        const connectors = await page("connector_document_bindings", workspaceKey, afterDocumentId, limit + 1);
        const uploads = await page("foundation_intake_admissions", workspaceKey, afterDocumentId, limit + 1);
        if (!connectors || !uploads) return UNAVAILABLE;
        const byId = new Map<string, SourceMeta>();
        for (const uploaded of uploads) {
          const id = uploaded.document_id as string;
          const bytes = sizeOf(uploaded.requested_bytes);
          if (bytes === null) return UNAVAILABLE;
          byId.set(id, { id, handle: shortHandle(id), origin: "upload", provider: null, mimeType: mimeOf(uploaded.declared_mime_type), bytes, addedAt: dateOf(uploaded.confirmed_at) });
        }
        // A document with a connector binding is a connector source (the same rule as `describe`).
        for (const connected of connectors) {
          const id = connected.document_id as string;
          const bytes = sizeOf(connected.byte_length);
          if (bytes === null) return UNAVAILABLE;
          const provider = (PROVIDERS as readonly unknown[]).includes(connected.provider) ? (connected.provider as SourceMeta["provider"]) : null;
          byId.set(id, { id, handle: shortHandle(id), origin: "connector", provider, mimeType: mimeOf(connected.mime_type), bytes, addedAt: dateOf(connected.recorded_at) });
        }
        const sorted = [...byId.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
        return { ok: true, sources: sorted.slice(0, limit), more: sorted.length > limit };
      } catch {
        return UNAVAILABLE;
      }
    },

    async describe(workspaceKey, documentIds) {
      if (typeof workspaceKey !== "string" || !WORKSPACE_ID_PATTERN.test(workspaceKey) || !Array.isArray(documentIds) || documentIds.length === 0 || documentIds.length > MAX_DOCUMENTS
        || documentIds.some((id) => typeof id !== "string" || !DOCUMENT_UUID.test(id)) || new Set(documentIds).size !== documentIds.length) return UNAVAILABLE;
      try {
        const connectors = await rows("connector_document_bindings", workspaceKey, documentIds);
        if (!connectors) return UNAVAILABLE;
        const direct = await rows("foundation_intake_admissions", workspaceKey, documentIds.filter((id) => !connectors.has(id)));
        if (!direct) return UNAVAILABLE;
        const sources: SourceMeta[] = [];
        for (const id of documentIds) {
          const connected = connectors.get(id);
          if (connected) {
            const bytes = sizeOf(connected.byte_length);
            if (bytes === null) return UNAVAILABLE;
            const provider = (PROVIDERS as readonly unknown[]).includes(connected.provider) ? (connected.provider as SourceMeta["provider"]) : null;
            sources.push({ id, handle: shortHandle(id), origin: "connector", provider, mimeType: mimeOf(connected.mime_type), bytes, addedAt: dateOf(connected.recorded_at) });
            continue;
          }
          const uploaded = direct.get(id);
          const bytes = uploaded ? sizeOf(uploaded.requested_bytes) : null;
          if (!uploaded || bytes === null) return UNAVAILABLE;
          sources.push({ id, handle: shortHandle(id), origin: "upload", provider: null, mimeType: mimeOf(uploaded.declared_mime_type), bytes, addedAt: dateOf(uploaded.confirmed_at) });
        }
        return { ok: true, sources };
      } catch {
        return UNAVAILABLE;
      }
    },
  };
}
