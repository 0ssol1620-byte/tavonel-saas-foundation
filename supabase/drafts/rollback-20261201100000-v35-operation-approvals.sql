-- Rollback for migration 20261201100000_v35_operation_approvals (W35-08b). The timestamp is provisional, like the migration's.
--
-- Not a migration: run by hand, as one transaction, against the database where the migration was applied, after the site is on a build that no longer
-- constructs the operation-approval port (compile-job-operation-approvals.ts).
--
-- It refuses, and changes nothing, while the table holds a row: those rows are the record of what a person approved and what consumed it. The operator
-- exports them, records the backup, and only then runs `truncate public.foundation_operation_approvals;` (TRUNCATE does not fire the row triggers)
-- and then this file. It touches only objects the migration created; nothing existing was altered by it. A missing object stops the rollback.
-- It does NOT touch the CHECK constraints the job-ledger migration holds on the compile tables.
\set ON_ERROR_STOP on
begin;

do $$
begin
  if exists (select 1 from public.foundation_operation_approvals) then
    raise exception 'rollback_refused_operation_approval_rows_exist';
  end if;
end;
$$;

drop function public.foundation_operation_approval_consume(jsonb);
drop function public.foundation_operation_approval_get(jsonb);
drop function public.foundation_operation_approval_issue(jsonb);
drop function public.foundation_operation_approval_json(public.foundation_operation_approvals);
drop table public.foundation_operation_approvals;
drop function public.foundation_operation_approvals_guard();

commit;
