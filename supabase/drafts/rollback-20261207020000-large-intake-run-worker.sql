-- Rollback for migration 20261207020000_large_intake_run_worker (WO-LI-6).
--
-- Not a migration: run by hand, as one transaction, against the database where 20261207020000 was applied.
-- It removes exactly what that file added and REFUSES to run while a batch is still reserved: a reserved
-- batch is money a worker may have put behind items, and dropping its row would lose the only record that
-- it exists. Settle or release every reserved batch first (cancel the run; a worker turn on a cancelled run
-- closes its open batches), then run this.
--
-- Settled and released batches and the control rows are history; they are dropped with the tables. Take a
-- copy first if they are wanted:
--   copy (select * from public.foundation_intake_run_batches) to stdout;
--
-- The LI-1 tables and functions (20261130013000) are not touched; the four columns this file added to
-- foundation_intake_runs are dropped. Unset TAVONEL_LARGE_INTAKE_RUN_WORKER first (default OFF): with the
-- functions gone the store answers LARGE_INTAKE_STORE_UNAVAILABLE.
--
-- Recording it: this file does not edit supabase_migrations.schema_migrations. After it commits, the operator runs
--   delete from supabase_migrations.schema_migrations where version = '20261207020000';
begin;

do $$
begin
  if to_regclass('public.foundation_intake_run_batches') is not null
     and exists (select 1 from public.foundation_intake_run_batches where state = 'reserved') then
    raise exception 'large_intake_run_worker_rollback_open_batches: a batch is still reserved; settle or release it first';
  end if;
end;
$$;

drop function if exists public.read_foundation_intake_run_progress(text, uuid);
drop function if exists public.claim_foundation_intake_turn(text, uuid, text, integer);
drop function if exists public.control_foundation_intake_run(text, uuid, text, text, text);
drop function if exists public.release_foundation_intake_batch(text, uuid, integer);
drop function if exists public.settle_foundation_intake_batch(text, uuid, integer, integer, integer);
drop function if exists public.reserve_foundation_intake_batch(text, uuid, integer, jsonb, integer);
drop function if exists public.foundation_intake_batch_json(public.foundation_intake_run_batches);
drop table if exists public.foundation_intake_run_controls;
drop table if exists public.foundation_intake_run_batches;
alter table public.foundation_intake_runs
  drop column if exists turn_until,
  drop column if exists turn_holder,
  drop column if exists paused_at,
  drop column if exists pause_reason;

commit;
