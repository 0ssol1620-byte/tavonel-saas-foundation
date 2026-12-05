-- WO-LI-3: the batched deletion inventory. Four workspaces, four tombstones, each reaching the
-- paths it must reach with a real call:
--   pilot-bat1  a source inventoried in two batches and sealed; every refusal on the way
--   pilot-bat2  an artifact registration whose PUT may still land: the seal and every batch refuse
--   pilot-bat3  a listing that changed under the scan: restarts, backoff, exhaustion, owner state
--   pilot-bat4  a structural refusal (over the bound): the scan ends at once with its cause
-- The last assertions of pilot-bat1 measure what the seal enables: nothing is claimable before it,
-- the batched objects are claimable after.
--
-- Runs inside one rolled-back transaction, so the suite passes unchanged when it is run again after
-- the repair migrations are replayed (nothing it creates survives either pass).
begin;
select plan(57);

insert into auth.users (
  instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at
) values (
  '00000000-0000-0000-0000-000000000000',
  'b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1',
  'authenticated', 'authenticated', 'deletion-batches@example.invalid', '$2a$10$fixture', now(),
  '{"provider":"email","providers":["email"]}', '{}', now(), now()
);

insert into public.enterprise_organizations (organization_id, name, slug, created_by)
select ('0b000000-0000-4000-8000-00000000000' || n)::uuid, 'Batches ' || n, 'deletion-batches-' || n,
       'b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1'
  from generate_series(1, 4) as n;
insert into public.enterprise_workspaces (workspace_key, organization_id, display_name)
select 'pilot-bat' || n, ('0b000000-0000-4000-8000-00000000000' || n)::uuid, 'Batches ' || n
  from generate_series(1, 4) as n;
insert into public.enterprise_governance_policies
  (organization_id, deleted_object_grace_days, legal_hold_enabled, updated_by)
select ('0b000000-0000-4000-8000-00000000000' || n)::uuid, 0, false, 'b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1'
  from generate_series(1, 4) as n;
insert into public.foundation_oauth_connections (
  oauth_connection_id, workspace_key, provider, display_name, provider_account_id,
  granted_scopes, client_secret_reference, refresh_token_reference, created_by, updated_by
)
select ('0c0b0000-0000-4000-8000-00000000000' || n)::uuid, 'pilot-bat' || n, 'google_drive', 'Drive Batches ' || n,
       'acct-bat' || n, array['drive.readonly'], 'vault://fixture/client', 'vault://fixture/refresh',
       'b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1', 'b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1'
  from generate_series(1, 4) as n;

-- One bound document per workspace; the source ids are 'src-' + 64 of a, b, c.
insert into public.connector_document_bindings (
  source_version_id, source_id, workspace_key, oauth_connection_id, provider,
  native_id, provider_revision, document_id, content_sha256, byte_length, mime_type
)
select 'sv-' || repeat(n::text, 64), 'src-' || repeat(chr(96 + n), 64), 'pilot-bat' || n,
       ('0c0b0000-0000-4000-8000-00000000000' || n)::uuid, 'google_drive', 'native-bat' || n, 'rev-1',
       ('0d0b0000-0000-4000-8000-00000000000' || n)::uuid, 'sha256:' || repeat(n::text, 64), 11, 'text/plain'
  from generate_series(1, 4) as n;

select public.request_connector_source_deletion('pilot-bat' || n, 'src-' || repeat(chr(96 + n), 64),
  ('0c0b0000-0000-4000-8000-00000000000' || n)::uuid, 'google_drive', 'provider_deleted')
  from generate_series(1, 4) as n;

