-- Rollback for migration 20261206085000_mcp_world_grants (WO-MCP-3G). The lead renumbers both at merge.
--
-- Not a migration: run by hand, as one transaction, against the database where the migration was applied.
-- The ordinary rollback of World-granular grants is NOT this file: it is unsetting TAVONEL_REMOTE_MCP_WORLD_GRANTS and
-- redeploying, which stops every call to the two functions and keeps the rows. BEFORE unsetting it, end the keys the grants
-- narrow (the operator's revoke-all for remote MCP keys, app/api/internal/remote-mcp/revoke-all): with the flag off the route
-- no longer reads a grant, so a still-live key that was narrowed would read the whole workspace until it expires. Run this file
-- only after the site is on a build that sets the flag nowhere (a build that still calls the functions would refuse every
-- token request that names Worlds and every call of a key that carries the mark).
--
-- It refuses, and changes nothing, while foundation_mcp_world_grants holds any row: those rows are the record of what each
-- person was shown and agreed to, and deleting them is a destructive action that needs a recorded backup first. The operator
-- exports them, records the backup in the campaign ledger, deletes them, and only then runs this file.
--
-- A missing object stops the rollback (no `if exists`). Afterwards the catalog fingerprint
-- (nextjs/scripts/db/catalog-fingerprints.sql) equals the one of the chain ending before this migration.
--
-- Recording it: this file deliberately does not edit supabase_migrations.schema_migrations. After it commits, the
-- operator deletes the migration's version row in the same session and writes the version, the time and who ran it
-- into the campaign ledger.
\set ON_ERROR_STOP on
begin;

do $$
begin
  if exists (select 1 from public.foundation_mcp_world_grants) then
    raise exception 'rollback_refused_mcp_world_grants_exist';
  end if;
end;
$$;

drop function public.read_foundation_mcp_world_grant(text, uuid);
drop function public.create_foundation_mcp_world_grant(text, uuid, uuid, text, text, text[], text[], text[], bigint, text, text, timestamptz);

drop table public.foundation_mcp_world_grants;

commit;
