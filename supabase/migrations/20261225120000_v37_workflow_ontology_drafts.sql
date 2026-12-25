-- Ontology drafts of the Workflow Control MCP (propose_ontology_change / get_ontology_draft).
--
-- NOT applied to the hosted project by this change. Applying it alone turns nothing on: the tools exist only while
-- TAVONEL_WORKFLOW_MCP_ONTOLOGY_ENABLED is exactly "true". Proven on PGlite by
-- nextjs/lib/workflow-mcp-ontology.migration.test.ts; real Supabase behaviour is NOT ASSESSED.
-- Rollback: supabase/drafts/rollback-20261225120000-v37-workflow-ontology-drafts.sql.
--
-- ADDITIVE ONLY: one new table. It is append-only (service_role gets select and insert, never update or delete) and has
-- no status column: a saved draft cannot be marked approved or live. Reviewing and applying one is not built.

begin;

create table if not exists public.v37_workflow_ontology_drafts (
  draft_id uuid primary key,
  workspace_key text not null check (workspace_key ~ '^pilot-[A-Za-z0-9]{1,16}$'),
  user_id uuid not null,
  idempotency_key text not null check (idempotency_key ~ '^[A-Za-z0-9._:-]{8,128}$'),
  request_digest text not null check (request_digest ~ '^sha256:[a-f0-9]{64}$'),
  base_schema_digest text not null check (base_schema_digest ~ '^sha256:[a-f0-9]{64}$'),
  schema_digest text not null check (schema_digest ~ '^sha256:[a-f0-9]{64}$'),
  summary text not null check (char_length(summary) between 3 and 300),
  changes jsonb not null check (jsonb_typeof(changes) = 'array' and octet_length(changes::text) <= 16384),
  result_schema jsonb not null check (jsonb_typeof(result_schema) = 'object' and octet_length(result_schema::text) <= 16384),
  replaces_draft_id uuid references public.v37_workflow_ontology_drafts (draft_id),
  created_at timestamptz not null,
  constraint v37_workflow_ontology_drafts_key unique (workspace_key, user_id, idempotency_key)
);
create index if not exists v37_workflow_ontology_drafts_owner_idx
  on public.v37_workflow_ontology_drafts (workspace_key, user_id, created_at desc);

-- RLS with no policy, and no grant to any client role: only the service role, in the MCP route, reads or writes.
alter table public.v37_workflow_ontology_drafts enable row level security;
revoke all on public.v37_workflow_ontology_drafts from public, anon, authenticated, service_role;
grant select, insert on public.v37_workflow_ontology_drafts to service_role;

commit;
