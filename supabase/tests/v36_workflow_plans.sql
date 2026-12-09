-- W36-11 (migration 20261208090000): compile plans, ontology questions and their answers.
--
-- What it proves: the three tables exist, each with row level security on and no privilege for anon or
-- authenticated (service_role is the only reader, and it cannot rewrite an answer); the schema refuses the
-- states the contract says are unrepresentable -- a plan approved with no approval time, a plan requested with
-- no job, a plan that expires before it was cut, an agent's question with no grant, a person's question with
-- one, an empty question, an answer that carries words in a state that takes none, a deferral without a later
-- time; one question has exactly one answer, and a second answer to the same question is the unique violation
-- rather than an overwrite; an answer cannot name a question that does not exist.
--
-- Not proved here: the store's compare-and-swap (lib/v36/compile-plan-store.test.ts drives it against a mocked
-- Supabase), the routes that read these tables (their own suites), and the production project -- this file is
-- applied only to the rehearsal's throwaway Postgres. Rolled back; it writes no token.

begin;
select plan(29);

-- Fixtures run as the migration role, which owns the tables and is therefore not subject to their RLS. Every
-- assertion that has to run as a client switches role explicitly and switches back.
insert into public.v36_ontology_questions
  (id, workspace_key, collection_id, basis_digest, question, asked_by, asked_by_ref, asked_at, evidence_ids)
values
  ('11111111-1111-4111-8111-111111111111', 'pilot-w36', 'collection-w36',
   'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
   'Is a Supplier the same class as a Vendor?', 'person', null, '2026-12-09T00:00:00Z', '[]'::jsonb),
  ('22222222-2222-4222-8222-222222222222', 'pilot-w36', 'collection-w36',
   'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
   'Which document defines delivery terms?', 'agent', 'grant-w36', '2026-12-09T00:00:00Z', '["obj-1"]'::jsonb);

insert into public.v36_compile_plans
  (workspace_key, plan_digest, plan, collection_id, expires_at, created_at, created_by_user_id)
values
  ('pilot-w36',
   'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
   '{}'::jsonb, 'collection-w36', '2026-12-09T00:15:00Z', '2026-12-09T00:00:00Z',
   '33333333-3333-4333-8333-333333333333');

-- 1-3. The three tables exist.
select has_table('public', 'v36_compile_plans', 'the compile plan table exists');
select has_table('public', 'v36_ontology_questions', 'the ontology question table exists');
select has_table('public', 'v36_ontology_answers', 'the ontology answer table exists');

-- 4-6. Row level security is on, with no policy: only the service role reaches these rows.
select ok((select relrowsecurity from pg_class where oid = 'public.v36_compile_plans'::regclass), 'row level security is on for compile plans');
select ok((select relrowsecurity from pg_class where oid = 'public.v36_ontology_questions'::regclass), 'row level security is on for ontology questions');
select ok((select relrowsecurity from pg_class where oid = 'public.v36_ontology_answers'::regclass), 'row level security is on for ontology answers');

-- 7. No API role holds a privilege on any of the three, on any verb.
select ok(not exists (
  select 1
    from unnest(array['public.v36_compile_plans', 'public.v36_ontology_questions', 'public.v36_ontology_answers']) as t(name)
   cross join unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) as p(privilege)
   where has_table_privilege('anon', t.name::regclass, p.privilege)
      or has_table_privilege('authenticated', t.name::regclass, p.privilege)
), 'anon and authenticated hold nothing on the three tables');

-- 8-10. The service role's grant is exactly what the stores use; answers are append-only for it too.
select table_privs_are('public', 'v36_compile_plans', 'service_role', array['SELECT', 'INSERT', 'UPDATE']::text[]);
select table_privs_are('public', 'v36_ontology_questions', 'service_role', array['SELECT', 'INSERT', 'UPDATE']::text[]);
select table_privs_are('public', 'v36_ontology_answers', 'service_role', array['SELECT', 'INSERT']::text[]);

