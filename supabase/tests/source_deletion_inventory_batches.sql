-- WO-LI-3: the batched deletion inventory. One workspace, one tombstone, a source inventoried in
-- two batches. Every refusal path is reached with a real call, and the last assertions measure
-- what the seal enables: nothing is claimable before it, the batched objects are claimable after.
--
-- Runs inside one rolled-back transaction, so the suite passes unchanged when it is run again after
-- the repair migrations are replayed.
begin;
select plan(23);

insert into auth.users (
  instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at
) values (
  '00000000-0000-0000-0000-000000000000',
  'b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1',
  'authenticated', 'authenticated', 'deletion-batches@example.invalid', '$2a$10$fixture', now(),
  '{"provider":"email","providers":["email"]}', '{}', now(), now()
);

insert into public.enterprise_organizations (organization_id, name, slug, created_by) values
  ('0b000000-0000-4000-8000-000000000001', 'Batches One', 'deletion-batches-one', 'b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1');
insert into public.enterprise_workspaces (workspace_key, organization_id, display_name) values
  ('pilot-bat1', '0b000000-0000-4000-8000-000000000001', 'Batches One');
insert into public.enterprise_governance_policies
  (organization_id, deleted_object_grace_days, legal_hold_enabled, updated_by) values
  ('0b000000-0000-4000-8000-000000000001', 0, false, 'b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1');
insert into public.foundation_oauth_connections (
  oauth_connection_id, workspace_key, provider, display_name, provider_account_id,
  granted_scopes, client_secret_reference, refresh_token_reference, created_by, updated_by
) values
  ('0c0b0000-0000-4000-8000-000000000001', 'pilot-bat1', 'google_drive', 'Drive Batches', 'acct-bat1',
   array['drive.readonly'], 'vault://fixture/client', 'vault://fixture/refresh',
   'b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1', 'b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1');

insert into public.connector_document_bindings (
  source_version_id, source_id, workspace_key, oauth_connection_id, provider,
  native_id, provider_revision, document_id, content_sha256, byte_length, mime_type
) values
  ('sv-' || repeat('1', 64), 'src-' || repeat('a', 64), 'pilot-bat1', '0c0b0000-0000-4000-8000-000000000001',
   'google_drive', 'native-bat1', 'rev-1', '0d0b0000-0000-4000-8000-000000000001',
   'sha256:' || repeat('1', 64), 11, 'text/plain');

select public.request_connector_source_deletion('pilot-bat1', 'src-' || repeat('a', 64),
  '0c0b0000-0000-4000-8000-000000000001', 'google_drive', 'provider_deleted');

-- Quiescence is re-checked by every batch, not only by the candidate read.
insert into public.foundation_jobs (job_id, workspace_key, job_type, state, idempotency_key, created_by)
values ('job-' || repeat('b', 32), 'pilot-bat1', 'source_import', 'leased', 'import-leased-bat1',
  'b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1');

select is(
  public.source_deletion_inventory_progress(
    (select deletion_id from public.source_deletion_tombstones where workspace_key = 'pilot-bat1'))
    ->> 'batchCount',
  '0',
  'a deletion with no batch reports none, so a worker starts from the first page'
);

select throws_ok(
  $$ select public.record_source_deletion_inventory_batch(
       (select deletion_id from public.source_deletion_tombstones where workspace_key = 'pilot-bat1'),
       0,
       jsonb_build_array(jsonb_build_object(
         'key', 'quarantine/pilot-bat1/0d0b0000-0000-4000-8000-000000000001/parts/part-0001.pdf',
         'sha256', 'sha256:' || repeat('2', 64), 'sizeBytes', 10)),
       'sha256:' || repeat('3', 64), null::text, 'sha256:' || repeat('c', 64),
       '{"scan":0,"after":"x"}'::jsonb) $$,
  'SOURCE_DELETION_INVENTORY_NOT_QUIESCENT',
  'a batch re-checks that no producer can still write another artifact'
);
update public.foundation_jobs set state = 'succeeded', completed_at = now()
 where job_id = 'job-' || repeat('b', 32);

