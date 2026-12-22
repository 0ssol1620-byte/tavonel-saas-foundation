import { COMPILE_MAX_DOCUMENTS } from "./compile-limits";
import { planCorpusBatches } from "./corpus-batching";
import { DOC_TYPES, sha256 } from "./library-methods";
import {
  PARTITION_METHOD_VERSION, PartitionBatchAborted, aggregateDocument, createLedger, persistLedgers, retryHeld, runBatch,
  type DocumentClassification, type DocumentLedger,
} from "./library-partition";
import { envelope, requestDigest, type WorkflowEnvelope, type WorkflowPrincipal } from "./workflow-mcp";
import { actorRef } from "./workflow-mcp-audit";
import { manifestLedgerStore, type ClassifyAux, type ManifestRow } from "./workflow-mcp-manifest";
import { ownPlan, refused, unavailable, type SourcesRun } from "./workflow-mcp-sources-tools";

/*
  W35-55: classify_sources. Suggests a document type for each source of a sealed manifest with #271's rule classifier
  (library-partition.ts) and groups the sources for plans of at most 12. It is the classifier's own function calls, composed:
  createLedger -> runBatch (bounded, abortable, resumable) -> mergeLedgers/persistLedgers (compare-and-swap) -> aggregateDocument.

  What it is NOT, and says so in every answer: a measured classification. The rules are keyword counts whose thresholds are uncalibrated
  and whose quality gate has no trusted key (library-eval-gate.ts). Nothing is applied: no label, no relation, no World. It costs no
  units and needs no approval, and it is not a step the compile requires.

  The classifier is NOT injectable here: runBatch is called without a `classify` option, so the default rule classifier is the only one.
  A model-backed classifier would need its own tool, its own approval and its own price.

  Before any source text is read the person's access is checked again (WorkflowJobPort.checkSources: the same question the compile
  asks); the text port then passes the compile's customer-data gate before the first byte. Text goes only into the classifier: the answer
  carries ids, label names from the closed set, shares and codes.
*/

export const CLASSIFY_LIMITS = {
  /** Sources whose OCR text one call reads (the plan size). */
  docsPerCall: COMPILE_MAX_DOCUMENTS,
  /** runBatch budget in characters. The shadow default is 2M, measured on a laptop, not in a 60 s function; start lower. */
  batchMaxChars: 600_000,
  /** The call stops starting partitions after this long (the route's maxDuration is 60 s). */
  timeBudgetMs: 25_000,
  /** How often a source that could not be read (a transient failure) is tried again. */
  heldRetryMax: 2,
  /** The text port clamps this to the compile's own COMPILE_INPUT_MAX_OCR_BYTES: a call never reads more than a compile would. */
  maxOcrBytes: Number.MAX_SAFE_INTEGER,
} as const;

const RETRYABLE_HELD = "source_unavailable";
const LABELS = new Set<string>(DOC_TYPES);

const latestLedger = (ledgers: readonly DocumentLedger[], documentId: string): DocumentLedger | undefined => ledgers.filter((ledger) => ledger.documentKey === documentId).at(-1);
const pendingIn = (ledger: DocumentLedger) => ledger.partitions.some((p) => p.status === "pending");
const retryableHold = (ledger: DocumentLedger) => ledger.partitions.some((p) => p.status === "held" && p.reason === RETRYABLE_HELD);

type DocView = {
  document_id: string; status: "accepted" | "uncertain" | "unknown" | "held" | "pending"; reason: string | null;
  accepted_labels: string[]; candidates: Array<{ label: string; share: number }>; partial: boolean;
  partitions: { total: number; done: number; held: number; pending: number };
};

function viewOf(documentId: string, ledger: DocumentLedger | undefined, aux: ClassifyAux, retryMax: number): { view: DocView; final: boolean } {
  const empty = { total: 0, done: 0, held: 0, pending: 0 };
  const hold = aux.held[documentId];
  const unfinished = ledger !== undefined && ledger.partitions.some((p) => p.status !== "done");
  if (!ledger || (hold && unfinished)) {
    if (hold) return { view: { document_id: documentId, status: "held", reason: hold, accepted_labels: [], candidates: [], partial: false, partitions: empty }, final: true };
    return { view: { document_id: documentId, status: "pending", reason: null, accepted_labels: [], candidates: [], partial: false, partitions: empty }, final: false };
  }
  const c: DocumentClassification = aggregateDocument(ledger);
  const counts = {
    total: ledger.partitions.length, done: ledger.partitions.filter((p) => p.status === "done").length,
    held: ledger.partitions.filter((p) => p.status === "held").length, pending: ledger.partitions.filter((p) => p.status === "pending").length,
  };
  // Work that will be done by a later call is pending to the caller; a hold that will not clear is final.
  const later = counts.pending > 0 || (retryableHold(ledger) && (aux.retry[documentId] ?? 0) < retryMax);
  const status = later ? "pending" : c.status;
  const labelOk = (label: string) => LABELS.has(label);
  return {
    final: !later,
    view: {
      document_id: documentId, status, reason: later ? null : c.reason, partial: c.partial,
      accepted_labels: c.acceptedLabels.filter(labelOk), candidates: c.candidates.filter((x) => labelOk(x.label)).map((x) => ({ label: x.label, share: Math.round(x.share * 100) / 100 })), partitions: counts,
    },
  };
}

