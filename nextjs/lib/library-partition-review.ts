import { checkConnectorSourceAccessForViewer } from "./connector-source-access";
import { minhashSimilarity, MINHASH_PERMUTATIONS, sha256 } from "./library-methods";
import type { DocumentClassification } from "./library-partition";

/*
  W35-06: duplicate review and the principal's view of the classification output.

  What it does: groups exact duplicates (same bytes, SAME workspace), and suggests same-text, near-duplicate
  and revision relations from the existing text fingerprint. What it never does: delete, merge, link or
  apply anything. Every output carries `applied: false`; the only thing a person can change is the
  append-only decision log at the bottom (accept / reject / undo), and recording a decision here touches
  no document, no label and nothing the compile reads. This module exports no operation that removes or
  merges a source, on purpose (a test asserts the export list).

  Rights are per source. An exact group keeps every member's own rights record and aliases side by side;
  there is no group-level rights field, and identical bytes in two workspaces are two unrelated documents
  (the workspace is part of every grouping key). A principal's view (principalView) contains only documents
  that principal can read now: an unreadable member, duplicate, parent or classification is absent, not
  masked, and nothing derived from it (its score, its count, its rights id) is shown. The readable set comes
  from resolveReadable, which asks the ACL once per document of the principal's own workspace and treats an
  error or anything but `true` as unreadable.

  Thresholds are the shadow store's uncalibrated defaults (migration 20261107100000): 0.85 near, 0.50 revision.
*/

export const NEAR_DUPLICATE_THRESHOLD = 0.85;
export const REVISION_THRESHOLD = 0.5;

export type Rights = Readonly<{ rightsId: string; readers: readonly string[] }>;
export type ReviewDocument = Readonly<{
  /** The id every other structure uses for this source version (also the ACL id and the classification's documentKey). */
  documentId: string;
  workspaceKey: string;
  bytesSha256: string;
  textSha256?: string | null;
  minhash?: readonly number[] | null;
  aliases: readonly string[];
  rights: Rights;
  /** ISO date (YYYY-MM-DD) the document version takes effect; anything else is treated as unknown. */
  effectiveDate?: string | null;
}>;

export type ExactMember = Readonly<{ documentId: string; aliases: readonly string[]; rights: Rights }>;
export type ExactGroup = Readonly<{
  kind: "exact"; suggestionId: string; workspaceKey: string; bytesSha256: string;
  /** Every member with its own rights and aliases, sorted by document id. There is deliberately no merged rights field. */
  members: readonly ExactMember[];
  suggestedCanonicalId: string; applied: false;
}>;
export type PairSuggestion = Readonly<{
  kind: "same_text" | "near_duplicate"; suggestionId: string; workspaceKey: string; documentId: string; relatedDocumentId: string;
  score: number | null; applied: false;
}>;
export type RevisionSuggestion = Readonly<{
  kind: "revision"; suggestionId: string; workspaceKey: string; documentId: string; relatedDocumentId: string; score: number;
  effectiveDate: string | null; parentDocumentId: string | null; parentEffectiveDate: string | null;
  direction: "dated" | "undetermined"; reason: "effective_date_unknown" | "same_effective_date" | null; applied: false;
}>;
export type DuplicateReview = Readonly<{
  exactGroups: readonly ExactGroup[]; sameText: readonly PairSuggestion[]; nearDuplicates: readonly PairSuggestion[]; revisions: readonly RevisionSuggestion[];
}>;

/** One id for a thing a person decides on; for a pair it is the same whichever document is named first. */
export const decisionTargetId = (kind: string, a: string, b: string): string => sha256(`${kind}\n${[a, b].sort().join("\n")}`);
export const labelTargetId = (documentKey: string, label: string): string => sha256(`label\n${documentKey}\n${label}`);

const validDate = (value: string | null | undefined): value is string => {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number) as [number, number, number];
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
};
const byId = (a: { documentId: string }, b: { documentId: string }) => (a.documentId < b.documentId ? -1 : a.documentId > b.documentId ? 1 : 0);
const validMinhash = (value: readonly number[] | null | undefined): value is readonly number[] =>
  Array.isArray(value) && value.length === MINHASH_PERMUTATIONS;

/**
 * Suggestions for one corpus. Every relation is computed inside one workspace only. Output does not depend on input order
 * and the inputs are not modified.
 * ponytail: the pair scan is O(n^2) per workspace (a compile holds <= 128 documents); LSH banding on the minhash when a workspace-wide review is needed.
 */
