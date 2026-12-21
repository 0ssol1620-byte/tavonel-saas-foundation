-- Run with Supabase CLI db test after 20261221080000_retrieval_session_channels.sql.
--
-- The TypeScript suites (retrieval-session-channels-migration.test.ts and
-- retrieval-session-channels-fixture.test.ts) assert this migration's TEXT and this file's
-- internal consistency; neither executes SQL. Everything below runs both RPCs against real rows:
-- real pgvector cosine, real centroid averaging, real session BM25, real failure modes. That is
-- the lesson of 0052 -- an RPC nobody has ever executed can be dead on arrival (an empty
-- search_path resolving no pgvector operator) while its text-level tests stay green.
--
-- Both functions are security definer with an empty search_path, so they are called here
-- exactly as the application calls them through PostgREST as service_role.
--
-- Fixture world (tenant 1, one compile run). Vectors are 3-dimensional so cosines are exact:
--   doc-1  u1 user=[1,0,0]       full=[1,0,0]        tokens: payment terms net days
--          u2 user=[0.8,0.6,0]   full=[0.8,0.6,0]    tokens: payment schedule payment method
--          c5 (a CLAIM unit)     user=[1,0,0] on purpose: session statistics are section-only
--   doc-2  u3 user=[0,1,0]       full=[0,1,0]        tokens: contract termination notice
--   doc-3  u4 user=[0,0,1]       full=[0.1,0.2,0.97] tokens: holiday travel trip
-- centroid(doc-1) = [0.9,0.3,0]; cos(centroid(doc-1), centroid(doc-2)) = 0.3/sqrt(0.9) = 0.3162.
-- Tenant 2 carries a unit with the same token and an identical embedding as u1.
begin;
select plan(40);

-- ---------------------------------------------------------------------------------------
-- Existence and security posture
-- ---------------------------------------------------------------------------------------
select has_function(
  'public', 'search_foundation_retrieval_sessions',
  array['text', 'text', 'text', 'text', 'double precision[]', 'text[]', 'integer'],
  'session search RPC exists with the expected signature'
);
select has_function(
  'public', 'search_foundation_retrieval_session_hop',
  array['text', 'text', 'text', 'text[]', 'double precision[]', 'integer', 'double precision'],
  'session hop RPC exists with the expected signature'
);
select is(
  (select prosecdef from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname = 'search_foundation_retrieval_sessions'),
  true,
  'session search RPC is security definer'
);
select is(
  (select prosecdef from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname = 'search_foundation_retrieval_session_hop'),
  true,
  'session hop RPC is security definer'
);
select is(
  (select proconfig from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname = 'search_foundation_retrieval_sessions'),
  array['search_path=""'],
  'session search RPC pins an empty search_path'
);
select is(
  (select proconfig from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname = 'search_foundation_retrieval_session_hop'),
  array['search_path=""'],
  'session hop RPC pins an empty search_path'
);
select ok(
  not has_function_privilege('anon', 'public.search_foundation_retrieval_sessions(text, text, text, text, double precision[], text[], integer)', 'execute')
  and not has_function_privilege('authenticated', 'public.search_foundation_retrieval_sessions(text, text, text, text, double precision[], text[], integer)', 'execute'),
  'neither anon nor authenticated can execute the session search RPC'
);
select ok(
  not has_function_privilege('anon', 'public.search_foundation_retrieval_session_hop(text, text, text, text[], double precision[], integer, double precision)', 'execute')
  and not has_function_privilege('authenticated', 'public.search_foundation_retrieval_session_hop(text, text, text, text[], double precision[], integer, double precision)', 'execute'),
  'neither anon nor authenticated can execute the session hop RPC'
);
select ok(
  has_function_privilege('service_role', 'public.search_foundation_retrieval_sessions(text, text, text, text, double precision[], text[], integer)', 'execute')
  and has_function_privilege('service_role', 'public.search_foundation_retrieval_session_hop(text, text, text, text[], double precision[], integer, double precision)', 'execute'),
  'service_role can execute both session RPCs'
);

