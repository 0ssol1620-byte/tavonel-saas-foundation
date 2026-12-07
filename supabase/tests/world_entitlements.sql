-- WO-CN-17 (migration 20261207010000): catalog entitlements and read-only mounts.
--
-- What it proves: both tables exist with row level security on and no privilege for any API role (the eight functions are the only
-- door, security definer, search_path set, executable by service_role alone); a mount can only be written read-only and only on an
-- entitlement of its own workspace; a grant is idempotent by order and by (workspace, listing), refuses malformed input with named
-- errors, and a replay after a refund never brings the entitlement back; a mount of another workspace's entitlement or of one that
-- does not exist is the same non-revealing answer; the single reader check says none | active | ended at the instant of the call and
-- tells another workspace nothing; a revoke (by id, by order, or a listing takedown) flips the entitlement and removes its mounts in
-- the same transaction, so after it no mount stands on a non-active entitlement; a listing takedown reaches every workspace.
--
-- Not provable here: two sessions racing grant, mount and revoke (nextjs/scripts/db/world-entitlement-race.mjs does, 1,000 iterations
-- against a local cluster and on the hosted rehearsal), and the application's gate over the routes (lib/world-entitlements*.test.ts).
-- Rolled back; it writes no token.
begin;
select plan(63);

insert into auth.users (
  instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at
) values
  ('00000000-0000-0000-0000-000000000000', 'd7d7d7d7-0000-4000-8000-0000000000d7', 'authenticated', 'authenticated',
   'world-entitlements-a@example.invalid', '$2a$10$fixture', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now()),
  ('00000000-0000-0000-0000-000000000000', 'd8d8d8d8-0000-4000-8000-0000000000d8', 'authenticated', 'authenticated',
   'world-entitlements-b@example.invalid', '$2a$10$fixture', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now());
set local role authenticated;
set constraints all immediate;
reset role;

create function pg_temp.ws1() returns text language sql as $$
  select workspace_key from public.foundation_workspace_members where user_id = 'd7d7d7d7-0000-4000-8000-0000000000d7'::uuid and state = 'active' limit 1;
$$;
create function pg_temp.ws2() returns text language sql as $$
  select workspace_key from public.foundation_workspace_members where user_id = 'd8d8d8d8-0000-4000-8000-0000000000d8'::uuid and state = 'active' limit 1;
$$;
-- A grant as the application gives it: free by default; a purchase carries an order.
create function pg_temp.give(
  p_ws text, p_listing text, p_source text default 'free', p_order text default null, p_release text default 'release-2026-12',
  p_redistribution boolean default false, p_ends timestamptz default null
) returns jsonb language sql as $$
  select public.grant_foundation_world_entitlement(p_ws, p_listing, p_release, 'CC0-1.0', p_source, p_order, 'pinned', p_redistribution, p_ends);
$$;
create function pg_temp.eid(p_ws text, p_listing text) returns uuid language sql as $$
  select entitlement_id from public.foundation_world_entitlements where workspace_key = p_ws and listing_id = p_listing order by created_at desc limit 1;
$$;
create function pg_temp.ref(p_ws text, p_listing text) returns text language sql as $$
  select mounted_collection_ref from public.foundation_world_mounts where workspace_key = p_ws and listing_id = p_listing;
$$;
create function pg_temp.mounts(p_ws text) returns bigint language sql as $$ select count(*) from public.foundation_world_mounts where workspace_key = p_ws; $$;
create function pg_temp.mid(p_ws text, p_listing text) returns uuid language sql as $$
  select mount_id from public.foundation_world_mounts where workspace_key = p_ws and listing_id = p_listing;
$$;
create function pg_temp.lapse(p_ws text, p_listing text) returns void language sql as $$
  update public.foundation_world_entitlements set started_at = now() - interval '2 hours', ends_at = clock_timestamp() - interval '1 second'
    where workspace_key = p_ws and listing_id = p_listing and state = 'active';
$$;

