-- Rollback for migration 20261210090000_foundation_review_clearances (contradiction review clearance).
--
-- Not a migration: run by hand, as one transaction, against the database where 20261210090000 was applied, AFTER the
-- site is reverted to a build that no longer reads the table. A build that does read it answers "unavailable" and keeps
-- every review_required candidate closed, so the order is safe either way; the reverse (table gone, new build live) fails closed too.
--
--   1. Refuses, changing nothing, while any decision exists. A clearance is the record of who accepted which
--      contradiction, in what words, and a World may have been activated on it. Data is never deleted to make the
--      rollback pass: export the rows into the incident record first, then delete them deliberately.
--   2. Drops the table (its index, unique constraint and grants go with it). Nothing else references it.
--
-- Recording it: this file deliberately does not edit supabase_migrations.schema_migrations. After it commits, the
-- operator runs
--   delete from supabase_migrations.schema_migrations where version = '20261210090000';
-- in the same session, and writes the version, the time and who ran it into the campaign ledger.
\set ON_ERROR_STOP on
begin;

do $$
begin
  if exists (select 1 from public.foundation_review_clearances) then
    raise exception 'review_clearances_rollback_refused: foundation_review_clearances holds recorded decisions';
  end if;
end $$;

drop table public.foundation_review_clearances;

commit;