select is(
  public.record_source_deletion_inventory_batch(
    (select deletion_id from public.source_deletion_tombstones where workspace_key = 'pilot-bat1'),
    0,
    jsonb_build_array(
      jsonb_build_object(
        'key', 'quarantine/pilot-bat1/0d0b0000-0000-4000-8000-000000000001/parts/part-0001.pdf',
        'sha256', 'sha256:' || repeat('2', 64), 'sizeBytes', 10),
      jsonb_build_object(
        'key', 'quarantine/pilot-bat1/0d0b0000-0000-4000-8000-000000000001/parts/part-0002.pdf',
        'sha256', 'sha256:' || repeat('4', 64), 'sizeBytes', 12)),
    'sha256:' || repeat('3', 64), null, 'sha256:' || repeat('c', 64),
    '{"scan":0,"after":"x"}'::jsonb),
  jsonb_build_object('status', 'recorded', 'batchIndex', 0, 'objectCount', 2),
  'the first batch is recorded durably'
);

select is(
  public.record_source_deletion_inventory_batch(
    (select deletion_id from public.source_deletion_tombstones where workspace_key = 'pilot-bat1'),
    0,
    jsonb_build_array(
      jsonb_build_object(
        'key', 'quarantine/pilot-bat1/0d0b0000-0000-4000-8000-000000000001/parts/part-0001.pdf',
        'sha256', 'sha256:' || repeat('2', 64), 'sizeBytes', 10),
      jsonb_build_object(
        'key', 'quarantine/pilot-bat1/0d0b0000-0000-4000-8000-000000000001/parts/part-0002.pdf',
        'sha256', 'sha256:' || repeat('4', 64), 'sizeBytes', 12)),
    'sha256:' || repeat('3', 64), null, 'sha256:' || repeat('c', 64),
    '{"scan":0,"after":"x"}'::jsonb)->>'status',
  'replayed',
  'duplicate delivery of a recorded batch replays and writes nothing'
);

select throws_ok(
  $$ select public.record_source_deletion_inventory_batch(
       (select deletion_id from public.source_deletion_tombstones where workspace_key = 'pilot-bat1'),
       0,
       jsonb_build_array(jsonb_build_object(
         'key', 'quarantine/pilot-bat1/0d0b0000-0000-4000-8000-000000000001/parts/part-0009.pdf',
         'sha256', 'sha256:' || repeat('2', 64), 'sizeBytes', 10)),
       'sha256:' || repeat('9', 64), null::text, 'sha256:' || repeat('8', 64),
       '{"scan":0,"after":"x"}'::jsonb) $$,
  'SOURCE_DELETION_INVENTORY_BATCH_CONFLICT',
  'a different batch at an index already recorded is a conflict, never an overwrite'
);

select throws_ok(
  $$ select public.record_source_deletion_inventory_batch(
       (select deletion_id from public.source_deletion_tombstones where workspace_key = 'pilot-bat1'),
       2,
       jsonb_build_array(jsonb_build_object(
         'key', 'immutable/pilot-bat1/pilot-bat1/0d0b0000-0000-4000-8000-000000000001/ocr.json',
         'sha256', 'sha256:' || repeat('5', 64), 'sizeBytes', 20)),
       'sha256:' || repeat('6', 64), 'sha256:' || repeat('c', 64), 'sha256:' || repeat('d', 64),
       '{"scan":1,"after":"x"}'::jsonb) $$,
  'SOURCE_DELETION_INVENTORY_BATCH_OUT_OF_ORDER',
  'a batch that skips an index is refused: batches are contiguous from zero'
);

select throws_ok(
  $$ select public.record_source_deletion_inventory_batch(
       (select deletion_id from public.source_deletion_tombstones where workspace_key = 'pilot-bat1'),
       1,
       jsonb_build_array(jsonb_build_object(
         'key', 'immutable/pilot-bat1/pilot-bat1/0d0b0000-0000-4000-8000-000000000001/ocr.json',
         'sha256', 'sha256:' || repeat('5', 64), 'sizeBytes', 20)),
       'sha256:' || repeat('6', 64), 'sha256:' || repeat('f', 64), 'sha256:' || repeat('d', 64),
       '{"scan":1,"after":"x"}'::jsonb) $$,
  'SOURCE_DELETION_INVENTORY_CHAIN_MISMATCH',
  'a batch whose previous chain is not the recorded one is refused'
);

