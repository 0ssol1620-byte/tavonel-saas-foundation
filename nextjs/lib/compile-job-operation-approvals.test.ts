import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { type ApprovalRecord, OPERATION_APPROVAL_SCHEMA, bindingDigest, issueApproval } from "./compile-job-approval";
import { createSqlLedger } from "./compile-job-ledger-sql";
import {
  ACTOR, MIGRATION_OPS_DOWN, MIGRATION_OPS_UP, applyDown, applyOpsDown, applyOpsUp, applyUp, makeWorld, memoryWorldLedger, openDb, prng, resetLedger, sqlOperationRpc, sqlRpc, sqlWorldLedger,
} from "./compile-job-ledger-sql-testkit";
import {
  type ConsumeRequest, type OperationApprovalBinding, type OperationApprovalRecord, type TransferApprovalPort, createMemoryTransferApprovals, createSqlTransferApprovals,
} from "./compile-job-operation-approvals";
import { storeApproval } from "./compile-job-v35";

/*
  W35-08b / W35-08 a50898c9: approvals of non-money operations (the world transfer). Same contract on an in-memory reference and on the SQL port
  (PGlite here; real PostgreSQL with concurrent connections in compile-job-ledger-sql.realpg.test.ts); a differential test runs one random
  scenario on both; the cross-consumption tests prove a transfer approval and a compile approval can never use each other's.
*/

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const NOW = 5_000_000;
const EPOCH = 7;
const TTL = 600_000;
const OP_ACTOR = "22222222-2222-4222-8222-222222222222";
const hex = (n: number, width = 24) => n.toString(16).padStart(width, "0");

/** A transfer binding as W35-15 builds it: its own schema, a kind, no money fields. */
const opBinding = (over: Record<string, unknown> = {}) => ({
  schema: OPERATION_APPROVAL_SCHEMA, kind: "world_transfer", workspaceKey: "pilot-alpha", transferId: "transfer-1", policyEpoch: EPOCH, actor: OP_ACTOR, expiresAtMs: NOW + TTL, ...over,
}) as unknown as OperationApprovalBinding;
const issue = (seed: number, over: Record<string, unknown> = {}): { record: OperationApprovalRecord; token: string } => {
  const r = issueApproval(opBinding({ transferId: `transfer-${seed}`, ...over }) as never, (size) => Buffer.from(hex(seed * 7919 + size, size * 2), "hex"));
  return r as unknown as { record: OperationApprovalRecord; token: string };
};
const consumeReq = (record: OperationApprovalRecord, over: Partial<ConsumeRequest> = {}): ConsumeRequest => ({
  tokenHash: record.tokenHash, consumerKey: `consumer-${record.approvalId}`, presented: record.binding, nowMs: NOW, currentPolicyEpoch: EPOCH, principal: OP_ACTOR, ...over,
});

let db: PGlite;
const fresh = async () => { await db.exec("truncate public.foundation_operation_approvals"); };
beforeAll(async () => { db = await openDb(); await applyUp(db); await applyOpsUp(db); }, 120_000);
afterAll(async () => { await db.close(); });
beforeEach(async () => { await fresh(); await resetLedger(db); });

const PORTS: Array<[string, () => TransferApprovalPort]> = [
  ["memory", () => createMemoryTransferApprovals()],
  ["sql (PGlite)", () => createSqlTransferApprovals(sqlOperationRpc(db))],
];

