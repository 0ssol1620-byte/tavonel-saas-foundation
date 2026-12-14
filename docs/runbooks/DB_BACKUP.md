# Database backup runbook

Decision recorded 2026-12-12 (ops-gaps follow-up). The Supabase project
`tfcorhjkqcuisqhsjemz` is on the Free plan, which reports no project backups
(`docs/OPERATIONS_READINESS_2026-08-30.md`). Two options were open: Supabase Pro at $25/month
with daily backups retained seven days, or a self-run `pg_dump` into the R2 bucket the
application already uses.

**Decision: run the daily `pg_dump` to R2 now, and treat the paid plan as a triggered upgrade,
not a standing question.** The dump costs nothing beyond storage the account already has, and
every day without any copy is unrecoverable-loss exposure. The upgrade trigger is the first of:
a paying customer beyond the pilot cohort, an enterprise security review that asks for backup
evidence, or any written RPO commitment. At that point buy Pro and evaluate the point-in-time
recovery add-on, because neither base option meets the restore drill's 15-minute RPO threshold
(`nextjs/scripts/db/database-restore-drill.mjs`): a daily dump and Pro's daily backup both bound
loss at roughly 24 hours. Only PITR, or a much more frequent dump, closes that gap. Confirm
current pricing at purchase time. This runbook does not authorise the payment.

## What runs

`.github/workflows/db-backup.yml` runs `nextjs/scripts/db/database-backup.mjs --execute` daily
at 18:00 UTC (03:00 Seoul) and on manual dispatch. The script takes a `pg_dump` custom-format
snapshot and writes two objects to the private R2 bucket:

- `db-backups/<yyyy>/<mm>/<dd>/tavonel-<yyyymmdd>T<hhmmss>Z.dump`
- the same key with `.manifest.json` appended, recording byte size and SHA-256

The script never prints the DSN, passes it to `pg_dump` through `PG*` variables, and refuses a
transaction-mode pooler connection (port 6543), which cannot hold the snapshot `pg_dump` needs.
It deletes nothing. Retention is the lifecycle rule below.

## One-time setup (operator)

1. Create a dedicated backup role in the Supabase SQL editor, so the workflow never holds the
   main `postgres` credential. `pg_read_all_data` plus `BYPASSRLS` is what a complete dump of
   row-level-security tables requires:

   ```sql
   create role tavonel_backup login password '<generate a long random password>';
   grant pg_read_all_data to tavonel_backup;
   alter role tavonel_backup bypassrls;
   ```

   The simpler alternative is the `postgres` connection string from the dashboard Connect
   panel. It works, but it puts the project's most powerful credential in CI. Prefer the role.

2. Build the DSN with the direct or session-mode host on port 5432, for example
   `postgresql://tavonel_backup:<password>@db.tfcorhjkqcuisqhsjemz.supabase.co:5432/postgres`.
   URL-encode the password if it contains reserved characters.

3. Add five repository secrets in GitHub (Settings, Secrets and variables, Actions):
   `TAVONEL_DB_BACKUP_DSN`, `R2_ACCOUNT_ID`, `R2_BUCKET`, `R2_ACCESS_KEY_ID`,
   `R2_SECRET_ACCESS_KEY`. The R2 values are the same ones the Vercel production environment
   already holds. Until all five exist, scheduled runs report "not configured" and exit green.

4. In the Cloudflare dashboard, add an R2 lifecycle rule on the bucket: prefix `db-backups/`,
   expire objects after 30 days. Dumps contain customer data. The bucket stays private, and
   the 30-day expiry is also what bounds backup copies against a deletion request. Do not
   shorten it below the window needed to notice and recover from a bad deploy.

5. Run the workflow once by hand (Actions, Database backup, Run workflow). Confirm the run
   log prints the object key, byte size and SHA-256, and that both objects exist in R2.

## Restore

A backup is not qualified until a restore drill succeeds against a real dump. Monthly:

1. Download the newest dump and its manifest from R2. Verify the SHA-256 matches the manifest
   before trusting the bytes.
2. Restore into a scratch target, never production: a local PostgreSQL 17, or a throwaway
   Supabase project. `pg_restore --no-owner --no-privileges -d <scratch DSN> <dump file>`.
3. Measure with the existing instrument:
   `node --experimental-strip-types nextjs/scripts/db/database-restore-drill.mjs measure ...`
   and record RPO, RTO and the integrity result beside the thresholds. The instrument reports
   measurements. It does not pass the gate by itself.
4. Delete the scratch copy and the downloaded dump when the drill ends. Both contain customer
   data.

## When a run fails

A failed scheduled run is a same-day investigation, not background noise. The usual causes, in
order: a rotated database password or R2 key that was not updated in the repository secrets, a
DSN that drifted onto the pooler port, and `pg_dump` older than the server after a Supabase
PostgreSQL upgrade (raise the client version in the workflow). The script's refusal codes name
which one it was. Do not paste the DSN or a dump into an issue, a chat or a log to debug it.
