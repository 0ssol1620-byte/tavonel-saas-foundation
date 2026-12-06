-- WO-MCP-3G (migration 20261206085000): World-granular grants for the remote read MCP.
--
-- What it proves: the table exists with row level security on and no privilege for any API role (the two functions are the only door);
-- both functions are security definer with a set search_path and executable by service_role alone; a grant is written for a live,
-- marked remote-MCP key of that member and workspace and for nothing else (an unmarked key, a revoked key, another member, other scopes
-- or a moved authorization revision is refused); the World set is 1 to 50 distinct collection ids, stored sorted, and a malformed,
-- repeated, empty or oversized set is refused; an expiry in the past or beyond 120 days is refused; one grant per key; the read says
-- none (no grant, no mark: today's behaviour), active (with the sorted ids), expired (at the instant of the call) or missing (the mark
-- without a row, which the caller refuses), and says none for a workspace that is not the key's own.
--
-- Not provable here: the application's guard over the in-process routes (nextjs/lib/remote-mcp-world-grants.test.ts) and two
-- sessions racing a revoke against a call (the call reads the row and the key per request; there is no cache to outlive a revoke).
-- Rolled back; it writes no token.
begin;
select plan(32);

insert into auth.users (
  instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at
) values ('00000000-0000-0000-0000-000000000000', 'd4d4d4d4-0000-4000-8000-0000000000d4', 'authenticated',
  'authenticated', 'world-grants@example.invalid', '$2a$10$fixture', now(),
  '{"provider":"email","providers":["email"]}', '{}', now(), now());
set local role authenticated;
set constraints all immediate;
reset role;

create function pg_temp.ws() returns text language sql as $$
  select workspace_key from public.foundation_workspace_members
    where user_id = 'd4d4d4d4-0000-4000-8000-0000000000d4'::uuid and state = 'active' limit 1;
$$;
create function pg_temp.rev() returns bigint language sql as $$
  select authorization_revision from public.foundation_workspace_members
    where user_id = 'd4d4d4d4-0000-4000-8000-0000000000d4'::uuid and state = 'active' limit 1;
$$;
create function pg_temp.w(p text) returns text language sql as $$ select 'collection-' || pg_catalog.repeat(p, 32); $$;
-- A remote MCP key as the token endpoint mints it: kind mcp, an expiry, the name the application gives (marked or not).
create function pg_temp.mint(p_name text, p_prefix text, p_scopes text[] default array['worlds:read', 'ask:read']) returns uuid language plpgsql as $$
declare
  v uuid;
begin
  perform public.create_foundation_api_key_authorized(
    p_workspace_key => pg_temp.ws(), p_name => p_name, p_key_prefix => p_prefix,
    p_token_sha256 => encode(sha256(convert_to('tvnl_mcp_' || p_prefix, 'UTF8')), 'hex'),
    p_scopes => p_scopes, p_expires_at => now() + interval '1 hour',
    p_actor_user_id => 'd4d4d4d4-0000-4000-8000-0000000000d4'::uuid, p_authorization_revision => pg_temp.rev(),
    p_token_kind => 'mcp');
  select key_id into v from public.foundation_api_keys where key_prefix = p_prefix;
  return v;
end;
$$;
create function pg_temp.kid(p_prefix text) returns uuid language sql as $$ select key_id from public.foundation_api_keys where key_prefix = p_prefix; $$;
create function pg_temp.give(
  p_key uuid, p_worlds text[], p_expires timestamptz default now() + interval '30 days',
  p_scopes text[] default array['worlds:read', 'ask:read'],
  p_user uuid default 'd4d4d4d4-0000-4000-8000-0000000000d4', p_rev bigint default null
) returns void language sql as $$
  select public.create_foundation_mcp_world_grant(pg_temp.ws(), p_key, p_user, '0123456789ab', 'Claude', p_worlds, p_scopes,
    array['search_and_ask', 'read_evidence'], coalesce(p_rev, pg_temp.rev()), 'paid', 'mcp-world-consent-v1', p_expires);
$$;
create function pg_temp.look(p_key uuid) returns jsonb language sql as $$ select public.read_foundation_mcp_world_grant(pg_temp.ws(), p_key); $$;

