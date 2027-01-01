-- Rollback for migration 20270101090000_native_text_source_anchor.
--
-- Not a migration: run by hand, as one transaction, against a database where 20270101090000 was applied, AFTER
-- NATIVE_TEXT_INPUTS_LIVE is off again in the deployed site. Turning the gate off is enough to stop every write,
-- so this is only for removing the objects.
--
-- Refuses, changing nothing, while any row holds a source_anchor: it is the only record of where that evidence
-- sits, since such a row has no page. Export and clear those rows deliberately, then run this again.
--
-- After it commits, the operator runs
--   delete from supabase_migrations.schema_migrations where version = '20270101090000';
\set ON_ERROR_STOP on
begin;

do $guard$
begin
  if to_regprocedure('public.record_foundation_compiled_claim_with_anchor(text,text,text,text,text,text,boolean,date,text,jsonb)') is null then
    raise exception 'rollback-20270101090000 refused: the native text source anchor objects are missing';
  end if;
  if exists (select 1 from public.foundation_retrieval_units where source_anchor is not null)
    or exists (select 1 from public.foundation_compiled_claims where source_anchor is not null) then
    raise exception 'rollback-20270101090000 refused: rows carry a source_anchor';
  end if;
end
$guard$;

drop function public.record_foundation_compiled_claim_with_anchor(text, text, text, text, text, text, boolean, date, text, jsonb);

alter table public.foundation_retrieval_units
  drop constraint foundation_retrieval_units_source_anchor_check,
  drop column source_anchor;

alter table public.foundation_compiled_claims
  drop constraint foundation_compiled_claims_source_anchor_check,
  drop column source_anchor;

commit;
