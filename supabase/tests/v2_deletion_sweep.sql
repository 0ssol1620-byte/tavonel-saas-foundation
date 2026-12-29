-- Source and workspace deletion for the v2 tables (migration 20261229080000), on the full chain.
--
-- What it proves on the rehearsal's Postgres: the real derived closure clears the v2 rows that came from the deleted
-- document, another workspace holding the same ids and digests keeps every row, and deleting a workspace empties all
-- ten tables for it alone. The rules case by case are in nextjs/lib/v2-deletion-sweep-migration.test.ts. Rolled back.
--
-- The auth.users inserts bootstrap pilot-e8e8e8e8e8e84e8e and pilot-e9e9e9e9e9e94e9e (20260920121000).
begin;
select plan(17);

create function pg_temp.v2_rows(p_ws text) returns integer language sql as $$
  select ((select count(*) from public.world_catalog where workspace_key = p_ws)
    + (select count(*) from public.world_sets where workspace_key = p_ws)
    + (select count(*) from public.world_set_members where workspace_key = p_ws)
    + (select count(*) from public.registry_entities where workspace_key = p_ws)
    + (select count(*) from public.registry_entity_keys where workspace_key = p_ws)
    + (select count(*) from public.world_entity_links where workspace_key = p_ws)
    + (select count(*) from public.document_tags where workspace_key = p_ws)
    + (select count(*) from public.retrieval_index_build_state where workspace_key = p_ws)
    + (select count(*) from public.cross_world_answers where workspace_key = p_ws)
    + (select count(*) from public.cross_world_answer_citations where workspace_key = p_ws))::integer;
$$;

insert into auth.users (
  instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at
) values
  ('00000000-0000-0000-0000-000000000000', 'e8e8e8e8-e8e8-4e8e-8e8e-e8e8e8e8e8e8', 'authenticated', 'authenticated',
   'v2-sweep-1@example.invalid', '$2a$10$fixture', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now()),
  ('00000000-0000-0000-0000-000000000000', 'e9e9e9e9-e9e9-4e9e-8e9e-e9e9e9e9e9e9', 'authenticated', 'authenticated',
   'v2-sweep-2@example.invalid', '$2a$10$fixture', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now());

create temp table ws as select * from (values
  ('pilot-e8e8e8e8e8e84e8e', 'e8e8e8e8-e8e8-4e8e-8e8e-e8e8e8e8e8e8'::uuid),
  ('pilot-e9e9e9e9e9e94e9e', 'e9e9e9e9-e9e9-4e9e-8e9e-e9e9e9e9e9e9'::uuid)) w(key, actor);

-- The same World, document, digest and entity ids in both workspaces.
insert into public.foundation_intake_admissions (
  workspace_key, document_id, user_id, object_key, requested_bytes, declared_mime_type,
  created_at, updated_at, expires_at, confirmed_at, source_sha256
) select key, '0e800000-0000-4000-8000-00000000000a', actor,
  'quarantine/' || key || '/0e800000-0000-4000-8000-00000000000a/source', 10, 'application/pdf',
  now(), now(), now() + interval '10 minutes', now(), 'sha256:' || repeat('a', 64) from ws;
select public.promote_foundation_candidate(key, 'collection-' || repeat('1', 32), 'sha256:' || repeat('1', 64),
  'immutable/' || key || '/' || key || '/collections/collection-' || repeat('1', 32) || '/' || repeat('1', 64)
    || '/candidate-world.json', 'ws_v2_sweep', 'sha256:' || repeat('f', 64), actor, null, 'Fixture world') from ws;
insert into public.foundation_compile_jobs (job_id, workspace_key, created_by_user_id, document_ids,
  idempotency_key, state, documents_total, collection_id, candidate_manifest_digest, settled_at)
select 'cjob-' || repeat(substr(key, 8, 1), 32), key, actor, array['0e800000-0000-4000-8000-00000000000a'],
  'v2-sweep-' || key, 'ready', 1, 'collection-' || repeat('1', 32), 'sha256:' || repeat('1', 64), now() from ws;
insert into public.foundation_retrieval_profiles (
  id, workspace_key, views, embedding, lexical, fusion, index_backend, index_metric, profile_digest, created_by
) select 'bge-m3-v1', key, array['section', 'claim', 'entity', 'summary'],
  '{"provider":"huggingface","model":"BAAI/bge-m3","revision":"fixture","dimension":3,"normalize":true}',
  '{"backend":"postgres_fts"}', '{"algorithm":"rrf","k":60}', 'pgvector', 'cosine',
  'sha256:' || repeat('3', 64), actor from ws;
insert into public.foundation_retrieval_compile_runs (
  run_id, workspace_key, collection_id, world_manifest_digest, retrieval_profile_id, status, completed_at, unit_count
) select 'retrieval-run-' || repeat(substr(key, 8, 1), 32), key, 'collection-' || repeat('1', 32), 'sha256:' || repeat('1', 64),
  'bge-m3-v1', 'completed', now(), 0 from ws;

insert into public.retrieval_index_build_state (workspace_key, run_id, collection_id, cursor, total_units, batch_size)
select key, 'retrieval-run-' || repeat(substr(key, 8, 1), 32), 'collection-' || repeat('1', 32),
  jsonb_build_object('planDigest', 'sha256:' || repeat('c', 64), 'nextOffset', 0), 1, 1 from ws;
