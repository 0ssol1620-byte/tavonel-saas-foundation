-- Rollback for migration 20261221080000_retrieval_session_channels (search_foundation_retrieval_sessions and
-- search_foundation_retrieval_session_hop: the R2 session channel and R3 session hop RPCs).
--
-- Not a migration: run by hand, as one transaction, against a database where 20261221080000 was applied, AFTER the
-- site is reverted to a build that no longer calls either RPC (the application flags that call them default OFF, so
-- normally nothing does).
--
--   1. Refuses, changing nothing, unless both functions are present. A second run, or a run on a database that never
--      had the migration, stops here.
--   2. Drops both functions. No CASCADE: a dependency this draft does not know about fails the drop. The migration
--      created no table, column, index or policy and replaced no existing function body, so there is nothing to
--      restore and no data to lose; both functions are read-only and derive everything from existing rows.
--   3. Asserts both functions are gone.
--
-- Recording it: this file does not edit supabase_migrations.schema_migrations. After it commits, the operator runs
--   delete from supabase_migrations.schema_migrations where version = '20261221080000';
-- in the same session, and writes the version, the time and who ran it into the campaign ledger.
\set ON_ERROR_STOP on
begin;

do $guard$
begin
  if to_regprocedure('public.search_foundation_retrieval_sessions(text,text,text,text,double precision[],text[],integer)') is null
    or to_regprocedure('public.search_foundation_retrieval_session_hop(text,text,text,text[],double precision[],integer,double precision)') is null then
    raise exception 'rollback-20261221080000 refused: the retrieval session channel functions are missing';
  end if;
end
$guard$;

drop function public.search_foundation_retrieval_sessions(text, text, text, text, double precision[], text[], integer);

drop function public.search_foundation_retrieval_session_hop(text, text, text, text[], double precision[], integer, double precision);

do $verify$
begin
  if to_regprocedure('public.search_foundation_retrieval_sessions(text,text,text,text,double precision[],text[],integer)') is not null
    or to_regprocedure('public.search_foundation_retrieval_session_hop(text,text,text,text[],double precision[],integer,double precision)') is not null then
    raise exception 'rollback-20261221080000: a retrieval session channel function survived the rollback';
  end if;
end
$verify$;

commit;
