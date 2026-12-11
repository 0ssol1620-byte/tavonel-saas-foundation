import type { CollectionOcrInput } from "./collection-compiler";
import { candidateChoices, type CandidateChoices, type PreReadFeatures } from "./router-candidate-policies";
import { classifyPages, EVIDENCE_TABLE, tableSha256, type EvidenceTable } from "./router-shadow-trace";
import { readSupabaseAdminConfig, supabaseAdminRequest } from "./supabase-admin";

/*
  Store half of the router shadow (ADR-012 section 5, WO-RTR-2). Zero authority: what it computes is
  never read by the compile, and a write that fails is logged with a reason code and nothing else.

  TAVONEL_ROUTER_SHADOW_ENABLED=true and TAVONEL_ROUTER_SHADOW_COHORT=<workspace key>[,<key>...].
  Anything else is off, and off means no computation and no store call -- not a degraded trace.
  A cohort that is unset, empty, malformed or holds `*` (or any non-key) is off for every workspace.

  Rows go to foundation_router_shadow_traces through record_router_shadow_traces (migrations
  20261124000200, 20261130011000 and 20261130011100). They carry ids, digests, the page class and the evidence row:
  no text, no bbox, no region content. The key is computed by the database from (run, document
  version, page, table digest), so a redelivered compile writes nothing twice. INTERNAL ONLY: no
  public DTO, route or client bundle imports this module (router-shadow-hook.test.ts checks it).

  Trace v2 (WO-RTR-GAPS-1, the four ROUTER-AUDIT-1 gaps):
  1. Operational failures are traced apart from semantic ones, including a reader that never
     answered (OCR_READ_TIMEOUT) and a stored result that could not be fetched (OCR_RESULT_UNREADABLE).
  2. A page with no region is EMPTY_PAGE: in a durable OCR result every page was read (the CDR
     worker refuses an incomplete set, OCR_PAGES_INCOMPLETE, and the worker raises on a page it
     cannot render), so a failed read is never a page row; it is a document row. Whether an empty
     page is blank or holds text the reader missed is NOT measured here.
  3. Pre-read features (`pre_*`: known before any reader runs, the same for every reader) are
     separate columns from post-read ones (page class, conflicts, reasons: the incumbent's output).
  4. Each row names the candidate route its evidence row supports, and the run's outcome
     (`run_*`), which is never attributed to a page route.

  Candidate policies (WO-RTR-FND-2, migration 20261130011100): each row also carries the pre-read features
  known without reading the document (`pre_features`) and the route EACH candidate policy would choose from
  them alone (`candidate_policies`; lib/router-candidate-policies.ts). Nothing is executed: a choice is a
  recorded string, and the incumbent's output is never an input to a policy. Cost and the outcome stay the
  after-the-fact fields above (operational and semantic apart); no cost is estimated by hand.
*/

type Env = Readonly<Record<string, string | undefined>>;

const COHORT_KEY = /^pilot-[A-Za-z0-9]{1,16}$/;
const COMPILE_JOB = /^cjob-[a-f0-9]{32}$/;
const INVOCATION = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** One RPC call's row bound; the database refuses above it too. A compile above it is skipped and says so. */
export const ROUTER_SHADOW_MAX_ROWS = 20_000;
// ponytail: the write starts once the compile has its answer, so the answer waits at most this long for it (cohort only); Core never waits on it.
const STORE_TIMEOUT_MS = 2_000;

/** Why a document has no page rows. The first three are ours (operational); the last two are the reader's (semantic). */
export type RouterShadowFailure =
  | "OCR_BINDING_INVALID" // read, but the body could not be bound
  | "OCR_RESULT_UNREADABLE" // the stored result could not be fetched
  | "OCR_READ_TIMEOUT" // the reader never answered inside the compile job's bound (READING_DID_NOT_FINISH)
  | "OCR_REGIONS_REQUIRED" // a v1 read without regions
  | "OCR_REVIEW_RECEIPT"; // the reader ran and its answer did not hold, or the source is the problem (CDR ocr.ts: only `semantic` codes write a receipt)

