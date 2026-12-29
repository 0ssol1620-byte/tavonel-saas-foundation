-- Source deletion and workspace deletion for the v2 tables (20261229010000, ...041000, ...050000, ...070000).
--
-- NOT applied to the hosted project by this change. Rollback: supabase/drafts/rollback-20261229080000-v2-deletion-sweep.sql.
-- Proven on PGlite by nextjs/lib/v2-deletion-sweep-migration.test.ts and on the full chain by
-- supabase/tests/v2_deletion_sweep.sql.
--
-- ADDITIVE ONLY: functions and two triggers. No table, column or table grant changes, and no existing function body is
-- replaced.
--
-- Source deletion runs inside the derived closure's transaction, on the `derived_purged` receipt, so it inherits the
-- closure's eligibility, attestation and legal-hold checks, and a failing sweep rolls the receipt back and is retried.
--   * An affected collection is one of source_deletion_affected_worlds, or one where a tag or citation names a digest
--     only deleted documents hold. It is invalidated whole, as 20260930010000 does for Worlds: its catalog row, entity
--     links and finished index-build rows go, and so does every saved answer that searched it or cited it.
--   * A document tag goes when its digest is held only by deleted documents, or when it sits in an affected collection
--     and no live document of the workspace provably holds its digest.
--   * An entity goes when this sweep removed a tag or link of it and none is left. Its keys cascade. An entity still
--     used elsewhere stays with all its names: which document a name came from is not recorded.
--   * World sets and their members stay. They are what the user chose and hold no document content.
--
-- Workspace deletion removes every v2 row of the workspace, World sets included. It refuses unless the legal-hold
-- state is 'inactive'. It runs before a foundation_workspaces row is deleted, and can be called on its own.
--
-- Before anything writes to these tables: a writer must refuse a tombstoned document, or a late write survives.
begin;

-- Every bare hex digest the workspace's records hold, with the document or source that holds it.
create or replace function public.v2_workspace_document_digests(p_workspace_key text)
returns table (owner_key text, digest text)
language sql stable security definer set search_path = '' as $$
  select pg_catalog.lower(a.document_id::text), pg_catalog.right(a.source_sha256, 64)
    from public.foundation_intake_admissions a
   where a.workspace_key = p_workspace_key and a.source_sha256 is not null
  union
  select pg_catalog.lower(f.document_id::text), pg_catalog.right(h.digest, 64)
    from public.source_fingerprints f
   cross join lateral (values (f.sanitized_sha256), (f.content_sha256)) h(digest)
   where f.workspace_key = p_workspace_key and h.digest is not null
  union
  select pg_catalog.lower(b.document_id::text), pg_catalog.right(b.content_sha256, 64)
    from public.connector_document_bindings b
   where b.workspace_key = p_workspace_key
  union
  select pg_catalog.lower(s.source_id), pg_catalog.right(v.content_sha256, 64)
    from public.sources s
    join public.source_versions v on v.source_id = s.source_id
   where s.workspace_id = p_workspace_key
  union
  select pg_catalog.lower(s.source_id), pg_catalog.right(r.content_sha256, 64)
    from public.sources s
    join public.source_versions v on v.source_id = s.source_id
    join public.source_representations r on r.source_version_id = v.source_version_id
   where s.workspace_id = p_workspace_key;
$$;

