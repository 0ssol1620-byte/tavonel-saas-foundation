import { createHash, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { bindApproval, issueApproval } from "./compile-job-approval";
import { type AuthorityPort, type JobAuthority, type JobStorePort, type LedgerPort, createJobAuthority, storeApproval } from "./compile-job-v35";
import { ACTOR, Crasher, FakeStore, type Sql, doc, sqlOf } from "./compile-job-ledger-sql-testkit";
import { type PolicyEpochReader, type PolicyEpochRpcClient, POLICY_EPOCH_RPC } from "./workspace-policy-epoch";

/*
  TEST SUPPORT ONLY (W35-08d). The workspace policy-epoch migration (a draft), the membership tables it hangs on, and a database client for the
  reader over any SQL connection (PGlite, or the psql session of the optional real-PostgreSQL suites).
*/

export const EPOCH_UP = resolve(import.meta.dirname, "../../supabase/migrations/20261201200000_v35_workspace_policy_epoch.sql");
export const EPOCH_DOWN = resolve(import.meta.dirname, "../../supabase/drafts/rollback-20261201200000-v35-workspace-policy-epoch.sql");
export const MEMBERSHIP_UP = resolve(import.meta.dirname, "../../supabase/migrations/20260920110000_workspace_membership_control_plane.sql");

/** Supabase's `auth.users` is not part of this repository's migrations; the membership migration reads id, email, created_at and raw_user_meta_data of it. */
export const AUTH_SQL = "create schema if not exists auth; create table if not exists auth.users (id uuid primary key, email text, created_at timestamptz not null default now(), raw_user_meta_data jsonb not null default '{}'::jsonb);";

const run = async (db: Sql, sql: string) => { try { return await db.exec(sql); } catch (error) { await db.exec("rollback").catch(() => undefined); throw error; } };
export const applyMembershipUp = async (db: Sql) => { await db.exec(AUTH_SQL); await run(db, sqlOf(MEMBERSHIP_UP)); };
export const applyEpochUp = (db: Sql, edit?: (sql: string) => string) => run(db, sqlOf(EPOCH_UP, edit));
export const applyEpochDown = (db: Sql) => run(db, sqlOf(EPOCH_DOWN));

export const newUser = async (db: Sql): Promise<string> => { const id = randomUUID(); await db.query("insert into auth.users (id) values ($1)", [id]); return id; };

export async function addWorkspace(db: Sql, key: string, owner?: string): Promise<string> {
  const user = owner ?? await newUser(db);
  await db.query("insert into public.foundation_workspaces (workspace_key, display_name, created_by) values ($1, $2, $3)", [key, `w ${key}`, user]);
  return user;
}
export async function addMember(db: Sql, key: string, user: string, role: "owner" | "admin" | "member" = "member", state: "active" | "revoked" = "active") {
  await db.query(
    `insert into public.foundation_workspace_members (workspace_key, user_id, role, state, accepted_at, revoked_at) values ($1, $2, $3, $4, now(), case when $4 = 'revoked' then now() end)`,
    [key, user, role, state]);
}
/** The epoch straight from the table (superuser, test only), independent of the reader function. */
export async function epochRow(db: Sql, key: string): Promise<{ epoch: number; reason: string } | null> {
  const rows = (await db.query<{ epoch: string | number | bigint; last_reason: string }>("select epoch, last_reason from public.foundation_workspace_policy_epochs where workspace_key = $1", [key])).rows;
  return rows[0] ? { epoch: Number(rows[0].epoch), reason: rows[0].last_reason } : null;
}
export const bumpPolicyEpoch = async (db: Sql, key: string, reason = "policy_changed"): Promise<number> =>
  Number((await db.query<{ r: string | number | bigint }>("select public.bump_foundation_workspace_policy_epoch($1, $2) as r", [key, reason])).rows[0]!.r);

/**
 * The reader's database client over a SQL connection: ONLY the reader function may be called (anything else throws, so a reader that tried to write or list
 * could not run), a database error is an `error` answer with its SQLSTATE, a connection that dies is a thrown error. The SQL answer is passed as the
 * database driver gives it (a bigint may be a number, a bigint or a string depending on the driver); `asNumber` is what PostgREST does: JSON numbers.
 */
export function sqlEpochClient(db: Sql, hooks: { before?: (key: string) => Promise<void> | void; calls?: string[] } = {}): PolicyEpochRpcClient {
  return {
    async rpc(fn, args) {
      if (fn !== POLICY_EPOCH_RPC) throw new Error(`the reader may call only ${POLICY_EPOCH_RPC}, not ${fn}`);
      const key = args.p_workspace_key as string;
      hooks.calls?.push(key);
      await hooks.before?.(key);
      try {
        const rows = (await db.query<{ r: unknown }>(`select public.${POLICY_EPOCH_RPC}($1) as r`, [key])).rows;
        const raw = rows[0]?.r ?? null;
        // PostgREST serialises bigint as a JSON number.
        return { data: typeof raw === "string" && /^-?\d+$/.test(raw) ? Number(raw) : typeof raw === "bigint" ? Number(raw) : raw, error: null };
      } catch (error) {
        const e = error as { code?: string; message?: string };
        if (e && typeof e === "object" && "code" in e) return { data: null, error: { code: e.code, message: e.message } };
        throw error;
      }
    },
  };
}

// ---- a job bound to the epoch the READER reports (what a trusted approval session does in production) ------------------------------------------


const rng = (tag: string) => { let n = 0; return (size: number) => createHash("sha256").update(`${tag}:${n++}`).digest().subarray(0, size); };

/**
 * One approved plan, bound to the epoch `reader` reports for `workspace` NOW, and its job created through the real authority, with `reader` as the
 * authority's epoch source. `sourceAccess` is the only fake (the deployed permission check needs a database this test does not have).
 */
export async function createEpochBoundJob(input: {
  ledger: LedgerPort; reader: PolicyEpochReader; workspace: string; tag: string; clock: { nowMs: number }; store?: FakeStore; storePort?: JobStorePort;
  docs?: string[]; quote?: number; cap?: number; sourceAccess?: AuthorityPort["sourceAccess"]; actor?: string;
}) {
  const epoch = await input.reader(input.workspace);
  if (epoch === null) throw new Error("the reader has no epoch for this workspace: an approval cannot be bound");
  const docs = input.docs ?? [doc(1), doc(2)];
  const quote = input.quote ?? 20;
  const actor = input.actor ?? ACTOR;
  const bound = bindApproval({
    plan: { planDigest: `sha256:${createHash("sha256").update(input.tag).digest("hex")}`, quotedUnits: quote, destination: `world:${input.tag}`, workspaceKey: input.workspace, documentIds: docs, state: "AWAITING_APPROVAL" },
    session: { actorUserId: actor, policyEpoch: epoch, nowMs: input.clock.nowMs }, decision: { granted: true, costCapUnits: input.cap ?? quote * 2, ttlMs: 600_000 },
  });
  if (!bound.ok) throw new Error(bound.code);
  const issued = issueApproval(bound.binding, rng(input.tag));
  await storeApproval(input.ledger, issued.record);
  const store = input.store ?? new FakeStore();
  const storePort = input.storePort ?? store.port(new Crasher());
  const authority: AuthorityPort = { policyEpoch: input.reader, sourceAccess: input.sourceAccess ?? (async () => "allow") };
  const ctl: JobAuthority = createJobAuthority({ ledger: input.ledger, store: storePort, authority, now: () => input.clock.nowMs });
  const request = {
    principal: actor, clientKey: `client-key-${createHash("sha256").update(input.tag).digest("hex").slice(0, 24)}`, approvalToken: issued.token, presented: bound.binding,
    documentIds: docs, acceptedUnits: quote, authorizationRevision: 3, connectorViewerEnabled: false,
  };
  const created = await ctl.createJobFromApprovedPlan(request);
  return { ctl, created, jobId: created.job_id, store, epoch, binding: bound.binding, request };
}
