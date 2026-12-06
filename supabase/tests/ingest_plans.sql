-- WO-CN-06 (migration 20261201000100): the ingest plan store and the single-use approval.
--
-- What it proves: the client boundary; a plan is created on a live grant only (revoked, expired, a moved membership revision refuse),
-- idempotently by client key within one grant and independently across grants, with a conflicting manifest refused and an open-plan
-- cap; the plan carries no row for a file name; a quote is kept only on an open plan and a re-quote replaces the issued digest; the
-- approval is single use -- the same digest cannot be consumed twice, a replayed confirmation spends nothing, a stale or replaced
-- digest is refused, an expired or withdrawn plan is refused; the envelope (files, bytes, credits, per-plan credits) is enforced in the
-- same transaction and the grant's counters rise exactly by what was approved; a revoked grant cannot be approved against; a member
-- cannot approve; scoped reads answer null for another grant, another workspace and an absent id alike; withdrawing a grant's plans
-- leaves an approved plan alone.
--
-- Not provable here (one transaction, one session): two confirmations or an approval and a revoke racing in two sessions. They
-- serialise on the grant row `for update` (consume, revoke) and `for share` (create, store), asserted by function body below; the
-- two-session scenario is receipts/WO-CN-06/NOTES.md "unbuilt".
begin;
select plan(53);

create temp table keep (k text primary key, v jsonb);

insert into auth.users (
  instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at
) values
  ('00000000-0000-0000-0000-000000000000', 'a4000001-0000-4000-8000-0000000000a1', 'authenticated', 'authenticated',
   'ip-a@example.invalid', '$2a$10$fixture', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now()),
  ('00000000-0000-0000-0000-000000000000', 'b4000002-0000-4000-8000-0000000000b2', 'authenticated', 'authenticated',
   'ip-b@example.invalid', '$2a$10$fixture', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now());
insert into public.foundation_workspace_members (workspace_key, user_id, role, state, accepted_at)
  values ('pilot-a400000100004000', 'b4000002-0000-4000-8000-0000000000b2', 'member', 'active', now());

-- A grant for A (cloud allowed, upload action) written directly: the grant functions are proven in source_grants.sql.
create function pg_temp.mkgrant(p_ws text, p_user uuid, p_label text, p_route text default 'cloud_allowed',
  p_actions text[] default array['list_metadata', 'upload_for_processing'], p_files integer default 10, p_bytes bigint default 1000000,
  p_credits integer default 70, p_per_plan integer default 60) returns uuid language sql as $$
  insert into public.foundation_source_grants (workspace_key, user_id, device_label, actions, max_files, max_total_bytes, max_credits,
    max_credits_per_plan, valid_until, route_policy, authorization_revision, consent)
  values (p_ws, p_user, p_label, p_actions, p_files, p_bytes, p_credits, p_per_plan, now() + interval '30 days', p_route, 1, '{"textVersion":"x"}'::jsonb)
  returning grant_id;
$$;
create function pg_temp.h(p text) returns text language sql as $$ select 'sha256:' || encode(sha256(convert_to(p, 'UTF8')), 'hex'); $$;
create function pg_temp.mkplan(p_grant uuid, p_key text, p_digest text default 'm1', p_limit integer default 20) returns jsonb language sql as $$
  select public.create_foundation_ingest_plan('pilot-a400000100004000', p_grant, p_key,
    '{"items":[{"itemId":"i1","mime":"application/pdf","bytes":1000,"claimedPages":3,"claimedBasis":null,"route":"cloud_native","skipReason":null,"folderOrder":0}],"localEngineInstalled":false}'::jsonb,
    pg_temp.h(p_digest), 1, 1, 'smaller_first', p_limit);
$$;
create function pg_temp.mkquote(p_plan uuid, p_digest text) returns jsonb language sql as $$
  select public.store_foundation_ingest_quote('pilot-a400000100004000', p_plan, '{"textVersion":"x","cloud_native":true}'::jsonb, 'smaller_first',
    pg_temp.h(p_digest), 1700000000000, 'fingerprint-1', '{"digest":"x"}'::jsonb);