select throws_ok(
  $$ select public.record_source_deletion_inventory_batch(
       (select deletion_id from public.source_deletion_tombstones where workspace_key = 'pilot-bat1'),
       1,
       jsonb_build_array(jsonb_build_object(
         'key', 'quarantine/pilot-other1/0d0b0000-0000-4000-8000-000000000001/parts/part-0001.pdf',
         'sha256', 'sha256:' || repeat('5', 64), 'sizeBytes', 20)),
       'sha256:' || repeat('6', 64), 'sha256:' || repeat('c', 64), 'sha256:' || repeat('d', 64),
       '{"scan":1,"after":"x"}'::jsonb) $$,
  'SOURCE_DELETION_INVENTORY_OBJECT_OUT_OF_SCOPE',
  'another tenant''s object in a batch is refused'
);

select throws_ok(
  $$ select public.record_source_deletion_inventory_batch(
       (select deletion_id from public.source_deletion_tombstones where workspace_key = 'pilot-bat1'),
       1,
       jsonb_build_array(jsonb_build_object(
         'key', 'quarantine/pilot-bat1/0d0b0000-0000-4000-8000-000000000001/parts/part-0001.pdf',
         'sha256', 'sha256:' || repeat('2', 64), 'sizeBytes', 10)),
       'sha256:' || repeat('6', 64), 'sha256:' || repeat('c', 64), 'sha256:' || repeat('d', 64),
       '{"scan":1,"after":"x"}'::jsonb) $$,
  'SOURCE_DELETION_INVENTORY_DUPLICATE_KEY',
  'a key an earlier batch already holds is a listing that moved, and is refused'
);

select throws_ok(
  $$ select public.record_source_deletion_inventory_batch(
       (select deletion_id from public.source_deletion_tombstones where workspace_key = 'pilot-bat1'),
       1,
       (select jsonb_agg(jsonb_build_object(
          'key', 'quarantine/pilot-bat1/0d0b0000-0000-4000-8000-000000000001/many/' || n,
          'sha256', 'sha256:' || repeat('7', 64), 'sizeBytes', 1))
          from generate_series(1, 129) as n),
       'sha256:' || repeat('6', 64), 'sha256:' || repeat('c', 64), 'sha256:' || repeat('d', 64),
       '{"scan":1,"after":"x"}'::jsonb) $$,
  'SOURCE_DELETION_INVENTORY_INVALID',
  'a batch past the 128-object bound is refused rather than truncated'
);

select is(
  public.record_source_deletion_inventory_batch(
    (select deletion_id from public.source_deletion_tombstones where workspace_key = 'pilot-bat1'),
    1,
    jsonb_build_array(
      jsonb_build_object(
        'key', 'immutable/pilot-bat1/pilot-bat1/0d0b0000-0000-4000-8000-000000000001/ocr.json',
        'sha256', 'sha256:' || repeat('5', 64), 'sizeBytes', 20),
      jsonb_build_object(
        'key', 'immutable/pilot-bat1/pilot-bat1/0d0b0000-0000-4000-8000-000000000001/parts-manifest.json',
        'sha256', 'sha256:' || repeat('a', 64), 'sizeBytes', 30)),
    'sha256:' || repeat('6', 64), 'sha256:' || repeat('c', 64), 'sha256:' || repeat('d', 64),
    '{"scan":1,"after":"y"}'::jsonb),
  jsonb_build_object('status', 'recorded', 'batchIndex', 1, 'objectCount', 2),
  'the second batch continues from the first one''s chain'
);

select is(
  public.source_deletion_inventory_progress(
    (select deletion_id from public.source_deletion_tombstones where workspace_key = 'pilot-bat1'))
    - 'attested',
  jsonb_build_object(
    'batchCount', 2, 'objectCount', 4, 'totalBytes', 72,
    'chainSha256', 'sha256:' || repeat('d', 64), 'nextCursor', '{"scan":1,"after":"y"}'::jsonb),
  'a resumed worker reads where it stopped: two batches, four objects, the last chain and cursor'
);

