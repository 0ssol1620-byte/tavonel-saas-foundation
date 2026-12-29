-- v2 PR-A (migration 20261229041000): workspace entity registry and document tags.
--
-- What it proves on the rehearsal's Postgres: the four tables exist with row level security on and no privilege for
-- anon or authenticated; a row cannot name another workspace's entity; a confirmed link needs evidence. The other
-- constraints are exercised by nextjs/lib/v2-entity-registry-migration.test.ts. Rolled back.

begin;
select plan(11);

select has_table('public', 'registry_entities', 'the entity table exists');
select has_table('public', 'registry_entity_keys', 'the entity key table exists');
select has_table('public', 'world_entity_links', 'the world link table exists');
select has_table('public', 'document_tags', 'the document tag table exists');

select is(
  (select count(*)::integer from pg_class
    where oid in ('public.registry_entities'::regclass, 'public.registry_entity_keys'::regclass,
                  'public.world_entity_links'::regclass, 'public.document_tags'::regclass)
      and relrowsecurity),
  4, 'row level security is on for all four');

select is(
  (select count(*)::integer
     from unnest(array['anon', 'authenticated']) r,
          unnest(array['public.registry_entities', 'public.registry_entity_keys',
                       'public.world_entity_links', 'public.document_tags']) t
    where has_table_privilege(r, t, 'SELECT, INSERT, UPDATE, DELETE')),
  0, 'no client role holds any privilege on them');

insert into public.registry_entities (workspace_key, entity_id, canonical_name, entity_type)
values ('pilot-regA', '11111111-1111-4111-8111-111111111111', 'Apple Inc.', 'organization');

select throws_ok(
  $$insert into public.registry_entity_keys values
      ('pilot-regB', '11111111-1111-4111-8111-111111111111', 'alias', 'Apple', 'apple')$$,
  '23503', null, 'a key cannot name another workspace''s entity');
select throws_ok(
  $$insert into public.world_entity_links values
      ('pilot-regB', 'collection-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', '11111111-1111-4111-8111-111111111111', 'proposed', null)$$,
  '23503', null, 'a link cannot name another workspace''s entity');
select throws_ok(
  $$insert into public.document_tags (workspace_key, collection_id, document_sha256, issuer_entity_id)
    values ('pilot-regB', 'collection-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', repeat('a', 64),
            '11111111-1111-4111-8111-111111111111')$$,
  '23503', null, 'a tag cannot name another workspace''s entity');
select throws_ok(
  $$insert into public.world_entity_links values
      ('pilot-regA', 'collection-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', '11111111-1111-4111-8111-111111111111', 'confirmed', null)$$,
  '23514', null, 'a confirmed link needs source evidence');
select lives_ok(
  $$insert into public.document_tags (workspace_key, collection_id, document_sha256)
    values ('pilot-regA', 'collection-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', repeat('b', 64))$$,
  'an untagged document is recorded as unknown');

select * from finish();
rollback;