describe.each(PORTS)("TransferApprovalPort contract: %s", (_name, make) => {
  it("issues, reads back the same record, refuses a duplicate token and a duplicate approval id", async () => {
    const port = make();
    const a = issue(1);
    expect(await port.issue(a.record)).toEqual({ ok: true });
    expect(await port.get(a.record.tokenHash)).toEqual(a.record);
    expect(await port.get("0".repeat(64))).toBeUndefined();
    expect(await port.issue(a.record)).toEqual({ ok: false, code: "APPROVAL_EXISTS" });
    const sameId = { ...issue(2).record, approvalId: a.record.approvalId };
    expect(await port.issue(sameId)).toEqual({ ok: false, code: "APPROVAL_EXISTS" });
  });

  it("refuses to store anything that is not a transfer binding: another schema, no schema, a money field, a bad shape", async () => {
    const port = make();
    const ok = issue(3).record;
    const refuse = async (record: unknown, code: string) => expect(await port.issue(record as never)).toEqual({ ok: false, code });
    await refuse({ ...ok, binding: { ...ok.binding, schema: "tavonel.v35.job_approval.v1" } }, "APPROVAL_BINDING_MISMATCH");
    const noSchema = { ...ok.binding } as Record<string, unknown>; delete noSchema.schema;
    await refuse({ ...ok, binding: noSchema }, "APPROVAL_BINDING_MISMATCH");
    await refuse({ ...ok, binding: { ...ok.binding, quotedUnits: 1 }, bindingDigest: bindingDigest({ ...ok.binding, quotedUnits: 1 }) }, "APPROVAL_INPUT_INVALID");
    await refuse({ ...ok, binding: { ...ok.binding, costCapUnits: 0 }, bindingDigest: bindingDigest({ ...ok.binding, costCapUnits: 0 }) }, "APPROVAL_INPUT_INVALID");
    await refuse({ ...ok, binding: { ...ok.binding, kind: "compile" }, bindingDigest: bindingDigest({ ...ok.binding, kind: "compile" }) }, "APPROVAL_INPUT_INVALID");
    await refuse({ ...ok, binding: { ...ok.binding, expiresAtMs: 0 }, bindingDigest: bindingDigest({ ...ok.binding, expiresAtMs: 0 }) }, "APPROVAL_INPUT_INVALID");
    await refuse({ ...ok, binding: { ...ok.binding, policyEpoch: 1.5 }, bindingDigest: bindingDigest({ ...ok.binding, policyEpoch: 1.5 }) }, "APPROVAL_INPUT_INVALID");
    await refuse({ ...ok, binding: { ...ok.binding, actor: "" }, bindingDigest: bindingDigest({ ...ok.binding, actor: "" }) }, "APPROVAL_INPUT_INVALID");
    await refuse({ ...ok, bindingDigest: `sha256:${"0".repeat(64)}` }, "APPROVAL_INPUT_INVALID"); // not the digest of its binding
    await refuse({ ...ok, tokenHash: "xyz" }, "APPROVAL_INPUT_INVALID");
    await refuse({ ...ok, approvalId: "nope" }, "APPROVAL_INPUT_INVALID");
    await refuse({ ...ok, state: "consumed", consumedBy: "k" }, "APPROVAL_INPUT_INVALID");
    await refuse({ ...ok, consumedBy: "k" }, "APPROVAL_INPUT_INVALID");
    await refuse(null, "APPROVAL_INPUT_INVALID");
    expect(await port.get(ok.tokenHash)).toBeUndefined();
  });

  it("consumes once; the same consumer's retry is a replay; any other consumer is told it is already consumed", async () => {
    const port = make();
    const { record } = issue(4);
    await port.issue(record);
    expect(await port.consume(consumeReq(record, { consumerKey: "transfer-A" }))).toEqual({ ok: true, replay: false });
    expect(await port.get(record.tokenHash)).toMatchObject({ state: "consumed", consumedBy: "transfer-A" });
    expect(await port.consume(consumeReq(record, { consumerKey: "transfer-A" }))).toEqual({ ok: true, replay: true });
    expect(await port.consume(consumeReq(record, { consumerKey: "transfer-B" }))).toEqual({ ok: false, code: "APPROVAL_ALREADY_CONSUMED" });
    expect(await port.get(record.tokenHash)).toMatchObject({ state: "consumed", consumedBy: "transfer-A" });
  });

  it("a replay is still a replay after the approval expired, after the policy epoch moved and with a broken clock (the consumed branch is judged first)", async () => {
    const port = make();
    const { record } = issue(5);
    await port.issue(record);
    await port.consume(consumeReq(record, { consumerKey: "transfer-A" }));
    for (const over of [{ nowMs: NOW + TTL + 1 }, { currentPolicyEpoch: EPOCH + 1 }, { nowMs: Number.NaN }]) {
      expect(await port.consume(consumeReq(record, { consumerKey: "transfer-A", ...over }))).toEqual({ ok: true, replay: true });
    }
  });

  it("every refusal leaves the approval issued and untouched: unknown, binding, schema, actor, expiry, clock, epoch", async () => {
    const port = make();
    const { record } = issue(6);
    await port.issue(record);
    const tries: Array<[string, Partial<ConsumeRequest>, string]> = [
      ["unknown token", { tokenHash: "1".repeat(64) }, "APPROVAL_UNKNOWN"],
      ["a field of the binding changed", { presented: { ...record.binding, transferId: "transfer-other" } as never }, "APPROVAL_BINDING_MISMATCH"],
      ["the kind changed", { presented: { ...record.binding, kind: "other" } as never }, "APPROVAL_BINDING_MISMATCH"],
      ["a field was added", { presented: { ...record.binding, extra: 1 } as never }, "APPROVAL_BINDING_MISMATCH"],
      ["the compile schema presented", { presented: { ...record.binding, schema: "tavonel.v35.job_approval.v1" } as never }, "APPROVAL_BINDING_MISMATCH"],
      ["another actor", { principal: ACTOR }, "APPROVAL_ACTOR_MISMATCH"],
      ["at the expiry instant", { nowMs: NOW + TTL }, "APPROVAL_EXPIRED"],
      ["after the expiry", { nowMs: NOW + TTL + 1 }, "APPROVAL_EXPIRED"],
      ["a clock that is NaN", { nowMs: Number.NaN }, "APPROVAL_EXPIRED"],
      ["another policy epoch", { currentPolicyEpoch: EPOCH + 1 }, "POLICY_EPOCH_CHANGED"],
      ["an empty consumer key", { consumerKey: "" }, "APPROVAL_INPUT_INVALID"],
    ];
    for (const [label, over, code] of tries) expect(await port.consume(consumeReq(record, over)), label).toEqual({ ok: false, code });
    expect(await port.get(record.tokenHash)).toEqual(record); // still issued, consumedBy null
    expect(await port.consume(consumeReq(record, { nowMs: NOW + TTL - 1 }))).toEqual({ ok: true, replay: false }); // the last valid instant
  });

  it("one approval per consumer (review D14): a consumer that holds one is refused a second, and the second stays issued", async () => {
    const port = make();
    const [a, b] = [issue(7).record, issue(8).record];
    await port.issue(a); await port.issue(b);
    expect(await port.consume(consumeReq(a, { consumerKey: "transfer-X" }))).toEqual({ ok: true, replay: false });
    expect(await port.consume(consumeReq(b, { consumerKey: "transfer-X" }))).toEqual({ ok: false, code: "CONSUMER_HAS_APPROVAL" });
    expect(await port.get(b.tokenHash)).toMatchObject({ state: "issued", consumedBy: null });
    expect(await port.consume(consumeReq(b, { consumerKey: "transfer-Y" }))).toEqual({ ok: true, replay: false });
  });
});

