#!/usr/bin/env node
/**
 * Daily logical backup of the production database into R2 (ops-gaps follow-up, 2026-12-12).
 *
 *   node scripts/db/database-backup.mjs            # dry run: prints the plan, writes nothing
 *   node scripts/db/database-backup.mjs --execute  # pg_dump, then PUT dump + manifest to R2
 *
 * Why this exists: the Supabase project is on the Free plan, which reports no project backups
 * (docs/OPERATIONS_READINESS_2026-08-30.md). Until a paid plan decision is made, this is the
 * interim disaster copy. A daily dump bounds data loss at roughly 24 hours. It does not meet
 * the 15-minute RPO threshold the restore drill measures against, and it does not prove a
 * restore works. Both stay open until the paid-plan decision and a drill against a real dump.
 *
 * Shape follows the neighbouring drill scripts:
 *
 *   The DSN arrives in TAVONEL_DB_BACKUP_DSN and reaches pg_dump through PG* variables, never
 *   on its command line, and is never printed. It must be a direct or session-mode connection
 *   (port 5432). A transaction-mode pooler connection cannot hold the snapshot pg_dump needs.
 *
 *   The dump is pg_dump custom format, so pg_restore can select objects and parallelise. The
 *   object key is dated and the manifest beside it records size and SHA-256, so a later drill
 *   can prove which bytes it restored. Nothing here deletes older backups. Retention is an R2
 *   lifecycle rule on the db-backups/ prefix, set by the operator (docs/runbooks/DB_BACKUP.md).
 *
 *   R2 credentials are the same four variables the application already uses. The bucket is
 *   private and production code never reads the db-backups/ prefix.
 */
import { createHash, createHmac } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const BACKUP_PREFIX = "db-backups/";
export const MANIFEST_VERSION = "tavonel.db_backup.v1";
export const REQUIRED_EXECUTE_ENV = [
  "TAVONEL_DB_BACKUP_DSN",
  "R2_ACCOUNT_ID",
  "R2_BUCKET",
  "R2_ACCESS_KEY_ID",
  "R2_SECRET_ACCESS_KEY",
];

export class BackupRefusal extends Error {
  constructor(code, message) {
    super(`${code}: ${message}`);
    this.name = "BackupRefusal";
    this.code = code;
  }
}

const pad = (n) => String(n).padStart(2, "0");

/** Dated object key for a dump taken at `date`. Sortable, and grouped by day for lifecycle rules. */
export function backupKey(date) {
  const y = date.getUTCFullYear();
  const m = pad(date.getUTCMonth() + 1);
  const d = pad(date.getUTCDate());
  const stamp = `${y}${m}${d}T${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
  return `${BACKUP_PREFIX}${y}/${m}/${d}/tavonel-${stamp}.dump`;
}

export function manifestKey(dumpKey) {
  return `${dumpKey}.manifest.json`;
}

export function parseArguments(argv) {
  const args = { execute: false };
  for (const arg of argv) {
    if (arg === "--execute") args.execute = true;
    else throw new BackupRefusal("ARGUMENT_UNKNOWN", `unknown argument: ${arg}`);
  }
  return args;
}

/**
 * PG* variables for pg_dump, parsed from the DSN the way database-restore-drill.mjs does it.
 * The password lands in PGPASSWORD only. Nothing returned here is safe to log as a whole.
 */
export function pgEnvFromDsn(dsn, base = process.env) {
  let url;
  try {
    url = new URL(dsn);
  } catch {
    throw new BackupRefusal("DSN_INVALID", "TAVONEL_DB_BACKUP_DSN is not a URL");
  }
  if (!/^postgres(ql)?:$/.test(url.protocol) || !url.hostname || url.pathname.length < 2) {
    throw new BackupRefusal("DSN_INVALID", "TAVONEL_DB_BACKUP_DSN is not a postgres DSN with a database");
  }
  if (url.port === "6543") {
    throw new BackupRefusal(
      "DSN_POOLER",
      "port 6543 is the transaction-mode pooler. pg_dump needs a direct or session-mode connection on 5432",
    );
  }
  const env = {
    ...base,
    PGHOST: url.hostname.replace(/^\[|\]$/g, ""),
    PGPORT: url.port || "5432",
    PGDATABASE: decodeURIComponent(url.pathname.slice(1)),
    PGUSER: decodeURIComponent(url.username),
    PGPASSWORD: decodeURIComponent(url.password),
    PGSSLMODE: url.searchParams.get("sslmode") || "require",
  };
  for (const name of ["PGSERVICE", "PGSERVICEFILE", "PGHOSTADDR", "PGOPTIONS"]) delete env[name];
  return env;
}

const sha256Hex = (data) => createHash("sha256").update(data).digest("hex");
const hmac = (key, data) => createHmac("sha256", key).update(data).digest();

/**
 * SigV4-signed PUT request for one R2 object. R2 speaks the S3 API with region "auto".
 * Returns the URL and headers to send. The secret key never leaves this function.
 */
export function signR2Put({ accountId, bucket, key, body, accessKeyId, secretAccessKey, date = new Date() }) {
  const host = `${accountId}.r2.cloudflarestorage.com`;
  const path = `/${bucket}/${key.split("/").map(encodeURIComponent).join("/")}`;
  const amzDate = date.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = sha256Hex(body);
  const canonicalHeaders =
    `host:${host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`;
  const signedHeaders = "host;x-amz-content-sha256;x-amz-date";
  const canonicalRequest = ["PUT", path, "", canonicalHeaders, signedHeaders, payloadHash].join("\n");
  const scope = `${dateStamp}/auto/s3/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256Hex(canonicalRequest)].join("\n");
  const signingKey = hmac(hmac(hmac(hmac(`AWS4${secretAccessKey}`, dateStamp), "auto"), "s3"), "aws4_request");
  const signature = createHmac("sha256", signingKey).update(stringToSign).digest("hex");
  return {
    url: `https://${host}${path}`,
    headers: {
      Authorization:
        `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, ` +
        `SignedHeaders=${signedHeaders}, Signature=${signature}`,
      "x-amz-content-sha256": payloadHash,
      "x-amz-date": amzDate,
    },
  };
}