const OPERATIONAL_FAILURES: ReadonlySet<RouterShadowFailure> = new Set(["OCR_BINDING_INVALID", "OCR_RESULT_UNREADABLE", "OCR_READ_TIMEOUT"]);

/**
 * `sourceBytes`: the sanitized source's stored size from the listing, a pre-read feature; null when the listing has none.
 * `features`: the other pre-read features known without reading the document (router-candidate-policies.ts); absent or
 * null when none is measured. The candidate policies decide from these alone.
 */
type RouterShadowDocumentBase = { documentId: string; versionKey: string; sourceBytes: number | null; features?: PreReadFeatures | null };
export type RouterShadowDocument =
  | (RouterShadowDocumentBase & { failure: RouterShadowFailure })
  | (RouterShadowDocumentBase & { input: CollectionOcrInput });

/**
 * The run's outcome, recorded on every row of the run and never attributed to a page route.
 * operational: a component failed (timeout, unavailable, unreadable, threw). semantic: a reader or Core answered and
 * refused. unattributed: the compile stopped at a gate that is not reading (authority, version, budget, size, not ready).
 */
export type RouterShadowRunOutcome =
  | { outcome_class: "ok"; reason_code: null }
  | { outcome_class: "operational"; reason_code: "CORE_TIMEOUT" | "CORE_FAILED" | "INPUT_UNREADABLE" | "COMPILE_THREW" }
  | { outcome_class: "semantic"; reason_code: "CORE_REJECTED" | "INPUT_REFUSED" }
  | { outcome_class: "unattributed"; reason_code: "COMPILE_STOPPED" };

/** Pure. `undefined` is a compile that threw. Unknown codes are COMPILE_STOPPED: never guessed into a reader or Core outcome. */
export function routerShadowRunOutcome(result: { ok: boolean; code?: string } | undefined): RouterShadowRunOutcome {
  if (!result) return { outcome_class: "operational", reason_code: "COMPILE_THREW" };
  if (result.ok) return { outcome_class: "ok", reason_code: null };
  const code = result.code ?? "";
  if (code === "CORE_V2_REJECTED") return { outcome_class: "semantic", reason_code: "CORE_REJECTED" };
  if (code === "OCR_REGIONS_REQUIRED" || code === "OCR_V3_READER_REQUIRED") return { outcome_class: "semantic", reason_code: "INPUT_REFUSED" };
  if (code === "CORE_V2_TIMEOUT") return { outcome_class: "operational", reason_code: "CORE_TIMEOUT" };
  if (code === "CORE_V2_UNAVAILABLE" || code === "CORE_V2_RECEIPT_INVALID" || code === "CORE_V2_PROJECTION_INVALID" || /^CORE_V2_HTTP_\d{3}$/.test(code)) {
    return { outcome_class: "operational", reason_code: "CORE_FAILED" };
  }
  if (code === "OCR_BINDING_INVALID" || code === "OCR_RESULT_UNREADABLE") return { outcome_class: "operational", reason_code: "INPUT_UNREADABLE" };
  return { outcome_class: "unattributed", reason_code: "COMPILE_STOPPED" };
}

export type RouterShadowRun = { kind: "compile_job" | "invocation"; ref: string };

export type RouterShadowRow = {
  run_kind: RouterShadowRun["kind"];
  run_ref: string;
  document_id: string;
  version_key: string;
  page_index0: number | null;
  input_sha256: string | null;
  ocr_schema_version: string | null;
  reader_revision: string | null;
  reader_binding_sha256: string | null;
  page_class: string | null;
  incumbent_route: string | null;
  evidence_row_id: string | null;
  candidate_route: string | null;
  table_version: number;
  table_sha256: string;
  agrees_with_incumbent: boolean | null;
  cost_usd: number | null;
  cost_reason: string | null;
  outcome_class: "ok" | "operational" | "semantic";
  reason_code: string | null;
  recognition_conflict_count: number | null;
  pre_page_count: number | null;
  pre_source_bytes: number | null;
  run_outcome_class: RouterShadowRunOutcome["outcome_class"];
  run_reason_code: RouterShadowRunOutcome["reason_code"];
  /** Migration 20261130011100. Pre-read only; null when none is measured. */
  pre_features: PreReadFeatures | null;
  /** policy id -> the route that policy would choose (or "abstain"); recorded, never executed. */
  candidate_policies: CandidateChoices;
};

