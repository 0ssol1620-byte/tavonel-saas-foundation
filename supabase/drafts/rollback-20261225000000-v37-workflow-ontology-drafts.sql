-- Rollback for migration 20261225000000_v37_workflow_ontology_drafts.
--
-- Not a migration: run by hand, after TAVONEL_WORKFLOW_MCP_ONTOLOGY_ENABLED is unset. Dropping the table DELETES every saved
-- draft, so export them first if anyone still needs them. A missing table stops the rollback (no `if exists`).
\set ON_ERROR_STOP on
begin;

drop table public.v37_workflow_ontology_drafts;

commit;
