import { isTerminalCompileState, type CompileState } from "./compile-job-store";

/*
  W-E2E-11. A person re-runs the compile of a source they already have, or recovers one whose compile
  failed, from the Sources board. Nothing here is a job system of its own: the act is one new
  compile job, through the same enqueue the Compile button uses, over the document set of the run
  that last included the source.

  What it is NOT, said once: it does not read the file again. OCR is the quarantine worker's, it
  writes create-once results and an operator-review receipt that explicit_operator_only keeps, and
  nothing in the web app can ask it to run again. A source that is refused, held for review or not yet
  read is answered with a named refusal that says what the person does instead; it is never half
  started.

  Pure and dependency-injected: the route wires the real readers, the tests wire fakes and a mutant
  of each guard below is killed by name (receipts/WO-E2E-11/mutants.txt).
*/

export const SOURCE_REPROCESS_FLAG = "TAVONEL_SOURCE_REPROCESS_ENABLED";
/** Exactly "true". Unset, "TRUE", "1", " true" and the empty string are all off. */
export const sourceReprocessEnabled = (env: Readonly<Record<string, string | undefined>> = process.env): boolean => env[SOURCE_REPROCESS_FLAG] === "true";

export type ReprocessAction = "reprocess" | "recover";
export const REPROCESS_ACTIONS: readonly ReprocessAction[] = ["reprocess", "recover"];

/** The slice of a compile job this decision reads. Newest first, as listWorkspaceCompileJobs returns them. */
export type RunView = Readonly<{
  jobId: string;
  state: CompileState;
  documentIds: readonly string[];
  corpusId: string | null;
  compilationMode?: "document_batch" | "global_collection";
}>;

/** What the last run that included the source did: its state, or "none". */
export type LastRun = CompileState | "none";

export type Refusal = Readonly<{ code: string; status: number }>;
const refuse = (code: string, status: number): { ok: false } & Refusal => ({ ok: false, code, status });

export const NOT_FOUND = refuse("SOURCE_REPROCESS_NOT_FOUND", 404);
export const UNAVAILABLE = refuse("SOURCE_REPROCESS_UNAVAILABLE", 503);

const sameId = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** The newest run that included the source, or null. */
export function lastRunOf(runs: readonly RunView[], documentId: string): RunView | null {
  return runs.find((run) => run.documentIds.some((id) => sameId(id, documentId))) ?? null;
}

/**
 * Which of the two acts fits, from the source's state and its last run. The one rule both the person's route and
 * the agent's read-only tools use, so the agent never says "can" about something the route will refuse.
 *
 * reprocess: the source is read and its last run succeeded. recover: the source is read and its last run failed or was cancelled.
 * A run still going (or waiting on a person) fits neither: the person answers or cancels that one first.
 */
export function reprocessFit(state: string, lastRun: LastRun, enabled: boolean): { reprocess: boolean; recover: boolean } {
  const read = enabled && state === "ocr_ready";
  return { reprocess: read && lastRun === "ready", recover: read && (lastRun === "failed" || lastRun === "cancelled") };
}

/** The refusal for a source whose state fits neither act, with what the person does instead in its code. */
function stateRefusal(state: string) {
  if (state === "ocr_ready") return null;
  // Never read yet: nothing to run again, and the stage that reads it is still its own.
  if (state === "stored" || state === "sanitized") return refuse("SOURCE_REPROCESS_NOT_READ_YET", 409);
  // Refused at intake, or the reader stopped and asked for a person: this stage cannot be re-run from the app; the file is replaced.
  return refuse("SOURCE_REPROCESS_REPLACE_REQUIRED", 409);
}

export type ReprocessDeps = Readonly<{
  /** The workspace's current sources and their states (the listing the Sources board and list_documents read). */
  listDocuments: (workspaceKey: string) => Promise<{ ok: true; documents: readonly { documentId: string; state: string }[] } | { ok: false }>;
  /** The viewer's read access (member scope and connector binding) over these ids. */
  access: (workspaceKey: string, documentIds: readonly string[], userId: string) => Promise<"ok" | "denied" | "unavailable">;
  /** A deletion tombstone or an in-flight deletion for this source. */
  deletion: (workspaceKey: string, documentId: string) => Promise<"none" | "pending" | "unavailable">;
  /** The person's authority read again, after every decision and before the spend (the lifecycle route does the same before its write). */
  stillAuthorized: () => Promise<{ ok: true } | { ok: false; code: string; status: number }>;
  legalHold: (workspaceKey: string) => Promise<"inactive" | "active" | "unknown">;
  runs: (workspaceKey: string) => Promise<{ ok: true; runs: readonly RunView[] } | { ok: false }>;
  /** The compile's own pre-spend checks (approval lineage and price, customer-data admission, trial capacity, set size), as the Compile button runs them. */
  preflight: (input: { workspaceKey: string; userId: string; documentIds: readonly string[]; followsJobId: string; trial: boolean }) => Promise<{ ok: true } | { ok: false; code: string; status: number }>;
  enqueue: (input: { workspaceKey: string; userId: string; authorizationRevision: number; documentIds: readonly string[]; followsJobId: string }) => Promise<{ ok: true; jobId: string; state: CompileState; created: boolean } | { ok: false; code: string; status: number }>;
}>;

export type Who = Readonly<{ workspaceKey: string; userId: string; authorizationRevision: number; trial: boolean }>;

