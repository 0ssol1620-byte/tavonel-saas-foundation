-- World catalog and World sets (migration 20261229130000).
--
-- What it proves: the three tables have row level security on and no privilege for anon or authenticated; the service
-- role can write them; a membership cannot name another workspace's set; deleting a set removes its members.
begin;
select plan(11);

select ok((select relrowsecurity from pg_class where oid = 'public.world_catalog'::regclass), 'row level security is on for the catalog');
select ok((select relrowsecurity from pg_class where oid = 'public.world_sets'::regclass), 'row level security is on for sets');
select ok((select relrowsecurity from pg_class where oid = 'public.world_set_members'::regclass), 'row level security is on for members');

select ok(not has_table_privilege('authenticated', 'public.world_catalog', 'select, insert, update, delete'), 'a signed-in client cannot reach the catalog');
select ok(not has_table_privilege('authenticated', 'public.world_sets', 'select, insert, update, delete'), 'a signed-in client cannot reach sets');
select ok(not has_table_privilege('anon', 'public.world_set_members', 'select, insert, update, delete'), 'an anonymous client cannot reach members');
select ok(has_table_privilege('service_role', 'public.world_catalog', 'insert'), 'the service role writes the catalog');

insert into public.world_sets (workspace_key, world_set_id, name)
  values ('pilot-alpha', '11111111-1111-4111-8111-111111111111', 'Filings');

select lives_ok(
  $$insert into public.world_set_members (workspace_key, world_set_id, collection_id)
    values ('pilot-alpha', '11111111-1111-4111-8111-111111111111', 'collection-' || repeat('a', 32))$$,
  'a member joins its own workspace set');
select throws_ok(
  $$insert into public.world_set_members (workspace_key, world_set_id, collection_id)
    values ('pilot-beta', '11111111-1111-4111-8111-111111111111', 'collection-' || repeat('b', 32))$$,
  '23503', null, 'another workspace cannot join the set');
select throws_ok(
  $$insert into public.world_catalog (workspace_key, collection_id, title) values ('pilot-alpha', 'not-a-collection', 'x')$$,
  '23514', null, 'a malformed collection id is refused');

delete from public.world_sets where workspace_key = 'pilot-alpha';
select is((select count(*)::integer from public.world_set_members where workspace_key = 'pilot-alpha'), 0, 'deleting a set removes its members');

select * from finish();
rollback;