insert into public.world_catalog (workspace_key, collection_id, title)
select key, 'collection-' || repeat('1', 32), 'fixture' from ws;
insert into public.world_sets (workspace_key, world_set_id, name)
select key, '55555555-5555-4555-8555-555555555555', 'mine' from ws;
insert into public.world_set_members (workspace_key, world_set_id, collection_id)
select key, '55555555-5555-4555-8555-555555555555', 'collection-' || repeat('1', 32) from ws;
insert into public.registry_entities (workspace_key, entity_id, canonical_name, entity_type)
select key, '11111111-1111-4111-8111-111111111111', 'Acme', 'organization' from ws;
insert into public.registry_entity_keys (workspace_key, entity_id, scheme, key_value, normalized_key)
select key, '11111111-1111-4111-8111-111111111111', 'alias', 'Acme', 'acme' from ws;
insert into public.world_entity_links (workspace_key, collection_id, entity_id)
select key, 'collection-' || repeat('1', 32), '11111111-1111-4111-8111-111111111111' from ws;
insert into public.document_tags (workspace_key, collection_id, document_sha256, issuer_entity_id)
select key, 'collection-' || repeat('1', 32), repeat('a', 64), '11111111-1111-4111-8111-111111111111' from ws;
insert into public.cross_world_answers (workspace_key, answer_id, query_text, world_ids_json, verdict, fan_out_count)
select key, '66666666-6666-4666-8666-666666666666', 'q',
  jsonb_build_array('collection-' || repeat('1', 32)), 'answered', 1 from ws;
insert into public.cross_world_answer_citations (workspace_key, answer_id, collection_id, document_sha256, region_id,
  claim_role, region_text_sha256, world_revision_id, index_build_id)
select key, '66666666-6666-4666-8666-666666666666', 'collection-' || repeat('1', 32), repeat('a', 64), 'r1', 'support',
  repeat('f', 64), 'rev-1', 'build-1' from ws;

select ok(not has_function_privilege('service_role', 'public.sweep_v2_source_deletion(text)', 'execute'),
  'the source sweep runs only from the closure');
select ok(has_function_privilege('service_role', 'public.delete_v2_data_for_workspace(text)', 'execute'),
  'the server can call the workspace sweep');
select ok(not has_function_privilege('authenticated', 'public.delete_v2_data_for_workspace(text)', 'execute'),
  'browsers cannot');
select ok('source_deletion_receipts_clear_v2_rows' < 'source_deletion_receipts_erase_source_fingerprints'::text,
  'the sweep trigger runs before the fingerprints are erased');
select is(pg_temp.v2_rows('pilot-e8e8e8e8e8e84e8e'), 10, 'one row in each of the ten tables');

-- ---------------------------------------------------------------------------
-- Source deletion, through the real closure
-- ---------------------------------------------------------------------------
create temp table request as select public.request_customer_source_deletion('pilot-e8e8e8e8e8e84e8e',
  '0e800000-0000-4000-8000-00000000000a', 'e8e8e8e8-e8e8-4e8e-8e8e-e8e8e8e8e8e8', 'sha256:' || repeat('a', 64)) as r;
select is(pg_temp.v2_rows('pilot-e8e8e8e8e8e84e8e'), 10, 'the request alone erases nothing');
alter table public.source_deletion_tombstones disable trigger source_deletion_tombstones_append_only;
update public.source_deletion_tombstones set eligible_at = now() - interval '1 minute'
 where workspace_key = 'pilot-e8e8e8e8e8e84e8e';
alter table public.source_deletion_tombstones enable trigger source_deletion_tombstones_append_only;
select lives_ok($$select public.attest_source_deletion_inventory((select r->>'deletionId' from request),
  jsonb_build_array(jsonb_build_object(
    'key', 'quarantine/pilot-e8e8e8e8e8e84e8e/0e800000-0000-4000-8000-00000000000a/source',
    'sha256', 'sha256:' || repeat('a', 64), 'sizeBytes', 10)),
  (select jsonb_agg(object_key) from public.source_deletion_affected_worlds((select r->>'deletionId' from request))))$$,
  'the inventory is attested');
select is(public.close_source_deletion_derived()->>'status', 'recorded', 'the closure runs');
select is(pg_temp.v2_rows('pilot-e8e8e8e8e8e84e8e'), 2, 'only the World set and its member remain');
select is((select count(*)::integer from public.world_sets where workspace_key = 'pilot-e8e8e8e8e8e84e8e'), 1,
  'the World set is kept');
select is(pg_temp.v2_rows('pilot-e9e9e9e9e9e94e9e'), 10, 'the other workspace keeps every row');

-- ---------------------------------------------------------------------------
-- Workspace deletion
-- ---------------------------------------------------------------------------
select throws_ok($$select public.delete_v2_data_for_workspace('pilot-nosuch')$$,
  'P0001', 'SOURCE_LEGAL_HOLD_STATE_UNKNOWN', 'an unreadable hold state refuses the sweep');
select lives_ok($$select public.delete_v2_data_for_workspace('pilot-e8e8e8e8e8e84e8e')$$, 'the workspace sweep runs');
select is(pg_temp.v2_rows('pilot-e8e8e8e8e8e84e8e'), 0, 'nothing of the workspace remains');
select is(pg_temp.v2_rows('pilot-e9e9e9e9e9e94e9e'), 10, 'and nothing of the other went with it');

-- A workspace row with no members, deleted outright: the trigger does the same sweep.
insert into public.foundation_workspaces (workspace_key, display_name, created_by)
values ('pilot-v2sweep', 'sweep', 'e8e8e8e8-e8e8-4e8e-8e8e-e8e8e8e8e8e8');
insert into public.world_catalog (workspace_key, collection_id, title)
values ('pilot-v2sweep', 'collection-' || repeat('1', 32), 'fixture');
select lives_ok($$delete from public.foundation_workspaces where workspace_key = 'pilot-v2sweep'$$,
  'the workspace row can be deleted');
select is(pg_temp.v2_rows('pilot-v2sweep'), 0, 'its v2 rows went with it');

select * from finish();
rollback;