/** Manifest recorded beside each dump. Identifies the bytes, carries no connection detail. */
export function buildManifest({ key, bytes, sha256, createdAt }) {
  return {
    schemaVersion: MANIFEST_VERSION,
    createdAt: createdAt.toISOString(),
    key,
    bytes,
    sha256,
    format: "pg_dump-custom",
    tool: "scripts/db/database-backup.mjs",
  };
}

async function putObject(env, key, body, contentType) {
  const { url, headers } = signR2Put({
    accountId: env.R2_ACCOUNT_ID,
    bucket: env.R2_BUCKET,
    key,
    body,
    accessKeyId: env.R2_ACCESS_KEY_ID,
    secretAccessKey: env.R2_SECRET_ACCESS_KEY,
  });
  const response = await fetch(url, {
    method: "PUT",
    headers: { ...headers, "Content-Type": contentType },
    body,
    signal: AbortSignal.timeout(600_000),
  });
  if (!response.ok) {
    throw new BackupRefusal("R2_PUT_FAILED", `PUT ${key} answered ${response.status}`);
  }
}

export async function runBackup({ execute }, env = process.env, now = new Date()) {
  const key = backupKey(now);
  if (!execute) {
    return { executed: false, key, manifestKey: manifestKey(key) };
  }
  const missing = REQUIRED_EXECUTE_ENV.filter((name) => !env[name]?.trim());
  if (missing.length > 0) {
    throw new BackupRefusal("ENV_MISSING", `missing required environment: ${missing.join(", ")}`);
  }
  const pgEnv = pgEnvFromDsn(env.TAVONEL_DB_BACKUP_DSN, env);
  const dir = mkdtempSync(join(tmpdir(), "tavonel-db-backup-"));
  const dumpPath = join(dir, "backup.dump");
  try {
    const dump = spawnSync("pg_dump", ["-Fc", "--no-owner", "--no-privileges", "-f", dumpPath], {
      env: pgEnv,
      encoding: "utf8",
      timeout: 1_800_000,
    });
    if (dump.error?.code === "ENOENT") {
      throw new BackupRefusal("PG_DUMP_MISSING", "pg_dump is not on PATH. Install postgresql-client 17 or newer");
    }
    if (dump.status !== 0) {
      // pg_dump stderr can echo the host. Report the exit status only.
      throw new BackupRefusal("PG_DUMP_FAILED", `pg_dump exited with status ${dump.status}`);
    }
    const body = readFileSync(dumpPath);
    const manifest = buildManifest({ key, bytes: statSync(dumpPath).size, sha256: sha256Hex(body), createdAt: now });
    await putObject(env, key, body, "application/octet-stream");
    await putObject(env, manifestKey(key), Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`), "application/json");
    return { executed: true, ...manifest };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function main() {
  const args = parseArguments(process.argv.slice(2));
  const result = await runBackup(args);
  if (!result.executed) {
    console.log(`dry run: would write ${result.key} and ${result.manifestKey}. Pass --execute to back up.`);
    return;
  }
  console.log(`backup written: ${result.key} (${result.bytes} bytes, sha256 ${result.sha256})`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error instanceof BackupRefusal ? error.message : `backup failed: ${error.message}`);
    process.exitCode = 1;
  });
}
