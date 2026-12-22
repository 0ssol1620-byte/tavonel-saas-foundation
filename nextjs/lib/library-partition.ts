import { DOC_TYPES, docTypeKeywordHits, sha256 } from "./library-methods";
import { LIBRARY_ORGANIZE_MAX_TEXT_CHARS, libraryOrganizeMode } from "./library-shadow";
import { processingCohortRefusal } from "./processing-workspace-grant";

/*
  W35-06: partitioned, resumable classification for documents (and compiles) above the shadow compute
  budget. organizeLibraryAtIntake skips a compile above LIBRARY_ORGANIZE_MAX_TEXT_CHARS with a logged reason;
  this module is the path that does not skip: bounded partitions, one batch at a time, a ledger that
  survives a kill at any batch boundary, and a global aggregation per document.

  Contract:
    - Nothing is silently dropped. Every partition ends `done` or `held` with a reason code, and a document
      with any partition not done is reported `held` -- never accepted, never "other". A document without
      text or without rule evidence is `unknown` with its reason. `uncertain` lists candidates, accepts none.
    - Nothing is applied. Every result says `applied: false`; this module writes no label, no relation and
      nothing the compile reads. It is pure apart from the injected store.
    - The ledger holds no document text (ids, offsets, counts and reason codes only) and is plain JSON.
      Resuming needs the text again. A ledger belongs to one text: organizePartitionedAtIntake finds it by the digest of
      the text it is given, so changed text gets a NEW ledger (the old one is kept and reported as invalidated) and an old
      answer is never returned for new text. A ledger handed straight to the runner for other text is held as
      `source_changed`. Saving never removes a ledger.
    - A partition id is its offset plus its content, so it is stable across batches, restarts, batch sizes,
      documents and appended revisions; the final ledger does not depend on how the work was batched.
    - Gated like the shadow organizer: TAVONEL_LIBRARY_ORGANIZE_MODE off (default) computes nothing, and
      shadow/on additionally need a named TAVONEL_PROCESSING_WORKSPACE_COHORT that contains the workspace.

  Every threshold below is an UNCALIBRATED default. Nothing here is a measured quality result: the gold
  set that would measure it does not exist yet (see library-eval.ts, GOLD_SET_REQUIREMENTS).
*/

export const PARTITION_MAX_CHARS = 200_000;
export const PARTITION_LEDGER_VERSION = "library-partition-ledger:v1";
export const PARTITION_METHOD_VERSION = "doc-type-partition-rules:v1";
/** A label is a candidate from this many summed distinct-keyword hits (the rules baseline's own floor). */
export const MIN_LABEL_HITS = 2;
/** The top candidate's share of candidate hits at or above which the document is `accepted`. */
export const ACCEPT_TOP_SHARE = 0.6;
/** Within an accepted document, another candidate with at least this share is accepted too (multi-label). */
export const ACCEPT_SECONDARY_SHARE = 0.3;

const LABELS = new Set<string>(DOC_TYPES.filter((label) => label !== "other"));
const WINDOW = 0.9;

export class PartitionBatchAborted extends Error {
  constructor() {
    super("partition batch aborted");
    this.name = "PartitionBatchAborted";
  }
}

export type PartitionStatus = "pending" | "done" | "held";
export type Partition = Readonly<{
  index: number; id: string; start: number; end: number; status: PartitionStatus;
  /** Sparse distinct-keyword hits per label; null until done. */
  hits: Readonly<Record<string, number>> | null;
  /** Why a held partition is held; null otherwise. */
  reason: string | null;
}>;
export type DocumentLedger = Readonly<{
  version: typeof PARTITION_LEDGER_VERSION; methodVersion: typeof PARTITION_METHOD_VERSION; documentKey: string;
  textSha256: string; chars: number; maxChars: number; hasText: boolean; partitions: readonly Partition[];
}>;