-- 1-9: shape and the client boundary.
select has_table('public', 'foundation_world_entitlements', 'the entitlements table exists');
select has_table('public', 'foundation_world_mounts', 'the mounts table exists');
select ok((select relrowsecurity from pg_class where oid = 'public.foundation_world_entitlements'::regclass), 'row level security is on for entitlements');
select ok((select relrowsecurity from pg_class where oid = 'public.foundation_world_mounts'::regclass), 'row level security is on for mounts');
select ok(not (select bool_or(has_table_privilege('service_role', 'public.foundation_world_entitlements', p)) from unnest(array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) p), 'service_role holds nothing on the entitlements table (RPC only)');
select ok(not (select bool_or(has_table_privilege('authenticated', 'public.foundation_world_mounts', p)) from unnest(array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) p), 'authenticated holds nothing on the mounts table');
select is(
  (select string_agg(p.proname, ',' order by p.proname) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname in ('grant_foundation_world_entitlement', 'revoke_foundation_world_entitlement', 'takedown_foundation_world_listing',
      'mount_foundation_world', 'unmount_foundation_world', 'read_foundation_world_mount', 'list_foundation_world_entitlements', 'list_foundation_world_mounts')
      and has_function_privilege('service_role', p.oid, 'EXECUTE') and not has_function_privilege('authenticated', p.oid, 'EXECUTE')
      and not has_function_privilege('anon', p.oid, 'EXECUTE')),
  'grant_foundation_world_entitlement,list_foundation_world_entitlements,list_foundation_world_mounts,mount_foundation_world,read_foundation_world_mount,revoke_foundation_world_entitlement,takedown_foundation_world_listing,unmount_foundation_world',
  'all eight functions run for service_role and for no browser role');
select is(
  (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname in ('grant_foundation_world_entitlement', 'revoke_foundation_world_entitlement', 'takedown_foundation_world_listing',
      'mount_foundation_world', 'unmount_foundation_world', 'read_foundation_world_mount', 'list_foundation_world_entitlements', 'list_foundation_world_mounts')
      and p.prosecdef and array_to_string(p.proconfig, ',') like '%search_path%'),
  8::bigint, 'all eight are security definer with search_path set');
select ok(
  (select pg_get_constraintdef(oid) from pg_constraint where conrelid = 'public.foundation_world_mounts'::regclass and contype = 'c'
     and pg_get_constraintdef(oid) like '%read_only%' limit 1) is not null,
  'a mount is read-only by a check on the table, not by convention');

-- 10-20: a grant, its replays and what it is refused for.
select is((pg_temp.give(pg_temp.ws1(), 'nist-800-53') ->> 'created')::boolean, true, 'a free entitlement is granted');
select is(pg_temp.give(pg_temp.ws1(), 'nist-800-53') ->> 'entitlementId', pg_temp.eid(pg_temp.ws1(), 'nist-800-53')::text, 'the same free grant again answers with the same entitlement');
select throws_ok($$select pg_temp.give(pg_temp.ws1(), 'nist-800-53', 'purchase', 'order-0001')$$, '23505', 'world_entitlement_already_active', 'a paid grant over an active entitlement of the listing is refused');
select is((pg_temp.give(pg_temp.ws1(), 'paid-pack', 'purchase', 'order-0002', p_redistribution => true) ->> 'created')::boolean, true, 'a purchase with an order is granted');
select is(pg_temp.give(pg_temp.ws1(), 'paid-pack', 'purchase', 'order-0002', p_redistribution => true) ->> 'entitlementId', pg_temp.eid(pg_temp.ws1(), 'paid-pack')::text, 'the same order again answers with the same entitlement (a webhook replay)');
select throws_ok($$select pg_temp.give(pg_temp.ws2(), 'paid-pack', 'purchase', 'order-0002')$$, '23505', 'world_entitlement_order_conflict', 'an order already bound to another workspace is refused');
select throws_ok($$select pg_temp.give(pg_temp.ws1(), 'other-pack', 'purchase', null)$$, '22023', 'world_entitlement_request_invalid', 'a purchase without an order is refused');
select throws_ok($$select pg_temp.give(pg_temp.ws1(), 'Bad Listing!')$$, '22023', 'world_entitlement_request_invalid', 'a malformed listing id is refused');
select throws_ok($$select pg_temp.give('pilot-nosuchws', 'nist-800-53')$$, '22023', 'world_entitlement_workspace_unknown', 'a workspace that does not exist is refused');
select throws_ok($$select pg_temp.give(pg_temp.ws1(), 'other-pack', 'free', null, p_ends => now() - interval '1 minute')$$, '22023', 'world_entitlement_request_invalid', 'an end in the past is refused');
select throws_ok($$select pg_temp.give(pg_temp.ws1(), 'other-pack', 'gift')$$, '22023', 'world_entitlement_request_invalid', 'a source outside the closed set is refused');

