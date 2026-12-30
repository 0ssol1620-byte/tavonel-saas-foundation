-- Rollback for migration 20261230020000_v2_corpus_reduce_plans.
--
-- Not a migration: run by hand, as one transaction. Drops the stored plans (they are rebuildable, at the cost of
-- recompiling) and restores delete_v2_data_for_workspace as 20261229080000 defines it. Run this before that rollback.
\set ON_ERROR_STOP on
begin;
drop trigger if exists source_deletion_receipts_clear_v2_corpus_plans on public.source_deletion_receipts;
drop function if exists public.sweep_v2_corpus_plans_on_derived_purge();
create or replace function public.delete_v2_data_for_workspace(p_workspace_key text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_hold text;
  v_table text;
  v_rows integer;
  v_counts jsonb := '{}'::jsonb;
begin
  if p_workspace_key is null or p_workspace_key = '' then
    raise exception 'V2_WORKSPACE_SWEEP_INPUT_INVALID';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
    'tavonel.source_legal_hold.v1' || pg_catalog.chr(10) || p_workspace_key, 0));
  v_hold := public.source_legal_hold_state(p_workspace_key);
  if v_hold = 'active' then raise exception 'SOURCE_LEGAL_HOLD_ACTIVE'; end if;
  if v_hold is distinct from 'inactive' then raise exception 'SOURCE_LEGAL_HOLD_STATE_UNKNOWN'; end if;

  -- Referencing tables first: document_tags does not cascade from its entity.
  foreach v_table in array array[
    'cross_world_answer_citations', 'cross_world_answers',
    'document_tags', 'world_entity_links', 'registry_entity_keys', 'registry_entities',
    'world_set_members', 'world_sets', 'world_catalog',
    'retrieval_index_build_state']
  loop
    execute pg_catalog.format('delete from public.%I where workspace_key = $1', v_table) using p_workspace_key;
    get diagnostics v_rows = row_count;
    v_counts := v_counts || pg_catalog.jsonb_build_object(v_table, v_rows);
  end loop;
  return v_counts;
end;
$$;
drop table if exists public.v2_corpus_reduce_plans;
commit;
