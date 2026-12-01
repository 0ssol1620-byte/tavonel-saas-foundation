import type { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ROLES_SQL, applyOpsUp, applyUp, makeWorld, openDb, resetLedger, sqlRpc, sqlSnapshot, ACTOR, doc } from "./compile-job-ledger-sql-testkit";
import { createSqlLedger } from "./compile-job-ledger-sql";
import { checkLedgerInvariants } from "./compile-job-v35-invariants";
import { runUnitId } from "./compile-job-run-ledger";
import {
  addMember, addWorkspace, applyEpochDown, applyEpochUp, applyMembershipUp, bumpPolicyEpoch, createEpochBoundJob, epochRow, newUser, sqlEpochClient,
} from "./workspace-policy-epoch-testkit";
import { createPolicyEpochReader } from "./workspace-policy-epoch";

/*
  W35-08d: the policy-epoch source of truth (the migration draft) and its reader, on an in-process PostgreSQL. The same checks on a real
  multi-connection PostgreSQL 17 are in workspace-policy-epoch.realpg.test.ts.
*/

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });
const quiet = () => undefined;
let db: PGlite;
beforeAll(async () => {
  db = await openDb();
  await db.exec(ROLES_SQL);
  await applyMembershipUp(db);
  // a workspace that exists BEFORE the epoch migration: the backfill must give it a row
  await addWorkspace(db, "pilot-before");
  await applyEpochUp(db);
  await applyUp(db);
  await applyOpsUp(db);
});
afterAll(async () => { await db?.close(); });

describe("the migration", () => {
  it("backfills a workspace that existed before it, at epoch 1", async () => {
    expect(await epochRow(db, "pilot-before")).toEqual({ epoch: 1, reason: "backfill" });
  });

  it("is re-applicable without losing or resetting a number", async () => {
    await addWorkspace(db, "pilot-reapply");
    await bumpPolicyEpoch(db, "pilot-reapply");
    await bumpPolicyEpoch(db, "pilot-reapply");
    await applyEpochUp(db);
    await applyEpochUp(db);
    expect((await epochRow(db, "pilot-reapply"))!.epoch).toBe(3);
  });

  it("applies, rolls back to nothing and applies again on a fresh database (up, up, down, up)", async () => {
    const fresh = await openDb();
    try {
      await fresh.exec(ROLES_SQL);
      await applyMembershipUp(fresh);
      await applyEpochUp(fresh);
      await applyEpochUp(fresh);
      const count = async () => Number((await fresh.query<{ n: number }>("select count(*)::int as n from pg_proc where pronamespace = 'public'::regnamespace and proname like '%policy_epoch%'")).rows[0]!.n);
      expect(await count()).toBe(6);
      await applyEpochDown(fresh);
      expect(await count()).toBe(0);
      expect(Number((await fresh.query<{ n: number }>("select count(*)::int as n from pg_tables where tablename = 'foundation_workspace_policy_epochs'")).rows[0]!.n)).toBe(0);
      expect(Number((await fresh.query<{ n: number }>("select count(*)::int as n from pg_trigger where tgname like 'foundation_workspace_policy_epoch%'")).rows[0]!.n)).toBe(0);
      await applyEpochUp(fresh);
      expect(await count()).toBe(6);
    } finally { await fresh.close(); }
  });

  it("the rollback refuses while an approval is still issued or a job is unsettled (the numbers would restart at 1 and could match a stale approval)", async () => {
    const fresh = await openDb();
    try {
      await fresh.exec(ROLES_SQL);
      await applyMembershipUp(fresh);
      await applyEpochUp(fresh);
      await applyUp(fresh);
      await addWorkspace(fresh, "pilot-rb");
      const ledger = createSqlLedger(sqlRpc(fresh));
      const reader = createPolicyEpochReader({ client: sqlEpochClient(fresh) });
      const clock = { nowMs: 1_000_000 };
      const made = await createEpochBoundJob({ ledger, reader, workspace: "pilot-rb", tag: "rb", clock });
      expect(made.created.code).toBe("OK"); // approval consumed, intent unsettled
      await expect(applyEpochDown(fresh)).rejects.toThrow(/rollback_refused_unsettled_job_intents_exist/);
      expect(await epochRow(fresh, "pilot-rb")).not.toBeNull(); // nothing was dropped
      // an approval that was issued and never used is refused too
      await resetLedger(fresh);
      await makeWorld({ ledger, snapshot: () => sqlSnapshot(fresh) }, { tag: "rb2" });
      await expect(applyEpochDown(fresh)).rejects.toThrow(/rollback_refused_issued_approvals_exist/);
      expect(await epochRow(fresh, "pilot-rb")).not.toBeNull();
      await resetLedger(fresh);
      await applyEpochDown(fresh); // nothing open any more: it goes through
    } finally { await fresh.close(); }
  });
});