/** Cut points: at most `maxChars` per piece, after whitespace in the last tenth of the window when there is one, never inside a surrogate pair. */
export function splitPartitions(text: string, maxChars: number): { start: number; end: number }[] {
  if (!Number.isInteger(maxChars) || maxChars < 2) throw new RangeError("maxChars must be an integer >= 2");
  const parts: { start: number; end: number }[] = [];
  for (let start = 0; start < text.length;) {
    let end = Math.min(start + maxChars, text.length);
    if (end < text.length) {
      const floor = start + Math.max(1, Math.floor(maxChars * WINDOW));
      let cut = end;
      while (cut > floor && !/\s/u.test(text[cut - 1]!)) cut -= 1;
      if (/\s/u.test(text[cut - 1]!)) end = cut;
      else {
        const last = text.charCodeAt(end - 1);
        if (last >= 0xd800 && last <= 0xdbff) end -= 1;
      }
    }
    parts.push({ start, end });
    start = end;
  }
  return parts;
}

export function createLedger(documentKey: string, text: string, maxChars: number = PARTITION_MAX_CHARS): DocumentLedger {
  const hasText = /[\p{L}\p{N}]/u.test(text);
  return {
    version: PARTITION_LEDGER_VERSION, methodVersion: PARTITION_METHOD_VERSION, documentKey, textSha256: sha256(text),
    chars: text.length, maxChars, hasText,
    // No word, no work: such a document is `unknown no_text`, not a pile of empty partitions.
    partitions: hasText ? splitPartitions(text, maxChars).map(({ start, end }, index) => ({
      index, id: sha256(`${start}\n${text.slice(start, end)}`), start, end, status: "pending" as const, hits: null, reason: null,
    })) : [],
  };
}

export type PartitionMeta = Readonly<{ documentKey: string; partitionId: string; index: number }>;
export type PartitionClassifier = (text: string, meta: PartitionMeta) => Record<string, number> | Promise<Record<string, number>>;
export type BatchOptions = Readonly<{ batchMaxChars?: number; classify?: PartitionClassifier; signal?: AbortSignal }>;

const defaultClassifier: PartitionClassifier = (text) => docTypeKeywordHits(text);

/** The classifier's answer is untrusted: only label set v0 keys with non-negative integer counts are evidence. */
function readHits(raw: unknown): Record<string, number> | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const sparse: Record<string, number> = {};
  for (const key of Object.keys(raw).sort()) {
    const value = (raw as Record<string, unknown>)[key];
    if (!LABELS.has(key) || typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 1_000_000) return null;
    if (value > 0) sparse[key] = value;
  }
  return sparse;
}

export type BatchResult = Readonly<{ ledgers: DocumentLedger[]; processed: number; remaining: number }>;

const countPending = (ledgers: readonly DocumentLedger[]) =>
  ledgers.reduce((sum, ledger) => sum + ledger.partitions.filter((p) => p.status === "pending").length, 0);

/**
 * One batch: the next pending partitions in (document, offset) order, up to `batchMaxChars` (default the 2M shadow
 * budget; at least one partition). Pure: the input ledgers are not touched, and the new ones exist only when the
 * whole batch completed -- an abort throws and the caller keeps the previous ledgers, which is the resume point.
 */
