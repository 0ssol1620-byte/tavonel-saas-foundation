import type { DocumentLedger, PartitionStore } from "./library-partition";

/*
  W35-55: the manifest store of scan_sources / classify_sources (migration 20261221150400_v35_workflow_scan_manifests).

  A MANIFEST is one person's list of the ready sources under one root, built page by page ('building') and then sealed under a digest
  ('sealed'). Beside it the row holds the classifier's partition ledgers (library-partition.ts: ids, offsets, counts and reason codes,
  never document text). Rows are per person, expire, and every write is a one-statement compare-and-swap on a version, so two calls
  that race cannot lose each other's work: the loser is told 'conflict' and reads again.

  Two implementations of one port: the SQL one (production, PostgREST over the four security-definer functions) and a memory one with
  the same rules (tests of the tools). The migration test runs the SAME contract suite against the SQL one on PGlite.
*/

export type ManifestEntry = {
  /** document id */ d: string;
  /** version key at scan time */ vk: string;
  /** where it came from */ o: "upload" | "connector";
  /** connector provider */ p: "google_drive" | "dropbox" | "microsoft_graph" | null;
  /** media type */ m: string;
  /** bytes */ b: number;
  /** when it was added (ISO) */ a: string | null;
};
export type ManifestRow = {
  manifestId: string;
  state: "building" | "sealed";
  manifestDigest: string | null;
  entries: ManifestEntry[];
  notReady: Record<string, number>;
  scanAfter: string | null;
  scannedCount: number;
  entriesVersion: number;
  ledgers: DocumentLedger[];
  ledgerVersion: number;
  aux: ClassifyAux;
  expiresAt: number;
};
/** The classifier's bookkeeping beside the ledgers: codes and counts per document id, never text. */
export type ClassifyAux = { retry: Record<string, number>; held: Record<string, string> };
export const emptyAux = (): ClassifyAux => ({ retry: {}, held: {} });
export type ManifestPatch = { entries: ManifestEntry[]; notReady: Record<string, number>; scanAfter: string | null; scannedCount: number };
export type PutResult = { ok: true; version: number } | { ok: false; reason: "conflict" };

/** Every call names the workspace and the person (actorRef): a row of another person is never visible. Throws when the store cannot answer. */
export type ManifestPort = {
  /** expectedVersion 0 creates (the row must not exist); n > 0 advances a building row at exactly n. */
  put(workspaceKey: string, actor: string, manifestId: string, expectedVersion: number, patch: ManifestPatch, ttlSeconds: number): Promise<PutResult>;
  /** existing: this person already held a sealed manifest of that digest; the new building row was dropped and that one answers. */
  seal(workspaceKey: string, actor: string, manifestId: string, digest: string): Promise<{ ok: true; existing: boolean } | { ok: false; reason: "conflict" }>;
  readById(workspaceKey: string, actor: string, manifestId: string): Promise<ManifestRow | null>;
  readByDigest(workspaceKey: string, actor: string, digest: string): Promise<ManifestRow | null>;
  saveLedgers(workspaceKey: string, actor: string, manifestId: string, expectedVersion: number, ledgers: readonly DocumentLedger[], aux: ClassifyAux): Promise<PutResult>;
};

export const MANIFEST_MAX_ENTRIES = 256;
export const MANIFEST_BUILDING_PER_PERSON = 3;
export const MANIFEST_TTL_SECONDS = 24 * 3600;
export const MANIFEST_DIGEST = /^sha256:[0-9a-f]{64}$/;

/* ----------------------------------------------------------------- SQL / PostgREST */

export class ManifestRpcError extends Error {
  constructor(readonly fn: string, readonly status: number | null) { super(`WORKFLOW_MANIFEST_RPC_FAILED ${fn}`); }
}

const rowOf = (raw: unknown): ManifestRow | null => {
  if (raw === null || raw === undefined) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r !== "object" || typeof r.manifestId !== "string" || (r.state !== "building" && r.state !== "sealed") || !Array.isArray(r.entries) || !Array.isArray(r.ledgers)
    || typeof r.entriesVersion !== "number" || typeof r.ledgerVersion !== "number" || typeof r.expiresAt !== "number"
    || !r.notReady || typeof r.notReady !== "object" || !r.aux || typeof r.aux !== "object") throw new ManifestRpcError("foundation_workflow_manifest_read", null);
  return {
    manifestId: r.manifestId, state: r.state, manifestDigest: typeof r.manifestDigest === "string" ? r.manifestDigest : null,
    entries: r.entries as ManifestEntry[], notReady: r.notReady as Record<string, number>, scanAfter: typeof r.scanAfter === "string" ? r.scanAfter : null,
    scannedCount: Number(r.scannedCount ?? 0), entriesVersion: r.entriesVersion, ledgers: r.ledgers as DocumentLedger[], ledgerVersion: r.ledgerVersion,
    aux: { retry: { ...((r.aux as Partial<ClassifyAux>).retry ?? {}) }, held: { ...((r.aux as Partial<ClassifyAux>).held ?? {}) } }, expiresAt: r.expiresAt,
  };
};

