/* eslint-disable @typescript-eslint/no-explicit-any -- test support reads untyped JSON */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import type { PGlite } from "@electric-sql/pglite";
import { PsqlSession, openScratchDatabase } from "./compile-job-ledger-sql-psql";
import { ROLES_SQL, type Sql, applyUp, openDb } from "./compile-job-ledger-sql-testkit";
import { applyAuditRateUp } from "./workflow-mcp-durable-testkit";
import { POLICY_EPOCH_RPC } from "./workspace-policy-epoch";
import { applyEpochUp, applyMembershipUp } from "./workspace-policy-epoch-testkit";

/*
  TEST SUPPORT ONLY (W35-08e). The pieces of the Workflow-MCP end-to-end test that are not the test itself:

    - two database backends behind the same fake PostgREST (PGlite always, a throwaway local PostgreSQL 17 through psql when V35_LOCAL_PG_URL is set),
      carrying EVERY migration the path needs: the ledger, the workflow audit/rate tables, the workspace membership tables and the workspace policy epoch;
    - `fakeSupabase`: a `fetch` that answers only `<ORIGIN>/rest/v1/rpc/<fn>` by running the function as service_role on the backend, with switches for
      an epoch outage and a ledger outage. It REFUSES every other URL, so nothing here can reach a network;
    - `startHttpServer`: a REAL Node HTTP server (loopback, ephemeral port) that hands each request to the Next.js route handlers unchanged;
    - `SdkSession`: the OFFICIAL Python MCP SDK client (Streamable HTTP, initialize handshake included) driven line by line from the test.
*/

export const FAKE_ORIGIN = "https://e2e-fake.supabase.test";
export const FAKE_SERVICE_KEY = "e2e-fake-service-key-0123456789abcdef-not-a-secret";
export const PYTHON = process.env.V35_E2E_PYTHON ?? "C:/v35/venvs/core/Scripts/python.exe";
export const SDK_SCRIPT = resolve(import.meta.dirname, "../scripts/e2e/workflow-mcp-sdk-client.py");

type Handled = { status: number; body: unknown };
export type Backend = { name: string; admin: Sql; handle(fn: string, args: Record<string, unknown>): Promise<Handled>; setup(): Promise<void>; teardown(): Promise<void> };

const FN = /^[a-z_]+$/;
const callSql = (fn: string, args: Record<string, unknown>) => {
  if (!FN.test(fn)) throw new Error(`e2e fake PostgREST: refusing function name ${fn}`);
  const names = Object.keys(args);
  const params = names.map((name, i) => `${name} => $${i + 1}${typeof args[name] === "object" && args[name] !== null ? "::jsonb" : ""}`);
  return { sql: `select public.${fn}(${params.join(", ")}) as r`, values: names.map((n) => (typeof args[n] === "object" && args[n] !== null ? JSON.stringify(args[n]) : args[n])) };
};
const asHandled = (run: () => Promise<{ rows: Array<{ r: unknown }> }>) => run().then(
  (res): Handled => ({ status: 200, body: res.rows[0]?.r ?? null }),
  (error: { code?: string; message?: string }): Handled => ({ status: error.code === "40001" || error.code === "23505" ? 409 : 400, body: { code: error.code ?? "XX000", message: String(error.message ?? error).slice(0, 300) } }),
);

/** Every migration the Workflow-MCP path touches, in the repository's own order (membership -> ledger -> audit/rate -> epoch is not the order: epoch needs membership only). */
async function applyAll(db: Sql) {
  await db.exec(ROLES_SQL);
  await applyMembershipUp(db);
  await applyUp(db);
  await applyAuditRateUp(db);
  await applyEpochUp(db);
}