export async function runBatch(ledgers: readonly DocumentLedger[], getText: (documentKey: string) => string | Promise<string>,
  options: BatchOptions = {}): Promise<BatchResult> {
  const budget = options.batchMaxChars ?? LIBRARY_ORGANIZE_MAX_TEXT_CHARS;
  const classify = options.classify ?? defaultClassifier;
  const updated = ledgers.map((ledger) => ledger.partitions.slice());
  const texts = new Map<number, string>();
  let processed = 0;
  let chars = 0;
  planning: for (let at = 0; at < ledgers.length; at += 1) {
    const ledger = ledgers[at]!;
    if (!ledger.partitions.some((p) => p.status === "pending")) continue;
    let text: string | null = null;
    let reason = "source_changed";
    try {
      const candidate = await getText(ledger.documentKey);
      if (typeof candidate === "string" && candidate.length === ledger.chars && sha256(candidate) === ledger.textSha256) text = candidate;
    } catch {
      reason = "source_unavailable";
    }
    if (text === null) {
      // The ledger and the text disagree: nothing of this document is classified from the wrong text.
      for (const p of ledger.partitions) if (p.status === "pending") {
        updated[at]![p.index] = { ...p, status: "held", hits: null, reason };
        processed += 1;
      }
      continue;
    }
    texts.set(at, text);
    for (const p of ledger.partitions) {
      if (p.status !== "pending") continue;
      if (chars > 0 && chars + (p.end - p.start) > budget) break planning;
      if (options.signal?.aborted) throw new PartitionBatchAborted();
      let answer: Record<string, number> | null = null;
      let failure = "classifier_failed";
      try {
        const raw = await classify(text.slice(p.start, p.end), { documentKey: ledger.documentKey, partitionId: p.id, index: p.index });
        answer = readHits(raw);
        if (answer === null) failure = "classifier_invalid_output";
      } catch { /* a reason code below; the error text is not recorded */ }
      if (options.signal?.aborted) throw new PartitionBatchAborted();
      updated[at]![p.index] = answer === null ? { ...p, status: "held", hits: null, reason: failure } : { ...p, status: "done", hits: answer, reason: null };
      chars += p.end - p.start;
      processed += 1;
    }
  }
  const next = ledgers.map((ledger, at) => (updated[at]!.some((p, i) => p !== ledger.partitions[i]) ? { ...ledger, partitions: updated[at]! } : ledger));
  return { ledgers: next, processed, remaining: countPending(next) };
}

/** Batches until nothing is pending, or `maxBatches` (the kill point in tests; a time slice in a worker). */
export async function runPartitioned(ledgers: readonly DocumentLedger[], getText: (documentKey: string) => string | Promise<string>,
  options: BatchOptions & Readonly<{ maxBatches?: number }> = {}): Promise<{ ledgers: DocumentLedger[]; batches: number; remaining: number }> {
  let current: DocumentLedger[] = ledgers.slice();
  let batches = 0;
  let remaining = countPending(current);
  while (remaining > 0 && (options.maxBatches === undefined || batches < options.maxBatches)) {
    const step = await runBatch(current, getText, options);
    current = step.ledgers;
    remaining = step.remaining;
    batches += 1;
    if (step.processed === 0) break; // cannot happen with pending work; never loop forever
  }
  return { ledgers: current, batches, remaining };
}

/** Held partitions become pending again (a retry after the cause is fixed). The result of a retry is the result of a clean run. */
export const retryHeld = (ledgers: readonly DocumentLedger[]): DocumentLedger[] => ledgers.map((ledger) =>
  ledger.partitions.some((p) => p.status === "held")
    ? { ...ledger, partitions: ledger.partitions.map((p) => (p.status === "held" ? { ...p, status: "pending" as const, hits: null, reason: null } : p)) }
    : ledger);

export const ledgerDigest = (ledgers: readonly DocumentLedger[]): string => sha256(JSON.stringify(ledgers));

export function partitionAccounting(ledger: DocumentLedger) {
  const count = (status: PartitionStatus) => ledger.partitions.filter((p) => p.status === status).length;
  return { total: ledger.partitions.length, done: count("done"), held: count("held"), pending: count("pending") };
}

export type Candidate = Readonly<{ label: string; hits: number; share: number }>;
export type DocumentClassification = Readonly<{
  documentKey: string; textSha256: string;
  /** accepted: confident by threshold, still only a proposal. uncertain: candidates, none accepted. unknown: no evidence (reason). held: work incomplete (reason). */
  status: "accepted" | "uncertain" | "unknown" | "held";
  reason: string | null;
  candidates: readonly Candidate[];
  acceptedLabels: readonly string[];
  /** True when the candidates come from an incomplete document (status held): provisional, never accepted. */
  partial: boolean;
  heldPartitionIds: readonly string[];
  pendingPartitionIds: readonly string[];
  partitions: number; chars: number;
  /** Always false: nothing in this module applies a label. */
  applied: false;
}>;

