import { isDeepStrictEqual } from "node:util";
import type { ApprovalRecord } from "./compile-job-approval";
import type { Intent, LedgerEntry, LedgerPort, LedgerState } from "./compile-job-v35";

/*
  W35-08b: the SQL `LedgerPort`. The W35-08 controller hands `transact` a pure function over the whole ledger
  state; this adapter keeps that contract and moves the durability and the exclusion into the database:

    load   one STABLE statement  -> { version, approvals, clientKeys, intents, entries }   (one snapshot)
    run    fn(draft) in JS       -> a diff (what fn changed)
    apply  ONE SQL function call -> ONE transaction: FOR UPDATE on the gate row, version compare-and-set, then
                                    inserts/updates that the table constraints and triggers police

  Two writers that loaded the same version cannot both commit: the second gets 40001 LEDGER_STALE, reloads and
  re-runs `fn` on the committed state -- which is where "the approval is already consumed" and "this logical job
  already exists" become the ordinary idempotent answers. A unique violation (23505) is mapped the same way: it
  means somebody committed the same row first, so reload and answer from what is there; it is never surfaced as
  an error unless it keeps happening. A throw inside `fn` writes nothing. Crashing anywhere leaves either the
  whole diff committed or none of it (it is a single SQL call).

  `LedgerRpc` is the only thing the database layer must provide: two calls, matching two service_role RPCs.
  Tests give it PGlite; production would give it supabase-js `rpc` (NOT built or assessed here).
  ponytail: the whole ledger is loaded per call and one writer commits at a time. The upgrade is a keyed port.
*/

export type LedgerRpc = {
  load(): Promise<unknown>;
  apply(expectedVersion: number, diff: LedgerDiff): Promise<unknown>;
};

export type LedgerDiff = {
  approvalsInsert: ApprovalRecord[];
  approvalsConsume: Array<{ tokenHash: string; consumedBy: string }>;
  intentsInsert: Intent[];
  intentsUpdate: Intent[];
  clientKeysInsert: Array<{ scopedKey: string; principal: string; digest: string }>;
  clientKeysDelete: string[];
  entriesInsert: Array<Pick<LedgerEntry, "logicalKey" | "kind" | "units" | "ref">>;
};

export class LedgerContentionError extends Error {
  constructor(public readonly attempts: number, public readonly last: unknown) { super(`LEDGER_CONTENTION after ${attempts} attempts`, { cause: last }); }
}
/** A function handed to `transact` changed something the database never lets change (identity, an approved field, a row's removal). */
export class LedgerUnsupportedMutation extends Error {}

type Loaded = { version: number; approvals: ApprovalRecord[]; clientKeys: Array<{ scopedKey: string; principal: string; digest: string }>; intents: Intent[]; entries: LedgerEntry[] };

const SQLSTATE_RETRY = new Set(["40001", "40P01", "23505"]);
const sqlstate = (error: unknown): string | null => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : null;
};

export function hydrate(loaded: Loaded): LedgerState {
  const state: LedgerState = { approvals: {}, clientKeys: {}, intents: {}, jobOwner: {}, entries: [] };
  for (const approval of loaded.approvals) state.approvals[approval.tokenHash] = approval;
  for (const pin of loaded.clientKeys) state.clientKeys[pin.scopedKey] = { digest: pin.digest, principal: pin.principal };
  for (const intent of loaded.intents) {
    state.intents[intent.logicalKey] = intent;
    if (intent.jobId) state.jobOwner[intent.jobId] = intent.logicalKey;
  }
  state.entries = loaded.entries;
  return state;
}

const IMMUTABLE_INTENT_FIELDS = [
  "logicalKey", "principal", "requestDigest", "approvalTokenHash", "binding", "workspaceKey", "documentIds", "acceptedUnits", "capUnits",
  "authorizationRevision", "connectorViewerEnabled",
] as const satisfies ReadonlyArray<keyof Intent>;

