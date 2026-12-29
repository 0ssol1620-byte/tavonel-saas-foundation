-- Rollback for migration 20261229080000_v2_deletion_sweep.
--
-- Not a migration: run by hand, as one transaction. Removes the two triggers and five functions; no row is touched.
-- After this, source and workspace deletion leave v2 rows behind: do not run it while anything writes the v2 tables.
\set ON_ERROR_STOP on
begin;
drop trigger if exists source_deletion_receipts_clear_v2_rows on public.source_deletion_receipts;
drop trigger if exists foundation_workspaces_clear_v2_rows on public.foundation_workspaces;
drop function if exists public.sweep_v2_on_derived_purge();
drop function if exists public.sweep_v2_on_workspace_delete();
drop function if exists public.sweep_v2_source_deletion(text);
drop function if exists public.delete_v2_data_for_workspace(text);
drop function if exists public.v2_workspace_document_digests(text);
commit;
