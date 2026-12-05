-- WO-AGENT-OAUTH-2: the Agent access list shows a grant with a usable credential first, and an OAuth agent grant can
-- rotate its credential (refresh) without becoming a new grant.
--
-- DRAFT. Not applied by its author; the lead dispatches the hosted DB rehearsal (supabase/tests/agent_grant_rotation.sql is
-- the proof) before this reaches any project. Ordering: 20261130000000, after the newest migration on main (20261127110000; 20261127060000 is taken by trial_intake_release_on_refusal).
--
-- 1. list_foundation_agent_grants (review-AGENT-OAUTH r1 P1, the complete fix; receipts/WO-AGENT-OAUTH-1/
--    DRAFT-list-live-agent-grants-first.sql made real). Before, the list sorted `revoked_at is null` first, so an OAuth grant
--    whose 15-minute credential had ended but whose row was never revoked sorted with the live ones, and about a hundred of
--    them pushed an older, still-live 30-day panel credential out of the 100-row list that revokes it. Now the first sort key
--    is "this grant is unrevoked and holds an unrevoked, unexpired credential", then unrevoked, then newest. Same signature,
--    same row set for a given limit; the order (and so which rows a cut list keeps) changes, and each row gains `live` (the boolean the order
--    already computed: unrevoked and holding an unrevoked, unexpired credential), so the Agent access panel can tell a grant whose credential family
--    ended by reuse detection (row unrevoked, every key revoked, `expiresAt` still the max over the revoked keys) from a live one. Old readers ignore the field. The sweep in
--    lib/agent-oauth.ts stays: it keeps the list short; this makes the order right however long it is.
--
-- 2. rotate_foundation_agent_grant_key (new). The refresh step of the agent OAuth resource (lib/agent-oauth.ts, behind
--    TAVONEL_AGENT_OAUTH_REFRESH_ENABLED). One call, one transaction:
--      - the grant must be live and the caller's, at the authorization revision the refresh token carries;
--      - the caller's membership must be active, at that revision, and owner or admin NOW (a removed or demoted member
--        cannot refresh: a role change bumps the revision, 20260920120000);
--      - the presented key must be this grant's. Live (revoked_at null; expired is fine, that is why one refreshes):
--        the requested scopes must be a non-empty subset of its scopes holding agent:read (narrowing only), the key is
--        revoked and a new key is inserted for the same grant with those scopes, audited as api_key_rotated;
--      - already revoked, within p_reuse_grace_seconds of its revocation, while the grant still holds another live
--        key: a concurrent duplicate of a refresh that already rotated. Refused (agent_refresh_superseded) and nothing is
--        revoked, so a second worker of the same client never ends the connection the first one just renewed;
--      - already revoked otherwise: reuse of a rotated-out refresh token. Every unrevoked key of the grant is revoked and
--        audited (details refreshReuse: true) and the call returns {reuse: true}; it does not raise, so the revocation
--        commits. The grant row stays: its open proposals still wait for the person, who can reject them or disconnect.
--    Lock order: kill-switch advisory (shared, as create_foundation_agent_grant) -> workspace advisory (as create, and as
--    the key-limit trigger takes on insert) -> grant row (for update, serialising rotations of one grant, as revoke) ->
--    membership row (for share) -> the grant's key rows. lock_timeout 2000 ms with lock_not_available mapped to
--    agent_grant_lock_timeout, as 20261117130300. The old key is revoked before the new one is inserted, so the 20-key cap
--    trigger never counts both.
--
-- Expand-type and idempotent: `create or replace` on the list (existing signature) and on the new function; no table,
-- column or constraint change; grants restated. Old code never calls the new function and reads the list's JSON, which only gained one field.
-- Rollback: supabase/drafts/rollback-20261130000000-agent-grant-live-first-and-rotation.sql.
-- predecessor-hash: public.list_foundation_agent_grants 204692a1a4b5411a81fd1c09e995c67a4a31cb928d1a6e46e4f815f83d788fb0
-- predecessor: public.list_foundation_agent_grants 20261117130100
begin;

create or replace function public.list_foundation_agent_grants(p_workspace_key text, p_user_id uuid, p_limit integer)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  if p_workspace_key is null or p_user_id is null or p_limit is null or p_limit not between 1 and 101 then
    raise exception 'agent_grant_request_invalid';
  end if;
  return coalesce((
    select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
        'grantId', r.grant_id, 'clientLabel', r.client_label, 'createdAt', r.created_at,
        'expiresAt', r.expires_at, 'revokedAt', r.revoked_at, 'lastUsedAt', r.last_used_at, 'live', r.live)
        order by r.live desc, (r.revoked_at is null) desc, r.created_at desc, r.grant_id desc)
      from (
        select g.grant_id, g.client_label, g.created_at, g.revoked_at,
               (select pg_catalog.max(k.expires_at) from public.foundation_api_keys k where k.agent_grant_id = g.grant_id) as expires_at,
               (select pg_catalog.max(k.last_used_at) from public.foundation_api_keys k where k.agent_grant_id = g.grant_id) as last_used_at,
               (g.revoked_at is null and exists (
                  select 1 from public.foundation_api_keys k
                   where k.agent_grant_id = g.grant_id and k.revoked_at is null
                     and (k.expires_at is null or k.expires_at > pg_catalog.clock_timestamp()))) as live
          from public.foundation_agent_grants g
         where g.workspace_key = p_workspace_key and g.user_id = p_user_id
         order by live desc, (g.revoked_at is null) desc, g.created_at desc, g.grant_id desc
         limit p_limit
      ) r), '[]'::jsonb);
end; $$;