const SEEN = new Set<string>();
describe("differential: the same random scenario on the memory port and on SQL gives identical answers and identical stored records", () => {
  const scenario = (seed: number) => {
    const rand = prng(seed);
    const pick = <T,>(items: T[]) => items[Math.floor(rand() * items.length)]!;
    const seeds = [1, 2, 3, 4, 5, 6].map((n) => seed * 100 + n);
    const records = seeds.map((s) => issue(s).record);
    const ops: Array<(port: TransferApprovalPort) => Promise<unknown>> = [];
    for (let i = 0; i < 70; i += 1) {
      const r = pick(records);
      const consumer = pick(["c-1", "c-2", "c-3", "c-4"]);
      const kind = rand();
      if (kind < 0.18) ops.push((p) => p.issue(r));
      else if (kind < 0.24) ops.push((p) => p.issue({ ...r, binding: { ...r.binding, schema: pick(["tavonel.v35.job_approval.v1", "x"]) } } as never));
      else if (kind < 0.28) ops.push((p) => p.issue({ ...r, binding: { ...r.binding, quotedUnits: 1 } } as never));
      else if (kind < 0.34) ops.push((p) => p.get(r.tokenHash));
      else {
        const mutate = pick(["none", "none", "none", "none", "actor", "binding", "schema", "late", "nan", "epoch", "unknown", "limit"]);
        ops.push((p) => p.consume(consumeReq(r, {
          consumerKey: consumer,
          ...(mutate === "actor" ? { principal: ACTOR } : {}),
          ...(mutate === "binding" ? { presented: { ...r.binding, transferId: "other" } as never } : {}),
          ...(mutate === "schema" ? { presented: { ...r.binding, schema: "tavonel.v35.job_approval.v1" } as never } : {}),
          ...(mutate === "late" ? { nowMs: NOW + TTL + 5 } : {}),
          ...(mutate === "limit" ? { nowMs: NOW + TTL } : {}),
          ...(mutate === "nan" ? { nowMs: Number.NaN } : {}),
          ...(mutate === "epoch" ? { currentPolicyEpoch: 99 } : {}),
          ...(mutate === "unknown" ? { tokenHash: "9".repeat(64) } : {}),
        })));
      }
    }
    return { records, ops };
  };

  it.each([1, 2, 3, 4, 5, 6, 7, 8])("seed %i: 70 operations, no difference", async (seed) => {
    const { records, ops } = scenario(seed);
    const memory = createMemoryTransferApprovals();
    const sql = createSqlTransferApprovals(sqlOperationRpc(db));
    await fresh();
    const a: unknown[] = []; const b: unknown[] = [];
    for (const op of ops) a.push(await op(memory));
    await fresh();
    for (const op of ops) b.push(await op(sql));
    expect(b).toEqual(a);
    for (const x of a) SEEN.add(JSON.stringify(x && typeof x === "object" && "code" in x ? (x as { code: string }).code : x && typeof x === "object" && "replay" in x ? `ok replay=${(x as { replay: boolean }).replay}` : x === undefined ? "undefined" : "other"));
    for (const r of records) expect(await sql.get(r.tokenHash)).toEqual(await memory.get(r.tokenHash));
    const consumed = a.filter((x) => (x as { ok?: boolean } | undefined)?.ok && (x as { replay?: boolean }).replay === false).length;
    expect(consumed).toBeLessThanOrEqual(records.length);
  });
});