/** `request` sends one HTTP request to the database's REST endpoint and returns the response, or null when it could not (supabaseAdminRequest). */
export function createSqlManifestPort(request: (path: string, init: RequestInit) => Promise<Response | null>): ManifestPort {
  async function call<T>(fn: string, args: Record<string, unknown>): Promise<T> {
    const response = await request(`/rest/v1/rpc/${fn}`, { method: "POST", body: JSON.stringify(args) });
    if (!response) throw new ManifestRpcError(fn, null);
    const text = await response.text().catch(() => "");
    let parsed: unknown = null;
    try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
    // The database's message may quote a row: only the function and the status leave.
    if (!response.ok) throw new ManifestRpcError(fn, response.status);
    return parsed as T;
  }
  const outcome = (fn: string, answer: unknown): PutResult => {
    const a = answer as { ok?: unknown; version?: unknown; reason?: unknown } | null;
    if (a?.ok === true && typeof a.version === "number") return { ok: true, version: a.version };
    if (a?.ok === false && a.reason === "conflict") return { ok: false, reason: "conflict" };
    throw new ManifestRpcError(fn, null);
  };
  return {
    async put(workspaceKey, actor, manifestId, expectedVersion, patch, ttlSeconds) {
      return outcome("foundation_workflow_manifest_put", await call("foundation_workflow_manifest_put", {
        p_workspace: workspaceKey, p_actor: actor, p_manifest: manifestId, p_expected: expectedVersion, p_entries: patch.entries, p_not_ready: patch.notReady,
        p_scan_after: patch.scanAfter, p_scanned: patch.scannedCount, p_ttl_seconds: ttlSeconds,
      }));
    },
    async seal(workspaceKey, actor, manifestId, digest) {
      const a = await call<{ ok?: unknown; existing?: unknown; reason?: unknown } | null>("foundation_workflow_manifest_seal", { p_workspace: workspaceKey, p_actor: actor, p_manifest: manifestId, p_digest: digest });
      if (a?.ok === true) return { ok: true, existing: a.existing === true };
      if (a?.ok === false && a.reason === "conflict") return { ok: false, reason: "conflict" };
      throw new ManifestRpcError("foundation_workflow_manifest_seal", null);
    },
    async readById(workspaceKey, actor, manifestId) {
      return rowOf(await call("foundation_workflow_manifest_read", { p_workspace: workspaceKey, p_actor: actor, p_manifest: manifestId, p_digest: null }));
    },
    async readByDigest(workspaceKey, actor, digest) {
      return rowOf(await call("foundation_workflow_manifest_read", { p_workspace: workspaceKey, p_actor: actor, p_manifest: null, p_digest: digest }));
    },
    async saveLedgers(workspaceKey, actor, manifestId, expectedVersion, ledgers, aux) {
      return outcome("foundation_workflow_ledgers_save", await call("foundation_workflow_ledgers_save", {
        p_workspace: workspaceKey, p_actor: actor, p_manifest: manifestId, p_expected: expectedVersion, p_ledgers: ledgers, p_aux: aux,
      }));
    },
  };
}

/* ------------------------------------------------------------------------ memory */

