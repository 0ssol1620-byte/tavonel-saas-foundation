import { isDeepStrictEqual } from "node:util";
import type { ApprovalRecord } from "./compile-job-approval";
import { type Intent, JOB_OPERATION, type LedgerEntry, type LedgerState } from "./compile-job-v35";
import { sha256 } from "./native-world-reduction-contract";
import { type KeyedLedgerPort, type OpenIntentKeysPage, type OpenIntentKeysQuery, normalizeOpenKeysQuery } from "./compile-job-ledger-keys";

/*
  W35-08b: the SQL `LedgerPort`. The W35-08 controller hands `transact` a pure function over the ledger state; this
  adapter keeps that contract and moves durability and exclusion into the database, WITHOUT ever reading the whole ledger:

    discover  run fn on a draft whose maps are Proxies over the rows loaded so far. A read of a row that is not loaded
              yet is recorded as a miss (and answers "absent"); when the run ends with misses, ONE batched
              `load_foundation_job_ledger_rows` call fetches exactly those rows (and every ledger entry of each intent
              it fetched), and fn runs again. A run with no new miss is the answer: it saw every row it asked for.
    apply     ONE SQL call = ONE transaction: it takes FOR UPDATE on every row fn READ (fixed order, row_version must be
              unchanged, else 40001 LEDGER_STALE), then applies the diff; constraints and triggers police the rest.

  So the cost of a call is the rows it touches (a handful of primary-key or unique-index probes), not the ledger size, and
  writers on unrelated rows never conflict. On 40001 / 40P01 / 23505 somebody committed first: drop the cache, run again on
  what is committed -- which is where "the approval is already consumed" and "this logical job already exists" become the
  ordinary idempotent answers. A throw inside `fn` writes nothing; a crash leaves the whole diff or none of it.

  What the Proxy approach assumes about the controller (all verified by the differential test, 632 scenarios):
    - every key fn reads is a point lookup (`state.intents[key]`, `state.approvals[hash]`, `state.clientKeys[scoped]`,
      `state.jobOwner[jobId]`); nothing enumerates intents, approvals or jobOwner (enumerating them THROWS);
    - `state.entries` is read only for logical keys whose intent fn also read (it holds exactly the entries of the intents
      loaded so far);
    - the one enumeration is `Object.entries(state.clientKeys)` in the pin eviction, which keeps only pins that have NO
      logical job; the adapter therefore exposes, per principal in play, exactly the never-tied pins (bounded by the
      controller's own cap of rejected pins per principal), which yields the same eviction.
  A keyed LedgerPort in W35-08 would make this explicit instead of inferred (evidence request R1).

  `LedgerRpc` is the only thing the database layer must provide: two calls, matching two service_role RPCs. Tests give it
  PGlite and a throwaway local PostgreSQL through psql; production would give it supabase-js `rpc` (NOT built or assessed).
*/

export type LoadRequest = { approvals: string[]; intents: string[]; jobs: string[]; clientKeys: string[]; pinPrincipals: string[] };
type Versioned<T> = T & { rowVersion: number };
export type Pin = { scopedKey: string; principal: string; digest: string; tied: boolean; pinSeq: number };
export type LoadedRows = {
  approvals: Array<Versioned<ApprovalRecord>>; intents: Array<Versioned<Intent>>; entries: LedgerEntry[]; clientKeys: Pin[]; untiedPins: Pin[];
};
export type ReadSet = { approvals: Array<{ key: string; version: number }>; intents: Array<{ key: string; version: number }> };
export type LedgerRpc = {
  load(request: LoadRequest): Promise<LoadedRows>;
  apply(reads: ReadSet, diff: LedgerDiff): Promise<unknown>;
  /** W35-08c A2: the keys of the unsettled intents (a read-only, paginated, tenant-filterable list). Optional: a ledger built without it cannot enumerate. */
  openIntentKeys?(query: OpenIntentKeysQuery): Promise<OpenIntentKeysPage>;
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
/** A function asked for something a point-lookup ledger cannot answer (enumerating intents, approvals or job owners). */
export class LedgerUnsupportedAccess extends Error {}
export class LedgerUnresolvedReads extends Error {}

const SQLSTATE_RETRY = new Set(["40001", "40P01", "23505"]);
const sqlstate = (error: unknown): string | null => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : null;
};
const logicalKeyOf = (principal: string, digest: string) => sha256(`${principal}\n${JOB_OPERATION}\n${digest}`);
const MAX_DISCOVERY_ROUNDS = 8;

