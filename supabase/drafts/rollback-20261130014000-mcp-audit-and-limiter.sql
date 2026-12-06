-- Rollback for migration 20261130014000_mcp_audit_and_limiter (WO-MCP-3H). The lead renumbers both at merge.
--
-- Not a migration: run by hand, as one transaction, against the database where the migration was applied.
-- The ordinary rollback of the audit store and the limiter is NOT this file: it is unsetting
-- TAVONEL_REMOTE_MCP_AUDIT_TABLE, TAVONEL_MCP_DURABLE_LIMITER and TAVONEL_REMOTE_MCP_TOOL_LIMITS and redeploying, which
-- stops every write and every limiter call and keeps the rows. Run this only after the site is on a build that sets
-- none of the three (a build that still calls the functions would log remote_mcp_audit_store_failed and, on the
-- unauthenticated surfaces with the durable limiter on, refuse registration and CIMD fetches).
--
-- It refuses, and changes nothing, while foundation_mcp_audit_events holds any row: those rows are the audit evidence of
-- the read surface, and deleting them is a destructive action that needs a recorded backup first. The operator exports
-- them, records the backup in the campaign ledger, deletes them (delete_mcp_audit_for_workspace per workspace, or
-- purge_mcp_operational_rows after the 30-day floor), and only then runs this file. The rollup and the limiter windows
-- are operational counters and are dropped with it.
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
  if exists (select 1 from public.foundation_mcp_audit_events) then
    raise exception 'rollback_refused_mcp_audit_events_exist';
  end if;
end;
$$;

drop function public.summarize_mcp_audit(timestamptz, timestamptz);
drop function public.delete_mcp_audit_for_workspace(text);
drop function public.purge_mcp_operational_rows(timestamptz, timestamptz);
drop function public.consume_mcp_rate_limit(text, integer, integer);
drop function public.record_mcp_audit_event(uuid, text, text, text, text, integer, text, text, integer);

drop table public.foundation_mcp_rate_windows;
drop table public.foundation_mcp_audit_rollup;
drop table public.foundation_mcp_audit_events;

commit;
