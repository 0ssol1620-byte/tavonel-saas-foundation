-- Rollback for migration 20261219050000_retrieval_temporal_validity (retrieval temporal validity:
-- valid_from/valid_to on foundation_retrieval_units, the foundation_compiled_claims ledger and
-- record_foundation_compiled_claim).
--
-- Not a migration: run by hand, as one transaction, against a database where 20261219050000 was applied, AFTER the
-- site is reverted to a build that no longer reads valid_from / valid_to or calls record_foundation_compiled_claim.
--
--   1. Refuses, changing nothing, unless the migration's objects are present: both validity columns, the
--      foundation_retrieval_units_validity_order check, the foundation_compiled_claims table and the
--      record_foundation_compiled_claim RPC. A second run, or a run on a database that never had the migration,
--      stops here.
--   2. Refuses, changing nothing, while foundation_compiled_claims holds a row or any retrieval unit carries a
--      valid_from/valid_to date. Claim history is the bitemporal record of what was true when, and unit dates are
--      curation metadata; neither is dropped silently to make the rollback pass. Export them into the incident
--      record and clear them deliberately, then run this again.
--   3. Drops the RPC, the ledger table (with its index, constraints, RLS setting and grants), then the validity
--      index, check constraint and both columns from foundation_retrieval_units. No CASCADE: a dependency this
--      draft does not know about fails the drop. The migration altered no pre-existing object body, so there is
--      nothing to restore.
--   4. Asserts every object is gone.
--
-- Recording it: this file does not edit supabase_migrations.schema_migrations. After it commits, the operator runs
--   delete from supabase_migrations.schema_migrations where version = '20261219050000';
-- in the same session, and writes the version, the time and who ran it into the campaign ledger.
\set ON_ERROR_STOP on
begin;

do $guard$
begin
  if to_regclass('public.foundation_compiled_claims') is null
    or to_regprocedure('public.record_foundation_compiled_claim(text,text,text,text,text,text,boolean,date,text,integer,integer[])') is null
    or (select count(*) from information_schema.columns
         where table_schema = 'public' and table_name = 'foundation_retrieval_units'
           and column_name in ('valid_from', 'valid_to')) <> 2 then
    raise exception 'rollback-20261219050000 refused: the retrieval temporal validity objects are missing';
  end if;
  if exists (select 1 from public.foundation_compiled_claims) then
    raise exception 'retrieval_temporal_validity_rollback_refused: the compiled claim ledger holds recorded rows';
  end if;
  if exists (select 1 from public.foundation_retrieval_units
              where valid_from is not null or valid_to is not null) then
    raise exception 'retrieval_temporal_validity_rollback_refused: retrieval units carry valid_from/valid_to dates';
  end if;
end
$guard$;

drop function public.record_foundation_compiled_claim(text, text, text, text, text, text, boolean, date, text, integer, integer[]);

drop table public.foundation_compiled_claims;

alter table public.foundation_retrieval_units
  drop constraint foundation_retrieval_units_validity_order;

drop index public.foundation_retrieval_units_validity_idx;

alter table public.foundation_retrieval_units
  drop column valid_from,
  drop column valid_to;

do $verify$
begin
  if to_regclass('public.foundation_compiled_claims') is not null
    or to_regprocedure('public.record_foundation_compiled_claim(text,text,text,text,text,text,boolean,date,text,integer,integer[])') is not null
    or exists (select 1 from information_schema.columns
                where table_schema = 'public' and table_name = 'foundation_retrieval_units'
                  and column_name in ('valid_from', 'valid_to'))
    or exists (select 1 from pg_constraint
                where conrelid = 'public.foundation_retrieval_units'::regclass
                  and conname = 'foundation_retrieval_units_validity_order')
    or to_regclass('public.foundation_retrieval_units_validity_idx') is not null then
    raise exception 'rollback-20261219050000: a retrieval temporal validity object survived the rollback';
  end if;
end
$verify$;

commit;
