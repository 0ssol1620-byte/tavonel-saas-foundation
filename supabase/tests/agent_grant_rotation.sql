-- WO-AGENT-OAUTH-2 (migration 20261130000000): the Agent access list puts a grant with a usable credential first, and
-- rotate_foundation_agent_grant_key rotates an agent grant's credential under the rules the refresh step relies on.
--
-- What it proves: (list) 101 ended grants made after a live one cannot push the live one out of the 101-row list -- it is
-- row 1; (rotation) a live key rotates into a new key of the same grant with the same or narrower scopes, audited as
-- api_key_rotated, the old key revoked in the same transaction; widening, a scope set without agent:read and a key of
-- another grant are refused; a second presentation of a just-rotated key inside the grace window, while its successor is
-- live, is refused as superseded and revokes nothing; a presentation outside the window is reuse: every unrevoked key of
-- the grant is revoked and audited, the grant row and its open proposal stay; a revoked grant, another person's grant, a
-- removed member, a moved authorization revision and a member (not owner/admin) cannot rotate.
--
-- Not provable here (one transaction, one session): two simultaneous rotations of one key. They serialise on the grant row
-- (for update); the second then sees the first's revocation and takes the superseded branch. A two-session scenario in
-- scripts/db/agent-grant-race.mjs is the next owner's (receipts/WO-AGENT-OAUTH-2/NOTES.md).
begin;
select plan(45);

create temp table keep (k text primary key, v jsonb);

insert into auth.users (
  instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at
) values
  ('00000000-0000-0000-0000-000000000000', 'a2000001-0000-4000-8000-0000000000a1', 'authenticated', 'authenticated',
   'rotate-a@example.invalid', '$2a$10$fixture', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now()),
  ('00000000-0000-0000-0000-000000000000', 'b2000002-0000-4000-8000-0000000000b2', 'authenticated', 'authenticated',
   'rotate-b@example.invalid', '$2a$10$fixture', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now()),
  ('00000000-0000-0000-0000-000000000000', 'c2000003-0000-4000-8000-0000000000c3', 'authenticated', 'authenticated',
   'rotate-c@example.invalid', '$2a$10$fixture', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now()),
  ('00000000-0000-0000-0000-000000000000', 'd2000004-0000-4000-8000-0000000000d4', 'authenticated', 'authenticated',
   'rotate-d@example.invalid', '$2a$10$fixture', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now());
-- The auth.users trigger made each person the active owner of 'pilot-' || the first 16 hex digits of their id, at
-- authorization revision 1.

create function pg_temp.grant_of(p_ws text, p_user uuid, p_prefix text, p_scopes text[]) returns jsonb language sql as $$
  select public.create_foundation_agent_grant(p_ws, p_user, 1, 'Claude #abcdefghijkl', null, p_prefix,
    encode(sha256(convert_to('tvnl_agt_' || p_prefix, 'UTF8')), 'hex'), p_scopes, now() + interval '15 minutes');
$$;
create function pg_temp.rotate(p_ws text, p_user uuid, p_grant uuid, p_rev bigint, p_key uuid, p_prefix text, p_scopes text[], p_grace integer)
returns jsonb language sql as $$
  select public.rotate_foundation_agent_grant_key(p_ws, p_user, p_grant, p_rev, p_key, p_prefix,
    encode(sha256(convert_to('tvnl_agt_' || p_prefix, 'UTF8')), 'hex'), p_scopes, now() + interval '15 minutes', p_grace);
$$;
create function pg_temp.v(p_k text, p_field text) returns text language sql as $$ select v->>p_field from keep where k = p_k; $$;
create function pg_temp.uid(p_k text, p_field text) returns uuid language sql as $$ select (v->>p_field)::uuid from keep where k = p_k; $$;
create function pg_temp.revoked(p_key uuid) returns boolean language sql as $$
  select revoked_at is not null from public.foundation_api_keys where key_id = p_key;
$$;

-- ---------------------------------------------------------------------------------------------
-- Shape and the client boundary.
-- ---------------------------------------------------------------------------------------------
select ok(has_function_privilege('service_role',
  'public.rotate_foundation_agent_grant_key(text, uuid, uuid, bigint, uuid, text, text, text[], timestamptz, integer)', 'execute'),
  'the server may rotate');