const IMMUTABLE_INTENT_FIELDS = [
  "logicalKey", "principal", "requestDigest", "approvalTokenHash", "binding", "workspaceKey", "documentIds", "acceptedUnits", "capUnits",
  "authorizationRevision", "connectorViewerEnabled",
] as const satisfies ReadonlyArray<keyof Intent>;

const strip = <T extends { rowVersion?: number }>(row: T): Omit<T, "rowVersion"> => { const { rowVersion: _ignored, ...rest } = row; return rest; };
type Table<T> = Record<string, T>;
const table = <T>(): Table<T> => Object.create(null) as Table<T>;

/** Everything loaded so far in one attempt, and what is known to be absent. Rebuilt from nothing on every attempt. */
class Cache {
  approvals = new Map<string, Versioned<ApprovalRecord>>(); noApproval = new Set<string>();
  intents = new Map<string, Versioned<Intent>>(); noIntent = new Set<string>();
  jobs = new Map<string, string>(); noJob = new Set<string>();
  pins = new Map<string, Pin>(); noPin = new Set<string>();
  entries = new Map<string, LedgerEntry[]>();
  pinPrincipals = new Set<string>();
  /** The bounded list of open intents the keyless sweeper enumerates, once fetched in this attempt (null = not asked yet). */
  openKeys: string[] | null = null;

  absorb(rows: LoadedRows, asked: LoadRequest) {
    for (const row of rows.approvals) this.approvals.set(row.tokenHash, row);
    for (const key of asked.approvals) if (!this.approvals.has(key)) this.noApproval.add(key);
    for (const row of rows.intents) { this.intents.set(row.logicalKey, row); if (row.jobId) this.jobs.set(row.jobId, row.logicalKey); this.entries.set(row.logicalKey, []); }
    for (const entry of rows.entries) this.entries.get(entry.logicalKey)?.push(entry);
    for (const key of asked.intents) if (!this.intents.has(key)) this.noIntent.add(key);
    for (const job of asked.jobs) if (!this.jobs.has(job)) this.noJob.add(job);
    for (const pin of [...rows.clientKeys, ...rows.untiedPins]) this.pins.set(pin.scopedKey, pin);
    for (const key of asked.clientKeys) if (!this.pins.has(key)) this.noPin.add(key);
    for (const principal of asked.pinPrincipals) this.pinPrincipals.add(principal);
    // A pin that has no logical job says so: the intent it would point at is known to be absent, so the eviction pass does not ask.
    for (const pin of rows.untiedPins) { const key = logicalKeyOf(pin.principal, pin.digest); if (!this.intents.has(key)) this.noIntent.add(key); }
  }
}

type Misses = { [K in keyof LoadRequest]: Set<string> };
type Draft = { state: LedgerState; misses: Misses; readSet: () => ReadSet; diff: () => LedgerDiff; wantsIntentEnumeration: () => boolean };