export function reviewDuplicates(documents: readonly ReviewDocument[]): DuplicateReview {
  const exactGroups: ExactGroup[] = [];
  const sameText: PairSuggestion[] = [];
  const nearDuplicates: PairSuggestion[] = [];
  const revisions: RevisionSuggestion[] = [];
  const workspaces = new Map<string, ReviewDocument[]>();
  for (const document of documents) workspaces.set(document.workspaceKey, [...(workspaces.get(document.workspaceKey) ?? []), document]);
  for (const workspaceKey of [...workspaces.keys()].sort()) {
    const docs = workspaces.get(workspaceKey)!.slice().sort(byId);
    const digests = new Map<string, ReviewDocument[]>();
    for (const doc of docs) digests.set(doc.bytesSha256, [...(digests.get(doc.bytesSha256) ?? []), doc]);
    for (const bytesSha256 of [...digests.keys()].sort()) {
      const members = digests.get(bytesSha256)!;
      if (members.length < 2) continue;
      exactGroups.push({
        kind: "exact", suggestionId: decisionTargetId("exact", workspaceKey, bytesSha256), workspaceKey, bytesSha256,
        members: members.map((m) => ({ documentId: m.documentId, aliases: [...m.aliases], rights: structuredClone(m.rights) as Rights })),
        suggestedCanonicalId: members[0]!.documentId, applied: false,
      });
    }
    for (let i = 0; i < docs.length; i += 1) for (let j = i + 1; j < docs.length; j += 1) {
      const [a, b] = [docs[i]!, docs[j]!];
      if (a.bytesSha256 === b.bytesSha256) continue; // already an exact group
      const pair = { workspaceKey, documentId: a.documentId, relatedDocumentId: b.documentId, applied: false as const };
      if (a.textSha256 && a.textSha256 === b.textSha256) {
        sameText.push({ ...pair, kind: "same_text", suggestionId: decisionTargetId("same_text", a.documentId, b.documentId), score: null });
        continue;
      }
      if (!validMinhash(a.minhash) || !validMinhash(b.minhash)) continue;
      const score = minhashSimilarity(a.minhash, b.minhash);
      if (score >= NEAR_DUPLICATE_THRESHOLD) {
        nearDuplicates.push({ ...pair, kind: "near_duplicate", suggestionId: decisionTargetId("near_duplicate", a.documentId, b.documentId), score });
      } else if (score >= REVISION_THRESHOLD) {
        const [da, db] = [validDate(a.effectiveDate) ? a.effectiveDate : null, validDate(b.effectiveDate) ? b.effectiveDate : null];
        const suggestionId = decisionTargetId("revision", a.documentId, b.documentId);
        if (da && db && da !== db) {
          const [child, parent, childDate, parentDate] = da > db ? [a, b, da, db] : [b, a, db, da];
          revisions.push({ kind: "revision", suggestionId, workspaceKey, documentId: child.documentId, relatedDocumentId: parent.documentId, score,
            effectiveDate: childDate, parentDocumentId: parent.documentId, parentEffectiveDate: parentDate, direction: "dated", reason: null, applied: false });
        } else {
          revisions.push({ kind: "revision", suggestionId, workspaceKey, documentId: a.documentId, relatedDocumentId: b.documentId, score,
            effectiveDate: da, parentDocumentId: null, parentEffectiveDate: null, direction: "undetermined",
            reason: da && db ? "same_effective_date" : "effective_date_unknown", applied: false });
        }
      }
    }
  }
  return { exactGroups, sameText, nearDuplicates, revisions };
}

/* ------------------------------------------------------------------------------------------- */
/* ACL                                                                                         */
/* ------------------------------------------------------------------------------------------- */

export type Principal = Readonly<{ userId: string; workspaceKey: string }>;
export type AclCheck = (workspaceKey: string, documentId: string, userId: string) => Promise<boolean>;

/** The production source ACL (connector ACL, member scope, paused and deleted sources), one document per call. */
export const connectorAclCheck: AclCheck = async (workspaceKey, documentId, userId) => {
  try {
    return (await checkConnectorSourceAccessForViewer(workspaceKey, [documentId], userId)).ok === true;
  } catch {
    return false;
  }
};

/**
 * The ids of `documents` this principal may read. Only documents of the principal's own workspace are even asked
 * about; a check that throws, or answers anything but `true`, means unreadable (fail closed).
 */
export async function resolveReadable(principal: Principal, documents: readonly ReviewDocument[], check: AclCheck = connectorAclCheck): Promise<Set<string>> {
  const own = documents.filter((doc) => doc.workspaceKey === principal.workspaceKey);
  const answers = await Promise.all(own.map(async (doc) => {
    try {
      return (await check(doc.workspaceKey, doc.documentId, principal.userId)) === true;
    } catch {
      return false;
    }
  }));
  return new Set(own.filter((_, at) => answers[at]).map((doc) => doc.documentId));
}

export type ViewMember = Readonly<{ documentId: string; aliases: readonly string[]; rightsId: string }>;
export type ViewExactGroup = Readonly<{ kind: "exact"; suggestionId: string; workspaceKey: string; bytesSha256: string;
  members: readonly ViewMember[]; suggestedCanonicalId: string; applied: false }>;
export type PrincipalView = Readonly<{
  exactGroups: readonly ViewExactGroup[]; sameText: readonly PairSuggestion[]; nearDuplicates: readonly PairSuggestion[];
  revisions: readonly RevisionSuggestion[]; classifications: readonly (DocumentClassification & { workspaceKey: string })[];
}>;

/**
 * What `principal` may see of the review and the classifications. Two independent conditions per item: it belongs to the
 * principal's workspace, and every document it names is in `readable`. An exact group needs two readable members to exist
 * at all (one would reveal nothing but that others may exist); its canonical suggestion is chosen among readable members;
 * members show their own rights id only, never the readers.
 */