-- 21-31: mounting, and the single reader check.
select lives_ok($$select public.mount_foundation_world(pg_temp.ws1(), pg_temp.eid(pg_temp.ws1(), 'nist-800-53'))$$, 'an active entitlement is mounted');
select is(pg_temp.ref(pg_temp.ws1(), 'nist-800-53'),
  'collection-' || substr(encode(sha256(convert_to('tavonel.world-mount.v1:' || pg_temp.ws1() || ':' || pg_temp.eid(pg_temp.ws1(), 'nist-800-53')::text, 'UTF8')), 'hex'), 1, 32),
  'the mounted collection ref is derived from the workspace and the entitlement');
select is((public.mount_foundation_world(pg_temp.ws1(), pg_temp.eid(pg_temp.ws1(), 'nist-800-53')) ->> 'replayed')::boolean, true, 'mounting again answers replayed');
select throws_ok($$select public.mount_foundation_world(pg_temp.ws2(), pg_temp.eid(pg_temp.ws1(), 'nist-800-53'))$$, 'P0002', 'world_mount_not_found', 'another workspace cannot mount this entitlement');
select throws_ok($$select public.mount_foundation_world(pg_temp.ws1(), gen_random_uuid())$$, 'P0002', 'world_mount_not_found', 'an entitlement that does not exist gives the same answer');
select is(public.read_foundation_world_mount(pg_temp.ws1(), pg_temp.ref(pg_temp.ws1(), 'nist-800-53')) ->> 'state', 'active', 'the reader check says active for an active mount');
select is(public.read_foundation_world_mount(pg_temp.ws1(), pg_temp.ref(pg_temp.ws1(), 'nist-800-53')) ->> 'redistribution', 'false', 'and carries the terms it was given under: no redistribution');
select is(public.read_foundation_world_mount(pg_temp.ws2(), pg_temp.ref(pg_temp.ws1(), 'nist-800-53')) ->> 'state', 'none', 'another workspace asking about the ref learns nothing');
select is(public.read_foundation_world_mount(pg_temp.ws1(), 'collection-' || repeat('0', 32)) ->> 'state', 'none', 'a ref that was never mounted reads as none');
select throws_ok($$select public.read_foundation_world_mount(pg_temp.ws1(), 'collection-short')$$, '22023', 'world_mount_request_invalid', 'a malformed ref is refused');
-- The other workspace holds a mounted entitlement of its own before the lists are read, so a list that forgot its workspace filter
-- (or an unmount that forgot it) shows up as rows that are not the caller's.
select pg_temp.give(pg_temp.ws2(), 'ws2-pack');
select public.mount_foundation_world(pg_temp.ws2(), pg_temp.eid(pg_temp.ws2(), 'ws2-pack'));
select is(jsonb_array_length(public.list_foundation_world_mounts(pg_temp.ws1())) || '/' || jsonb_array_length(public.list_foundation_world_entitlements(pg_temp.ws1())), '1/2', 'the lists show one mount and two entitlements');
select is(jsonb_array_length(public.list_foundation_world_mounts(pg_temp.ws2())) || '/' || jsonb_array_length(public.list_foundation_world_entitlements(pg_temp.ws2())), '1/1', 'another workspace''s lists show only its own mount and entitlement');
select is(public.unmount_foundation_world(pg_temp.ws2(), pg_temp.mid(pg_temp.ws1(), 'nist-800-53')) ->> 'removed', '0', 'another workspace cannot unmount this mount');
select is(pg_temp.mounts(pg_temp.ws1()), 1::bigint, 'and the mount still stands');
select is(public.unmount_foundation_world(pg_temp.ws2(), pg_temp.mid(pg_temp.ws2(), 'ws2-pack')) ->> 'removed', '1', 'a workspace unmounts its own mount');

