/*
  Bounds the corpus_reduce refusal loop (TAVONEL_CORPUS_REDUCE). A corpus whose documents or owner cannot be read used
  to be asked again on every five-minute tick, for ever. Each refusal is now counted; at the limit the corpus is
  `blocked`: logged and alerted once, then re-checked quietly every BLOCKED_RECHECK_MS, so one whose cause goes away
  (a late OCR result, a new release row) comes back by itself.

  The state is one small R2 object per corpus, holding ids, a code and counts. It is not a column of
  v2_corpus_reduce_plans because a corpus refused before its first plan has no row, and that table admits no row
  without a plan except an `invalidated` one. A store that cannot be read or written leaves the behaviour as it was.

  CORPUS_READ_DEADLINE counts too: a corpus whose read never fits a tick would otherwise be asked for ever. Any answer
  clears the count, so only refusals in a row add up.
*/
import { alertCorpusReduceBlocked } from "./operations-alert-triggers";
import { getCorpusRefusalJson, putCorpusRefusalJson } from "./r2-objects";
import { readR2SignerEnv } from "./r2-synthetic-canary";
import type { CorpusCandidate } from "./v2-corpus-reduce-job";

export const CORPUS_REFUSAL_LIMIT = 12;
export const CORPUS_PERMANENT_REFUSAL_LIMIT = 3;
export const BLOCKED_RECHECK_MS = 6 * 60 * 60_000;

/** Asked again, these answer the same way until somebody changes the data or the code. */
const PERMANENT_CODES: readonly string[] = [
  "CORPUS_IDENTITY_UNSUPPORTED", "CORPUS_CONNECTOR_GATE_UNSUPPORTED", "OCR_BINDING_INVALID", "SOURCE_VERSION_AMBIGUOUS",
];

export type CorpusRefusal = {
  code: string;
  /** Consecutive refusals, whatever their codes: codes that alternate must still reach a limit. */
  count: number;
  firstAt: string;
  lastAt: string;
  blockedAt?: string;
  nextCheckAt?: string;
};

export function nextRefusal(previous: CorpusRefusal | null, code: string, now: number): CorpusRefusal {
  const at = new Date(now).toISOString();
  const count = (previous?.count ?? 0) + 1;
  const limit = PERMANENT_CODES.includes(code) ? CORPUS_PERMANENT_REFUSAL_LIMIT : CORPUS_REFUSAL_LIMIT;
  const blockedAt = previous?.blockedAt ?? (count >= limit ? at : undefined);
  return {
    code, count, firstAt: previous?.firstAt ?? at, lastAt: at,
    ...(blockedAt ? { blockedAt, nextCheckAt: new Date(now + BLOCKED_RECHECK_MS).toISOString() } : {}),
  };
}

/** Blocked and not yet due for its re-check. */
export const refusalHeld = (refusal: CorpusRefusal | null | undefined, now: number): boolean =>
  !!refusal?.blockedAt && now < Date.parse(refusal.nextCheckAt ?? "");

/** `null`: no refusal is recorded. `undefined`: the store could not say, so nothing may be written over it. */
export async function readCorpusRefusal(
  { workspaceKey, corpusId }: CorpusCandidate,
): Promise<CorpusRefusal | null | undefined> {
  const signer = readR2SignerEnv();
  if (!signer) return undefined;
  const found = await getCorpusRefusalJson(signer, workspaceKey, corpusId);
  if (!found.ok) return found.code === "NOT_FOUND" || found.code === "NOT_JSON" ? null : undefined;
  const value = found.json as Partial<CorpusRefusal> | null;
  return typeof value?.code === "string" && Number.isSafeInteger(value.count) && value.count! > 0
    ? value as CorpusRefusal : null;
}

async function write({ workspaceKey, corpusId }: CorpusCandidate, refusal: CorpusRefusal | { count: 0 }): Promise<boolean> {
  const signer = readR2SignerEnv();
  const written = signer ? await putCorpusRefusalJson(signer, workspaceKey, corpusId, refusal) : null;
  if (written?.ok) return true;
  console.error(JSON.stringify({ event: "corpus_reduce_refusal_unsaved", workspaceKey, corpusId,
    code: written?.code ?? "SIGNER_NOT_CONFIGURED" }));
  return false;
}

/** The corpus answered: it starts from zero again. */
export async function clearCorpusRefusal(candidate: CorpusCandidate): Promise<void> {
  await write(candidate, { count: 0 });
}

/** Counts one refusal. The log line and the alert of a block go out only with the write that first records it. */
export async function noteCorpusRefusal(
  candidate: CorpusCandidate,
  previous: CorpusRefusal | null | undefined,
  code: string,
  now = Date.now(),
): Promise<void> {
  if (previous === undefined) return;
  const next = nextRefusal(previous, code, now);
  if (!await write(candidate, next) || previous?.blockedAt || !next.blockedAt) return;
  const { workspaceKey, corpusId } = candidate;
  console.error(JSON.stringify({ event: "corpus_reduce_blocked", workspaceKey, corpusId, code, count: next.count }));
  await alertCorpusReduceBlocked({ workspaceKey, corpusId, code, count: next.count, blockedAt: next.blockedAt }, now);
}