-- ---------------------------------------------------------------------------------------
-- Fixture: two tenants, so cross-tenant isolation is actually exercised rather than assumed
-- ---------------------------------------------------------------------------------------
insert into auth.users (
  instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at
) values (
  '00000000-0000-0000-0000-000000000000',
  '88888888-8888-8888-8888-888888888888',
  'authenticated', 'authenticated', 'session-channels-fixture@example.invalid', '$2a$10$fixture', now(),
  '{"provider":"email","providers":["email"]}', '{}', now(), now()
);

select public.promote_foundation_candidate(
  'pilot-sesschan1', 'collection-cccccccccccccccccccccccccccccccc',
  'sha256:1212121212121212121212121212121212121212121212121212121212121212',
  'immutable/pilot-sesschan1/pilot-sesschan1/collections/collection-cccccccccccccccccccccccccccccccc/1212121212121212121212121212121212121212121212121212121212121212/candidate-world.json',
  'ws_candidate_sesschan',
  'sha256:2323232323232323232323232323232323232323232323232323232323232323',
  '88888888-8888-8888-8888-888888888888', null, 'Fixture world for session channel tests'
);

select public.promote_foundation_candidate(
  'pilot-sesschan2', 'collection-dddddddddddddddddddddddddddddddd',
  'sha256:3434343434343434343434343434343434343434343434343434343434343434',
  'immutable/pilot-sesschan2/pilot-sesschan2/collections/collection-dddddddddddddddddddddddddddddddd/3434343434343434343434343434343434343434343434343434343434343434/candidate-world.json',
  'ws_candidate_sesschan_other',
  'sha256:4545454545454545454545454545454545454545454545454545454545454545',
  '88888888-8888-8888-8888-888888888888', null, 'Second tenant fixture world'
);

-- bge-m3-v1 is the primary (full-text) profile; bge-m3-v1-user is the companion (user-turn)
-- profile. Same embedding space, so same dimension.
insert into public.foundation_retrieval_profiles (
  id, workspace_key, views, embedding, lexical, fusion, index_backend, index_metric,
  profile_digest, created_by
) values (
  'bge-m3-v1', 'pilot-sesschan1', array['section'],
  '{"provider":"huggingface","model":"BAAI/bge-m3","revision":"fixture","dimension":3,"normalize":true}',
  '{"backend":"postgres_fts"}', '{"algorithm":"rrf","k":60}',
  'pgvector', 'cosine',
  'sha256:5656565656565656565656565656565656565656565656565656565656565656',
  '88888888-8888-8888-8888-888888888888'
),(
  'bge-m3-v1-user', 'pilot-sesschan1', array['section'],
  '{"provider":"huggingface","model":"BAAI/bge-m3","revision":"fixture","dimension":3,"normalize":true}',
  '{"backend":"postgres_fts"}', '{"algorithm":"rrf","k":60}',
  'pgvector', 'cosine',
  'sha256:6767676767676767676767676767676767676767676767676767676767676767',
  '88888888-8888-8888-8888-888888888888'
),(
  'bge-m3-v1', 'pilot-sesschan2', array['section'],
  '{"provider":"huggingface","model":"BAAI/bge-m3","revision":"fixture","dimension":3,"normalize":true}',
  '{"backend":"postgres_fts"}', '{"algorithm":"rrf","k":60}',
  'pgvector', 'cosine',
  'sha256:7878787878787878787878787878787878787878787878787878787878787878',
  '88888888-8888-8888-8888-888888888888'
),(
  'bge-m3-v1-user', 'pilot-sesschan2', array['section'],
  '{"provider":"huggingface","model":"BAAI/bge-m3","revision":"fixture","dimension":3,"normalize":true}',
  '{"backend":"postgres_fts"}', '{"algorithm":"rrf","k":60}',
  'pgvector', 'cosine',
  'sha256:8989898989898989898989898989898989898989898989898989898989898989',
  '88888888-8888-8888-8888-888888888888'
);

