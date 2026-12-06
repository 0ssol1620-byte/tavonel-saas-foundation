-- ---------------------------------------------------------------------------------------------
-- Rollback for migration 20261201000100_ingest_plans (WO-CN-06).
--
-- Not a migration: run by hand, as one transaction, against the database where 20261201000100 was applied. Drops the eight functions,
-- then foundation_ingest_quote_consumptions and foundation_ingest_plans. It does not touch foundation_source_grants (its used_*
-- counters keep what approvals raised; they are the envelope's own record and are not rolled back by this file).
--
--   Refuses while any plan or consumption row exists: they are receipts of what a person approved and what was spent against a
--   grant, and a rollback never deletes receipts. Turn TAVONEL_CONNECT_PLAN_ENABLED off, withdraw open plans
--   (POST /api/internal/source-grants/revoke-all does, with the grants), and when the operator is sure, export the rows, record the
--   export in the campaign ledger and remove them by a separate, named decision. Only then run this file.
--
-- Recording it: this file does not edit supabase_migrations.schema_migrations. After it commits, run
--   delete from supabase_migrations.schema_migrations where version = '20261201000100';
-- in the same session, and write the version, the time and who ran it into the campaign ledger.
-- ---------------------------------------------------------------------------------------------
\set ON_ERROR_STOP on
begin;

do $guard$
begin
  if to_regclass('public.foundation_ingest_plans') is null then
    raise exception 'rollback-20261201000100 refused: the plans table is not there (already rolled back, or never applied)';
  end if;
  if exists (select 1 from public.foundation_ingest_plans) or exists (select 1 from public.foundation_ingest_quote_consumptions) then
    raise exception 'rollback-20261201000100 refused: plan or consumption rows exist; they are receipts and are never deleted by a rollback';
  end if;
end
$guard$;

drop function public.foundation_ingest_plan_commitments(text);
drop function public.withdraw_all_foundation_ingest_plans();
drop function public.withdraw_foundation_ingest_plans_of_grant(text, uuid);
drop function public.consume_foundation_ingest_quote(text, uuid, text, uuid, bigint, jsonb, integer, bigint, integer);
drop function public.store_foundation_ingest_quote(text, uuid, jsonb, text, text, bigint, text, jsonb);
drop function public.list_foundation_ingest_plans(text, integer);
drop function public.read_foundation_ingest_plan(text, uuid, uuid);
drop function public.create_foundation_ingest_plan(text, uuid, text, jsonb, text, integer, integer, text, integer);

drop table public.foundation_ingest_quote_consumptions;
drop table public.foundation_ingest_plans;

commit;
