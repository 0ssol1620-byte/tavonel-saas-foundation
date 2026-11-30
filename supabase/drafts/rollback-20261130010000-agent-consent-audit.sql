-- ---------------------------------------------------------------------------------------------
-- Rollback for migration 20261130010000_agent_consent_audit (WO-AGENT-OAUTH-2 B2).
--
-- Not a migration: run by hand, as one transaction, against the database where 20261130010000 was applied. It restores the
-- twelve-value action CHECK of 20260911120100 and drops the two indexes (the audit once-only index and the one-withdrawal-per-candidate
-- index on foundation_review_decisions; withdrawal rows already written stay: a rollback never deletes a review decision).
--
--   1. Refuses while any row carries one of the six agent actions: the CHECK would then fail on existing rows, and deleting
--      audit rows is not something a rollback does. Turn the agent flag off first (nothing then writes them); to go on, the
--      operator exports those rows, records them in the campaign ledger, and removes them by a separate, named decision.
--   2. Drops the index, then re-creates the CHECK without the six values.
--
-- Deployed code that writes the new actions then gets a 23514 from the store: an approval is refused with 503
-- AGENT_CONSENT_AUDIT_NOT_RECORDED and a confirmation with 503 PROPOSAL_AUDIT_NOT_RECORDED (no agent authority or effect
-- without its row); disconnects, rejections and undos are unaffected apart from a logged line. Turn
-- TAVONEL_AGENT_PROPOSALS_ENABLED off BEFORE running this file.
--
-- Recording it: this file does not edit supabase_migrations.schema_migrations. After it commits, the operator runs
--   delete from supabase_migrations.schema_migrations where version = '20261130010000';
-- in the same session, and writes the version, the time and who ran it into the campaign ledger.
\set ON_ERROR_STOP on
begin;

do $guard$
begin
  if to_regclass('public.foundation_developer_audit_agent_once_idx') is null then
    raise exception 'rollback-20261130010000 refused: the once-only index is not there (already rolled back, or never applied)';
  end if;
  if exists (select 1 from public.foundation_developer_audit_events where action like 'agent\_%') then
    raise exception 'rollback-20261130010000 refused: agent audit rows exist; they are never deleted by a rollback';
  end if;
end
$guard$;

drop index public.foundation_developer_audit_agent_once_idx;
drop index if exists public.foundation_review_decisions_one_withdrawal_idx;

alter table public.foundation_developer_audit_events
  drop constraint foundation_developer_audit_events_action_check;
alter table public.foundation_developer_audit_events
  add constraint foundation_developer_audit_events_action_check check (action in (
    'api_key_created', 'api_key_revoked', 'api_key_rotated',
    'connection_created', 'connection_updated', 'connection_revoked', 'connection_batch_applied',
    'oauth_authorization_started', 'oauth_connection_created', 'oauth_connection_revoked',
    'oauth_connection_synced', 'oauth_connection_reauthorization_required'
  ));

do $verify$
begin
  if to_regclass('public.foundation_developer_audit_agent_once_idx') is not null
    or to_regclass('public.foundation_review_decisions_one_withdrawal_idx') is not null
    or pg_get_constraintdef((select oid from pg_constraint where conname = 'foundation_developer_audit_events_action_check'
                              and conrelid = 'public.foundation_developer_audit_events'::regclass)) like '%agent\_%' then
    raise exception 'rollback-20261130010000 did not restore the 20260911120100 state';
  end if;
end
$verify$;

commit;
