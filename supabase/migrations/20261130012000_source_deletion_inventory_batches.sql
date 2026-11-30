-- WO-LI-3: a source split into many parts can be inventoried for deletion in batches.
--
-- Until now one attestation (attest_source_deletion_inventory) carried the whole inventory: at most
-- 512 objects, and the worker refused anything over 1 GiB. A source split into up to 256 parts plus
-- OCR json, rasters and a parts manifest is past both, so it could never be attested, and a source
-- that is never attested is never purged (claim_source_deletion_sweep needs the attestation row).
-- Customers' ability to delete is a stop-the-line surface; this removes the count cap without
-- removing any check.
--
-- Expand-only. Nothing existing is altered or replaced:
--   * attest_source_deletion_inventory, claim_source_deletion_sweep, the per-object purge, its
--     receipts, the derived closure and customer_source_deletion_status are untouched. A source
--     that fits one attestation still takes exactly that path and keeps its v1 manifest.
--   * Two new tables hold the durable per-batch progress. Neither is evidence in its own right:
--     the evidence is the attestation row this migration's finalize function writes, with the same
--     attestation_kind, and the per-object receipts the existing sweeper writes. The tables are
--     written only by the security-definer functions below (service_role has select only), cascade
--     with their tombstone, and are never updated: a batch is inserted once, then replayed.
--
-- Flow (the worker is behind TAVONEL_SOURCE_DELETION_BATCHED, default off):
--   1. record_source_deletion_inventory_batch, once per page of at most 128 objects, in order.
--      The same locks, legal-hold, quiescence and per-key scope checks as the single attestation
--      run again for every batch; a key outside the deletion's own document prefixes (or its exact
--      World candidate keys) refuses the batch. A retry of a recorded batch replays; a different
--      batch at the same index is a conflict, never an overwrite.
--   2. finalize_source_deletion_inventory_batches seals the set once the worker has re-listed the
--      whole prefix and the listing chain still matches. Only then are the objects enqueued for the
--      existing purge and the attestation row written, all in one transaction, so a crash between
--      batches leaves nothing purgeable and a crash during finalize leaves nothing at all.
--
-- Caps are explicit and named, not removed: 128 objects per batch, 20,000 objects and 16 GiB per
-- source, 64 MiB per object (unchanged), 64 World keys (unchanged).
--
-- Create-once (create table, create function without or replace): not part of the replay step in
-- db-rehearsal.yml.
begin;

create table public.source_deletion_inventory_batches (
  deletion_id text not null references public.source_deletion_tombstones(deletion_id) on delete cascade,
  batch_index integer not null check (batch_index between 0 and 19999),
  object_count integer not null check (object_count between 1 and 128),
  total_bytes bigint not null check (total_bytes >= 0),
  listing_sha256 text not null check (listing_sha256 ~ '^sha256:[a-f0-9]{64}$'),
  chain_sha256 text not null check (chain_sha256 ~ '^sha256:[a-f0-9]{64}$'),
  next_cursor jsonb not null check (pg_catalog.jsonb_typeof(next_cursor) = 'object'),
  recorded_at timestamptz not null default clock_timestamp(),
  primary key (deletion_id, batch_index)
);

create table public.source_deletion_inventory_batch_objects (
  deletion_id text not null,
  batch_index integer not null,
  object_key text not null check (length(object_key) between 1 and 1024),
  object_sha256 text not null check (object_sha256 ~ '^sha256:[a-f0-9]{64}$'),
  size_bytes bigint not null check (size_bytes between 0 and 67108864),
  primary key (deletion_id, object_key),
  foreign key (deletion_id, batch_index)
    references public.source_deletion_inventory_batches(deletion_id, batch_index) on delete cascade
);

alter table public.source_deletion_inventory_batches enable row level security;
alter table public.source_deletion_inventory_batch_objects enable row level security;
revoke all on public.source_deletion_inventory_batches, public.source_deletion_inventory_batch_objects
  from public, anon, authenticated, service_role;
grant select on public.source_deletion_inventory_batches, public.source_deletion_inventory_batch_objects
  to service_role;

-- ---------------------------------------------------------------------------------------------
-- The gate every batch and the finalize pass through: the checks attest_source_deletion_inventory
-- makes, once, in the same order (deletion lock, tombstone, eligibility, legal-hold lock, hold,
-- quiescence). Returns the tombstone; raises the same codes.
-- ---------------------------------------------------------------------------------------------