function draftOf(cache: Cache, enumerateIntents: boolean): Draft {
  let wantsEnumeration = false;
  const misses: Misses = { approvals: new Set(), intents: new Set(), jobs: new Set(), clientKeys: new Set(), pinPrincipals: new Set() };
  const touched = { approvals: new Set<string>(), intents: new Set<string>() };

  const approvals = table<ApprovalRecord>();
  const approvalsOrig = new Map<string, ApprovalRecord>();
  for (const [key, row] of cache.approvals) { approvals[key] = structuredClone(strip(row)); approvalsOrig.set(key, structuredClone(strip(row))); }
  const intents = table<Intent>();
  const intentsOrig = new Map<string, Intent>();
  for (const [key, row] of cache.intents) { intents[key] = structuredClone(strip(row)); intentsOrig.set(key, structuredClone(strip(row))); }
  const jobOwner = table<string>();
  for (const [job, key] of cache.jobs) jobOwner[job] = key;
  const clientKeys = table<{ digest: string; principal: string }>();
  const pinsOrig = new Map<string, { digest: string; principal: string }>();
  for (const pin of [...cache.pins.values()].sort((a, b) => a.pinSeq - b.pinSeq)) { clientKeys[pin.scopedKey] = { digest: pin.digest, principal: pin.principal }; pinsOrig.set(pin.scopedKey, { digest: pin.digest, principal: pin.principal }); }
  const entries: LedgerEntry[] = [...cache.entries.values()].flat().sort((a, b) => a.seq - b.seq).map((e) => ({ ...e }));
  const entriesOrig = entries.map((e) => ({ ...e }));

  const guard = <T>(kind: "approvals" | "intents" | "jobs" | "clientKeys", rows: Table<T>): Table<T> => new Proxy(rows, {
    get(target, prop, receiver) {
      if (typeof prop !== "string") return Reflect.get(target, prop, receiver);
      return read(kind, target, prop);
    },
    has(target, prop) {
      if (typeof prop !== "string") return Reflect.has(target, prop);
      read(kind, target, prop);
      return Object.hasOwn(target, prop);
    },
    deleteProperty(target, prop) {
      if (typeof prop !== "string") return Reflect.deleteProperty(target, prop);
      // Only a pin may be removed (eviction); the rows the database never lets go are refused here, loaded or not.
      if (kind !== "clientKeys") throw new LedgerUnsupportedMutation(`${kind} rows are never removed`);
      read(kind, target, prop);
      return Reflect.deleteProperty(target, prop);
    },
    ownKeys(target) {
      if (kind === "intents" && enumerateIntents) {
        // The keyless sweeper: a bounded page of the UNSETTLED intents (never the whole ledger). Ask for it once; the next round lists what was loaded.
        if (cache.openKeys === null) wantsEnumeration = true;
        return Reflect.ownKeys(target);
      }
      if (kind !== "clientKeys") throw new LedgerUnsupportedAccess(`enumerating ${kind} is not possible on a point-lookup ledger`);
      // Eviction enumerates the pins. Ask for the never-tied pins of every principal that is in play.
      for (const pin of Object.values(target as Table<{ principal: string }>)) if (!cache.pinPrincipals.has(pin.principal)) misses.pinPrincipals.add(pin.principal);
      return Reflect.ownKeys(target);
    },
  });
  function read<T>(kind: "approvals" | "intents" | "jobs" | "clientKeys", target: Table<T>, key: string): T | undefined {
    if (Object.hasOwn(target, key)) {
      if (kind === "approvals" && cache.approvals.has(key)) touched.approvals.add(key);
      if (kind === "intents" && cache.intents.has(key)) touched.intents.add(key);
      return target[key];
    }
    const known = kind === "approvals" ? cache.approvals.has(key) || cache.noApproval.has(key)
      : kind === "intents" ? cache.intents.has(key) || cache.noIntent.has(key)
        : kind === "jobs" ? cache.jobs.has(key) || cache.noJob.has(key) : cache.pins.has(key) || cache.noPin.has(key);
    if (!known) misses[kind].add(key);
    return undefined;
  }

  const state: LedgerState = { approvals: guard("approvals", approvals), clientKeys: guard("clientKeys", clientKeys), intents: guard("intents", intents), jobOwner: guard("jobs", jobOwner), entries };

  const diff = (): LedgerDiff => {
    const out: LedgerDiff = { approvalsInsert: [], approvalsConsume: [], intentsInsert: [], intentsUpdate: [], clientKeysInsert: [], clientKeysDelete: [], entriesInsert: [] };
    for (const key of approvalsOrig.keys()) if (!Object.hasOwn(approvals, key)) throw new LedgerUnsupportedMutation("an approval was removed");
    for (const [key, record] of Object.entries(approvals)) {
      const prior = approvalsOrig.get(key);
      if (!prior) { out.approvalsInsert.push(record); continue; }
      if (isDeepStrictEqual(prior, record)) continue;
      if (prior.state === "issued" && record.state === "consumed" && record.consumedBy
        && isDeepStrictEqual({ ...prior, state: "x", consumedBy: null }, { ...record, state: "x", consumedBy: null })) out.approvalsConsume.push({ tokenHash: key, consumedBy: record.consumedBy });
      else throw new LedgerUnsupportedMutation("an approval changed other than issued -> consumed");
    }
    for (const key of intentsOrig.keys()) if (!Object.hasOwn(intents, key)) throw new LedgerUnsupportedMutation("an intent was removed");
    for (const [key, intent] of Object.entries(intents)) {
      const prior = intentsOrig.get(key);
      if (!prior) { out.intentsInsert.push(intent); continue; }
      if (isDeepStrictEqual(prior, intent)) continue;
      for (const field of IMMUTABLE_INTENT_FIELDS) if (!isDeepStrictEqual(prior[field], intent[field])) throw new LedgerUnsupportedMutation(`intent field ${field} changed`);
      out.intentsUpdate.push(intent);
    }
    // jobOwner is derived from the intents' job ids; a write there must agree with them.
    for (const [job, key] of Object.entries(jobOwner)) if (cache.jobs.get(job) !== key && intents[key]?.jobId !== job) throw new LedgerUnsupportedMutation("job owner disagrees with the intent");
    for (const [scopedKey, pin] of pinsOrig) {
      const next = Object.hasOwn(clientKeys, scopedKey) ? clientKeys[scopedKey] : undefined;
      if (!next) out.clientKeysDelete.push(scopedKey);
      else if (!isDeepStrictEqual(pin, next)) throw new LedgerUnsupportedMutation("a client key pin changed its digest");
    }
    for (const [scopedKey, pin] of Object.entries(clientKeys)) if (!pinsOrig.has(scopedKey)) out.clientKeysInsert.push({ scopedKey, principal: pin.principal, digest: pin.digest });
    if (entries.length < entriesOrig.length || !isDeepStrictEqual(entries.slice(0, entriesOrig.length), entriesOrig)) throw new LedgerUnsupportedMutation("ledger entries are append-only");
    for (const entry of entries.slice(entriesOrig.length)) {
      if (!cache.intents.has(entry.logicalKey) && !Object.hasOwn(intents, entry.logicalKey)) throw new LedgerUnsupportedMutation("an entry was charged to an intent that was never read");
      out.entriesInsert.push({ logicalKey: entry.logicalKey, kind: entry.kind, units: entry.units, ref: entry.ref });
    }
    return out;
  };

  const readSet = (): ReadSet => {
    const intentKeys = new Set(touched.intents);
    for (const intent of Object.values(intents)) if (cache.intents.has(intent.logicalKey) && !isDeepStrictEqual(intentsOrig.get(intent.logicalKey), intent)) intentKeys.add(intent.logicalKey);
    for (const entry of entries.slice(entriesOrig.length)) if (cache.intents.has(entry.logicalKey)) intentKeys.add(entry.logicalKey);
    return {
      approvals: [...touched.approvals].sort().map((key) => ({ key, version: cache.approvals.get(key)!.rowVersion })),
      intents: [...intentKeys].sort().map((key) => ({ key, version: cache.intents.get(key)!.rowVersion })),
    };
  };

  return { state, misses, readSet, diff, wantsIntentEnumeration: () => wantsEnumeration };
}