function log(level: "info" | "error", line: Record<string, string | number>) {
  try {
    console[level](JSON.stringify(line));
  } catch { /* telemetry never breaks a compile */ }
}

/** True only for an exact `true` flag and a cohort of well-formed workspace keys that names this one. */
export function routerShadowEnabled(workspaceKey: string, env: Env = process.env): boolean {
  if (env.TAVONEL_ROUTER_SHADOW_ENABLED !== "true") return false;
  const keys = (env.TAVONEL_ROUTER_SHADOW_COHORT ?? "").split(",").map((key) => key.trim());
  if (!keys.every((key) => COHORT_KEY.test(key))) {
    log("error", { event: "router_shadow_misconfigured", code: "ROUTER_SHADOW_COHORT_INVALID" });
    return false;
  }
  return keys.includes(workspaceKey);
}

/** The compile job when the caller is the durable worker, else this invocation. Anything else is no run. */
export function routerShadowRun(compileJobId: string | null, invocationId: string): RouterShadowRun | null {
  if (compileJobId !== null) return COMPILE_JOB.test(compileJobId) ? { kind: "compile_job", ref: compileJobId } : null;
  return INVOCATION.test(invocationId) ? { kind: "invocation", ref: invocationId } : null;
}

/**
 * Pure. One row per page of a verified document, one document-level row for a document that never got
 * that far. null when the compile has more than ROUTER_SHADOW_MAX_ROWS rows: counted before any is built.
 */
export function buildRouterShadowRows(run: RouterShadowRun, documents: readonly RouterShadowDocument[],
  outcome: RouterShadowRunOutcome, table: EvidenceTable = EVIDENCE_TABLE): RouterShadowRow[] | null {
  const total = documents.reduce((sum, document) => sum + ("failure" in document ? 1 : document.input.pageCount), 0);
  if (!(total <= ROUTER_SHADOW_MAX_ROWS)) return null;
  const rows: RouterShadowRow[] = [];
  const tableFields = { table_version: table.tableVersion, table_sha256: tableSha256(table),
    run_outcome_class: outcome.outcome_class, run_reason_code: outcome.reason_code };
  for (const document of documents) {
    const sourceBytes = Number.isSafeInteger(document.sourceBytes) && document.sourceBytes! >= 0 ? document.sourceBytes : null;
    const features = document.features ?? null;
    const base = { run_kind: run.kind, run_ref: run.ref, document_id: document.documentId.toLowerCase(),
      version_key: document.versionKey.toLowerCase(), pre_source_bytes: sourceBytes, pre_features: features,
      candidate_policies: candidateChoices(features) };
    const empty = { page_index0: null, input_sha256: null, ocr_schema_version: null, reader_revision: null,
      reader_binding_sha256: null, page_class: null, incumbent_route: null, evidence_row_id: null, candidate_route: null,
      agrees_with_incumbent: null, cost_usd: null, cost_reason: null, recognition_conflict_count: null, pre_page_count: null };
    if ("failure" in document) {
      rows.push({ ...base, ...empty, ...tableFields,
        outcome_class: OPERATIONAL_FAILURES.has(document.failure) ? "operational" : "semantic", reason_code: document.failure });
      continue;
    }
    const { input } = document;
    const regions = input.regions ?? [];
    const classified = classifyPages(input.pageCount, regions, table);
    if (!classified.ok) {
      rows.push({ ...base, ...empty, ...tableFields, outcome_class: "operational", reason_code: "ROUTER_SHADOW_REGION_INVALID" });
      continue;
    }
    const conflicts = new Map<number, number>();
    for (const region of regions) {
      if (region.recognitionConflict !== undefined) conflicts.set(region.pageIndex0, (conflicts.get(region.pageIndex0) ?? 0) + 1);
    }
    for (const page of classified.pages) {
      const conflictCount = conflicts.get(page.pageIndex0) ?? 0;
      const reason = page.pageClass === "unclassifiable" ? "UNCLASSIFIABLE_PAGE"
        : page.pageClass === "no_text" ? "EMPTY_PAGE"
          : conflictCount > 0 ? "RECOGNITION_CONFLICT" : null;
      rows.push({ ...base, page_index0: page.pageIndex0, input_sha256: input.inputSha256.toLowerCase(),
        ocr_schema_version: input.ocrSchemaVersion ?? null, reader_revision: input.readerRevision ?? null,
        reader_binding_sha256: input.readerBindingSha256 ?? null, page_class: page.pageClass,
        incumbent_route: page.incumbentRoute, evidence_row_id: page.evidenceRowId, candidate_route: page.evidenceRoute, ...tableFields,
        agrees_with_incumbent: page.agreesWithIncumbent, cost_usd: page.costUsd, cost_reason: page.costReason,
        outcome_class: reason === null ? "ok" : "semantic", reason_code: reason, recognition_conflict_count: conflictCount,
        pre_page_count: input.pageCount });
    }
  }
  return rows;
}