select ok(not has_function_privilege('authenticated',
  'public.rotate_foundation_agent_grant_key(text, uuid, uuid, bigint, uuid, text, text, text[], timestamptz, integer)', 'execute'),
  'a signed-in client cannot rotate');
select ok(not has_function_privilege('anon',
  'public.rotate_foundation_agent_grant_key(text, uuid, uuid, bigint, uuid, text, text, text[], timestamptz, integer)', 'execute'),
  'an anonymous client cannot rotate');
select ok(not has_function_privilege('authenticated', 'public.list_foundation_agent_grants(text, uuid, integer)', 'execute'),
  'a signed-in client still cannot list grants');
select is((select count(*)::integer from pg_proc where proname = 'rotate_foundation_agent_grant_key'
    and 'lock_timeout=2000ms' = any(proconfig) and prosecdef
    and prosrc like '%exception when lock_not_available then%raise exception ''agent_grant_lock_timeout'' using errcode = ''lock_not_available''%'), 1,
  'one rotate function: security definer, lock waits bounded at 2000 ms, an expired wait mapped to agent_grant_lock_timeout');

-- ---------------------------------------------------------------------------------------------
-- Rotation.
-- ---------------------------------------------------------------------------------------------
insert into keep select 'g1', pg_temp.grant_of('pilot-a200000100004000', 'a2000001-0000-4000-8000-0000000000a1', 'rotA00000001',
  array['agent:read', 'agent:propose']);
-- An open proposal under the grant: a reuse must leave it for the person.
insert into keep select 'p1', public.create_world_change_proposal('pilot-a200000100004000', 'collection-' || repeat('a', 32),
  'library_label', '{"labelKey":"contract"}', 'sha256:' || repeat('1', 64), '{}', 'sha256:' || repeat('d', 64), 1, 'agent',
  'a2000001-0000-4000-8000-0000000000a1', 'agt_rotation01', now() + interval '7 days', 'active_manifest', pg_temp.uid('g1', 'grantId'), 200, 1);

insert into keep select 'r1', pg_temp.rotate('pilot-a200000100004000', 'a2000001-0000-4000-8000-0000000000a1',
  pg_temp.uid('g1', 'grantId'), 1, pg_temp.uid('g1', 'keyId'), 'rotA00000002', array['agent:read', 'agent:propose'], 60);
select is(pg_temp.v('r1', 'reuse'), 'false', 'a live key rotates');
select is(pg_temp.uid('r1', 'grantId'), pg_temp.uid('g1', 'grantId'), 'into the same grant');
select isnt(pg_temp.uid('r1', 'keyId'), pg_temp.uid('g1', 'keyId'), 'as a new key');
select is(pg_temp.v('r1', 'keyPrefix'), 'rotA00000002', 'with the new prefix');
select ok(pg_temp.revoked(pg_temp.uid('g1', 'keyId')), 'the presented key is revoked in the same transaction');
select ok(not pg_temp.revoked(pg_temp.uid('r1', 'keyId')), 'the new key is live');
select is((select details->>'previousKeyId' from public.foundation_developer_audit_events
    where action = 'api_key_rotated' and target_id = pg_temp.v('r1', 'keyId')), pg_temp.v('g1', 'keyId'),
  'the rotation is audited as api_key_rotated, naming the key it replaced');
select is((select revoked_at is null from public.foundation_agent_grants where grant_id = pg_temp.uid('g1', 'grantId')), true,
  'the grant itself is untouched');

-- A concurrent duplicate: the rotated-out key presented again inside the grace window, its successor live.
select throws_ok($$select pg_temp.rotate('pilot-a200000100004000', 'a2000001-0000-4000-8000-0000000000a1',
  pg_temp.uid('g1', 'grantId'), 1, pg_temp.uid('g1', 'keyId'), 'rotA00000099', array['agent:read', 'agent:propose'], 60)$$,
  'P0001', 'agent_refresh_superseded', 'a second presentation inside the grace window is superseded');
select ok(not pg_temp.revoked(pg_temp.uid('r1', 'keyId')), 'and revokes nothing: the successor stays live');

