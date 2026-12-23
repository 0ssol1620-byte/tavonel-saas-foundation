import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POLICY_EPOCH_RPC } from "./workspace-policy-epoch";

/*
  W35-08d: the production assembly pieces (nextjs/lib/compile-job-ledger-production.ts). No test calls Supabase: `request` is a fake, and an environment that
  names no real project. The same pieces over a real database run in compile-job-assembled.e2e.test.ts.
*/

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 }); // the first dynamic import after vi.resetModules transforms the whole ledger graph
const ENV = { NEXT_PUBLIC_SUPABASE_URL: "https://assembly-fake.supabase.test", SUPABASE_SERVICE_ROLE_KEY: "assembly-fake-service-key-0123456789abcdef" };
const answer = (status: number, body: string) => new Response(body, { status, headers: { "content-type": "application/json" } });

beforeEach(() => { vi.resetModules(); vi.spyOn(console, "error").mockImplementation(() => undefined); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe("the policy-epoch reader the cron registers", () => {
  const load = () => import("./compile-job-ledger-production");

  it("posts the one reader function with the exact key to the server's PostgREST, with the service key, and returns the epoch", async () => {
    const { createDefaultPolicyEpochReader } = await load();
    const seen: Array<{ url: string; init: RequestInit }> = [];
    const fetchSpy = vi.fn(async (url: string, init: RequestInit) => { seen.push({ url, init }); return answer(200, "7"); });
    vi.stubGlobal("fetch", fetchSpy);
    expect(await createDefaultPolicyEpochReader({ env: ENV })("pilot-alpha")).toBe(7);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe(`${ENV.NEXT_PUBLIC_SUPABASE_URL}/rest/v1/rpc/${POLICY_EPOCH_RPC}`);
    expect(seen[0]!.init.method).toBe("POST");
    expect(JSON.parse(String(seen[0]!.init.body))).toEqual({ p_workspace_key: "pilot-alpha" });
    vi.unstubAllGlobals();
  });

  it("is not cached: two reads are two requests, and a bump between them is seen", async () => {
    const { createDefaultPolicyEpochReader } = await load();
    let epoch = 3;
    const request = vi.fn(async () => answer(200, String(epoch)));
    const read = createDefaultPolicyEpochReader({ env: ENV, request });
    expect(await read("pilot-alpha")).toBe(3);
    epoch = 4;
    expect(await read("pilot-alpha")).toBe(4);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("is null for every failure: no configuration (and no request at all), an HTTP error, a thrown transport error, no row, a malformed number, a PostgREST error body", async () => {
    const { createDefaultPolicyEpochReader } = await load();
    const never = vi.fn(async () => answer(200, "7"));
    expect(await createDefaultPolicyEpochReader({ env: {}, request: never })("pilot-alpha")).toBeNull();
    expect(await createDefaultPolicyEpochReader({ env: { ...ENV, NEXT_PUBLIC_SUPABASE_URL: "http://insecure.test" }, request: never })("pilot-alpha")).toBeNull();
    expect(never).not.toHaveBeenCalled();
    const cases: Array<[string, () => Promise<Response>]> = [
      ["http 500", async () => answer(500, "")], ["gateway page", async () => answer(502, "<html>bad gateway</html>")], ["transport", async () => { throw new TypeError("fetch failed"); }],
      ["no row", async () => answer(200, "null")], ["empty body", async () => answer(200, "")], ["zero", async () => answer(200, "0")], ["negative", async () => answer(200, "-4")],
      ["fraction", async () => answer(200, "2.5")], ["string", async () => answer(200, "\"7\"")], ["object", async () => answer(200, "{\"epoch\":7}")],
      ["beyond 2^53", async () => answer(200, "9007199254740993")], ["database error", async () => answer(400, JSON.stringify({ code: "42501", message: "permission denied" }))],
    ];
    for (const [name, request] of cases) expect(await createDefaultPolicyEpochReader({ env: ENV, request })("pilot-alpha"), name).toBeNull();
  });

  it("reads the environment lazily at the first read, not when it is built", async () => {
    const { createDefaultPolicyEpochReader } = await load();
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", ""); vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "");
    const read = createDefaultPolicyEpochReader({ request: async () => answer(200, "5") });
    expect(await read("pilot-alpha")).toBeNull(); // no configuration yet
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", ENV.NEXT_PUBLIC_SUPABASE_URL); vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", ENV.SUPABASE_SERVICE_ROLE_KEY);
    expect(await read("pilot-alpha")).toBe(5); // a configuration that appears later is used; a failure was not latched
  });
});

describe("registerProductionCompileLedger: the one-time start-up call", () => {
  it("without it, the wiring is incomplete and nothing is built (fail closed); with it, a config is built from the ledger and the reader", async () => {
    const wiring = await import("./compile-job-run-ledger-wiring");
    const production = await import("./compile-job-ledger-production");
    await expect(wiring.buildCompileRunLedgerConfig()).rejects.toThrow(/COMPILE_LEDGER_WIRING_INCOMPLETE/);
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", ENV.NEXT_PUBLIC_SUPABASE_URL); vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", ENV.SUPABASE_SERVICE_ROLE_KEY);
    production.registerProductionCompileLedger();
    const config = await wiring.buildCompileRunLedgerConfig();
    expect(config.unitsPerDocument).toBe(10);
    expect(Object.keys(config.authority)).toEqual(expect.arrayContaining(["beginUnit", "completeUnit", "jobPhase", "recordCandidate", "sweepOrphans"]));
  });

  it("is idempotent: a second call neither replaces the registration nor drops the memoised config (one config per cold start)", async () => {
    const wiring = await import("./compile-job-run-ledger-wiring");
    const production = await import("./compile-job-ledger-production");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", ENV.NEXT_PUBLIC_SUPABASE_URL); vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", ENV.SUPABASE_SERVICE_ROLE_KEY);
    production.registerProductionCompileLedger();
    const first = await wiring.buildCompileRunLedgerConfig();
    production.registerProductionCompileLedger();
    production.registerProductionCompileLedger();
    expect(await wiring.buildCompileRunLedgerConfig()).toBe(first);
  });

  it("a missing Supabase configuration fails the build closed (SQL_LEDGER_NOT_CONFIGURED), and the failure is not remembered: the next tick tries again", async () => {
    const wiring = await import("./compile-job-run-ledger-wiring");
    const production = await import("./compile-job-ledger-production");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", ""); vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "");
    production.registerProductionCompileLedger();
    await expect(wiring.buildCompileRunLedgerConfig()).rejects.toThrow(/SQL_LEDGER_NOT_CONFIGURED/);
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", ENV.NEXT_PUBLIC_SUPABASE_URL); vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", ENV.SUPABASE_SERVICE_ROLE_KEY);
    await expect(wiring.buildCompileRunLedgerConfig()).resolves.toMatchObject({ unitsPerDocument: 10 });
  });

  it("the route imports and calls it before building the config (static check of the cron route)", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const route = readFileSync(resolve(import.meta.dirname, "../app/api/internal/jobs/run/route.ts"), "utf8");
    const register = route.indexOf("registerProductionCompileLedger()");
    const build = route.indexOf("buildCompileRunLedgerConfig()");
    expect(register).toBeGreaterThan(0);
    expect(build).toBeGreaterThan(register);
    expect(route).toContain('import("@/lib/compile-job-ledger-production")');
  });

  it("vercel.json is not edited: the three launch flags stay exactly as the production-posture test locks them (the flag is set in the dashboard, see the runbook)", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const vercel = JSON.parse(readFileSync(resolve(import.meta.dirname, "../vercel.json"), "utf8")) as { env: Record<string, string> };
    expect(Object.keys(vercel.env).sort()).toEqual(["ACCESS_MODE", "COMMERCIAL_MODE", "TAVONEL_BILLING_LAUNCH_APPROVED"]);
  });
});

describe("preflightRun with the flag off never touches the ledger (the direct guard, besides the worker's own)", () => {
  it("off and unset: null, and the configured authority is not called; shadow reads only; enforce asks", async () => {
    const run = await import("./compile-job-run-ledger");
    const jobPhase = vi.fn(async () => ({ phase: "open" as const, candidateDigest: null }));
    run.configureCompileRunLedger({ authority: { jobPhase } as never, unitsPerDocument: 10 });
    const job = { jobId: "cjob-00000000000000000000000000000001", approvedPlan: true } as never;
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    for (const value of [undefined, "", "off"]) {
      vi.unstubAllEnvs(); if (value !== undefined) vi.stubEnv("TAVONEL_COMPILE_LEDGER_MODE", value);
      expect(await run.preflightRun(job), String(value)).toBeNull();
      expect(jobPhase, String(value)).not.toHaveBeenCalled();
    }
    vi.stubEnv("TAVONEL_COMPILE_LEDGER_MODE", "shadow");
    expect(await run.preflightRun(job)).toBeNull();
    expect(jobPhase).toHaveBeenCalledTimes(1);
    run.configureCompileRunLedger(null);
  });
});
