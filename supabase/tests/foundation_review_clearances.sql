-- Migration 20261210090000: review clearances (one decision per contradiction-family reason, bound to one digest).
--
-- What it proves: the table exists with row level security on and no privilege for anon or authenticated; the service role
-- can read and insert and nothing else (a decision is never rewritten or removed); the schema refuses what the policy says
-- is unrepresentable -- a reason of any other family (OCR, integrity, security, an unknown code, a bare code with no id), a
-- decision text outside 8..500 characters or one with outer whitespace, a decision other than 'accepted', a malformed
-- workspace, collection or digest; one reason on one digest holds exactly one decision (the second insert is the unique
-- violation, not an overwrite), the same reason on another digest is a separate row, and a different reason on the same
-- digest is another row.
--
-- Not proved here: that the application reads these rows for the right digest and refuses everything else
-- (nextjs/lib/review-clearance*.test.ts), and the production project -- this file runs only on the rehearsal's throwaway
-- Postgres. Rolled back; it writes no token.
begin;
select plan(23);

select has_table('public', 'foundation_review_clearances', 'the clearance table exists');
select ok((select relrowsecurity from pg_class where oid = 'public.foundation_review_clearances'::regclass), 'row level security is on');
select ok(not exists (
  select 1
    from unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) as p(privilege)
   where has_table_privilege('anon', 'public.foundation_review_clearances'::regclass, p.privilege)
      or has_table_privilege('authenticated', 'public.foundation_review_clearances'::regclass, p.privilege)
), 'anon and authenticated hold nothing');
select table_privs_are('public', 'foundation_review_clearances', 'service_role', array['SELECT', 'INSERT']::text[]);

insert into public.foundation_review_clearances (workspace_key, collection_id, manifest_digest, reason_key, note, actor_user_id)
values ('pilot-clearance', 'collection-0123456789abcdef0123456789abcdef',
        'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        'CONTRADICTION_CANDIDATE:claim-a:claim-b', 'Checked both pages; the table repeats the sentence.',
        '11111111-1111-4111-8111-111111111111');

select is((select decision from public.foundation_review_clearances), 'accepted', 'a decision defaults to accepted');

-- The service role can read and insert, and cannot rewrite or remove.
set local role service_role;
select is((select count(*)::int from public.foundation_review_clearances), 1, 'the service role reads the decision');
select lives_ok(
  $$insert into public.foundation_review_clearances (workspace_key, collection_id, manifest_digest, reason_key, note, actor_user_id)
    values ('pilot-clearance', 'collection-0123456789abcdef0123456789abcdef',
            'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
            'CONTRADICTION_GROUP_TOO_LARGE:contradiction_group_x:claims=216:pairs=23220', 'Group is a repeated table; accepted.',
            '11111111-1111-4111-8111-111111111111')$$,
  'a different reason on the same digest is its own decision');
select throws_ok($$update public.foundation_review_clearances set note = 'rewritten after the fact'$$, '42501', null, 'the service role cannot update a decision');
select throws_ok($$delete from public.foundation_review_clearances$$, '42501', null, 'the service role cannot delete a decision');
reset role;

-- One decision per reason per digest.
select throws_ok(
  $$insert into public.foundation_review_clearances (workspace_key, collection_id, manifest_digest, reason_key, note, actor_user_id)
    values ('pilot-clearance', 'collection-0123456789abcdef0123456789abcdef',
            'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
            'CONTRADICTION_CANDIDATE:claim-a:claim-b', 'A second decision for the same reason.',
            '22222222-2222-4222-8222-222222222222')$$,
  '23505', null, 'a second decision for the same reason on the same digest is the unique violation');
select lives_ok(
  $$insert into public.foundation_review_clearances (workspace_key, collection_id, manifest_digest, reason_key, note, actor_user_id)
    values ('pilot-clearance', 'collection-0123456789abcdef0123456789abcdef',
            'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
            'CONTRADICTION_CANDIDATE:claim-a:claim-b', 'Same reason, another candidate.',
            '11111111-1111-4111-8111-111111111111')$$,
  'the same reason on another digest is a separate row (nothing is inherited)');

-- Only the contradiction family can be stored.
select throws_ok(
  $$insert into public.foundation_review_clearances (workspace_key, collection_id, manifest_digest, reason_key, note, actor_user_id)
    values ('pilot-clearance', 'collection-0123456789abcdef0123456789abcdef',
            'sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
            'OCR_RECOGNITION_CONFLICT:doc-1:p3', 'Looks fine to me, accepting.', '11111111-1111-4111-8111-111111111111')$$,
  '23514', null, 'an OCR reason cannot be stored as cleared');
select throws_ok(
  $$insert into public.foundation_review_clearances (workspace_key, collection_id, manifest_digest, reason_key, note, actor_user_id)
    values ('pilot-clearance', 'collection-0123456789abcdef0123456789abcdef',
            'sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
            'EVIDENCE_DANGLING:ev-1', 'Looks fine to me, accepting.', '11111111-1111-4111-8111-111111111111')$$,
  '23514', null, 'an integrity reason cannot be stored as cleared');
