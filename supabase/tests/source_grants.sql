-- WO-CN-05 (migration 20261201000000): source grants, Bridge credentials and device login.
--
-- What it proves: the client boundary (service_role only, RLS on, no table grant, the api-key token_kind CHECK untouched); a login is
-- started, polled (pending, then throttled), approved once by an owner or administrator (never a member, never at a moved revision,
-- never into a workspace the person does not belong to), and the credential is minted exactly once, stored only as its sha256, never
-- outliving the grant; a free evaluation can only get a local-only grant; envelope and date bounds are enforced by the store itself;
-- authenticate answers per request and the answer changes at once for revoke, credential expiry, grant expiry, a moved membership
-- revision and a removed member; revoke is the owner's own and idempotent-by-refusal; the kill switch ends every grant and credential
-- and closes pending codes; ten live grants per person is the cap.
--
-- Not provable here (one transaction, one session): a revoke and a spend racing in two sessions. They serialise on the grant row
-- (revoke: for update; poll: for share; the CN-06 approval step: for update), asserted by reading the function bodies below; the
-- two-session scenario is receipts/WO-CN-05/NOTES.md "unbuilt".
begin;
select plan(74);

create temp table keep (k text primary key, v jsonb);

insert into auth.users (
  instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at
) values
  ('00000000-0000-0000-0000-000000000000', 'a3000001-0000-4000-8000-0000000000a1', 'authenticated', 'authenticated',
   'sg-a@example.invalid', '$2a$10$fixture', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now()),
  ('00000000-0000-0000-0000-000000000000', 'b3000002-0000-4000-8000-0000000000b2', 'authenticated', 'authenticated',
   'sg-b@example.invalid', '$2a$10$fixture', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now()),
  ('00000000-0000-0000-0000-000000000000', 'c3000003-0000-4000-8000-0000000000c3', 'authenticated', 'authenticated',
   'sg-c@example.invalid', '$2a$10$fixture', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now()),
  ('00000000-0000-0000-0000-000000000000', 'd3000004-0000-4000-8000-0000000000d4', 'authenticated', 'authenticated',
   'sg-d@example.invalid', '$2a$10$fixture', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now()),
  ('00000000-0000-0000-0000-000000000000', 'e3000005-0000-4000-8000-0000000000e5', 'authenticated', 'authenticated',
   'sg-e@example.invalid', '$2a$10$fixture', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now());
-- Each person is the active owner of 'pilot-' || the first 16 hex digits of their id, at authorization revision 1.
insert into public.foundation_workspace_members (workspace_key, user_id, role, state, accepted_at)
  values ('pilot-a300000100004000', 'c3000003-0000-4000-8000-0000000000c3', 'member', 'active', now());

create function pg_temp.h(p text) returns text language sql as $$ select encode(sha256(convert_to(p, 'UTF8')), 'hex'); $$;
create function pg_temp.login_start(p text) returns jsonb language sql as $$
  select public.start_foundation_device_login(pg_temp.h('dev-' || p), pg_temp.h('usr-' || p), 'Work laptop', 600);
$$;
create function pg_temp.poll(p text, tok text) returns jsonb language sql as $$
  select public.poll_foundation_device_login(pg_temp.h('dev-' || p), 'pfx000000001', pg_temp.h(tok), 3600, 5);
$$;
create function pg_temp.allow(p_ws text, p_user uuid, p_rev bigint, p_code text, p_decision text default 'allow', p_trial boolean default false,
  p_route text default 'cloud_allowed', p_actions text[] default array['list_metadata', 'read_content_local', 'upload_for_processing'],
  p_credits integer default 1000, p_per_plan integer default 500, p_until timestamptz default now() + interval '30 days')
returns jsonb language sql as $$
  select public.approve_foundation_device_login(p_ws, p_user, p_rev, pg_temp.h('usr-' || p_code), p_decision, p_trial, p_actions,
    array['root_1'], array['credentials'], 100, 1073741824, p_credits, p_per_plan, p_until, p_route, 'aggregates', false,
    '{"textVersion":"connect-consent-v3"}'::jsonb);
$$;
create function pg_temp.auth(tok text) returns jsonb language sql as $$ select public.authenticate_foundation_bridge_credential(pg_temp.h(tok)); $$;
create function pg_temp.uid(p_k text, p_field text) returns uuid language sql as $$ select (v->>p_field)::uuid from keep where k = p_k; $$;