export async function classifySources(run: SourcesRun, principal: WorkflowPrincipal, input: Record<string, unknown>): Promise<WorkflowEnvelope> {
  const epoch = principal.authorizationRevision;
  const { sources: deps } = run;
  const limits = { ...CLASSIFY_LIMITS, ...deps.limits?.classify };
  return run.once("classify_sources", input, async () => {
    const ws = principal.workspaceKey;
    const actor = actorRef(principal.userId);
    // 1. The manifest: this person's, this workspace's, sealed (a digest exists only for a sealed one), unexpired.
    const row: ManifestRow | null = await deps.manifests.readByDigest(ws, actor, input.manifest_digest as string);
    if (!row || row.state !== "sealed") return refused(epoch, "MANIFEST_NOT_FOUND");

    // 2. The sources to classify: all of the manifest, or those of one of this person's plans (which must lie inside it).
    let targets = row.entries.map((entry) => entry.d).sort();
    if (typeof input.plan_id === "string") {
      const plan = ownPlan(run, principal, input.plan_id);
      if (!plan.ok) return refused(epoch, plan.code);
      const inside = new Set(targets);
      if (!plan.claims.d.every((id) => inside.has(id))) return refused(epoch, "PLAN_NOT_IN_MANIFEST");
      targets = [...plan.claims.d].sort();
    }

    // 3. The access check, again, in chunks of one plan (the compile's own question at its before_source_read).
    const access = async (ids: readonly string[]): Promise<WorkflowEnvelope | null> => {
      for (let start = 0; start < ids.length; start += COMPILE_MAX_DOCUMENTS) {
        const checked = await run.jobs.checkSources(principal, ids.slice(start, start + COMPILE_MAX_DOCUMENTS));
        if (!checked.ok) return checked.retryable ? unavailable(epoch, checked.code) : refused(epoch, checked.code);
      }
      return null;
    };

    // 4. What is already known, and what still needs the text.
    const aux: ClassifyAux = { retry: { ...row.aux.retry }, held: { ...row.aux.held } };
    const versions = new Map(row.entries.map((entry) => [entry.d, entry.vk]));
    const needs = (id: string): boolean => {
      if (aux.held[id]) return false;
      const ledger = latestLedger(row.ledgers, id);
      if (!ledger) return true;
      return pendingIn(ledger) || (retryableHold(ledger) && (aux.retry[id] ?? 0) < limits.heldRetryMax);
    };
    const selected = targets.filter(needs).slice(0, limits.docsPerCall);

    let known: DocumentLedger[] = row.ledgers;
    let working: DocumentLedger[] = [];
    if (selected.length > 0) {
      // Before the first byte of source text: the person may still read exactly these sources.
      const denied = await access(selected);
      if (denied) return denied;
      // 5. The text, read the way the compile reads it. Nothing is read when the gate refuses.
      const read = await deps.texts.read({ workspaceKey: ws, documentIds: selected, expectedVersions: versions, maxOcrBytes: limits.maxOcrBytes });
      if (!read.ok) return read.retryable ? unavailable(epoch, read.code) : refused(epoch, read.code);
      for (const [id, reason] of read.held) {
        if (reason === RETRYABLE_HELD) {
          aux.retry[id] = (aux.retry[id] ?? 0) + 1;
          if (aux.retry[id]! >= limits.heldRetryMax) aux.held[id] = reason;
        } else aux.held[id] = reason;
      }
      // 6. A ledger answers for one text only: reuse it when the text is the same (resume), make a new one otherwise.
      const texts = new Map<string, string>();
      for (const id of selected) {
        const found = read.texts.get(id);
        if (!found) continue;
        texts.set(id, found.text);
        const digest = sha256(found.text);
        const ledger = row.ledgers.find((l) => l.documentKey === id && l.textSha256 === digest);
        if (!ledger) working.push(createLedger(id, found.text));
        else if (ledger.partitions.some((p) => p.status === "held" && p.reason === RETRYABLE_HELD)) {
          // A transient hold is tried again (bounded by heldRetryMax through aux.retry).
          aux.retry[id] = (aux.retry[id] ?? 0) + 1;
          working.push(...retryHeld([ledger]));
        } else working.push(ledger);
      }
      // 7. Classify in bounded batches; a batch that does not finish in the time keeps the ledgers as they were before it.
      const signal = AbortSignal.timeout(limits.timeBudgetMs);
      let current = working;
      while (current.some(pendingIn) && !signal.aborted) {
        try {
          const step = await runBatch(current, (key) => texts.get(key) ?? "", { batchMaxChars: limits.batchMaxChars, signal });
          current = step.ledgers;
          if (step.processed === 0) break;
        } catch (error) {
          if (error instanceof PartitionBatchAborted) break;
          throw error;
        }
      }
      working = current;
    }

    // 8. One compare-and-swap with the ledgers and the bookkeeping. The merge rule is #271's (done beats held beats pending).
    const auxRef = { current: aux };
    const store = manifestLedgerStore(deps.manifests, ws, actor, row.manifestId, auxRef);
    let merged: DocumentLedger[] = known;
    const changed = working.length > 0 || JSON.stringify(aux) !== JSON.stringify(row.aux);
    if (changed) {
      const saved = await persistLedgers(store, row.manifestId, known, String(row.ledgerVersion), working);
      if (!saved.persisted) return unavailable(epoch, saved.conflicted ? "CLASSIFY_STORE_CONFLICT" : "CLASSIFY_STORE_UNAVAILABLE");
      merged = saved.merged;
    }
    known = merged;

    // 9. The answer, from the saved state.
    const views = targets.map((id) => viewOf(id, latestLedger(known, id), aux, limits.heldRetryMax));
    const count = (status: DocView["status"]) => views.filter((v) => v.view.status === status).length;
    const pending = views.filter((v) => !v.final).length;
    if (pending > 0) {
      return envelope(epoch, {
        state: "ok", code: "CLASSIFY_PARTIAL",
        data: {
          classify_state: "partial", progress: { documents_total: targets.length, documents_classified: targets.length - pending - count("held"), documents_held: count("held"), documents_pending: pending },
          next_poll_after_seconds: 2, next_step: "Call classify_sources again with the same arguments and a NEW idempotency_key.",
        },
      });
    }
    // The complete answer names every source of the target set: each is checked once more, so a source taken away since the scan is not described.
    const deniedAtEnd = await access(targets);
    if (deniedAtEnd) return deniedAtEnd;
    const documents = views.map((v) => v.view);
    const accepted = documents.filter((d) => d.status === "accepted");
    const byLabel = new Map<string, string[]>();
    for (const doc of accepted) {
      const label = doc.accepted_labels[0] ?? "other";
      byLabel.set(label, [...(byLabel.get(label) ?? []), doc.document_id]);
    }
    const groups: Array<{ group_id: string; label: string | null; kind: "by_label" | "needs_person"; document_ids: string[] }> = [];
    for (const label of [...byLabel.keys()].sort()) {
      planCorpusBatches(byLabel.get(label)!).forEach((batch, i) => groups.push({ group_id: `${label}-${i + 1}`, label, kind: "by_label", document_ids: batch.documentIds }));
    }
    const others = documents.filter((d) => d.status !== "accepted").map((d) => d.document_id);
    planCorpusBatches(others).forEach((batch, i) => groups.push({ group_id: `needs_person-${i + 1}`, label: null, kind: "needs_person", document_ids: batch.documentIds }));
    return envelope(epoch, {
      state: "accepted", code: "CLASSIFY_COMPLETE",
      data: {
        classify_state: "complete",
        method: {
          id: PARTITION_METHOD_VERSION, label_set: "doc-type:v0", calibrated: false, quality_claim: "none",
          note: "Rule-based suggestions. Accuracy has not been measured and nothing was applied.",
        },
        applied: false, documents, suggested_groups: groups,
        counts: { accepted: count("accepted"), uncertain: count("uncertain"), unknown: count("unknown"), held: count("held") },
        result_digest: requestDigest(documents),
        next_step: "Pick up to 12 document_ids (one group) and call plan_knowledge_setup; a person approves before anything is compiled.",
      },
    });
  });
}