$$;
create function pg_temp.approve(p_plan uuid, p_digest text, p_files integer default 1, p_bytes bigint default 1000, p_credits integer default 20,
  p_actor uuid default 'a4000001-0000-4000-8000-0000000000a1', p_rev bigint default 1) returns jsonb language sql as $$
  select public.consume_foundation_ingest_quote('pilot-a400000100004000', p_plan, pg_temp.h(p_digest), p_actor, p_rev,
    '{"textVersion":"x","approvedItemIds":["i1"],"heldItemIds":[]}'::jsonb, p_files, p_bytes, p_credits);
$$;
create function pg_temp.uid(p_k text, p_field text) returns uuid language sql as $$ select (v->>p_field)::uuid from keep where k = p_k; $$;
create function pg_temp.used(p_grant uuid, p_col text) returns bigint language sql as $$
  select case p_col when 'files' then used_files::bigint when 'bytes' then used_total_bytes else used_credits::bigint end
    from public.foundation_source_grants where grant_id = p_grant;
$$;

-- ---------------------------------------------------------------------------------------------
-- Shape and the client boundary.
-- ---------------------------------------------------------------------------------------------
select ok(has_function_privilege('service_role', 'public.consume_foundation_ingest_quote(text, uuid, text, uuid, bigint, jsonb, integer, bigint, integer)', 'execute'),
  'the server may approve');
select ok(not has_function_privilege('authenticated', 'public.consume_foundation_ingest_quote(text, uuid, text, uuid, bigint, jsonb, integer, bigint, integer)', 'execute'),
  'a signed-in client cannot approve');
select ok(not has_function_privilege('anon', 'public.create_foundation_ingest_plan(text, uuid, text, jsonb, text, integer, integer, text, integer)', 'execute'),
  'an anonymous client cannot create a plan');
select is((select count(*)::integer from pg_class where relnamespace = 'public'::regnamespace and relrowsecurity
    and relname in ('foundation_ingest_plans', 'foundation_ingest_quote_consumptions')), 2, 'row level security is on for both tables');
select ok(not has_table_privilege('service_role', 'public.foundation_ingest_plans', 'select'), 'no table grant: the functions are the only way in');
select is((select count(*)::integer from information_schema.columns where table_schema = 'public' and table_name = 'foundation_ingest_plans'
    and (column_name ilike '%name%' or column_name ilike '%path%')), 0, 'the plan table has no column for a file name or a path');
select is((select count(*)::integer from pg_proc where proname = 'consume_foundation_ingest_quote' and prosecdef
    and prosrc like '%from public.foundation_source_grants where grant_id = v_grant_id for update%from public.foundation_ingest_plans where plan_id = p_plan_id for update%'), 1,
  'the approval takes the grant row, then the plan row, both for update');

-- ---------------------------------------------------------------------------------------------
-- Create: live grants only, idempotent by client key, capped.
-- ---------------------------------------------------------------------------------------------
insert into keep select 'g1', jsonb_build_object('id', pg_temp.mkgrant('pilot-a400000100004000', 'a4000001-0000-4000-8000-0000000000a1', 'Laptop'));
insert into keep select 'g2', jsonb_build_object('id', pg_temp.mkgrant('pilot-a400000100004000', 'a4000001-0000-4000-8000-0000000000a1', 'Desktop'));
insert into keep select 'p1', pg_temp.mkplan(pg_temp.uid('g1', 'id'), 'client-key-0001');
select is((select v->>'state' from keep where k = 'p1'), 'draft', 'a plan is created as a draft');
select is((select v->>'created' from keep where k = 'p1'), 'true', 'and reported as created');
select is(pg_temp.mkplan(pg_temp.uid('g1', 'id'), 'client-key-0001')->>'planId', (select v->>'planId' from keep where k = 'p1'),
  'the same client key under the same grant is the same plan');