-- ---------------------------------------------------------------------------------------------
-- Shape and the client boundary.
-- ---------------------------------------------------------------------------------------------
select ok(has_function_privilege('service_role',
  'public.approve_foundation_device_login(text, uuid, bigint, text, text, boolean, text[], text[], text[], integer, bigint, integer, integer, timestamptz, text, text, boolean, jsonb)', 'execute'),
  'the server may approve a login');
select ok(not has_function_privilege('authenticated',
  'public.approve_foundation_device_login(text, uuid, bigint, text, text, boolean, text[], text[], text[], integer, bigint, integer, integer, timestamptz, text, text, boolean, jsonb)', 'execute'),
  'a signed-in client cannot approve a login');
select ok(not has_function_privilege('anon', 'public.start_foundation_device_login(text, text, text, integer)', 'execute'),
  'an anonymous client cannot start a login directly');
select ok(not has_function_privilege('authenticated', 'public.authenticate_foundation_bridge_credential(text)', 'execute'),
  'a signed-in client cannot authenticate a Bridge credential');
select is((select count(*)::integer from pg_class where relnamespace = 'public'::regnamespace and relrowsecurity
    and relname in ('foundation_source_grants', 'foundation_bridge_credentials', 'foundation_device_logins', 'foundation_source_grant_events')), 4,
  'row level security is on for all four tables');
select ok(not has_table_privilege('service_role', 'public.foundation_source_grants', 'select'), 'no table grant: the functions are the only way in');
select ok(not exists (select 1 from pg_constraint where conname = 'foundation_api_keys_token_kind_check' and pg_get_constraintdef(oid) like '%brg%'),
  'a Bridge credential is not an api-key kind: the foundation_api_keys CHECK does not name it');

-- ---------------------------------------------------------------------------------------------
-- Start, poll while pending, refusals before any approval.
-- ---------------------------------------------------------------------------------------------
select ok(pg_temp.login_start('a1') ? 'loginId', 'a login starts');
select throws_ok($$select public.start_foundation_device_login('nothex', pg_temp.h('x'), 'Work laptop', 600)$$,
  'P0001', 'device_login_request_invalid', 'a malformed code hash is refused');
select is(pg_temp.poll('a1', 'tvnl_brg_tok1')->>'status', 'pending', 'polling before approval is pending');
select is(pg_temp.poll('a1', 'tvnl_brg_tok1')->>'status', 'slow_down', 'polling faster than the interval is told to slow down');
select throws_ok($$select pg_temp.poll('nobody', 'tvnl_brg_tok0')$$, 'P0001', 'device_code_invalid', 'an unknown device code is refused');
select throws_ok($$select pg_temp.allow('pilot-a300000100004000', 'a3000001-0000-4000-8000-0000000000a1', 1, 'nobody')$$,
  'P0001', 'device_code_invalid', 'an unknown user code is refused');
select throws_ok($$select pg_temp.allow('pilot-a300000100004000', 'c3000003-0000-4000-8000-0000000000c3', 1, 'a1')$$,
  'P0001', 'source_grant_role_required', 'a member cannot allow a computer: an owner or an administrator does');
select throws_ok($$select pg_temp.allow('pilot-a300000100004000', 'a3000001-0000-4000-8000-0000000000a1', 9, 'a1')$$,
  'P0001', 'api_key_authorization_changed', 'a moved authorization revision is refused');
select throws_ok($$select pg_temp.allow('pilot-b300000200004000', 'a3000001-0000-4000-8000-0000000000a1', 1, 'a1')$$,
  'P0001', 'api_key_authorization_changed', 'a person cannot allow into a workspace they do not belong to');
select throws_ok($$select pg_temp.allow('pilot-a300000100004000', 'a3000001-0000-4000-8000-0000000000a1', 1, 'a1', 'allow', true)$$,
  'P0001', 'source_grant_trial_local_only', 'a free evaluation cannot get a grant that sends files');
select throws_ok($$select pg_temp.allow('pilot-a300000100004000', 'a3000001-0000-4000-8000-0000000000a1', 1, 'a1', p_until => now() + interval '91 days')$$,
  'P0001', 'source_grant_request_invalid', 'a grant cannot run past ninety days');