-- Keys: a marked key that gets a grant, a marked key that never does, an unmarked (legacy) key, a marked key that is then revoked,
-- and a marked key with other scopes.
create function pg_temp.setup() returns void language plpgsql as $$
begin
  perform pg_temp.mint('MCP: Claude [Worlds] ~0123456789ab #g1', 'wgrantKey001');
  perform pg_temp.mint('MCP: Claude [Worlds] ~0123456789ab #g2', 'wgrantKey002');
  perform pg_temp.mint('MCP: Claude ~0123456789ab #g3', 'wgrantKey003');
  perform pg_temp.mint('MCP: Claude [Worlds] ~0123456789ab #g4', 'wgrantKey004');
  perform pg_temp.mint('MCP: Claude [Worlds] ~0123456789ab #g5', 'wgrantKey005', array['documents:read']);
  update public.foundation_api_keys set revoked_at = clock_timestamp() where key_prefix = 'wgrantKey004';
end;
$$;
select pg_temp.setup();

-- 1-8: shape and the client boundary.
select has_table('public', 'foundation_mcp_world_grants', 'the grants table exists');
select ok((select relrowsecurity from pg_class where oid = 'public.foundation_mcp_world_grants'::regclass), 'row level security is on');
select table_privs_are('public', 'foundation_mcp_world_grants', 'service_role', array[]::text[], 'service_role holds nothing on the table (RPC only)');
select table_privs_are('public', 'foundation_mcp_world_grants', 'authenticated', array[]::text[], 'authenticated holds nothing on the table');
select is(
  (select string_agg(p.proname, ',' order by p.proname) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname in ('create_foundation_mcp_world_grant', 'read_foundation_mcp_world_grant')
      and has_function_privilege('service_role', p.oid, 'EXECUTE') and not has_function_privilege('authenticated', p.oid, 'EXECUTE')
      and not has_function_privilege('anon', p.oid, 'EXECUTE')),
  'create_foundation_mcp_world_grant,read_foundation_mcp_world_grant',
  'both functions run for service_role and for no browser role');
select is(
  (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname in ('create_foundation_mcp_world_grant', 'read_foundation_mcp_world_grant')
      and p.prosecdef and array_to_string(p.proconfig, ',') like '%search_path%'),
  2::bigint, 'both are security definer with search_path set');
select ok(exists (select 1 from pg_constraint where conrelid = 'public.foundation_mcp_world_grants'::regclass and contype = 'f'
    and confrelid = 'public.foundation_api_keys'::regclass and confdeltype = 'c'),
  'a grant goes with its key: the foreign key cascades');
select is(
  (select count(*) from pg_constraint where conrelid = 'public.foundation_mcp_world_grants'::regclass and contype = 'u'),
  1::bigint, 'one grant per key: the key id is unique');

-- 9-12: the read before any grant.
select is(pg_temp.look(pg_temp.kid('wgrantKey003')) ->> 'state', 'none', 'a key with no mark and no grant reads as none: today''s behaviour');
select is(pg_temp.look(pg_temp.kid('wgrantKey002')) ->> 'state', 'missing', 'a marked key with no grant reads as missing, which the caller refuses');
select is(public.read_foundation_mcp_world_grant('pilot-nobodyelse', pg_temp.kid('wgrantKey002')) ->> 'state', 'none', 'another workspace asking about the key learns nothing');
select throws_ok($$select public.read_foundation_mcp_world_grant('not a workspace', gen_random_uuid())$$, '22023', 'mcp_world_grant_request_invalid', 'a malformed workspace key is refused');

-- 13-15: a grant is written, stored sorted, and read back.
select lives_ok($$select pg_temp.give(pg_temp.kid('wgrantKey001'), array[pg_temp.w('b'), pg_temp.w('a')])$$, 'a grant is written for a live marked key');
select is((select world_ids from public.foundation_mcp_world_grants where key_id = pg_temp.kid('wgrantKey001')), array[pg_temp.w('a'), pg_temp.w('b')], 'the World ids are stored sorted');
select is(pg_temp.look(pg_temp.kid('wgrantKey001')) -> 'worldIds', to_jsonb(array[pg_temp.w('a'), pg_temp.w('b')]), 'the read returns the World ids');
select is(pg_temp.look(pg_temp.kid('wgrantKey001')) ->> 'state', 'active', 'and calls the grant active');