-- A completed run must carry completed_at and unit_count (0020). Tenant 1: five units, nine
-- embeddings (5 user-turn, one of them on the claim unit, plus 4 full-text); tenant 2: one unit and two embeddings.
insert into public.foundation_retrieval_compile_runs (
  run_id, workspace_key, collection_id, world_manifest_digest, retrieval_profile_id, status,
  completed_at, unit_count, embedding_count
) values (
  'retrieval-run-' || repeat('a', 32), 'pilot-sesschan1', 'collection-cccccccccccccccccccccccccccccccc',
  'sha256:1212121212121212121212121212121212121212121212121212121212121212', 'bge-m3-v1', 'completed',
  now(), 5, 9
),(
  'retrieval-run-' || repeat('b', 32), 'pilot-sesschan2', 'collection-dddddddddddddddddddddddddddddddd',
  'sha256:3434343434343434343434343434343434343434343434343434343434343434', 'bge-m3-v1', 'completed',
  now(), 1, 2
);

insert into public.foundation_retrieval_units (
  unit_id, workspace_key, compile_run_id, unit_type, document_id, document_version_key,
  text, content_digest, search_tokens
) values (
  'retrieval-unit-' || repeat('1', 32), 'pilot-sesschan1', 'retrieval-run-' || repeat('a', 32),
  'section', 'doc-1', repeat('c', 64), 'user: When is payment due?',
  'sha256:9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a',
  array['payment', 'terms', 'net', 'days']
),(
  'retrieval-unit-' || repeat('2', 32), 'pilot-sesschan1', 'retrieval-run-' || repeat('a', 32),
  'section', 'doc-1', repeat('c', 64), 'user: Show the payment schedule and payment method.',
  'sha256:abababababababababababababababababababababababababababababababab',
  array['payment', 'schedule', 'payment', 'method']
),(
  'retrieval-unit-' || repeat('3', 32), 'pilot-sesschan1', 'retrieval-run-' || repeat('a', 32),
  'section', 'doc-2', repeat('d', 64), 'user: What is the contract termination notice?',
  'sha256:bcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbcbc',
  array['contract', 'termination', 'notice']
),(
  'retrieval-unit-' || repeat('4', 32), 'pilot-sesschan1', 'retrieval-run-' || repeat('a', 32),
  'section', 'doc-3', repeat('e', 64), 'user: Plan my holiday travel trip.',
  'sha256:cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd',
  array['holiday', 'travel', 'trip']
),(
  'retrieval-unit-' || repeat('5', 32), 'pilot-sesschan1', 'retrieval-run-' || repeat('a', 32),
  'claim', 'doc-1', repeat('c', 64), 'Payment is due within thirty days.',
  'sha256:dededededededededededededededededededededededededededededededede',
  array['payment']
);

-- Tenant 2: a unit that WOULD win tenant 1's query if scoping failed (same token, same vectors).
insert into public.foundation_retrieval_units (
  unit_id, workspace_key, compile_run_id, unit_type, document_id, document_version_key,
  text, content_digest, search_tokens
) values (
  'retrieval-unit-' || repeat('9', 32), 'pilot-sesschan2', 'retrieval-run-' || repeat('b', 32),
  'section', 'doc-x', repeat('f', 64), 'user: Payment obligations of the other tenant.',
  'sha256:efefefefefefefefefefefefefefefefefefefefefefefefefefefefefefefef',
  array['payment', 'obligations', 'other', 'tenant']
);

insert into public.foundation_retrieval_embeddings (
  workspace_key, unit_id, retrieval_profile_id, dimension, embedding
) values
  ('pilot-sesschan1', 'retrieval-unit-' || repeat('1', 32), 'bge-m3-v1-user', 3, '[1,0,0]'),
  ('pilot-sesschan1', 'retrieval-unit-' || repeat('2', 32), 'bge-m3-v1-user', 3, '[0.8,0.6,0]'),
  ('pilot-sesschan1', 'retrieval-unit-' || repeat('3', 32), 'bge-m3-v1-user', 3, '[0,1,0]'),
  ('pilot-sesschan1', 'retrieval-unit-' || repeat('4', 32), 'bge-m3-v1-user', 3, '[0,0,1]'),
  -- The claim unit carries a user-profile vector identical to u1 on purpose.
  ('pilot-sesschan1', 'retrieval-unit-' || repeat('5', 32), 'bge-m3-v1-user', 3, '[1,0,0]'),
  ('pilot-sesschan1', 'retrieval-unit-' || repeat('1', 32), 'bge-m3-v1', 3, '[1,0,0]'),
  ('pilot-sesschan1', 'retrieval-unit-' || repeat('2', 32), 'bge-m3-v1', 3, '[0.8,0.6,0]'),
  ('pilot-sesschan1', 'retrieval-unit-' || repeat('3', 32), 'bge-m3-v1', 3, '[0,1,0]'),
  ('pilot-sesschan1', 'retrieval-unit-' || repeat('4', 32), 'bge-m3-v1', 3, '[0.1,0.2,0.97]'),
  ('pilot-sesschan2', 'retrieval-unit-' || repeat('9', 32), 'bge-m3-v1-user', 3, '[1,0,0]'),
  ('pilot-sesschan2', 'retrieval-unit-' || repeat('9', 32), 'bge-m3-v1', 3, '[1,0,0]');

