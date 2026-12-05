-- WO-CN-05 (Connect: source grant, bridge credential, device login; design 4.1, 4.3, 13; threat T-6, T-9, T-11).
--
-- A source grant is what a person lets one computer's Bridge do: which actions, how many files, bytes and credits, until when,
-- whether anything may leave the computer, what the person's AI assistant may see. It is NOT an agent grant (foundation_agent_grants)
-- and its credential is NOT a foundation_api_keys row: the `token_kind` CHECK of foundation_api_keys is left alone and the credential
-- lives in its own table, so a Bridge token can never authenticate where a live, remote-MCP or agent key does (the audience is the
-- table). The token form is `tvnl_brg_<12>_<43>`; only its sha256 is stored; it is shown once, to the device that polled.
--
-- Tables (all RLS on, deny-all restrictive policy, no table grant; the only way in is the functions below):
--   foundation_source_grants        the grant and its envelope; used_* counters are written only by the approval step (CN-06)
--   foundation_bridge_credentials   one live credential per grant (rotation is a later work order), expiry never past the grant
--   foundation_device_logins        a login code pair (both hashed), pending -> approved -> consumed, or denied; single use, 10 minutes
--   foundation_source_grant_events  append-only receipts: event name + opaque ids + counts, never a name, path, token or content
--
-- Functions (security definer, search_path '', revoked from public, anon, authenticated and service_role, execute to service_role):
--   start_foundation_device_login       unauthenticated start of a login; at most 500 unexpired pending rows (device_login_busy)
--   approve_foundation_device_login     a signed-in owner/admin allows or denies; creates the grant; trial -> local-only only
--   poll_foundation_device_login        the device polls: pending / slow_down / denied / expired / approved (mints the credential once)
--   authenticate_foundation_bridge_credential   per request: credential, grant, expiry and membership revision, read at call time
--   list_foundation_source_grants, revoke_foundation_source_grant, revoke_all_foundation_source_grants (the kill switch)
--
-- Revocation never waits: every function that decides for a bridge reads the grant at call time, and the writes that spend (CN-06)
-- take the grant row `for update` so a revoke and a spend serialise on it.
-- Expand-only: new tables and new functions, nothing existing is changed. Reversed by
-- supabase/drafts/rollback-20261201000000-source-grants.sql.
begin;

create table public.foundation_source_grants (
  grant_id uuid primary key default gen_random_uuid(),
  workspace_key text not null check (workspace_key ~ '^pilot-[A-Za-z0-9]{1,16}$'),
  user_id uuid not null references auth.users(id) on delete restrict,
  device_label text not null check (pg_catalog.char_length(device_label) between 1 and 48 and device_label !~ '[[:cntrl:]]'),
  principal_kind text not null default 'local_bridge' check (principal_kind = 'local_bridge'),
  actions text[] not null check (pg_catalog.cardinality(actions) between 1 and 4
    and actions <@ array['list_metadata', 'read_content_local', 'upload_for_processing', 'watch']::text[]),
  root_ids text[] not null default '{}' check (pg_catalog.cardinality(root_ids) <= 32),
  exclude_profiles text[] not null default '{}' check (pg_catalog.cardinality(exclude_profiles) <= 32),
  max_files integer not null check (max_files between 1 and 100000),
  max_total_bytes bigint not null check (max_total_bytes between 1 and 1099511627776),
  max_credits integer not null check (max_credits between 0 and 10000000),
  max_credits_per_plan integer not null check (max_credits_per_plan between 0 and 10000000 and max_credits_per_plan <= max_credits),
  valid_until timestamptz not null,
  route_policy text not null check (route_policy in ('cloud_allowed', 'local_only')),
  share_with_agent text not null default 'aggregates' check (share_with_agent in ('aggregates', 'names', 'redacted_content')),
  auto_approve_plans boolean not null default false,
  authorization_revision bigint not null check (authorization_revision >= 1),
  consent jsonb not null check (pg_catalog.jsonb_typeof(consent) = 'object' and pg_catalog.octet_length(consent::text) <= 2048),
  used_files integer not null default 0 check (used_files >= 0),
  used_total_bytes bigint not null default 0 check (used_total_bytes >= 0),
  used_credits integer not null default 0 check (used_credits >= 0),
  created_at timestamptz not null default pg_catalog.clock_timestamp(),
  revoked_at timestamptz check (revoked_at is null or revoked_at >= created_at),
  check (valid_until > created_at),
  -- A grant that keeps everything on the computer carries no action that sends content to TAVONEL, and spends nothing.
  check (route_policy <> 'local_only' or (not 'upload_for_processing' = any(actions) and max_credits = 0)),
  -- The envelope is a hard bound: no counter passes its limit, whatever writes it.
  check (used_files <= max_files and used_total_bytes <= max_total_bytes and used_credits <= max_credits)
);
create index foundation_source_grants_owner_idx on public.foundation_source_grants (workspace_key, user_id, created_at desc);
create index foundation_source_grants_live_idx on public.foundation_source_grants (grant_id) where revoked_at is null;

create table public.foundation_bridge_credentials (
  credential_id uuid primary key default gen_random_uuid(),
  grant_id uuid not null references public.foundation_source_grants(grant_id) on delete restrict,
  workspace_key text not null check (workspace_key ~ '^pilot-[A-Za-z0-9]{1,16}$'),
  key_prefix text not null check (key_prefix ~ '^[A-Za-z0-9_-]{12}$'),
  token_sha256 text not null unique check (token_sha256 ~ '^[a-f0-9]{64}$'),
  created_at timestamptz not null default pg_catalog.clock_timestamp(),
  expires_at timestamptz not null,
  last_used_at timestamptz,
  revoked_at timestamptz check (revoked_at is null or revoked_at >= created_at),
  check (expires_at > created_at)
);
create unique index foundation_bridge_credentials_one_live_idx on public.foundation_bridge_credentials (grant_id) where revoked_at is null;

create table public.foundation_device_logins (
  login_id uuid primary key default gen_random_uuid(),
  device_code_sha256 text not null unique check (device_code_sha256 ~ '^[a-f0-9]{64}$'),
  user_code_sha256 text not null unique check (user_code_sha256 ~ '^[a-f0-9]{64}$'),
  device_label text not null check (pg_catalog.char_length(device_label) between 1 and 48 and device_label !~ '[[:cntrl:]]'),
  state text not null default 'pending' check (state in ('pending', 'approved', 'denied', 'consumed')),
  created_at timestamptz not null default pg_catalog.clock_timestamp(),
  expires_at timestamptz not null,
  last_polled_at timestamptz,
  decided_at timestamptz,
  workspace_key text check (workspace_key is null or workspace_key ~ '^pilot-[A-Za-z0-9]{1,16}$'),
  approved_by uuid references auth.users(id) on delete restrict,
  grant_id uuid references public.foundation_source_grants(grant_id) on delete restrict,
  check (expires_at > created_at),
  check ((state in ('approved', 'consumed')) = (grant_id is not null)),
  check ((state in ('approved', 'consumed', 'denied')) = (decided_at is not null))
);
create index foundation_device_logins_pending_idx on public.foundation_device_logins (expires_at) where state = 'pending';

create table public.foundation_source_grant_events (
  event_id bigint generated always as identity primary key,
  workspace_key text check (workspace_key is null or workspace_key ~ '^pilot-[A-Za-z0-9]{1,16}$'),
  grant_id uuid references public.foundation_source_grants(grant_id) on delete restrict,
  event text not null check (event ~ '^[a-z][a-z_]{0,47}$'),
  actor_user_id uuid references auth.users(id) on delete restrict,
  details jsonb not null default '{}'::jsonb check (pg_catalog.jsonb_typeof(details) = 'object' and pg_catalog.octet_length(details::text) <= 2048),
  created_at timestamptz not null default pg_catalog.clock_timestamp()
);
create index foundation_source_grant_events_grant_idx on public.foundation_source_grant_events (grant_id, event_id);

do $$
declare
  v_table text;
begin
  foreach v_table in array array['foundation_source_grants', 'foundation_bridge_credentials', 'foundation_device_logins', 'foundation_source_grant_events'] loop
    execute 'alter table public.' || v_table || ' enable row level security';
    execute 'revoke all on public.' || v_table || ' from public, anon, authenticated, service_role';
    execute 'create policy ' || v_table || '_no_client_access on public.' || v_table
      || ' as restrictive for all to anon, authenticated using (false) with check (false)';
  end loop;
end $$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- Device login
-- ---------------------------------------------------------------------------------------------------------------------------------

create function public.start_foundation_device_login(p_device_code_sha256 text, p_user_code_sha256 text, p_device_label text, p_ttl_seconds integer)
returns jsonb language plpgsql security definer set search_path = '' set statement_timeout = '3s' as $$
declare
  v_row public.foundation_device_logins%rowtype;
