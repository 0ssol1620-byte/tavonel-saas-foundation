-- WO-MCP-3G (R12): World-granular grants for the remote read MCP.
--
-- DRAFT. Not applied by its author; the lead dispatches the hosted DB rehearsal (supabase/tests/mcp_world_grants.sql is the proof)
-- and the reviewed production migration path. Nothing in the application touches these objects until
-- TAVONEL_REMOTE_MCP_WORLD_GRANTS is exactly "true", and that flag is off by default.
--
-- Numbering. 20261206085000 is above the latest version production records (20261206083140), unique in this folder, and not in the
-- future of the rehearsal runner's clock (the work order's suggested 20261206120000 was still ahead of it when this was written, at
-- 09:01 UTC). The lead renumbers at merge if the order changes; whichever lands second keeps the later stamp.
--
-- A grant is: user + client + workspace + the set of Worlds + scopes + the workspace authorization revision + an expiry + the
-- entitlement the workspace held when it was given. One table, one row per remote-MCP key (the key the token endpoint minted for
-- it), so a revoked key is a revoked grant and a refresh writes a new row for the new key, copied from the old one and never wider:
--
--   foundation_mcp_world_grants  key_id (unique, cascades with the key), workspace_key, user_id, client tag and name, world_ids
--                                (1 to 50 collection ids), scopes, purposes (closed set), authorization_revision, entitlement,
--                                consent_text_version (what the person was shown), grant_revision (starts at 1), expires_at.
--                                It holds no token, no prompt, no document, no source name.
--
-- Two functions, both new, security definer, search_path empty, executable by service_role only:
--   create_foundation_mcp_world_grant  one grant, for a live remote-MCP key of that member and workspace whose name carries the
--                                      mark ' [Worlds] ~'; scopes and authorization revision must equal the key's own.
--   read_foundation_mcp_world_grant    the call-time read: none (a key with no grant and no mark: today's behaviour), active (with
--                                      the World ids), expired, or missing (the mark is there and the row is not: the caller
--                                      refuses). The mark is what makes a failure between minting the key and writing the row
--                                      fail closed instead of leaving a key that reads the whole workspace.
--
-- Expand-only: nothing existing is touched or widened, no function is redefined (so no predecessor header applies), every create is
-- guarded or create-or-replace, so the CI second pass replays it harmlessly.
-- Rollback: supabase/drafts/rollback-20261206085000-mcp-world-grants.sql (refuses while any grant row exists).
begin;

create table if not exists public.foundation_mcp_world_grants (
  grant_id uuid primary key default gen_random_uuid(),
  key_id uuid not null unique references public.foundation_api_keys(key_id) on delete cascade,
  workspace_key text not null check (workspace_key ~ '^pilot-[A-Za-z0-9]{1,16}$'),
  user_id uuid not null references auth.users(id) on delete restrict,
  client_tag text not null check (client_tag ~ '^[0-9a-f]{12}$'),
  client_name text not null check (char_length(client_name) between 1 and 48),
  world_ids text[] not null check (
    cardinality(world_ids) between 1 and 50
    and array_to_string(world_ids, ',') ~ '^collection-[a-f0-9]{32}(,collection-[a-f0-9]{32})*$'
  ),
  scopes text[] not null check (cardinality(scopes) between 1 and 12),
  purposes text[] not null check (
    cardinality(purposes) between 1 and 4
    and purposes <@ array['search_and_ask', 'read_evidence', 'list_worlds', 'download_package']::text[]
  ),
  authorization_revision bigint not null check (authorization_revision >= 1),
  entitlement text not null check (entitlement ~ '^[a-z_]{1,24}$'),
  consent_text_version text not null check (consent_text_version ~ '^[a-z0-9-]{3,48}$'),
  grant_revision integer not null default 1 check (grant_revision >= 1),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  check (expires_at > created_at)
);
create index if not exists foundation_mcp_world_grants_workspace_idx on public.foundation_mcp_world_grants (workspace_key, created_at desc);

alter table public.foundation_mcp_world_grants enable row level security;
revoke all on public.foundation_mcp_world_grants from public, anon, authenticated, service_role;

