-- Rollback for migration 20261130100000_v35_job_ledger (W35-08b). The timestamp is provisional, like the
-- migration's: the lead renames both at merge.
--
-- Not a migration: run by hand, as one transaction, against the database where the migration was applied,
-- after the site is on a build that no longer constructs the SQL ledger (compile-job-ledger-sql.ts).
--
-- It refuses, and changes nothing, while ANY ledger table holds a row (approvals, intents, client keys,
-- ledger entries, tombstones): those rows are the record of what was approved and charged, and dropping
-- them is destructive. The operator exports them, records the backup, and only then runs
--   truncate public.foundation_job_ledger_entries, public.foundation_job_client_keys,
--            public.foundation_job_tombstones, public.foundation_job_approvals, public.foundation_job_intents;
-- (TRUNCATE does not fire the append-only row triggers) and then this file.
--
-- It touches only objects the migration created. Nothing existing was altered by the migration, so nothing
-- existing is restored here. A missing object stops the rollback (no `if exists`). Afterwards the catalog
-- equals the one of the chain ending before the migration.
--
-- Recording it: this file does not edit supabase_migrations.schema_migrations; the operator deletes the
-- migration's version row afterwards and writes it into the campaign ledger.
\set ON_ERROR_STOP on
begin;

do $$
begin
  if exists (select 1 from public.foundation_job_approvals)
     or exists (select 1 from public.foundation_job_intents)
     or exists (select 1 from public.foundation_job_client_keys)
     or exists (select 1 from public.foundation_job_ledger_entries)
     or exists (select 1 from public.foundation_job_tombstones) then
    raise exception 'rollback_refused_job_ledger_rows_exist';
  end if;
end;
$$;

drop function public.list_foundation_job_open_intent_keys(jsonb);
drop function public.foundation_job_tombstoned(text, text);
drop function public.record_foundation_job_tombstone(text, text, text, text);
drop function public.apply_foundation_job_ledger(jsonb, jsonb);
drop function public.load_foundation_job_ledger_rows(jsonb);

drop table public.foundation_job_ledger_entries;
drop table public.foundation_job_tombstones;
drop table public.foundation_job_client_keys;
-- the approvals -> intents foreign key goes with the constraint; drop it first so the two tables can go in order
alter table public.foundation_job_approvals drop constraint foundation_job_approvals_consumed_by_fkey;
drop table public.foundation_job_intents;
drop table public.foundation_job_approvals;

drop function public.foundation_job_entries_guard();
drop function public.foundation_job_intents_tie_pins();
drop function public.foundation_job_client_keys_guard();
drop function public.foundation_job_intents_guard();
drop function public.foundation_job_approvals_guard();
drop function public.foundation_job_append_only();
drop function public.foundation_job_units_total(jsonb);
drop function public.foundation_job_step_rank(text);
drop function public.foundation_job_logical_key(text, text, text);

commit;