-- 16-23: what a grant is refused for.
select throws_ok($$select pg_temp.give(pg_temp.kid('wgrantKey001'), array[pg_temp.w('c')])$$, '23505', null, 'a second grant for one key is refused');
select throws_ok($$select pg_temp.give(pg_temp.kid('wgrantKey003'), array[pg_temp.w('a')])$$, '22023', 'mcp_world_grant_key_invalid', 'a key without the mark is refused');
select throws_ok($$select pg_temp.give(pg_temp.kid('wgrantKey004'), array[pg_temp.w('a')])$$, '22023', 'mcp_world_grant_key_invalid', 'a revoked key is refused');
select throws_ok($$select pg_temp.give(pg_temp.kid('wgrantKey002'), array[pg_temp.w('a')], p_user => gen_random_uuid())$$, '22023', 'mcp_world_grant_key_invalid', 'another member''s grant for the key is refused');
select throws_ok($$select pg_temp.give(pg_temp.kid('wgrantKey002'), array[pg_temp.w('a')], p_scopes => array['worlds:read'])$$, '22023', 'mcp_world_grant_key_invalid', 'scopes that are not the key''s own are refused');
select throws_ok($$select pg_temp.give(pg_temp.kid('wgrantKey002'), array[pg_temp.w('a')], p_rev => pg_temp.rev() + 1)$$, '22023', 'mcp_world_grant_key_invalid', 'a moved authorization revision is refused');
select throws_ok($$select pg_temp.give(pg_temp.kid('wgrantKey002'), array[pg_temp.w('a')], p_expires => now() + interval '121 days')$$, '22023', 'mcp_world_grant_request_invalid', 'an expiry beyond 120 days is refused');
select throws_ok($$select pg_temp.give(pg_temp.kid('wgrantKey002'), array[pg_temp.w('a')], p_expires => now() - interval '1 minute')$$, '22023', 'mcp_world_grant_request_invalid', 'an expiry in the past is refused');

-- 24-27: what a World set is refused for.
select throws_ok($$select pg_temp.give(pg_temp.kid('wgrantKey002'), array[]::text[])$$, '22023', 'mcp_world_grant_request_invalid', 'an empty World set is refused');
select throws_ok($$select pg_temp.give(pg_temp.kid('wgrantKey002'), array['collection-nothex'])$$, '22023', 'mcp_world_grant_request_invalid', 'a malformed World id is refused');
select throws_ok($$select pg_temp.give(pg_temp.kid('wgrantKey002'), array[pg_temp.w('a'), pg_temp.w('a')])$$, '22023', 'mcp_world_grant_request_invalid', 'a repeated World id is refused');
select throws_ok($$select pg_temp.give(pg_temp.kid('wgrantKey002'), array(select 'collection-' || lpad(to_hex(i), 32, '0') from generate_series(1, 51) as i))$$, '22023', 'mcp_world_grant_request_invalid', 'more than 50 Worlds is refused');

-- 28-29: the read at the instant of the call, and the refused attempts left nothing behind.
select is((select count(*) from public.foundation_mcp_world_grants), 1::bigint, 'every refusal above wrote nothing: one grant exists');
update public.foundation_mcp_world_grants set created_at = now() - interval '2 hours', expires_at = clock_timestamp() - interval '1 second';
select is(pg_temp.look(pg_temp.kid('wgrantKey001')) ->> 'state', 'expired', 'a grant past its end reads as expired');

-- 30-31: the table's own checks.
select throws_ok($$insert into public.foundation_mcp_world_grants (key_id, workspace_key, user_id, client_tag, client_name, world_ids, scopes, purposes, authorization_revision, entitlement, consent_text_version, expires_at)
  values (pg_temp.kid('wgrantKey002'), pg_temp.ws(), 'd4d4d4d4-0000-4000-8000-0000000000d4', '0123456789ab', 'Claude', array[pg_temp.w('a')], array['worlds:read'], array['write_anything'], 1, 'paid', 'mcp-world-consent-v1', now() + interval '1 day')$$,
  '23514', null, 'a purpose outside the closed set is refused by the table itself');
select throws_ok($$insert into public.foundation_mcp_world_grants (key_id, workspace_key, user_id, client_tag, client_name, world_ids, scopes, purposes, authorization_revision, entitlement, consent_text_version, expires_at)
  values (pg_temp.kid('wgrantKey002'), pg_temp.ws(), 'd4d4d4d4-0000-4000-8000-0000000000d4', '0123456789ab', 'Claude', array['collection-short'], array['worlds:read'], array['read_evidence'], 1, 'paid', 'mcp-world-consent-v1', now() + interval '1 day')$$,
  '23514', null, 'a World id that is not a collection id is refused by the table itself');

select * from finish();
rollback;
