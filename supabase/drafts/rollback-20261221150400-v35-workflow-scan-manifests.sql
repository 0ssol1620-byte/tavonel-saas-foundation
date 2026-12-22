-- Rollback for migration 20261221150400_v35_workflow_scan_manifests (W35-55: scan_sources / classify_sources).
--
-- Not a migration: run by hand, as one transaction, against the database where the migration was applied, after the site is on a
-- build that no longer constructs the manifest port (lib/workflow-mcp-manifest.ts) -- or with TAVONEL_WORKFLOW_MCP_SOURCES_ENABLED
-- unset, which turns scan_sources and classify_sources back into not_supported without any deploy.
--
-- The manifests are working state, not a record: they hold ids, version keys, counts and classifier ledgers (no document text) and
-- expire on their own within a day, so dropping them loses nothing a re-scan does not rebuild. The audit rows of those tools live in
-- foundation_workflow_audit (a different migration) and are untouched.
--
-- It touches only objects the migration created. A missing object stops the rollback (no `if exists`).
\set ON_ERROR_STOP on
begin;

drop function public.foundation_workflow_ledgers_save(text, text, text, bigint, jsonb, jsonb);
drop function public.foundation_workflow_manifest_read(text, text, text, text);
drop function public.foundation_workflow_manifest_seal(text, text, text, text);
drop function public.foundation_workflow_manifest_put(text, text, text, bigint, jsonb, jsonb, text, integer, integer);
drop table public.foundation_workflow_manifests;

commit;