describe("the differential is not vacuous", () => {
  it("across the seeds every kind of answer occurred on both ports", () => {
    for (const code of ["ok replay=false", "ok replay=true", "APPROVAL_UNKNOWN", "APPROVAL_BINDING_MISMATCH", "APPROVAL_ACTOR_MISMATCH", "APPROVAL_ALREADY_CONSUMED", "APPROVAL_EXPIRED", "POLICY_EPOCH_CHANGED", "CONSUMER_HAS_APPROVAL", "APPROVAL_EXISTS", "APPROVAL_INPUT_INVALID", "undefined"]) {
      expect([...SEEN], code).toContain(JSON.stringify(code));
    }
  });
});

describe("a transfer approval and a compile approval can never use each other's", () => {
  it("a transfer approval cannot be consumed by the compile path: unknown to the compile ledger, and refused by its schema even if it is put there", async () => {
    const ops = createSqlTransferApprovals(sqlOperationRpc(db));
    const t = issue(20);
    expect(await ops.issue(t.record)).toEqual({ ok: true });
    // (1) compile path with the transfer's token: the approval is not in the compile ledger at all
    const w = await makeWorld(await sqlWorldLedger(db), { tag: "xc1" });
    const refusedUnknown = await w.make().createJobFromApprovedPlan(w.request({ approvalToken: t.token }));
    expect(refusedUnknown.job_id).toBeNull();
    expect(refusedUnknown.code).toBe("APPROVAL_UNKNOWN");
    // (2) the same record forced into the compile ledger on the SQL port: the CHECK of the compile table refuses it
    await expect(storeApproval(createSqlLedger(sqlRpc(db)), t.record as unknown as ApprovalRecord)).rejects.toThrow(/foundation_job_approvals_schema_chk/);
    // (3) and on the memory port the controller's verifier refuses it before anything is pinned or consumed
    const w2 = await makeWorld(memoryWorldLedger(), { tag: "xc2" });
    await storeApproval(w2.ledger, t.record as unknown as ApprovalRecord);
    const refusedSchema = await w2.make().createJobFromApprovedPlan(w2.request({ approvalToken: t.token, presented: t.record.binding as never }));
    expect(refusedSchema.code).toBe("APPROVAL_BINDING_MISMATCH");
    expect(refusedSchema.job_id).toBeNull();
    // (4) raw: the consume the compile apply would make names the transfer's token hash: no such compile approval
    await expect(sqlRpc(db).apply({ approvals: [], intents: [] }, {
      approvalsInsert: [], approvalsConsume: [{ tokenHash: t.record.tokenHash, consumedBy: "k" }], intentsInsert: [], intentsUpdate: [], clientKeysInsert: [], clientKeysDelete: [], entriesInsert: [],
    })).rejects.toMatchObject({ message: expect.stringMatching(/LEDGER_APPROVAL_NOT_ISSUED|LEDGER_STALE|not found/i) });
    expect(await ops.get(t.record.tokenHash)).toMatchObject({ state: "issued", consumedBy: null });
    expect((await db.query("select count(*)::int as n from public.foundation_job_approvals")).rows[0]).toEqual({ n: 1 }); // only the compile world's own approval (case 1)
    expect((await db.query("select count(*)::int as n from public.foundation_job_intents")).rows[0]).toEqual({ n: 0 });
    expect((await db.query("select count(*)::int as n from public.foundation_job_ledger_entries")).rows[0]).toEqual({ n: 0 });
    // (an unknown token on a fresh key leaves an idempotency pin: not money, and the controller's own behaviour; the refused SCHEMA below leaves none)
    const snap = await w2.snapshot();
    expect(Object.keys(snap.intents)).toEqual([]);
    expect(Object.keys(snap.clientKeys)).toEqual([]); // refused before the client key was pinned or the approval consumed
    expect(snap.entries).toEqual([]);
  });

  it("a compile approval cannot be consumed as a transfer: unknown to the operation table, refused as an issue, refused by the CHECK", async () => {
    const ops = createSqlTransferApprovals(sqlOperationRpc(db));
    const w = await makeWorld(await sqlWorldLedger(db), { tag: "xc3" });
    const compile = w.issued.record;
    const asTransfer = { ...compile } as unknown as OperationApprovalRecord;
    expect(await ops.consume(consumeReq(asTransfer, { principal: ACTOR, presented: compile.binding as never }))).toEqual({ ok: false, code: "APPROVAL_UNKNOWN" });
    expect(await ops.issue(asTransfer)).toEqual({ ok: false, code: "APPROVAL_BINDING_MISMATCH" });
    // raw SQL: the function would refuse, and the table itself refuses too
    expect(await sqlOperationRpc(db).issue({ record: asTransfer })).toEqual({ ok: false, code: "APPROVAL_BINDING_MISMATCH" });
    await expect(db.query(`insert into public.foundation_operation_approvals (token_hash, approval_id, kind, workspace_key, actor, binding, binding_digest)
      values ($1, 'apid_abc', 'world_transfer', $2, $3, $4::jsonb, $5)`, [compile.tokenHash, compile.binding.workspaceKey, compile.binding.actor, JSON.stringify(compile.binding), compile.bindingDigest]))
      .rejects.toMatchObject({ message: expect.stringMatching(/violates check constraint "foundation_operation_approvals_(schema|kind|no_money)_chk"/) });
    expect((await db.query("select count(*)::int as n from public.foundation_operation_approvals")).rows[0]).toEqual({ n: 0 });
    // the compile approval is untouched and still usable by the compile path
    const created = await w.make().createJobFromApprovedPlan(w.request());
    expect(created.job_id).toBeTruthy();
  });

  it("the money tables never hold a transfer: after both flows, every compile approval and intent carries the compile schema, every operation approval the operation schema", async () => {
    const ops = createSqlTransferApprovals(sqlOperationRpc(db));
    await ops.issue(issue(21).record);
    const w = await makeWorld(await sqlWorldLedger(db), { tag: "xc4" });
    await w.make().createJobFromApprovedPlan(w.request());
    expect((await db.query<{ s: string }>("select distinct binding ->> 'schema' as s from public.foundation_job_approvals")).rows.map((r) => r.s)).toEqual(["tavonel.v35.job_approval.v1"]);
    expect((await db.query<{ s: string }>("select distinct binding ->> 'schema' as s from public.foundation_operation_approvals")).rows.map((r) => r.s)).toEqual([OPERATION_APPROVAL_SCHEMA]);
    expect((await db.query("select count(*)::int as n from public.foundation_job_tombstones")).rows[0]).toEqual({ n: 0 }); // nothing of the transfer is a tombstone either
  });
});