-- ---------------------------------------------------------------------------------------
-- R2: session search
-- ---------------------------------------------------------------------------------------
select is(
  (select document_id from public.search_foundation_retrieval_sessions(
    'pilot-sesschan1', 'retrieval-run-' || repeat('a', 32), 'bge-m3-v1-user', 'bge-m3-v1',
    array[1, 0, 0]::double precision[], array['payment']::text[], 10)
   order by session_rank, unit_rank limit 1),
  'doc-1',
  'the session that matches both the token and the vector ranks first'
);

select is(
  (select count(distinct document_id)::integer from public.search_foundation_retrieval_sessions(
    'pilot-sesschan1', 'retrieval-run-' || repeat('a', 32), 'bge-m3-v1-user', 'bge-m3-v1',
    array[1, 0, 0]::double precision[], array['payment']::text[], 10)),
  3,
  'every session of the run is ranked when the limit allows it'
);

select is(
  (select count(*)::integer from public.search_foundation_retrieval_sessions(
    'pilot-sesschan1', 'retrieval-run-' || repeat('a', 32), 'bge-m3-v1-user', 'bge-m3-v1',
    array[1, 0, 0]::double precision[], array['payment']::text[], 10)
   where document_id = 'doc-1'),
  2,
  'a session returns its section units only: the claim unit with an identical vector is never a candidate'
);

select is(
  (select unit_id from public.search_foundation_retrieval_sessions(
    'pilot-sesschan1', 'retrieval-run-' || repeat('a', 32), 'bge-m3-v1-user', 'bge-m3-v1',
    array[1, 0, 0]::double precision[], array['payment']::text[], 10)
   where document_id = 'doc-1' and unit_rank = 1),
  'retrieval-unit-' || repeat('1', 32),
  'the session candidate with the highest user-turn cosine is unit_rank 1'
);

select is(
  (select round(user_cos::numeric, 4) from public.search_foundation_retrieval_sessions(
    'pilot-sesschan1', 'retrieval-run-' || repeat('a', 32), 'bge-m3-v1-user', 'bge-m3-v1',
    array[1, 0, 0]::double precision[], array['payment']::text[], 10)
   where unit_id = 'retrieval-unit-' || repeat('2', 32)),
  0.8::numeric,
  'user_cos is the cosine of the companion vector (0.8 for [0.8,0.6,0] against [1,0,0])'
);

select is(
  (select round(session_score::numeric, 6) from public.search_foundation_retrieval_sessions(
    'pilot-sesschan1', 'retrieval-run-' || repeat('a', 32), 'bge-m3-v1-user', 'bge-m3-v1',
    array[1, 0, 0]::double precision[], array['payment']::text[], 10)
   where unit_id = 'retrieval-unit-' || repeat('1', 32)),
  round((1.0 / 61)::numeric, 6),
  'a session ranked first by both BM25 and dense scores 0.5/61 + 0.5/61'
);

select is(
  (select count(*)::integer from public.search_foundation_retrieval_sessions(
    'pilot-sesschan1', 'retrieval-run-' || repeat('a', 32), 'bge-m3-v1-user', 'bge-m3-v1',
    array[1, 0, 0]::double precision[], array['payment']::text[], 10)
   where unit_id = 'retrieval-unit-' || repeat('9', 32) or document_id = 'doc-x'),
  0,
  'session search never returns another tenant unit despite the same token and an identical embedding'
);

select is(
  (select count(distinct document_id)::integer from public.search_foundation_retrieval_sessions(
    'pilot-sesschan1', 'retrieval-run-' || repeat('a', 32), 'bge-m3-v1-user', 'bge-m3-v1',
    array[1, 0, 0]::double precision[], array['payment']::text[], 1)),
  1,
  'the limit argument bounds the number of sessions'
);