-- =============================================================================================
-- pilot-bat1
-- =============================================================================================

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
       0, 0,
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
    0, 0,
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
    0, 0,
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
       0, 0,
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
       0, 2,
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
       0, 1,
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
       0, 1,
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
       0, 1,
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
       0, 1,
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
    0, 1,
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
    - 'attested' - 'notBefore',
  jsonb_build_object(
    'generation', 0, 'exhausted', false,
    'batchCount', 2, 'objectCount', 4, 'totalBytes', 72,
    'chainSha256', 'sha256:' || repeat('d', 64), 'nextCursor', '{"scan":1,"after":"y"}'::jsonb),
  'a resumed worker reads where it stopped: generation 0, two batches, four objects, the last chain and cursor'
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
       0, 2, 5, 'sha256:' || repeat('d', 64), '[]'::jsonb) $$,
  'SOURCE_DELETION_INVENTORY_BATCH_COUNT_MISMATCH',
  'the seal refuses a count the durable batches do not add up to'
);
select throws_ok(
  $$ select public.finalize_source_deletion_inventory_batches(
       (select deletion_id from public.source_deletion_tombstones where workspace_key = 'pilot-bat1'),
       0, 2, 4, 'sha256:' || repeat('e', 64), '[]'::jsonb) $$,
  'SOURCE_DELETION_INVENTORY_CHAIN_MISMATCH',
  'the seal refuses a listing chain that is not the last batch''s'
);

select is(
  public.finalize_source_deletion_inventory_batches(
    (select deletion_id from public.source_deletion_tombstones where workspace_key = 'pilot-bat1'),
    0, 2, 4, 'sha256:' || repeat('d', 64), '[]'::jsonb) - 'manifestSha256',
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
    0, 2, 4, 'sha256:' || repeat('d', 64), '[]'::jsonb)->>'status',
  'replayed',
  'sealing twice replays the same manifest'
);

select throws_ok(
  $$ select public.record_source_deletion_inventory_batch(
       (select deletion_id from public.source_deletion_tombstones where workspace_key = 'pilot-bat1'),
       0, 2,
       jsonb_build_array(jsonb_build_object(
         'key', 'immutable/pilot-bat1/pilot-bat1/0d0b0000-0000-4000-8000-000000000001/late.json',
         'sha256', 'sha256:' || repeat('5', 64), 'sizeBytes', 20)),
       'sha256:' || repeat('6', 64), 'sha256:' || repeat('d', 64), 'sha256:' || repeat('e', 64),
       '{"scan":1,"after":"z"}'::jsonb) $$,
  'SOURCE_DELETION_INVENTORY_ALREADY_ATTESTED',
  'no batch can be added once the inventory is sealed'
);

select throws_ok(
  $$ select public.restart_source_deletion_inventory(
       (select deletion_id from public.source_deletion_tombstones where workspace_key = 'pilot-bat1'),
       0, 'SOURCE_INVENTORY_CHANGED_DURING_SCAN') $$,
  'SOURCE_DELETION_INVENTORY_ALREADY_ATTESTED',
  'a sealed inventory cannot be restarted'
);

select is(
  (select count(*)::integer from public.claim_source_deletion_sweep(1)),
  1,
  'after the seal the purge can claim an object'
);

select is(
  has_table_privilege('service_role', 'public.source_deletion_inventory_batches', 'INSERT')
    or has_table_privilege('service_role', 'public.source_deletion_inventory_batch_objects', 'DELETE')
    or has_table_privilege('service_role', 'public.source_deletion_inventory_scans', 'UPDATE'),
  false,
  'the worker role cannot write the batch or scan tables except through the functions'
);

-- =============================================================================================
-- pilot-bat2: a registration whose PUT may still land is not quiescent
-- =============================================================================================

select is(
  public.record_source_deletion_inventory_batch(
    (select deletion_id from public.source_deletion_tombstones where workspace_key = 'pilot-bat2'),
    0, 0,
    jsonb_build_array(jsonb_build_object(
      'key', 'quarantine/pilot-bat2/0d0b0000-0000-4000-8000-000000000002/parts/part-0001.pdf',
      'sha256', 'sha256:' || repeat('2', 64), 'sizeBytes', 10)),
    'sha256:' || repeat('3', 64), null, 'sha256:' || repeat('c', 64),
    '{"scan":0,"after":"x"}'::jsonb)->>'status',
  'recorded',
  'before any registration the batch is recorded'
);

insert into public.foundation_collection_artifact_provenance
  (workspace_key, collection_id, manifest_digest, object_key, document_ids, publish_by)