begin
  if p_device_code_sha256 is null or p_device_code_sha256 !~ '^[a-f0-9]{64}$'
    or p_user_code_sha256 is null or p_user_code_sha256 !~ '^[a-f0-9]{64}$'
    or p_device_label is null or pg_catalog.char_length(p_device_label) not between 1 and 48 or p_device_label ~ '[[:cntrl:]]'
    or p_ttl_seconds is null or p_ttl_seconds not between 60 and 900 then
    raise exception 'device_login_request_invalid';
  end if;
  -- Old rows are housekeeping, never evidence: the receipts are the events table.
  delete from public.foundation_device_logins where expires_at < pg_catalog.clock_timestamp() - interval '1 day' and state <> 'approved';
  -- The start is unauthenticated, so the number of codes waiting is bounded for everyone at once.
  if (select pg_catalog.count(*) from public.foundation_device_logins
       where state = 'pending' and expires_at > pg_catalog.clock_timestamp()) >= 500 then
    raise exception 'device_login_busy';
  end if;
  insert into public.foundation_device_logins (device_code_sha256, user_code_sha256, device_label, expires_at)
    values (p_device_code_sha256, p_user_code_sha256, p_device_label, pg_catalog.clock_timestamp() + pg_catalog.make_interval(secs => p_ttl_seconds))
    returning * into v_row;
  return pg_catalog.jsonb_build_object('loginId', v_row.login_id, 'expiresAt', v_row.expires_at);
end; $$;

create function public.approve_foundation_device_login(
  p_workspace_key text, p_actor_user_id uuid, p_authorization_revision bigint, p_user_code_sha256 text, p_decision text, p_trial boolean,
  p_actions text[], p_root_ids text[], p_exclude_profiles text[], p_max_files integer, p_max_total_bytes bigint, p_max_credits integer,
  p_max_credits_per_plan integer, p_valid_until timestamptz, p_route_policy text, p_share_with_agent text, p_auto_approve boolean, p_consent jsonb)
returns jsonb language plpgsql security definer set search_path = '' set statement_timeout = '3s' as $$
declare
  v_login public.foundation_device_logins%rowtype;
  v_member public.foundation_workspace_members%rowtype;
  v_grant public.foundation_source_grants%rowtype;
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_id text;
begin
  if p_workspace_key is null or p_workspace_key !~ '^pilot-[A-Za-z0-9]{1,16}$' or p_actor_user_id is null or p_authorization_revision is null
    or p_user_code_sha256 is null or p_user_code_sha256 !~ '^[a-f0-9]{64}$' or p_decision is null or p_decision not in ('allow', 'deny') then
    raise exception 'source_grant_request_invalid';
  end if;

  -- Same serial order as the agent grant: the workspace, then the person's membership, then the login row.
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_workspace_key, 0));
  select * into v_member from public.foundation_workspace_members where workspace_key = p_workspace_key and user_id = p_actor_user_id for update;
  if not found or v_member.state <> 'active' or v_member.authorization_revision <> p_authorization_revision then
    raise exception 'api_key_authorization_changed';
  end if;
  -- A Bridge can start spending in this workspace: an owner's or an administrator's act, never a member's.
  if v_member.role not in ('owner', 'admin') then
    raise exception 'source_grant_role_required';
  end if;

  select * into v_login from public.foundation_device_logins where user_code_sha256 = p_user_code_sha256 for update;
  if not found then
    raise exception 'device_code_invalid';
  end if;
  if v_login.state <> 'pending' then
    raise exception 'device_code_used';
  end if;
  if v_login.expires_at <= v_now then
    raise exception 'device_code_expired';
  end if;

  if p_decision = 'deny' then
    update public.foundation_device_logins set state = 'denied', decided_at = v_now, workspace_key = p_workspace_key, approved_by = p_actor_user_id
      where login_id = v_login.login_id;
    insert into public.foundation_source_grant_events (workspace_key, event, actor_user_id, details)
      values (p_workspace_key, 'device_login_denied', p_actor_user_id, '{}'::jsonb);
    return pg_catalog.jsonb_build_object('status', 'denied');
  end if;

  if p_actions is null or p_root_ids is null or p_exclude_profiles is null or p_max_files is null or p_max_total_bytes is null
    or p_max_credits is null or p_max_credits_per_plan is null or p_valid_until is null or p_route_policy is null
    or p_share_with_agent is null or p_auto_approve is null or p_trial is null or p_consent is null
    or p_valid_until <= v_now + interval '1 minute' or p_valid_until > v_now + interval '90 days' then
    raise exception 'source_grant_request_invalid';
  end if;
  foreach v_id in array p_root_ids loop
    if v_id is null or v_id !~ '^[A-Za-z0-9_-]{1,64} raise exception 'source_grant_request_invalid'; end if;
  end loop;
  foreach v_id in array p_exclude_profiles loop
    if v_id is null or v_id !~ '^[a-z][a-z0-9_]{0,31} raise exception 'source_grant_request_invalid'; end if;
  end loop;
  -- A free evaluation may scan and build on its own computer; it cannot send files (design D-trial, WO acceptance).
  if p_trial and ('upload_for_processing' = any(p_actions) or p_route_policy <> 'local_only') then
    raise exception 'source_grant_trial_local_only';
  end if;
  if (select pg_catalog.count(*) from public.foundation_source_grants
       where workspace_key = p_workspace_key and user_id = p_actor_user_id and revoked_at is null and valid_until > v_now) >= 10 then
    raise exception 'source_grant_limit';
  end if;

  insert into public.foundation_source_grants (
    workspace_key, user_id, device_label, actions, root_ids, exclude_profiles, max_files, max_total_bytes, max_credits,
    max_credits_per_plan, valid_until, route_policy, share_with_agent, auto_approve_plans, authorization_revision, consent)
  values (
    p_workspace_key, p_actor_user_id, v_login.device_label, p_actions, p_root_ids, p_exclude_profiles, p_max_files, p_max_total_bytes,
    p_max_credits, p_max_credits_per_plan, p_valid_until, p_route_policy, p_share_with_agent, p_auto_approve, p_authorization_revision, p_consent)
  returning * into v_grant;
  update public.foundation_device_logins
    set state = 'approved', decided_at = v_now, workspace_key = p_workspace_key, approved_by = p_actor_user_id, grant_id = v_grant.grant_id
    where login_id = v_login.login_id;
  insert into public.foundation_source_grant_events (workspace_key, grant_id, event, actor_user_id, details)
    values (p_workspace_key, v_grant.grant_id, 'grant_created', p_actor_user_id,
      pg_catalog.jsonb_build_object('routePolicy', p_route_policy, 'shareWithAgent', p_share_with_agent, 'autoApprovePlans', p_auto_approve,
        'trial', p_trial, 'consentTextVersion', p_consent->>'textVersion'));
  return pg_catalog.jsonb_build_object('status', 'approved', 'grantId', v_grant.grant_id, 'validUntil', v_grant.valid_until);
end; $$;

create function public.poll_foundation_device_login(p_device_code_sha256 text, p_key_prefix text, p_token_sha256 text, p_credential_ttl_seconds integer, p_min_interval_seconds integer)
returns jsonb language plpgsql security definer set search_path = '' set statement_timeout = '3s' as $$
declare
  v_login public.foundation_device_logins%rowtype;
  v_grant public.foundation_source_grants%rowtype;
  v_cred public.foundation_bridge_credentials%rowtype;
  v_now timestamptz := pg_catalog.clock_timestamp();