export function aggregateDocument(ledger: DocumentLedger): DocumentClassification {
  const base = { documentKey: ledger.documentKey, textSha256: ledger.textSha256, partitions: ledger.partitions.length, chars: ledger.chars, applied: false as const };
  const held = ledger.partitions.filter((p) => p.status === "held");
  const pending = ledger.partitions.filter((p) => p.status === "pending");
  const sums = new Map<string, number>();
  for (const p of ledger.partitions) if (p.status === "done") for (const [label, hits] of Object.entries(p.hits ?? {})) sums.set(label, (sums.get(label) ?? 0) + hits);
  const entries = [...sums].filter(([, hits]) => hits >= MIN_LABEL_HITS).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const total = entries.reduce((sum, [, hits]) => sum + hits, 0);
  const candidates: Candidate[] = entries.map(([label, hits]) => ({ label, hits, share: hits / total }));
  const none = { acceptedLabels: [] as string[], heldPartitionIds: held.map((p) => p.id), pendingPartitionIds: pending.map((p) => p.id) };
  if (!ledger.hasText) return { ...base, status: "unknown", reason: "no_text", candidates: [], partial: false, ...none };
  if (held.length > 0 || pending.length > 0) {
    return { ...base, status: "held", reason: held[0]?.reason ?? "partitions_pending", candidates, partial: true, ...none };
  }
  if (candidates.length === 0) return { ...base, status: "unknown", reason: "no_rule_evidence", candidates, partial: false, ...none };
  if (candidates[0]!.share >= ACCEPT_TOP_SHARE) {
    return { ...base, status: "accepted", reason: null, candidates, partial: false, ...none,
      acceptedLabels: candidates.filter((c) => c.share >= ACCEPT_SECONDARY_SHARE).map((c) => c.label) };
  }
  return { ...base, status: "uncertain", reason: "no_clear_winner", candidates, partial: false, ...none };
}

export const aggregateCorpus = (ledgers: readonly DocumentLedger[]): DocumentClassification[] => ledgers.map(aggregateDocument);

/* ------------------------------------------------------------------------------------------- */
/* The gated entry point.                                                                      */
/* ------------------------------------------------------------------------------------------- */

type Env = Readonly<Record<string, string | undefined>>;
/**
 * Persistence is injected: this lane adds no migration and no route. Saved ledgers are plain JSON, identified by
 * (documentKey, textSha256). `save` receives EVERY ledger of the workspace this module knows (the ones it loaded plus the
 * ones it made or advanced), so even a store that replaces its contents on save loses nothing to a subset.
 *
 * Writes are compare-and-swap: `load` returns the contents with an opaque version, `save` states the version it read
 * (null = it read nothing) and the store refuses with version_conflict if the workspace has moved on. On a conflict this
 * module reloads, MERGES (union by identity; of two copies of one ledger, done beats held beats pending partition by partition; a tie keeps the stored one) and
 * retries, so two compiles that read the same snapshot cannot lose each other's ledgers. A real store should enforce the
 * check in one statement (e.g. UPDATE ... WHERE version = $expected), upsert by (workspace, documentKey, textSha256) and never
 * delete: a ledger for older text is kept as history.
 */
