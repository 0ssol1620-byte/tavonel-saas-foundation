import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import {
  type PostgrestRpcClient, SQL_LEDGER_NOT_CONFIGURED, SqlRpcError, createDefaultSqlLedger, createPostgrestRpcClient, createSqlLedgerFromClient, createSupabaseLedgerRpc, registerSqlCompileLedgerDeps,
} from "./compile-job-ledger-sql-supabase";
import { Crasher, SimulatedCrash, applyUp, doc, makeWorld, openDb, resetLedger, sqlSnapshot } from "./compile-job-ledger-sql-testkit";
import { buildCompileRunLedgerConfig, provideCompileLedgerDeps } from "./compile-job-run-ledger-wiring";
import { configureCompileRunLedger, sweepRunLedger } from "./compile-job-run-ledger";
import { SWEEP_GRACE_MS, createJobAuthority, type JobStorePort } from "./compile-job-v35";

/*
  The production assembly (W35-08c request A1/B), as far as it is this lane's: the SQL ledger over a database CLIENT INTERFACE (`rpc(name, args)`,
  the shape of supabase-js), the PostgREST transport behind that interface, the registration of the two pieces `buildCompileRunLedgerConfig` needs, and
  the interface of the policy-epoch reader (which does not exist in this repository and is requested in W35-08b_REQUEST_policy_epoch_reader.md).
  No test calls Supabase: the client is a fake, or PGlite behind the same interface (so the function and argument names are proven against the migration).
*/

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

let db: PGlite;
beforeAll(async () => { db = await openDb(); await applyUp(db); }, 120_000);
afterAll(async () => { await db.close(); });
beforeEach(async () => { await resetLedger(db); });
afterEach(() => { provideCompileLedgerDeps(null); configureCompileRunLedger(null); vi.unstubAllEnvs(); });

/** A client that calls the migration's functions on PGlite by NAMED arguments, exactly like PostgREST does. */
function pgliteClient(calls: Array<{ fn: string; args: Record<string, unknown> }> = []): PostgrestRpcClient {
  return {
    async rpc(fn, args) {
      calls.push({ fn, args });
      const names = Object.keys(args);
      const params = names.map((name, i) => `${name} => $${i + 1}${typeof args[name] === "object" && args[name] !== null ? "::jsonb" : ""}`);
      try {
        const rows = (await db.query<{ r: unknown }>(`select public.${fn}(${params.join(", ")}) as r`, names.map((n) => (typeof args[n] === "object" && args[n] !== null ? JSON.stringify(args[n]) : args[n])))).rows;
        return { data: rows[0]?.r ?? null, error: null };
      } catch (error) {
        const e = error as { code?: string; message?: string };
        return { data: null, error: { code: e.code, message: e.message } };
      }
    },
  };
}

