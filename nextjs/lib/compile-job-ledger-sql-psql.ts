import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { join } from "node:path";
import type { Sql } from "./compile-job-ledger-sql-testkit";

/*
  Test support for the OPTIONAL real-PostgreSQL suites (W35-08b). The repository has no PostgreSQL driver and this lane may not add
  one, so a session is one long-lived `psql` process (the convention of nextjs/scripts/db/local-cluster.mjs): statements go to its
  stdin, results come back as one line of JSON, errors as `ERROR:  <sqlstate>: <message>` (VERBOSITY=verbose). Nothing here
  reads an environment secret: the only input is V35_LOCAL_PG_URL, and it is refused unless it points at the loopback interface
  AND the server reports a data directory made by nextjs/scripts/db/job-ledger-local-pg.mjs.
*/

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
export const THROWAWAY_DIR_MARK = "v35-job-ledger-pg-";

export type LocalPg = { url: string; host: string; port: number };

/** Parse and vet the URL: loopback host only. Throws (never connects) for anything else. */
export function parseLocalPgUrl(raw: string): LocalPg {
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error("V35_LOCAL_PG_URL is not a URL"); }
  if (!["postgres:", "postgresql:"].includes(url.protocol)) throw new Error("V35_LOCAL_PG_URL must be a postgres:// URL");
  if (!LOOPBACK.has(url.hostname)) throw new Error(`refused: V35_LOCAL_PG_URL host ${url.hostname} is not loopback`);
  if (url.searchParams.has("host") || url.searchParams.has("hostaddr") || url.searchParams.has("service")) throw new Error("refused: V35_LOCAL_PG_URL may not carry host/hostaddr/service parameters");
  return { url: raw, host: url.hostname, port: Number(url.port || 5432) };
}

export const psqlBinary = (): string => join(process.env.PG_BIN || "C:/Program Files/PostgreSQL/17/bin", process.platform === "win32" ? "psql.exe" : "psql");

const literal = (value: unknown): string => {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "number" || typeof value === "bigint") return String(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (Array.isArray(value)) return `'{${value.map((v) => `"${String(v).replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`).join(",")}}'`;
  return `'${String(value).replaceAll("'", "''")}'`;
};
const inline = (sql: string, params: unknown[]): string => {
  let out = sql;
  for (let i = params.length; i >= 1; i -= 1) out = out.replaceAll(new RegExp(`\\$${i}(?![0-9])`, "g"), () => literal(params[i - 1]));
  return out;
};

export class PgError extends Error {
  constructor(message: string, public readonly code: string | null) { super(message); }
}

export class PsqlSession implements Sql {
  private readonly child: ChildProcessWithoutNullStreams;
  private out = "";
  private err = "";
  private seq = 0;
  private tail: Promise<unknown> = Promise.resolve();
  private poke: (() => void) | null = null;
  private dead: Error | null = null;

  constructor(url: string, setup: string[] = []) {
    this.child = spawn(psqlBinary(), ["-X", "-q", "-A", "-t", "-d", url], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    this.child.stdout.setEncoding("utf8");
    this.child.stderr.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => { this.out += chunk; this.poke?.(); });
    this.child.stderr.on("data", (chunk: string) => { this.err += chunk; this.poke?.(); });
    this.child.on("exit", (code) => { this.dead = new Error(`psql exited with ${code}`); this.poke?.(); });
    this.child.stdin.on("error", () => undefined);
    this.child.stdin.write("\\set VERBOSITY verbose\n\\set ON_ERROR_STOP off\n\\pset format unaligned\n");
    for (const statement of setup) this.child.stdin.write(`${statement};\n`);
  }

  /** Send one block of text, wait for both sentinels (stdout and stderr), return what each stream carried. */
  private send(text: string): Promise<{ out: string; err: string }> {
    const run = async () => {
      if (this.dead) throw this.dead;
      const id = ++this.seq;
      const endOut = `@@OUT${id}@@`;
      const endErr = `@@ERR${id}@@`;
      this.out = "";
      this.err = "";
      this.child.stdin.write(`${text}\n\\echo ${endOut}\n\\warn ${endErr}\n`);
      const started = Date.now();
      while (!(this.out.includes(endOut) && this.err.includes(endErr))) {
        if (this.dead) throw this.dead;
        if (Date.now() - started > 300_000) throw new Error("psql statement timed out after 300 s");
        await new Promise<void>((resolve) => { this.poke = resolve; setTimeout(resolve, 250); });
      }
      return { out: this.out.replace(endOut, "").trim(), err: this.err.replace(endErr, "").trim() };
    };
    const next = this.tail.then(run, run);
    this.tail = next.catch(() => undefined);
    return next;
  }

  private static failure(err: string): PgError | null {
    const hit = /^(?:ERROR|FATAL|PANIC):\s+([0-9A-Z]{5}):\s+([\s\S]*)$/m.exec(err);
    return hit ? new PgError(hit[2]!, hit[1]!) : null;
  }

  async exec(sql: string): Promise<unknown> {
    const { err } = await this.send(sql.trimEnd().endsWith(";") ? sql : `${sql};`);
    const failure = PsqlSession.failure(err);
    if (failure) { await this.send("rollback;").catch(() => undefined); throw failure; }
    return undefined;
  }

  async query<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<{ rows: T[] }> {
    const text = inline(sql, params).trim().replace(/;$/, "");
    const isSelect = /^(select|with)\b/i.test(text);
    const { out, err } = await this.send(isSelect ? `select coalesce(jsonb_agg(to_jsonb(q)), '[]'::jsonb)::text from (${text}) q;` : `${text};`);
    const failure = PsqlSession.failure(err);
    if (failure) throw failure;
    return { rows: isSelect ? (JSON.parse(out) as T[]) : [] };
  }

  async close(): Promise<void> {
    if (this.dead) return;
    this.child.stdin.write("\\q\n");
    await new Promise<void>((resolve) => { this.child.once("exit", () => resolve()); setTimeout(() => { this.child.kill(); resolve(); }, 5_000); });
  }
}

/** Replace the database name in a postgres URL. */
export const withDatabase = (raw: string, database: string): string => { const url = new URL(raw); url.pathname = `/${database}`; return url.toString(); };

/** Vet the instance (loopback + a data directory made by job-ledger-local-pg.mjs), create a scratch database, return sessions factory. */
export async function openScratchDatabase(raw: string) {
  const local = parseLocalPgUrl(raw);
  const admin = new PsqlSession(raw);
  const dir = String((await admin.query<{ d: string }>("select current_setting('data_directory') as d")).rows[0]!.d).replaceAll("\\", "/");
  if (!dir.includes(`/${THROWAWAY_DIR_MARK}`)) { await admin.close(); throw new Error(`refused: the server at ${local.host}:${local.port} is not a throwaway instance made by job-ledger-local-pg.mjs (${dir})`); }
  const name = `v35_ledger_t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  await admin.exec(`create database ${name}`);
  const url = withDatabase(raw, name);
  const sessions: PsqlSession[] = [];
  const open = (setup: string[] = []) => { const session = new PsqlSession(url, setup); sessions.push(session); return session; };
  return {
    url, name, open,
    async drop() {
      await Promise.all(sessions.map((s) => s.close()));
      await admin.exec(`drop database if exists ${name} with (force)`).catch(() => undefined);
      await admin.close();
    },
  };
}
