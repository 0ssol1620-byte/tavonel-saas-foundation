-- Rollback for migration 20261201210000_v35_workflow_mcp_audit_rate (W35-03b), renumbered after W35-08b's 20261130100000; the
-- integration owner re-checks the number at merge.
--
-- Not a migration: run by hand, as one transaction, against the database where the migration was applied, after the
-- site is on a build that no longer constructs the SQL audit sink or rate limiter (workflow-mcp-audit.ts, workflow-mcp-ratelimit.ts).
--
-- It refuses, and changes nothing, while the audit table holds a row: those rows are the security record of consents,
-- tokens and approvals, and dropping them is destructive. The operator exports them, records the backup, and only then runs
--   truncate public.foundation_workflow_audit;
-- (TRUNCATE does not fire the append-only row trigger) and then this file. The rate windows are disposable.
--
-- It touches only objects the migration created. A missing object stops the rollback (no `if exists`).
\set ON_ERROR_STOP on
begin;

do $$
begin
  if exists (select 1 from public.foundation_workflow_audit) then
    raise exception 'rollback_refused_workflow_audit_rows_exist';
  end if;
end;
$$;

drop function public.consume_foundation_workflow_rate(text, integer, integer);
drop function public.record_foundation_workflow_audit(jsonb);
drop table public.foundation_workflow_rate_windows;
drop table public.foundation_workflow_audit;
drop function public.foundation_workflow_audit_append_only();

commit;
