-- WO-CN-17 (Catalog: entitlements and read-only mounts; design 8.3; threat T-15, T-16).
--
-- DRAFT. Not applied by its author; the lead dispatches the hosted DB rehearsal (supabase/tests/world_entitlements.sql is the proof, the
-- race harness nextjs/scripts/db/world-entitlement-race.mjs the other) and the reviewed production migration path. Nothing in the
-- application touches these objects until TAVONEL_CATALOG_MOUNTS_ENABLED is exactly "true", and that flag is off by default.
--
-- Numbering. 20261207010000 is above the repo head (20261206085000) and is the stamp the status board reserved for this work order.
-- The lead renumbers at train time if the order changes.
--
-- Two tables, one door each:
--
--   foundation_world_entitlements  what a workspace may read of a catalog listing: listing id (an opaque text contract frozen by the
--       lead from the catalog registry), the release it was given for, the licence id, source (free | purchase | grant), the order
--       reference when it was paid, the terms it was given under (updates pinned | follow, redistribution yes | no) and a state
--       (active | revoked | refunded | takedown). The terms are copied at grant time: a later change of the listing does not widen
--       or narrow what was bought. One ACTIVE entitlement per workspace and listing; one entitlement per (order, listing).
--   foundation_world_mounts        the pointer that makes an entitled release appear to the workspace's readers as a read-only
--       collection: mount id, the entitlement it stands on, a mounted collection ref derived from (workspace, entitlement). Read-only
--       is a column with a check, not a convention. The composite key (entitlement, workspace, listing, release) makes a mount in
--       another workspace than its entitlement's, or for another listing, not representable.
--
-- Invariant the race harness proves: every mount row stands on an ACTIVE entitlement of the same workspace. Revocation (refund,
-- chargeback, takedown, revoke) flips the entitlement and deletes its mounts in ONE transaction; a mount and a revoke serialise on the
-- entitlement row (the mount takes it `for share`, the revoke `for update`), so whichever commits first decides and neither order leaves
-- a mount on a revoked entitlement. The read re-derives the answer from the entitlement row at the instant of the call and never from
-- a cache: revocation does not wait for anything.
--
-- Functions (all new, security definer, search_path empty, executable by service_role only; no table privilege for any API role):
--   grant_foundation_world_entitlement   idempotent by (order, listing) or, with no order, by the active row of (workspace, listing)
--   revoke_foundation_world_entitlement  by entitlement id or by order reference; state revoked | refunded | takedown; deletes mounts
--   takedown_foundation_world_listing    every active entitlement of a listing, in every workspace, flips to takedown and loses its mounts
--   mount_foundation_world / unmount_foundation_world
--   read_foundation_world_mount          the single reader check: none | active (with terms and ids) | ended
--   list_foundation_world_entitlements / list_foundation_world_mounts
--
-- Expand-only: nothing existing is touched or widened and no function is redefined. Every create is guarded or create-or-replace, so
-- the CI second pass replays it harmlessly (the policies are created inside a guard for the same reason).
-- The founder test reset is extended by 20261207010100_founder_test_reset_world_mounts.sql (its own file: it replaces three bodies).
-- Rollback: supabase/drafts/rollback-20261207010000-world-entitlements.sql (refuses while any entitlement or mount row exists).
begin;