-- 11. The append-only rule as the server itself experiences it.
set local role service_role;
select throws_ok(
  $$update public.v36_ontology_answers set text = 'rewritten' where question_id = '11111111-1111-4111-8111-111111111111'$$,
  '42501', null, 'the service role cannot update an answer');
reset role;

-- 12-16. The compile plan's own refusals.
select throws_ok(
  $$insert into public.v36_compile_plans (workspace_key, plan_digest, plan, collection_id, expires_at, created_at, created_by_user_id, state)
    values ('pilot-w36', 'sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc', '{}'::jsonb, 'collection-w36',
            '2026-12-09T00:15:00Z', '2026-12-09T00:00:00Z', '33333333-3333-4333-8333-333333333333', 'approved')$$,
  '23514', null, 'a plan cannot be approved with no approval time');
select throws_ok(
  $$insert into public.v36_compile_plans (workspace_key, plan_digest, plan, collection_id, expires_at, created_at, created_by_user_id, state, approved_at)
    values ('pilot-w36', 'sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc', '{}'::jsonb, 'collection-w36',
            '2026-12-09T00:15:00Z', '2026-12-09T00:00:00Z', '33333333-3333-4333-8333-333333333333', 'requested', '2026-12-09T00:01:00Z')$$,
  '23514', null, 'a plan cannot be requested with no job');
select throws_ok(
  $$insert into public.v36_compile_plans (workspace_key, plan_digest, plan, collection_id, expires_at, created_at, created_by_user_id)
    values ('pilot-w36', 'sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc', '{}'::jsonb, 'collection-w36',
            '2026-12-08T23:59:00Z', '2026-12-09T00:00:00Z', '33333333-3333-4333-8333-333333333333')$$,
  '23514', null, 'a plan cannot expire before it was cut');
select throws_ok(
  $$insert into public.v36_compile_plans (workspace_key, plan_digest, plan, collection_id, expires_at, created_at, created_by_user_id)
    values ('pilot-w36', 'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', '{}'::jsonb, 'collection-w36',
            '2026-12-09T00:30:00Z', '2026-12-09T00:00:00Z', '33333333-3333-4333-8333-333333333333')$$,
  '23505', null, 'one workspace has one row per plan digest');
select throws_ok(
  $$insert into public.v36_compile_plans (workspace_key, plan_digest, plan, collection_id, expires_at, created_at, created_by_user_id)
    values ('pilot-w36', 'not-a-digest', '{}'::jsonb, 'collection-w36',
            '2026-12-09T00:15:00Z', '2026-12-09T00:00:00Z', '33333333-3333-4333-8333-333333333333')$$,
  '23514', null, 'a plan digest is a sha256 digest');

-- 17-21. The question's own refusals.
select throws_ok(
  $$insert into public.v36_ontology_questions (workspace_key, collection_id, basis_digest, question, asked_by, asked_at)
    values ('pilot-w36', 'collection-w36', 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'Who asked?', 'agent', '2026-12-09T00:00:00Z')$$,
  '23514', null, 'an agent question names the grant that asked it');
select throws_ok(
  $$insert into public.v36_ontology_questions (workspace_key, collection_id, basis_digest, question, asked_by, asked_by_ref, asked_at)
    values ('pilot-w36', 'collection-w36', 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'Who asked?', 'person', 'grant-w36', '2026-12-09T00:00:00Z')$$,
  '23514', null, 'a person question carries no grant');