-- 32-35: an entitlement that has run out stops reading without anyone revoking it.
select lives_ok($$select public.mount_foundation_world(pg_temp.ws1(), pg_temp.eid(pg_temp.ws1(), 'paid-pack'))$$, 'the paid entitlement is mounted too');
update public.foundation_world_entitlements set started_at = now() - interval '2 hours', ends_at = clock_timestamp() - interval '1 second'
  where entitlement_id = pg_temp.eid(pg_temp.ws1(), 'paid-pack');
select is(public.read_foundation_world_mount(pg_temp.ws1(), pg_temp.ref(pg_temp.ws1(), 'paid-pack')) ->> 'state', 'ended', 'a mount whose entitlement has ended reads as ended');
select is(jsonb_array_length(public.list_foundation_world_mounts(pg_temp.ws1())), 1, 'and drops out of the mount list');
select throws_ok($$select public.mount_foundation_world(pg_temp.ws1(), pg_temp.eid(pg_temp.ws1(), 'paid-pack'))$$, '42501', 'world_entitlement_inactive', 'an ended entitlement is not mounted again');

-- A revoke by order reference names the revoking workspace's own entitlements only: an order only the other workspace holds is
-- not found, and an order both hold (on different listings) revokes the caller's own and leaves the other's.
select pg_temp.give(pg_temp.ws1(), 'solo-pack', 'purchase', 'order-0004');
select pg_temp.give(pg_temp.ws2(), 'ws2-order-pack', 'purchase', 'order-0002');
select throws_ok($$select public.revoke_foundation_world_entitlement(pg_temp.ws2(), null, 'order-0004', 'revoked')$$, 'P0002', 'world_entitlement_not_found', 'another workspace cannot revoke by this order reference (and cannot tell it exists)');
select is((select state from public.foundation_world_entitlements where workspace_key = pg_temp.ws1() and listing_id = 'solo-pack'), 'active', 'and the entitlement stands');
select is(public.revoke_foundation_world_entitlement(pg_temp.ws2(), null, 'order-0002', 'revoked') ->> 'revoked', '1', 'an order held in two workspaces revokes the caller''s own entitlement');
select is((select state from public.foundation_world_entitlements where workspace_key = pg_temp.ws1() and listing_id = 'paid-pack'), 'active', 'and the other workspace''s entitlement of the same order is untouched');

-- 36-42: revocation takes the mount with it, in the same transaction.
select is(public.revoke_foundation_world_entitlement(pg_temp.ws1(), pg_temp.eid(pg_temp.ws1(), 'nist-800-53'), null, 'refunded') ->> 'mountsRemoved', '1', 'a refund removes the mount in the same call');
select is(public.read_foundation_world_mount(pg_temp.ws1(), 'collection-' || substr(encode(sha256(convert_to('tavonel.world-mount.v1:' || pg_temp.ws1() || ':' || pg_temp.eid(pg_temp.ws1(), 'nist-800-53')::text, 'UTF8')), 'hex'), 1, 32)) ->> 'state', 'none', 'the next read finds nothing');
select is((public.revoke_foundation_world_entitlement(pg_temp.ws1(), pg_temp.eid(pg_temp.ws1(), 'nist-800-53'), null, 'takedown') ->> 'replayed')::boolean, true, 'a second revoke is a replay');
select is((select state from public.foundation_world_entitlements where entitlement_id = pg_temp.eid(pg_temp.ws1(), 'nist-800-53')), 'refunded', 'and the first reason stays');
select throws_ok($$select public.mount_foundation_world(pg_temp.ws1(), pg_temp.eid(pg_temp.ws1(), 'nist-800-53'))$$, '42501', 'world_entitlement_inactive', 'a refunded entitlement cannot be mounted');
select is(public.revoke_foundation_world_entitlement(pg_temp.ws1(), null, 'order-0002', 'refunded') ->> 'revoked', '1', 'a revoke by order reference reaches the entitlement the order made (and its mount)');
select is(pg_temp.give(pg_temp.ws1(), 'paid-pack', 'purchase', 'order-0002', p_redistribution => true) ->> 'state', 'refunded', 'a replay of the paid order after the refund does not bring it back');