select throws_ok($$select public.approve_foundation_device_login('pilot-a300000100004000', 'a3000001-0000-4000-8000-0000000000a1', 1,
    pg_temp.h('usr-a1'), 'allow', false, array['list_metadata'], array['not a root!'], array['credentials'], 100, 1073741824, 0, 0,
    now() + interval '30 days', 'local_only', 'aggregates', false, '{"textVersion":"connect-consent-v3"}'::jsonb)$$,
  'P0001', 'source_grant_request_invalid', 'a root id is opaque: anything that is not an id is refused');
select throws_ok($$select public.approve_foundation_device_login('pilot-a300000100004000', 'a3000001-0000-4000-8000-0000000000a1', 1,
    pg_temp.h('usr-a1'), 'allow', false, array['list_metadata'], array['root_1'], array['credentials'], 100, 1073741824, 0, 0,
    now() + interval '30 days', 'local_only', 'aggregates', true, '{"textVersion":"connect-consent-v3"}'::jsonb)$$,
  'P0001', 'source_grant_request_invalid', 'a plan that approves itself is refused without the recorded consent to it');
select throws_ok($$select pg_temp.allow('pilot-a300000100004000', 'a3000001-0000-4000-8000-0000000000a1', 1, 'a1', p_route => 'local_only')$$,
  '23514', null, 'a local-only grant that still carries the upload action is refused by the store itself');
select throws_ok($$select pg_temp.allow('pilot-a300000100004000', 'a3000001-0000-4000-8000-0000000000a1', 1, 'a1', p_credits => 100, p_per_plan => 200)$$,
  '23514', null, 'a per-plan limit above the total limit is refused by the store itself');

-- ---------------------------------------------------------------------------------------------
-- Approval, once; the credential, once.
-- ---------------------------------------------------------------------------------------------
insert into keep select 'g1', pg_temp.allow('pilot-a300000100004000', 'a3000001-0000-4000-8000-0000000000a1', 1, 'a1');
select is((select v->>'status' from keep where k = 'g1'), 'approved', 'an owner allows the computer');
select is((select count(*)::integer from public.foundation_source_grants where workspace_key = 'pilot-a300000100004000'), 1, 'one grant exists');
select throws_ok($$select pg_temp.allow('pilot-a300000100004000', 'a3000001-0000-4000-8000-0000000000a1', 1, 'a1')$$,
  'P0001', 'device_code_used', 'the same code cannot be approved twice');
select is((select count(*)::integer from public.foundation_source_grant_events
    where event = 'grant_created' and workspace_key = 'pilot-a300000100004000' and details::text not like '%Work laptop%' and details::text not like '%root_1%'), 1,
  'the receipt carries no device label and no root');
insert into keep select 'p1', pg_temp.poll('a1', 'tvnl_brg_tok1');
select is((select v->>'status' from keep where k = 'p1'), 'approved', 'the device that polls after approval gets the credential');
select is((select token_sha256 from public.foundation_bridge_credentials where grant_id = pg_temp.uid('g1', 'grantId')), pg_temp.h('tvnl_brg_tok1'),
  'only the sha256 of the token is stored');
select throws_ok($$select pg_temp.poll('a1', 'tvnl_brg_tok2')$$, 'P0001', 'device_code_used', 'the code is single use: a second poll mints nothing');
select is((select count(*)::integer from public.foundation_bridge_credentials where grant_id = pg_temp.uid('g1', 'grantId')), 1, 'one credential per grant');
select ok((select c.expires_at <= g.valid_until from public.foundation_bridge_credentials c
    join public.foundation_source_grants g using (grant_id) where g.grant_id = pg_temp.uid('g1', 'grantId')), 'the credential never outlives the grant');

-- ---------------------------------------------------------------------------------------------
-- Authenticate, per request.
-- ---------------------------------------------------------------------------------------------
select is(pg_temp.auth('tvnl_brg_tok1')->>'ok', 'true', 'a live credential authenticates');
select is(pg_temp.auth('tvnl_brg_tok1')->>'workspaceKey', 'pilot-a300000100004000', 'it carries the workspace of its grant, never one from the request');
select is((pg_temp.auth('tvnl_brg_tok1')->>'maxCredits')::integer, 1000, 'and the envelope it was granted');
select ok(pg_temp.auth('tvnl_brg_unknown') is null, 'an unknown token authenticates nothing');
select ok(public.authenticate_foundation_bridge_credential('not-a-hash') is null, 'a malformed hash authenticates nothing');