begin
  if p_device_code_sha256 is null or p_device_code_sha256 !~ '^[a-f0-9]{64}$'
    or p_key_prefix is null or p_key_prefix !~ '^[A-Za-z0-9_-]{12}$'
    or p_token_sha256 is null or p_token_sha256 !~ '^[a-f0-9]{64}$'
    or p_credential_ttl_seconds is null or p_credential_ttl_seconds not between 60 and 2592000
    or p_min_interval_seconds is null or p_min_interval_seconds not between 1 and 60 then
    raise exception 'device_login_request_invalid';
  end if;
  select * into v_login from public.foundation_device_logins where device_code_sha256 = p_device_code_sha256 for update;
  if not found then
    raise exception 'device_code_invalid';
  end if;
  if v_login.state = 'consumed' then
    raise exception 'device_code_used';
  end if;
  if v_login.state = 'denied' then
    return pg_catalog.jsonb_build_object('status', 'denied');
  end if;
  if v_login.expires_at <= v_now then
    return pg_catalog.jsonb_build_object('status', 'expired');
  end if;
  if v_login.state = 'pending' then
    if v_login.last_polled_at is not null and v_now - v_login.last_polled_at < pg_catalog.make_interval(secs => p_min_interval_seconds) then
      return pg_catalog.jsonb_build_object('status', 'slow_down');
    end if;
    update public.foundation_device_logins set last_polled_at = v_now where login_id = v_login.login_id;
    return pg_catalog.jsonb_build_object('status', 'pending');
  end if;

  -- approved: the one moment the credential exists. The grant is read for share, so a revoke and this mint serialise.
  select * into v_grant from public.foundation_source_grants where grant_id = v_login.grant_id for share;
  if not found or v_grant.revoked_at is not null or v_grant.valid_until <= v_now then
    return pg_catalog.jsonb_build_object('status', 'revoked');
  end if;
  insert into public.foundation_bridge_credentials (grant_id, workspace_key, key_prefix, token_sha256, expires_at)
    values (v_grant.grant_id, v_grant.workspace_key, p_key_prefix, p_token_sha256,
      least(v_grant.valid_until, v_now + pg_catalog.make_interval(secs => p_credential_ttl_seconds)))
    returning * into v_cred;
  update public.foundation_device_logins set state = 'consumed', last_polled_at = v_now where login_id = v_login.login_id;
  insert into public.foundation_source_grant_events (workspace_key, grant_id, event, actor_user_id, details)
    values (v_grant.workspace_key, v_grant.grant_id, 'credential_issued', null, '{}'::jsonb);
  return pg_catalog.jsonb_build_object(
    'status', 'approved', 'grantId', v_grant.grant_id, 'credentialId', v_cred.credential_id, 'expiresAt', v_cred.expires_at,
    'validUntil', v_grant.valid_until, 'actions', v_grant.actions, 'routePolicy', v_grant.route_policy,
    'shareWithAgent', v_grant.share_with_agent, 'maxFiles', v_grant.max_files, 'maxTotalBytes', v_grant.max_total_bytes,
    'maxCredits', v_grant.max_credits, 'maxCreditsPerPlan', v_grant.max_credits_per_plan);
