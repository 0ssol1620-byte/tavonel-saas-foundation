/*
  s59 P1-3b: the file name an uploader chose to send, kept so a citation can say which file and page.

  PRIVACY: a file name is customer content and may carry personal data. The web upload sends
  `displayFilename` only when lib/display-filename-rollout.ts is on (off today); otherwise only a caller
  that puts it on the confirmation does. /privacy and
  /subprocessors must say that names are stored and returned to connected agents (which pass them to
  their model provider) BEFORE migration 20270101100000 is applied or any Tavonel client sends one.
  Neither page is edited here. Until the migration is applied, nothing is stored and nothing is read.

  Every function here is best-effort: a name never fails a confirmation or a read, and it is never logged.
*/
import { looksLikeInstructionContent } from "./document-content-trust";
import { DOCUMENT_ID_PATTERN } from "./immutable-keys";
import { readSupabaseAdminConfig, supabaseAdminRequest } from "./supabase-admin";

export const DISPLAY_FILENAME_MAX = 160;
const TABLE = "/rest/v1/foundation_source_display_names";
const BATCH = 100;

/**
 * The name as it may be stored and shown, or null. Directory parts, control characters, invisible and
 * bidirectional format characters are removed; the length is bounded with the extension kept. A name
 * that reads like an instruction to an assistant is dropped whole: it would sit beside every citation.
 */
export function sanitizeDisplayFilename(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const base = value.normalize("NFC").split(/[/\\]/).at(-1)!
    .replace(/[\t\n\r\p{Zl}\p{Zp}]/gu, " ")
    .replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[A-Za-z]:/, "")
    .trim();
  if (!base || /^\.+$/.test(base) || looksLikeInstructionContent(base.replace(/[_.-]+/g, " "))) return null;
  const points = Array.from(base);
  if (points.length <= DISPLAY_FILENAME_MAX) return base;
  const extension = /\.[A-Za-z0-9]{1,10}$/.exec(base)?.[0] ?? "";
  return `${points.slice(0, DISPLAY_FILENAME_MAX - extension.length - 1).join("")}…${extension}`;
}

/** Records the name of a confirmed upload. The first name stays: a replayed confirmation changes nothing. */
export async function recordSourceDisplayName(workspaceKey: string, documentId: string, raw: unknown): Promise<void> {
  const name = sanitizeDisplayFilename(raw);
  const config = readSupabaseAdminConfig();
  if (!name || !config) return;
  try {
    await supabaseAdminRequest(config, `${TABLE}?on_conflict=workspace_key,document_id`, {
      method: "POST",
      headers: { Prefer: "resolution=ignore-duplicates,return=minimal" },
      body: JSON.stringify({ workspace_key: workspaceKey, document_id: documentId, display_filename: name }),
    });
  } catch {
    // Not recorded: reads answer as they did before names existed.
  }
}

async function select(query: URLSearchParams): Promise<Array<Record<string, unknown>>> {
  const config = readSupabaseAdminConfig();
  if (!config) return [];
  try {
    const response = await supabaseAdminRequest(config, `${TABLE}?${query}`);
    const rows: unknown = response.ok ? await response.json() : null;
    return Array.isArray(rows) ? rows.filter((row): row is Record<string, unknown> => !!row && typeof row === "object") : [];
  } catch {
    return [];
  }
}

/** False when this workspace stored no name, the table is not there, or it cannot be read. */
export async function hasSourceDisplayNames(workspaceKey: string): Promise<boolean> {
  return (await select(new URLSearchParams({ select: "document_id", workspace_key: `eq.${workspaceKey}`, limit: "1" }))).length > 0;
}

/**
 * documentId -> name, for the ids that have one. The caller passes only ids its response already
 * carries, so this adds no source to what the viewer may read. Rows are re-checked and re-sanitized.
 */
export async function readSourceDisplayNames(workspaceKey: string, documentIds: readonly string[]): Promise<Map<string, string>> {
  const ids = [...new Set(documentIds)].filter((id) => DOCUMENT_ID_PATTERN.test(id));
  const names = new Map<string, string>();
  for (let start = 0; start < ids.length; start += BATCH) {
    const batch = new Set(ids.slice(start, start + BATCH));
    const rows = await select(new URLSearchParams({
      select: "workspace_key,document_id,display_filename",
      workspace_key: `eq.${workspaceKey}`,
      document_id: `in.(${[...batch].join(",")})`,
    }));
    for (const row of rows) {
      const name = sanitizeDisplayFilename(row.display_filename);
      if (row.workspace_key === workspaceKey && typeof row.document_id === "string" && batch.has(row.document_id) && name) {
        names.set(row.document_id, name);
      }
    }
  }
  return names;
}