export type StoreSnapshot = Readonly<{ ledgers: readonly DocumentLedger[]; version: string }>;
export type SaveResult = Readonly<{ ok: true; version: string }> | Readonly<{ ok: false; reason: "version_conflict" }>;
export type PartitionStore = Readonly<{
  load(workspaceKey: string): Promise<StoreSnapshot | null>;
  save(workspaceKey: string, ledgers: readonly DocumentLedger[], expectedVersion: string | null): Promise<SaveResult>;
}>;
const MAX_SAVE_ATTEMPTS = 8;
const ledgerIdentity = (ledger: DocumentLedger) => JSON.stringify([ledger.documentKey, ledger.textSha256]);
const count = (ledger: DocumentLedger, status: PartitionStatus) => ledger.partitions.filter((p) => p.status === status).length;
const RANK: Record<PartitionStatus, number> = { pending: 0, held: 1, done: 2 };
const sameLayout = (x: DocumentLedger, y: DocumentLedger) => x.partitions.length === y.partitions.length && x.partitions.every((p, i) => p.id === y.partitions[i]!.id && p.index === y.partitions[i]!.index);
/**
 * Two copies of ONE ledger. Same layout: partition by partition, done beats held beats pending, so a transient failure
 * ("held") written by one compile never hides work another compile finished, in either direction; an exact tie keeps the
 * STORED partition (deterministic). Different layout (another partition size): the copy with more done partitions, then
 * more finished ones, then the stored one; partitions of different layouts are never mixed.
 */
function mergeOne(stored: DocumentLedger, ours: DocumentLedger): DocumentLedger {
  if (sameLayout(stored, ours)) {
    let changed = false;
    const partitions = stored.partitions.map((p, i) => {
      const other = ours.partitions[i]!;
      if (RANK[other.status] > RANK[p.status]) { changed = true; return other; }
      return p;
    });
    return changed ? { ...stored, partitions } : stored;
  }
  const advanced = (x: DocumentLedger) => [count(x, "done"), count(x, "done") + count(x, "held")];
  const [sd, sf] = advanced(stored), [od, of] = advanced(ours);
  return od > sd || (od === sd && of > sf) ? ours : stored;
}
/** Union by identity, never dropping a ledger; two copies of one ledger go through mergeOne. */
export function mergeLedgers(stored: readonly DocumentLedger[], ours: readonly DocumentLedger[]): DocumentLedger[] {
  const mine = new Map(ours.map((ledger) => [ledgerIdentity(ledger), ledger]));
  const kept = stored.map((ledger) => {
    const other = mine.get(ledgerIdentity(ledger));
    return other ? mergeOne(ledger, other) : ledger;
  });
  const keptKeys = new Set(kept.map(ledgerIdentity));
  return [...kept, ...ours.filter((ledger) => !keptKeys.has(ledgerIdentity(ledger)))];
}
/**
 * The compare-and-swap save loop of organizePartitionedAtIntake, on its own so another caller with a store of its own (W35-55: the
 * manifest ledgers of classify_sources) shares one merge rule. `known` and `version` are what the caller loaded; `ours` is what it made.
 * On a conflict it reloads, merges (mergeLedgers) and retries up to MAX_SAVE_ATTEMPTS. `merged` is what was saved (or, when nothing could be,
 * what the last attempt would have saved), so the caller reports the union and not only its own copy. Never throws.
 */
export async function persistLedgers(store: PartitionStore, scopeKey: string, known: readonly DocumentLedger[], version: string | null, ours: readonly DocumentLedger[]):
  Promise<Readonly<{ persisted: boolean; merged: DocumentLedger[]; conflicted: boolean }>> {
  let stored: readonly DocumentLedger[] = known;
  let at: string | null = version;
  let merged = mergeLedgers(stored, ours);
  let conflicted = false;
  for (let attempt = 1; attempt <= MAX_SAVE_ATTEMPTS; attempt += 1) {
    try {
      merged = mergeLedgers(stored, ours);
      const result = await store.save(scopeKey, merged, at);
      if (result.ok) return { persisted: true, merged, conflicted };
      // Someone else wrote since we read: take their copy, merge ours into it, try again.
      conflicted = true;
      const fresh = await store.load(scopeKey);
      stored = fresh?.ledgers ?? [];
      at = fresh?.version ?? null;
      if (attempt === MAX_SAVE_ATTEMPTS) log("LIBRARY_PARTITION_STORE_CONFLICT");
    } catch {
      log("LIBRARY_PARTITION_STORE_FAILED");
      return { persisted: false, merged, conflicted };
    }
  }
  return { persisted: false, merged, conflicted };
}
export type PartitionedDeps = BatchOptions & Readonly<{ store?: PartitionStore; maxBatches?: number; partitionMaxChars?: number }>;
export type PartitionedOutcome =
  | Readonly<{ ran: false; reason: "mode_off" | "cohort_not_enabled" | "store_failed" | "aborted" | "failed" }>
  | Readonly<{
    ran: true; complete: boolean; persisted: boolean; ledgers: DocumentLedger[]; classifications: DocumentClassification[];
    /** Documents whose saved ledger was for other text: reclassified from the new text; the old ledger is kept, not reused. */
    invalidated: { documentKey: string; previousTextSha256: string; textSha256: string }[];
  }>;