describe("what moves the epoch", () => {
  it("a new workspace starts at 1; its first member makes 2; a role change, a revoke and a removal each add one; an irrelevant update adds nothing", async () => {
    const owner = await addWorkspace(db, "pilot-moves");
    expect(await epochRow(db, "pilot-moves")).toEqual({ epoch: 1, reason: "workspace_created" });
    await addMember(db, "pilot-moves", owner, "owner");
    expect(await epochRow(db, "pilot-moves")).toEqual({ epoch: 2, reason: "member_added" });
    const member = await newUser(db);
    await addMember(db, "pilot-moves", member, "member");
    expect((await epochRow(db, "pilot-moves"))!.epoch).toBe(3);
    await db.query("update public.foundation_workspace_members set role = 'admin' where workspace_key = 'pilot-moves' and user_id = $1", [member]);
    expect(await epochRow(db, "pilot-moves")).toEqual({ epoch: 4, reason: "member_changed" });
    await db.query("update public.foundation_workspace_members set updated_at = now() where workspace_key = 'pilot-moves' and user_id = $1", [member]);
    expect((await epochRow(db, "pilot-moves"))!.epoch).toBe(4); // nothing about permissions changed
    await db.query("update public.foundation_workspace_members set state = 'revoked', revoked_at = now() where workspace_key = 'pilot-moves' and user_id = $1", [member]);
    expect((await epochRow(db, "pilot-moves"))!.epoch).toBe(5);
    await db.query("delete from public.foundation_workspace_members where workspace_key = 'pilot-moves' and user_id = $1", [member]);
    expect(await epochRow(db, "pilot-moves")).toEqual({ epoch: 6, reason: "member_removed" });
  });

  it("a change in ANOTHER workspace never moves this one (tenant scope of every trigger)", async () => {
    await addWorkspace(db, "pilot-t1");
    await addWorkspace(db, "pilot-t2");
    const before = (await epochRow(db, "pilot-t1"))!.epoch;
    await addMember(db, "pilot-t2", await newUser(db), "member");
    await bumpPolicyEpoch(db, "pilot-t2");
    expect((await epochRow(db, "pilot-t1"))!.epoch).toBe(before);
  });

  it("deleting a workspace keeps its row and moves it; a workspace re-created under the same key continues upwards (no ABA)", async () => {
    const owner = await addWorkspace(db, "pilot-aba");
    await bumpPolicyEpoch(db, "pilot-aba");
    await bumpPolicyEpoch(db, "pilot-aba");
    expect((await epochRow(db, "pilot-aba"))!.epoch).toBe(3);
    await db.query("delete from public.foundation_workspaces where workspace_key = 'pilot-aba'");
    expect(await epochRow(db, "pilot-aba")).toEqual({ epoch: 4, reason: "workspace_deleted" });
    await addWorkspace(db, "pilot-aba", owner);
    expect((await epochRow(db, "pilot-aba"))!.epoch).toBe(4); // the existing row is kept, not reset to 1
  });

  it("the policy owner's bump function: only an existing workspace, a real reason, one step each", async () => {
    await addWorkspace(db, "pilot-owner");
    expect(await bumpPolicyEpoch(db, "pilot-owner", "plan_limit_changed")).toBe(2);
    expect(await bumpPolicyEpoch(db, "pilot-owner", "spending_policy_changed")).toBe(3);
    expect(await epochRow(db, "pilot-owner")).toEqual({ epoch: 3, reason: "spending_policy_changed" });
    await expect(bumpPolicyEpoch(db, "pilot-nobody")).rejects.toThrow(/POLICY_EPOCH_WORKSPACE_UNKNOWN/);
    await expect(bumpPolicyEpoch(db, "pilot-owner", "  ")).rejects.toThrow(/POLICY_EPOCH_BUMP_INPUT_INVALID/);
    await expect(bumpPolicyEpoch(db, "pilot-owner", "x".repeat(121))).rejects.toThrow(/POLICY_EPOCH_BUMP_INPUT_INVALID/);
    expect(await epochRow(db, "pilot-nobody")).toBeNull();
  });
});