-- Narrowing only.
insert into keep select 'r2', pg_temp.rotate('pilot-a200000100004000', 'a2000001-0000-4000-8000-0000000000a1',
  pg_temp.uid('g1', 'grantId'), 1, pg_temp.uid('r1', 'keyId'), 'rotA00000003', array['agent:read'], 60);
select is((select scopes from public.foundation_api_keys where key_id = pg_temp.uid('r2', 'keyId')), array['agent:read'],
  'a rotation may narrow the scopes');
select throws_ok($$select pg_temp.rotate('pilot-a200000100004000', 'a2000001-0000-4000-8000-0000000000a1',
  pg_temp.uid('g1', 'grantId'), 1, pg_temp.uid('r2', 'keyId'), 'rotA00000098', array['agent:read', 'agent:propose'], 60)$$,
  'P0001', 'agent_refresh_scope_invalid', 'and never widen them back');
select ok(not pg_temp.revoked(pg_temp.uid('r2', 'keyId')), 'a refused widening leaves the presented key live');
select throws_ok($$select pg_temp.rotate('pilot-a200000100004000', 'a2000001-0000-4000-8000-0000000000a1',
  pg_temp.uid('g1', 'grantId'), 1, pg_temp.uid('r2', 'keyId'), 'rotA00000097', array['agent:propose'], 60)$$,
  'P0001', 'agent_grant_request_invalid', 'a scope set without agent:read is refused');
select throws_ok($$select pg_temp.rotate('pilot-a200000100004000', 'a2000001-0000-4000-8000-0000000000a1',
  pg_temp.uid('g1', 'grantId'), 1, pg_temp.uid('r2', 'keyId'), 'rotA00000096', array['agent:read'], 301)$$,
  'P0001', 'agent_grant_request_invalid', 'a grace window over 300 s is refused');

-- Reuse: the first key presented again outside the window (grace 0).
insert into keep select 'reuse', pg_temp.rotate('pilot-a200000100004000', 'a2000001-0000-4000-8000-0000000000a1',
  pg_temp.uid('g1', 'grantId'), 1, pg_temp.uid('g1', 'keyId'), 'rotA00000095', array['agent:read'], 0);
select is(pg_temp.v('reuse', 'reuse') || '|' || pg_temp.v('reuse', 'keysRevoked'), 'true|1',
  'a rotated-out key presented outside the window is reuse: the one live key of the grant is revoked');
select is((select count(*)::integer from public.foundation_api_keys
    where agent_grant_id = pg_temp.uid('g1', 'grantId') and revoked_at is null), 0, 'no key of the family is live');
select is((select count(*)::integer from public.foundation_developer_audit_events
    where action = 'api_key_revoked' and details->>'refreshReuse' = 'true' and details->>'grantId' = pg_temp.v('g1', 'grantId')), 1,
  'the family revocation is audited');
select is((select count(*)::integer from public.foundation_api_keys where key_prefix = 'rotA00000095'), 0, 'reuse mints nothing');
select is((select revoked_at is null from public.foundation_agent_grants where grant_id = pg_temp.uid('g1', 'grantId')), true,
  'the grant row stays');
select is((select state from public.world_change_proposals where proposal_id = (pg_temp.v('p1', 'proposal')::jsonb->>'proposal_id')::uuid),
  'proposed', 'its open proposal still waits for the person');
-- Every key now revoked, none live: the widest window is still reuse, never superseded.
insert into keep select 'reuse2', pg_temp.rotate('pilot-a200000100004000', 'a2000001-0000-4000-8000-0000000000a1',
  pg_temp.uid('g1', 'grantId'), 1, pg_temp.uid('r2', 'keyId'), 'rotA00000094', array['agent:read'], 300);
select is(pg_temp.v('reuse2', 'reuse') || '|' || pg_temp.v('reuse2', 'keysRevoked'), 'true|0',
  'after the family ended, a key revoked seconds ago is reuse again (no live successor), and mints nothing');
-- The list says so: the grant row is unrevoked, but no credential of it is usable (what the panel words as "credential revoked").
select is((select e->>'live' from jsonb_array_elements(public.list_foundation_agent_grants('pilot-a200000100004000', 'a2000001-0000-4000-8000-0000000000a1', 100)) e
    where e->>'grantId' = pg_temp.v('g1', 'grantId')), 'false', 'the list marks a grant whose whole family was revoked as not live');