function log(code: string) {
  try {
    console.error(JSON.stringify({ event: "library_partition_failed", code }));
  } catch { /* telemetry never breaks a compile */ }
}

/**
 * Classifies the compile's documents in bounded, resumable batches. Off by default; shadow and on both need a named
 * cohort containing the workspace. Returns a value for the caller and writes nothing the compile reads; the inputs
 * are only read. Never throws.
 */
export async function organizePartitionedAtIntake(workspaceKey: string,
  inputs: readonly Readonly<{ documentKey: string; text: string }>[], env: Env = process.env, deps: PartitionedDeps = {}): Promise<PartitionedOutcome> {
  if (libraryOrganizeMode(env) === "off") return { ran: false, reason: "mode_off" };
  if (env.TAVONEL_PROCESSING_WORKSPACE_COHORT === undefined || processingCohortRefusal(workspaceKey, env) !== null) {
    return { ran: false, reason: "cohort_not_enabled" };
  }
  try {
    let saved: StoreSnapshot | null = null;
    try {
      saved = deps.store ? await deps.store.load(workspaceKey) : null;
    } catch {
      log("LIBRARY_PARTITION_STORE_FAILED");
      return { ran: false, reason: "store_failed" };
    }
    // A ledger answers for one text only: it is found by (documentKey, digest of the text it was made from). Another text under
    // the same key gets a new ledger and the old one is left alone (and reported), never continued and never returned.
    const identity = (documentKey: string, textSha256: string) => ledgerIdentity({ documentKey, textSha256 } as DocumentLedger);
    const known = saved?.ledgers ?? [];
    const savedBy = new Map(known.map((ledger) => [identity(ledger.documentKey, ledger.textSha256), ledger]));
    const texts = new Map(inputs.map((input) => [input.documentKey, input.text]));
    const invalidated: { documentKey: string; previousTextSha256: string; textSha256: string }[] = [];
    const start = inputs.map((input) => {
      const textSha256 = sha256(input.text);
      const match = savedBy.get(identity(input.documentKey, textSha256));
      if (match) return match;
      const previous = known.filter((ledger) => ledger.documentKey === input.documentKey).at(-1);
      if (previous) invalidated.push({ documentKey: input.documentKey, previousTextSha256: previous.textSha256, textSha256 });
      return createLedger(input.documentKey, input.text, deps.partitionMaxChars);
    });
    let run;
    try {
      run = await runPartitioned(start, (key) => texts.get(key)!, deps);
    } catch (error) {
      if (error instanceof PartitionBatchAborted) return { ran: false, reason: "aborted" };
      throw error;
    }
    const persisted = deps.store ? (await persistLedgers(deps.store, workspaceKey, known, saved?.version ?? null, run.ledgers)).persisted : false;
    return { ran: true, complete: run.remaining === 0, persisted, ledgers: run.ledgers, classifications: aggregateCorpus(run.ledgers), invalidated };
  } catch {
    log("LIBRARY_PARTITION_FAILED");
    return { ran: false, reason: "failed" };
  }
}
