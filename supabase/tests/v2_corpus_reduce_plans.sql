-- Stored corpus_reduce plans (migration 20261230020000), on the full chain.
--
-- What it proves on the rehearsal's Postgres: the table has row level security and no policy, clients cannot reach it,
-- and the real derived closure empties a plan naming the deleted document and no other. Workspace deletion removes the
-- row. Compare-and-set and the adapter are in nextjs/lib/v2-corpus-reduce-store.test.ts. Rolled back.
--
-- The auth.users insert bootstraps pilot-c7c7c7c7c7c74c7c (20260920121000).
begin;
select plan(9);

select ok((select relrowsecurity from pg_class where oid = 'public.v2_corpus_reduce_plans'::regclass), 'row level security is on');
select is((select count(*)::integer from pg_policy where polrelid = 'public.v2_corpus_reduce_plans'::regclass), 0, 'with no policy');
select ok(not has_table_privilege('authenticated', 'public.v2_corpus_reduce_plans', 'select, insert, update, delete'), 'a signed-in client cannot reach plans');

insert into auth.users (
  instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at
) values ('00000000-0000-0000-0000-000000000000', 'c7c7c7c7-c7c7-4c7c-8c7c-c7c7c7c7c7c7', 'authenticated', 'authenticated',
  'v2-corpus-plan@example.invalid', '$2a$10$fixture', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now());

insert into public.foundation_intake_admissions (
  workspace_key, document_id, user_id, object_key, requested_bytes, declared_mime_type,
  created_at, updated_at, expires_at, confirmed_at, source_sha256
) values ('pilot-c7c7c7c7c7c74c7c', '0c700000-0000-4000-8000-00000000000a', 'c7c7c7c7-c7c7-4c7c-8c7c-c7c7c7c7c7c7',
  'quarantine/pilot-c7c7c7c7c7c74c7c/0c700000-0000-4000-8000-00000000000a/source', 10, 'application/pdf',
  now(), now(), now() + interval '10 minutes', now(), 'sha256:' || repeat('a', 64));

insert into public.v2_corpus_reduce_plans (workspace_key, corpus_id, plan, digest, shard_count, status)
select 'pilot-c7c7c7c7c7c74c7c', corpus,
  jsonb_build_object('shards', jsonb_build_array(jsonb_build_object('documents',
    jsonb_build_array(jsonb_build_object('documentId', document))))), repeat('0', 32), 1, 'ready'
from (values ('names-it', '0c700000-0000-4000-8000-00000000000a'), ('does-not', '0c700000-0000-4000-8000-00000000000b')) v(corpus, document);

create temp table request as select public.request_customer_source_deletion('pilot-c7c7c7c7c7c74c7c',
  '0c700000-0000-4000-8000-00000000000a', 'c7c7c7c7-c7c7-4c7c-8c7c-c7c7c7c7c7c7', 'sha256:' || repeat('a', 64)) as r;
alter table public.source_deletion_tombstones disable trigger source_deletion_tombstones_append_only;
update public.source_deletion_tombstones set eligible_at = now() - interval '1 minute'
 where workspace_key = 'pilot-c7c7c7c7c7c74c7c';
alter table public.source_deletion_tombstones enable trigger source_deletion_tombstones_append_only;
select lives_ok($$select public.attest_source_deletion_inventory((select r->>'deletionId' from request),
  jsonb_build_array(jsonb_build_object(
    'key', 'quarantine/pilot-c7c7c7c7c7c74c7c/0c700000-0000-4000-8000-00000000000a/source',
    'sha256', 'sha256:' || repeat('a', 64), 'sizeBytes', 10)),
  '[]'::jsonb)$$, 'the inventory is attested');
select is(public.close_source_deletion_derived()->>'status', 'recorded', 'the closure runs');
select results_eq(
  $$select corpus_id, status, version, plan is null from public.v2_corpus_reduce_plans
    where workspace_key = 'pilot-c7c7c7c7c7c74c7c' order by corpus_id$$,
  $$values ('does-not', 'ready', 1, false), ('names-it', 'invalidated', 2, true)$$,
  'only the plan naming the deleted document is emptied');

select lives_ok($$select public.delete_v2_data_for_workspace('pilot-c7c7c7c7c7c74c7c')$$, 'the workspace sweep runs');
select is((select count(*)::integer from public.v2_corpus_reduce_plans where workspace_key = 'pilot-c7c7c7c7c7c74c7c'), 0,
  'no plan of the workspace remains');
select ok(not has_function_privilege('service_role', 'public.sweep_v2_corpus_plans_on_derived_purge()', 'execute'),
  'the source sweep runs only from its trigger');

select * from finish();
rollback;