select is((select e->>'revokedAt' is null from jsonb_array_elements(public.list_foundation_agent_grants('pilot-a200000100004000', 'a2000001-0000-4000-8000-0000000000a1', 100)) e
    where e->>'grantId' = pg_temp.v('g1', 'grantId')), true, 'and its row is still unrevoked (reuse ends the credentials, not the connection row)');

-- ---------------------------------------------------------------------------------------------
-- Who may rotate.
-- ---------------------------------------------------------------------------------------------
insert into keep select 'g2', pg_temp.grant_of('pilot-a200000100004000', 'a2000001-0000-4000-8000-0000000000a1', 'rotB00000001',
  array['agent:read', 'agent:propose']);
select throws_ok($$select pg_temp.rotate('pilot-a200000100004000', 'b2000002-0000-4000-8000-0000000000b2',
  pg_temp.uid('g2', 'grantId'), 1, pg_temp.uid('g2', 'keyId'), 'rotB00000099', array['agent:read'], 60)$$,
  'P0001', 'agent_grant_not_found', 'another person cannot rotate this person''s grant');
select throws_ok($$select pg_temp.rotate('pilot-a200000100004000', 'a2000001-0000-4000-8000-0000000000a1',
  pg_temp.uid('g2', 'grantId'), 1, pg_temp.uid('r1', 'keyId'), 'rotB00000098', array['agent:read'], 60)$$,
  'P0001', 'agent_refresh_invalid', 'a key of another grant is refused');
select ok(public.revoke_foundation_agent_grant('pilot-a200000100004000', pg_temp.uid('g2', 'grantId'),
  'a2000001-0000-4000-8000-0000000000a1') ? 'revokedAt', 'the person disconnects the grant');
select throws_ok($$select pg_temp.rotate('pilot-a200000100004000', 'a2000001-0000-4000-8000-0000000000a1',
  pg_temp.uid('g2', 'grantId'), 1, pg_temp.uid('g2', 'keyId'), 'rotB00000097', array['agent:read'], 60)$$,
  'P0001', 'agent_grant_not_found', 'a disconnected grant cannot rotate');

-- A member (not owner or admin) at the right revision.
insert into public.foundation_workspace_members (workspace_key, user_id, role, state, accepted_at)
  values ('pilot-a200000100004000', 'c2000003-0000-4000-8000-0000000000c3', 'member', 'active', now());
insert into keep select 'g3', pg_temp.grant_of('pilot-a200000100004000', 'c2000003-0000-4000-8000-0000000000c3', 'rotC00000001',
  array['agent:read']);
select throws_ok($$select pg_temp.rotate('pilot-a200000100004000', 'c2000003-0000-4000-8000-0000000000c3',
  pg_temp.uid('g3', 'grantId'), 1, pg_temp.uid('g3', 'keyId'), 'rotC00000099', array['agent:read'], 60)$$,
  'P0001', 'api_key_authorization_changed', 'a member cannot rotate: the agent endpoint serves owners and admins');

-- A removed member.
insert into keep select 'g4', pg_temp.grant_of('pilot-b200000200004000', 'b2000002-0000-4000-8000-0000000000b2', 'rotD00000001',
  array['agent:read', 'agent:propose']);
update public.foundation_workspace_members set state = 'revoked', revoked_at = now()
  where workspace_key = 'pilot-b200000200004000' and user_id = 'b2000002-0000-4000-8000-0000000000b2';
select throws_ok($$select pg_temp.rotate('pilot-b200000200004000', 'b2000002-0000-4000-8000-0000000000b2',
  pg_temp.uid('g4', 'grantId'), 1, pg_temp.uid('g4', 'keyId'), 'rotD00000099', array['agent:read'], 60)$$,
  'P0001', 'api_key_authorization_changed', 'a removed member cannot rotate at the old revision');
select throws_ok($$select pg_temp.rotate('pilot-b200000200004000', 'b2000002-0000-4000-8000-0000000000b2',
  pg_temp.uid('g4', 'grantId'), (select authorization_revision from public.foundation_workspace_members
    where workspace_key = 'pilot-b200000200004000' and user_id = 'b2000002-0000-4000-8000-0000000000b2'),
  pg_temp.uid('g4', 'keyId'), 'rotD00000098', array['agent:read'], 60)$$,
  'P0001', 'api_key_authorization_changed', 'nor at the current one');