create function public.source_deletion_inventory_batch_gate(p_deletion_id text)
returns public.source_deletion_tombstones
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_tombstone public.source_deletion_tombstones%rowtype;
  v_document_ids uuid[];
  v_document_keys text[];
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_deletion_id, 0));
  select * into v_tombstone
    from public.source_deletion_tombstones
   where deletion_id = p_deletion_id
   for share;
  if not found then raise exception 'SOURCE_DELETION_INVENTORY_TOMBSTONE_MISSING'; end if;
  if v_tombstone.eligible_at > pg_catalog.clock_timestamp() then
    raise exception 'SOURCE_DELETION_INVENTORY_NOT_ELIGIBLE';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
    'tavonel.source_legal_hold.v1' || pg_catalog.chr(10) || v_tombstone.workspace_key, 0));
  if public.source_legal_hold_state(v_tombstone.workspace_key) = 'active' then
    raise exception 'SOURCE_LEGAL_HOLD_ACTIVE';
  elsif public.source_legal_hold_state(v_tombstone.workspace_key) <> 'inactive' then
    raise exception 'SOURCE_LEGAL_HOLD_STATE_UNKNOWN';
  end if;

  v_document_ids := public.source_deletion_document_ids(v_tombstone.deletion_id);
  v_document_keys := array(select d::text from pg_catalog.unnest(v_document_ids) d);
  if exists (
    select 1 from public.foundation_compute_reservations r
     where r.workspace_key = v_tombstone.workspace_key
       and r.document_id = any(v_document_ids)
       and r.state::text in ('reserved', 'dispatched')
  ) or exists (
    select 1 from public.foundation_compile_jobs j
     where j.workspace_key = v_tombstone.workspace_key
       and j.document_ids && v_document_keys
       and j.state::text not in ('review_required', 'ready', 'failed', 'cancelled')
  ) or exists (
    select 1 from public.foundation_jobs j
     where j.workspace_key = v_tombstone.workspace_key
       and j.job_type::text = 'source_import'
       and j.state::text in ('queued', 'leased')
  ) then
    raise exception 'SOURCE_DELETION_INVENTORY_NOT_QUIESCENT';
  end if;
  return v_tombstone;
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- Progress: where a resumed worker continues. Read-only.
-- ---------------------------------------------------------------------------------------------

create function public.source_deletion_inventory_progress(p_deletion_id text)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_last public.source_deletion_inventory_batches%rowtype;
  v_batches integer;
  v_objects bigint;
  v_bytes numeric;
begin
  if p_deletion_id is null or p_deletion_id !~ '^sha256:[a-f0-9]{64}$' then
    raise exception 'SOURCE_DELETION_INVENTORY_INVALID';
  end if;
  select pg_catalog.count(*), coalesce(pg_catalog.sum(b.object_count), 0), coalesce(pg_catalog.sum(b.total_bytes), 0)
    into v_batches, v_objects, v_bytes
    from public.source_deletion_inventory_batches b
   where b.deletion_id = p_deletion_id;
  select * into v_last
    from public.source_deletion_inventory_batches b
   where b.deletion_id = p_deletion_id
   order by b.batch_index desc
   limit 1;
  return pg_catalog.jsonb_build_object(
    'batchCount', v_batches,
    'objectCount', v_objects,
    'totalBytes', v_bytes,
    'chainSha256', v_last.chain_sha256,
    'nextCursor', v_last.next_cursor,
    'attested', exists (select 1 from public.source_deletion_inventory_attestations a
                         where a.deletion_id = p_deletion_id));
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- One batch.
-- ---------------------------------------------------------------------------------------------

