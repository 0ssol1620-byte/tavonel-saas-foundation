-- WO-AGENT-OAUTH-2 B2 (migration 20261130010000): the agent consent audit is a durable row.
--
-- What it proves: each of the six agent actions is accepted by the ledger's closed CHECK; the twelve values it already had
-- survived the CHECK being re-created whole; a near-miss action is still refused; a row still needs an actor and still refuses
-- secret-looking detail keys; the same (workspace, action, target) cannot be written twice for an agent action (a retry or a
-- resume is a 23505, which lib/agent-audit.ts reads as "already recorded"), while the older actions are not made unique and
-- the same target can carry two different agent actions; anon and authenticated cannot write the ledger.
--
-- Rolled back; it writes no key, no grant and no token.
begin;
select plan(19);

insert into auth.users (
  instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at
) values (
  '00000000-0000-0000-0000-000000000000', 'a5000001-0000-4000-8000-0000000000a5', 'authenticated', 'authenticated',
  'consent-audit@example.invalid', '$2a$10$fixture', now(), '{"provider":"email","providers":["email"]}', '{}', now(), now()
);

select lives_ok($$insert into public.foundation_developer_audit_events (workspace_key, action, target_id, actor_user_id, details)
  values ('pilot-audit02', 'agent_consent_approved', 'code-id-0001', 'a5000001-0000-4000-8000-0000000000a5',
          '{"requested":["agent:read","agent:propose"],"granted":["agent:read"],"redirectOrigin":"https://claude.ai"}')$$,
  'agent_consent_approved is a legal action');
select lives_ok($$insert into public.foundation_developer_audit_events (workspace_key, action, target_id, actor_user_id)
  values ('pilot-audit02', 'agent_consent_denied', 'code-id-0002', 'a5000001-0000-4000-8000-0000000000a5')$$,
  'agent_consent_denied is a legal action');
select lives_ok($$insert into public.foundation_developer_audit_events (workspace_key, action, target_id, actor_user_id)
  values ('pilot-audit02', 'agent_grant_disconnected', '5a5a5a5a-5a5a-4a5a-8a5a-5a5a5a5a5a5a', 'a5000001-0000-4000-8000-0000000000a5')$$,
  'agent_grant_disconnected is a legal action');
select lives_ok($$insert into public.foundation_developer_audit_events (workspace_key, action, target_id, actor_user_id)
  values ('pilot-audit02', 'agent_proposal_confirmed', '6a6a6a6a-6a6a-4a6a-8a6a-6a6a6a6a6a6a', 'a5000001-0000-4000-8000-0000000000a5')$$,
  'agent_proposal_confirmed is a legal action');
select lives_ok($$insert into public.foundation_developer_audit_events (workspace_key, action, target_id, actor_user_id)
  values ('pilot-audit02', 'agent_proposal_rejected', '7a7a7a7a-7a7a-4a7a-8a7a-7a7a7a7a7a7a', 'a5000001-0000-4000-8000-0000000000a5')$$,
  'agent_proposal_rejected is a legal action');
select lives_ok($$insert into public.foundation_developer_audit_events (workspace_key, action, target_id, actor_user_id)
  values ('pilot-audit02', 'agent_proposal_undone', '6a6a6a6a-6a6a-4a6a-8a6a-6a6a6a6a6a6a', 'a5000001-0000-4000-8000-0000000000a5')$$,
  'agent_proposal_undone is a legal action, and the same proposal id may carry a second, different agent action');

select lives_ok($$insert into public.foundation_developer_audit_events (workspace_key, action, target_id, actor_user_id)
  values ('pilot-audit02', 'oauth_connection_reauthorization_required', 'older-0001', 'a5000001-0000-4000-8000-0000000000a5'),
         ('pilot-audit02', 'api_key_created', 'older-0002', 'a5000001-0000-4000-8000-0000000000a5')$$,
  'the values the CHECK already had survived being re-created whole');

select throws_ok($$insert into public.foundation_developer_audit_events (workspace_key, action, target_id, actor_user_id)
  values ('pilot-audit02', 'agent_consent_approve', 'code-id-0003', 'a5000001-0000-4000-8000-0000000000a5')$$,
  '23514', null, 'the action list is still closed: a near-miss agent action is refused, not recorded');

select throws_ok($$insert into public.foundation_developer_audit_events (workspace_key, action, target_id)
  values ('pilot-audit02', 'agent_consent_denied', 'code-id-0004')$$,
  '23514', null, 'a row without an actor (a person or a key) is refused');

select throws_ok($$insert into public.foundation_developer_audit_events (workspace_key, action, target_id, actor_user_id, details)
  values ('pilot-audit02', 'agent_consent_approved', 'code-id-0005', 'a5000001-0000-4000-8000-0000000000a5', '{"token":"x"}')$$,
  '23514', null, 'a detail key that looks like a secret is refused');

select throws_ok($$insert into public.foundation_developer_audit_events (workspace_key, action, target_id, actor_user_id)
  values ('pilot-audit02', 'agent_proposal_confirmed', '6a6a6a6a-6a6a-4a6a-8a6a-6a6a6a6a6a6a', 'a5000001-0000-4000-8000-0000000000a5')$$,
  '23505', null, 'a second confirmation row for the same proposal is refused (a retry or a resume finds the first)');