select is(
  (select document_id from public.search_foundation_retrieval_sessions(
    'pilot-sesschan1', 'retrieval-run-' || repeat('a', 32), 'bge-m3-v1-user', 'bge-m3-v1',
    array[0, 0, 1]::double precision[], array['holiday']::text[], 10)
   order by session_rank, unit_rank limit 1),
  'doc-3',
  'a session matching on token and vector for a different query ranks first, not insertion order'
);

-- Quarantine (20261212140000) removes a unit from every statistic and every candidate list.
select * from public.quarantine_foundation_retrieval_unit(
  'pilot-sesschan1', 'retrieval-unit-' || repeat('1', 32), 'session channel fixture', 'fixture');
select is(
  (select count(*)::integer from public.search_foundation_retrieval_sessions(
    'pilot-sesschan1', 'retrieval-run-' || repeat('a', 32), 'bge-m3-v1-user', 'bge-m3-v1',
    array[1, 0, 0]::double precision[], array['payment']::text[], 10)
   where unit_id = 'retrieval-unit-' || repeat('1', 32)),
  0,
  'a quarantined unit is never returned by session search'
);
select * from public.clear_foundation_retrieval_unit_quarantine(
  'pilot-sesschan1', 'retrieval-unit-' || repeat('1', 32), 'session channel fixture done', 'fixture');
select is(
  (select count(*)::integer from public.search_foundation_retrieval_sessions(
    'pilot-sesschan1', 'retrieval-run-' || repeat('a', 32), 'bge-m3-v1-user', 'bge-m3-v1',
    array[1, 0, 0]::double precision[], array['payment']::text[], 10)
   where unit_id = 'retrieval-unit-' || repeat('1', 32)),
  1,
  'clearing the quarantine restores the unit'
);

select is(
  (select count(*)::integer from public.search_foundation_retrieval_sessions(
    'pilot-sesschan1', 'retrieval-run-' || repeat('b', 32), 'bge-m3-v1-user', 'bge-m3-v1',
    array[1, 0, 0]::double precision[], array['payment']::text[], 10)),
  0,
  'another tenant run id under this workspace key joins to nothing'
);

select is(
  (select count(*)::integer from public.search_foundation_retrieval_sessions(
    'pilot-sesschan1', 'retrieval-run-' || repeat('a', 32), 'bge-m3-v1-nouser', 'bge-m3-v1',
    array[1, 0, 0]::double precision[], array['payment']::text[], 10)),
  0,
  'a companion profile with no embeddings in the run returns empty rather than an error'
);

select throws_ok(
  $$select * from public.search_foundation_retrieval_sessions(
      'pilot-sesschan1', 'retrieval-run-' || repeat('a', 32), 'bge-m3-v1-user', 'bge-m3-v1',
      array[1, 0, 0, 0, 0]::double precision[], array['payment']::text[], 10)$$,
  'retrieval_session_search_dimension_mismatch: stored 3-3 vs query 5',
  'an incompatible embedding space fails closed instead of returning a cosine'
);

select throws_ok(
  $$select * from public.search_foundation_retrieval_sessions(
      'pilot-sesschan1', 'retrieval-run-' || repeat('a', 32), 'bge-m3-v1-user', 'bge-m3-v1',
      array[1, 0, 0]::double precision[], array[]::text[], 10)$$,
  'retrieval_session_search_requires_tokens',
  'a query with no usable token is rejected'
);

select throws_ok(
  $$select * from public.search_foundation_retrieval_sessions(
      'pilot-sesschan1', 'retrieval-run-' || repeat('a', 32), 'bge-m3-v1-user', 'bge-m3-v1',
      array[1, 0, 0]::double precision[], array['payment']::text[], 500)$$,
  'retrieval_session_search_limit_out_of_bounds',
  'an unbounded session list cannot be requested through the limit argument'
);

select throws_ok(
  $$select * from public.search_foundation_retrieval_sessions(
      null, 'retrieval-run-' || repeat('a', 32), 'bge-m3-v1-user', 'bge-m3-v1',
      array[1, 0, 0]::double precision[], array['payment']::text[], 10)$$,
  'retrieval_session_search_requires_scope',
  'a missing workspace key is rejected, never treated as a wildcard'
);

