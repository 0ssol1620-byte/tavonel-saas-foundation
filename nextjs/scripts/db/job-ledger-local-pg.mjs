/**
 * Throwaway local PostgreSQL for the OPTIONAL real-database suites of the V35 job ledger (W35-08b).
 *
 *   node scripts/db/job-ledger-local-pg.mjs up   [--port 54331] [--fast]
 *   node scripts/db/job-ledger-local-pg.mjs dsn  [--port 54331]
 *   node scripts/db/job-ledger-local-pg.mjs down [--port 54331]
 *
 * Then, in the shell that runs the tests:  V35_LOCAL_PG_URL=<the dsn printed by `up`>  npx vitest run lib/compile-job-ledger-sql.realpg.test.ts
 *
 * Safe by construction:
 *  - a PRIVATE data directory C:/ClaudeTemp/v35-job-ledger-pg-<port> with a marker file; `down` removes only a directory that carries it;
 *  - loopback only (listen_addresses=127.0.0.1), trust auth, default port 54331 (never 5432), so no existing instance is reached;
 *  - `up` refuses when the port already answers or when the directory exists unmarked; it never connects to anything else;
 *  - it applies NOTHING: the test suite applies the migration itself, into the database it creates.
 * Binaries: PG_BIN (directory), else the Windows default install (C:/Program Files/PostgreSQL/17/bin).
 * `--fast` sets fsync=off for bulk-load speed; commit latencies measured that way are NOT durable-commit latencies.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { join, resolve, sep } from "node:path";

export const ROOT = "C:/ClaudeTemp";
export const MARKER = ".tavonel-v35-job-ledger-pg";
const MARKER_BODY = "tavonel-v35-job-ledger-throwaway-pg v1";
const HOST = "127.0.0.1";
export const DATABASE = "v35_ledger";

export function parseArguments(argv) {
  const [command, ...rest] = argv;
  if (!["up", "down", "dsn"].includes(command)) throw new Error("usage: job-ledger-local-pg.mjs up|down|dsn [--port <n>] [--fast]");
  const options = { command, port: 54331, fast: false };
  for (let i = 0; i < rest.length; i += 1) {
    if (rest[i] === "--port") options.port = Number(rest[++i]);
    else if (rest[i] === "--fast") options.fast = true;
    else throw new Error(`unknown argument ${rest[i]}`);
  }
  if (!Number.isInteger(options.port) || options.port < 1024 || options.port > 65535 || options.port === 5432) throw new Error("refused: --port must be an integer in 1024-65535 and not 5432");
  return options;
}

export const dirFor = (port) => `${ROOT}/v35-job-ledger-pg-${port}`;
export const dsnFor = (port) => `postgres://postgres@${HOST}:${port}/${DATABASE}`;

function binaries(env = process.env) {
  const bin = env.PG_BIN || (process.platform === "win32" ? "C:/Program Files/PostgreSQL/17/bin" : "");
  const exe = (name) => (bin ? join(bin, process.platform === "win32" ? `${name}.exe` : name) : name);
  return { initdb: exe("initdb"), pgCtl: exe("pg_ctl"), psql: exe("psql") };
}

/** The directory when it is a marked directory directly under ROOT; null when absent; throws when it is anything else. */
export function resolveOwned(dir) {
  if (!existsSync(dir)) return null;
  const real = realpathSync(dir);
  if (!real.startsWith(realpathSync(ROOT) + sep)) throw new Error(`refused: ${dir} is outside ${ROOT}`);
  const marker = join(real, MARKER);
  if (!existsSync(marker) || readFileSync(marker, "utf8") !== MARKER_BODY) throw new Error(`refused: ${dir} carries no marker of this tool`);
  return real;
}

const answers = (port) => new Promise((done) => {
  const socket = net.connect({ host: HOST, port });
  socket.once("connect", () => { socket.destroy(); done(true); });
  socket.once("error", () => done(false));
});

export async function up({ port, fast }) {
  const dir = dirFor(port);
  if (await answers(port)) throw new Error(`refused: something already listens on ${HOST}:${port}`);
  if (existsSync(dir) && !resolveOwned(dir)) throw new Error(`refused: ${dir} exists`);
  if (resolveOwned(dir)) throw new Error(`refused: ${dir} is left from an earlier run; run \`down --port ${port}\` first`);
  if (!existsSync(ROOT)) throw new Error(`refused: ${ROOT} does not exist`);
  const { initdb, pgCtl, psql } = binaries();
  mkdirSync(dir);
  writeFileSync(join(dir, MARKER), MARKER_BODY);
  const data = join(dir, "data");
  execFileSync(initdb, ["-D", data, "-U", "postgres", "-E", "UTF8", "--auth=trust", "--locale=C"], { stdio: ["ignore", "pipe", "pipe"] });
  const options = [`-p ${port}`, `-c listen_addresses=${HOST}`, "-c max_connections=100", "-c unix_socket_directories=", ...(fast ? ["-c fsync=off", "-c synchronous_commit=off"] : [])].join(" ");
  // stdio "ignore": the server inherits pg_ctl's handles on Windows, so a pipe here would never close.
  execFileSync(pgCtl, ["-D", data, "-l", join(dir, "server.log"), "-o", options, "-w", "-t", "60", "start"], { stdio: "ignore" });
  execFileSync(psql, ["-X", "-q", "-h", HOST, "-p", String(port), "-U", "postgres", "-d", "postgres", "-c", `create database ${DATABASE}`], { stdio: ["ignore", "pipe", "pipe"] });
  return dsnFor(port);
}

export async function down({ port }) {
  const dir = resolveOwned(dirFor(port));
  if (!dir) return false;
  const { pgCtl } = binaries();
  spawnSync(pgCtl, ["-D", join(dir, "data"), "-m", "fast", "-w", "-t", "60", "stop"], { stdio: "ignore" });
  rmSync(dir, { recursive: true, force: true });
  return true;
}

if (resolve(process.argv[1] ?? "") === resolve(import.meta.filename)) {
  const options = parseArguments(process.argv.slice(2));
  if (options.command === "up") console.log(await up(options));
  else if (options.command === "dsn") console.log(dsnFor(options.port));
  else console.log((await down(options)) ? "removed" : "nothing to remove");
}