create or replace function public.sweep_v2_source_deletion(p_deletion_id text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_workspace text;
  v_source_id text;
  v_owners text[];
  v_dead text[];
  v_live text[];
  v_exclusive text[];
  v_collections text[];
  v_entities uuid[];
  v_tag_entities uuid[];
  v_answers integer;
  v_tags integer;
  v_links integer;
  v_catalog integer;
  v_builds integer;
  v_removed_entities integer;
begin
  select t.workspace_key, t.source_id into v_workspace, v_source_id
    from public.source_deletion_tombstones t where t.deletion_id = p_deletion_id;
  if not found then raise exception 'V2_DELETION_SWEEP_TOMBSTONE_MISSING'; end if;

  v_owners := array(select pg_catalog.lower(d::text)
    from pg_catalog.unnest(public.source_deletion_document_ids(p_deletion_id)) d)
    || pg_catalog.lower(v_source_id);
  -- Everything any tombstone of this workspace names: none of it keeps a digest alive.
  v_dead := array(
    select pg_catalog.lower(t.source_id) from public.source_deletion_tombstones t where t.workspace_key = v_workspace
    union
    select pg_catalog.lower(d::text)
      from public.source_deletion_tombstones t
     cross join lateral pg_catalog.unnest(public.source_deletion_document_ids(t.deletion_id)) d
     where t.workspace_key = v_workspace);
  v_live := array(select distinct h.digest from public.v2_workspace_document_digests(v_workspace) h
    where h.owner_key <> all(v_dead));
  v_exclusive := array(select distinct h.digest from public.v2_workspace_document_digests(v_workspace) h
    where h.owner_key = any(v_owners) and h.digest <> all(v_live));

  v_collections := array(
    select w.collection_id from public.source_deletion_affected_worlds(p_deletion_id) w
    union
    select d.collection_id from public.document_tags d
     where d.workspace_key = v_workspace and d.document_sha256 = any(v_exclusive)
    union
    select c.collection_id from public.cross_world_answer_citations c
     where c.workspace_key = v_workspace and c.document_sha256 = any(v_exclusive));

  -- Citations cascade from their answer.
  delete from public.cross_world_answers a
   where a.workspace_key = v_workspace
     and (a.world_ids_json ?| v_collections
       or exists (select 1 from public.cross_world_answer_citations c
                   where c.workspace_key = a.workspace_key and c.answer_id = a.answer_id
                     and (c.collection_id = any(v_collections) or c.document_sha256 = any(v_exclusive))));
  get diagnostics v_answers = row_count;

  with gone as (
    delete from public.document_tags d
     where d.workspace_key = v_workspace
       and (d.document_sha256 = any(v_exclusive)
         or (d.collection_id = any(v_collections) and d.document_sha256 <> all(v_live)))
    returning d.issuer_entity_id)
  select pg_catalog.count(*)::integer,
         coalesce(pg_catalog.array_agg(gone.issuer_entity_id) filter (where gone.issuer_entity_id is not null), '{}')
    into v_tags, v_tag_entities from gone;

  with gone as (
    delete from public.world_entity_links l
     where l.workspace_key = v_workspace and l.collection_id = any(v_collections)
    returning l.entity_id)
  select pg_catalog.count(*)::integer, coalesce(pg_catalog.array_agg(gone.entity_id), '{}')
    into v_links, v_entities from gone;
  v_entities := v_entities || v_tag_entities;

  delete from public.registry_entities e
   where e.workspace_key = v_workspace and e.entity_id = any(v_entities)
     and not exists (select 1 from public.world_entity_links l
                      where l.workspace_key = e.workspace_key and l.entity_id = e.entity_id)
     and not exists (select 1 from public.document_tags d
                      where d.workspace_key = e.workspace_key and d.issuer_entity_id = e.entity_id);
  get diagnostics v_removed_entities = row_count;

  delete from public.world_catalog c
   where c.workspace_key = v_workspace and c.collection_id = any(v_collections);
  get diagnostics v_catalog = row_count;

  -- The closure only reaches here with no run pending or running, so these are finished builds.
  delete from public.retrieval_index_build_state b
   where b.workspace_key = v_workspace and b.collection_id = any(v_collections);
  get diagnostics v_builds = row_count;

  return pg_catalog.jsonb_build_object('answers', v_answers, 'documentTags', v_tags, 'entityLinks', v_links,
    'entities', v_removed_entities, 'catalogRows', v_catalog, 'indexBuildRows', v_builds);
end;
$$;

-- The name sorts before source_deletion_receipts_erase_source_fingerprints (20261104090500): triggers on one event
-- run in name order, and the sweep reads the fingerprints that trigger erases.
create or replace function public.sweep_v2_on_derived_purge()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if new.action = 'derived_purged' then
    perform public.sweep_v2_source_deletion(new.deletion_id);
  end if;
  return new;
end;
$$;
drop trigger if exists source_deletion_receipts_clear_v2_rows on public.source_deletion_receipts;
create trigger source_deletion_receipts_clear_v2_rows
  after insert on public.source_deletion_receipts
  for each row execute function public.sweep_v2_on_derived_purge();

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

create or replace function public.sweep_v2_on_workspace_delete()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  perform public.delete_v2_data_for_workspace(old.workspace_key);
  return old;
end;
$$;
-- Before, not after: once the row is gone the legal-hold state of a self-service workspace reads 'unknown'.
drop trigger if exists foundation_workspaces_clear_v2_rows on public.foundation_workspaces;
create trigger foundation_workspaces_clear_v2_rows
  before delete on public.foundation_workspaces
  for each row execute function public.sweep_v2_on_workspace_delete();

revoke all on function public.v2_workspace_document_digests(text),
  public.sweep_v2_source_deletion(text),
  public.sweep_v2_on_derived_purge(),
  public.delete_v2_data_for_workspace(text),
  public.sweep_v2_on_workspace_delete()
  from public, anon, authenticated, service_role;
grant execute on function public.delete_v2_data_for_workspace(text) to service_role;

commit;
