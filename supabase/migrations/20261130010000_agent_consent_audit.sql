-- WO-AGENT-OAUTH-2 B2: the agent consent audit as durable rows.
--
-- DRAFT. Not applied by its author; the lead dispatches the hosted DB rehearsal (supabase/tests/agent_consent_audit.sql is the
-- proof) before this reaches any project. Ordering: 20261130010000, after the newest migration on main (20261127110000) and
-- after 20261130000000 (agent_grant_live_first_and_rotation, same work order).
--
-- Until now an agent's consent decision was a console line (lib/agent-oauth.ts `audit`). The ledger that already holds
-- api_key_created / api_key_rotated / api_key_revoked is foundation_developer_audit_events, whose `action` is a closed CHECK.
-- This widens that CHECK with six values (re-created whole, as 0019 and 20260911120100 did, so the twelve it already had are
-- re-typed here and the pgTAP file asserts they survived):
--   agent_consent_approved   a person approved an agent connection (target: the authorization code's id, which the grant's
--                            label carries as "#<first 12>" once the code is redeemed; details: requested and granted scopes)
--   agent_consent_denied     a signed-in person declined one
--   agent_grant_disconnected a grant ended (target: the grant id; details.via: person | sweep | code_replay)
--   agent_proposal_confirmed a person confirmed an agent-origin proposal (target: the proposal id), written BEFORE it executes
--   agent_proposal_rejected  a person rejected one
--   agent_proposal_undone    a person undid an executed one
-- and a partial unique index so a retry or a resume cannot write the same (workspace, action, target) twice.
--
-- Expand-only: a CHECK that admits every value it admitted before plus six, and one new index. No table, column or function
-- changes; no grant changes (service_role already has select and insert; anon and authenticated have nothing). Code that does
-- not know the new actions never writes them. Old rows are unaffected (the CHECK is re-validated against them: all hold).
-- Rollback: supabase/drafts/rollback-20261130010000-agent-consent-audit.sql (refuses while a row carries a new action).
begin;

alter table public.foundation_developer_audit_events
  drop constraint if exists foundation_developer_audit_events_action_check;
alter table public.foundation_developer_audit_events
  add constraint foundation_developer_audit_events_action_check check (action in (
    'api_key_created', 'api_key_revoked', 'api_key_rotated',
    'connection_created', 'connection_updated', 'connection_revoked', 'connection_batch_applied',
    'oauth_authorization_started', 'oauth_connection_created', 'oauth_connection_revoked',
    'oauth_connection_synced', 'oauth_connection_reauthorization_required',
    'agent_consent_approved', 'agent_consent_denied', 'agent_grant_disconnected',
    'agent_proposal_confirmed', 'agent_proposal_rejected', 'agent_proposal_undone'
  ));

create unique index if not exists foundation_developer_audit_agent_once_idx
  on public.foundation_developer_audit_events (workspace_key, action, target_id)
  where action in (
    'agent_consent_approved', 'agent_consent_denied', 'agent_grant_disconnected',
    'agent_proposal_confirmed', 'agent_proposal_rejected', 'agent_proposal_undone'
  );

commit;