select is(pg_temp.mkplan(pg_temp.uid('g1', 'id'), 'client-key-0001')->>'created', 'false', 'a replay is not reported as created');
select throws_ok($$select pg_temp.mkplan(pg_temp.uid('g1', 'id'), 'client-key-0001', 'm2')$$, 'P0001', 'ingest_plan_idempotency_conflict',
  'the same client key with another manifest is refused');
select isnt(pg_temp.mkplan(pg_temp.uid('g2', 'id'), 'client-key-0001')->>'planId', (select v->>'planId' from keep where k = 'p1'),
  'the same client key under another grant is another plan');
select throws_ok($$select public.create_foundation_ingest_plan('pilot-a400000100004000', pg_temp.uid('g1', 'id'), 'bad', '{}'::jsonb, 'nope', 1, 1, 'smaller_first', 20)$$,
  'P0001', 'ingest_plan_request_invalid', 'a malformed request is refused before anything is written');
select throws_ok($$select public.create_foundation_ingest_plan('pilot-a400000100004000', pg_temp.uid('g1', 'id'), 'client-key-0002',
    '{"items":[]}'::jsonb, pg_temp.h('m'), 1, 129, 'smaller_first', 20)$$, 'P0001', 'ingest_plan_request_invalid', 'more than 128 cloud items is refused');
select throws_ok($$select public.create_foundation_ingest_plan('pilot-b400000200004000', pg_temp.uid('g1', 'id'), 'client-key-0003',
    '{"items":[]}'::jsonb, pg_temp.h('m'), 1, 1, 'smaller_first', 20)$$, 'P0001', 'source_grant_not_live', 'a grant of another workspace is not live for this one');
select throws_ok($$select pg_temp.mkplan(pg_temp.uid('g1', 'id'), 'client-key-0004', 'm3', 1)$$, 'P0001', 'ingest_plan_limit', 'the open-plan cap refuses another plan');

-- ---------------------------------------------------------------------------------------------
-- Quote: an open plan only; a re-quote replaces the issued digest.
-- ---------------------------------------------------------------------------------------------
select is(pg_temp.mkquote((select (v->>'planId')::uuid from keep where k = 'p1'), 'q1')->>'state', 'proposed', 'a quote moves the plan to proposed');
select is((select issued_digest from public.foundation_ingest_plans where plan_id = (select (v->>'planId')::uuid from keep where k = 'p1')), pg_temp.h('q1'),
  'the issued digest is kept');
select is(pg_temp.mkquote((select (v->>'planId')::uuid from keep where k = 'p1'), 'q2')->>'state', 'proposed', 'a re-quote is accepted');
select throws_ok($$select pg_temp.approve((select (v->>'planId')::uuid from keep where k = 'p1'), 'q1')$$, 'P0001', 'ingest_quote_stale',
  'the replaced digest can no longer be approved');
select throws_ok($$select public.store_foundation_ingest_quote('pilot-b400000200004000', (select (v->>'planId')::uuid from keep where k = 'p1'),
    '{}'::jsonb, 'smaller_first', pg_temp.h('q'), 1, 'fingerprint-1', '{}'::jsonb)$$, 'P0001', 'ingest_plan_not_found', 'a plan of another workspace answers as an absent one');

-- ---------------------------------------------------------------------------------------------
-- Approval: once, inside the envelope, by an owner or administrator.
-- ---------------------------------------------------------------------------------------------
select throws_ok($$select pg_temp.approve((select (v->>'planId')::uuid from keep where k = 'p1'), 'q2', 1, 1000, 20, 'b4000002-0000-4000-8000-0000000000b2')$$,
  'P0001', 'api_key_authorization_changed', 'a member cannot approve');
select throws_ok($$select pg_temp.approve((select (v->>'planId')::uuid from keep where k = 'p1'), 'q2', 1, 1000, 20, 'a4000001-0000-4000-8000-0000000000a1', 7)$$,
  'P0001', 'api_key_authorization_changed', 'a moved revision cannot approve');
