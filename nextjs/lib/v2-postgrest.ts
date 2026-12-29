/*
  Shared PostgREST plumbing for the v2 repository adapters (entity registry, World catalog).

  Service role only, so RLS does not protect anything here: every read filters on workspace_key and every row written
  carries it. Callers own the feature flag and check it before calling in.
*/

import { WORKSPACE_ID_PATTERN } from "./immutable-keys";
import { readSupabaseAdminConfig, supabaseAdminRequest } from "./supabase-admin";

export type V2StoreCode =
  | "V2_STORE_DISABLED"
  | "V2_STORE_INPUT_INVALID"
  | "V2_STORE_NOT_CONFIGURED"
  | "V2_STORE_CONFLICT"
  | "V2_STORE_TOO_LARGE"
  | "V2_STORE_FAILED";

export type V2Result<T> = { ok: true; value: T } | { ok: false; code: V2StoreCode };

export const fail = (code: V2StoreCode) => ({ ok: false as const, code });

export type V2Request = (path: string, init?: RequestInit) => Promise<Response>;
export type V2StoreOptions = {
  env?: Readonly<Record<string, string | undefined>>;
  /** Transport for tests; production uses the service-role client built from `env`. */
  request?: V2Request;
};

export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** The `workspace_key` check of the v2 migrations. */
export const validWorkspace = (value: string): boolean => WORKSPACE_ID_PATTERN.test(value) && /^pilot-[A-Za-z0-9]{1,16}$/.test(value);

const PAGE = 1000;

export function v2Transport(options: V2StoreOptions): V2Result<V2Request> {
  if (options.request) return { ok: true, value: options.request };
  const config = readSupabaseAdminConfig(options.env ?? process.env);
  if (!config) return fail("V2_STORE_NOT_CONFIGURED");
  return { ok: true, value: (path, init) => supabaseAdminRequest(config, path, init) };
}

async function send(request: V2Request, path: string, init?: RequestInit): Promise<V2Result<unknown>> {
  try {
    const response = await request(path, init);
    const body = await response.text();
    // 409 is how PostgREST reports a unique or foreign key violation.
    if (!response.ok) return fail(response.status === 409 ? "V2_STORE_CONFLICT" : "V2_STORE_FAILED");
    return { ok: true, value: body.trim() ? JSON.parse(body) : null };
  } catch {
    return fail("V2_STORE_FAILED");
  }
}

/**
 * Every row matching `filters`, or a refusal: a partial registry could turn an ambiguous name into a unique one.
 * The walk ends on an empty page, so a server row cap below PAGE cannot truncate it silently.
 */
export async function selectAll<T>(
  request: V2Request,
  table: string,
  filters: Record<string, string>,
  max = 10_000,
): Promise<V2Result<T[]>> {
  const rows: T[] = [];
  for (;;) {
    const query = new URLSearchParams({ ...filters, limit: String(PAGE), offset: String(rows.length) });
    const page = await send(request, `/rest/v1/${table}?${query}`);
    if (!page.ok) return page;
    if (!Array.isArray(page.value)) return fail("V2_STORE_FAILED");
    if (page.value.length === 0) return { ok: true, value: rows };
    rows.push(...(page.value as T[]));
    if (rows.length > max) return fail("V2_STORE_TOO_LARGE");
  }
}

/** Insert returning the written rows. `onDuplicate` decides what a row with the same `conflict` columns does. */
export async function insert<T>(
  request: V2Request,
  table: string,
  row: Record<string, unknown>,
  upsert?: { conflict: string; onDuplicate: "merge" | "ignore" },
): Promise<V2Result<T[]>> {
  const path = upsert ? `/rest/v1/${table}?on_conflict=${upsert.conflict}` : `/rest/v1/${table}`;
  const resolution = upsert ? `resolution=${upsert.onDuplicate}-duplicates,` : "";
  const sent = await send(request, path, {
    method: "POST",
    headers: { Prefer: `${resolution}return=representation` },
    body: JSON.stringify(row),
  });
  if (!sent.ok) return sent;
  return Array.isArray(sent.value) ? { ok: true, value: sent.value as T[] } : fail("V2_STORE_FAILED");
}

/** PATCH or DELETE of the rows matching `filters`, returning them. */
export async function change<T>(
  request: V2Request,
  method: "PATCH" | "DELETE",
  table: string,
  filters: Record<string, string>,
  patch?: Record<string, unknown>,
): Promise<V2Result<T[]>> {
  const sent = await send(request, `/rest/v1/${table}?${new URLSearchParams(filters)}`, {
    method,
    headers: { Prefer: "return=representation" },
    ...(patch ? { body: JSON.stringify(patch) } : {}),
  });
  if (!sent.ok) return sent;
  return Array.isArray(sent.value) ? { ok: true, value: sent.value as T[] } : fail("V2_STORE_FAILED");
}