/**
 * Records this compile's trace. Never throws and never rejects: every failure is a logged reason code.
 * `trace` is a thunk so a workspace outside the cohort pays for nothing. A compile that stopped before it
 * knew any document's reading has no row and makes no store call.
 */
export async function recordRouterShadowTrace(workspaceKey: string, run: RouterShadowRun | null,
  trace: () => { documents: readonly RouterShadowDocument[]; outcome: RouterShadowRunOutcome }, env: Env = process.env): Promise<void> {
  try {
    if (!routerShadowEnabled(workspaceKey, env)) return;
    // Yield first, so the rows are built while the compile awaits its own I/O, not before it goes on.
    await Promise.resolve();
    const fail = (code: string, pages = 0) => log("error", { event: "router_shadow_failed", code, pages });
    if (!run) return fail("ROUTER_SHADOW_RUN_INVALID");
    const config = readSupabaseAdminConfig(env);
    if (!config) return fail("ROUTER_SHADOW_STORE_NOT_CONFIGURED");
    const { documents, outcome } = trace();
    if (documents.length === 0) return;
    const rows = buildRouterShadowRows(run, documents, outcome);
    if (!rows) return fail("ROUTER_SHADOW_SKIPPED_BUDGET");
    let response: Response;
    try {
      response = await supabaseAdminRequest(config, "/rest/v1/rpc/record_router_shadow_traces", {
        method: "POST", body: JSON.stringify({ p_workspace_key: workspaceKey, p_rows: rows }),
        signal: AbortSignal.timeout(STORE_TIMEOUT_MS),
      });
    } catch {
      return fail("ROUTER_SHADOW_STORE_UNREACHABLE", rows.length);
    }
    if (!response.ok) {
      const body = await response.json().catch(() => null) as { code?: unknown } | null;
      return fail(body?.code === "PGRST202" || body?.code === "42883" ? "ROUTER_SHADOW_MIGRATION_ABSENT"
        : body?.code === "23514" || body?.code === "22023" ? "ROUTER_SHADOW_REQUEST_INVALID" : "ROUTER_SHADOW_STORE_FAILED",
      rows.length);
    }
    const inserted = await response.json().catch(() => null);
    if (!Number.isInteger(inserted) || (inserted as number) < 0 || (inserted as number) > rows.length) {
      return fail("ROUTER_SHADOW_RESPONSE_INVALID", rows.length);
    }
    // Counts only: no workspace, document, class or digest leaves through the log.
    log("info", { event: "router_shadow_recorded", pages: rows.length, inserted: inserted as number });
  } catch {
    log("error", { event: "router_shadow_failed", code: "ROUTER_SHADOW_COMPUTE_FAILED", pages: 0 });
  }
}