-- Nothing is purgeable until the seal.
select is(
  (select count(*)::integer from public.claim_source_deletion_sweep(1)),
  0,
  'recorded batches are not an attestation: nothing is claimable yet'
);
select is(
  (select count(*)::integer from public.source_deletion_objects
    where object_key in (
      'quarantine/pilot-bat1/0d0b0000-0000-4000-8000-000000000001/parts/part-0001.pdf',
      'immutable/pilot-bat1/pilot-bat1/0d0b0000-0000-4000-8000-000000000001/ocr.json')),
  0,
  'recording batches enqueued no object for the purge'
);

select throws_ok(
  $$ select public.finalize_source_deletion_inventory_batches(
       (select deletion_id from public.source_deletion_tombstones where workspace_key = 'pilot-bat1'),
       2, 5, 'sha256:' || repeat('d', 64), '[]'::jsonb) $$,
  'SOURCE_DELETION_INVENTORY_BATCH_COUNT_MISMATCH',
  'the seal refuses a count the durable batches do not add up to'
);
select throws_ok(
  $$ select public.finalize_source_deletion_inventory_batches(
       (select deletion_id from public.source_deletion_tombstones where workspace_key = 'pilot-bat1'),
       2, 4, 'sha256:' || repeat('e', 64), '[]'::jsonb) $$,
  'SOURCE_DELETION_INVENTORY_CHAIN_MISMATCH',
  'the seal refuses a listing chain that is not the last batch''s'
);

select is(
  public.finalize_source_deletion_inventory_batches(
    (select deletion_id from public.source_deletion_tombstones where workspace_key = 'pilot-bat1'),
    2, 4, 'sha256:' || repeat('d', 64), '[]'::jsonb) - 'manifestSha256',
  jsonb_build_object('status', 'recorded', 'artifactCount', 4),
  'the seal records one attestation for all four objects'
);
select is(
  (select count(*)::integer from public.source_deletion_inventory_attestations
    where workspace_key = 'pilot-bat1' and artifact_count = 4
      and attestation_kind = 'complete_r2_prefix_inventory_v1'),
  1,
  'exactly one attestation, of the same kind the single path writes'
);
select is(
  (select count(*)::integer from public.source_deletion_objects
    where object_key in (
      'quarantine/pilot-bat1/0d0b0000-0000-4000-8000-000000000001/parts/part-0001.pdf',
      'quarantine/pilot-bat1/0d0b0000-0000-4000-8000-000000000001/parts/part-0002.pdf',
      'immutable/pilot-bat1/pilot-bat1/0d0b0000-0000-4000-8000-000000000001/ocr.json',
      'immutable/pilot-bat1/pilot-bat1/0d0b0000-0000-4000-8000-000000000001/parts-manifest.json')),
  4,
  'the seal enqueued every batched object for the existing per-object purge'
);
select is(
  public.finalize_source_deletion_inventory_batches(
    (select deletion_id from public.source_deletion_tombstones where workspace_key = 'pilot-bat1'),
    2, 4, 'sha256:' || repeat('d', 64), '[]'::jsonb)->>'status',
  'replayed',
  'sealing twice replays the same manifest'
);

select throws_ok(
  $$ select public.record_source_deletion_inventory_batch(
       (select deletion_id from public.source_deletion_tombstones where workspace_key = 'pilot-bat1'),
       2,
       jsonb_build_array(jsonb_build_object(
         'key', 'immutable/pilot-bat1/pilot-bat1/0d0b0000-0000-4000-8000-000000000001/late.json',
         'sha256', 'sha256:' || repeat('5', 64), 'sizeBytes', 20)),
       'sha256:' || repeat('6', 64), 'sha256:' || repeat('d', 64), 'sha256:' || repeat('e', 64),
       '{"scan":1,"after":"z"}'::jsonb) $$,
  'SOURCE_DELETION_INVENTORY_ALREADY_ATTESTED',
  'no batch can be added once the inventory is sealed'
);

select is(
  (select count(*)::integer from public.claim_source_deletion_sweep(1)),
  1,
  'after the seal the purge can claim an object'
);

select is(
  has_table_privilege('service_role', 'public.source_deletion_inventory_batches', 'INSERT')
    or has_table_privilege('service_role', 'public.source_deletion_inventory_batch_objects', 'DELETE'),
  false,
  'the worker role cannot write the batch tables except through the functions'
);

select * from finish();
rollback;