-- ---------------------------------------------------------------------------------------
-- R3: session hop
--
-- Seeds are chosen by best fused score per session. With one seed (doc-1, 0.9) and offset 0.3,
-- doc-2 receives (0.3162 - 0.3) * 0.9 = 0.0146 and doc-3 (cosine ~0.01) receives nothing.
-- ---------------------------------------------------------------------------------------
select is(
  (select count(*)::integer from public.search_foundation_retrieval_session_hop(
    'pilot-sesschan1', 'retrieval-run-' || repeat('a', 32), 'bge-m3-v1',
    array['retrieval-unit-' || repeat('1', 32), 'retrieval-unit-' || repeat('3', 32), 'retrieval-unit-' || repeat('4', 32)]::text[],
    array[0.9, 0.4, 0.3]::double precision[], 1, 0.3)),
  1,
  'only the session above the similarity offset receives a hop score'
);

select is(
  (select unit_id || ':' || round(hop_add::numeric, 4)::text from public.search_foundation_retrieval_session_hop(
    'pilot-sesschan1', 'retrieval-run-' || repeat('a', 32), 'bge-m3-v1',
    array['retrieval-unit-' || repeat('1', 32), 'retrieval-unit-' || repeat('3', 32), 'retrieval-unit-' || repeat('4', 32)]::text[],
    array[0.9, 0.4, 0.3]::double precision[], 1, 0.3)),
  'retrieval-unit-' || repeat('3', 32) || ':0.0146',
  'the hop score is max(0, cos(centroids) - offset) * seed score'
);

select is(
  (select count(*)::integer from public.search_foundation_retrieval_session_hop(
    'pilot-sesschan1', 'retrieval-run-' || repeat('a', 32), 'bge-m3-v1',
    array['retrieval-unit-' || repeat('1', 32), 'retrieval-unit-' || repeat('4', 32)]::text[],
    array[0.9, 0.3]::double precision[], 1, -1.0)
   where unit_id = 'retrieval-unit-' || repeat('3', 32)),
  0,
  'the hop never returns a unit the caller did not pass in, so it cannot introduce a candidate'
);

select is(
  (select count(*)::integer from public.search_foundation_retrieval_session_hop(
    'pilot-sesschan1', 'retrieval-run-' || repeat('a', 32), 'bge-m3-v1',
    array['retrieval-unit-' || repeat('1', 32), 'retrieval-unit-' || repeat('3', 32)]::text[],
    array[0.9, 0.4]::double precision[], 1, 0.0)
   where unit_id = 'retrieval-unit-' || repeat('1', 32)),
  0,
  'a seed session is not boosted by itself'
);

select is(
  (select count(*)::integer from public.search_foundation_retrieval_session_hop(
    'pilot-sesschan1', 'retrieval-run-' || repeat('a', 32), 'bge-m3-v1',
    array['retrieval-unit-' || repeat('3', 32), 'retrieval-unit-' || repeat('5', 32)]::text[],
    array[0.9, 0.1]::double precision[], 1, 0.0)
   where unit_id = 'retrieval-unit-' || repeat('5', 32)),
  1,
  'a non-section unit passed in resolves to its document and can receive a hop score'
);

select is(
  (select count(*)::integer from public.search_foundation_retrieval_session_hop(
    'pilot-sesschan1', 'retrieval-run-' || repeat('a', 32), 'bge-m3-v1',
    array['retrieval-unit-' || repeat('1', 32), 'retrieval-unit-' || repeat('9', 32)]::text[],
    array[0.9, 0.9]::double precision[], 2, -1.0)
   where unit_id = 'retrieval-unit-' || repeat('9', 32)),
  0,
  'another tenant unit id passed into this scope is dropped, never scored'
);

select is(
  (select count(*)::integer from public.search_foundation_retrieval_session_hop(
    'pilot-sesschan1', 'retrieval-run-' || repeat('a', 32), 'bge-m3-v1',
    array['retrieval-unit-' || repeat('9', 32)]::text[],
    array[0.9]::double precision[], 1, 0.0)),
  0,
  'an input made only of another tenant unit yields nothing'
);