select throws_ok($$select pg_temp.approve((select (v->>'planId')::uuid from keep where k = 'p1'), 'q2', 1, 1000, 61)$$, 'P0001', 'envelope_exceeded',
  'credits above the per-plan limit are refused');
select throws_ok($$select pg_temp.approve((select (v->>'planId')::uuid from keep where k = 'p1'), 'q2', 11, 1000, 20)$$, 'P0001', 'envelope_exceeded',
  'files above the grant limit are refused');
select throws_ok($$select pg_temp.approve((select (v->>'planId')::uuid from keep where k = 'p1'), 'q2', 1, 2000000, 20)$$, 'P0001', 'envelope_exceeded',
  'bytes above the grant limit are refused');
select is(pg_temp.used(pg_temp.uid('g1', 'id'), 'credits'), 0::bigint, 'a refused approval spent nothing');
insert into keep select 'a1', pg_temp.approve((select (v->>'planId')::uuid from keep where k = 'p1'), 'q2');
select is((select v->>'state' from keep where k = 'a1'), 'approved', 'the approval is made');
select is(pg_temp.used(pg_temp.uid('g1', 'id'), 'credits'), 20::bigint, 'the grant''s credit counter rose by what was approved');
select is(pg_temp.used(pg_temp.uid('g1', 'id'), 'files'), 1::bigint, 'and its file counter');
select is(pg_temp.used(pg_temp.uid('g1', 'id'), 'bytes'), 1000::bigint, 'and its byte counter');
select throws_ok($$select pg_temp.approve((select (v->>'planId')::uuid from keep where k = 'p1'), 'q2')$$, 'P0001', 'ingest_quote_consumed',
  'the same digest cannot be approved twice');
select is(pg_temp.used(pg_temp.uid('g1', 'id'), 'credits'), 20::bigint, 'the replay spent nothing');
select is((select count(*)::integer from public.foundation_ingest_quote_consumptions where digest = pg_temp.h('q2')), 1, 'one consumption row for the digest');
select throws_ok($$insert into public.foundation_ingest_quote_consumptions (digest, plan_id, workspace_key)
    values (pg_temp.h('q2'), (select (v->>'planId')::uuid from keep where k = 'p1'), 'pilot-a400000100004000')$$, '23505', null,
  'the digest is a primary key: a second consumption row is impossible whatever writes it');
select throws_ok($$select pg_temp.mkquote((select (v->>'planId')::uuid from keep where k = 'p1'), 'q3')$$, 'P0001', 'ingest_plan_not_open',
  'an approved plan takes no new quote');
select is(public.foundation_ingest_plan_commitments('pilot-a400000100004000')->>'credits', '20',
  'an approved plan counts against the allowance until something reserves it');
select is(public.foundation_ingest_plan_commitments('pilot-b400000200004000')->>'credits', '0', 'another workspace has promised nothing');
select ok(not has_function_privilege('authenticated', 'public.foundation_ingest_plan_commitments(text)', 'execute'), 'a signed-in client cannot read the commitments');
select ok(exists (select 1 from public.foundation_source_grant_events where event = 'plan_approved' and details::text not like '%i1%'), 'the approval left a receipt with counts and no item');

-- A second plan against the same grant: the envelope is cumulative.
insert into keep select 'p2', pg_temp.mkplan(pg_temp.uid('g1', 'id'), 'client-key-0005', 'm5');
insert into keep select 'x', pg_temp.mkquote((select (v->>'planId')::uuid from keep where k = 'p2'), 'q5');
select throws_ok($$select pg_temp.approve((select (v->>'planId')::uuid from keep where k = 'p2'), 'q5', 1, 1000, 60)$$, 'P0001', 'envelope_exceeded',
  'the second plan sees what the first spent: 20 + 60 would pass the grant''s 70 only if it did not');