create table if not exists public.foundation_world_entitlements (
  entitlement_id uuid primary key default gen_random_uuid(),
  workspace_key text not null references public.foundation_workspaces(workspace_key) on delete restrict
    check (workspace_key ~ '^pilot-[A-Za-z0-9]{1,16}$'),
  listing_id text not null check (listing_id ~ '^[a-z0-9][a-z0-9._-]{2,63}$'),
  release_id text not null check (release_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{2,127}$'),
  licence_id text not null check (licence_id ~ '^[A-Za-z0-9][A-Za-z0-9._+-]{1,63}$'),
  source text not null check (source in ('free', 'purchase', 'grant')),
  order_ref text check (order_ref is null or order_ref ~ '^[A-Za-z0-9._:-]{3,128}$'),
  updates text not null check (updates in ('pinned', 'follow')),
  redistribution boolean not null,
  state text not null default 'active' check (state in ('active', 'revoked', 'refunded', 'takedown')),
  started_at timestamptz not null default pg_catalog.clock_timestamp(),
  ends_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz not null default pg_catalog.clock_timestamp(),
  check ((state = 'active') = (revoked_at is null)),
  check (ends_at is null or ends_at > started_at),
  check (source <> 'purchase' or order_ref is not null),
  unique (entitlement_id, workspace_key, listing_id, release_id)
);
create unique index if not exists foundation_world_entitlements_active_idx
  on public.foundation_world_entitlements (workspace_key, listing_id) where state = 'active';
create unique index if not exists foundation_world_entitlements_order_idx
  on public.foundation_world_entitlements (order_ref, listing_id) where order_ref is not null;
create index if not exists foundation_world_entitlements_workspace_idx
  on public.foundation_world_entitlements (workspace_key, created_at desc);

create table if not exists public.foundation_world_mounts (
  mount_id uuid primary key default gen_random_uuid(),
  workspace_key text not null,
  entitlement_id uuid not null,
  listing_id text not null,
  release_id text not null,
  mounted_collection_ref text not null check (mounted_collection_ref ~ '^collection-[a-f0-9]{32}$'),
  read_only boolean not null default true check (read_only),
  created_at timestamptz not null default pg_catalog.clock_timestamp(),
  unique (entitlement_id),
  unique (workspace_key, mounted_collection_ref),
  foreign key (entitlement_id, workspace_key, listing_id, release_id)
    references public.foundation_world_entitlements (entitlement_id, workspace_key, listing_id, release_id) on delete restrict
);
create index if not exists foundation_world_mounts_workspace_idx on public.foundation_world_mounts (workspace_key, created_at desc);

do $$
declare
  v_table text;
begin
  foreach v_table in array array['foundation_world_entitlements', 'foundation_world_mounts'] loop
    execute 'alter table public.' || v_table || ' enable row level security';
    execute 'revoke all on public.' || v_table || ' from public, anon, authenticated, service_role';
    if not exists (select 1 from pg_catalog.pg_policies where schemaname = 'public' and tablename = v_table and policyname = v_table || '_no_client_access') then
      execute 'create policy ' || v_table || '_no_client_access on public.' || v_table
        || ' as restrictive for all to anon, authenticated using (false) with check (false)';
    end if;
  end loop;
end $$;

-- ------------------------------------------------------------------------------------------------------------------------------
-- One entitlement. Idempotent: the same (order, listing) answers with the row that exists (and never brings a refunded or revoked
-- one back to life); with no order the active row of (workspace, listing) is the answer when both are free, anything else that
-- already holds the listing is refused. A concurrent pair serialises on an advisory lock named by (workspace, listing), so the loser
-- sees the winner's row instead of a unique-violation.
create or replace function public.grant_foundation_world_entitlement(
  p_workspace_key text, p_listing_id text, p_release_id text, p_licence_id text, p_source text, p_order_ref text,
  p_updates text, p_redistribution boolean, p_ends_at timestamptz
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.foundation_world_entitlements%rowtype;
begin
  if p_workspace_key is null or p_workspace_key !~ '^pilot-[A-Za-z0-9]{1,16}$'
     or p_listing_id is null or p_listing_id !~ '^[a-z0-9][a-z0-9._-]{2,63}$'
     or p_release_id is null or p_release_id !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{2,127}$'
     or p_licence_id is null or p_licence_id !~ '^[A-Za-z0-9][A-Za-z0-9._+-]{1,63}$'
     or p_source is null or p_source not in ('free', 'purchase', 'grant')
     or (p_order_ref is not null and p_order_ref !~ '^[A-Za-z0-9._:-]{3,128}$')
     or (p_source = 'purchase' and p_order_ref is null)
     or p_updates is null or p_updates not in ('pinned', 'follow')
     or p_redistribution is null
     or (p_ends_at is not null and p_ends_at <= pg_catalog.clock_timestamp()) then
    raise exception 'world_entitlement_request_invalid' using errcode = '22023';
  end if;
  if not exists (select 1 from public.foundation_workspaces where workspace_key = p_workspace_key) then
    raise exception 'world_entitlement_workspace_unknown' using errcode = '22023';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('world-entitlement:' || p_workspace_key || ':' || p_listing_id, 0));

  -- An entitlement whose ends_at has passed is ended here, in this transaction (flip to revoked, mounts removed: the two steps a revoke
  -- makes), so the listing can be held again instead of answering already_active for ever. Nothing else changes state on expiry.
  with lapsed as (
    update public.foundation_world_entitlements set state = 'revoked', revoked_at = pg_catalog.clock_timestamp()
      where workspace_key = p_workspace_key and listing_id = p_listing_id and state = 'active'
        and ends_at is not null and ends_at <= pg_catalog.clock_timestamp()
      returning entitlement_id
  )
  delete from public.foundation_world_mounts m using lapsed where m.entitlement_id = lapsed.entitlement_id;

  if p_order_ref is not null then
    select * into v_row from public.foundation_world_entitlements where order_ref = p_order_ref and listing_id = p_listing_id;
    if found then
      if v_row.workspace_key <> p_workspace_key or v_row.release_id <> p_release_id then
        raise exception 'world_entitlement_order_conflict' using errcode = '23505';
      end if;
      return pg_catalog.jsonb_build_object('entitlementId', v_row.entitlement_id, 'state', v_row.state, 'created', false);
    end if;
  else
    select * into v_row from public.foundation_world_entitlements
      where workspace_key = p_workspace_key and listing_id = p_listing_id and state = 'active';
    if found then
      if v_row.source = 'free' and p_source = 'free' and v_row.release_id = p_release_id then
        return pg_catalog.jsonb_build_object('entitlementId', v_row.entitlement_id, 'state', v_row.state, 'created', false);
      end if;
      raise exception 'world_entitlement_already_active' using errcode = '23505';
    end if;
  end if;

  if exists (select 1 from public.foundation_world_entitlements where workspace_key = p_workspace_key and listing_id = p_listing_id and state = 'active') then
    raise exception 'world_entitlement_already_active' using errcode = '23505';
  end if;

  insert into public.foundation_world_entitlements (workspace_key, listing_id, release_id, licence_id, source, order_ref, updates, redistribution, ends_at)
  values (p_workspace_key, p_listing_id, p_release_id, p_licence_id, p_source, p_order_ref, p_updates, p_redistribution, p_ends_at)
  returning * into v_row;
  return pg_catalog.jsonb_build_object('entitlementId', v_row.entitlement_id, 'state', v_row.state, 'created', true);
end;
$$;

-- Revocation. The entitlement flips and its mounts go in this one transaction: when it commits, no reader can find the World. Selected
-- by entitlement id or by order reference (a refund webhook knows the order, not our id); exactly one selector. An entitlement that is
-- already not active is left as it is (the first reason stays) and the call answers replayed.
create or replace function public.revoke_foundation_world_entitlement(
  p_workspace_key text, p_entitlement_id uuid, p_order_ref text, p_state text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.foundation_world_entitlements%rowtype;
  v_ids uuid[] := '{}'::uuid[];
  v_changed integer := 0;
  v_mounts integer := 0;
  v_deleted integer;
  v_id uuid;
begin
  if p_workspace_key is null or p_workspace_key !~ '^pilot-[A-Za-z0-9]{1,16}$'
     or p_state is null or p_state not in ('revoked', 'refunded', 'takedown')
     or (p_entitlement_id is null) = (p_order_ref is null)
     or (p_order_ref is not null and p_order_ref !~ '^[A-Za-z0-9._:-]{3,128}$') then
    raise exception 'world_entitlement_request_invalid' using errcode = '22023';
  end if;

  if p_entitlement_id is not null then
    v_ids := array[p_entitlement_id];
  else
    select coalesce(pg_catalog.array_agg(entitlement_id order by entitlement_id), '{}'::uuid[]) into v_ids
      from public.foundation_world_entitlements where workspace_key = p_workspace_key and order_ref = p_order_ref;
  end if;
  if pg_catalog.cardinality(v_ids) = 0 then
    raise exception 'world_entitlement_not_found' using errcode = 'P0002';
  end if;

  foreach v_id in array v_ids loop
    select * into v_row from public.foundation_world_entitlements where entitlement_id = v_id and workspace_key = p_workspace_key for update;
    if not found then
      raise exception 'world_entitlement_not_found' using errcode = 'P0002';
    end if;
    if v_row.state = 'active' then
      update public.foundation_world_entitlements set state = p_state, revoked_at = pg_catalog.clock_timestamp() where entitlement_id = v_id;
      v_changed := v_changed + 1;
    end if;
    -- A mount of a non-active entitlement is never left behind, even by a retry after an earlier partial state.
    delete from public.foundation_world_mounts where entitlement_id = v_id and workspace_key = p_workspace_key;
    get diagnostics v_deleted = row_count;
    v_mounts := v_mounts + v_deleted;
  end loop;
  return pg_catalog.jsonb_build_object('revoked', v_changed, 'mountsRemoved', v_mounts, 'replayed', v_changed = 0);
end;
$$;

-- A takedown names a listing, not a workspace: every active entitlement of it, in every workspace, flips and loses its mounts in one
-- transaction (rows locked in id order, the order the per-order revoke uses, so the two cannot deadlock). Nothing is deleted but the
-- mounts; the entitlement rows stay as the record of what was held and why it ended.
create or replace function public.takedown_foundation_world_listing(p_listing_id text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id uuid;
  v_changed integer := 0;
  v_mounts integer := 0;
  v_deleted integer;
  v_state text;
begin
  if p_listing_id is null or p_listing_id !~ '^[a-z0-9][a-z0-9._-]{2,63}$' then
    raise exception 'world_entitlement_request_invalid' using errcode = '22023';
  end if;
  for v_id in select entitlement_id from public.foundation_world_entitlements where listing_id = p_listing_id order by entitlement_id loop
    select state into v_state from public.foundation_world_entitlements where entitlement_id = v_id for update;
    if v_state = 'active' then
      update public.foundation_world_entitlements set state = 'takedown', revoked_at = pg_catalog.clock_timestamp() where entitlement_id = v_id;
      v_changed := v_changed + 1;
    end if;
    delete from public.foundation_world_mounts where entitlement_id = v_id;
    get diagnostics v_deleted = row_count;
    v_mounts := v_mounts + v_deleted;
  end loop;
  return pg_catalog.jsonb_build_object('revoked', v_changed, 'mountsRemoved', v_mounts, 'replayed', v_changed = 0);
end;
$$;

-- A mount. Another workspace's entitlement and a missing one are the same answer (world_mount_not_found), so a caller learns nothing
-- about ids that are not its own. The entitlement row is taken `for share`: a revoke waits for the mount to commit and then removes
-- it, a mount that waits for a revoke sees the revoked row and refuses.
create or replace function public.mount_foundation_world(p_workspace_key text, p_entitlement_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ent public.foundation_world_entitlements%rowtype;
  v_mount public.foundation_world_mounts%rowtype;
  v_ref text;
begin
  if p_workspace_key is null or p_workspace_key !~ '^pilot-[A-Za-z0-9]{1,16}$' or p_entitlement_id is null then
    raise exception 'world_mount_request_invalid' using errcode = '22023';
  end if;
  select * into v_ent from public.foundation_world_entitlements where entitlement_id = p_entitlement_id and workspace_key = p_workspace_key for share;
  if not found then
    raise exception 'world_mount_not_found' using errcode = 'P0002';
  end if;
  if v_ent.state <> 'active' or (v_ent.ends_at is not null and v_ent.ends_at <= pg_catalog.clock_timestamp()) then
    raise exception 'world_entitlement_inactive' using errcode = '42501';
  end if;
  v_ref := 'collection-' || pg_catalog.substr(pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(
    'tavonel.world-mount.v1:' || p_workspace_key || ':' || p_entitlement_id::text, 'UTF8')), 'hex'), 1, 32);
  insert into public.foundation_world_mounts (workspace_key, entitlement_id, listing_id, release_id, mounted_collection_ref)
  values (p_workspace_key, v_ent.entitlement_id, v_ent.listing_id, v_ent.release_id, v_ref)
  on conflict (entitlement_id) do nothing
  returning * into v_mount;
  if found then
    return pg_catalog.jsonb_build_object('mountId', v_mount.mount_id, 'mountedCollectionRef', v_mount.mounted_collection_ref,
      'listingId', v_mount.listing_id, 'releaseId', v_mount.release_id, 'replayed', false);
  end if;
  select * into v_mount from public.foundation_world_mounts where entitlement_id = p_entitlement_id and workspace_key = p_workspace_key;
  return pg_catalog.jsonb_build_object('mountId', v_mount.mount_id, 'mountedCollectionRef', v_mount.mounted_collection_ref,
    'listingId', v_mount.listing_id, 'releaseId', v_mount.release_id, 'replayed', true);
end;
$$;

create or replace function public.unmount_foundation_world(p_workspace_key text, p_mount_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_deleted integer;
begin
  if p_workspace_key is null or p_workspace_key !~ '^pilot-[A-Za-z0-9]{1,16}$' or p_mount_id is null then
    raise exception 'world_mount_request_invalid' using errcode = '22023';
  end if;
  delete from public.foundation_world_mounts where mount_id = p_mount_id and workspace_key = p_workspace_key;
  get diagnostics v_deleted = row_count;
  return pg_catalog.jsonb_build_object('removed', v_deleted, 'replayed', v_deleted = 0);
end;
$$;

-- The single reader check, answered at the instant of the call from the entitlement row itself:
--   none    the ref is not a mount of this workspace (never mounted, unmounted, or revoked: a revoke deletes the mount);
--   active  the entitlement is active and has not ended: the ids, licence and terms the reader needs;
--   ended   the mount row stands but its entitlement has run out (ends_at): the reader refuses, it does not treat the ref as its own.
create or replace function public.read_foundation_world_mount(p_workspace_key text, p_mounted_collection_ref text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row record;
begin
  if p_workspace_key is null or p_workspace_key !~ '^pilot-[A-Za-z0-9]{1,16}$'
     or p_mounted_collection_ref is null or p_mounted_collection_ref !~ '^collection-[a-f0-9]{32}$' then
    raise exception 'world_mount_request_invalid' using errcode = '22023';
  end if;
  select m.mount_id, m.listing_id, m.release_id, e.licence_id, e.updates, e.redistribution, e.state, e.ends_at
    into v_row
    from public.foundation_world_mounts m
    join public.foundation_world_entitlements e
      on e.entitlement_id = m.entitlement_id and e.workspace_key = m.workspace_key
    where m.workspace_key = p_workspace_key and m.mounted_collection_ref = p_mounted_collection_ref;
  if not found then
    return pg_catalog.jsonb_build_object('state', 'none');
  end if;
  if v_row.state <> 'active' or (v_row.ends_at is not null and v_row.ends_at <= pg_catalog.clock_timestamp()) then
    return pg_catalog.jsonb_build_object('state', 'ended');
  end if;
  return pg_catalog.jsonb_build_object(
    'state', 'active', 'mountId', v_row.mount_id, 'listingId', v_row.listing_id, 'releaseId', v_row.release_id,
    'licenceId', v_row.licence_id, 'updates', v_row.updates, 'redistribution', v_row.redistribution
  );
end;
$$;

create or replace function public.list_foundation_world_entitlements(p_workspace_key text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_workspace_key is null or p_workspace_key !~ '^pilot-[A-Za-z0-9]{1,16}$' then
    raise exception 'world_entitlement_request_invalid' using errcode = '22023';
  end if;
  return coalesce((select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
      'entitlementId', x.entitlement_id, 'listingId', x.listing_id, 'releaseId', x.release_id, 'licenceId', x.licence_id,
      'source', x.source, 'state', x.state, 'updates', x.updates, 'redistribution', x.redistribution,
      'startedAt', x.started_at, 'endsAt', x.ends_at, 'mounted', exists (
        select 1 from public.foundation_world_mounts m where m.entitlement_id = x.entitlement_id)
    ) order by x.created_at desc, x.entitlement_id)
    from (select * from public.foundation_world_entitlements where workspace_key = p_workspace_key order by created_at desc, entitlement_id limit 200) x),
    '[]'::jsonb);
end;
$$;

create or replace function public.list_foundation_world_mounts(p_workspace_key text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_workspace_key is null or p_workspace_key !~ '^pilot-[A-Za-z0-9]{1,16}$' then
    raise exception 'world_mount_request_invalid' using errcode = '22023';
  end if;
  return coalesce((select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
      'mountId', x.mount_id, 'mountedCollectionRef', x.mounted_collection_ref, 'listingId', x.listing_id, 'releaseId', x.release_id,
      'licenceId', x.licence_id, 'redistribution', x.redistribution
    ) order by x.created_at desc, x.mount_id)
    from (
      select m.*, e.licence_id, e.redistribution
        from public.foundation_world_mounts m
        join public.foundation_world_entitlements e on e.entitlement_id = m.entitlement_id and e.workspace_key = m.workspace_key
        where m.workspace_key = p_workspace_key and e.state = 'active' and (e.ends_at is null or e.ends_at > pg_catalog.clock_timestamp())
        order by m.created_at desc, m.mount_id limit 200
    ) x), '[]'::jsonb);
end;
$$;

revoke all on function public.grant_foundation_world_entitlement(text, text, text, text, text, text, text, boolean, timestamptz) from public, anon, authenticated;
revoke all on function public.revoke_foundation_world_entitlement(text, uuid, text, text) from public, anon, authenticated;
revoke all on function public.takedown_foundation_world_listing(text) from public, anon, authenticated;
grant execute on function public.takedown_foundation_world_listing(text) to service_role;
revoke all on function public.mount_foundation_world(text, uuid) from public, anon, authenticated;
revoke all on function public.unmount_foundation_world(text, uuid) from public, anon, authenticated;
revoke all on function public.read_foundation_world_mount(text, text) from public, anon, authenticated;
revoke all on function public.list_foundation_world_entitlements(text) from public, anon, authenticated;
revoke all on function public.list_foundation_world_mounts(text) from public, anon, authenticated;
grant execute on function public.grant_foundation_world_entitlement(text, text, text, text, text, text, text, boolean, timestamptz) to service_role;
grant execute on function public.revoke_foundation_world_entitlement(text, uuid, text, text) to service_role;
grant execute on function public.mount_foundation_world(text, uuid) to service_role;
grant execute on function public.unmount_foundation_world(text, uuid) to service_role;
grant execute on function public.read_foundation_world_mount(text, text) to service_role;
grant execute on function public.list_foundation_world_entitlements(text) to service_role;
grant execute on function public.list_foundation_world_mounts(text) to service_role;

commit;