export function pgliteBackend(): Backend {
  let db: PGlite;
  return {
    name: "PGlite",
    get admin() { return db as unknown as Sql; },
    async setup() { db = await openDb(); await applyAll(db as unknown as Sql); },
    async teardown() { await db?.close(); },
    // One transaction per call as service_role (the only role the product uses); PGlite serialises them on its single connection.
    handle: (fn, args) => {
      const { sql, values } = callSql(fn, args);
      return asHandled(() => db.transaction(async (tx) => { await tx.exec("set local role service_role"); return tx.query<{ r: unknown }>(sql, values); }));
    },
  };
}

export function realPgBackend(url: string, connections = 8): Backend {
  let scratch: Awaited<ReturnType<typeof openScratchDatabase>>;
  let admin: PsqlSession;
  const free: PsqlSession[] = [];
  const waiting: Array<(s: PsqlSession) => void> = [];
  const acquire = () => new Promise<PsqlSession>((ok) => { const s = free.pop(); if (s) ok(s); else waiting.push(ok); });
  const release = (s: PsqlSession) => { const next = waiting.shift(); if (next) next(s); else free.push(s); };
  return {
    name: "real PostgreSQL 17",
    get admin() { return admin; },
    async setup() {
      scratch = await openScratchDatabase(url);
      admin = scratch.open();
      await applyAll(admin);
      for (let i = 0; i < connections; i += 1) free.push(scratch.open(["set role service_role"]));
    },
    async teardown() { await scratch?.drop(); },
    async handle(fn, args) {
      const { sql, values } = callSql(fn, args);
      const session = await acquire();
      try { return await asHandled(() => session.query<{ r: unknown }>(sql, values)); } finally { release(session); }
    },
  };
}

export type FakeSupabaseState = { epochDown: boolean; ledgerDown: boolean; calls: string[]; epochReads: number; epochKeys: string[]; onEpochRead?: (n: number) => void | Promise<void>; failures: Array<{ fn: string; status: number; body: unknown }> };
export function fakeSupabase(backend: () => Backend) {
  const state: FakeSupabaseState = { epochDown: false, ledgerDown: false, calls: [], epochReads: 0, epochKeys: [], failures: [] };
  const reply = (handled: Handled) => new Response(JSON.stringify(handled.body, (_k, v) => (typeof v === "bigint" ? Number(v) : v)), { status: handled.status, headers: { "content-type": "application/json" } });
  async function fetch(input: unknown, init?: RequestInit): Promise<Response> {
    const url = typeof input === "string" ? input : String((input as { url?: string }).url ?? input);
    const prefix = `${FAKE_ORIGIN}/rest/v1/rpc/`;
    if (!url.startsWith(prefix)) throw new Error(`e2e: refusing a request to ${url}`);
    const fn = url.slice(prefix.length);
    const args = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    state.calls.push(fn);
    if (fn === POLICY_EPOCH_RPC) {
      state.epochReads += 1;
      state.epochKeys.push(String(args.p_workspace_key));
      await state.onEpochRead?.(state.epochReads);
      if (state.epochDown) return reply({ status: 503, body: "" });
    } else if (state.ledgerDown) return reply({ status: 503, body: { code: "PGRST000", message: "connection refused" } });
    const handled = await backend().handle(fn, args);
    if (handled.status >= 400) state.failures.push({ fn, status: handled.status, body: handled.body });
    return reply(handled);
  }
  return { fetch, state };
}

/* ---------------------------------------------------------------- a real HTTP server over the route handlers */

