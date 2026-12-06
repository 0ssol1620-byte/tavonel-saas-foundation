-- WO-LI-3: a source split into many parts can be inventoried for deletion in batches.
--
-- Until now one attestation (attest_source_deletion_inventory) carried the whole inventory: at most
-- 512 objects, and the worker refused anything over 1 GiB. A source split into up to 256 parts plus
-- OCR json, rasters and a parts manifest is past both, so it could never be attested, and a source
-- that is never attested is never purged (claim_source_deletion_sweep needs the attestation row).
-- Customers' ability to delete is a stop-the-line surface; this removes the count cap without
-- removing any check.
--
-- Expand-only, with one deliberate exception (source_deletion_inventory_candidate, below, gains an
-- exclusion for a deletion whose scan was ended). Nothing else existing is altered or replaced:
--   * attest_source_deletion_inventory, claim_source_deletion_sweep, the per-object purge, its
--     receipts, the derived closure and customer_source_deletion_status are untouched. A source
--     that fits one attestation still takes exactly that path and keeps its v1 manifest.
--   * Three new tables hold the durable progress. None is evidence in its own right: the evidence is
--     the attestation row the finalize function writes (same attestation_kind) and the per-object
--     receipts the existing sweeper writes. The tables are written only by the security-definer
--     functions below (service_role has select only), cascade with their tombstone, and are
--     insert-only: a batch is inserted once then replayed; a restart inserts a new generation and
--     leaves every earlier generation's rows in place.
--
-- Flow (the worker is behind TAVONEL_SOURCE_DELETION_BATCHED, default off):
--   1. record_source_deletion_inventory_batch, once per page of at most 128 objects, in order, for
--      the current generation. The gate (below) runs for every batch; a key outside the deletion's
--      own document prefixes (or its exact World candidate keys) refuses the batch. A retry of a
--      recorded batch replays; a different batch at the same index is a conflict, never an overwrite.
--   2. finalize_source_deletion_inventory_batches seals the set once the worker has re-listed the whole
--      prefix and the listing chain still matches. Only then are the objects enqueued for the existing
--      purge and the attestation row written, all in one transaction.
--   3. If the re-list disagrees (a writer raced the scan) the seal is refused and the worker calls
--      restart_source_deletion_inventory: a NEW generation starts from the first page, after a growing
--      backoff, at most four times. The fifth refusal inserts an exhausted marker; nothing more is
--      recorded or sealed and the owner sees an honest operational state
--      (source_deletion_inventory_state) instead of an endless retry. A partial set is never purged.
--
-- Caps are explicit and named, not removed: 128 objects per batch, 20,000 objects and 16 GiB per
-- source, 64 MiB per object (unchanged), 64 World keys (unchanged), 4 restarts.
--
-- Create-once (create table, create function without or replace): not part of the replay step in
-- db-rehearsal.yml. It changes no constraint another migration redefines.
begin;

create table public.source_deletion_inventory_scans (
  deletion_id text not null references public.source_deletion_tombstones(deletion_id) on delete cascade,
  -- Generation 0 is the first scan and has no row. 1..4 are restarts; 5 is the exhausted marker.
  generation integer not null check (generation between 1 and 5),
  restart_code text not null check (restart_code ~ '^[A-Z0-9_]{1,80}$'),
  restarted_at timestamptz not null default clock_timestamp(),
  not_before timestamptz not null,
  exhausted boolean not null,
  check ((generation = 5) = exhausted),
  primary key (deletion_id, generation)
);

create table public.source_deletion_inventory_batches (
  deletion_id text not null references public.source_deletion_tombstones(deletion_id) on delete cascade,
  generation integer not null check (generation between 0 and 4),
  batch_index integer not null check (batch_index between 0 and 19999),
  object_count integer not null check (object_count between 1 and 128),
  total_bytes bigint not null check (total_bytes >= 0),
  listing_sha256 text not null check (listing_sha256 ~ '^sha256:[a-f0-9]{64}$'),
  chain_sha256 text not null check (chain_sha256 ~ '^sha256:[a-f0-9]{64}$'),
  next_cursor jsonb not null check (pg_catalog.jsonb_typeof(next_cursor) = 'object'),
  recorded_at timestamptz not null default clock_timestamp(),
  primary key (deletion_id, generation, batch_index)
);