export function principalView(principal: Principal, review: DuplicateReview,
  classifications: readonly (DocumentClassification & { workspaceKey: string })[], readable: ReadonlySet<string>): PrincipalView {
  const mine = (workspaceKey: string) => workspaceKey === principal.workspaceKey;
  const both = (item: { workspaceKey: string; documentId: string; relatedDocumentId: string }) =>
    mine(item.workspaceKey) && readable.has(item.documentId) && readable.has(item.relatedDocumentId);
  const exactGroups: ViewExactGroup[] = [];
  for (const group of review.exactGroups) {
    if (!mine(group.workspaceKey)) continue;
    const members = group.members.filter((m) => readable.has(m.documentId));
    if (members.length < 2) continue;
    exactGroups.push({ kind: "exact", suggestionId: group.suggestionId, workspaceKey: group.workspaceKey, bytesSha256: group.bytesSha256,
      members: members.map((m) => ({ documentId: m.documentId, aliases: [...m.aliases], rightsId: m.rights.rightsId })),
      suggestedCanonicalId: members[0]!.documentId, applied: false });
  }
  return {
    exactGroups,
    sameText: review.sameText.filter(both),
    nearDuplicates: review.nearDuplicates.filter(both),
    revisions: review.revisions.filter(both),
    classifications: classifications.filter((c) => mine(c.workspaceKey) && readable.has(c.documentKey)),
  };
}

/* ------------------------------------------------------------------------------------------- */
/* Corrections, undo, resume: an append-only decision log.                                     */
/* ------------------------------------------------------------------------------------------- */

export type ReviewDecision = Readonly<{ idempotencyKey: string; targetId: string; action: "accept" | "reject" | "undo"; by: string }>;
type Entry = Readonly<{ action: "accept" | "reject"; by: string; idempotencyKey: string }>;
type Persisted = Readonly<{ stacks: Readonly<Record<string, readonly Entry[]>>; seen: readonly string[]; staleUndos: readonly string[] }>;

/**
 * Per target a stack of standing decisions: accept/reject push, undo withdraws the newest. A later decision is a
 * correction of an earlier one; undo restores what stood before it. A decision never changes a document: it records a
 * person's answer for whatever applies it later, and with no decision a suggestion is simply pending.
 */
export class DecisionState {
  constructor(private readonly stacks: ReadonlyMap<string, readonly Entry[]>, private readonly seen: ReadonlySet<string>, readonly staleUndos: readonly string[]) {}
  get(targetId: string): "accepted" | "rejected" | undefined {
    const top = this.stacks.get(targetId)?.at(-1);
    return top ? (top.action === "accept" ? "accepted" : "rejected") : undefined;
  }
  keys(): string[] { return [...this.stacks.keys()]; }
  history(targetId: string): readonly Entry[] { return this.stacks.get(targetId) ?? []; }
  has(idempotencyKey: string): boolean { return this.seen.has(idempotencyKey); }
  toJSON(): Persisted {
    return { stacks: Object.fromEntries([...this.stacks].map(([k, v]) => [k, v.map((e) => ({ ...e }))])), seen: [...this.seen], staleUndos: [...this.staleUndos] };
  }
}

type Draft = { stacks: Map<string, Entry[]>; seen: Set<string>; stale: string[] };
const draftOf = (state: DecisionState | Persisted | null): Draft => {
  const persisted: Persisted = state instanceof DecisionState ? state.toJSON() : state ?? { stacks: {}, seen: [], staleUndos: [] };
  return { stacks: new Map(Object.entries(persisted.stacks).map(([k, v]) => [k, v.map((e) => ({ ...e }))])), seen: new Set(persisted.seen), stale: [...persisted.staleUndos] };
};
const stateOf = (draft: Draft) => new DecisionState(draft.stacks, draft.seen, draft.stale);
function step(draft: Draft, decision: ReviewDecision) {
  if (draft.seen.has(decision.idempotencyKey)) return; // a replayed decision (a resumed run) changes nothing
  draft.seen.add(decision.idempotencyKey);
  const stack = draft.stacks.get(decision.targetId);
  if (decision.action === "undo") {
    if (!stack || stack.length === 0) draft.stale.push(decision.idempotencyKey);
    else if (stack.length === 1) draft.stacks.delete(decision.targetId);
    else stack.pop();
    return;
  }
  if (decision.action !== "accept" && decision.action !== "reject") return;
  const entry: Entry = { action: decision.action, by: decision.by, idempotencyKey: decision.idempotencyKey };
  if (stack) stack.push(entry);
  else draft.stacks.set(decision.targetId, [entry]);
}

export const foldDecisions = (log: readonly ReviewDecision[], from: Persisted | null = null): DecisionState => {
  const draft = draftOf(from);
  for (const decision of log) step(draft, decision);
  return stateOf(draft);
};
export const applyDecision = (state: DecisionState, decision: ReviewDecision): DecisionState => foldDecisions([decision], state.toJSON());