export type RouteModule = Partial<Record<"GET" | "POST" | "DELETE" | "OPTIONS" | "PUT" | "PATCH" | "HEAD", (request: Request) => Response | Promise<Response>>>;
export async function startHttpServer(routes: Record<string, RouteModule>): Promise<{ origin: string; close(): Promise<void>; seen: Array<{ method: string; path: string; status: number }> }> {
  const seen: Array<{ method: string; path: string; status: number }> = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", async () => {
      const method = req.method ?? "GET";
      const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
      let response: Response;
      try {
        const handler = routes[url.pathname]?.[method as keyof RouteModule];
        if (!handler) response = new Response(null, { status: 404 });
        else {
          const headers = new Headers();
          for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v); else if (Array.isArray(v)) headers.set(k, v.join(", "));
          const body = chunks.length && method !== "GET" && method !== "HEAD" ? Buffer.concat(chunks) : undefined;
          response = await handler(new Request(url.toString(), { method, headers, body }));
        }
      } catch (error) {
        response = new Response(JSON.stringify({ error: String((error as Error).message).slice(0, 200) }), { status: 500, headers: { "content-type": "application/json" } });
      }
      seen.push({ method, path: url.pathname, status: response.status });
      const out: Record<string, string> = {};
      response.headers.forEach((v, k) => { out[k] = v; });
      res.writeHead(response.status, out);
      res.end(Buffer.from(await response.arrayBuffer()));
    });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const port = (server.address() as AddressInfo).port;
  return { origin: `http://127.0.0.1:${port}`, close: () => new Promise((ok) => { server.close(() => ok()); server.closeAllConnections?.(); }), seen };
}

/* ------------------------------------------------------------------ the official MCP SDK client (Python) */

export class SdkSession {
  private child: ChildProcessWithoutNullStreams;
  private buffer = "";
  private queue: Array<(line: any) => void> = [];
  private lines: any[] = [];
  private stderr = "";
  ready: Promise<any>;
  constructor(url: string, token: string) {
    this.child = spawn(PYTHON, ["-I", SDK_SCRIPT, url, token], { stdio: ["pipe", "pipe", "pipe"], env: { PATH: process.env.PATH ?? "", SYSTEMROOT: process.env.SYSTEMROOT ?? "", PYTHONIOENCODING: "utf-8", PYTHONDONTWRITEBYTECODE: "1" } as unknown as NodeJS.ProcessEnv });
    this.child.stdout.setEncoding("utf8");
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (d: string) => { this.stderr += d; });
    this.child.stdout.on("data", (chunk: string) => {
      this.buffer += chunk;
      let at: number;
      while ((at = this.buffer.indexOf("\n")) >= 0) {
        const line = this.buffer.slice(0, at).trim();
        this.buffer = this.buffer.slice(at + 1);
        if (!line) continue;
        let parsed: any;
        try { parsed = JSON.parse(line); } catch { parsed = { error: `non-JSON line from the SDK client: ${line.slice(0, 120)}` }; }
        const waiter = this.queue.shift();
        if (waiter) waiter(parsed); else this.lines.push(parsed);
      }
    });
    this.child.on("exit", () => { for (const waiter of this.queue.splice(0)) waiter({ error: `SDK client exited. stderr: ${this.stderr.slice(-400)}` }); });
    this.ready = this.next();
  }
  private next(): Promise<any> {
    const early = this.lines.shift();
    if (early) return Promise.resolve(early);
    return new Promise((ok) => { this.queue.push(ok); });
  }
  private async send(cmd: unknown): Promise<any> {
    const answer = this.next();
    this.child.stdin.write(`${JSON.stringify(cmd)}\n`);
    return answer;
  }
  listTools(): Promise<string[]> { return this.send({ op: "list_tools" }).then((a) => a.tools ?? Promise.reject(new Error(JSON.stringify(a)))); }
  /** The tool's structured envelope (the same JSON the MCP server returns), or throws with the SDK-level error. */
  async call(tool: string, args: Record<string, unknown>): Promise<any> {
    const answer = await this.send({ op: "call", tool, args });
    if (answer.error) throw new Error(`MCP SDK call ${tool} failed: ${answer.error}`);
    return answer.structured;
  }
  async close(): Promise<void> {
    try { this.child.stdin.write(`${JSON.stringify({ op: "close" })}\n`); this.child.stdin.end(); } catch { /* already gone */ }
    await new Promise<void>((ok) => { const timer = setTimeout(() => { this.child.kill(); ok(); }, 5000); this.child.on("exit", () => { clearTimeout(timer); ok(); }); if (this.child.exitCode !== null) { clearTimeout(timer); ok(); } });
  }
}