values ('pilot-bat2', 'collection-' || repeat('f', 32), 'sha256:' || repeat('9', 64),
  'immutable/pilot-bat2/pilot-bat2/collections/collection-' || repeat('f', 32) || '/' || repeat('9', 64)
    || '/candidate-world.json',
  array['0d0b0000-0000-4000-8000-000000000002']::uuid[], clock_timestamp() + interval '60 seconds');

select is(
  public.source_deletion_publication_open('pilot-bat2', array['0d0b0000-0000-4000-8000-000000000002']::uuid[]),
  true,
  'the registration is open: its PUT may still follow'
);

select throws_ok(
  $$ select public.record_source_deletion_inventory_batch(
       (select deletion_id from public.source_deletion_tombstones where workspace_key = 'pilot-bat2'),
       0, 1,
       jsonb_build_array(jsonb_build_object(
         'key', 'quarantine/pilot-bat2/0d0b0000-0000-4000-8000-000000000002/parts/part-0002.pdf',
         'sha256', 'sha256:' || repeat('4', 64), 'sizeBytes', 10)),
       'sha256:' || repeat('6', 64), 'sha256:' || repeat('c', 64), 'sha256:' || repeat('d', 64),
       '{"scan":0,"after":"y"}'::jsonb) $$,
  'SOURCE_DELETION_INVENTORY_NOT_QUIESCENT',
  'a pending artifact publication blocks a further batch, as it blocks the single attestation'
);

select throws_ok(
  $$ select public.finalize_source_deletion_inventory_batches(
       (select deletion_id from public.source_deletion_tombstones where workspace_key = 'pilot-bat2'),
       0, 1, 1, 'sha256:' || repeat('c', 64), '[]'::jsonb) $$,
  'SOURCE_DELETION_INVENTORY_NOT_QUIESCENT',
  'a pending artifact publication blocks the seal: an object that can still land is never sealed past'
);

select is(
  (select count(*)::integer from public.source_deletion_inventory_attestations where workspace_key = 'pilot-bat2'),
  0,
  'nothing was attested while the publication was open'
);

-- =============================================================================================
-- pilot-bat3: the listing changed under the scan
-- =============================================================================================

select is(
  public.record_source_deletion_inventory_batch(
    (select deletion_id from public.source_deletion_tombstones where workspace_key = 'pilot-bat3'),
    0, 0,
    jsonb_build_array(jsonb_build_object(
      'key', 'quarantine/pilot-bat3/0d0b0000-0000-4000-8000-000000000003/parts/part-0001.pdf',
      'sha256', 'sha256:' || repeat('2', 64), 'sizeBytes', 10)),
    'sha256:' || repeat('3', 64), null, 'sha256:' || repeat('c', 64),
    '{"scan":0,"after":"x"}'::jsonb)->>'status',
  'recorded',
  'generation 0 records its first batch'
);

select is(
  public.restart_source_deletion_inventory(
    (select deletion_id from public.source_deletion_tombstones where workspace_key = 'pilot-bat3'),
    0, 'SOURCE_INVENTORY_CHANGED_DURING_SCAN')->>'status',
  'restarted',
  'a refused seal starts a new generation instead of wedging the deletion'
);

select is(
  public.source_deletion_inventory_progress(
    (select deletion_id from public.source_deletion_tombstones where workspace_key = 'pilot-bat3'))
    - 'attested' - 'notBefore',
  jsonb_build_object(
    'generation', 1, 'exhausted', false,
    'batchCount', 0, 'objectCount', 0, 'totalBytes', 0,
    'chainSha256', null::text, 'nextCursor', null::jsonb),
  'the new generation starts from the first page: no batch, no chain, no cursor'
);

select is(
  (select count(*)::integer from public.source_deletion_inventory_batches where deletion_id =
    (select deletion_id from public.source_deletion_tombstones where workspace_key = 'pilot-bat3')),
  1,
  'the superseded generation''s batch is kept as evidence of what was seen'
);