type Resolved = { ok: true; documentId: string; state: string; runs: readonly RunView[] };

/** Existence first, and one answer for absent, another workspace's, deleted and unreadable. */
async function resolveSource(deps: ReprocessDeps, who: Who, documentId: string): Promise<Resolved | ({ ok: false } & Refusal)> {
  const listed = await deps.listDocuments(who.workspaceKey);
  if (!listed.ok) return UNAVAILABLE;
  const found = listed.documents.find((document) => sameId(document.documentId, documentId));
  if (!found) return NOT_FOUND;
  const access = await deps.access(who.workspaceKey, [found.documentId], who.userId);
  if (access === "denied") return NOT_FOUND;
  if (access === "unavailable") return UNAVAILABLE;
  const deletion = await deps.deletion(who.workspaceKey, found.documentId);
  if (deletion === "unavailable") return UNAVAILABLE;
  if (deletion === "pending") return refuse("SOURCE_REPROCESS_DELETION_PENDING", 409);
  const runs = await deps.runs(who.workspaceKey);
  if (!runs.ok) return UNAVAILABLE;
  return { ok: true, documentId: found.documentId, state: found.state, runs: runs.runs };
}

export type ReprocessPlan = Readonly<{
  documentId: string;
  state: string;
  lastRun: LastRun;
  /** How many sources the new run covers: the set of the last run, which is what a re-run means. */
  sources: number;
  actions: Readonly<{ reprocess: boolean; recover: boolean }>;
}>;

/** What the person would be approving, with nothing started. Same checks as the act, short of the spend ones. */
export async function planSourceReprocess(deps: ReprocessDeps, who: Who, documentId: string): Promise<{ ok: true; plan: ReprocessPlan } | ({ ok: false } & Refusal)> {
  const source = await resolveSource(deps, who, documentId);
  if (!source.ok) return source;
  const run = lastRunOf(source.runs, source.documentId);
  const lastRun: LastRun = run ? run.state : "none";
  const hold = await deps.legalHold(who.workspaceKey);
  // A hold (or one that cannot be read) closes both acts: the control is shown as unavailable, never offered and then refused.
  const actions = hold === "inactive" && run && run.corpusId === null && run.compilationMode !== "global_collection"
    ? reprocessFit(source.state, lastRun, true) : { reprocess: false, recover: false };
  return { ok: true, plan: { documentId: source.documentId, state: source.state, lastRun, sources: run?.documentIds.length ?? 0, actions } };
}

export type ReprocessStarted = Readonly<{ documentId: string; action: ReprocessAction; jobId: string; state: CompileState; created: boolean; sources: number }>;

/**
 * The person's act. Every refusal below happens before the enqueue, and the enqueue is the only thing that can spend:
 * existence and access, deletion, hold, state, run history, then the compile's own pre-spend checks, then one enqueue
 * under a key that follows the settled run, so a second click is the same job.
 */
export async function startSourceReprocess(deps: ReprocessDeps, who: Who, documentId: string, action: ReprocessAction): Promise<{ ok: true; started: ReprocessStarted } | ({ ok: false } & Refusal)> {
  const source = await resolveSource(deps, who, documentId);
  if (!source.ok) return source;
  const hold = await deps.legalHold(who.workspaceKey);
  if (hold === "active") return refuse("SOURCE_REPROCESS_LEGAL_HOLD", 409);
  if (hold !== "inactive") return refuse("SOURCE_REPROCESS_HOLD_UNKNOWN", 503);
  const stateRefused = stateRefusal(source.state);
  if (stateRefused) return stateRefused;
  const run = lastRunOf(source.runs, source.documentId);
  if (!run) return refuse("SOURCE_REPROCESS_NO_PRIOR_RUN", 409);
  if (run.corpusId !== null || run.compilationMode === "global_collection") return refuse("SOURCE_REPROCESS_CORPUS_RUN", 409);
  if (!isTerminalCompileState(run.state)) return refuse("SOURCE_REPROCESS_RUN_IN_FLIGHT", 409);
  if (!reprocessFit(source.state, run.state, true)[action]) return refuse("SOURCE_REPROCESS_ACTION_NOT_FITTING", 409);
  // The viewer must read every source the run covers: a member's scope may include this one and not its neighbours.
  const everyone = await deps.access(who.workspaceKey, run.documentIds, who.userId);
  if (everyone === "unavailable") return UNAVAILABLE;
  if (everyone === "denied") return refuse("SOURCE_REPROCESS_SET_NOT_PERMITTED", 403);
  const current = await deps.stillAuthorized();
  if (!current.ok) return refuse(current.code, current.status);
  const pre = await deps.preflight({ workspaceKey: who.workspaceKey, userId: who.userId, documentIds: run.documentIds, followsJobId: run.jobId, trial: who.trial });
  if (!pre.ok) return refuse(pre.code, pre.status);
  const enqueued = await deps.enqueue({ workspaceKey: who.workspaceKey, userId: who.userId, authorizationRevision: who.authorizationRevision, documentIds: run.documentIds, followsJobId: run.jobId });
  if (!enqueued.ok) return refuse(enqueued.code, enqueued.status);
  return { ok: true, started: { documentId: source.documentId, action, jobId: enqueued.jobId, state: enqueued.state, created: enqueued.created, sources: run.documentIds.length } };
}
