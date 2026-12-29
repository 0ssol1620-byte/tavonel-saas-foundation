-- The chunked retrieval-index build state (migration 20261229160000).
begin;
select plan(13);

insert into auth.users (
  instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at
) values (
  '00000000-0000-0000-0000-000000000000',
  '77777777-7777-4777-8777-777777777777',
  'authenticated', 'authenticated', 'retrieval-build-fixture@example.invalid', '$2a$10$fixture', now(),
  '{"provider":"email","providers":["email"]}', '{}', now(), now()
);

select is(
  public.promote_foundation_candidate(
    'pilot-buildtest0001', 'collection-cccccccccccccccccccccccccccccccc',
    'sha256:7777777777777777777777777777777777777777777777777777777777777777',
    'immutable/pilot-buildtest0001/pilot-buildtest0001/collections/collection-cccccccccccccccccccccccccccccccc/7777777777777777777777777777777777777777777777777777777777777777/candidate-world.json',
    'ws_candidate_build_1',
    'sha256:8888888888888888888888888888888888888888888888888888888888888888',
    '77777777-7777-4777-8777-777777777777', null, 'Fixture world for the build state'
  ) ->> 'status',
  'active',
  'the fixture world is promoted and active'
);

insert into public.foundation_retrieval_profiles (
  id, workspace_key, views, embedding, lexical, fusion, index_backend, index_metric,
  profile_digest, created_by
) values (
  'bge-m3-v1', 'pilot-buildtest0001', array['section'],
  '{"provider":"huggingface","model":"BAAI/bge-m3","revision":"fixture","dimension":3,"normalize":true}',
  '{"backend":"postgres_fts"}', '{"algorithm":"rrf","k":60}', 'pgvector', 'cosine',
  'sha256:9999999999999999999999999999999999999999999999999999999999999999',
  '77777777-7777-4777-8777-777777777777'
);

insert into public.foundation_retrieval_compile_runs (
  run_id, workspace_key, collection_id, world_manifest_digest, retrieval_profile_id, status
) values (
  'retrieval-run-' || repeat('1', 32), 'pilot-buildtest0001', 'collection-cccccccccccccccccccccccccccccccc',
  'sha256:7777777777777777777777777777777777777777777777777777777777777777', 'bge-m3-v1', 'running'
);

select ok(
  (select relrowsecurity from pg_class where oid = 'public.retrieval_index_build_state'::regclass),
  'row level security is on'
);
select table_privs_are('public', 'retrieval_index_build_state', 'anon', array[]::text[]);
select table_privs_are('public', 'retrieval_index_build_state', 'authenticated', array[]::text[]);
select table_privs_are('public', 'retrieval_index_build_state', 'service_role', array['SELECT', 'INSERT', 'UPDATE']::text[]);

select throws_ok(
  $$insert into public.retrieval_index_build_state (workspace_key, run_id, collection_id, cursor, total_units, batch_size)
    values ('pilot-buildtest0001', 'retrieval-run-' || repeat('1', 32), 'collection-cccccccccccccccccccccccccccccccc',
      '{}'::jsonb, 10, 128)$$,
  '23514', null, 'a cursor without a plan digest and offset is refused'
);
select throws_ok(
  $$insert into public.retrieval_index_build_state (workspace_key, run_id, collection_id, cursor, total_units, batch_size)
    values ('pilot-buildtest0001', 'retrieval-run-' || repeat('2', 32), 'collection-cccccccccccccccccccccccccccccccc',
      jsonb_build_object('planDigest', 'sha256:' || repeat('a', 64), 'nextOffset', 0), 10, 128)$$,
  '23503', null, 'a row cannot exist without its compile run'
);
select lives_ok(
  $$insert into public.retrieval_index_build_state (workspace_key, run_id, collection_id, cursor, total_units, batch_size)
    values ('pilot-buildtest0001', 'retrieval-run-' || repeat('1', 32), 'collection-cccccccccccccccccccccccccccccccc',
      jsonb_build_object('planDigest', 'sha256:' || repeat('a', 64), 'nextOffset', 0), 10, 128)$$,
  'a new build row is accepted'
);
select throws_ok(
  $$update public.retrieval_index_build_state set state = 'ready' where workspace_key = 'pilot-buildtest0001'$$,
  '23514', null, 'ready needs every unit completed'
);
select throws_ok(
  $$update public.retrieval_index_build_state set lease_owner = 'turn' where workspace_key = 'pilot-buildtest0001'$$,
  '23514', null, 'a lease owner needs an expiry'
);
select throws_ok(
  $$update public.retrieval_index_build_state set state = 'failed' where workspace_key = 'pilot-buildtest0001'$$,
  '23514', null, 'a failed build names its error'
);
select lives_ok(
  $$delete from public.foundation_retrieval_compile_runs where workspace_key = 'pilot-buildtest0001'$$,
  'deleting the compile run succeeds'
);
select is_empty(
  $$select 1 from public.retrieval_index_build_state where workspace_key = 'pilot-buildtest0001'$$,
  'and takes its build row with it'
);

select * from finish();
rollback;
