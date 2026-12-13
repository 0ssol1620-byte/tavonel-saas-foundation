-- Rollback for migration 20261213150000_jev_gate_admission_facts (consent_granted, external_transfer_allowed and
-- sensitivity admission-fact columns, with the sensitivity check constraint and column comments, on
-- foundation_jev_gate_allowlist).
--
-- Not a migration: run by hand, as one transaction, against a database where 20261213150000 was applied, AFTER the site
-- is reverted to a build that no longer reads these columns (JevGateStore.readAdmissionFacts). Run it BEFORE
-- rollback-20261213140000-jev-gate-control-plane.sql: that draft drops the allowlist table this one alters.
--
--   1. Refuses, changing nothing, unless the allowlist table and all three columns are present (a second run, or a run on
--      a database that never had the migration, stops here).
--   2. Refuses, changing nothing, while any allowlist row carries a non-default admission fact (consent_granted true,
--      external_transfer_allowed true, or sensitivity other than 'unknown'). Those values are an operator's recorded
--      consent and transfer decision for a workspace; they are not deleted to make the rollback pass. Export them into the
--      incident record, reset the facts deliberately, and run this again.
--   3. Drops the three columns. The check constraint on sensitivity and the column comments go with their column. No
--      CASCADE: a dependency this draft does not know about fails the drop. The migration altered no other object, so
--      there is nothing to restore.
--   4. Asserts the columns and the sensitivity check constraint are gone.
--
-- Recording it: this file does not edit supabase_migrations.schema_migrations. After it commits, the operator runs
--   delete from supabase_migrations.schema_migrations where version = '20261213150000';
-- in the same session, and writes the version, the time and who ran it into the campaign ledger.
\set ON_ERROR_STOP on
begin;

do $guard$
begin
  if to_regclass('public.foundation_jev_gate_allowlist') is null
    or (select count(*) from information_schema.columns
         where table_schema = 'public' and table_name = 'foundation_jev_gate_allowlist'
           and column_name in ('consent_granted', 'external_transfer_allowed', 'sensitivity')) <> 3 then
    raise exception 'rollback-20261213150000 refused: the jev gate admission-fact columns are missing';
  end if;
  if exists (select 1 from public.foundation_jev_gate_allowlist
              where consent_granted or external_transfer_allowed or sensitivity <> 'unknown') then
    raise exception 'jev_gate_admission_facts_rollback_refused: an allowlist row carries non-default admission facts';
  end if;
end
$guard$;

alter table public.foundation_jev_gate_allowlist
  drop column consent_granted,
  drop column external_transfer_allowed,
  drop column sensitivity;

do $verify$
begin
  if exists (select 1 from information_schema.columns
              where table_schema = 'public' and table_name = 'foundation_jev_gate_allowlist'
                and column_name in ('consent_granted', 'external_transfer_allowed', 'sensitivity'))
    or exists (select 1 from pg_constraint
                where conrelid = 'public.foundation_jev_gate_allowlist'::regclass
                  and contype = 'c' and pg_get_constraintdef(oid) like '%sensitivity%') then
    raise exception 'rollback-20261213150000: a jev gate admission-fact column or constraint survived the rollback';
  end if;
end
$verify$;

commit;