select ok(not pg_temp.revoked(pg_temp.uid('g4', 'keyId')), 'a refused rotation leaves the key as it was (it dies with the membership check per call)');

-- The authorization revision moved (a role change or any membership change bumps it).
insert into keep select 'g5', pg_temp.grant_of('pilot-a200000100004000', 'a2000001-0000-4000-8000-0000000000a1', 'rotE00000001',
  array['agent:read', 'agent:propose']);
update public.foundation_workspace_members set accepted_at = accepted_at - interval '1 second'
  where workspace_key = 'pilot-a200000100004000' and user_id = 'a2000001-0000-4000-8000-0000000000a1';
select is((select authorization_revision::integer from public.foundation_workspace_members
  where workspace_key = 'pilot-a200000100004000' and user_id = 'a2000001-0000-4000-8000-0000000000a1'), 2, 'the revision moved');
select throws_ok($$select pg_temp.rotate('pilot-a200000100004000', 'a2000001-0000-4000-8000-0000000000a1',
  pg_temp.uid('g5', 'grantId'), 1, pg_temp.uid('g5', 'keyId'), 'rotE00000099', array['agent:read'], 60)$$,
  'P0001', 'api_key_authorization_changed', 'a grant made at the old revision cannot rotate');
select throws_ok($$select pg_temp.rotate('pilot-a200000100004000', 'a2000001-0000-4000-8000-0000000000a1',
  pg_temp.uid('g5', 'grantId'), 2, pg_temp.uid('g5', 'keyId'), 'rotE00000098', array['agent:read'], 60)$$,
  'P0001', 'api_key_authorization_changed', 'not even when the caller names the new revision: the grant was made at the old one');

-- ---------------------------------------------------------------------------------------------
-- The list: a live grant is listed first, however many ended ones came after it (review r1 P1).
-- ---------------------------------------------------------------------------------------------
insert into keep select 'live', public.create_foundation_agent_grant('pilot-d200000400004000', 'd2000004-0000-4000-8000-0000000000d4', 1,
  'Panel credential', null, 'listLive0001', encode(sha256(convert_to('tvnl_agt_listLive0001', 'UTF8')), 'hex'),
  array['agent:read', 'agent:propose'], now() + interval '30 days');
do $$
declare
  v_grant jsonb;
begin
  for i in 1..101 loop
    v_grant := public.create_foundation_agent_grant('pilot-d200000400004000', 'd2000004-0000-4000-8000-0000000000d4', 1,
      'ChatGPT #' || lpad(i::text, 12, '0'), null, 'listEnd' || lpad(i::text, 5, '0'),
      encode(sha256(convert_to('tvnl_agt_listEnd' || lpad(i::text, 5, '0'), 'UTF8')), 'hex'),
      array['agent:read'], now() + interval '15 minutes');
    -- Its 15-minute credential ended; the grant row was never revoked (the pile-up the review found).
    update public.foundation_api_keys set created_at = now() - interval '1 hour', expires_at = now() - interval '1 second'
      where key_id = (v_grant->>'keyId')::uuid;
  end loop;
end $$;
insert into keep select 'list', public.list_foundation_agent_grants('pilot-d200000400004000', 'd2000004-0000-4000-8000-0000000000d4', 101);
select is(jsonb_typeof((select v from keep where k = 'list')), 'array', 'the list is an array');
select is(((select v from keep where k = 'list')->0->>'grantId'), pg_temp.v('live', 'grantId'),
  'the older live panel credential is row 1, ahead of 101 newer ended grants');
select is(jsonb_array_length((select v from keep where k = 'list')), 101, 'the list is still cut at the limit asked for');
select is(((select v from keep where k = 'list')->0->>'live') || '|' || ((select v from keep where k = 'list')->1->>'live'), 'true|false',
  'row 1 (the live panel credential) is live; row 2 (an ended 15-minute OAuth grant) is not');
select is(((select v from keep where k = 'list')->1->>'clientLabel'), 'ChatGPT #000000000101',
  'after the live one, unrevoked newest first, as before');

select * from finish();
rollback;