create table public.source_deletion_inventory_batch_objects (
  deletion_id text not null,
  generation integer not null,
  batch_index integer not null,
  object_key text not null check (length(object_key) between 1 and 1024),
  object_sha256 text not null check (object_sha256 ~ '^sha256:[a-f0-9]{64}$'),
  size_bytes bigint not null check (size_bytes between 0 and 67108864),
  primary key (deletion_id, generation, object_key),
  foreign key (deletion_id, generation, batch_index)
    references public.source_deletion_inventory_batches(deletion_id, generation, batch_index) on delete cascade
);

alter table public.source_deletion_inventory_scans enable row level security;
alter table public.source_deletion_inventory_batches enable row level security;
alter table public.source_deletion_inventory_batch_objects enable row level security;
revoke all on public.source_deletion_inventory_scans, public.source_deletion_inventory_batches,
  public.source_deletion_inventory_batch_objects
  from public, anon, authenticated, service_role;
grant select on public.source_deletion_inventory_scans, public.source_deletion_inventory_batches,
  public.source_deletion_inventory_batch_objects
  to service_role;

-- ---------------------------------------------------------------------------------------------
-- The candidate read: 20260930013000's body plus one exclusion, the exhausted marker. Create or
-- replace, so applying this file's function part twice changes nothing; the grants are those the
-- function already has (service_role only) and are restated below.
-- ---------------------------------------------------------------------------------------------

-- predecessor: public.source_deletion_inventory_candidate 20260930013000
-- predecessor-hash: public.source_deletion_inventory_candidate 61fc685e58a3313d7e8375043b5e9deda42210e13fad896a6d8cc47f1c2be948
create or replace function public.source_deletion_inventory_candidate()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_tombstone public.source_deletion_tombstones%rowtype;
  v_document_ids uuid[];
  v_document_keys text[];
begin
  for v_tombstone in
    select t.*
      from public.source_deletion_tombstones t
     where t.eligible_at <= pg_catalog.clock_timestamp()
       and public.source_legal_hold_state(t.workspace_key) = 'inactive'
       and not exists (
         select 1 from public.source_deletion_inventory_attestations a
          where a.deletion_id = t.deletion_id
       )
       -- A deletion whose scan was ended (the generation-5 marker: too large, out of scope, or five
       -- refused seals) is terminal: nothing the worker can do changes it, so it is not offered
       -- again. Without this it stayed first-in-rotation forever and every pass appended a failure row
       -- with no state change. The owner still sees needs_operator (source_deletion_inventory_state).
       and not exists (
         select 1 from public.source_deletion_inventory_scans x
          where x.deletion_id = t.deletion_id and x.exhausted
       )
     order by (select pg_catalog.max(f.recorded_at) from public.source_deletion_worker_failures f
                where f.deletion_id = t.deletion_id and f.stage = 'inventory') nulls first,
              t.requested_at, t.deletion_id
  loop
    v_document_ids := public.source_deletion_document_ids(v_tombstone.deletion_id);
    v_document_keys := array(select d::text from pg_catalog.unnest(v_document_ids) d);

    continue when exists (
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
    ) or public.source_deletion_publication_open(v_tombstone.workspace_key, v_document_ids);

    return pg_catalog.jsonb_build_object(
      'deletionId', v_tombstone.deletion_id,
      'workspaceKey', v_tombstone.workspace_key,
      'sourceId', v_tombstone.source_id,
      'documentIds', pg_catalog.to_jsonb(v_document_ids),
      'worldObjectKeys', pg_catalog.to_jsonb(array(
        select w.object_key from public.source_deletion_affected_worlds(v_tombstone.deletion_id) w
         order by w.object_key limit 65))
    );
  end loop;
  return null;
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- The gate every batch and the finalize pass through: the checks the current
-- attest_source_deletion_inventory (20260930013000) makes, in the same order (deletion lock,
-- tombstone, eligibility, legal-hold lock, hold, quiescence). The quiescence predicate is the same
-- four-part set, including source_deletion_publication_open, called from the one function that
-- defines it rather than copied. Returns the tombstone; raises the same codes.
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
  ) or public.source_deletion_publication_open(v_tombstone.workspace_key, v_document_ids) then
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
  v_generation integer;
  v_scan public.source_deletion_inventory_scans%rowtype;
  v_last public.source_deletion_inventory_batches%rowtype;
  v_batches integer;
  v_objects bigint;
  v_bytes numeric;