const asRequest = (m: Misses): LoadRequest => ({
  approvals: [...m.approvals], intents: [...m.intents], jobs: [...m.jobs], clientKeys: [...m.clientKeys], pinPrincipals: [...m.pinPrincipals],
});
const isEmptyRequest = (m: LoadRequest) => Object.values(m).every((set: Iterable<string>) => [...set].length === 0);
const isEmptyDiff = (diff: LedgerDiff) => Object.values(diff).every((part) => part.length === 0);

export function createSqlLedger(rpc: LedgerRpc, options: { maxAttempts?: number; /**
   * Let a function enumerate `state.intents` (the settlement sweeper does, without `keys`): it then sees a BOUNDED page (`limit`, default 500, actionable
   * first: unbound and stopped intents before running ones) of UNSETTLED intents, never a settled one and never the whole ledger. Off by default: a scan is
   * refused (LedgerUnsupportedAccess), so nothing but the sweeper can mistake a page for the ledger. The production factory turns it on.
   */ boundedIntentEnumeration?: boolean | { limit?: number }; /** Pause before a retry, in ms. Default: random up to 4 ms per attempt, so racing writers spread out. */ backoffMs?: (attempt: number) => number;
  /** Test seam: runs after `fn` produced a diff and before it is sent. */ beforeApply?: (attempt: number, diff: LedgerDiff, reads: ReadSet) => Promise<void> } = {}): KeyedLedgerPort {
  const maxAttempts = options.maxAttempts ?? 24;
  const enumeration = options.boundedIntentEnumeration ? (typeof options.boundedIntentEnumeration === "object" ? options.boundedIntentEnumeration : {}) : null;
  const enumerationLimit = Math.min(Math.max(1, Math.floor(enumeration?.limit ?? 500) || 1), 500);
  const backoff = options.backoffMs ?? ((attempt: number) => Math.random() * 4 * attempt);
  return {
    async openIntentKeys(query) {
      if (typeof rpc.openIntentKeys !== "function") throw new LedgerUnsupportedAccess("this ledger RPC has no openIntentKeys: the open intents cannot be listed");
      const q = normalizeOpenKeysQuery(query);
      const page = await rpc.openIntentKeys({ after: q.after, limit: q.limit, ...(q.workspaceKey !== null ? { workspaceKey: q.workspaceKey } : {}), ...(q.actionableFirst ? { actionableFirst: true } : {}) });
      if (!page || !Array.isArray(page.keys) || !page.keys.every((k) => typeof k === "string") || (page.next !== null && typeof page.next !== "string")) throw new LedgerUnsupportedAccess("openIntentKeys answered with something that is not a page of keys");
      return { keys: page.keys, next: page.next };
    },
    async transact<T>(fn: (state: LedgerState) => T): Promise<T> {
      let last: unknown;
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        const cache = new Cache();
        let settled: { draft: Draft; result: T | undefined; thrown: { error: unknown } | null } | null = null;
        for (let round = 0; round < MAX_DISCOVERY_ROUNDS && !settled; round += 1) {
          const draft = draftOf(cache, enumeration !== null);
          let result: T | undefined;
          let thrown: { error: unknown } | null = null;
          try { result = fn(draft.state); } catch (error) { thrown = { error }; }
          const need = asRequest(draft.misses);
          const enumerating = draft.wantsIntentEnumeration() && cache.openKeys === null;
          if (isEmptyRequest(need) && !enumerating) { settled = { draft, result, thrown }; break; }
          if (enumerating) {
            if (typeof rpc.openIntentKeys !== "function") throw new LedgerUnsupportedAccess("enumerating intents needs a ledger RPC with openIntentKeys");
            const page = await rpc.openIntentKeys({ limit: enumerationLimit, actionableFirst: true });
            cache.openKeys = page.keys;
            for (const key of page.keys) if (!cache.intents.has(key) && !need.intents.includes(key)) need.intents.push(key);
          }
          if (!isEmptyRequest(need)) cache.absorb(await rpc.load(need), need);
        }
        if (!settled) throw new LedgerUnresolvedReads(`function still asked for unloaded rows after ${MAX_DISCOVERY_ROUNDS} rounds`);
        if (settled.thrown) throw settled.thrown.error; // a throw leaves nothing behind
        const diff = settled.draft.diff();
        if (isEmptyDiff(diff)) return settled.result as T;
        const reads = settled.draft.readSet();
        await options.beforeApply?.(attempt, diff, reads);
        try {
          await rpc.apply(reads, diff);
          return settled.result as T;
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