describe("the operation-approval table and functions at the database", () => {
  const raw = (over: Record<string, unknown> = {}, cols: Record<string, string> = {}) => {
    const rec = issue(30).record;
    const binding = { ...rec.binding, ...over };
    const c = { token_hash: rec.tokenHash, approval_id: rec.approvalId, kind: "world_transfer", workspace_key: "pilot-alpha", actor: OP_ACTOR, binding_digest: rec.bindingDigest, ...cols };
    return { sql: `insert into public.foundation_operation_approvals (token_hash, approval_id, kind, workspace_key, actor, binding, binding_digest)
      values ('${c.token_hash}', '${c.approval_id}', '${c.kind}', '${c.workspace_key}', '${c.actor}', '${JSON.stringify(binding)}'::jsonb, '${c.binding_digest}')`, rec };
  };
  const refuses = (sql: string, match: string) => expect(db.query(sql)).rejects.toMatchObject({ message: expect.stringContaining(match) });
  const rows = async (sql: string) => (await db.query(sql)).rows as Array<Record<string, unknown>>;

  it("the CHECKs refuse every binding that is not an operation binding of this row: schema (absent, null, other), kind, workspace, actor, money, times", async () => {
    await db.exec(raw().sql); await fresh();
    const noSchema = issue(30).record.binding as unknown as Record<string, unknown>;
    const without = { ...noSchema }; delete without.schema;
    await refuses(`insert into public.foundation_operation_approvals (token_hash, approval_id, kind, workspace_key, actor, binding, binding_digest) values ('${"a".repeat(64)}', 'apid_a1', 'world_transfer', 'pilot-alpha', '${OP_ACTOR}', '${JSON.stringify(without)}'::jsonb, 'sha256:${"b".repeat(64)}')`, "foundation_operation_approvals_schema_chk");
    await refuses(raw({ schema: null }).sql, "foundation_operation_approvals_schema_chk");
    await refuses(raw({ schema: "tavonel.v35.job_approval.v1" }).sql, "foundation_operation_approvals_schema_chk");
    await refuses(raw({ kind: "compile" }).sql, "foundation_operation_approvals_kind_chk");
    await refuses(raw({ workspaceKey: "pilot-beta" }).sql, "foundation_operation_approvals_workspace_chk");
    await refuses(raw({ actor: "someone-else" }).sql, "foundation_operation_approvals_actor_chk");
    await refuses(raw({ quotedUnits: 1 }).sql, "foundation_operation_approvals_no_money_chk");
    await refuses(raw({ costCapUnits: 60 }).sql, "foundation_operation_approvals_no_money_chk");
    await refuses(raw({ expiresAtMs: "soon" }).sql, "foundation_operation_approvals_times_chk");
    await refuses(raw({ policyEpoch: null }).sql, "foundation_operation_approvals_times_chk");
    await refuses(raw({}, { kind: "payment" }).sql, "violates check constraint");
    await refuses(raw({}, { token_hash: "ZZ" }).sql, "violates check constraint");
    await refuses(raw({}, { binding_digest: "sha256:nope" }).sql, "violates check constraint");
  });

  it("consumed exactly when it names its consumer; a consumer holds one approval; an approval is never rewritten, un-consumed or deleted", async () => {
    const ops = createSqlTransferApprovals(sqlOperationRpc(db));
    const [a, b] = [issue(31).record, issue(32).record];
    await ops.issue(a); await ops.issue(b);
    await refuses("update public.foundation_operation_approvals set state = 'consumed'", "foundation_operation_approvals_consumed_matches");
    await refuses("update public.foundation_operation_approvals set consumed_by = 'x'", "OPERATION_APPROVAL_ONLY_CONSUME");
    await db.exec(`update public.foundation_operation_approvals set state = 'consumed', consumed_by = 'holder' where token_hash = '${a.tokenHash}'`);
    await refuses(`update public.foundation_operation_approvals set state = 'consumed', consumed_by = 'holder' where token_hash = '${b.tokenHash}'`, "foundation_operation_approvals_consumed_by_key");
    await refuses(`update public.foundation_operation_approvals set consumed_by = 'other' where token_hash = '${a.tokenHash}'`, "OPERATION_APPROVAL_CONSUMED_IS_FINAL");
    await refuses(`update public.foundation_operation_approvals set state = 'issued', consumed_by = null where token_hash = '${a.tokenHash}'`, "OPERATION_APPROVAL_CONSUMED_IS_FINAL");
    await refuses(`update public.foundation_operation_approvals set binding = binding || '{"x":1}' where token_hash = '${b.tokenHash}'`, "OPERATION_APPROVAL_IMMUTABLE");
    await refuses(`update public.foundation_operation_approvals set actor = 'x' where token_hash = '${b.tokenHash}'`, "OPERATION_APPROVAL_IMMUTABLE");
    await refuses(`delete from public.foundation_operation_approvals where token_hash = '${b.tokenHash}'`, "OPERATION_APPROVAL_NO_DELETE");
    await refuses(raw({}, { token_hash: "c".repeat(64), approval_id: "apid_c1" }).sql.replace("binding_digest)", "binding_digest, state, consumed_by)").replace(/\)$/, ", 'consumed', 'sneaky')"), "OPERATION_APPROVAL_MUST_START_ISSUED");
    expect((await rows("select row_version::int as v from public.foundation_operation_approvals where token_hash = '" + a.tokenHash + "'"))[0]!.v).toBe(1);
  });

  it("the functions never raise on malformed input; they answer with a code (no cast errors)", async () => {
    const rpc = sqlOperationRpc(db);
    const ok = issue(33).record;
    const bad = async (record: unknown) => (await rpc.issue({ record } as never)) as { ok: boolean; code?: string };
    expect(await bad({ ...ok, binding: { ...ok.binding, expiresAtMs: "x" } })).toEqual({ ok: false, code: "APPROVAL_INPUT_INVALID" });
    expect(await bad({ ...ok, binding: { ...ok.binding, policyEpoch: [] } })).toEqual({ ok: false, code: "APPROVAL_INPUT_INVALID" });
    expect(await bad({ ...ok, binding: { ...ok.binding, workspaceKey: 5 } })).toEqual({ ok: false, code: "APPROVAL_INPUT_INVALID" });
    expect(await bad({ ...ok, binding: { ...ok.binding, actor: "a".repeat(201) } })).toEqual({ ok: false, code: "APPROVAL_INPUT_INVALID" });
    expect(await bad({ ...ok, binding: { ...ok.binding, expiresAtMs: 1.5 } })).toEqual({ ok: false, code: "APPROVAL_INPUT_INVALID" });
    expect(await bad({ ...ok, binding: { ...ok.binding, quotedUnits: 1 } })).toEqual({ ok: false, code: "APPROVAL_INPUT_INVALID" });
    expect(await bad({ ...ok, binding: { ...ok.binding, kind: "payment" } })).toEqual({ ok: false, code: "APPROVAL_INPUT_INVALID" });
    expect(await bad({ ...ok, tokenHash: "no" })).toEqual({ ok: false, code: "APPROVAL_INPUT_INVALID" });
    expect(await bad({ ...ok, approvalId: "no" })).toEqual({ ok: false, code: "APPROVAL_INPUT_INVALID" });
    expect(await bad({ ...ok, bindingDigest: "no" })).toEqual({ ok: false, code: "APPROVAL_INPUT_INVALID" });
    expect(await bad({ ...ok, state: "consumed" })).toEqual({ ok: false, code: "APPROVAL_INPUT_INVALID" });
    expect(await bad({ ...ok, consumedBy: "k" })).toEqual({ ok: false, code: "APPROVAL_INPUT_INVALID" });
    expect(await bad({ ...ok, binding: { ...ok.binding, schema: "other" } })).toEqual({ ok: false, code: "APPROVAL_BINDING_MISMATCH" });
    expect(await bad("not an object")).toEqual({ ok: false, code: "APPROVAL_INPUT_INVALID" });
    expect(await rows("select 1 from public.foundation_operation_approvals")).toHaveLength(0);
    expect(await bad(ok)).toEqual({ ok: true });
    const call = (over: Record<string, unknown>) => rpc.consume({ tokenHash: ok.tokenHash, consumerKey: "k", presented: ok.binding, presentedDigest: ok.bindingDigest, principal: OP_ACTOR, nowMs: NOW, policyEpoch: EPOCH, ...over } as never);
    expect(await call({ nowMs: "now" })).toEqual({ ok: false, code: "APPROVAL_EXPIRED" });
    expect(await call({ nowMs: null })).toEqual({ ok: false, code: "APPROVAL_EXPIRED" });
    expect(await call({ policyEpoch: "7" })).toEqual({ ok: false, code: "POLICY_EPOCH_CHANGED" });
    expect(await call({ policyEpoch: null })).toEqual({ ok: false, code: "POLICY_EPOCH_CHANGED" });
    expect(await call({ presentedDigest: `sha256:${"0".repeat(64)}` })).toEqual({ ok: false, code: "APPROVAL_BINDING_MISMATCH" });
    expect(await call({ presented: [] })).toEqual({ ok: false, code: "APPROVAL_INPUT_INVALID" });
    expect(await call({ principal: 5 })).toEqual({ ok: false, code: "APPROVAL_INPUT_INVALID" });
    expect(await call({ consumerKey: "k".repeat(301) })).toEqual({ ok: false, code: "APPROVAL_INPUT_INVALID" });
    expect(await call({ consumerKey: null })).toEqual({ ok: false, code: "APPROVAL_INPUT_INVALID" });
    expect(await call({})).toEqual({ ok: true, replay: false });
  });

  it("access: RLS on, no policy, no table privilege; service_role may execute the three functions and nothing else; anon, authenticated and public may not", async () => {
    expect((await rows("select relrowsecurity from pg_class where relname = 'foundation_operation_approvals'"))[0]!.relrowsecurity).toBe(true);
    expect(await rows("select * from pg_policies where tablename = 'foundation_operation_approvals'")).toEqual([]);
    expect(await rows(`select grantee from information_schema.role_table_grants where table_name = 'foundation_operation_approvals' and grantee in ('anon', 'authenticated', 'public', 'PUBLIC', 'service_role')`)).toEqual([]);
    const exec = await rows(`select p.proname as fn, r.rolname as role from pg_proc p cross join pg_roles r
      where p.pronamespace = 'public'::regnamespace and p.proname like 'foundation_operation_approval%' and r.rolname in ('anon', 'authenticated', 'service_role') and has_function_privilege(r.oid, p.oid, 'execute') order by 1, 2`);
    expect(exec).toEqual([
      { fn: "foundation_operation_approval_consume", role: "service_role" }, { fn: "foundation_operation_approval_get", role: "service_role" }, { fn: "foundation_operation_approval_issue", role: "service_role" },
    ]);
    expect((await rows("select p.proname from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname like 'foundation_operation_approval%' and p.prosecdef and p.proname <> 'foundation_operation_approvals_guard' order by 1")).map((r) => r.proname))
      .toEqual(["foundation_operation_approval_consume", "foundation_operation_approval_get", "foundation_operation_approval_issue"]);
    expect((await rows("select proconfig from pg_proc where proname = 'foundation_operation_approval_consume'"))[0]!.proconfig).toEqual(["search_path=\"\""]);
  });
});