/** What `after` changed relative to `before`. Anything that is not an append, a first-write or a forward move is refused here, before SQL. */
export function diffLedgerState(before: LedgerState, after: LedgerState): LedgerDiff {
  const diff: LedgerDiff = { approvalsInsert: [], approvalsConsume: [], intentsInsert: [], intentsUpdate: [], clientKeysInsert: [], clientKeysDelete: [], entriesInsert: [] };
  for (const token of Object.keys(before.approvals)) if (!(token in after.approvals)) throw new LedgerUnsupportedMutation("an approval was removed");
  for (const [token, record] of Object.entries(after.approvals)) {
    const prior = before.approvals[token];
    if (!prior) { diff.approvalsInsert.push(record); continue; }
    if (isDeepStrictEqual(prior, record)) continue;
    if (prior.state === "issued" && record.state === "consumed" && record.consumedBy
      && isDeepStrictEqual({ ...prior, state: "x", consumedBy: null }, { ...record, state: "x", consumedBy: null })) diff.approvalsConsume.push({ tokenHash: token, consumedBy: record.consumedBy });
    else throw new LedgerUnsupportedMutation("an approval changed other than issued -> consumed");
  }
  for (const key of Object.keys(before.intents)) if (!(key in after.intents)) throw new LedgerUnsupportedMutation("an intent was removed");
  for (const [key, intent] of Object.entries(after.intents)) {
    const prior = before.intents[key];
    if (!prior) { diff.intentsInsert.push(intent); continue; }
    if (isDeepStrictEqual(prior, intent)) continue;
    for (const field of IMMUTABLE_INTENT_FIELDS) if (!isDeepStrictEqual(prior[field], intent[field])) throw new LedgerUnsupportedMutation(`intent field ${field} changed`);
    diff.intentsUpdate.push(intent);
  }
  for (const [scopedKey, pin] of Object.entries(before.clientKeys)) {
    const next = after.clientKeys[scopedKey];
    if (!next) diff.clientKeysDelete.push(scopedKey);
    else if (!isDeepStrictEqual(pin, next)) throw new LedgerUnsupportedMutation("a client key pin changed its digest");
  }
  for (const [scopedKey, pin] of Object.entries(after.clientKeys)) if (!(scopedKey in before.clientKeys)) diff.clientKeysInsert.push({ scopedKey, principal: pin.principal, digest: pin.digest });
  if (after.entries.length < before.entries.length || !isDeepStrictEqual(after.entries.slice(0, before.entries.length), before.entries)) throw new LedgerUnsupportedMutation("ledger entries are append-only");
  for (const entry of after.entries.slice(before.entries.length)) diff.entriesInsert.push({ logicalKey: entry.logicalKey, kind: entry.kind, units: entry.units, ref: entry.ref });
  return diff;
}

const isEmpty = (diff: LedgerDiff) => Object.values(diff).every((part) => part.length === 0);

export function createSqlLedger(rpc: LedgerRpc, options: { maxAttempts?: number; /** Pause before a retry, in ms. Default: random up to 4 ms per attempt, so racing writers spread out. */ backoffMs?: (attempt: number) => number; /** Test seam: runs after `fn` produced a diff and before it is sent. */ beforeApply?: (attempt: number, diff: LedgerDiff) => Promise<void> } = {}): LedgerPort {
  const maxAttempts = options.maxAttempts ?? 24;
  const backoff = options.backoffMs ?? ((attempt: number) => Math.random() * 4 * attempt);
  return {
    async transact<T>(fn: (state: LedgerState) => T): Promise<T> {
      let last: unknown;
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        const loaded = await rpc.load() as Loaded;
        const before = hydrate(loaded);
        const draft = structuredClone(before);
        const result = fn(draft); // a throw leaves nothing behind
        const diff = diffLedgerState(before, draft);
        if (isEmpty(diff)) return result;
        await options.beforeApply?.(attempt, diff);
        try {
          await rpc.apply(loaded.version, diff);
          return result;
        } catch (error) {
          const code = sqlstate(error);
          if (code === null || !SQLSTATE_RETRY.has(code)) throw error;
          last = error; // somebody committed first: reload, and the same function now answers from what they wrote
          await new Promise((done) => setTimeout(done, backoff(attempt)));
        }
      }
      throw new LedgerContentionError(maxAttempts, last);
    },
  };
}

// ---- revocation / consume-once marks ----------------------------------------------------------------------------

export type TombstoneRpc = {
  record(kind: TombstoneKind, refHash: string, workspaceKey: string | null, reason: string): Promise<boolean>;
  exists(kind: TombstoneKind, refHash: string): Promise<boolean>;
};
export type TombstoneKind = "token_jti" | "auth_code" | "approval_token" | "job";

/**
 * Durable revocation and consume-once marks. `revoke` and `consumeOnce` answer the FIRST outcome on every retry;
 * `isRevoked` THROWS when the database cannot answer, so a caller that does not catch it fails closed.
 */
export function createSqlTombstones(rpc: TombstoneRpc) {
  return {
    /** True when this call wrote the mark, false when it was already there. Never an error for the repeat. */
    revoke: (kind: TombstoneKind, refHash: string, reason: string, workspaceKey: string | null = null) => rpc.record(kind, refHash, workspaceKey, reason),
    consumeOnce: (kind: TombstoneKind, refHash: string, reason = "CONSUMED", workspaceKey: string | null = null) => rpc.record(kind, refHash, workspaceKey, reason),
    isRevoked: (kind: TombstoneKind, refHash: string) => rpc.exists(kind, refHash),
  };
}