-- 43-46: a takedown names a listing and reaches every workspace.
select pg_temp.give(pg_temp.ws1(), 'td-pack');
select pg_temp.give(pg_temp.ws2(), 'td-pack');
select public.mount_foundation_world(pg_temp.ws1(), pg_temp.eid(pg_temp.ws1(), 'td-pack'));
select public.mount_foundation_world(pg_temp.ws2(), pg_temp.eid(pg_temp.ws2(), 'td-pack'));
select is((select (q.r ->> 'revoked') || '/' || (q.r ->> 'mountsRemoved') from (select public.takedown_foundation_world_listing('td-pack') as r) q), '2/2', 'a takedown flips the listing in both workspaces and removes both mounts in the one call');
select is((select count(*) from public.foundation_world_mounts where listing_id = 'td-pack'), 0::bigint, 'and no mount of the listing remains');
select is((public.takedown_foundation_world_listing('td-pack') ->> 'replayed')::boolean, true, 'a second takedown is a replay');
select is((select count(*) from public.foundation_world_entitlements where listing_id = 'td-pack' and state = 'takedown'), 2::bigint, 'the entitlements stay as the record, in state takedown');

-- An entitlement whose ends_at has passed never changes state by itself; the next grant of the listing ends it (revoked, mount removed)
-- in the same transaction, so a free claim or a purchase after it is not refused as already active.
select pg_temp.give(pg_temp.ws1(), 'lapse-free', p_ends => clock_timestamp() + interval '1 hour');
select public.mount_foundation_world(pg_temp.ws1(), pg_temp.eid(pg_temp.ws1(), 'lapse-free'));
select pg_temp.give(pg_temp.ws1(), 'lapse-pack', p_ends => clock_timestamp() + interval '1 hour');
select public.mount_foundation_world(pg_temp.ws1(), pg_temp.eid(pg_temp.ws1(), 'lapse-pack'));
select pg_temp.lapse(pg_temp.ws1(), 'lapse-free');
select pg_temp.lapse(pg_temp.ws1(), 'lapse-pack');
select is((pg_temp.give(pg_temp.ws1(), 'lapse-free') ->> 'created')::boolean, true, 'a free claim after the entitlement ran out makes a new one');
select is((select string_agg(state, ',' order by state) from public.foundation_world_entitlements where workspace_key = pg_temp.ws1() and listing_id = 'lapse-free'), 'active,revoked', 'and the lapsed one is ended, not left active');
select is((select count(*) from public.foundation_world_mounts where workspace_key = pg_temp.ws1() and listing_id = 'lapse-free'), 0::bigint, 'and it lost its mount');
select is((pg_temp.give(pg_temp.ws1(), 'lapse-pack', 'purchase', 'order-0005') ->> 'created')::boolean, true, 'a purchase after the entitlement ran out is granted, not refused as already active');

-- 47-50: what a revoke is refused for, and the invariant.
select throws_ok($$select public.revoke_foundation_world_entitlement(pg_temp.ws1(), null, null, 'revoked')$$, '22023', 'world_entitlement_request_invalid', 'a revoke with no selector is refused');
select throws_ok($$select public.revoke_foundation_world_entitlement(pg_temp.ws1(), pg_temp.eid(pg_temp.ws1(), 'solo-pack'), 'order-0004', 'revoked')$$, '22023', 'world_entitlement_request_invalid', 'a revoke with both selectors is refused');
select throws_ok($$select public.revoke_foundation_world_entitlement(pg_temp.ws2(), pg_temp.eid(pg_temp.ws1(), 'nist-800-53'), null, 'revoked')$$, 'P0002', 'world_entitlement_not_found', 'another workspace cannot revoke it (and cannot tell it exists)');
select is((select count(*) from public.foundation_world_mounts m join public.foundation_world_entitlements e on e.entitlement_id = m.entitlement_id where e.state <> 'active' and m.workspace_key in (pg_temp.ws1(), pg_temp.ws2())), 0::bigint, 'no mount of these workspaces stands on a non-active entitlement');
select throws_ok($$insert into public.foundation_world_mounts (workspace_key, entitlement_id, listing_id, release_id, mounted_collection_ref)
  values (pg_temp.ws2(), pg_temp.eid(pg_temp.ws1(), 'nist-800-53'), 'nist-800-53', 'release-2026-12', 'collection-' || repeat('1', 32))$$,
  '23503', null, 'a mount in another workspace than its entitlement''s cannot be written, even directly');

select * from finish();
rollback;