select throws_ok(
  $$ select public.record_source_deletion_inventory_batch(
       (select deletion_id from public.source_deletion_tombstones where workspace_key = 'pilot-bat3'),
       0, 1,
       jsonb_build_array(jsonb_build_object(
         'key', 'quarantine/pilot-bat3/0d0b0000-0000-4000-8000-000000000003/parts/part-0002.pdf',
         'sha256', 'sha256:' || repeat('4', 64), 'sizeBytes', 10)),
       'sha256:' || repeat('6', 64), 'sha256:' || repeat('c', 64), 'sha256:' || repeat('d', 64),
       '{"scan":0,"after":"y"}'::jsonb) $$,
  'SOURCE_DELETION_INVENTORY_GENERATION_STALE',
  'a worker still writing the superseded generation is refused, never merged'
);

select throws_ok(
  $$ select public.record_source_deletion_inventory_batch(
       (select deletion_id from public.source_deletion_tombstones where workspace_key = 'pilot-bat3'),
       1, 0,
       jsonb_build_array(jsonb_build_object(
         'key', 'quarantine/pilot-bat3/0d0b0000-0000-4000-8000-000000000003/parts/part-0001.pdf',
         'sha256', 'sha256:' || repeat('2', 64), 'sizeBytes', 10)),
       'sha256:' || repeat('3', 64), null::text, 'sha256:' || repeat('c', 64),
       '{"scan":0,"after":"x"}'::jsonb) $$,
  'SOURCE_DELETION_INVENTORY_RESCAN_BACKOFF',
  'the new generation waits out its backoff before recording anything'
);

select is(
  public.restart_source_deletion_inventory(
    (select deletion_id from public.source_deletion_tombstones where workspace_key = 'pilot-bat3'),
    0, 'SOURCE_INVENTORY_CHANGED_DURING_SCAN')->>'status',
  'replayed',
  'a second worker that read the old generation gets the current one, not a second restart'
);

select is(
  public.source_deletion_inventory_state('pilot-bat3', '0d0b0000-0000-4000-8000-000000000003')->>'state',
  'rescanning',
  'the owner is told the inventory is rescanning'
);

select ok(
  (select s.not_before - s.restarted_at between interval '9 minutes 59 seconds' and interval '10 minutes 1 second'
     from public.source_deletion_inventory_scans s
    where s.generation = 1 and s.deletion_id =
      (select deletion_id from public.source_deletion_tombstones where workspace_key = 'pilot-bat3')),
  'the first restart waits ten minutes (the schedule is 10, 20, 30, 40)'
);

-- Just short of the backoff the batch is still refused; just past it, accepted. The fixture moves
-- the instant (the functions never update a row); the comparison under test is the function's own.
update public.source_deletion_inventory_scans
   set not_before = clock_timestamp() + interval '5 seconds'
 where deletion_id = (select deletion_id from public.source_deletion_tombstones where workspace_key = 'pilot-bat3');

select throws_ok(
  $$ select public.record_source_deletion_inventory_batch(
       (select deletion_id from public.source_deletion_tombstones where workspace_key = 'pilot-bat3'),
       1, 0,
       jsonb_build_array(jsonb_build_object(
         'key', 'quarantine/pilot-bat3/0d0b0000-0000-4000-8000-000000000003/parts/part-0001.pdf',
         'sha256', 'sha256:' || repeat('2', 64), 'sizeBytes', 10)),
       'sha256:' || repeat('3', 64), null::text, 'sha256:' || repeat('c', 64),
       '{"scan":0,"after":"x"}'::jsonb) $$,
  'SOURCE_DELETION_INVENTORY_RESCAN_BACKOFF',
  'five seconds before the backoff ends the batch is still refused'
);

update public.source_deletion_inventory_scans
   set not_before = clock_timestamp() - interval '1 second'
 where deletion_id = (select deletion_id from public.source_deletion_tombstones where workspace_key = 'pilot-bat3');

select is(
  public.record_source_deletion_inventory_batch(
    (select deletion_id from public.source_deletion_tombstones where workspace_key = 'pilot-bat3'),
    1, 0,
    jsonb_build_array(jsonb_build_object(
      'key', 'quarantine/pilot-bat3/0d0b0000-0000-4000-8000-000000000003/parts/part-0001.pdf',
      'sha256', 'sha256:' || repeat('2', 64), 'sizeBytes', 10)),
    'sha256:' || repeat('3', 64), null, 'sha256:' || repeat('c', 64),
    '{"scan":0,"after":"x"}'::jsonb)->>'status',
  'recorded',
  'after the backoff the new generation records from the first page'
);

