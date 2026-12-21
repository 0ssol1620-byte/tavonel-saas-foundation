import { randomBytes } from "node:crypto";
import { CORPUS_MAX_DOCUMENTS } from "./compile-limits";
import { shortHandle } from "./document-names";
import { sealClaims, unsealClaims } from "./sealed-claims";
import { checkConnectorSourceAccessForViewer } from "./connector-source-access";
import { envelope, requestDigest, type WorkflowEnvelope, type WorkflowPrincipal } from "./workflow-mcp";
import { actorRef } from "./workflow-mcp-audit";
import { MANIFEST_TTL_SECONDS, type ManifestEntry, type ManifestPort, type ManifestRow } from "./workflow-mcp-manifest";
import { openRootGrant } from "./workflow-mcp-root-grant";
import type { SourceCatalog, SourceLister, SourceMeta } from "./workflow-mcp-sources";
import { openPlan, type PlanClaims } from "./workflow-mcp-store";
import type { SourceReadinessPort, SourceTextPort } from "./source-text-read";
import type { WorkflowJobPort } from "./workflow-mcp-jobs";
import type { PolicyEpochReader } from "./workspace-policy-epoch";

/*
  W35-55: scan_sources. The agent names a root GRANT a person gave it (never a path); the server lists the sources the WORKSPACE holds,
  keeps the ones THIS person may read, asks which of those are ready, and seals the ready ones into a manifest the agent names in
  classify_sources. It reads no source content, writes nothing in the library and answers only ids, handles, sizes, counts and codes.

  A source this person may not read is not listed and not counted (it does not exist for them); a failure to find out (the access check
  or the readiness listing did not answer) fails the call, so a manifest never silently shrinks.
*/

export const SCAN_PAGE_SIZE = 50;
export const MANIFEST_MAX_READY = CORPUS_MAX_DOCUMENTS;
const CURSOR_PURPOSE = "workflow-scan-cursor";
const CURSOR_PREFIX = "wfscur_";
const CURSOR_TTL_SECONDS = 3600;
const MAX_ACCESS_CALLS = 120;

export type SourceAccessPort = {
  /** The ids among `documentIds` this person may read. Not readable is left out; not knowing is `ok: false` (never "not readable"). */
  readable(principal: Pick<WorkflowPrincipal, "workspaceKey" | "userId">, documentIds: readonly string[]): Promise<{ ok: true; readable: Set<string> } | { ok: false }>;
};

/**
 * Production access port: the set check every other path uses (checkConnectorSourceAccessForViewer: member scope first, then the
 * connector ACL), narrowed to single documents by halving only where the set is refused. A page where every source is readable costs
 * one call. An answer that is neither "allowed" nor "denied" is `ok: false`.
 */
export function createViewerAccessPort(check: typeof checkConnectorSourceAccessForViewer = checkConnectorSourceAccessForViewer): SourceAccessPort {
  return {
    async readable(principal, documentIds) {
      const readable = new Set<string>();
      let calls = 0;
      async function narrow(ids: readonly string[]): Promise<boolean> {
        if (ids.length === 0) return true;
        if (++calls > MAX_ACCESS_CALLS) return false;
        let verdict: Awaited<ReturnType<typeof check>>;
        try { verdict = await check(principal.workspaceKey, [...ids], principal.userId); } catch { return false; }
        if (verdict.ok) { for (const id of ids) readable.add(id); return true; }
        if (verdict.code !== "CONNECTOR_SOURCE_ACCESS_DENIED") return false;
        if (ids.length === 1) return true;
        const middle = Math.floor(ids.length / 2);
        return await narrow(ids.slice(0, middle)) && await narrow(ids.slice(middle));
      }
      return await narrow(documentIds) ? { ok: true, readable } : { ok: false };
    },
  };
}

export type WorkflowSourcesDeps = {
  catalog: Pick<SourceCatalog, "describe">;
  lister: SourceLister;
  readiness: SourceReadinessPort;
  access: SourceAccessPort;
  manifests: ManifestPort;
  texts: SourceTextPort;
  /** The WORKSPACE policy epoch (the root grant is bound to it). */
  policyEpoch: PolicyEpochReader;
  limits?: Partial<{ scanPageSize: number; manifestTtlSeconds: number }> & {
    /** Overrides of CLASSIFY_LIMITS (tests; production passes none). The classifier itself is not a parameter. */
    classify?: Partial<{ docsPerCall: number; batchMaxChars: number; timeBudgetMs: number; heldRetryMax: number; maxOcrBytes: number }>;
  };
};

/** What the two handlers get from workflow-mcp-tools.ts (type-only import there, so there is no runtime cycle). */
export type SourcesRun = {
  key: Buffer;
  now: () => number;
  jobs: Pick<WorkflowJobPort, "checkSources">;
  sources: WorkflowSourcesDeps;
  /** The tool's idempotency wrapper: same principal + operation + key replays an accepted answer. */
  once: (operation: string, input: Record<string, unknown>, effect: () => Promise<WorkflowEnvelope>) => Promise<WorkflowEnvelope>;
};

