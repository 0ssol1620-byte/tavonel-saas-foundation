-- Rollback for migration 20261127060000_agent_grant_live_first_and_rotation (WO-AGENT-OAUTH-2).
--
-- Not a migration: run by hand, as one transaction, against the database where 20261127060000 was applied. It undoes
-- exactly that change and refuses to run over anything else, including itself (a second run finds the restored list body,
-- which does not carry the `live` sort key it guards on, and stops).
--
--   1. Asserts public.list_foundation_agent_grants(text,uuid,integer) is the body 20261127060000 installed (its definition
--      carries the `r.live desc` sort key) and public.rotate_foundation_agent_grant_key(...) exists. A md5 guard as in
--      rollback-20261127050000 needs a measured pg_get_functiondef; none was measured (no cluster was used by the author),
--      so the guard is the marker text. The hosted rehearsal can add the md5.
--   2. Drops rotate_foundation_agent_grant_key. Deployed code that calls it then gets PGRST202 and answers the refresh with
--      503 temporarily_unavailable (lib/agent-grants.ts): turn TAVONEL_AGENT_OAUTH_REFRESH_ENABLED off FIRST, so no refresh
--      token is issued or redeemed, then run this file.
--   3. Restores the 20261117130100 list body with `create or replace`, which keeps owner and grants. The migration
--      redefinition guard's hash of that body is 204692a1a4b5411a81fd1c09e995c67a4a31cb928d1a6e46e4f815f83d788fb0 (the
--      predecessor-hash 20261127060000 carries).
--
-- What the rollback brings back: ended OAuth grants sort with live ones again (review r1 P1), mitigated only by the token
-- step's sweep. Keys rotated while the function existed stay as they are: each is an ordinary agent key of its grant.
--
-- Recording it: this file does not edit supabase_migrations.schema_migrations. After it commits, the operator runs
--   delete from supabase_migrations.schema_migrations where version = '20261127060000';
-- in the same session, and writes the version, the time and who ran it into the campaign ledger.
\set ON_ERROR_STOP on
begin;

do $guard$
begin
  if to_regprocedure('public.list_foundation_agent_grants(text,uuid,integer)') is null
    or strpos(pg_get_functiondef(to_regprocedure('public.list_foundation_agent_grants(text,uuid,integer)')), 'r.live desc') = 0
    or to_regprocedure('public.rotate_foundation_agent_grant_key(text,uuid,uuid,bigint,uuid,text,text,text[],timestamptz,integer)') is null then
    raise exception 'rollback-20261127060000 refused: the functions are not the ones 20261127060000 installed';
  end if;
end
$guard$;

drop function public.rotate_foundation_agent_grant_key(text, uuid, uuid, bigint, uuid, text, text, text[], timestamptz, integer);

create or replace function public.list_foundation_agent_grants(p_workspace_key text, p_user_id uuid, p_limit integer)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  if p_workspace_key is null or p_user_id is null or p_limit is null or p_limit not between 1 and 101 then
    raise exception 'agent_grant_request_invalid';
  end if;
  return coalesce((
    select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
        'grantId', r.grant_id, 'clientLabel', r.client_label, 'createdAt', r.created_at,
        'expiresAt', r.expires_at, 'revokedAt', r.revoked_at, 'lastUsedAt', r.last_used_at)
        order by (r.revoked_at is null) desc, r.created_at desc, r.grant_id desc)
      from (
        select g.grant_id, g.client_label, g.created_at, g.revoked_at,
               (select pg_catalog.max(k.expires_at) from public.foundation_api_keys k where k.agent_grant_id = g.grant_id) as expires_at,
               (select pg_catalog.max(k.last_used_at) from public.foundation_api_keys k where k.agent_grant_id = g.grant_id) as last_used_at
          from public.foundation_agent_grants g
         where g.workspace_key = p_workspace_key and g.user_id = p_user_id
         order by (g.revoked_at is null) desc, g.created_at desc, g.grant_id desc
         limit p_limit
      ) r), '[]'::jsonb);
end; $$;

revoke all on function public.list_foundation_agent_grants(text, uuid, integer) from public, anon, authenticated, service_role;
grant execute on function public.list_foundation_agent_grants(text, uuid, integer) to service_role;

do $guard$
begin
  if strpos(pg_get_functiondef(to_regprocedure('public.list_foundation_agent_grants(text,uuid,integer)')), 'r.live desc') <> 0
    or to_regprocedure('public.rotate_foundation_agent_grant_key(text,uuid,uuid,bigint,uuid,text,text,text[],timestamptz,integer)') is not null then
    raise exception 'rollback-20261127060000 did not restore the 20261117130100 state';
  end if;
end
$guard$;

commit;