describe("the table guards the number", () => {
  it("refuses a lower or equal epoch, a key change, a delete and an epoch below 1 (even for the owner of the table)", async () => {
    await addWorkspace(db, "pilot-guard");
    await bumpPolicyEpoch(db, "pilot-guard");
    await expect(db.exec("update public.foundation_workspace_policy_epochs set epoch = 1 where workspace_key = 'pilot-guard'")).rejects.toThrow(/POLICY_EPOCH_NOT_MONOTONIC/);
    await expect(db.exec("update public.foundation_workspace_policy_epochs set epoch = epoch where workspace_key = 'pilot-guard'")).rejects.toThrow(/POLICY_EPOCH_NOT_MONOTONIC/);
    await expect(db.exec("update public.foundation_workspace_policy_epochs set workspace_key = 'pilot-other' where workspace_key = 'pilot-guard'")).rejects.toThrow(/POLICY_EPOCH_KEY_IMMUTABLE/);
    await expect(db.exec("delete from public.foundation_workspace_policy_epochs where workspace_key = 'pilot-guard'")).rejects.toThrow(/POLICY_EPOCH_ROWS_ARE_KEPT/);
    await expect(db.exec("insert into public.foundation_workspace_policy_epochs (workspace_key, epoch) values ('pilot-zero', 0)")).rejects.toThrow();
    expect((await epochRow(db, "pilot-guard"))!.epoch).toBe(2);
  });
});

describe("access: service_role reads and bumps through the two functions only", () => {
  const asRole = async <T>(role: string, run: () => Promise<T>): Promise<T> => {
    await db.exec(`set role ${role}`);
    try { return await run(); } finally { await db.exec("reset role"); }
  };
  it("service_role cannot touch the table, the internal functions or the triggers' functions; it can call the reader and the bump", async () => {
    await addWorkspace(db, "pilot-acl");
    await asRole("service_role", async () => {
      await expect(db.query("select * from public.foundation_workspace_policy_epochs")).rejects.toThrow(/permission denied/);
      await expect(db.exec("update public.foundation_workspace_policy_epochs set epoch = epoch + 10")).rejects.toThrow(/permission denied/);
      await expect(db.query("select public.foundation_workspace_policy_epoch_bump('pilot-acl', 'x')")).rejects.toThrow(/permission denied/);
      await expect(db.query("select public.foundation_workspace_policy_epoch_on_member()")).rejects.toThrow(/permission denied/);
      expect(Number((await db.query<{ r: unknown }>("select public.read_foundation_workspace_policy_epoch('pilot-acl') as r")).rows[0]!.r)).toBe(1);
      expect(Number((await db.query<{ r: unknown }>("select public.bump_foundation_workspace_policy_epoch('pilot-acl', 'acl') as r")).rows[0]!.r)).toBe(2);
    });
  });
  it("anon and authenticated can call nothing", async () => {
    for (const role of ["anon", "authenticated"]) {
      await asRole(role, async () => {
        await expect(db.query("select public.read_foundation_workspace_policy_epoch('pilot-acl')")).rejects.toThrow(/permission denied/);
        await expect(db.query("select public.bump_foundation_workspace_policy_epoch('pilot-acl', 'x')")).rejects.toThrow(/permission denied/);
        await expect(db.query("select * from public.foundation_workspace_policy_epochs")).rejects.toThrow(/permission denied/);
      });
    }
  });
  it("a membership write by service_role (through the existing security-definer functions' owner) still moves the epoch: the trigger runs as its owner", async () => {
    const owner = await addWorkspace(db, "pilot-def");
    const before = (await epochRow(db, "pilot-def"))!.epoch;
    await addMember(db, "pilot-def", owner, "owner");
    expect((await epochRow(db, "pilot-def"))!.epoch).toBe(before + 1);
  });
});