describe("the operation-approval migration: additive, re-applicable, reversible", () => {
  const fingerprint = async (target: PGlite) => (await target.query<{ f: string }>(`
    select md5(string_agg(x, '|' order by x)) as f from (
      select 'rel:' || c.relname || ':' || c.relkind::text as x from pg_class c where c.relnamespace = 'public'::regnamespace
      union all select 'fn:' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' from pg_proc p where p.pronamespace = 'public'::regnamespace
      union all select 'con:' || conname from pg_constraint where connamespace = 'public'::regnamespace
      union all select 'trg:' || tgname from pg_trigger t join pg_class c on c.oid = t.tgrelid where c.relnamespace = 'public'::regnamespace and not tgisinternal
      union all select 'idx:' || indexname from pg_indexes where schemaname = 'public'
    ) s`)).rows[0]!.f;

  it("creates, alters and drops nothing that exists: only create, create or replace, guarded and its own table", () => {
    const sql = readFileSync(MIGRATION_OPS_UP, "utf8").split(/\r?\n/).filter((l) => !l.trim().startsWith("--")).join("\n");
    expect(sql).not.toMatch(/\bdrop\s+(table|column|function|index|constraint|type|schema|policy)\b/i);
    expect(sql).not.toMatch(/foundation_job_/); // it touches no money object
    const alters = [...sql.matchAll(/alter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?(public\.[a-z_]+)\s+(\w+(?:\s+\w+)?)/gi)].map((m) => `${m[1]} ${m[2]!.toLowerCase()}`);
    for (const a of alters) expect(a, a).toMatch(/^public\.foundation_operation_approvals enable row/);
  });

  it("applies twice with no change, rolls back to the exact catalog before it, refuses to roll back while a row exists, and applies again", async () => {
    const other = await openDb();
    try {
      await applyUp(other);
      const before = await fingerprint(other);
      await applyOpsUp(other);
      const once = await fingerprint(other);
      await applyOpsUp(other);
      expect(await fingerprint(other)).toBe(once);
      await createSqlTransferApprovals(sqlOperationRpc(other)).issue(issue(40).record);
      await expect(applyOpsDown(other)).rejects.toMatchObject({ message: expect.stringContaining("rollback_refused_operation_approval_rows_exist") });
      expect(await fingerprint(other)).toBe(once); // nothing changed
      expect((await other.query("select 1 from public.foundation_operation_approvals")).rows).toHaveLength(1);
      await other.exec("truncate public.foundation_operation_approvals");
      await applyOpsDown(other);
      expect(await fingerprint(other)).toBe(before);
      await applyOpsUp(other);
      expect(await fingerprint(other)).toBe(once);
      // the job-ledger rollback is independent: it still leaves the empty catalog once this one is gone
      await applyOpsDown(other);
      await applyDown(other);
      const empty = await openDb();
      try { expect(await fingerprint(other)).toBe(await fingerprint(empty)); } finally { await empty.close(); }
    } finally { await other.close(); }
    expect(readFileSync(MIGRATION_OPS_DOWN, "utf8")).toContain("rollback_refused_operation_approval_rows_exist");
  });
});
