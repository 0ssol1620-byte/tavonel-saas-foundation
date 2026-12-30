-- Stored corpus_reduce plans (v2): the state applyCorpusDelta is fed back (nextjs/lib/v2-corpus-reduce.ts).
--
-- NOT applied to the hosted project by this change. Applying it alone turns nothing on: no route or job runner calls
-- the store, and the planner stays behind TAVONEL_CORPUS_REDUCE.
-- Rollback: supabase/drafts/rollback-20261230020000-v2-corpus-reduce-plans.sql.
--
-- One row per corpus. `version` is the compare-and-set token and never goes back.
--
-- A plan names documents, their digests and issuers, so deletion covers it:
--   * source deletion: a plan naming a deleted document is emptied (status 'invalidated', plan null, version + 1). The
--     row stays so that a writer holding the old version conflicts instead of putting the document back.
--   * workspace deletion: the row is removed, through delete_v2_data_for_workspace (20261229080000), whose body is
--     replaced here with this table added to its list.
--
-- A writer that starts from no row or from an invalidated one must still refuse a tombstoned document.

begin;

create table if not exists public.v2_corpus_reduce_plans (
  workspace_key text not null check (workspace_key ~ '^pilot-[A-Za-z0-9]{1,16}$'),
  corpus_id text not null check (char_length(corpus_id) between 1 and 200),
  version integer not null default 1 check (version >= 1),
  plan jsonb check (plan is null or jsonb_typeof(plan) = 'object'),
  digest text check (digest ~ '^[a-f0-9]{32}$'),
  shard_count integer not null default 0 check (shard_count >= 0),
  status text not null check (status in ('planned', 'building', 'ready', 'failed', 'invalidated')),
  updated_at timestamptz not null default now(),
  primary key (workspace_key, corpus_id),
  check ((status = 'invalidated') = (plan is null)),
  check ((plan is null) = (digest is null))
);

alter table public.v2_corpus_reduce_plans enable row level security;
revoke all on public.v2_corpus_reduce_plans from public, anon, authenticated, service_role;
-- No DELETE: only the two deletion paths below remove or empty a plan.
grant select, insert, update on public.v2_corpus_reduce_plans to service_role;

create or replace function public.sweep_v2_corpus_plans_on_derived_purge()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  v_workspace text;
  v_owners text[];
begin
  if new.action is distinct from 'derived_purged' then return new; end if;
  select t.workspace_key, array[pg_catalog.lower(t.source_id)] into v_workspace, v_owners
    from public.source_deletion_tombstones t where t.deletion_id = new.deletion_id;
  if not found then raise exception 'V2_DELETION_SWEEP_TOMBSTONE_MISSING'; end if;
  v_owners := v_owners || array(select pg_catalog.lower(d::text)
    from pg_catalog.unnest(public.source_deletion_document_ids(new.deletion_id)) d);

  update public.v2_corpus_reduce_plans p
     set plan = null, digest = null, shard_count = 0, status = 'invalidated',
         version = p.version + 1, updated_at = pg_catalog.now()
   where p.workspace_key = v_workspace
     and exists (
       select 1
         from pg_catalog.jsonb_array_elements(p.plan -> 'shards') s(shard)
        cross join lateral pg_catalog.jsonb_array_elements(s.shard -> 'documents') d(document)
        where pg_catalog.lower(d.document ->> 'documentId') = any(v_owners));
  return new;
end;
$$;
drop trigger if exists source_deletion_receipts_clear_v2_corpus_plans on public.source_deletion_receipts;
create trigger source_deletion_receipts_clear_v2_corpus_plans
  after insert on public.source_deletion_receipts
  for each row execute function public.sweep_v2_corpus_plans_on_derived_purge();

-- 20261229080000's body with v2_corpus_reduce_plans added to the list; the workspace-delete trigger calls it.
-- predecessor-hash: public.delete_v2_data_for_workspace fa9344a05f1411e8499cea4f01200fe98179b52cc87d080ddbf85a933d636887
-- predecessor: public.delete_v2_data_for_workspace 20261229080000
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
    'retrieval_index_build_state', 'v2_corpus_reduce_plans']
  loop
    execute pg_catalog.format('delete from public.%I where workspace_key = $1', v_table) using p_workspace_key;
    get diagnostics v_rows = row_count;
    v_counts := v_counts || pg_catalog.jsonb_build_object(v_table, v_rows);
  end loop;
  return v_counts;
end;
$$;

revoke all on function public.sweep_v2_corpus_plans_on_derived_purge()
  from public, anon, authenticated, service_role;

commit;