-- A quarantined unit is invisible to the hop: with u1 quarantined doc-2 is the best-scoring
-- session and becomes the seed, so it can no longer receive a hop score from doc-1.
select * from public.quarantine_foundation_retrieval_unit(
  'pilot-sesschan1', 'retrieval-unit-' || repeat('1', 32), 'session channel fixture', 'fixture');
select is(
  (select count(*)::integer from public.search_foundation_retrieval_session_hop(
    'pilot-sesschan1', 'retrieval-run-' || repeat('a', 32), 'bge-m3-v1',
    array['retrieval-unit-' || repeat('1', 32), 'retrieval-unit-' || repeat('3', 32)]::text[],
    array[0.9, 0.4]::double precision[], 1, 0.0)
   where unit_id = 'retrieval-unit-' || repeat('3', 32)),
  0,
  'a quarantined unit cannot seed the hop'
);

select throws_ok(
  $$select * from public.search_foundation_retrieval_session_hop(
      'pilot-sesschan1', 'retrieval-run-' || repeat('a', 32), 'bge-m3-v1',
      array['retrieval-unit-' || repeat('1', 32)]::text[], array[0.9, 0.1]::double precision[], 1, 0.3)$$,
  'retrieval_session_hop_input_out_of_bounds',
  'parallel input arrays of different lengths are rejected'
);

select throws_ok(
  $$select * from public.search_foundation_retrieval_session_hop(
      'pilot-sesschan1', 'retrieval-run-' || repeat('a', 32), 'bge-m3-v1',
      array['retrieval-unit-' || repeat('1', 32)]::text[], array[-1.0]::double precision[], 1, 0.3)$$,
  'retrieval_session_hop_input_out_of_bounds',
  'a negative fused score is rejected'
);

select throws_ok(
  $$select * from public.search_foundation_retrieval_session_hop(
      'pilot-sesschan1', 'retrieval-run-' || repeat('a', 32), 'bge-m3-v1',
      array['retrieval-unit-' || repeat('1', 32)]::text[], array[0.9]::double precision[], 11, 0.3)$$,
  'retrieval_session_hop_seeds_out_of_bounds',
  'the number of seed sessions is bounded'
);

select throws_ok(
  $$select * from public.search_foundation_retrieval_session_hop(
      'pilot-sesschan1', 'retrieval-run-' || repeat('a', 32), 'bge-m3-v1',
      array['retrieval-unit-' || repeat('1', 32)]::text[], array[0.9]::double precision[], 1, 2.0)$$,
  'retrieval_session_hop_offset_out_of_bounds',
  'a similarity offset outside [-1, 1] is rejected'
);

-- ---------------------------------------------------------------------------------------
-- World-size guard. Tenant 2's run is padded past 5000 units; both RPCs must refuse to scan it.
-- ---------------------------------------------------------------------------------------
insert into public.foundation_retrieval_units (
  unit_id, workspace_key, compile_run_id, unit_type, document_id, document_version_key,
  text, content_digest, search_tokens
)
select 'retrieval-unit-' || lpad(to_hex(g), 32, '0'), 'pilot-sesschan2',
       'retrieval-run-' || repeat('b', 32), 'section', 'doc-pad-' || (g % 10),
       repeat('f', 64), 'user: padding', 'sha256:' || repeat('a', 64), array['padding']
from generate_series(1, 5001) as g;

select throws_ok(
  $$select * from public.search_foundation_retrieval_sessions(
      'pilot-sesschan2', 'retrieval-run-' || repeat('b', 32), 'bge-m3-v1-user', 'bge-m3-v1',
      array[1, 0, 0]::double precision[], array['payment']::text[], 10)$$,
  'retrieval_session_search_world_too_large',
  'a world above the 5000-unit ceiling is refused instead of scanned on the fly'
);

select throws_ok(
  $$select * from public.search_foundation_retrieval_session_hop(
      'pilot-sesschan2', 'retrieval-run-' || repeat('b', 32), 'bge-m3-v1',
      array['retrieval-unit-' || repeat('9', 32)]::text[], array[0.9]::double precision[], 1, 0.3)$$,
  'retrieval_session_hop_world_too_large',
  'the hop refuses an oversized world as well'
);

select * from finish();
rollback;