-- ---------------------------------------------------------------------------------------------
-- Revoke: the owner's own, at once.
-- ---------------------------------------------------------------------------------------------
select throws_ok($$select public.revoke_foundation_source_grant('pilot-a300000100004000', pg_temp.uid('g1', 'grantId'), 'b3000002-0000-4000-8000-0000000000b2')$$,
  'P0001', 'source_grant_not_found', 'another person cannot revoke it, and the refusal is the one an absent id gets');
select ok(public.revoke_foundation_source_grant('pilot-a300000100004000', pg_temp.uid('g1', 'grantId'), 'a3000001-0000-4000-8000-0000000000a1') ? 'revokedAt',
  'the person revokes their own grant');
select is(pg_temp.auth('tvnl_brg_tok1')->>'reason', 'revoked', 'the very next request is refused');
select throws_ok($$select public.revoke_foundation_source_grant('pilot-a300000100004000', pg_temp.uid('g1', 'grantId'), 'a3000001-0000-4000-8000-0000000000a1')$$,
  'P0001', 'source_grant_not_found', 'a second revoke finds nothing live');
select ok(exists (select 1 from public.foundation_source_grant_events where event = 'grant_revoked' and grant_id = pg_temp.uid('g1', 'grantId')),
  'the revoke left a receipt');

-- Approved, then revoked before the device ever polls: no credential.
select ok(pg_temp.login_start('a2') ? 'loginId', 'a second login starts');
insert into keep select 'g2', pg_temp.allow('pilot-a300000100004000', 'a3000001-0000-4000-8000-0000000000a1', 1, 'a2');
select ok(public.revoke_foundation_source_grant('pilot-a300000100004000', pg_temp.uid('g2', 'grantId'), 'a3000001-0000-4000-8000-0000000000a1') ? 'revokedAt',
  'the grant is revoked before the device polls');
select is(pg_temp.poll('a2', 'tvnl_brg_tok3')->>'status', 'revoked', 'the poll then mints nothing');
select is((select count(*)::integer from public.foundation_bridge_credentials where token_sha256 = pg_temp.h('tvnl_brg_tok3')), 0, 'no credential row exists for it');

-- ---------------------------------------------------------------------------------------------
-- Expiry: the code, the credential, the grant; a moved revision; a removed member; a refusal.
-- ---------------------------------------------------------------------------------------------
select ok(pg_temp.login_start('a3') ? 'loginId', 'a third login starts');
update public.foundation_device_logins set created_at = created_at - interval '2 hours', expires_at = pg_catalog.clock_timestamp() - interval '1 hour'
  where device_code_sha256 = pg_temp.h('dev-a3');
select throws_ok($$select pg_temp.allow('pilot-a300000100004000', 'a3000001-0000-4000-8000-0000000000a1', 1, 'a3')$$,
  'P0001', 'device_code_expired', 'an expired code cannot be approved');
select is(pg_temp.poll('a3', 'tvnl_brg_tok4')->>'status', 'expired', 'an expired code polls as expired');

select ok(pg_temp.login_start('a4') ? 'loginId', 'a fourth login starts');
insert into keep select 'g4', pg_temp.allow('pilot-a300000100004000', 'a3000001-0000-4000-8000-0000000000a1', 1, 'a4');
select is(pg_temp.poll('a4', 'tvnl_brg_tok5')->>'status', 'approved', 'it is approved and polled');
update public.foundation_bridge_credentials set created_at = created_at - interval '1 hour', expires_at = pg_catalog.clock_timestamp() - interval '1 minute'
  where token_sha256 = pg_temp.h('tvnl_brg_tok5');
select is(pg_temp.auth('tvnl_brg_tok5')->>'reason', 'expired', 'a credential past its expiry is refused');

select ok(pg_temp.login_start('a5') ? 'loginId', 'a fifth login starts');
insert into keep select 'g5', pg_temp.allow('pilot-a300000100004000', 'a3000001-0000-4000-8000-0000000000a1', 1, 'a5');
select is(pg_temp.poll('a5', 'tvnl_brg_tok6')->>'status', 'approved', 'it is approved and polled');
update public.foundation_source_grants set created_at = created_at - interval '2 days', valid_until = pg_catalog.clock_timestamp() - interval '1 day'
  where grant_id = pg_temp.uid('g5', 'grantId');