select lives_ok($$insert into public.foundation_developer_audit_events (workspace_key, action, target_id, actor_user_id)
  values ('pilot-audit03', 'agent_proposal_confirmed', '6a6a6a6a-6a6a-4a6a-8a6a-6a6a6a6a6a6a', 'a5000001-0000-4000-8000-0000000000a5')$$,
  'the once-only key is per workspace');

select lives_ok($$insert into public.foundation_developer_audit_events (workspace_key, action, target_id, actor_user_id)
  values ('pilot-audit02', 'api_key_created', 'older-0002', 'a5000001-0000-4000-8000-0000000000a5')$$,
  'the older actions are not made unique by the new index');

set local role anon;
select throws_ok($$insert into public.foundation_developer_audit_events (workspace_key, action, target_id, actor_user_id)
  values ('pilot-audit02', 'agent_consent_denied', 'code-id-0006', 'a5000001-0000-4000-8000-0000000000a5')$$,
  '42501', null, 'anon cannot write the ledger');
reset role;

set local role authenticated;
select throws_ok($$insert into public.foundation_developer_audit_events (workspace_key, action, target_id, actor_user_id)
  values ('pilot-audit02', 'agent_consent_denied', 'code-id-0007', 'a5000001-0000-4000-8000-0000000000a5')$$,
  '42501', null, 'an authenticated person cannot write the ledger directly either: only the server does');
reset role;

-- Review N4: one withdrawal (a reject carrying the Undo's reason) per candidate.
-- foundation_review_decisions.workspace_key references foundation_billing_accounts, and the sign-up trigger on auth.users
-- (bootstrap_foundation_workspace_membership) creates a workspace and a member but no billing account: this file adds it, as
-- trial_ai_usage.sql does. The workspace key is 'pilot-' + the first 16 alphanumerics of the user id.
insert into public.foundation_billing_accounts (workspace_key, user_id, access_plan, subscription_status)
values ('pilot-a500000100004000', 'a5000001-0000-4000-8000-0000000000a5', 'observer_access', 'inactive');

insert into public.foundation_review_decisions (workspace_key, collection_id, manifest_digest, evidence_id, source_id, source_version_id, page_number, bbox_1000, action, reason, actor_user_id)
  values ('pilot-a500000100004000', 'collection-' || repeat('a', 32), 'sha256:' || repeat('b', 64), 'ev-1', 'src1', repeat('c', 32), 1, array[80, 120, 920, 320], 'accept',
          'An ordinary accept of the corrected candidate.', 'a5000001-0000-4000-8000-0000000000a5');
select lives_ok($$insert into public.foundation_review_decisions (workspace_key, collection_id, manifest_digest, evidence_id, source_id, source_version_id, page_number, bbox_1000, action, reason, actor_user_id)
  values ('pilot-a500000100004000', 'collection-' || repeat('a', 32), 'sha256:' || repeat('b', 64), 'ev-1', 'src1', repeat('c', 32), 1, array[80, 120, 920, 320], 'reject',
          'Label correction withdrawn in a signed-in TAVONEL session by the person who had confirmed it.', 'a5000001-0000-4000-8000-0000000000a5')$$,
  'the first withdrawal of a candidate is recorded, next to an earlier accept');
select throws_ok($$insert into public.foundation_review_decisions (workspace_key, collection_id, manifest_digest, evidence_id, source_id, source_version_id, page_number, bbox_1000, action, reason, actor_user_id)
  values ('pilot-a500000100004000', 'collection-' || repeat('a', 32), 'sha256:' || repeat('b', 64), 'ev-1', 'src1', repeat('c', 32), 1, array[80, 120, 920, 320], 'reject',
          'Label correction withdrawn in a signed-in TAVONEL session by the person who had confirmed it.', 'a5000001-0000-4000-8000-0000000000a5')$$,
  '23505', null, 'a second withdrawal of the same candidate is refused: two simultaneous undos leave one row');
select lives_ok($$insert into public.foundation_review_decisions (workspace_key, collection_id, manifest_digest, evidence_id, source_id, source_version_id, page_number, bbox_1000, action, reason, actor_user_id)
  values ('pilot-a500000100004000', 'collection-' || repeat('a', 32), 'sha256:' || repeat('b', 64), 'ev-1', 'src1', repeat('c', 32), 1, array[80, 120, 920, 320], 'reject',
          'A reviewer rejecting the same candidate for their own reason.', 'a5000001-0000-4000-8000-0000000000a5')$$,
  'the index covers only the withdrawal: any other reject of the candidate is still accepted');
select lives_ok($$insert into public.foundation_review_decisions (workspace_key, collection_id, manifest_digest, evidence_id, source_id, source_version_id, page_number, bbox_1000, action, reason, actor_user_id)
  values ('pilot-a500000100004000', 'collection-' || repeat('d', 32), 'sha256:' || repeat('b', 64), 'ev-1', 'src1', repeat('c', 32), 1, array[80, 120, 920, 320], 'reject',
          'Label correction withdrawn in a signed-in TAVONEL session by the person who had confirmed it.', 'a5000001-0000-4000-8000-0000000000a5')$$,
  'the key includes the collection: the same manifest digest in another collection is another candidate');

select * from finish();
rollback;
