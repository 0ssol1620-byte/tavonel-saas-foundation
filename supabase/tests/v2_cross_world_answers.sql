-- v2 PR-C (migration 20261229070000): cross-World answers and their citations.
--
-- What it proves on the rehearsal's Postgres: both tables exist with row level security on, no privilege for anon or
-- authenticated, no UPDATE for the service role, and a citation cannot hang under another workspace's answer. The other
-- constraints are exercised by nextjs/lib/v2-cross-world-migration.test.ts. Rolled back.

begin;
select plan(9);

select has_table('public', 'cross_world_answers', 'the answer table exists');
select has_table('public', 'cross_world_answer_citations', 'the citation table exists');

select is(
  (select count(*)::integer from pg_class
    where oid in ('public.cross_world_answers'::regclass, 'public.cross_world_answer_citations'::regclass)
      and relrowsecurity),
  2, 'row level security is on for both');

select is(
  (select count(*)::integer
     from unnest(array['anon', 'authenticated']) r,
          unnest(array['public.cross_world_answers', 'public.cross_world_answer_citations']) t
    where has_table_privilege(r, t, 'SELECT, INSERT, UPDATE, DELETE')),
  0, 'no client role holds any privilege on them');

select table_privs_are('public', 'cross_world_answers', 'service_role', array['SELECT', 'INSERT', 'DELETE']::text[]);
select table_privs_are('public', 'cross_world_answer_citations', 'service_role', array['SELECT', 'INSERT', 'DELETE']::text[]);

insert into public.cross_world_answers (workspace_key, answer_id, query_text, world_ids_json, verdict, fan_out_count)
values ('pilot-xwA', '11111111-1111-4111-8111-111111111111', 'q',
        '["collection-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"]', 'answered', 1);

select throws_ok(
  $$insert into public.cross_world_answer_citations
      (workspace_key, answer_id, collection_id, document_sha256, region_id, claim_role,
       region_text_sha256, world_revision_id, index_build_id)
    values ('pilot-xwB', '11111111-1111-4111-8111-111111111111', 'collection-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
            repeat('a', 64), 'r1', 'support', repeat('b', 64), 'rev-1', 'build-1')$$,
  '23503', null, 'a citation cannot name another workspace''s answer');
select throws_ok(
  $$insert into public.cross_world_answers (workspace_key, query_text, world_ids_json, verdict, fan_out_count)
    values ('pilot-xwA', 'q', '[]', 'answered', 1)$$,
  '23514', null, 'the fan-out count matches the Worlds listed');
select throws_ok(
  $$insert into public.cross_world_answers (workspace_key, query_text, world_ids_json, verdict, fan_out_count)
    values ('pilot-xwA', 'q', '["a","b","c","d","e","f","g","h","i"]', 'answered', 9)$$,
  '23514', null, 'a ninth World is refused');

select * from finish();
rollback;