end; $$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- Per-request authentication of a Bridge credential (accepted only on /api/v1/ingest/**, enforced by lib/bridge-auth.ts)
-- ---------------------------------------------------------------------------------------------------------------------------------

create function public.authenticate_foundation_bridge_credential(p_token_sha256 text)
returns jsonb language plpgsql security definer set search_path = '' set statement_timeout = '3s' as $$
declare
  v_cred public.foundation_bridge_credentials%rowtype;
  v_grant public.foundation_source_grants%rowtype;
  v_member public.foundation_workspace_members%rowtype;
  v_now timestamptz := pg_catalog.clock_timestamp();
begin
  if p_token_sha256 is null or p_token_sha256 !~ '^[a-f0-9]{64}$' then
    return null;
  end if;
  select * into v_cred from public.foundation_bridge_credentials where token_sha256 = p_token_sha256;
  if not found then
    return null;
  end if;
  select * into v_grant from public.foundation_source_grants where grant_id = v_cred.grant_id;
  if not found then
    return null;
  end if;
  -- Read at call time, every time: a revoke is the next request's refusal. Order: ended by the person, then by time, then by the workspace.
  if v_cred.revoked_at is not null or v_grant.revoked_at is not null then
    return pg_catalog.jsonb_build_object('ok', false, 'reason', 'revoked');
  end if;
  if v_cred.expires_at <= v_now or v_grant.valid_until <= v_now then
    return pg_catalog.jsonb_build_object('ok', false, 'reason', 'expired');
  end if;
  select * into v_member from public.foundation_workspace_members where workspace_key = v_grant.workspace_key and user_id = v_grant.user_id;
  if not found or v_member.state <> 'active' or v_member.role not in ('owner', 'admin')
    or v_member.authorization_revision <> v_grant.authorization_revision then
    return pg_catalog.jsonb_build_object('ok', false, 'reason', 'authorization_changed');
  end if;
  if v_cred.last_used_at is null or v_cred.last_used_at < v_now - interval '1 minute' then
    update public.foundation_bridge_credentials set last_used_at = v_now where credential_id = v_cred.credential_id;
  end if;
  return pg_catalog.jsonb_build_object(
    'ok', true, 'credentialId', v_cred.credential_id, 'grantId', v_grant.grant_id, 'workspaceKey', v_grant.workspace_key,
    'userId', v_grant.user_id, 'authorizationRevision', v_grant.authorization_revision, 'deviceLabel', v_grant.device_label,
    'actions', v_grant.actions, 'routePolicy', v_grant.route_policy, 'shareWithAgent', v_grant.share_with_agent,
    'autoApprovePlans', v_grant.auto_approve_plans, 'validUntil', v_grant.valid_until,
    'maxFiles', v_grant.max_files, 'maxTotalBytes', v_grant.max_total_bytes, 'maxCredits', v_grant.max_credits,
    'maxCreditsPerPlan', v_grant.max_credits_per_plan, 'usedFiles', v_grant.used_files, 'usedTotalBytes', v_grant.used_total_bytes,
    'usedCredits', v_grant.used_credits);
end; $$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- The person's own list, revoke, and the kill switch
-- ---------------------------------------------------------------------------------------------------------------------------------

create function public.list_foundation_source_grants(p_workspace_key text, p_user_id uuid, p_limit integer)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  if p_workspace_key is null or p_user_id is null or p_limit is null or p_limit not between 1 and 101 then
    raise exception 'source_grant_request_invalid';
  end if;
  return coalesce((
    select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
        'grantId', r.grant_id, 'deviceLabel', r.device_label, 'actions', r.actions, 'routePolicy', r.route_policy,
        'shareWithAgent', r.share_with_agent, 'autoApprovePlans', r.auto_approve_plans, 'validUntil', r.valid_until,
        'maxFiles', r.max_files, 'maxTotalBytes', r.max_total_bytes, 'maxCredits', r.max_credits, 'maxCreditsPerPlan', r.max_credits_per_plan,
        'usedFiles', r.used_files, 'usedTotalBytes', r.used_total_bytes, 'usedCredits', r.used_credits,
        'createdAt', r.created_at, 'revokedAt', r.revoked_at, 'lastUsedAt', r.last_used_at, 'live', r.live)
        order by r.live desc, r.created_at desc, r.grant_id desc)
      from (
        select g.*, (g.revoked_at is null and g.valid_until > pg_catalog.clock_timestamp()) as live,
               (select pg_catalog.max(c.last_used_at) from public.foundation_bridge_credentials c where c.grant_id = g.grant_id) as last_used_at
          from public.foundation_source_grants g
         where g.workspace_key = p_workspace_key and g.user_id = p_user_id
         order by (g.revoked_at is null and g.valid_until > pg_catalog.clock_timestamp()) desc, g.created_at desc, g.grant_id desc
         limit p_limit
      ) r), '[]'::jsonb);
end; $$;

create function public.revoke_foundation_source_grant(p_workspace_key text, p_grant_id uuid, p_actor_user_id uuid)
returns jsonb language plpgsql security definer set search_path = '' set statement_timeout = '3s' as $$
declare
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_creds integer;
begin
  if p_workspace_key is null or p_grant_id is null or p_actor_user_id is null then
    raise exception 'source_grant_request_invalid';
  end if;
  -- The grant row first: a spend that holds it finishes before this revoke, and one that comes after sees the revoke.
  perform 1 from public.foundation_source_grants
    where grant_id = p_grant_id and workspace_key = p_workspace_key and user_id = p_actor_user_id and revoked_at is null for update;
  if not found then
    raise exception 'source_grant_not_found';
  end if;
  update public.foundation_source_grants set revoked_at = v_now where grant_id = p_grant_id;
  update public.foundation_bridge_credentials set revoked_at = v_now where grant_id = p_grant_id and revoked_at is null;
  get diagnostics v_creds = row_count;
  insert into public.foundation_source_grant_events (workspace_key, grant_id, event, actor_user_id, details)
    values (p_workspace_key, p_grant_id, 'grant_revoked', p_actor_user_id, pg_catalog.jsonb_build_object('credentialsRevoked', v_creds));
  return pg_catalog.jsonb_build_object('revokedAt', v_now, 'credentialsRevoked', v_creds);
end; $$;

create function public.revoke_all_foundation_source_grants()
returns jsonb language plpgsql security definer set search_path = '' set statement_timeout = '30s' as $$
declare
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_grants integer;
  v_creds integer;
  v_logins integer;
begin
  perform 1 from public.foundation_source_grants where revoked_at is null for update;
  with g as (
    update public.foundation_source_grants set revoked_at = v_now where revoked_at is null returning grant_id, workspace_key
  ), ev as (
    insert into public.foundation_source_grant_events (workspace_key, grant_id, event, details)
    select workspace_key, grant_id, 'grant_revoked_kill_switch', '{}'::jsonb from g returning 1
  )
  select pg_catalog.count(*)::integer into v_grants from g;
  update public.foundation_bridge_credentials set revoked_at = v_now where revoked_at is null;
  get diagnostics v_creds = row_count;
  -- A code approved before the switch must not mint a credential after it (poll also re-reads the grant), and a pending one is closed.
  update public.foundation_device_logins set state = 'denied', decided_at = v_now, grant_id = null where state in ('pending');
  get diagnostics v_logins = row_count;
  return pg_catalog.jsonb_build_object('grants', v_grants, 'credentials', v_creds, 'logins', v_logins);
end; $$;

do $$
declare
  v_fn text;
begin
  foreach v_fn in array array[
    'public.start_foundation_device_login(text, text, text, integer)',
    'public.approve_foundation_device_login(text, uuid, bigint, text, text, boolean, text[], text[], text[], integer, bigint, integer, integer, timestamptz, text, text, boolean, jsonb)',
    'public.poll_foundation_device_login(text, text, text, integer, integer)',
    'public.authenticate_foundation_bridge_credential(text)',
    'public.list_foundation_source_grants(text, uuid, integer)',
    'public.revoke_foundation_source_grant(text, uuid, uuid)',
    'public.revoke_all_foundation_source_grants()'
  ] loop
    execute 'revoke all on function ' || v_fn || ' from public, anon, authenticated, service_role';
    execute 'grant execute on function ' || v_fn || ' to service_role';
  end loop;
end $$;

commit;
 then raise exception 'source_grant_request_invalid'; end if;
  end loop;
  foreach v_id in array p_exclude_profiles loop
    if v_id !~ '^[a-z][a-z0-9_]{0,31}$' then raise exception 'source_grant_request_invalid'; end if;
  end loop;
  -- A free evaluation may scan and build on its own computer; it cannot send files (design D-trial, WO acceptance).
  if p_trial and ('upload_for_processing' = any(p_actions) or p_route_policy <> 'local_only') then
    raise exception 'source_grant_trial_local_only';
  end if;
  if (select pg_catalog.count(*) from public.foundation_source_grants
       where workspace_key = p_workspace_key and user_id = p_actor_user_id and revoked_at is null and valid_until > v_now) >= 10 then
    raise exception 'source_grant_limit';
  end if;

  insert into public.foundation_source_grants (
    workspace_key, user_id, device_label, actions, root_ids, exclude_profiles, max_files, max_total_bytes, max_credits,
    max_credits_per_plan, valid_until, route_policy, share_with_agent, auto_approve_plans, authorization_revision, consent)
  values (
    p_workspace_key, p_actor_user_id, v_login.device_label, p_actions, p_root_ids, p_exclude_profiles, p_max_files, p_max_total_bytes,
    p_max_credits, p_max_credits_per_plan, p_valid_until, p_route_policy, p_share_with_agent, p_auto_approve, p_authorization_revision, p_consent)
  returning * into v_grant;
  update public.foundation_device_logins
    set state = 'approved', decided_at = v_now, workspace_key = p_workspace_key, approved_by = p_actor_user_id, grant_id = v_grant.grant_id
    where login_id = v_login.login_id;
  insert into public.foundation_source_grant_events (workspace_key, grant_id, event, actor_user_id, details)
    values (p_workspace_key, v_grant.grant_id, 'grant_created', p_actor_user_id,
      pg_catalog.jsonb_build_object('routePolicy', p_route_policy, 'shareWithAgent', p_share_with_agent, 'autoApprovePlans', p_auto_approve,
        'trial', p_trial, 'consentTextVersion', p_consent->>'textVersion'));
  return pg_catalog.jsonb_build_object('status', 'approved', 'grantId', v_grant.grant_id, 'validUntil', v_grant.valid_until);
end; $$;

create function public.poll_foundation_device_login(p_device_code_sha256 text, p_key_prefix text, p_token_sha256 text, p_credential_ttl_seconds integer, p_min_interval_seconds integer)
returns jsonb language plpgsql security definer set search_path = '' set statement_timeout = '3s' as $$
declare
  v_login public.foundation_device_logins%rowtype;
  v_grant public.foundation_source_grants%rowtype;
  v_cred public.foundation_bridge_credentials%rowtype;
  v_now timestamptz := pg_catalog.clock_timestamp();
begin
  if p_device_code_sha256 is null or p_device_code_sha256 !~ '^[a-f0-9]{64}$'
    or p_key_prefix is null or p_key_prefix !~ '^[A-Za-z0-9_-]{12}$'
    or p_token_sha256 is null or p_token_sha256 !~ '^[a-f0-9]{64}$'
    or p_credential_ttl_seconds is null or p_credential_ttl_seconds not between 60 and 2592000
    or p_min_interval_seconds is null or p_min_interval_seconds not between 1 and 60 then
    raise exception 'device_login_request_invalid';
  end if;
  select * into v_login from public.foundation_device_logins where device_code_sha256 = p_device_code_sha256 for update;
  if not found then
    raise exception 'device_code_invalid';
  end if;
  if v_login.state = 'consumed' then
    raise exception 'device_code_used';
  end if;
  if v_login.state = 'denied' then
    return pg_catalog.jsonb_build_object('status', 'denied');
  end if;
  if v_login.expires_at <= v_now then
    return pg_catalog.jsonb_build_object('status', 'expired');
  end if;
  if v_login.state = 'pending' then
    if v_login.last_polled_at is not null and v_now - v_login.last_polled_at < pg_catalog.make_interval(secs => p_min_interval_seconds) then
      return pg_catalog.jsonb_build_object('status', 'slow_down');
    end if;
    update public.foundation_device_logins set last_polled_at = v_now where login_id = v_login.login_id;
    return pg_catalog.jsonb_build_object('status', 'pending');
  end if;

  -- approved: the one moment the credential exists. The grant is read for share, so a revoke and this mint serialise.
  select * into v_grant from public.foundation_source_grants where grant_id = v_login.grant_id for share;
  if not found or v_grant.revoked_at is not null or v_grant.valid_until <= v_now then
    return pg_catalog.jsonb_build_object('status', 'revoked');
  end if;
  insert into public.foundation_bridge_credentials (grant_id, workspace_key, key_prefix, token_sha256, expires_at)
    values (v_grant.grant_id, v_grant.workspace_key, p_key_prefix, p_token_sha256,
      least(v_grant.valid_until, v_now + pg_catalog.make_interval(secs => p_credential_ttl_seconds)))
    returning * into v_cred;
  update public.foundation_device_logins set state = 'consumed', last_polled_at = v_now where login_id = v_login.login_id;
  insert into public.foundation_source_grant_events (workspace_key, grant_id, event, actor_user_id, details)
    values (v_grant.workspace_key, v_grant.grant_id, 'credential_issued', null, '{}'::jsonb);
  return pg_catalog.jsonb_build_object(
    'status', 'approved', 'grantId', v_grant.grant_id, 'credentialId', v_cred.credential_id, 'expiresAt', v_cred.expires_at,
    'validUntil', v_grant.valid_until, 'actions', v_grant.actions, 'routePolicy', v_grant.route_policy,
    'shareWithAgent', v_grant.share_with_agent, 'maxFiles', v_grant.max_files, 'maxTotalBytes', v_grant.max_total_bytes,
    'maxCredits', v_grant.max_credits, 'maxCreditsPerPlan', v_grant.max_credits_per_plan);
end; $$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- Per-request authentication of a Bridge credential (accepted only on /api/v1/ingest/**, enforced by lib/bridge-auth.ts)
-- ---------------------------------------------------------------------------------------------------------------------------------

create function public.authenticate_foundation_bridge_credential(p_token_sha256 text)
returns jsonb language plpgsql security definer set search_path = '' set statement_timeout = '3s' as $$
declare
  v_cred public.foundation_bridge_credentials%rowtype;
  v_grant public.foundation_source_grants%rowtype;
  v_member public.foundation_workspace_members%rowtype;
  v_now timestamptz := pg_catalog.clock_timestamp();
begin
  if p_token_sha256 is null or p_token_sha256 !~ '^[a-f0-9]{64}$' then
    return null;
  end if;
  select * into v_cred from public.foundation_bridge_credentials where token_sha256 = p_token_sha256;
  if not found then
    return null;
  end if;
  select * into v_grant from public.foundation_source_grants where grant_id = v_cred.grant_id;
  if not found then
    return null;
  end if;
  -- Read at call time, every time: a revoke is the next request's refusal. Order: ended by the person, then by time, then by the workspace.
  if v_cred.revoked_at is not null or v_grant.revoked_at is not null then
    return pg_catalog.jsonb_build_object('ok', false, 'reason', 'revoked');
  end if;
  if v_cred.expires_at <= v_now or v_grant.valid_until <= v_now then
    return pg_catalog.jsonb_build_object('ok', false, 'reason', 'expired');
  end if;
  select * into v_member from public.foundation_workspace_members where workspace_key = v_grant.workspace_key and user_id = v_grant.user_id;
  if not found or v_member.state <> 'active' or v_member.role not in ('owner', 'admin')
    or v_member.authorization_revision <> v_grant.authorization_revision then
    return pg_catalog.jsonb_build_object('ok', false, 'reason', 'authorization_changed');
  end if;
  if v_cred.last_used_at is null or v_cred.last_used_at < v_now - interval '1 minute' then
    update public.foundation_bridge_credentials set last_used_at = v_now where credential_id = v_cred.credential_id;
  end if;
  return pg_catalog.jsonb_build_object(
    'ok', true, 'credentialId', v_cred.credential_id, 'grantId', v_grant.grant_id, 'workspaceKey', v_grant.workspace_key,
    'userId', v_grant.user_id, 'authorizationRevision', v_grant.authorization_revision, 'deviceLabel', v_grant.device_label,
    'actions', v_grant.actions, 'routePolicy', v_grant.route_policy, 'shareWithAgent', v_grant.share_with_agent,
    'autoApprovePlans', v_grant.auto_approve_plans, 'validUntil', v_grant.valid_until,
    'maxFiles', v_grant.max_files, 'maxTotalBytes', v_grant.max_total_bytes, 'maxCredits', v_grant.max_credits,
    'maxCreditsPerPlan', v_grant.max_credits_per_plan, 'usedFiles', v_grant.used_files, 'usedTotalBytes', v_grant.used_total_bytes,
    'usedCredits', v_grant.used_credits);
end; $$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- The person's own list, revoke, and the kill switch
-- ---------------------------------------------------------------------------------------------------------------------------------

create function public.list_foundation_source_grants(p_workspace_key text, p_user_id uuid, p_limit integer)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  if p_workspace_key is null or p_user_id is null or p_limit is null or p_limit not between 1 and 101 then
    raise exception 'source_grant_request_invalid';
  end if;
  return coalesce((
    select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
        'grantId', r.grant_id, 'deviceLabel', r.device_label, 'actions', r.actions, 'routePolicy', r.route_policy,
        'shareWithAgent', r.share_with_agent, 'autoApprovePlans', r.auto_approve_plans, 'validUntil', r.valid_until,
        'maxFiles', r.max_files, 'maxTotalBytes', r.max_total_bytes, 'maxCredits', r.max_credits, 'maxCreditsPerPlan', r.max_credits_per_plan,
        'usedFiles', r.used_files, 'usedTotalBytes', r.used_total_bytes, 'usedCredits', r.used_credits,
        'createdAt', r.created_at, 'revokedAt', r.revoked_at, 'lastUsedAt', r.last_used_at, 'live', r.live)
        order by r.live desc, r.created_at desc, r.grant_id desc)
      from (
        select g.*, (g.revoked_at is null and g.valid_until > pg_catalog.clock_timestamp()) as live,
               (select pg_catalog.max(c.last_used_at) from public.foundation_bridge_credentials c where c.grant_id = g.grant_id) as last_used_at
          from public.foundation_source_grants g
         where g.workspace_key = p_workspace_key and g.user_id = p_user_id
         order by (g.revoked_at is null and g.valid_until > pg_catalog.clock_timestamp()) desc, g.created_at desc, g.grant_id desc
         limit p_limit
      ) r), '[]'::jsonb);
end; $$;

create function public.revoke_foundation_source_grant(p_workspace_key text, p_grant_id uuid, p_actor_user_id uuid)
returns jsonb language plpgsql security definer set search_path = '' set statement_timeout = '3s' as $$
declare
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_creds integer;
begin
  if p_workspace_key is null or p_grant_id is null or p_actor_user_id is null then
    raise exception 'source_grant_request_invalid';
  end if;
  -- The grant row first: a spend that holds it finishes before this revoke, and one that comes after sees the revoke.
  perform 1 from public.foundation_source_grants
    where grant_id = p_grant_id and workspace_key = p_workspace_key and user_id = p_actor_user_id and revoked_at is null for update;
  if not found then
    raise exception 'source_grant_not_found';
  end if;
  update public.foundation_source_grants set revoked_at = v_now where grant_id = p_grant_id;
  update public.foundation_bridge_credentials set revoked_at = v_now where grant_id = p_grant_id and revoked_at is null;
  get diagnostics v_creds = row_count;
  insert into public.foundation_source_grant_events (workspace_key, grant_id, event, actor_user_id, details)
    values (p_workspace_key, p_grant_id, 'grant_revoked', p_actor_user_id, pg_catalog.jsonb_build_object('credentialsRevoked', v_creds));
  return pg_catalog.jsonb_build_object('revokedAt', v_now, 'credentialsRevoked', v_creds);
end; $$;

create function public.revoke_all_foundation_source_grants()
returns jsonb language plpgsql security definer set search_path = '' set statement_timeout = '30s' as $$
declare
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_grants integer;
  v_creds integer;
  v_logins integer;
begin
  perform 1 from public.foundation_source_grants where revoked_at is null for update;
  with g as (
    update public.foundation_source_grants set revoked_at = v_now where revoked_at is null returning grant_id, workspace_key
  ), ev as (
    insert into public.foundation_source_grant_events (workspace_key, grant_id, event, details)
    select workspace_key, grant_id, 'grant_revoked_kill_switch', '{}'::jsonb from g returning 1
  )
  select pg_catalog.count(*)::integer into v_grants from g;
  update public.foundation_bridge_credentials set revoked_at = v_now where revoked_at is null;
  get diagnostics v_creds = row_count;
  -- A code approved before the switch must not mint a credential after it (poll also re-reads the grant), and a pending one is closed.
  update public.foundation_device_logins set state = 'denied', decided_at = v_now, grant_id = null where state in ('pending');
  get diagnostics v_logins = row_count;
  return pg_catalog.jsonb_build_object('grants', v_grants, 'credentials', v_creds, 'logins', v_logins);
end; $$;

do $$
declare
  v_fn text;
begin
  foreach v_fn in array array[
    'public.start_foundation_device_login(text, text, text, integer)',
    'public.approve_foundation_device_login(text, uuid, bigint, text, text, boolean, text[], text[], text[], integer, bigint, integer, integer, timestamptz, text, text, boolean, jsonb)',
    'public.poll_foundation_device_login(text, text, text, integer, integer)',
    'public.authenticate_foundation_bridge_credential(text)',
    'public.list_foundation_source_grants(text, uuid, integer)',
    'public.revoke_foundation_source_grant(text, uuid, uuid)',
    'public.revoke_all_foundation_source_grants()'
  ] loop
    execute 'revoke all on function ' || v_fn || ' from public, anon, authenticated, service_role';
    execute 'grant execute on function ' || v_fn || ' to service_role';
  end loop;
end $$;

commit;
 then raise exception 'source_grant_request_invalid'; end if;
  end loop;
  -- A free evaluation may scan and build on its own computer; it cannot send files (design D-trial, WO acceptance).
  if p_trial and ('upload_for_processing' = any(p_actions) or p_route_policy <> 'local_only') then
    raise exception 'source_grant_trial_local_only';
  end if;
  if (select pg_catalog.count(*) from public.foundation_source_grants
       where workspace_key = p_workspace_key and user_id = p_actor_user_id and revoked_at is null and valid_until > v_now) >= 10 then
    raise exception 'source_grant_limit';
  end if;

  insert into public.foundation_source_grants (
    workspace_key, user_id, device_label, actions, root_ids, exclude_profiles, max_files, max_total_bytes, max_credits,
    max_credits_per_plan, valid_until, route_policy, share_with_agent, auto_approve_plans, authorization_revision, consent)
  values (
    p_workspace_key, p_actor_user_id, v_login.device_label, p_actions, p_root_ids, p_exclude_profiles, p_max_files, p_max_total_bytes,
    p_max_credits, p_max_credits_per_plan, p_valid_until, p_route_policy, p_share_with_agent, p_auto_approve, p_authorization_revision, p_consent)
  returning * into v_grant;
  update public.foundation_device_logins
    set state = 'approved', decided_at = v_now, workspace_key = p_workspace_key, approved_by = p_actor_user_id, grant_id = v_grant.grant_id
    where login_id = v_login.login_id;
  insert into public.foundation_source_grant_events (workspace_key, grant_id, event, actor_user_id, details)
    values (p_workspace_key, v_grant.grant_id, 'grant_created', p_actor_user_id,
      pg_catalog.jsonb_build_object('routePolicy', p_route_policy, 'shareWithAgent', p_share_with_agent, 'autoApprovePlans', p_auto_approve,
        'trial', p_trial, 'consentTextVersion', p_consent->>'textVersion'));
  return pg_catalog.jsonb_build_object('status', 'approved', 'grantId', v_grant.grant_id, 'validUntil', v_grant.valid_until);
end; $$;

create function public.poll_foundation_device_login(p_device_code_sha256 text, p_key_prefix text, p_token_sha256 text, p_credential_ttl_seconds integer, p_min_interval_seconds integer)
returns jsonb language plpgsql security definer set search_path = '' set statement_timeout = '3s' as $$
declare
  v_login public.foundation_device_logins%rowtype;
  v_grant public.foundation_source_grants%rowtype;
  v_cred public.foundation_bridge_credentials%rowtype;
  v_now timestamptz := pg_catalog.clock_timestamp();
begin
  if p_device_code_sha256 is null or p_device_code_sha256 !~ '^[a-f0-9]{64}$'
    or p_key_prefix is null or p_key_prefix !~ '^[A-Za-z0-9_-]{12}$'
    or p_token_sha256 is null or p_token_sha256 !~ '^[a-f0-9]{64}$'
    or p_credential_ttl_seconds is null or p_credential_ttl_seconds not between 60 and 2592000
    or p_min_interval_seconds is null or p_min_interval_seconds not between 1 and 60 then
    raise exception 'device_login_request_invalid';
  end if;
  select * into v_login from public.foundation_device_logins where device_code_sha256 = p_device_code_sha256 for update;
  if not found then
    raise exception 'device_code_invalid';
  end if;
  if v_login.state = 'consumed' then
    raise exception 'device_code_used';
  end if;
  if v_login.state = 'denied' then
    return pg_catalog.jsonb_build_object('status', 'denied');
  end if;
  if v_login.expires_at <= v_now then
    return pg_catalog.jsonb_build_object('status', 'expired');
  end if;
  if v_login.state = 'pending' then
    if v_login.last_polled_at is not null and v_now - v_login.last_polled_at < pg_catalog.make_interval(secs => p_min_interval_seconds) then
      return pg_catalog.jsonb_build_object('status', 'slow_down');
    end if;
    update public.foundation_device_logins set last_polled_at = v_now where login_id = v_login.login_id;
    return pg_catalog.jsonb_build_object('status', 'pending');
  end if;

  -- approved: the one moment the credential exists. The grant is read for share, so a revoke and this mint serialise.
  select * into v_grant from public.foundation_source_grants where grant_id = v_login.grant_id for share;
  if not found or v_grant.revoked_at is not null or v_grant.valid_until <= v_now then
    return pg_catalog.jsonb_build_object('status', 'revoked');
  end if;
  insert into public.foundation_bridge_credentials (grant_id, workspace_key, key_prefix, token_sha256, expires_at)
    values (v_grant.grant_id, v_grant.workspace_key, p_key_prefix, p_token_sha256,
      least(v_grant.valid_until, v_now + pg_catalog.make_interval(secs => p_credential_ttl_seconds)))
    returning * into v_cred;
  update public.foundation_device_logins set state = 'consumed', last_polled_at = v_now where login_id = v_login.login_id;
  insert into public.foundation_source_grant_events (workspace_key, grant_id, event, actor_user_id, details)
    values (v_grant.workspace_key, v_grant.grant_id, 'credential_issued', null, '{}'::jsonb);
  return pg_catalog.jsonb_build_object(
    'status', 'approved', 'grantId', v_grant.grant_id, 'credentialId', v_cred.credential_id, 'expiresAt', v_cred.expires_at,
    'validUntil', v_grant.valid_until, 'actions', v_grant.actions, 'routePolicy', v_grant.route_policy,
    'shareWithAgent', v_grant.share_with_agent, 'maxFiles', v_grant.max_files, 'maxTotalBytes', v_grant.max_total_bytes,
    'maxCredits', v_grant.max_credits, 'maxCreditsPerPlan', v_grant.max_credits_per_plan);
end; $$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- Per-request authentication of a Bridge credential (accepted only on /api/v1/ingest/**, enforced by lib/bridge-auth.ts)
-- ---------------------------------------------------------------------------------------------------------------------------------

create function public.authenticate_foundation_bridge_credential(p_token_sha256 text)
returns jsonb language plpgsql security definer set search_path = '' set statement_timeout = '3s' as $$
declare
  v_cred public.foundation_bridge_credentials%rowtype;
  v_grant public.foundation_source_grants%rowtype;
  v_member public.foundation_workspace_members%rowtype;
  v_now timestamptz := pg_catalog.clock_timestamp();
begin
  if p_token_sha256 is null or p_token_sha256 !~ '^[a-f0-9]{64}$' then
    return null;
  end if;
  select * into v_cred from public.foundation_bridge_credentials where token_sha256 = p_token_sha256;
  if not found then
    return null;
  end if;
  select * into v_grant from public.foundation_source_grants where grant_id = v_cred.grant_id;
  if not found then
    return null;
  end if;
  -- Read at call time, every time: a revoke is the next request's refusal. Order: ended by the person, then by time, then by the workspace.
  if v_cred.revoked_at is not null or v_grant.revoked_at is not null then
    return pg_catalog.jsonb_build_object('ok', false, 'reason', 'revoked');
  end if;
  if v_cred.expires_at <= v_now or v_grant.valid_until <= v_now then
    return pg_catalog.jsonb_build_object('ok', false, 'reason', 'expired');
  end if;
  select * into v_member from public.foundation_workspace_members where workspace_key = v_grant.workspace_key and user_id = v_grant.user_id;
  if not found or v_member.state <> 'active' or v_member.role not in ('owner', 'admin')
    or v_member.authorization_revision <> v_grant.authorization_revision then
    return pg_catalog.jsonb_build_object('ok', false, 'reason', 'authorization_changed');
  end if;
  if v_cred.last_used_at is null or v_cred.last_used_at < v_now - interval '1 minute' then
    update public.foundation_bridge_credentials set last_used_at = v_now where credential_id = v_cred.credential_id;
  end if;
  return pg_catalog.jsonb_build_object(
    'ok', true, 'credentialId', v_cred.credential_id, 'grantId', v_grant.grant_id, 'workspaceKey', v_grant.workspace_key,
    'userId', v_grant.user_id, 'authorizationRevision', v_grant.authorization_revision, 'deviceLabel', v_grant.device_label,
    'actions', v_grant.actions, 'routePolicy', v_grant.route_policy, 'shareWithAgent', v_grant.share_with_agent,
    'autoApprovePlans', v_grant.auto_approve_plans, 'validUntil', v_grant.valid_until,
    'maxFiles', v_grant.max_files, 'maxTotalBytes', v_grant.max_total_bytes, 'maxCredits', v_grant.max_credits,
    'maxCreditsPerPlan', v_grant.max_credits_per_plan, 'usedFiles', v_grant.used_files, 'usedTotalBytes', v_grant.used_total_bytes,
    'usedCredits', v_grant.used_credits);
end; $$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- The person's own list, revoke, and the kill switch
-- ---------------------------------------------------------------------------------------------------------------------------------

create function public.list_foundation_source_grants(p_workspace_key text, p_user_id uuid, p_limit integer)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  if p_workspace_key is null or p_user_id is null or p_limit is null or p_limit not between 1 and 101 then
    raise exception 'source_grant_request_invalid';
  end if;
  return coalesce((
    select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
        'grantId', r.grant_id, 'deviceLabel', r.device_label, 'actions', r.actions, 'routePolicy', r.route_policy,
        'shareWithAgent', r.share_with_agent, 'autoApprovePlans', r.auto_approve_plans, 'validUntil', r.valid_until,
        'maxFiles', r.max_files, 'maxTotalBytes', r.max_total_bytes, 'maxCredits', r.max_credits, 'maxCreditsPerPlan', r.max_credits_per_plan,
        'usedFiles', r.used_files, 'usedTotalBytes', r.used_total_bytes, 'usedCredits', r.used_credits,
        'createdAt', r.created_at, 'revokedAt', r.revoked_at, 'lastUsedAt', r.last_used_at, 'live', r.live)
        order by r.live desc, r.created_at desc, r.grant_id desc)
      from (
        select g.*, (g.revoked_at is null and g.valid_until > pg_catalog.clock_timestamp()) as live,
               (select pg_catalog.max(c.last_used_at) from public.foundation_bridge_credentials c where c.grant_id = g.grant_id) as last_used_at
          from public.foundation_source_grants g
         where g.workspace_key = p_workspace_key and g.user_id = p_user_id
         order by (g.revoked_at is null and g.valid_until > pg_catalog.clock_timestamp()) desc, g.created_at desc, g.grant_id desc
         limit p_limit
      ) r), '[]'::jsonb);
end; $$;

create function public.revoke_foundation_source_grant(p_workspace_key text, p_grant_id uuid, p_actor_user_id uuid)
returns jsonb language plpgsql security definer set search_path = '' set statement_timeout = '3s' as $$
declare
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_creds integer;
begin
  if p_workspace_key is null or p_grant_id is null or p_actor_user_id is null then
    raise exception 'source_grant_request_invalid';
  end if;
  -- The grant row first: a spend that holds it finishes before this revoke, and one that comes after sees the revoke.
  perform 1 from public.foundation_source_grants
    where grant_id = p_grant_id and workspace_key = p_workspace_key and user_id = p_actor_user_id and revoked_at is null for update;
  if not found then
    raise exception 'source_grant_not_found';
  end if;
  update public.foundation_source_grants set revoked_at = v_now where grant_id = p_grant_id;
  update public.foundation_bridge_credentials set revoked_at = v_now where grant_id = p_grant_id and revoked_at is null;
  get diagnostics v_creds = row_count;
  insert into public.foundation_source_grant_events (workspace_key, grant_id, event, actor_user_id, details)
    values (p_workspace_key, p_grant_id, 'grant_revoked', p_actor_user_id, pg_catalog.jsonb_build_object('credentialsRevoked', v_creds));
  return pg_catalog.jsonb_build_object('revokedAt', v_now, 'credentialsRevoked', v_creds);
end; $$;

create function public.revoke_all_foundation_source_grants()
returns jsonb language plpgsql security definer set search_path = '' set statement_timeout = '30s' as $$
declare
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_grants integer;
  v_creds integer;
  v_logins integer;
begin
  perform 1 from public.foundation_source_grants where revoked_at is null for update;
  with g as (
    update public.foundation_source_grants set revoked_at = v_now where revoked_at is null returning grant_id, workspace_key
  ), ev as (
    insert into public.foundation_source_grant_events (workspace_key, grant_id, event, details)
    select workspace_key, grant_id, 'grant_revoked_kill_switch', '{}'::jsonb from g returning 1
  )
  select pg_catalog.count(*)::integer into v_grants from g;
  update public.foundation_bridge_credentials set revoked_at = v_now where revoked_at is null;
  get diagnostics v_creds = row_count;
  -- A code approved before the switch must not mint a credential after it (poll also re-reads the grant), and a pending one is closed.
  update public.foundation_device_logins set state = 'denied', decided_at = v_now, grant_id = null where state in ('pending');
  get diagnostics v_logins = row_count;
  return pg_catalog.jsonb_build_object('grants', v_grants, 'credentials', v_creds, 'logins', v_logins);
end; $$;

do $$
declare
  v_fn text;
begin
  foreach v_fn in array array[
    'public.start_foundation_device_login(text, text, text, integer)',
    'public.approve_foundation_device_login(text, uuid, bigint, text, text, boolean, text[], text[], text[], integer, bigint, integer, integer, timestamptz, text, text, boolean, jsonb)',
    'public.poll_foundation_device_login(text, text, text, integer, integer)',
    'public.authenticate_foundation_bridge_credential(text)',
    'public.list_foundation_source_grants(text, uuid, integer)',
    'public.revoke_foundation_source_grant(text, uuid, uuid)',
    'public.revoke_all_foundation_source_grants()'
  ] loop
    execute 'revoke all on function ' || v_fn || ' from public, anon, authenticated, service_role';
    execute 'grant execute on function ' || v_fn || ' to service_role';
  end loop;
end $$;

commit;
 then raise exception 'source_grant_request_invalid'; end if;
  end loop;
  foreach v_id in array p_exclude_profiles loop
    if v_id !~ '^[a-z][a-z0-9_]{0,31}$' then raise exception 'source_grant_request_invalid'; end if;
  end loop;
  -- A free evaluation may scan and build on its own computer; it cannot send files (design D-trial, WO acceptance).
  if p_trial and ('upload_for_processing' = any(p_actions) or p_route_policy <> 'local_only') then
    raise exception 'source_grant_trial_local_only';
  end if;
  if (select pg_catalog.count(*) from public.foundation_source_grants
       where workspace_key = p_workspace_key and user_id = p_actor_user_id and revoked_at is null and valid_until > v_now) >= 10 then
    raise exception 'source_grant_limit';
  end if;

  insert into public.foundation_source_grants (
    workspace_key, user_id, device_label, actions, root_ids, exclude_profiles, max_files, max_total_bytes, max_credits,
    max_credits_per_plan, valid_until, route_policy, share_with_agent, auto_approve_plans, authorization_revision, consent)
  values (
    p_workspace_key, p_actor_user_id, v_login.device_label, p_actions, p_root_ids, p_exclude_profiles, p_max_files, p_max_total_bytes,
    p_max_credits, p_max_credits_per_plan, p_valid_until, p_route_policy, p_share_with_agent, p_auto_approve, p_authorization_revision, p_consent)
  returning * into v_grant;
  update public.foundation_device_logins
    set state = 'approved', decided_at = v_now, workspace_key = p_workspace_key, approved_by = p_actor_user_id, grant_id = v_grant.grant_id
    where login_id = v_login.login_id;
  insert into public.foundation_source_grant_events (workspace_key, grant_id, event, actor_user_id, details)
    values (p_workspace_key, v_grant.grant_id, 'grant_created', p_actor_user_id,
      pg_catalog.jsonb_build_object('routePolicy', p_route_policy, 'shareWithAgent', p_share_with_agent, 'autoApprovePlans', p_auto_approve,
        'trial', p_trial, 'consentTextVersion', p_consent->>'textVersion'));
  return pg_catalog.jsonb_build_object('status', 'approved', 'grantId', v_grant.grant_id, 'validUntil', v_grant.valid_until);
end; $$;

create function public.poll_foundation_device_login(p_device_code_sha256 text, p_key_prefix text, p_token_sha256 text, p_credential_ttl_seconds integer, p_min_interval_seconds integer)
returns jsonb language plpgsql security definer set search_path = '' set statement_timeout = '3s' as $$
declare
  v_login public.foundation_device_logins%rowtype;
  v_grant public.foundation_source_grants%rowtype;
  v_cred public.foundation_bridge_credentials%rowtype;
  v_now timestamptz := pg_catalog.clock_timestamp();
begin
  if p_device_code_sha256 is null or p_device_code_sha256 !~ '^[a-f0-9]{64}$'
    or p_key_prefix is null or p_key_prefix !~ '^[A-Za-z0-9_-]{12}$'
    or p_token_sha256 is null or p_token_sha256 !~ '^[a-f0-9]{64}$'
    or p_credential_ttl_seconds is null or p_credential_ttl_seconds not between 60 and 2592000
    or p_min_interval_seconds is null or p_min_interval_seconds not between 1 and 60 then
    raise exception 'device_login_request_invalid';
  end if;
  select * into v_login from public.foundation_device_logins where device_code_sha256 = p_device_code_sha256 for update;
  if not found then
    raise exception 'device_code_invalid';
  end if;
  if v_login.state = 'consumed' then
    raise exception 'device_code_used';
  end if;
  if v_login.state = 'denied' then
    return pg_catalog.jsonb_build_object('status', 'denied');
  end if;
  if v_login.expires_at <= v_now then
    return pg_catalog.jsonb_build_object('status', 'expired');
  end if;
  if v_login.state = 'pending' then
    if v_login.last_polled_at is not null and v_now - v_login.last_polled_at < pg_catalog.make_interval(secs => p_min_interval_seconds) then
      return pg_catalog.jsonb_build_object('status', 'slow_down');
    end if;
    update public.foundation_device_logins set last_polled_at = v_now where login_id = v_login.login_id;
    return pg_catalog.jsonb_build_object('status', 'pending');
  end if;

  -- approved: the one moment the credential exists. The grant is read for share, so a revoke and this mint serialise.
  select * into v_grant from public.foundation_source_grants where grant_id = v_login.grant_id for share;
  if not found or v_grant.revoked_at is not null or v_grant.valid_until <= v_now then
    return pg_catalog.jsonb_build_object('status', 'revoked');
  end if;
  insert into public.foundation_bridge_credentials (grant_id, workspace_key, key_prefix, token_sha256, expires_at)
    values (v_grant.grant_id, v_grant.workspace_key, p_key_prefix, p_token_sha256,
      least(v_grant.valid_until, v_now + pg_catalog.make_interval(secs => p_credential_ttl_seconds)))
    returning * into v_cred;
  update public.foundation_device_logins set state = 'consumed', last_polled_at = v_now where login_id = v_login.login_id;
  insert into public.foundation_source_grant_events (workspace_key, grant_id, event, actor_user_id, details)
    values (v_grant.workspace_key, v_grant.grant_id, 'credential_issued', null, '{}'::jsonb);
  return pg_catalog.jsonb_build_object(
    'status', 'approved', 'grantId', v_grant.grant_id, 'credentialId', v_cred.credential_id, 'expiresAt', v_cred.expires_at,
    'validUntil', v_grant.valid_until, 'actions', v_grant.actions, 'routePolicy', v_grant.route_policy,
    'shareWithAgent', v_grant.share_with_agent, 'maxFiles', v_grant.max_files, 'maxTotalBytes', v_grant.max_total_bytes,
    'maxCredits', v_grant.max_credits, 'maxCreditsPerPlan', v_grant.max_credits_per_plan);
end; $$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- Per-request authentication of a Bridge credential (accepted only on /api/v1/ingest/**, enforced by lib/bridge-auth.ts)
-- ---------------------------------------------------------------------------------------------------------------------------------

create function public.authenticate_foundation_bridge_credential(p_token_sha256 text)
returns jsonb language plpgsql security definer set search_path = '' set statement_timeout = '3s' as $$
declare
  v_cred public.foundation_bridge_credentials%rowtype;
  v_grant public.foundation_source_grants%rowtype;
  v_member public.foundation_workspace_members%rowtype;
  v_now timestamptz := pg_catalog.clock_timestamp();
begin
  if p_token_sha256 is null or p_token_sha256 !~ '^[a-f0-9]{64}$' then
    return null;
  end if;
  select * into v_cred from public.foundation_bridge_credentials where token_sha256 = p_token_sha256;
  if not found then
    return null;
  end if;
  select * into v_grant from public.foundation_source_grants where grant_id = v_cred.grant_id;
  if not found then
    return null;
  end if;
  -- Read at call time, every time: a revoke is the next request's refusal. Order: ended by the person, then by time, then by the workspace.
  if v_cred.revoked_at is not null or v_grant.revoked_at is not null then
    return pg_catalog.jsonb_build_object('ok', false, 'reason', 'revoked');
  end if;
  if v_cred.expires_at <= v_now or v_grant.valid_until <= v_now then
    return pg_catalog.jsonb_build_object('ok', false, 'reason', 'expired');
  end if;
  select * into v_member from public.foundation_workspace_members where workspace_key = v_grant.workspace_key and user_id = v_grant.user_id;
  if not found or v_member.state <> 'active' or v_member.role not in ('owner', 'admin')
    or v_member.authorization_revision <> v_grant.authorization_revision then
    return pg_catalog.jsonb_build_object('ok', false, 'reason', 'authorization_changed');
  end if;
  if v_cred.last_used_at is null or v_cred.last_used_at < v_now - interval '1 minute' then
    update public.foundation_bridge_credentials set last_used_at = v_now where credential_id = v_cred.credential_id;
  end if;
  return pg_catalog.jsonb_build_object(
    'ok', true, 'credentialId', v_cred.credential_id, 'grantId', v_grant.grant_id, 'workspaceKey', v_grant.workspace_key,
    'userId', v_grant.user_id, 'authorizationRevision', v_grant.authorization_revision, 'deviceLabel', v_grant.device_label,
    'actions', v_grant.actions, 'routePolicy', v_grant.route_policy, 'shareWithAgent', v_grant.share_with_agent,
    'autoApprovePlans', v_grant.auto_approve_plans, 'validUntil', v_grant.valid_until,
    'maxFiles', v_grant.max_files, 'maxTotalBytes', v_grant.max_total_bytes, 'maxCredits', v_grant.max_credits,
    'maxCreditsPerPlan', v_grant.max_credits_per_plan, 'usedFiles', v_grant.used_files, 'usedTotalBytes', v_grant.used_total_bytes,
    'usedCredits', v_grant.used_credits);
end; $$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- The person's own list, revoke, and the kill switch
-- ---------------------------------------------------------------------------------------------------------------------------------

create function public.list_foundation_source_grants(p_workspace_key text, p_user_id uuid, p_limit integer)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  if p_workspace_key is null or p_user_id is null or p_limit is null or p_limit not between 1 and 101 then
    raise exception 'source_grant_request_invalid';
  end if;
  return coalesce((
    select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
        'grantId', r.grant_id, 'deviceLabel', r.device_label, 'actions', r.actions, 'routePolicy', r.route_policy,
        'shareWithAgent', r.share_with_agent, 'autoApprovePlans', r.auto_approve_plans, 'validUntil', r.valid_until,
        'maxFiles', r.max_files, 'maxTotalBytes', r.max_total_bytes, 'maxCredits', r.max_credits, 'maxCreditsPerPlan', r.max_credits_per_plan,
        'usedFiles', r.used_files, 'usedTotalBytes', r.used_total_bytes, 'usedCredits', r.used_credits,
        'createdAt', r.created_at, 'revokedAt', r.revoked_at, 'lastUsedAt', r.last_used_at, 'live', r.live)
        order by r.live desc, r.created_at desc, r.grant_id desc)
      from (
        select g.*, (g.revoked_at is null and g.valid_until > pg_catalog.clock_timestamp()) as live,
               (select pg_catalog.max(c.last_used_at) from public.foundation_bridge_credentials c where c.grant_id = g.grant_id) as last_used_at
          from public.foundation_source_grants g
         where g.workspace_key = p_workspace_key and g.user_id = p_user_id
         order by (g.revoked_at is null and g.valid_until > pg_catalog.clock_timestamp()) desc, g.created_at desc, g.grant_id desc
         limit p_limit
      ) r), '[]'::jsonb);
end; $$;

create function public.revoke_foundation_source_grant(p_workspace_key text, p_grant_id uuid, p_actor_user_id uuid)
returns jsonb language plpgsql security definer set search_path = '' set statement_timeout = '3s' as $$
declare
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_creds integer;
begin
  if p_workspace_key is null or p_grant_id is null or p_actor_user_id is null then
    raise exception 'source_grant_request_invalid';
  end if;
  -- The grant row first: a spend that holds it finishes before this revoke, and one that comes after sees the revoke.
  perform 1 from public.foundation_source_grants
    where grant_id = p_grant_id and workspace_key = p_workspace_key and user_id = p_actor_user_id and revoked_at is null for update;
  if not found then
    raise exception 'source_grant_not_found';
  end if;
  update public.foundation_source_grants set revoked_at = v_now where grant_id = p_grant_id;
  update public.foundation_bridge_credentials set revoked_at = v_now where grant_id = p_grant_id and revoked_at is null;
  get diagnostics v_creds = row_count;
  insert into public.foundation_source_grant_events (workspace_key, grant_id, event, actor_user_id, details)
    values (p_workspace_key, p_grant_id, 'grant_revoked', p_actor_user_id, pg_catalog.jsonb_build_object('credentialsRevoked', v_creds));
  return pg_catalog.jsonb_build_object('revokedAt', v_now, 'credentialsRevoked', v_creds);
end; $$;

create function public.revoke_all_foundation_source_grants()
returns jsonb language plpgsql security definer set search_path = '' set statement_timeout = '30s' as $$
declare
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_grants integer;
  v_creds integer;
  v_logins integer;
begin
  perform 1 from public.foundation_source_grants where revoked_at is null for update;
  with g as (
    update public.foundation_source_grants set revoked_at = v_now where revoked_at is null returning grant_id, workspace_key
  ), ev as (
    insert into public.foundation_source_grant_events (workspace_key, grant_id, event, details)
    select workspace_key, grant_id, 'grant_revoked_kill_switch', '{}'::jsonb from g returning 1
  )
  select pg_catalog.count(*)::integer into v_grants from g;
  update public.foundation_bridge_credentials set revoked_at = v_now where revoked_at is null;
  get diagnostics v_creds = row_count;
  -- A code approved before the switch must not mint a credential after it (poll also re-reads the grant), and a pending one is closed.
  update public.foundation_device_logins set state = 'denied', decided_at = v_now, grant_id = null where state in ('pending');
  get diagnostics v_logins = row_count;
  return pg_catalog.jsonb_build_object('grants', v_grants, 'credentials', v_creds, 'logins', v_logins);
end; $$;

do $$
declare
  v_fn text;
begin
  foreach v_fn in array array[
    'public.start_foundation_device_login(text, text, text, integer)',
    'public.approve_foundation_device_login(text, uuid, bigint, text, text, boolean, text[], text[], text[], integer, bigint, integer, integer, timestamptz, text, text, boolean, jsonb)',
    'public.poll_foundation_device_login(text, text, text, integer, integer)',
    'public.authenticate_foundation_bridge_credential(text)',
    'public.list_foundation_source_grants(text, uuid, integer)',
    'public.revoke_foundation_source_grant(text, uuid, uuid)',
    'public.revoke_all_foundation_source_grants()'
  ] loop
    execute 'revoke all on function ' || v_fn || ' from public, anon, authenticated, service_role';
    execute 'grant execute on function ' || v_fn || ' to service_role';
  end loop;
end $$;

commit;