/** Same rules as the SQL functions, in one process: for tests of the tools. Not a production store (nothing is shared between instances). */
export function createMemoryManifestPort(now: () => number = Date.now): ManifestPort & { rows: Map<string, ManifestRow & { workspaceKey: string; actor: string; createdAt: number }> } {
  type Stored = ManifestRow & { workspaceKey: string; actor: string; createdAt: number };
  const rows = new Map<string, Stored>();
  const key = (ws: string, actor: string, id: string) => `${ws}\n${actor}\n${id}`;
  const live = (row: Stored | undefined): Stored | null => (row && row.expiresAt > now() ? row : null);
  const copy = (row: Stored): ManifestRow => structuredClone({ manifestId: row.manifestId, state: row.state, manifestDigest: row.manifestDigest, entries: row.entries, notReady: row.notReady, scanAfter: row.scanAfter,
    scannedCount: row.scannedCount, entriesVersion: row.entriesVersion, ledgers: row.ledgers, ledgerVersion: row.ledgerVersion, aux: row.aux, expiresAt: row.expiresAt });
  return {
    rows,
    async put(workspaceKey, actor, manifestId, expectedVersion, patch, ttlSeconds) {
      if (patch.entries.length > MANIFEST_MAX_ENTRIES) throw new Error("WORKFLOW_MANIFEST_ENTRIES_LIMIT");
      const at = key(workspaceKey, actor, manifestId);
      if (expectedVersion === 0) {
        for (const [k, row] of rows) if (row.workspaceKey === workspaceKey && row.actor === actor && row.expiresAt <= now()) rows.delete(k);
        if (rows.has(at)) return { ok: false, reason: "conflict" };
        const building = [...rows.values()].filter((row) => row.workspaceKey === workspaceKey && row.actor === actor && row.state === "building")
          .sort((a, b) => b.createdAt - a.createdAt || (a.manifestId < b.manifestId ? -1 : 1));
        for (const old of building.slice(MANIFEST_BUILDING_PER_PERSON - 1)) rows.delete(key(workspaceKey, actor, old.manifestId));
        rows.set(at, { workspaceKey, actor, createdAt: now(), manifestId, state: "building", manifestDigest: null, entries: structuredClone(patch.entries), notReady: { ...patch.notReady },
          scanAfter: patch.scanAfter, scannedCount: patch.scannedCount, entriesVersion: 1, ledgers: [], ledgerVersion: 0, aux: { retry: {}, held: {} }, expiresAt: now() + ttlSeconds * 1000 });
        return { ok: true, version: 1 };
      }
      const row = live(rows.get(at));
      if (!row || row.entriesVersion !== expectedVersion || row.state !== "building") return { ok: false, reason: "conflict" };
      Object.assign(row, { entries: structuredClone(patch.entries), notReady: { ...patch.notReady }, scanAfter: patch.scanAfter, scannedCount: patch.scannedCount, entriesVersion: row.entriesVersion + 1 });
      return { ok: true, version: row.entriesVersion };
    },
    async seal(workspaceKey, actor, manifestId, digest) {
      const same = [...rows.values()].find((row) => row.workspaceKey === workspaceKey && row.actor === actor && row.manifestDigest === digest);
      if (same && live(same)) {
        if (rows.get(key(workspaceKey, actor, manifestId))?.state === "building") rows.delete(key(workspaceKey, actor, manifestId));
        return { ok: true, existing: true };
      }
      if (same) rows.delete(key(workspaceKey, actor, same.manifestId));
      const row = live(rows.get(key(workspaceKey, actor, manifestId)));
      if (!row || row.state !== "building") return { ok: false, reason: "conflict" };
      row.state = "sealed";
      row.manifestDigest = digest;
      return { ok: true, existing: false };
    },
    async readById(workspaceKey, actor, manifestId) {
      const row = live(rows.get(key(workspaceKey, actor, manifestId)));
      return row ? copy(row) : null;
    },
    async readByDigest(workspaceKey, actor, digest) {
      const row = [...rows.values()].find((r) => r.workspaceKey === workspaceKey && r.actor === actor && r.manifestDigest === digest && live(r));
      return row ? copy(row) : null;
    },
    async saveLedgers(workspaceKey, actor, manifestId, expectedVersion, ledgers, aux) {
      const row = live(rows.get(key(workspaceKey, actor, manifestId)));
      if (!row || row.state !== "sealed" || row.ledgerVersion !== expectedVersion) return { ok: false, reason: "conflict" };
      row.ledgers = structuredClone([...ledgers]);
      row.aux = structuredClone(aux);
      row.ledgerVersion += 1;
      return { ok: true, version: row.ledgerVersion };
    },
  };
}

/* ------------------------------------------------------------ PartitionStore adapter */

/**
 * library-partition.ts's PartitionStore over ONE manifest's ledgers. The classifier's "workspaceKey" argument is an opaque scope there:
 * here the scope is the manifest, so the interface of #271 is not changed and nothing grows without bound across a workspace. A ledger
 * is therefore reused only inside the manifest it was made for (the same text in another manifest is classified again: the rules are cheap).
 * `aux` (the classifier's own bookkeeping) rides along: it is the caller's, written with the ledgers in the same compare-and-swap.
 */
export function manifestLedgerStore(port: ManifestPort, workspaceKey: string, actor: string, manifestId: string, aux: { current: ClassifyAux }): PartitionStore {
  return {
    async load() {
      const row = await port.readById(workspaceKey, actor, manifestId);
      return row ? { ledgers: row.ledgers, version: String(row.ledgerVersion) } : null;
    },
    async save(_scope, ledgers, expectedVersion) {
      const expected = expectedVersion === null ? 0 : Number(expectedVersion);
      if (!Number.isSafeInteger(expected) || expected < 0) return { ok: false, reason: "version_conflict" };
      const saved = await port.saveLedgers(workspaceKey, actor, manifestId, expected, ledgers, aux.current);
      return saved.ok ? { ok: true, version: String(saved.version) } : { ok: false, reason: "version_conflict" };
    },
  };
}