begin
  if p_deletion_id is null or p_deletion_id !~ '^sha256:[a-f0-9]{64}$' then
    raise exception 'SOURCE_DELETION_INVENTORY_INVALID';
  end if;
  select coalesce(pg_catalog.max(s.generation), 0) into v_generation
    from public.source_deletion_inventory_scans s
   where s.deletion_id = p_deletion_id;
  select * into v_scan from public.source_deletion_inventory_scans s
   where s.deletion_id = p_deletion_id and s.generation = v_generation;
  select pg_catalog.count(*), coalesce(pg_catalog.sum(b.object_count), 0), coalesce(pg_catalog.sum(b.total_bytes), 0)
    into v_batches, v_objects, v_bytes
    from public.source_deletion_inventory_batches b
   where b.deletion_id = p_deletion_id and b.generation = v_generation;
  select * into v_last
    from public.source_deletion_inventory_batches b
   where b.deletion_id = p_deletion_id and b.generation = v_generation
   order by b.batch_index desc
   limit 1;
  return pg_catalog.jsonb_build_object(
    'generation', v_generation,
    'notBefore', v_scan.not_before,
    'exhausted', coalesce(v_scan.exhausted, false),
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
  p_generation integer,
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
  v_scan public.source_deletion_inventory_scans%rowtype;
  v_generation integer;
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
     or p_generation is null or p_generation not between 0 and 4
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

  -- Only the current generation is written to. A worker that read the progress before a restart
  -- landed (or after the exhausted marker, generation 5) is refused, never merged.
  select coalesce(pg_catalog.max(s.generation), 0) into v_generation
    from public.source_deletion_inventory_scans s
   where s.deletion_id = p_deletion_id;
  if p_generation <> v_generation then raise exception 'SOURCE_DELETION_INVENTORY_GENERATION_STALE'; end if;
  select * into v_scan from public.source_deletion_inventory_scans s
   where s.deletion_id = p_deletion_id and s.generation = v_generation;
  if found and v_scan.not_before > pg_catalog.clock_timestamp() then
    raise exception 'SOURCE_DELETION_INVENTORY_RESCAN_BACKOFF';
  end if;

  -- A retry of a batch that is already durable replays, even after the seal: duplicate delivery
  -- must not look like a failure, and must never rewrite the batch.
  select * into v_existing from public.source_deletion_inventory_batches
   where deletion_id = p_deletion_id and generation = p_generation and batch_index = p_batch_index;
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
   where b.deletion_id = p_deletion_id and b.generation = p_generation;
  if p_batch_index <> v_batches then raise exception 'SOURCE_DELETION_INVENTORY_BATCH_OUT_OF_ORDER'; end if;
  if p_batch_index > 0 then
    select * into v_last from public.source_deletion_inventory_batches
     where deletion_id = p_deletion_id and generation = p_generation and batch_index = p_batch_index - 1;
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
  -- A key already held by an earlier batch of this generation is a listing that moved under the scan.
  if exists (
    select 1 from public.source_deletion_inventory_batch_objects o
     where o.deletion_id = p_deletion_id and o.generation = p_generation
       and o.object_key in (select e.value->>'key' from pg_catalog.jsonb_array_elements(p_objects) e)
  ) then
    raise exception 'SOURCE_DELETION_INVENTORY_DUPLICATE_KEY';
  end if;

  if v_total_objects + v_count > 20000 or v_total_bytes + v_batch_bytes > 17179869184 then
    raise exception 'SOURCE_DELETION_INVENTORY_TOTAL_LIMIT';
  end if;

  insert into public.source_deletion_inventory_batches
    (deletion_id, generation, batch_index, object_count, total_bytes, listing_sha256, chain_sha256, next_cursor)
  values
    (p_deletion_id, p_generation, p_batch_index, v_count, v_batch_bytes, p_listing_sha256, p_chain_sha256, p_next_cursor);
  insert into public.source_deletion_inventory_batch_objects
    (deletion_id, generation, batch_index, object_key, object_sha256, size_bytes)
  select p_deletion_id, p_generation, p_batch_index, e.value->>'key', e.value->>'sha256', (e.value->>'sizeBytes')::bigint
    from pg_catalog.jsonb_array_elements(p_objects) e;

  return pg_catalog.jsonb_build_object('status', 'recorded', 'batchIndex', p_batch_index,
    'objectCount', v_count);
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- Restart: the re-list disagreed, so the recorded generation can never be sealed.
-- ---------------------------------------------------------------------------------------------
--
-- Inserts the next generation (an earlier generation's rows stay where they are, as evidence of
-- what was seen) and a growing backoff: 10, 20, 30, 40 minutes. The fifth call inserts the
-- exhausted marker instead and answers 'exhausted': from then on nothing is recorded or sealed for
-- this deletion by the worker, and source_deletion_inventory_state says so. Idempotent: a worker
-- that read an older generation than the current one gets 'replayed' and the current numbers.
--
-- p_terminal is for a refusal that retrying can never fix (the source is over the object or byte
-- bound, one object is over 64 MiB, a key is outside the deletion's scope): the exhausted marker is
-- written at once instead of after four more scans, with the cause in restart_code, and the owner is
-- told it cannot be deleted automatically and why.

create function public.restart_source_deletion_inventory(
  p_deletion_id text,
  p_expected_generation integer,
  p_code text,
  p_terminal boolean default false
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_generation integer;
  v_scan public.source_deletion_inventory_scans%rowtype;
begin
  if p_deletion_id is null or p_deletion_id !~ '^sha256:[a-f0-9]{64}$'
     or p_expected_generation is null or p_expected_generation not between 0 and 5
     or p_code is null or p_code !~ '^[A-Z0-9_]{1,80}$'
     or p_terminal is null then
    raise exception 'SOURCE_DELETION_INVENTORY_INVALID';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_deletion_id, 0));
  perform 1 from public.source_deletion_tombstones t where t.deletion_id = p_deletion_id for share;
  if not found then raise exception 'SOURCE_DELETION_INVENTORY_TOMBSTONE_MISSING'; end if;
  if exists (select 1 from public.source_deletion_inventory_attestations a
              where a.deletion_id = p_deletion_id) then
    raise exception 'SOURCE_DELETION_INVENTORY_ALREADY_ATTESTED';
  end if;

  select coalesce(pg_catalog.max(s.generation), 0) into v_generation
    from public.source_deletion_inventory_scans s
   where s.deletion_id = p_deletion_id;
  if p_expected_generation > v_generation then raise exception 'SOURCE_DELETION_INVENTORY_INVALID'; end if;
  if p_expected_generation < v_generation or v_generation = 5 then
    select * into v_scan from public.source_deletion_inventory_scans s
     where s.deletion_id = p_deletion_id and s.generation = v_generation;
    return pg_catalog.jsonb_build_object('status',
      case when v_generation = 5 then 'exhausted' else 'replayed' end,
      'generation', v_generation, 'notBefore', v_scan.not_before);
  end if;

  if v_generation = 4 or p_terminal then
    insert into public.source_deletion_inventory_scans
      (deletion_id, generation, restart_code, not_before, exhausted)
    values (p_deletion_id, 5, p_code, pg_catalog.clock_timestamp(), true)
    returning * into v_scan;
    return pg_catalog.jsonb_build_object('status', 'exhausted', 'generation', 5,
      'notBefore', v_scan.not_before);
  end if;
  insert into public.source_deletion_inventory_scans
    (deletion_id, generation, restart_code, not_before, exhausted)
  values (p_deletion_id, v_generation + 1, p_code,
    pg_catalog.clock_timestamp() + (pg_catalog.make_interval(mins => 10 * (v_generation + 1))), false)
  returning * into v_scan;
  return pg_catalog.jsonb_build_object('status', 'restarted', 'generation', v_scan.generation,
    'notBefore', v_scan.not_before);
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- The seal.
-- ---------------------------------------------------------------------------------------------

create function public.finalize_source_deletion_inventory_batches(
  p_deletion_id text,
  p_generation integer,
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
  v_generation integer;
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
     or p_generation is null or p_generation not between 0 and 4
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

  select coalesce(pg_catalog.max(s.generation), 0) into v_generation
    from public.source_deletion_inventory_scans s
   where s.deletion_id = p_deletion_id;
  if p_generation <> v_generation then raise exception 'SOURCE_DELETION_INVENTORY_GENERATION_STALE'; end if;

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

  -- What the worker says it recorded must be exactly what is durable: contiguous batches from 0 in
  -- this generation, the stated counts, and the stated listing chain at the last batch.
  select pg_catalog.count(*), pg_catalog.max(b.batch_index), coalesce(pg_catalog.sum(b.object_count), 0)
    into v_batches, v_max_index, v_objects
    from public.source_deletion_inventory_batches b
   where b.deletion_id = p_deletion_id and b.generation = p_generation;
  select pg_catalog.count(*) into v_listed
    from public.source_deletion_inventory_batch_objects o
   where o.deletion_id = p_deletion_id and o.generation = p_generation;
  select b.chain_sha256 into v_last_chain
    from public.source_deletion_inventory_batches b
   where b.deletion_id = p_deletion_id and b.generation = p_generation and b.batch_index = v_max_index;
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
   where o.deletion_id = p_deletion_id and o.generation = p_generation;

  v_manifest_payload := pg_catalog.jsonb_build_object(
    'schemaVersion', 'tavonel.source_deletion_inventory.v2',
    'deletionId', v_tombstone.deletion_id,
    'workspaceKey', v_tombstone.workspace_key,
    'sourceId', v_tombstone.source_id,
    'generation', p_generation,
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
   where o.deletion_id = p_deletion_id and o.generation = p_generation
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

-- ---------------------------------------------------------------------------------------------
-- What the owner may be told while the inventory is not yet sealed. One new read, no change to
-- customer_source_deletion_status. Null when there is nothing to say (never started, or sealed:
-- the receipt then speaks) or the document has no tombstone in this workspace.
--   inventorying    batches are being recorded
--   rescanning      the listing changed under a scan and a new scan was started
--   needs_operator  too large to delete automatically (one object over 64 MiB, or over the 20,000
--                   object / 16 GiB bound), or the rescans were exhausted: the worker will not
--                   proceed and the owner is told to contact support rather than shown "scheduled"
-- ---------------------------------------------------------------------------------------------

create function public.source_deletion_inventory_state(p_workspace_key text, p_document_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_tombstone public.source_deletion_tombstones%rowtype;
  v_generation integer;
  v_scan public.source_deletion_inventory_scans%rowtype;
  v_batches integer;
  v_objects bigint;
  v_code text;
  v_state text;
begin
  -- The document set rule both tombstone kinds share (an upload names one document, a connector
  -- source its bound documents), so this answers for either.
  select * into v_tombstone from public.source_deletion_tombstones t
   where t.workspace_key = p_workspace_key
     and p_document_id = any(public.source_deletion_document_ids(t.deletion_id))
   order by t.requested_at desc
   limit 1;
  if not found then return null; end if;
  if exists (select 1 from public.source_deletion_inventory_attestations a
              where a.deletion_id = v_tombstone.deletion_id) then
    return null;
  end if;
  select coalesce(pg_catalog.max(s.generation), 0) into v_generation
    from public.source_deletion_inventory_scans s
   where s.deletion_id = v_tombstone.deletion_id;
  select * into v_scan from public.source_deletion_inventory_scans s
   where s.deletion_id = v_tombstone.deletion_id and s.generation = v_generation;
  select pg_catalog.count(*), coalesce(pg_catalog.sum(b.object_count), 0)
    into v_batches, v_objects
    from public.source_deletion_inventory_batches b
   where b.deletion_id = v_tombstone.deletion_id and b.generation = least(v_generation, 4);
  select f.code into v_code from public.source_deletion_worker_failures f
   where f.deletion_id = v_tombstone.deletion_id and f.stage = 'inventory'
   order by f.recorded_at desc, f.failure_id desc
   limit 1;
  -- The cause: the exhausted marker's own code when the scan was ended, else the last failure.
  v_code := case when coalesce(v_scan.exhausted, false) then v_scan.restart_code else v_code end;
  v_state := case
    when coalesce(v_scan.exhausted, false)
      or v_code in ('SOURCE_INVENTORY_OBJECT_TOO_LARGE', 'SOURCE_INVENTORY_OBJECT_LIMIT',
                    'SOURCE_INVENTORY_TOTAL_TOO_LARGE', 'SOURCE_INVENTORY_WORLD_LIMIT',
                    'SOURCE_INVENTORY_OBJECT_OUT_OF_SCOPE', 'SOURCE_INVENTORY_SCOPE_INVALID',
                    'SOURCE_INVENTORY_LIST_INVALID', 'SOURCE_INVENTORY_RESCAN_EXHAUSTED') then 'needs_operator'
    when v_generation > 0 then 'rescanning'
    when v_batches > 0 then 'inventorying'
    else null end;
  if v_state is null then return null; end if;
  -- Only a needs_operator state carries a reason: too_large is "too large to delete automatically".
  return pg_catalog.jsonb_build_object('state', v_state,
    'reason', case when v_state <> 'needs_operator' then null
      when v_code in ('SOURCE_INVENTORY_OBJECT_TOO_LARGE', 'SOURCE_INVENTORY_OBJECT_LIMIT',
                      'SOURCE_INVENTORY_TOTAL_TOO_LARGE') then 'too_large'
      when v_code in ('SOURCE_INVENTORY_CHANGED_DURING_SCAN', 'SOURCE_INVENTORY_LIST_CHANGED',
                      'SOURCE_INVENTORY_CURSOR_INVALID', 'SOURCE_INVENTORY_RESCAN_EXHAUSTED') then 'listing_changing'
      else 'other' end,
    'rescans', (select pg_catalog.count(*) from public.source_deletion_inventory_scans s
                 where s.deletion_id = v_tombstone.deletion_id and not s.exhausted),
    'batches', v_batches, 'objects', v_objects);
end;
$$;

revoke all on function public.source_deletion_inventory_candidate() from public, anon, authenticated;
grant execute on function public.source_deletion_inventory_candidate() to service_role;
revoke all on function public.source_deletion_inventory_batch_gate(text),
  public.source_deletion_inventory_progress(text),
  public.record_source_deletion_inventory_batch(text, integer, integer, jsonb, text, text, text, jsonb),
  public.restart_source_deletion_inventory(text, integer, text, boolean),
  public.finalize_source_deletion_inventory_batches(text, integer, integer, integer, text, jsonb),
  public.source_deletion_inventory_state(text, uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.source_deletion_inventory_progress(text),
  public.record_source_deletion_inventory_batch(text, integer, integer, jsonb, text, text, text, jsonb),
  public.restart_source_deletion_inventory(text, integer, text, boolean),
  public.finalize_source_deletion_inventory_batches(text, integer, integer, integer, text, jsonb),
  public.source_deletion_inventory_state(text, uuid)
  to service_role;

commit;
