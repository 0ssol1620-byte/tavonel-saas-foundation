-- Atomic activation of one compiled corpus_reduce revision (nextjs/lib/v2-corpus-reduce-activate.ts).
--
-- NOT applied to the hosted project by this change. Applying it alone turns nothing on: no route or job runner calls
-- the wrapper, which stays behind TAVONEL_CORPUS_REDUCE.
-- Rollback: supabase/drafts/rollback-20261230030000-v2-corpus-reduce-activate-rpc.sql.
--
-- ADDITIVE ONLY: one function. One call is one transaction: it publishes the revision's World catalog rows, World sets
-- and members, removes what the previous active revision published and this one does not, and records
-- plan.run.active. Readers see the old revision or the new one.
--
-- It returns {"status": "conflict" | "not_ready" | "document_deleted"} without writing anything when the stored plan
-- moved (another delta, or a deletion sweep), is not this revision, is not wholly compiled, or names a deleted
-- document. A projection that does not match the plan's compiled Worlds raises.
--
-- What was published before is read from the stored row, never taken from the caller.

begin;

create or replace function public.activate_v2_corpus_reduce_plan(
  p_workspace_key text, p_corpus_id text, p_plan_version integer, p_revision text, p_projection jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_row public.v2_corpus_reduce_plans%rowtype;
  v_catalog jsonb := p_projection -> 'catalog';
  v_sets jsonb := p_projection -> 'worldSets';
  v_collections text[];
  v_compiled text[];
  v_set_ids uuid[];
  v_dead text[];
  v_active jsonb;
  v_set jsonb;
  v_set_id uuid;
  v_members text[];
  v_retired_sets integer;
  v_retired_collections integer;
begin
  if p_workspace_key is null or p_corpus_id is null or p_plan_version is null or p_revision is null
     or pg_catalog.jsonb_typeof(v_catalog) is distinct from 'array'
     or pg_catalog.jsonb_typeof(v_sets) is distinct from 'array' then
    raise exception 'V2_CORPUS_ACTIVATE_INPUT_INVALID';
  end if;

  -- The lock delete_v2_data_for_workspace takes, so a workspace deletion cannot run between these writes and leave
  -- them behind. It also serializes the activations of one workspace.
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
    'tavonel.source_legal_hold.v1' || pg_catalog.chr(10) || p_workspace_key, 0));

  -- Locked until commit: a source deletion sweep or a delta either got here first (the version moved) or waits, and
  -- the sweep then also sees the rows written below.
  select * into v_row from public.v2_corpus_reduce_plans p
   where p.workspace_key = p_workspace_key and p.corpus_id = p_corpus_id
     for update;
  if not found or v_row.version <> p_plan_version or v_row.plan is null or v_row.digest <> p_revision then
    return pg_catalog.jsonb_build_object('status', 'conflict');
  end if;

  if exists (
    select 1 from pg_catalog.jsonb_array_elements(v_row.plan -> 'shards') s(shard)
     where (v_row.plan -> 'run' -> 'shards' -> (s.shard ->> 'buildKey') ->> 'status') is distinct from 'compiled')
  then
    return pg_catalog.jsonb_build_object('status', 'not_ready');
  end if;

  -- A deletion that is requested or already purged: a plan saved after its sweep must not publish the document.
  v_dead := array(
    select pg_catalog.lower(t.source_id) from public.source_deletion_tombstones t where t.workspace_key = p_workspace_key
    union
    select pg_catalog.lower(d::text)
      from public.source_deletion_tombstones t
     cross join lateral pg_catalog.unnest(public.source_deletion_document_ids(t.deletion_id)) d
     where t.workspace_key = p_workspace_key);
  if exists (
    select 1
      from pg_catalog.jsonb_array_elements(v_row.plan -> 'shards') s(shard)
     cross join lateral pg_catalog.jsonb_array_elements(s.shard -> 'documents') d(document)
     where pg_catalog.lower(d.document ->> 'documentId') = any(v_dead)
        or pg_catalog.lower(d.document ->> 'sourceId') = any(v_dead))
  then
    return pg_catalog.jsonb_build_object('status', 'document_deleted');
  end if;

  v_collections := array(
    select c.entry ->> 'collectionId'
      from pg_catalog.jsonb_array_elements(v_catalog) with ordinality c(entry, n) order by c.n);
  v_compiled := array(
    select v_row.plan -> 'run' -> 'shards' -> (s.shard ->> 'buildKey') ->> 'collectionId'
      from pg_catalog.jsonb_array_elements(v_row.plan -> 'shards') s(shard));
  v_set_ids := array(
    select (w.entry ->> 'worldSetId')::uuid
      from pg_catalog.jsonb_array_elements(v_sets) with ordinality w(entry, n) order by w.n);
  if not coalesce(v_collections <@ v_compiled and v_compiled <@ v_collections, false)
     or exists (
       select 1 from pg_catalog.jsonb_array_elements(v_sets) w(entry)
        cross join lateral pg_catalog.jsonb_array_elements_text(w.entry -> 'collectionIds') m(id)
        where m.id <> all(v_collections))
  then
    raise exception 'V2_CORPUS_ACTIVATE_PROJECTION_MISMATCH';
  end if;

  v_active := v_row.plan -> 'run' -> 'active';

  -- Members cascade from their set.
  delete from public.world_sets w
   where w.workspace_key = p_workspace_key
     and w.world_set_id <> all(v_set_ids)
     and w.world_set_id in (
       select a.id::uuid from pg_catalog.jsonb_array_elements_text(v_active -> 'worldSetIds') a(id));
  get diagnostics v_retired_sets = row_count;

  -- Another corpus of the workspace may have published the same World; its catalog row stays.
  delete from public.world_catalog c
   where c.workspace_key = p_workspace_key
     and c.collection_id <> all(v_collections)
     and c.collection_id in (
       select a.id from pg_catalog.jsonb_array_elements_text(v_active -> 'collectionIds') a(id))
     and not exists (
       select 1 from public.v2_corpus_reduce_plans o
        where o.workspace_key = p_workspace_key and o.corpus_id <> p_corpus_id
          and (o.plan -> 'run' -> 'active' -> 'collectionIds') ? c.collection_id);
  get diagnostics v_retired_collections = row_count;

  insert into public.world_catalog
    (workspace_key, collection_id, title, issuer_summary, period_summary, doc_count, updated_at)
  select distinct on (r."collectionId")
         p_workspace_key, r."collectionId", r.title, r."issuerSummary", r."periodSummary", r."docCount", r."updatedAt"
    from pg_catalog.jsonb_to_recordset(v_catalog) as r(
      "collectionId" text, title text, "issuerSummary" text, "periodSummary" text, "docCount" integer,
      "updatedAt" timestamptz)
  on conflict (workspace_key, collection_id) do update
     set title = excluded.title, issuer_summary = excluded.issuer_summary, period_summary = excluded.period_summary,
         doc_count = excluded.doc_count, updated_at = excluded.updated_at;

  for v_set in select w.entry from pg_catalog.jsonb_array_elements(v_sets) w(entry)
  loop
    v_set_id := (v_set ->> 'worldSetId')::uuid;
    v_members := array(select m.id from pg_catalog.jsonb_array_elements_text(v_set -> 'collectionIds') m(id));
    insert into public.world_sets (workspace_key, world_set_id, name)
    values (p_workspace_key, v_set_id, v_set ->> 'name')
    on conflict (workspace_key, world_set_id) do update set name = excluded.name;
    delete from public.world_set_members m
     where m.workspace_key = p_workspace_key and m.world_set_id = v_set_id and m.collection_id <> all(v_members);
    insert into public.world_set_members (workspace_key, world_set_id, collection_id)
    select p_workspace_key, v_set_id, m.id from pg_catalog.unnest(v_members) m(id)
    on conflict (workspace_key, world_set_id, collection_id) do nothing;
  end loop;

  update public.v2_corpus_reduce_plans p
     set plan = pg_catalog.jsonb_set(p.plan, '{run}',
           coalesce(p.plan -> 'run', '{"shards": {}}'::jsonb) || pg_catalog.jsonb_build_object('active',
             pg_catalog.jsonb_build_object('revision', p_revision,
               'worldSetIds', pg_catalog.to_jsonb(v_set_ids), 'collectionIds', pg_catalog.to_jsonb(v_collections)))),
         status = 'ready', version = p.version + 1, updated_at = pg_catalog.now()
   where p.workspace_key = p_workspace_key and p.corpus_id = p_corpus_id;

  return pg_catalog.jsonb_build_object('status', 'activated', 'version', p_plan_version + 1,
    'retiredWorldSets', v_retired_sets, 'retiredCollections', v_retired_collections);
end;
$$;

revoke all on function public.activate_v2_corpus_reduce_plan(text, text, integer, text, jsonb)
  from public, anon, authenticated, service_role;
grant execute on function public.activate_v2_corpus_reduce_plan(text, text, integer, text, jsonb) to service_role;

commit;