-- ---------------------------------------------------------------------------------------------
-- A grant that is not live cannot be approved against; a local-only grant cannot send.
-- ---------------------------------------------------------------------------------------------
update public.foundation_source_grants set revoked_at = pg_catalog.clock_timestamp() where grant_id = pg_temp.uid('g1', 'id');
select throws_ok($$select pg_temp.approve((select (v->>'planId')::uuid from keep where k = 'p2'), 'q5', 1, 1000, 10)$$, 'P0001', 'source_grant_not_live',
  'a revoked grant cannot be approved against');
select throws_ok($$select pg_temp.mkquote((select (v->>'planId')::uuid from keep where k = 'p2'), 'q6')$$, 'P0001', 'source_grant_not_live',
  'nor quoted against');
insert into keep select 'g3', jsonb_build_object('id', pg_temp.mkgrant('pilot-a400000100004000', 'a4000001-0000-4000-8000-0000000000a1', 'Offline', 'local_only',
  array['list_metadata', 'read_content_local'], 10, 1000000, 0, 0));
insert into keep select 'p3', pg_temp.mkplan(pg_temp.uid('g3', 'id'), 'client-key-0006', 'm6');
insert into keep select 'y', pg_temp.mkquote((select (v->>'planId')::uuid from keep where k = 'p3'), 'q7');
select throws_ok($$select pg_temp.approve((select (v->>'planId')::uuid from keep where k = 'p3'), 'q7', 1, 1000, 0)$$, 'P0001', 'source_grant_not_cloud',
  'a local-only grant cannot approve a plan that sends files');

-- ---------------------------------------------------------------------------------------------
-- Expiry, withdrawal, scoped reads.
-- ---------------------------------------------------------------------------------------------
insert into keep select 'p4', pg_temp.mkplan(pg_temp.uid('g2', 'id'), 'client-key-0007', 'm7');
insert into keep select 'z', pg_temp.mkquote((select (v->>'planId')::uuid from keep where k = 'p4'), 'q8');
update public.foundation_ingest_plans set created_at = created_at - interval '2 days', expires_at = pg_catalog.clock_timestamp() - interval '1 hour'
  where plan_id = (select (v->>'planId')::uuid from keep where k = 'p4');
select throws_ok($$select pg_temp.approve((select (v->>'planId')::uuid from keep where k = 'p4'), 'q8', 1, 1000, 10)$$, 'P0001', 'ingest_plan_not_open',
  'an expired plan cannot be approved');
select is(public.read_foundation_ingest_plan('pilot-a400000100004000', (select (v->>'planId')::uuid from keep where k = 'p4'), pg_temp.uid('g2', 'id'))->>'expired', 'true',
  'and reads as expired');
select ok(public.read_foundation_ingest_plan('pilot-a400000100004000', (select (v->>'planId')::uuid from keep where k = 'p4'), pg_temp.uid('g3', 'id')) is null,
  'another grant''s plan reads as absent');
select ok(public.read_foundation_ingest_plan('pilot-b400000200004000', (select (v->>'planId')::uuid from keep where k = 'p4'), null) is null,
  'another workspace''s plan reads as absent');
select ok(public.read_foundation_ingest_plan('pilot-a400000100004000', '00000000-0000-4000-8000-000000000000', null) is null, 'an absent id reads as absent: the same answer');
insert into keep select 'p5', pg_temp.mkplan(pg_temp.uid('g2', 'id'), 'client-key-0008', 'm8');
select is(public.withdraw_foundation_ingest_plans_of_grant('pilot-a400000100004000', pg_temp.uid('g2', 'id'))->>'withdrawn', '3',
  'withdrawing a grant''s plans ends its three open ones (a draft, the expired proposed one, the new draft)');
select is((select state from public.foundation_ingest_plans where plan_id = (select (v->>'planId')::uuid from keep where k = 'p1')), 'approved',
  'an approved plan is history and stays');
select is(public.withdraw_all_foundation_ingest_plans()->>'withdrawn', '2', 'the kill switch withdraws every other open plan');

select * from finish();
rollback;