create or replace function public.rotate_foundation_agent_grant_key(
  p_workspace_key text, p_actor_user_id uuid, p_grant_id uuid, p_authorization_revision bigint, p_presented_key_id uuid,
  p_key_prefix text, p_token_sha256 text, p_scopes text[], p_expires_at timestamptz, p_reuse_grace_seconds integer)
returns jsonb language plpgsql security definer set search_path = '' set lock_timeout = '2000ms' as $$
declare
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_grant public.foundation_agent_grants%rowtype;
  v_membership public.foundation_workspace_members%rowtype;
  v_old public.foundation_api_keys%rowtype;
  v_key public.foundation_api_keys%rowtype;
  v_revoked integer;
begin
  if p_workspace_key is null or p_workspace_key !~ '^pilot-[A-Za-z0-9]{1,16}$'
    or p_actor_user_id is null or p_grant_id is null or p_presented_key_id is null
    or p_authorization_revision is null or p_authorization_revision < 1
    or p_key_prefix is null or p_token_sha256 is null
    or p_scopes is null or pg_catalog.cardinality(p_scopes) < 1
    or not (p_scopes <@ array['agent:read', 'agent:propose']::text[]) or not ('agent:read' = any (p_scopes))
    or p_expires_at is null or p_expires_at <= v_now
    or p_reuse_grace_seconds is null or p_reuse_grace_seconds not between 0 and 300 then
    raise exception 'agent_grant_request_invalid';
  end if;

  begin
    perform pg_catalog.pg_advisory_xact_lock_shared(1414942284, 1);
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_workspace_key, 0));
    select * into v_grant from public.foundation_agent_grants
      where grant_id = p_grant_id and workspace_key = p_workspace_key and user_id = p_actor_user_id
      for update;
    if not found or v_grant.revoked_at is not null then
      raise exception 'agent_grant_not_found';
    end if;
    select * into v_membership from public.foundation_workspace_members
      where workspace_key = p_workspace_key and user_id = p_actor_user_id
      for share;
    if not found or v_membership.state <> 'active' or v_membership.role not in ('owner', 'admin')
      or v_membership.authorization_revision <> p_authorization_revision
      or v_grant.authorization_revision <> p_authorization_revision then
      raise exception 'api_key_authorization_changed';
    end if;
    select * into v_old from public.foundation_api_keys
      where key_id = p_presented_key_id and agent_grant_id = p_grant_id and workspace_key = p_workspace_key
      for update;
    if not found then
      raise exception 'agent_refresh_invalid';
    end if;

    if v_old.revoked_at is not null then
      if v_old.revoked_at > v_now - pg_catalog.make_interval(secs => p_reuse_grace_seconds) and exists (
          select 1 from public.foundation_api_keys k
           where k.agent_grant_id = p_grant_id and k.key_id <> v_old.key_id and k.revoked_at is null
             and k.expires_at > v_now) then
        raise exception 'agent_refresh_superseded';
      end if;
      with ended as (
        update public.foundation_api_keys set revoked_at = v_now
          where agent_grant_id = p_grant_id and revoked_at is null
          returning key_id
      ), audit as (
        insert into public.foundation_developer_audit_events (workspace_key, action, target_id, actor_user_id, details)
        select p_workspace_key, 'api_key_revoked', e.key_id::text, p_actor_user_id,
          pg_catalog.jsonb_build_object('tokenKind', 'agent', 'grantId', p_grant_id, 'refreshReuse', true)
          from ended e
        returning 1
      )
      select pg_catalog.count(*)::integer into v_revoked from audit;
      return pg_catalog.jsonb_build_object('reuse', true, 'grantId', p_grant_id, 'keysRevoked', v_revoked);
    end if;

    if not (p_scopes <@ v_old.scopes) then
      raise exception 'agent_refresh_scope_invalid';
    end if;
    update public.foundation_api_keys set revoked_at = v_now where key_id = v_old.key_id;
    insert into public.foundation_api_keys (
      workspace_key, name, key_prefix, token_sha256, scopes, created_by,
      expires_at, authorization_revision, token_kind, agent_grant_id
    ) values (
      p_workspace_key, 'Agent access', p_key_prefix, p_token_sha256, p_scopes, p_actor_user_id,
      p_expires_at, p_authorization_revision, 'agent', p_grant_id
    ) returning * into v_key;
    insert into public.foundation_developer_audit_events (
      workspace_key, action, target_id, actor_user_id, actor_key_id, details
    ) values (
      p_workspace_key, 'api_key_rotated', v_key.key_id::text, p_actor_user_id, null,
      pg_catalog.jsonb_build_object('tokenKind', 'agent', 'grantId', p_grant_id, 'previousKeyId', v_old.key_id,
        'scopes', p_scopes, 'authorizationRevision', p_authorization_revision)
    );
  exception when lock_not_available then
    raise exception 'agent_grant_lock_timeout' using errcode = 'lock_not_available';
  end;
  return pg_catalog.jsonb_build_object('reuse', false, 'grantId', p_grant_id, 'keyId', v_key.key_id,
    'keyPrefix', v_key.key_prefix, 'scopes', v_key.scopes, 'createdAt', v_key.created_at, 'expiresAt', v_key.expires_at);
end; $$;

do $$
declare
  v_fn text;
begin
  foreach v_fn in array array[
    'public.list_foundation_agent_grants(text, uuid, integer)',
    'public.rotate_foundation_agent_grant_key(text, uuid, uuid, bigint, uuid, text, text, text[], timestamptz, integer)'
  ] loop
    execute 'revoke all on function ' || v_fn || ' from public, anon, authenticated, service_role';
    execute 'grant execute on function ' || v_fn || ' to service_role';
  end loop;
end $$;

commit;