describe("the transport: PostgREST over any `request(path, init)`", () => {
  const response = (status: number, body: unknown) => new Response(body === undefined ? null : typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  it("POSTs the function name and the named arguments as JSON, and returns the JSON body", async () => {
    const seen: Array<{ path: string; init: RequestInit }> = [];
    const client = createPostgrestRpcClient(async (path, init) => { seen.push({ path, init: init ?? {} }); return response(200, { rows: [1] }); });
    expect(await client.rpc("load_foundation_job_ledger_rows", { p_request: { a: 1 } })).toEqual({ data: { rows: [1] }, error: null });
    expect(seen[0]!.path).toBe("/rest/v1/rpc/load_foundation_job_ledger_rows");
    expect(seen[0]!.init.method).toBe("POST");
    expect(JSON.parse(String(seen[0]!.init.body))).toEqual({ p_request: { a: 1 } });
  });

  it("an empty answer is data null; a scalar is data as is", async () => {
    expect((await createPostgrestRpcClient(async () => response(204, undefined)).rpc("f", {})).data).toBeNull();
    expect((await createPostgrestRpcClient(async () => response(200, "true")).rpc("f", {})).data).toBe(true);
  });

  it("a PostgREST error keeps the SQLSTATE in `code` (40001, 23505, P0001) and the message; an unreadable error body becomes an HTTP code", async () => {
    const e1 = await createPostgrestRpcClient(async () => response(409, { code: "40001", message: "LEDGER_STALE", details: null, hint: null })).rpc("f", {});
    expect(e1).toEqual({ data: null, error: { code: "40001", message: "LEDGER_STALE" } });
    expect((await createPostgrestRpcClient(async () => response(409, { code: "23505", message: "duplicate key" })).rpc("f", {})).error?.code).toBe("23505");
    expect((await createPostgrestRpcClient(async () => response(400, { code: "P0001", message: "JOB_UNIT_AFTER_STOP" })).rpc("f", {})).error).toEqual({ code: "P0001", message: "JOB_UNIT_AFTER_STOP" });
    expect((await createPostgrestRpcClient(async () => response(502, "<html>bad gateway</html>")).rpc("f", {})).error).toMatchObject({ code: "HTTP_502" });
    expect((await createPostgrestRpcClient(async () => response(500, "")).rpc("f", {})).error).toMatchObject({ code: "HTTP_500" });
  });

  it("a network failure is not an error answer: it throws (no SQLSTATE, so the ledger does not retry it blindly)", async () => {
    await expect(createPostgrestRpcClient(async () => { throw new Error("socket hang up"); }).rpc("f", {})).rejects.toThrow("socket hang up");
  });
});

describe("the ledger RPC over a client", () => {
  it("maps each port call to the migration's function and named arguments, and returns the data", async () => {
    const calls: Array<{ fn: string; args: Record<string, unknown> }> = [];
    const rpc = createSupabaseLedgerRpc(pgliteClient(calls));
    expect((await rpc.load({ approvals: [], intents: [], jobs: [], clientKeys: [], pinPrincipals: [] })).intents).toEqual([]);
    expect(await rpc.record("job", `sha256:${"a".repeat(64)}`, "pilot-alpha", "TEST")).toBe(true);
    expect(await rpc.record("job", `sha256:${"a".repeat(64)}`, "pilot-alpha", "TEST")).toBe(false); // already there: not an error
    expect(await rpc.exists("job", `sha256:${"a".repeat(64)}`)).toBe(true);
    expect(await rpc.exists("job", `sha256:${"b".repeat(64)}`)).toBe(false);
    expect(await rpc.openIntentKeys!({ limit: 5 })).toEqual({ keys: [], next: null });
    expect(calls.map((c) => c.fn)).toEqual([
      "load_foundation_job_ledger_rows", "record_foundation_job_tombstone", "record_foundation_job_tombstone", "foundation_job_tombstoned", "foundation_job_tombstoned", "list_foundation_job_open_intent_keys",
    ]);
    expect(Object.keys(calls[0]!.args)).toEqual(["p_request"]);
    expect(Object.keys(calls[1]!.args)).toEqual(["p_kind", "p_ref_hash", "p_workspace_key", "p_reason"]);
    expect(Object.keys(calls[5]!.args)).toEqual(["p_request"]);
  });

  it("an error answer is thrown as an Error that carries the SQLSTATE, so the ledger's retry rule sees it", async () => {
    const rpc = createSupabaseLedgerRpc({ rpc: async () => ({ data: null, error: { code: "40001", message: "LEDGER_STALE" } }) });
    const thrown = await rpc.apply({ approvals: [], intents: [] }, { approvalsInsert: [], approvalsConsume: [], intentsInsert: [], intentsUpdate: [], clientKeysInsert: [], clientKeysDelete: [], entriesInsert: [] }).catch((e) => e);
    expect(thrown).toBeInstanceOf(SqlRpcError);
    expect(thrown).toMatchObject({ code: "40001", message: expect.stringContaining("LEDGER_STALE") });
  });

  it("the ledger retries 40001, 40P01 and 23505 from the client, gives up on anything else at once, and a thrown transport error is not retried", async () => {
    for (const [code, retried] of [["40001", true], ["40P01", true], ["23505", true], ["P0001", false], ["HTTP_502", false]] as const) {
      await resetLedger(db);
      let failures = 0; // armed after the world is built (its own approval store goes through the same apply)
      const inner = pgliteClient();
      const client: PostgrestRpcClient = { rpc: async (fn, args) => (fn === "apply_foundation_job_ledger" && failures-- > 0 ? { data: null, error: { code, message: "injected" } } : inner.rpc(fn, args)) };
      const ledger = createSqlLedgerFromClient(client, { backoffMs: () => 0 });
      const w = await makeWorld({ ledger, snapshot: () => sqlSnapshot(db) }, { tag: `retry-${code}`, docs: [doc(7700)] });
      if (retried) {
        // the world's own storeApproval already went through the retry; creating the job is the next apply
        failures = 2;
        expect((await w.make().createJobFromApprovedPlan(w.request())).job_id).toBeTruthy();
      } else {
        failures = 1;
        await expect(w.make().createJobFromApprovedPlan(w.request())).rejects.toMatchObject({ code });
      }
    }
    const down = createSqlLedgerFromClient({ rpc: async () => { throw new Error("socket hang up"); } }, { backoffMs: () => 0 });
    await expect(down.transact((s) => s.intents.x)).rejects.toThrow("socket hang up");
  });

  it("end to end on the migration through the client: a controller creates a job, runs a unit, and the keys capability lists and the sweeper releases an orphan", async () => {
    const ledger = createSqlLedgerFromClient(pgliteClient());
    const w = await makeWorld({ ledger, snapshot: () => sqlSnapshot(db) }, { tag: "e2e", docs: [doc(7800)] });
    const a = w.make();
    const created = await a.createJobFromApprovedPlan(w.request({ clientKey: "client-key-e2e-00000001" }));
    expect(created.job_id).toBeTruthy();
    expect((await a.beginUnit({ jobId: created.job_id!, unitId: "u0", maxUnits: 10 })).proceed).toBe(true);
    expect((await ledger.openIntentKeys({})).keys).toHaveLength(1);
    // an orphan beside it
    const o = await makeWorld({ ledger, snapshot: () => sqlSnapshot(db) }, { tag: "e2e-o", docs: [doc(7801)] });
    (o.store as unknown as { nextId: number }).nextId = 50_000;
    const dying: JobStorePort = { ...o.store.port(new Crasher()), enqueue: async () => { throw new SimulatedCrash("before enqueue"); } };
    await expect(createJobAuthority({ ledger, store: dying, authority: o.authority.port(new Crasher()), now: () => o.clock.nowMs }).createJobFromApprovedPlan(o.request({ clientKey: "client-key-e2e-00000002" }))).rejects.toThrow("before enqueue");
    expect((await ledger.openIntentKeys({})).keys).toHaveLength(2);
    const at = o.binding.expiresAtMs + SWEEP_GRACE_MS + 1;
    const swept = await createJobAuthority({ ledger, store: o.store.port(new Crasher()), authority: o.authority.port(new Crasher()), now: () => at }).sweepOrphans({ nowMs: at });
    expect(swept.actions).toMatchObject([{ action: "released_orphan_reservation", units: 40 }]);
    expect((await ledger.openIntentKeys({})).keys).toHaveLength(1); // the running job stays, the orphan left the list
  });
});

describe("the default factory and the registration for the compile worker", () => {
  it("createDefaultSqlLedger refuses to build without the server configuration, with a stable code, and builds with it (no call is made until the ledger is used)", async () => {
    expect(() => createDefaultSqlLedger({ env: {} })).toThrow(SQL_LEDGER_NOT_CONFIGURED);
    let called = 0;
    const ledger = createDefaultSqlLedger({
      env: { NEXT_PUBLIC_SUPABASE_URL: "https://project.example.test", SUPABASE_SERVICE_ROLE_KEY: "k".repeat(40) },
      request: async (path, init) => { called += 1; expect(path).toBe("/rest/v1/rpc/load_foundation_job_ledger_rows"); expect(init?.method).toBe("POST"); return new Response("{}", { status: 500 }); },
    });
    expect(called).toBe(0);
    await expect(ledger.transact((s) => s.intents.missing)).rejects.toMatchObject({ code: "HTTP_500" });
    expect(called).toBe(1);
  });

  it("registerSqlCompileLedgerDeps needs a policy-epoch reader (null = cannot be read) and then buildCompileRunLedgerConfig assembles the worker's config from it", async () => {
    const ledger = createSqlLedgerFromClient(pgliteClient());
    expect(() => registerSqlCompileLedgerDeps({ ledger, policyEpoch: undefined as never })).toThrow(/policyEpoch/);
    await expect(buildCompileRunLedgerConfig()).rejects.toThrow("COMPILE_LEDGER_WIRING_INCOMPLETE"); // nothing registered by the refused call
    registerSqlCompileLedgerDeps({ ledger, policyEpoch: async () => 7 });
    const config = await buildCompileRunLedgerConfig();
    expect(config.unitsPerDocument).toBe(10);
    expect(typeof config.authority.sweepOrphans).toBe("function");
  });

  it("the worker's own housekeeping works unchanged on the SQL ledger: sweepRunLedger (no keys) releases an orphaned reservation, once", async () => {
    const ledger = createSqlLedgerFromClient(pgliteClient());
    const o = await makeWorld({ ledger, snapshot: () => sqlSnapshot(db) }, { tag: "worker-sweep", docs: [doc(7900)] });
    const dying: JobStorePort = { ...o.store.port(new Crasher()), enqueue: async () => { throw new SimulatedCrash("before enqueue"); } };
    await expect(createJobAuthority({ ledger, store: dying, authority: o.authority.port(new Crasher()), now: () => o.clock.nowMs }).createJobFromApprovedPlan(o.request())).rejects.toThrow("before enqueue");
    vi.stubEnv("TAVONEL_COMPILE_LEDGER_MODE", "enforce");
    registerSqlCompileLedgerDeps({ ledger, policyEpoch: async () => 7, store: o.store.port(new Crasher()), sourceAccess: async () => "allow" });
    configureCompileRunLedger(await buildCompileRunLedgerConfig());
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const swept = await sweepRunLedger(o.binding.expiresAtMs + SWEEP_GRACE_MS + 1);
    log.mockRestore();
    expect(swept).toMatchObject({ ok: true, actions: [{ action: "released_orphan_reservation", units: 40 }] });
    const releases = (await sqlSnapshot(db)).entries.filter((e) => e.kind === "reservation_release");
    expect(releases).toHaveLength(1);
  });
});
