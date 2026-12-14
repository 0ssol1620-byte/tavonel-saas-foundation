import assert from "node:assert/strict";
import test from "node:test";
import {
  BackupRefusal,
  backupKey,
  buildManifest,
  manifestKey,
  parseArguments,
  pgEnvFromDsn,
  runBackup,
  signR2Put,
} from "./database-backup.mjs";

const refusal = (fn, code) => assert.throws(fn, (e) => e instanceof BackupRefusal && e.code === code, code);

test("backup keys are dated, sortable and grouped by day", () => {
  const key = backupKey(new Date("2026-12-12T18:00:05Z"));
  assert.equal(key, "db-backups/2026/12/12/tavonel-20261212T180005Z.dump");
  assert.equal(manifestKey(key), `${key}.manifest.json`);
});

test("arguments refuse anything but --execute", () => {
  assert.deepEqual(parseArguments([]), { execute: false });
  assert.deepEqual(parseArguments(["--execute"]), { execute: true });
  refusal(() => parseArguments(["--force"]), "ARGUMENT_UNKNOWN");
});

test("the DSN reaches pg_dump through PG variables, with the pooler refused", () => {
  const env = pgEnvFromDsn("postgresql://backup:p%40ss@db.example.supabase.co:5432/postgres", {
    PGSERVICE: "should-be-dropped",
  });
  assert.equal(env.PGHOST, "db.example.supabase.co");
  assert.equal(env.PGPORT, "5432");
  assert.equal(env.PGDATABASE, "postgres");
  assert.equal(env.PGUSER, "backup");
  assert.equal(env.PGPASSWORD, "p@ss");
  assert.equal(env.PGSSLMODE, "require");
  assert.equal(env.PGSERVICE, undefined);

  refusal(() => pgEnvFromDsn("not a url"), "DSN_INVALID");
  refusal(() => pgEnvFromDsn("https://db.example.supabase.co/postgres"), "DSN_INVALID");
  refusal(
    () => pgEnvFromDsn("postgresql://backup:pw@pooler.example.supabase.co:6543/postgres"),
    "DSN_POOLER",
  );
});

test("R2 PUT signing is deterministic and never carries the secret", () => {
  const input = {
    accountId: "acct123",
    bucket: "tavonel",
    key: "db-backups/2026/12/12/tavonel-20261212T180005Z.dump",
    body: Buffer.from("dump bytes"),
    accessKeyId: "AKIDEXAMPLE",
    secretAccessKey: "secret-example-value",
    date: new Date("2026-12-12T18:00:05Z"),
  };
  const first = signR2Put(input);
  const second = signR2Put(input);
  assert.deepEqual(first, second);
  assert.equal(
    first.url,
    "https://acct123.r2.cloudflarestorage.com/tavonel/db-backups/2026/12/12/tavonel-20261212T180005Z.dump",
  );
  assert.match(
    first.headers.Authorization,
    /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/20261212\/auto\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/,
  );
  assert.equal(first.headers["x-amz-date"], "20261212T180005Z");
  assert.ok(!JSON.stringify(first).includes("secret-example-value"));
});

test("the manifest identifies the bytes and carries no connection detail", () => {
  const manifest = buildManifest({
    key: "db-backups/2026/12/12/tavonel-20261212T180005Z.dump",
    bytes: 12345,
    sha256: "a".repeat(64),
    createdAt: new Date("2026-12-12T18:00:05Z"),
  });
  assert.equal(manifest.schemaVersion, "tavonel.db_backup.v1");
  assert.equal(manifest.createdAt, "2026-12-12T18:00:05.000Z");
  assert.equal(manifest.format, "pg_dump-custom");
  assert.ok(!/host|password|dsn|supabase/i.test(JSON.stringify(manifest)));
});

test("a dry run writes nothing and an execute without environment refuses", async () => {
  const dry = await runBackup({ execute: false }, {}, new Date("2026-12-12T18:00:05Z"));
  assert.equal(dry.executed, false);
  assert.equal(dry.key, "db-backups/2026/12/12/tavonel-20261212T180005Z.dump");

  await assert.rejects(
    runBackup({ execute: true }, {}, new Date("2026-12-12T18:00:05Z")),
    (e) => e instanceof BackupRefusal && e.code === "ENV_MISSING",
  );
});