export const refused = (epoch: number, code: string, data?: Record<string, unknown>): WorkflowEnvelope => envelope(epoch, { state: "refused", code, ...(data ? { data } : {}) });
export const unavailable = (epoch: number, code: string): WorkflowEnvelope => envelope(epoch, { state: "unavailable", code, retryable: true });

/** The plan a caller names: their own, this workspace's, not expired. Another person's reads exactly like an invalid one. */
export function ownPlan(run: SourcesRun, principal: WorkflowPrincipal, planId: string): { ok: true; claims: PlanClaims } | { ok: false; code: "PLAN_INVALID" | "PLAN_EXPIRED" } {
  const opened = openPlan(planId, run.key, run.now());
  if (!opened.ok) return opened;
  return opened.claims.w === principal.workspaceKey && opened.claims.u === principal.userId ? opened : { ok: false, code: "PLAN_INVALID" };
}

const entryView = (entry: ManifestEntry) => ({
  document_id: entry.d, handle: shortHandle(entry.d), origin: entry.o, provider: entry.p, mime_type: entry.m, bytes: entry.b, added_at: entry.a, readiness: "ready",
});
const toEntry = (source: SourceMeta, versionKey: string): ManifestEntry => ({ d: source.id, vk: versionKey, o: source.origin, p: source.provider, m: source.mimeType, b: source.bytes, a: source.addedAt });
const byDocument = (a: ManifestEntry, b: ManifestEntry) => (a.d < b.d ? -1 : a.d > b.d ? 1 : 0);

export const manifestDigestOf = (workspaceKey: string, entries: readonly ManifestEntry[]): string =>
  requestDigest({ v: 1, w: workspaceKey, e: [...entries].sort(byDocument).map((entry) => [entry.d, entry.vk]) });

function sealScanCursor(run: SourcesRun, principal: WorkflowPrincipal, grantRef: string, manifestId: string): string {
  return `${CURSOR_PREFIX}${sealClaims(CURSOR_PURPOSE, { v: 1, w: principal.workspaceKey, u: principal.userId, g: grantRef, m: manifestId, exp: Math.floor(run.now() / 1000) + CURSOR_TTL_SECONDS }, run.key)}`;
}
/** The manifest id a cursor resumes, or null when it is not this caller's, this grant's or is stale. */
function openScanCursor(run: SourcesRun, principal: WorkflowPrincipal, grantRef: string, cursor: string): string | null {
  const c = unsealClaims(CURSOR_PURPOSE, cursor.slice(CURSOR_PREFIX.length), run.key);
  if (!c || c.v !== 1 || c.w !== principal.workspaceKey || c.u !== principal.userId || c.g !== grantRef || typeof c.m !== "string" || typeof c.exp !== "number" || c.exp * 1000 <= run.now()) return null;
  return c.m;
}

function completeView(row: Pick<ManifestRow, "entries" | "notReady" | "manifestDigest" | "expiresAt">, page: readonly ManifestEntry[]) {
  const notReadyTotal = Object.values(row.notReady).reduce((sum, n) => sum + n, 0);
  return {
    scan_state: "complete", manifest_digest: row.manifestDigest,
    totals: {
      ready: row.entries.length, not_ready: notReadyTotal, bytes: row.entries.reduce((sum, e) => sum + e.b, 0),
      by_origin: { upload: row.entries.filter((e) => e.o === "upload").length, connector: row.entries.filter((e) => e.o === "connector").length },
    },
    not_ready_counts: { ...row.notReady }, entries: page.map(entryView), expires_at: new Date(row.expiresAt).toISOString(),
    limits: { max_manifest_documents: MANIFEST_MAX_READY, max_documents_per_plan: 12 },
    next_step: "Call classify_sources with this manifest_digest, or pick up to 12 document ids and call plan_knowledge_setup.",
  };
}