describe("the reader over the database", () => {
  it("answers the table's number, sees a bump at once, answers null for an unknown workspace, and never mixes tenants", async () => {
    await addWorkspace(db, "pilot-ra");
    await addWorkspace(db, "pilot-rb2");
    const reader = createPolicyEpochReader({ client: sqlEpochClient(db), onFailure: quiet });
    expect(await reader("pilot-ra")).toBe(1);
    await bumpPolicyEpoch(db, "pilot-ra");
    expect(await reader("pilot-ra")).toBe(2);
    expect(await reader("pilot-rb2")).toBe(1);
    expect(await reader("pilot-ghost")).toBeNull();
  });

  it("is null when the store is down: a closed connection, a failing statement, a hung one", async () => {
    const dead = await openDb();
    await dead.close();
    expect(await createPolicyEpochReader({ client: sqlEpochClient(dead), onFailure: quiet })("pilot-ra")).toBeNull();
    // the function does not exist (the migration is not applied): a database error, not an epoch
    const empty = await openDb();
    try { expect(await createPolicyEpochReader({ client: sqlEpochClient(empty), onFailure: quiet })("pilot-ra")).toBeNull(); } finally { await empty.close(); }
    const hung = createPolicyEpochReader({ client: sqlEpochClient(db, { before: () => new Promise<void>(() => undefined) }), timeoutMs: 30, onFailure: quiet });
    expect(await hung("pilot-ra")).toBeNull();
  });
});