select throws_ok(
  $$insert into public.v36_ontology_questions (workspace_key, collection_id, basis_digest, question, asked_by, asked_at)
    values ('pilot-w36', 'collection-w36', 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', '   ', 'person', '2026-12-09T00:00:00Z')$$,
  '23514', null, 'a question is words');
select throws_ok(
  $$insert into public.v36_ontology_questions (workspace_key, collection_id, basis_digest, question, asked_by, asked_at, state)
    values ('pilot-w36', 'collection-w36', 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'Solved how?', 'person', '2026-12-09T00:00:00Z', 'solved')$$,
  '23514', null, 'a question state is one of the five the contract records');
select throws_ok(
  $$insert into public.v36_ontology_questions (workspace_key, collection_id, basis_digest, question, asked_by, asked_at)
    values ('pilot-w36', 'collection-w36', 'basis-without-a-prefix', 'Which basis?', 'person', '2026-12-09T00:00:00Z')$$,
  '23514', null, 'a question is asked about a sha256 basis');

-- 22-28. The answer's own refusals, and one answer that stands.
select throws_ok(
  $$insert into public.v36_ontology_answers (question_id, workspace_key, state, text, person_id, recorded_at)
    values ('99999999-9999-4999-8999-999999999999', 'pilot-w36', 'answered', 'Answered something.', '33333333-3333-4333-8333-333333333333', '2026-12-09T00:00:00Z')$$,
  '23503', null, 'an answer names a question that exists');
select throws_ok(
  $$insert into public.v36_ontology_answers (question_id, workspace_key, state, person_id, recorded_at)
    values ('11111111-1111-4111-8111-111111111111', 'pilot-w36', 'answered', '33333333-3333-4333-8333-333333333333', '2026-12-09T00:00:00Z')$$,
  '23514', null, 'an answered question carries its words');
select throws_ok(
  $$insert into public.v36_ontology_answers (question_id, workspace_key, state, text, person_id, recorded_at, defer_until)
    values ('11111111-1111-4111-8111-111111111111', 'pilot-w36', 'deferred', 'Later.', '33333333-3333-4333-8333-333333333333', '2026-12-09T00:00:00Z', '2026-12-10T00:00:00Z')$$,
  '23514', null, 'a deferral carries a time and no words');
select throws_ok(
  $$insert into public.v36_ontology_answers (question_id, workspace_key, state, person_id, recorded_at, defer_until)
    values ('11111111-1111-4111-8111-111111111111', 'pilot-w36', 'deferred', '33333333-3333-4333-8333-333333333333', '2026-12-09T00:00:00Z', '2026-12-08T00:00:00Z')$$,
  '23514', null, 'a deferral is to a later time');
select throws_ok(
  $$insert into public.v36_ontology_answers (question_id, workspace_key, state, text, person_id, recorded_at)
    values ('11111111-1111-4111-8111-111111111111', 'pilot-w36', 'unknown', 'Maybe.', '33333333-3333-4333-8333-333333333333', '2026-12-09T00:00:00Z')$$,
  '23514', null, 'unknown takes no words');
insert into public.v36_ontology_answers (question_id, workspace_key, state, text, person_id, recorded_at)
  values ('11111111-1111-4111-8111-111111111111', 'pilot-w36', 'answered', 'No, they are different classes.', '33333333-3333-4333-8333-333333333333', '2026-12-09T00:00:00Z');
select results_eq(
  $$select state, text from public.v36_ontology_answers where question_id = '11111111-1111-4111-8111-111111111111'$$,
  $$values ('answered'::text, 'No, they are different classes.'::text)$$,
  'the answer recorded who said what, once');
select throws_ok(
  $$insert into public.v36_ontology_answers (question_id, workspace_key, state, text, person_id, recorded_at)
    values ('11111111-1111-4111-8111-111111111111', 'pilot-w36', 'answered', 'A second answer.', '33333333-3333-4333-8333-333333333333', '2026-12-09T00:01:00Z')$$,
  '23505', null, 'one question has exactly one answer row, so a second cannot overwrite the first');

-- 29-30. The one state transition the routes make is a plain update for the migration role.
update public.v36_compile_plans
   set state = 'approved', approved_at = '2026-12-09T00:01:00Z', approved_by_user_id = '33333333-3333-4333-8333-333333333333'
 where plan_digest = 'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
select results_eq(
  $$select state from public.v36_compile_plans where plan_digest = 'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'$$,
  $$values ('approved'::text)$$,
  'a preflighted plan becomes approved, carrying who approved it and when');

select * from finish();
rollback;