create function public.record_source_deletion_inventory_batch(
  p_deletion_id text,
  p_batch_index integer,
  p_objects jsonb,
  p_listing_sha256 text,
  p_prev_chain_sha256 text,
  p_chain_sha256 text,
  p_next_cursor jsonb
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_tombstone public.source_deletion_tombstones%rowtype;
  v_existing public.source_deletion_inventory_batches%rowtype;
  v_last public.source_deletion_inventory_batches%rowtype;
  v_document_ids uuid[];
  v_world_keys text[];
  v_item jsonb;
  v_key text;
  v_sha text;
  v_size_text text;
  v_size bigint;
  v_count integer;
  v_distinct_count integer;
  v_batches integer;
  v_total_objects bigint;
  v_total_bytes numeric;
  v_batch_bytes bigint;
begin
  if p_deletion_id is null or p_deletion_id !~ '^sha256:[a-f0-9]{64}$'
     or p_batch_index is null or p_batch_index not between 0 and 19999
     or p_objects is null or pg_catalog.jsonb_typeof(p_objects) <> 'array'
     or pg_catalog.jsonb_array_length(p_objects) not between 1 and 128
     or p_listing_sha256 is null or p_listing_sha256 !~ '^sha256:[a-f0-9]{64}$'
     or p_chain_sha256 is null or p_chain_sha256 !~ '^sha256:[a-f0-9]{64}$'
     or (p_batch_index = 0) <> (p_prev_chain_sha256 is null)
     or (p_prev_chain_sha256 is not null and p_prev_chain_sha256 !~ '^sha256:[a-f0-9]{64}$')
     or p_next_cursor is null or pg_catalog.jsonb_typeof(p_next_cursor) <> 'object' then
    raise exception 'SOURCE_DELETION_INVENTORY_INVALID';
  end if;

  v_tombstone := public.source_deletion_inventory_batch_gate(p_deletion_id);

  -- A retry of a batch that is already durable replays, even after the seal: duplicate delivery
  -- must not look like a failure, and must never rewrite the batch.
  select * into v_existing from public.source_deletion_inventory_batches
   where deletion_id = p_deletion_id and batch_index = p_batch_index;
  if found then
    if v_existing.listing_sha256 is distinct from p_listing_sha256
       or v_existing.chain_sha256 is distinct from p_chain_sha256
       or v_existing.object_count is distinct from pg_catalog.jsonb_array_length(p_objects)
       or v_existing.next_cursor is distinct from p_next_cursor then
      raise exception 'SOURCE_DELETION_INVENTORY_BATCH_CONFLICT';
    end if;
    return pg_catalog.jsonb_build_object('status', 'replayed', 'batchIndex', p_batch_index,
      'objectCount', v_existing.object_count);
  end if;

  if exists (select 1 from public.source_deletion_inventory_attestations a
              where a.deletion_id = p_deletion_id) then
    raise exception 'SOURCE_DELETION_INVENTORY_ALREADY_ATTESTED';
  end if;

  select pg_catalog.count(*), coalesce(pg_catalog.sum(b.object_count), 0), coalesce(pg_catalog.sum(b.total_bytes), 0)
    into v_batches, v_total_objects, v_total_bytes
    from public.source_deletion_inventory_batches b
   where b.deletion_id = p_deletion_id;
  if p_batch_index <> v_batches then raise exception 'SOURCE_DELETION_INVENTORY_BATCH_OUT_OF_ORDER'; end if;
  if p_batch_index > 0 then
    select * into v_last from public.source_deletion_inventory_batches
     where deletion_id = p_deletion_id and batch_index = p_batch_index - 1;
    if v_last.chain_sha256 is distinct from p_prev_chain_sha256 then
      raise exception 'SOURCE_DELETION_INVENTORY_CHAIN_MISMATCH';
    end if;
  end if;

  v_document_ids := public.source_deletion_document_ids(v_tombstone.deletion_id);
  -- Re-derived here, never taken from the caller (same rule as the single attestation).
  v_world_keys := array(select w.object_key
    from public.source_deletion_affected_worlds(v_tombstone.deletion_id) w order by w.object_key);
  if coalesce(pg_catalog.array_length(v_world_keys, 1), 0) > 64 then
    raise exception 'SOURCE_DELETION_INVENTORY_WORLD_LIMIT';
  end if;

  v_batch_bytes := 0;
  for v_item in select value from pg_catalog.jsonb_array_elements(p_objects)
  loop
    if pg_catalog.jsonb_typeof(v_item) <> 'object'
       or pg_catalog.jsonb_typeof(v_item->'key') <> 'string'
       or pg_catalog.jsonb_typeof(v_item->'sha256') <> 'string'
       or pg_catalog.jsonb_typeof(v_item->'sizeBytes') <> 'number' then
      raise exception 'SOURCE_DELETION_INVENTORY_OBJECT_INVALID';
    end if;
    v_key := v_item->>'key';
    v_sha := v_item->>'sha256';
    v_size_text := v_item->>'sizeBytes';
    if length(v_key) not between 1 and 1024
       or v_key like '/%' or position('..' in v_key) > 0
       or position('\\' in v_key) > 0 or position('//' in v_key) > 0
       or v_sha !~ '^sha256:[a-f0-9]{64}$'
       or v_size_text !~ '^[0-9]+$' then
      raise exception 'SOURCE_DELETION_INVENTORY_OBJECT_INVALID';
    end if;
    v_size := v_size_text::bigint;
    if v_size > 67108864 then raise exception 'SOURCE_DELETION_INVENTORY_OBJECT_TOO_LARGE'; end if;
    v_batch_bytes := v_batch_bytes + v_size;

    if v_key <> all(v_world_keys) and not exists (
      select 1 from pg_catalog.unnest(v_document_ids) d(document_id)
       where pg_catalog.left(v_key, length('quarantine/' || v_tombstone.workspace_key || '/' || d.document_id::text || '/'))
               = 'quarantine/' || v_tombstone.workspace_key || '/' || d.document_id::text || '/'
          or pg_catalog.left(v_key, length('immutable/' || v_tombstone.workspace_key || '/' || v_tombstone.workspace_key || '/' || d.document_id::text || '/'))
               = 'immutable/' || v_tombstone.workspace_key || '/' || v_tombstone.workspace_key || '/' || d.document_id::text || '/'
    ) then
      raise exception 'SOURCE_DELETION_INVENTORY_OBJECT_OUT_OF_SCOPE';
    end if;
  end loop;

  select pg_catalog.count(*), pg_catalog.count(distinct value->>'key')
    into v_count, v_distinct_count
    from pg_catalog.jsonb_array_elements(p_objects);
  if v_count <> v_distinct_count then raise exception 'SOURCE_DELETION_INVENTORY_DUPLICATE_KEY'; end if;
  -- A key already held by an earlier batch is a listing that moved under the scan.
  if exists (
    select 1 from public.source_deletion_inventory_batch_objects o
     where o.deletion_id = p_deletion_id
       and o.object_key in (select e.value->>'key' from pg_catalog.jsonb_array_elements(p_objects) e)
  ) then
    raise exception 'SOURCE_DELETION_INVENTORY_DUPLICATE_KEY';
  end if;

  if v_total_objects + v_count > 20000 or v_total_bytes + v_batch_bytes > 17179869184 then
    raise exception 'SOURCE_DELETION_INVENTORY_TOTAL_LIMIT';
  end if;

  insert into public.source_deletion_inventory_batches
    (deletion_id, batch_index, object_count, total_bytes, listing_sha256, chain_sha256, next_cursor)
  values
    (p_deletion_id, p_batch_index, v_count, v_batch_bytes, p_listing_sha256, p_chain_sha256, p_next_cursor);
  insert into public.source_deletion_inventory_batch_objects
    (deletion_id, batch_index, object_key, object_sha256, size_bytes)
  select p_deletion_id, p_batch_index, e.value->>'key', e.value->>'sha256', (e.value->>'sizeBytes')::bigint
    from pg_catalog.jsonb_array_elements(p_objects) e;

  return pg_catalog.jsonb_build_object('status', 'recorded', 'batchIndex', p_batch_index,
    'objectCount', v_count);
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- The seal.
-- ---------------------------------------------------------------------------------------------

create function public.finalize_source_deletion_inventory_batches(
  p_deletion_id text,
  p_batch_count integer,
  p_object_count integer,
  p_chain_sha256 text,
  p_world_object_keys jsonb default null
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_tombstone public.source_deletion_tombstones%rowtype;
  v_existing public.source_deletion_inventory_attestations%rowtype;
  v_world_keys text[];
  v_submitted_world_keys text[];
  v_batches integer;
  v_max_index integer;
  v_objects bigint;
  v_listed bigint;
  v_last_chain text;
  v_canonical jsonb;
  v_manifest_payload jsonb;
  v_manifest_sha text;
begin
  if p_deletion_id is null or p_deletion_id !~ '^sha256:[a-f0-9]{64}$'
     or p_batch_count is null or p_batch_count not between 1 and 20000
     or p_object_count is null or p_object_count not between 1 and 20000
     or p_chain_sha256 is null or p_chain_sha256 !~ '^sha256:[a-f0-9]{64}$'
     or (p_world_object_keys is not null and (
       pg_catalog.jsonb_typeof(p_world_object_keys) <> 'array'
       or pg_catalog.jsonb_array_length(p_world_object_keys) > 64
       or exists (select 1 from pg_catalog.jsonb_array_elements(p_world_object_keys) k
                   where pg_catalog.jsonb_typeof(k.value) <> 'string'))) then
    raise exception 'SOURCE_DELETION_INVENTORY_INVALID';
  end if;

  v_tombstone := public.source_deletion_inventory_batch_gate(p_deletion_id);

  v_world_keys := array(select w.object_key
    from public.source_deletion_affected_worlds(v_tombstone.deletion_id) w order by w.object_key);
  if coalesce(pg_catalog.array_length(v_world_keys, 1), 0) > 64 then
    raise exception 'SOURCE_DELETION_INVENTORY_WORLD_LIMIT';
  end if;
  v_submitted_world_keys := array(select k.value #>> '{}'
    from pg_catalog.jsonb_array_elements(coalesce(p_world_object_keys, '[]'::jsonb)) k
   order by 1);
  if v_submitted_world_keys is distinct from v_world_keys then
    raise exception 'SOURCE_DELETION_INVENTORY_WORLD_KEYS_MISMATCH';
  end if;

  -- What the worker says it recorded must be exactly what is durable: contiguous batches from 0,
  -- the stated counts, and the stated listing chain at the last batch.
  select pg_catalog.count(*), pg_catalog.max(b.batch_index), coalesce(pg_catalog.sum(b.object_count), 0)
    into v_batches, v_max_index, v_objects
    from public.source_deletion_inventory_batches b
   where b.deletion_id = p_deletion_id;
  select pg_catalog.count(*) into v_listed
    from public.source_deletion_inventory_batch_objects o
   where o.deletion_id = p_deletion_id;
  select b.chain_sha256 into v_last_chain
    from public.source_deletion_inventory_batches b
   where b.deletion_id = p_deletion_id and b.batch_index = v_max_index;
  if v_batches <> p_batch_count or v_max_index <> p_batch_count - 1
     or v_objects <> p_object_count or v_listed <> p_object_count then
    raise exception 'SOURCE_DELETION_INVENTORY_BATCH_COUNT_MISMATCH';
  end if;
  if v_last_chain is distinct from p_chain_sha256 then
    raise exception 'SOURCE_DELETION_INVENTORY_CHAIN_MISMATCH';
  end if;

  select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
           'key', o.object_key, 'sha256', o.object_sha256, 'sizeBytes', o.size_bytes)
           order by o.object_key collate "C")
    into v_canonical
    from public.source_deletion_inventory_batch_objects o
   where o.deletion_id = p_deletion_id;

  v_manifest_payload := pg_catalog.jsonb_build_object(
    'schemaVersion', 'tavonel.source_deletion_inventory.v2',
    'deletionId', v_tombstone.deletion_id,
    'workspaceKey', v_tombstone.workspace_key,
    'sourceId', v_tombstone.source_id,
    'batchCount', p_batch_count,
    'listingChainSha256', p_chain_sha256,
    'objects', v_canonical
  );
  if coalesce(pg_catalog.array_length(v_world_keys, 1), 0) > 0 then
    v_manifest_payload := v_manifest_payload
      || pg_catalog.jsonb_build_object('worldObjectKeys', pg_catalog.to_jsonb(v_world_keys));
  end if;
  v_manifest_sha := 'sha256:' || pg_catalog.encode(
    extensions.digest(pg_catalog.convert_to(v_manifest_payload::text, 'UTF8'), 'sha256'), 'hex');

  select * into v_existing from public.source_deletion_inventory_attestations
   where deletion_id = p_deletion_id;
  if found then
    if v_existing.inventory_manifest_sha256 is distinct from v_manifest_sha
       or v_existing.artifact_count is distinct from p_object_count then
      raise exception 'SOURCE_DELETION_INVENTORY_ATTESTATION_CONFLICT';
    end if;
    return pg_catalog.jsonb_build_object(
      'status', 'replayed', 'manifestSha256', v_manifest_sha, 'artifactCount', p_object_count);
  end if;

  perform public.enqueue_source_deletion_object(
    v_tombstone.workspace_key, v_tombstone.source_id, o.object_key, o.object_sha256)
    from public.source_deletion_inventory_batch_objects o
   where o.deletion_id = p_deletion_id
   order by o.object_key collate "C";

  insert into public.source_deletion_inventory_attestations
    (deletion_id, workspace_key, source_id, inventory_manifest_sha256, artifact_count, attestation_kind)
  values
    (v_tombstone.deletion_id, v_tombstone.workspace_key, v_tombstone.source_id,
     v_manifest_sha, p_object_count, 'complete_r2_prefix_inventory_v1');

  return pg_catalog.jsonb_build_object(
    'status', 'recorded', 'manifestSha256', v_manifest_sha, 'artifactCount', p_object_count);
end;
$$;

revoke all on function public.source_deletion_inventory_batch_gate(text),
  public.source_deletion_inventory_progress(text),
  public.record_source_deletion_inventory_batch(text, integer, jsonb, text, text, text, jsonb),
  public.finalize_source_deletion_inventory_batches(text, integer, integer, text, jsonb)
  from public, anon, authenticated, service_role;
grant execute on function public.source_deletion_inventory_progress(text),
  public.record_source_deletion_inventory_batch(text, integer, jsonb, text, text, text, jsonb),
  public.finalize_source_deletion_inventory_batches(text, integer, integer, text, jsonb)
  to service_role;

commit;