/** The job authority on the SQL ledger with this reader as its epoch source: the two behaviours the work item names. */
describe("the authority on the SQL ledger: an epoch bump or an unreadable store refuses the in-flight unit and the completion", () => {
  const world = async (tag: string, workspace: string, reader = createPolicyEpochReader({ client: sqlEpochClient(db), onFailure: quiet })) => {
    await resetLedger(db);
    await addWorkspace(db, workspace);
    const ledger = createSqlLedger(sqlRpc(db));
    const clock = { nowMs: 1_000_000 };
    const made = await createEpochBoundJob({ ledger, reader, workspace, tag, clock });
    expect(made.created.code).toBe("OK");
    return { ...made, ledger, clock, jobId: made.jobId!, intent: async () => Object.values((await sqlSnapshot(db)).intents)[0]! };
  };

  it("control: with nothing changed the unit is opened, charged once and the candidate is accepted", async () => {
    const w = await world("ctl", "pilot-aut1");
    expect(await w.ctl.beginUnit({ jobId: w.jobId, unitId: runUnitId(w.jobId), maxUnits: 20 })).toEqual({ proceed: true, code: "OK" });
    expect(await w.ctl.completeUnit({ jobId: w.jobId, unitId: runUnitId(w.jobId), actualUnits: 20 })).toEqual({ accepted: true, code: "OK" });
    expect(checkLedgerInvariants(await sqlSnapshot(db))).toEqual([]);
  });

  it("a bump BEFORE the unit: the unit is refused POLICY_EPOCH_CHANGED, the job is held, the reservation is released, nothing is charged", async () => {
    const w = await world("bump-before", "pilot-aut2");
    await bumpPolicyEpoch(db, "pilot-aut2");
    expect(await w.ctl.beginUnit({ jobId: w.jobId, unitId: runUnitId(w.jobId), maxUnits: 20 })).toEqual({ proceed: false, code: "POLICY_EPOCH_CHANGED" });
    expect(await w.intent()).toMatchObject({ heldCode: "POLICY_EPOCH_CHANGED", units: {} });
    expect(checkLedgerInvariants(await sqlSnapshot(db))).toEqual([]);
  });

  it("a bump WHILE the unit is in flight: the completion is refused (discarded, charged in full, held), and the candidate is not accepted afterwards", async () => {
    const w = await world("bump-during", "pilot-aut3");
    const unitId = runUnitId(w.jobId);
    expect((await w.ctl.beginUnit({ jobId: w.jobId, unitId, maxUnits: 20 })).proceed).toBe(true);
    await bumpPolicyEpoch(db, "pilot-aut3"); // a member is demoted while the compile runs
    expect(await w.ctl.completeUnit({ jobId: w.jobId, unitId, actualUnits: 20 })).toEqual({ accepted: false, code: "COMPILE_SOURCE_AUTHORITY_REVOKED" });
    expect(await w.intent()).toMatchObject({ heldCode: "POLICY_EPOCH_CHANGED", units: { [unitId]: { outcome: "discarded_revoked", actualUnits: 20 } } });
    expect(await w.ctl.recordCandidate({ jobId: w.jobId, candidateDigest: `sha256:${"c".repeat(64)}` })).toMatchObject({ ok: false });
    expect(checkLedgerInvariants(await sqlSnapshot(db))).toEqual([]);
  });

  it("a bump between the completion and the candidate: the candidate is refused and nothing is delivered", async () => {
    const w = await world("bump-late", "pilot-aut4");
    const unitId = runUnitId(w.jobId);
    await w.ctl.beginUnit({ jobId: w.jobId, unitId, maxUnits: 20 });
    expect((await w.ctl.completeUnit({ jobId: w.jobId, unitId, actualUnits: 20 })).accepted).toBe(true);
    await bumpPolicyEpoch(db, "pilot-aut4");
    const recorded = await w.ctl.recordCandidate({ jobId: w.jobId, candidateDigest: `sha256:${"d".repeat(64)}` });
    expect(recorded.ok).toBe(false);
    expect((await w.intent()).candidateDigest).toBeNull();
    expect(checkLedgerInvariants(await sqlSnapshot(db))).toEqual([]);
  });

  it("another tenant's bump changes nothing for this job", async () => {
    const w = await world("tenant", "pilot-aut5");
    await addWorkspace(db, "pilot-aut5b");
    await bumpPolicyEpoch(db, "pilot-aut5b");
    await addMember(db, "pilot-aut5b", await newUser(db), "admin");
    const unitId = runUnitId(w.jobId);
    expect((await w.ctl.beginUnit({ jobId: w.jobId, unitId, maxUnits: 20 })).proceed).toBe(true);
    expect((await w.ctl.completeUnit({ jobId: w.jobId, unitId, actualUnits: 20 })).accepted).toBe(true);
  });

  it("the store is DOWN at the start: no unit opens (retryable AUTHORITY_UNAVAILABLE), the job is not held and runs when the store is back", async () => {
    let down = false;
    const w = await world("down-begin", "pilot-aut6", createPolicyEpochReader({ client: sqlEpochClient(db, { before: () => { if (down) throw new Error("ECONNRESET"); } }), onFailure: quiet }));
    const unitId = runUnitId(w.jobId);
    down = true;
    expect(await w.ctl.beginUnit({ jobId: w.jobId, unitId, maxUnits: 20 })).toEqual({ proceed: false, code: "AUTHORITY_UNAVAILABLE" });
    expect((await w.intent()).heldCode).toBeNull();
    down = false;
    expect((await w.ctl.beginUnit({ jobId: w.jobId, unitId, maxUnits: 20 })).proceed).toBe(true);
  });

  it("the store goes DOWN while the unit is in flight: the job is revoked (discarded, charged, held COMPILE_SOURCE_AUTHORITY_REVOKED), not carried on with a default epoch", async () => {
    let down = false;
    const w = await world("down-during", "pilot-aut7", createPolicyEpochReader({ client: sqlEpochClient(db, { before: () => { if (down) throw new Error("ECONNRESET"); } }), onFailure: quiet }));
    const unitId = runUnitId(w.jobId);
    expect((await w.ctl.beginUnit({ jobId: w.jobId, unitId, maxUnits: 20 })).proceed).toBe(true);
    down = true;
    expect(await w.ctl.completeUnit({ jobId: w.jobId, unitId, actualUnits: 20 })).toEqual({ accepted: false, code: "COMPILE_SOURCE_AUTHORITY_REVOKED" });
    down = false; // the store comes back: the revocation stands
    expect(await w.intent()).toMatchObject({ heldCode: "COMPILE_SOURCE_AUTHORITY_REVOKED", units: { [unitId]: { outcome: "discarded_revoked" } } });
    expect(await w.ctl.recordCandidate({ jobId: w.jobId, candidateDigest: `sha256:${"e".repeat(64)}` })).toMatchObject({ ok: false });
    expect(checkLedgerInvariants(await sqlSnapshot(db))).toEqual([]);
  });

  it("an approval cannot even be bound for a workspace the reader does not know", async () => {
    await resetLedger(db);
    const reader = createPolicyEpochReader({ client: sqlEpochClient(db), onFailure: quiet });
    await expect(createEpochBoundJob({ ledger: createSqlLedger(sqlRpc(db)), reader, workspace: "pilot-unknown", tag: "u", clock: { nowMs: 1 } })).rejects.toThrow(/no epoch/);
  });
});

void ACTOR; void doc;