select public.restart_source_deletion_inventory(
  (select deletion_id from public.source_deletion_tombstones where workspace_key = 'pilot-bat3'),
  1, 'SOURCE_INVENTORY_CHANGED_DURING_SCAN');
select public.restart_source_deletion_inventory(
  (select deletion_id from public.source_deletion_tombstones where workspace_key = 'pilot-bat3'),
  2, 'SOURCE_INVENTORY_CHANGED_DURING_SCAN');

select is(
  public.restart_source_deletion_inventory(
    (select deletion_id from public.source_deletion_tombstones where workspace_key = 'pilot-bat3'),
    3, 'SOURCE_INVENTORY_CHANGED_DURING_SCAN')->>'generation',
  '4',
  'the fourth restart is the last generation'
);

select is(
  public.restart_source_deletion_inventory(
    (select deletion_id from public.source_deletion_tombstones where workspace_key = 'pilot-bat3'),
    4, 'SOURCE_INVENTORY_CHANGED_DURING_SCAN')->>'status',
  'exhausted',
  'the fifth refusal marks the deletion exhausted instead of scanning forever'
);

select is(
  public.restart_source_deletion_inventory(
    (select deletion_id from public.source_deletion_tombstones where workspace_key = 'pilot-bat3'),
    5, 'SOURCE_INVENTORY_CHANGED_DURING_SCAN')->>'status',
  'exhausted',
  'exhausted is durable and idempotent'
);

select is(
  public.source_deletion_inventory_progress(
    (select deletion_id from public.source_deletion_tombstones where workspace_key = 'pilot-bat3'))
    ->> 'exhausted',
  'true',
  'progress reports it, so the worker stops doing R2 work for this deletion'
);

select is(
  public.source_deletion_inventory_state('pilot-bat3', '0d0b0000-0000-4000-8000-000000000003')->>'state',
  'needs_operator',
  'the owner is told it cannot be deleted automatically, not left on "scheduled"'
);

select is(
  public.source_deletion_inventory_state('pilot-bat3', '0d0b0000-0000-4000-8000-000000000003') - 'batches' - 'objects',
  jsonb_build_object('state', 'needs_operator', 'reason', 'listing_changing', 'rescans', 4),
  'it says why: the listing kept changing, after four rescans'
);

select throws_ok(
  $$ select public.record_source_deletion_inventory_batch(
       (select deletion_id from public.source_deletion_tombstones where workspace_key = 'pilot-bat3'),
       4, 0,
       jsonb_build_array(jsonb_build_object(
         'key', 'quarantine/pilot-bat3/0d0b0000-0000-4000-8000-000000000003/parts/part-0001.pdf',
         'sha256', 'sha256:' || repeat('2', 64), 'sizeBytes', 10)),
       'sha256:' || repeat('3', 64), null::text, 'sha256:' || repeat('c', 64),
       '{"scan":0,"after":"x"}'::jsonb) $$,
  'SOURCE_DELETION_INVENTORY_GENERATION_STALE',
  'nothing more is recorded for an exhausted deletion'
);

select throws_ok(
  $$ select public.finalize_source_deletion_inventory_batches(
       (select deletion_id from public.source_deletion_tombstones where workspace_key = 'pilot-bat3'),
       4, 1, 1, 'sha256:' || repeat('c', 64), '[]'::jsonb) $$,
  'SOURCE_DELETION_INVENTORY_GENERATION_STALE',
  'and nothing is sealed for it: a partial set is never purged'
);

select is(
  (select count(*)::integer from public.source_deletion_inventory_attestations where workspace_key = 'pilot-bat3'),
  0,
  'the exhausted deletion has no attestation'
);