select is(pg_temp.auth('tvnl_brg_tok6')->>'reason', 'expired', 'a grant past its end date is refused');

select ok(pg_temp.login_start('b1') ? 'loginId', 'a login starts in another workspace');
insert into keep select 'g6', pg_temp.allow('pilot-b300000200004000', 'b3000002-0000-4000-8000-0000000000b2', 1, 'b1');
select is(pg_temp.poll('b1', 'tvnl_brg_tok7')->>'status', 'approved', 'it is approved and polled');
update public.foundation_workspace_members set accepted_at = accepted_at - interval '1 second'
  where workspace_key = 'pilot-b300000200004000' and user_id = 'b3000002-0000-4000-8000-0000000000b2';
select is(pg_temp.auth('tvnl_brg_tok7')->>'reason', 'authorization_changed', 'a moved membership revision refuses the credential');

select ok(pg_temp.login_start('d1') ? 'loginId', 'a login starts for a person who will be removed');
insert into keep select 'g7', pg_temp.allow('pilot-d300000400004000', 'd3000004-0000-4000-8000-0000000000d4', 1, 'd1');
select is(pg_temp.poll('d1', 'tvnl_brg_tok8')->>'status', 'approved', 'it is approved and polled');
update public.foundation_workspace_members set state = 'revoked', revoked_at = now()
  where workspace_key = 'pilot-d300000400004000' and user_id = 'd3000004-0000-4000-8000-0000000000d4';
select is(pg_temp.auth('tvnl_brg_tok8')->>'reason', 'authorization_changed', 'a removed member loses the credential at once');

select ok(pg_temp.login_start('a6') ? 'loginId', 'a login starts to be declined');
select is(pg_temp.allow('pilot-a300000100004000', 'a3000001-0000-4000-8000-0000000000a1', 1, 'a6', 'deny')->>'status', 'denied', 'the person declines');
select is(pg_temp.poll('a6', 'tvnl_brg_tok9')->>'status', 'denied', 'the device is told so and gets nothing');

-- A free evaluation can have the local-only grant.
select ok(pg_temp.login_start('e0') ? 'loginId', 'a login starts for a free evaluation');
select is(pg_temp.allow('pilot-e300000500004000', 'e3000005-0000-4000-8000-0000000000e5', 1, 'e0', 'allow', true, 'local_only',
  array['list_metadata', 'read_content_local'], 0, 0)->>'status', 'approved', 'a local-only grant without the upload action is allowed for a free evaluation');

-- ---------------------------------------------------------------------------------------------
-- The cap, and the kill switch.
-- ---------------------------------------------------------------------------------------------
insert into keep select 'l' || i, pg_temp.login_start('l' || i) from generate_series(1, 9) i;
insert into keep select 'ga' || i, pg_temp.allow('pilot-e300000500004000', 'e3000005-0000-4000-8000-0000000000e5', 1, 'l' || i) from generate_series(1, 9) i;
select is((select count(*)::integer from keep where k like 'ga%' and v->>'status' = 'approved'), 9, 'nine more live grants are allowed (ten in all)');
select ok(pg_temp.login_start('l10') ? 'loginId', 'an eleventh login starts');
select throws_ok($$select pg_temp.allow('pilot-e300000500004000', 'e3000005-0000-4000-8000-0000000000e5', 1, 'l10')$$,
  'P0001', 'source_grant_limit', 'but not an eleventh live grant');

select ok(pg_temp.login_start('k2') ? 'loginId', 'another login stays pending');
select ok((public.revoke_all_foundation_source_grants()->>'grants')::integer >= 10, 'the kill switch revokes every live grant');
select is((select count(*)::integer from public.foundation_source_grants where revoked_at is null), 0, 'no grant is live afterwards');
select is((select count(*)::integer from public.foundation_bridge_credentials where revoked_at is null), 0, 'no credential is live afterwards');
select is(pg_temp.poll('k2', 'tvnl_brg_tokk')->>'status', 'denied', 'a code still pending when the switch was used is closed');
select ok((select count(*) from public.foundation_source_grant_events where event = 'grant_revoked_kill_switch') >= 10, 'each revoked grant left a receipt');

select * from finish();
rollback;