export async function scanSources(run: SourcesRun, principal: WorkflowPrincipal, input: Record<string, unknown>): Promise<WorkflowEnvelope> {
  const epoch = principal.authorizationRevision;
  const { sources: deps } = run;
  return run.once("scan_sources", input, async () => {
    // 1. The root grant: this person's, this workspace's, unexpired, at the workspace's current epoch.
    const grant = await openRootGrant({ grantId: input.root_grant_id as string, key: run.key, now: run.now(), workspaceKey: principal.workspaceKey, userId: principal.userId, policyEpoch: deps.policyEpoch });
    if (!grant.ok) return grant.code === "AUTHORITY_UNAVAILABLE" ? unavailable(epoch, grant.code) : refused(epoch, grant.code);
    const actor = actorRef(principal.userId);
    const ws = principal.workspaceKey;
    const pageSize = deps.limits?.scanPageSize ?? SCAN_PAGE_SIZE;
    const ttl = deps.limits?.manifestTtlSeconds ?? MANIFEST_TTL_SECONDS;

    // 2. A plan narrows the scan to its own sources (one page, no listing of the whole library).
    let planIds: string[] | null = null;
    if (typeof input.plan_id === "string") {
      const plan = ownPlan(run, principal, input.plan_id);
      if (!plan.ok) return refused(epoch, plan.code);
      planIds = [...plan.claims.d];
    }

    // 3. The manifest this call extends: the cursor's, or a new one.
    let row: ManifestRow;
    let manifestId: string;
    if (typeof input.cursor === "string") {
      const opened = openScanCursor(run, principal, grant.ref, input.cursor);
      const found = opened ? await deps.manifests.readById(ws, actor, opened) : null;
      if (!opened || !found) return refused(epoch, "CURSOR_INVALID");
      manifestId = opened;
      // A cursor of a scan that already finished answers the finished scan.
      if (found.state === "sealed") return envelope(epoch, { state: "accepted", code: "SCAN_COMPLETE", data: completeView(found, []) });
      row = found;
    } else {
      manifestId = randomBytes(18).toString("base64url");
      const created = await deps.manifests.put(ws, actor, manifestId, 0, { entries: [], notReady: {}, scanAfter: null, scannedCount: 0 }, ttl);
      if (!created.ok) return unavailable(epoch, "SCAN_CONFLICT");
      row = { manifestId, state: "building", manifestDigest: null, entries: [], notReady: {}, scanAfter: null, scannedCount: 0, entriesVersion: created.version, ledgers: [], ledgerVersion: 0, aux: { retry: {}, held: {} }, expiresAt: run.now() + ttl * 1000 };
    }

    // 4. One page of candidates (the workspace's own list; which of them this person may read comes next).
    let page: SourceMeta[];
    let more: boolean;
    if (planIds) {
      const described = await deps.catalog.describe(ws, planIds);
      if (!described.ok) return unavailable(epoch, described.code);
      page = described.sources;
      more = false;
    } else {
      const listed = await deps.lister.list(ws, row.scanAfter, pageSize);
      if (!listed.ok) return unavailable(epoch, listed.code);
      page = listed.sources;
      more = listed.more;
    }

    // 5. Only what this person may read; "could not find out" fails the call.
    const access = await deps.access.readable(principal, page.map((source) => source.id));
    if (!access.ok) return unavailable(epoch, "WORKFLOW_SOURCE_CHECK_FAILED");
    const visible = page.filter((source) => access.readable.has(source.id));

    // 6. Which of those are ready (one bucket listing, names only).
    const readiness = visible.length > 0 ? await deps.readiness.check(ws, visible.map((source) => source.id)) : { ok: true as const, verdicts: new Map() };
    if (!readiness.ok) return unavailable(epoch, "SOURCE_READINESS_UNAVAILABLE");
    const added: ManifestEntry[] = [];
    const notReady = { ...row.notReady };
    for (const source of visible) {
      const verdict = readiness.verdicts.get(source.id);
      if (verdict?.ready === true) added.push(toEntry(source, verdict.versionKey));
      else {
        const reason = verdict && verdict.ready === false ? verdict.reason : "OCR_NOT_READY";
        notReady[reason] = (notReady[reason] ?? 0) + 1;
      }
    }
    const merged = new Map(row.entries.map((entry) => [entry.d, entry]));
    for (const entry of added) merged.set(entry.d, entry);
    const entries = [...merged.values()].sort(byDocument);
    // No silent cut: past the bound the scan stops and says so.
    if (entries.length > MANIFEST_MAX_READY) return refused(epoch, "ROOT_TOO_LARGE", { eligible_count_at_least: entries.length, max: MANIFEST_MAX_READY });

    const scanAfter = page.length > 0 ? page[page.length - 1]!.id : row.scanAfter;
    const patch = { entries, notReady, scanAfter: more ? scanAfter : null, scannedCount: row.scannedCount + visible.length };
    const saved = await deps.manifests.put(ws, actor, manifestId, row.entriesVersion, patch, ttl);
    if (!saved.ok) return unavailable(epoch, "SCAN_CONFLICT");

    if (more) {
      return envelope(epoch, {
        state: "ok", code: "SCAN_PARTIAL",
        data: {
          scan_state: "partial", page: { count: visible.length, ready: added.length, next_cursor: sealScanCursor(run, principal, grant.ref, manifestId) }, ready_so_far: entries.length,
          entries: added.map(entryView), next_poll_after_seconds: 1,
          next_step: "Call scan_sources again with this next_cursor and a NEW idempotency_key.",
        },
      });
    }

    // 7. The last page: seal, or say why there is nothing to seal.
    if (entries.length === 0) return refused(epoch, "NO_READY_SOURCES", { not_ready_counts: notReady, scanned: patch.scannedCount });
    const digest = manifestDigestOf(ws, entries);
    const sealed = await deps.manifests.seal(ws, actor, manifestId, digest);
    if (!sealed.ok) return unavailable(epoch, "SCAN_CONFLICT");
    return envelope(epoch, {
      state: "accepted", code: "SCAN_COMPLETE",
      data: completeView({ entries, notReady, manifestDigest: digest, expiresAt: run.now() + ttl * 1000 }, added),
    });
  });
}
