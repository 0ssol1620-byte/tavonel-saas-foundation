import type { JobAuthority, LedgerPort } from "./compile-job-v35";

/*
  W35-08c request A2: enumerating the open intents on a point-lookup ledger.

  The settlement sweeper (`sweepOrphans`) looks for money nobody will ever settle: a reservation whose creation died before the job existed, a
  stopped job nobody read the status of, a unit left open on a job the store already ended. It needs the KEYS of the unsettled intents. The SQL
  ledger never enumerates (a scan is refused), so the list comes from a read-only query that lists keys only:

    openIntentKeys({ after, limit, workspaceKey })   keyset-paginated, ascending (C collation), tenant-filterable, at most 500 per page;
                                                      \`next\` is the cursor for the following page or null at the end.

  Cost. The database answers from partial indexes over the UNSETTLED rows only (\`where settlement is null\`), so a page costs the page, not the ledger:
  at 100 000 jobs of which a few hundred are open it reads a few hundred index entries. Tenant-safety. The list holds keys (opaque hashes), nothing of the
  request or the approval; the function is executable by service_role only; a workspace filter returns that workspace's intents and nothing else.
*/

export type OpenIntentKeysQuery = {
  /** The cursor: the last key of the previous page. */
  after?: string | null;
  /** 1..500 (default 100). */
  limit?: number;
  /** Only the intents of this workspace. */
  workspaceKey?: string;
  /** One page, no cursor: the unbound and the stopped intents first (what a sweep can act on), then the running ones. Used by the keyless sweeper. */
  actionableFirst?: boolean;
};
export type OpenIntentKeysPage = { keys: string[]; next: string | null };
export type KeyedLedgerPort = LedgerPort & { openIntentKeys(query?: OpenIntentKeysQuery): Promise<OpenIntentKeysPage> };

export const OPEN_KEYS_MAX_PAGE = 500;
export const OPEN_KEYS_DEFAULT_PAGE = 100;

/** The same reading of a query on every port: nonsense is ignored, never raised on. */
export function normalizeOpenKeysQuery(query: OpenIntentKeysQuery | undefined): { after: string | null; limit: number; workspaceKey: string | null; actionableFirst: boolean } {
  const q = (query ?? {}) as Record<string, unknown>;
  const limit = typeof q.limit === "number" && Number.isFinite(q.limit) ? Math.min(Math.max(Math.floor(q.limit), 1), OPEN_KEYS_MAX_PAGE) : OPEN_KEYS_DEFAULT_PAGE;
  return {
    after: typeof q.after === "string" && q.after !== "" ? q.after : null,
    limit,
    workspaceKey: typeof q.workspaceKey === "string" ? q.workspaceKey : null,
    actionableFirst: q.actionableFirst === true,
  };
}

const byCode = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0); // UTF-16 code unit order = the database's "C" collation for the ASCII keys

/**
 * The same capability on a ledger that CAN enumerate (the in-memory port): the reference the SQL list is tested against.
 * A ledger that already has `openIntentKeys` is returned as it is.
 */
export function withOpenIntentKeys(ledger: LedgerPort): KeyedLedgerPort {
  if (typeof (ledger as Partial<KeyedLedgerPort>).openIntentKeys === "function") return ledger as KeyedLedgerPort;
  return {
    transact: (fn) => ledger.transact(fn),
    async openIntentKeys(query) {
      const q = normalizeOpenKeysQuery(query);
      const rows = await ledger.transact((s) => Object.values(s.intents)
        .filter((i) => !i.settlement && (q.workspaceKey === null || i.workspaceKey === q.workspaceKey))
        .map((i) => ({ key: i.logicalKey, actionable: !i.jobId || !!i.heldCode || !!i.failCode || i.cancelRequested === true || i.candidateDigest !== null })));
      if (q.actionableFirst) {
        const keys = [...rows.filter((r) => r.actionable).map((r) => r.key).sort(byCode), ...rows.filter((r) => !r.actionable).map((r) => r.key).sort(byCode)].slice(0, q.limit);
        return { keys, next: null };
      }
      const ordered = rows.map((r) => r.key).sort(byCode).filter((key) => q.after === null || key > q.after);
      const keys = ordered.slice(0, q.limit);
      return { keys, next: ordered.length > q.limit ? keys[keys.length - 1]! : null };
    },
  };
}

export type SweepOpenResult = Awaited<ReturnType<JobAuthority["sweepOrphans"]>> & { scanned: number; next: string | null };

/**
 * Sweep every unsettled intent page by page: list a page of keys, hand it to the authority's `sweepOrphans({ keys })`, aggregate. Stops after
 * `maxPages` and returns the cursor to continue from (`next`), or null when the end was reached. Idempotent: a second sweep, or a concurrent one,
 * finds the work done (the ledger's settlement is once-only), so running several sweepers is safe.
 */
export async function sweepOpenIntents(
  authority: Pick<JobAuthority, "sweepOrphans">,
  ledger: Pick<KeyedLedgerPort, "openIntentKeys">,
  options: { nowMs?: number; graceMs?: number; pageSize?: number; maxPages?: number; after?: string | null; workspaceKey?: string } = {},
): Promise<SweepOpenResult> {
  const pageSize = Math.min(Math.max(1, Math.floor(options.pageSize ?? OPEN_KEYS_DEFAULT_PAGE) || 1), OPEN_KEYS_MAX_PAGE);
  const maxPages = Math.max(1, Math.floor(options.maxPages ?? 5) || 1);
  const actions: SweepOpenResult["actions"] = [];
  let skipped = 0;
  let scanned = 0;
  let after = options.after ?? null;
  for (let page = 0; page < maxPages; page += 1) {
    const listed = await ledger.openIntentKeys({ after, limit: pageSize, workspaceKey: options.workspaceKey });
    if (listed.keys.length > 0) {
      const swept = await authority.sweepOrphans({ nowMs: options.nowMs, graceMs: options.graceMs, keys: listed.keys, limit: pageSize });
      scanned += listed.keys.length;
      if (!swept.ok) return { ...swept, actions: [...actions, ...swept.actions], skipped: skipped + swept.skipped, scanned, next: after };
      actions.push(...swept.actions);
      skipped += swept.skipped;
    }
    after = listed.next;
    if (after === null) return { ok: true, code: "OK", actions, skipped, scanned, next: null };
  }
  return { ok: true, code: "OK", actions, skipped, scanned, next: after };
}