-- One grant, for a key the token endpoint has just minted. Every argument is checked here as well as in the application, so a
-- caller bug can never write a grant the application would have refused.
create or replace function public.create_foundation_mcp_world_grant(
  p_workspace_key text, p_key_id uuid, p_user_id uuid, p_client_tag text, p_client_name text,
  p_world_ids text[], p_scopes text[], p_purposes text[], p_authorization_revision bigint,
  p_entitlement text, p_consent_text_version text, p_expires_at timestamptz
) returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_key public.foundation_api_keys%rowtype;
begin
  if p_workspace_key is null or p_workspace_key !~ '^pilot-[A-Za-z0-9]{1,16}$'
     or p_key_id is null or p_user_id is null
     or p_client_tag is null or p_client_tag !~ '^[0-9a-f]{12}$'
     or p_client_name is null or pg_catalog.char_length(p_client_name) not between 1 and 48
     or p_world_ids is null or pg_catalog.cardinality(p_world_ids) not between 1 and 50
     or pg_catalog.array_to_string(p_world_ids, ',') !~ '^collection-[a-f0-9]{32}(,collection-[a-f0-9]{32})*$'
     or (select pg_catalog.count(distinct w) from pg_catalog.unnest(p_world_ids) as w) <> pg_catalog.cardinality(p_world_ids)
     or p_scopes is null or pg_catalog.cardinality(p_scopes) not between 1 and 12
     or p_purposes is null or pg_catalog.cardinality(p_purposes) not between 1 and 4
     or p_authorization_revision is null or p_authorization_revision < 1
     or p_entitlement is null or p_entitlement !~ '^[a-z_]{1,24}$'
     or p_consent_text_version is null or p_consent_text_version !~ '^[a-z0-9-]{3,48}$'
     or p_expires_at is null or p_expires_at <= pg_catalog.clock_timestamp()
     or p_expires_at > pg_catalog.clock_timestamp() + interval '120 days' then
    raise exception 'mcp_world_grant_request_invalid' using errcode = '22023';
  end if;

  select * into v_key from public.foundation_api_keys where key_id = p_key_id for share;
  if not found
     or v_key.workspace_key <> p_workspace_key
     or v_key.created_by <> p_user_id
     or v_key.token_kind <> 'mcp'
     or v_key.revoked_at is not null
     or v_key.expires_at is null or v_key.expires_at <= pg_catalog.clock_timestamp()
     or pg_catalog.strpos(v_key.name, ' [Worlds] ~') = 0
     or v_key.authorization_revision <> p_authorization_revision
     or not (v_key.scopes <@ p_scopes and p_scopes <@ v_key.scopes) then
    raise exception 'mcp_world_grant_key_invalid' using errcode = '22023';
  end if;

  insert into public.foundation_mcp_world_grants (
    key_id, workspace_key, user_id, client_tag, client_name, world_ids, scopes, purposes,
    authorization_revision, entitlement, consent_text_version, expires_at
  ) values (
    p_key_id, p_workspace_key, p_user_id, p_client_tag, p_client_name,
    (select pg_catalog.array_agg(w order by w) from pg_catalog.unnest(p_world_ids) as w),
    p_scopes, p_purposes, p_authorization_revision, p_entitlement, p_consent_text_version, p_expires_at
  );
end;
$$;

-- The call-time read. Answers the four states the application acts on; anything else it cannot say is an error the application
-- treats as a refusal. The expiry is compared at the instant of the call, so an ended grant stops with the next request.
create or replace function public.read_foundation_mcp_world_grant(p_workspace_key text, p_key_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_grant public.foundation_mcp_world_grants%rowtype;
  v_marked boolean;
begin
  if p_workspace_key is null or p_workspace_key !~ '^pilot-[A-Za-z0-9]{1,16}$' or p_key_id is null then
    raise exception 'mcp_world_grant_request_invalid' using errcode = '22023';
  end if;

  select * into v_grant from public.foundation_mcp_world_grants where key_id = p_key_id and workspace_key = p_workspace_key;
  if found then
    if v_grant.expires_at <= pg_catalog.clock_timestamp() then
      return pg_catalog.jsonb_build_object('state', 'expired');
    end if;
    return pg_catalog.jsonb_build_object(
      'state', 'active',
      'worldIds', pg_catalog.to_jsonb(v_grant.world_ids),
      'expiresAt', v_grant.expires_at,
      'grantRevision', v_grant.grant_revision
    );
  end if;

  select pg_catalog.strpos(k.name, ' [Worlds] ~') > 0 into v_marked
    from public.foundation_api_keys k where k.key_id = p_key_id and k.workspace_key = p_workspace_key;
  if coalesce(v_marked, false) then
    return pg_catalog.jsonb_build_object('state', 'missing');
  end if;
  return pg_catalog.jsonb_build_object('state', 'none');
end;
$$;

revoke all on function public.create_foundation_mcp_world_grant(text, uuid, uuid, text, text, text[], text[], text[], bigint, text, text, timestamptz) from public, anon, authenticated;
revoke all on function public.read_foundation_mcp_world_grant(text, uuid) from public, anon, authenticated;
grant execute on function public.create_foundation_mcp_world_grant(text, uuid, uuid, text, text, text[], text[], text[], bigint, text, text, timestamptz) to service_role;
grant execute on function public.read_foundation_mcp_world_grant(text, uuid) to service_role;

commit;