select throws_ok(
  $$insert into public.foundation_review_clearances (workspace_key, collection_id, manifest_digest, reason_key, note, actor_user_id)
    values ('pilot-clearance', 'collection-0123456789abcdef0123456789abcdef',
            'sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
            'SOMETHING_NEW:x', 'Looks fine to me, accepting.', '11111111-1111-4111-8111-111111111111')$$,
  '23514', null, 'an unknown reason cannot be stored as cleared');
select throws_ok(
  $$insert into public.foundation_review_clearances (workspace_key, collection_id, manifest_digest, reason_key, note, actor_user_id)
    values ('pilot-clearance', 'collection-0123456789abcdef0123456789abcdef',
            'sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
            'CONTRADICTION_CANDIDATE', 'Looks fine to me, accepting.', '11111111-1111-4111-8111-111111111111')$$,
  '23514', null, 'a bare family code with no reason id cannot be stored');

-- The words, the decision and the keys.
select throws_ok(
  $$insert into public.foundation_review_clearances (workspace_key, collection_id, manifest_digest, reason_key, note, actor_user_id)
    values ('pilot-clearance', 'collection-0123456789abcdef0123456789abcdef',
            'sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
            'CONTRADICTION_CANDIDATE:c-1:c-2', 'short', '11111111-1111-4111-8111-111111111111')$$,
  '23514', null, 'a decision text under 8 characters is refused');
select throws_ok(
  $$insert into public.foundation_review_clearances (workspace_key, collection_id, manifest_digest, reason_key, note, actor_user_id)
    values ('pilot-clearance', 'collection-0123456789abcdef0123456789abcdef',
            'sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
            'CONTRADICTION_CANDIDATE:c-1:c-2', repeat('x', 501), '11111111-1111-4111-8111-111111111111')$$,
  '23514', null, 'a decision text over 500 characters is refused');
select throws_ok(
  $$insert into public.foundation_review_clearances (workspace_key, collection_id, manifest_digest, reason_key, note, actor_user_id)
    values ('pilot-clearance', 'collection-0123456789abcdef0123456789abcdef',
            'sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
            'CONTRADICTION_CANDIDATE:c-1:c-2', '  padded decision text  ', '11111111-1111-4111-8111-111111111111')$$,
  '23514', null, 'a decision text with outer whitespace is refused (the route stores it trimmed)');
select throws_ok(
  $$insert into public.foundation_review_clearances (workspace_key, collection_id, manifest_digest, reason_key, note, actor_user_id, decision)
    values ('pilot-clearance', 'collection-0123456789abcdef0123456789abcdef',
            'sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
            'CONTRADICTION_CANDIDATE:c-1:c-2', 'Rejecting is not clearing.', '11111111-1111-4111-8111-111111111111', 'rejected')$$,
  '23514', null, 'only an accepted decision can be stored');
select throws_ok(
  $$insert into public.foundation_review_clearances (workspace_key, collection_id, manifest_digest, reason_key, note, actor_user_id)
    values ('pilot-clearance', 'collection-0123456789abcdef0123456789abcdef',
            'sha256:not-a-digest', 'CONTRADICTION_CANDIDATE:c-1:c-2', 'Looks fine to me, accepting.', '11111111-1111-4111-8111-111111111111')$$,
  '23514', null, 'a malformed digest is refused');
select throws_ok(
  $$insert into public.foundation_review_clearances (workspace_key, collection_id, manifest_digest, reason_key, note, actor_user_id)
    values ('pilot-clearance', 'not-a-collection',
            'sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
            'CONTRADICTION_CANDIDATE:c-1:c-2', 'Looks fine to me, accepting.', '11111111-1111-4111-8111-111111111111')$$,
  '23514', null, 'a malformed collection id is refused');
select throws_ok(
  $$insert into public.foundation_review_clearances (workspace_key, collection_id, manifest_digest, reason_key, note, actor_user_id)
    values ('bad workspace!', 'collection-0123456789abcdef0123456789abcdef',
            'sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
            'CONTRADICTION_CANDIDATE:c-1:c-2', 'Looks fine to me, accepting.', '11111111-1111-4111-8111-111111111111')$$,
  '23514', null, 'a malformed workspace key is refused');
select throws_ok(
  $$insert into public.foundation_review_clearances (workspace_key, collection_id, manifest_digest, reason_key, note, actor_user_id)
    values ('pilot-clearance', 'collection-0123456789abcdef0123456789abcdef',
            'sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
            'CONTRADICTION_CANDIDATE:' || repeat('x', 500), 'Looks fine to me, accepting.', '11111111-1111-4111-8111-111111111111')$$,
  '23514', null, 'a reason key over 500 characters is refused');

select * from finish();
rollback;