-- An exhausted deletion is terminal: the candidate read no longer offers it, so the worker's
-- rotation does not return to it and append a failure row with no state change.
select isnt(
  public.source_deletion_inventory_candidate() ->> 'deletionId',
  (select deletion_id from public.source_deletion_tombstones where workspace_key = 'pilot-bat3'),
  'an exhausted deletion is not offered as a candidate again'
);

-- =============================================================================================
-- pilot-bat4: a structural refusal ends the scan at once, with its cause
-- =============================================================================================

-- bat1 is attested, bat2 waits on an open publication and bat3 is exhausted: bat4 is the only
-- candidate until its scan is ended, so the exclusion below is not a vacuous null.
select is(
  public.source_deletion_inventory_candidate() ->> 'deletionId',
  (select deletion_id from public.source_deletion_tombstones where workspace_key = 'pilot-bat4'),
  'a deletion whose scan has not ended is still offered as a candidate'
);

select is(
  public.restart_source_deletion_inventory(
    (select deletion_id from public.source_deletion_tombstones where workspace_key = 'pilot-bat4'),
    0, 'SOURCE_INVENTORY_OBJECT_LIMIT', true) - 'notBefore',
  jsonb_build_object('status', 'exhausted', 'generation', 5),
  'a source over the object bound will never fit by retrying: the scan ends at once, not after four more'
);

select is(
  public.source_deletion_inventory_progress(
    (select deletion_id from public.source_deletion_tombstones where workspace_key = 'pilot-bat4'))
    ->> 'exhausted',
  'true',
  'the worker is told, so it does no more R2 work for this deletion'
);

select is(
  public.source_deletion_inventory_state('pilot-bat4', '0d0b0000-0000-4000-8000-000000000004') - 'batches' - 'objects',
  jsonb_build_object('state', 'needs_operator', 'reason', 'too_large', 'rescans', 0),
  'the owner is told it is too large to delete automatically, never "inventorying"'
);

select throws_ok(
  $$ select public.record_source_deletion_inventory_batch(
       (select deletion_id from public.source_deletion_tombstones where workspace_key = 'pilot-bat4'),
       0, 0,
       jsonb_build_array(jsonb_build_object(
         'key', 'quarantine/pilot-bat4/0d0b0000-0000-4000-8000-000000000004/parts/part-0001.pdf',
         'sha256', 'sha256:' || repeat('2', 64), 'sizeBytes', 10)),
       'sha256:' || repeat('3', 64), null::text, 'sha256:' || repeat('c', 64),
       '{"scan":0,"after":"x"}'::jsonb) $$,
  'SOURCE_DELETION_INVENTORY_GENERATION_STALE',
  'nothing is recorded for it afterwards'
);

-- Ended by a structural refusal, bat4 is excluded too, and with nothing else to offer the read is null.
select is(
  public.source_deletion_inventory_candidate(),
  null::jsonb,
  'a deletion ended by a structural refusal is not offered either'
);

-- Repeated sweeps of terminal deletions change nothing: state change or nothing. Every worker
-- rotation is a candidate read, a progress read, and (from a stale worker) a restart call.
create temp table li3_rows_before as
select (select pg_catalog.count(*) from public.source_deletion_worker_failures) as failures,
       (select pg_catalog.count(*) from public.source_deletion_inventory_scans) as scans,
       (select pg_catalog.count(*) from public.source_deletion_inventory_batches) as batches;

select public.source_deletion_inventory_candidate(),
       public.source_deletion_inventory_progress(d.deletion_id),
       public.restart_source_deletion_inventory(d.deletion_id, 5, 'SOURCE_INVENTORY_RESCAN_EXHAUSTED')
  from public.source_deletion_tombstones d, generate_series(1, 5) as sweep
 where d.workspace_key in ('pilot-bat3', 'pilot-bat4');

select is(
  (select row(
     (select pg_catalog.count(*) from public.source_deletion_worker_failures),
     (select pg_catalog.count(*) from public.source_deletion_inventory_scans),
     (select pg_catalog.count(*) from public.source_deletion_inventory_batches))::text),
  (select row(b.failures, b.scans, b.batches)::text from li3_rows_before b),
  'ten repeated sweeps of two exhausted deletions add no failure, scan or batch row'
);

select * from finish();
rollback;
