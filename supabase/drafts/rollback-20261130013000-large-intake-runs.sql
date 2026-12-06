-- Rollback for migration 20261130013000_large_intake_runs (WO-LI-1).
--
-- Not a migration: run by hand, as one transaction, against the database where 20261130013000 was
-- applied. It removes exactly what that file added and refuses to run over a run that is not
-- terminal: a run in planned, quoted, approved, splitting, running or failed_operational may still be
-- advancing, and dropping its row would lose the only record that it exists.
--
-- Nothing else reads these tables (the three /api/intake routes are behind
-- TAVONEL_LARGE_INTAKE_PLAN_ENABLED, default OFF; unset it first), so there is no other code to
-- revert. Rows in done, failed_semantic and cancelled are history of requests that moved no credit
-- and no byte; they are dropped with the tables. Take a copy first if they are wanted:
--   copy (select * from public.foundation_intake_runs) to stdout;
--
-- Recording it: this file does not edit supabase_migrations.schema_migrations. After it commits, the
-- operator runs
--   delete from supabase_migrations.schema_migrations where version = '20261130013000';
begin;

do $$
begin
  if to_regclass('public.foundation_intake_runs') is not null
     and exists (select 1 from public.foundation_intake_runs
                  where state not in ('done', 'failed_semantic', 'cancelled')) then
    raise exception 'large_intake_rollback_live_runs: a run is still live; cancel or finish it first';
  end if;
end;
$$;

drop function if exists public.read_foundation_intake_run(text, uuid);
drop function if exists public.transition_foundation_intake_run(text, uuid, text, text, text);
drop function if exists public.approve_foundation_intake_run(text, uuid, text, text, text, jsonb, integer, integer);
drop function if exists public.consume_foundation_intake_rate(text, text, integer);
drop function if exists public.create_foundation_intake_run(text, uuid, uuid, jsonb, jsonb, text, text, text, integer, integer);
drop function if exists public.foundation_intake_run_receipt_key(uuid, text, text);
drop function if exists public.foundation_intake_run_json(public.foundation_intake_runs);
drop function if exists public.foundation_intake_run_transition_allowed(text, text);
drop table if exists public.foundation_intake_rate_windows;
drop table if exists public.foundation_intake_run_events;
drop table if exists public.foundation_intake_runs;

commit;
